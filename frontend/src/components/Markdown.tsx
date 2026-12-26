// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Markdown with typeset mathematics. Model and source text is untrusted:
// no raw HTML, no external images, KaTeX with trust disabled, and links only where links.ts sends them
// (web and mail addresses, files of this folder in the viewer, a sandbox run's files, places in the same text).
// The one image source allowed is an image saved by a sandbox run in this folder, which the
// authenticated /api/artifacts endpoint serves after validating its id and name.
import { createContext, Fragment, memo, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react'
import { continuedList, useSectionCount } from './MarkdownSections'
import { renderToString } from 'katex'
import { KATEX, MathMacros, macrosKey } from './MathMacros'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
// Copying a selection that contains typeset mathematics puts its LaTeX source, between $ or $$, in plain text.
import 'katex/contrib/copy-tex'
import { GFM, literalLine, LONG_TEXT, normalizeMath, normalizeMathBlocks, remarkCitations, remarkDocumentLines, remarkPaperLinks, remarkRepositoryLinks, snippet, splitBlocks, splitSections, type PaperLinks, type Section } from '../mathtext'
import type { PluggableList } from 'unified'
import { experimentChart, experimentImage } from '../artifacts'
import { ChartBlock, RunChart, chartFence, hasChartImage } from './Chart'
import { EmailDraft, emailFence } from './EmailDraft'
import { api, REFRESH_CITATIONS, type DocumentCitation } from '../api'
import { citationChat, citationTarget, openViewer, parse, useRoute, viewerHref, type ViewerTarget } from '../router'
import { FolderBase, linkedImage, linkedTarget, mayBeLinked, ReplyFolder } from '../linkedFile'
import { folderVersion } from '../format'
import { fileName, linkTarget, type Place } from '../links'
import { getState } from '../store'
import { CopyButton, useLoad } from './common'
import { CreateFile } from './BlockFile'
import { FileIcon } from './Icons'
import { numberTicks, type TickRows } from '../tickTables'
import { rehypeTickTables, TickAllCell, TickCell, TickProvider } from './TickTables'
import { highlight, languageOfFence, MAX_COLOURED, type Language } from '../highlight'
import type { Element } from 'hast'
import './CodeEditor.css'

export { MathMacrosProvider } from './MathMacros'

// -- rendering ---------------------------------------------------------------------

export const sourceLink = (url: string) => globalThis.customElements?.get('square-commands') && /^#square-source-([0-9a-f]{32})$/.exec(url)?.[1]

/** Image sources drawn in the text: a figure or a chart a sandbox run saved. Other sources and link targets are kept
 * when links.ts can send them somewhere (MarkdownLink); '' otherwise, and a link's text is shown alone. */
const safeUrl = (base: string) => (url: string, key: string) =>
  (key === 'href' && sourceLink(url) && url) ||
  (key === 'src' && (experimentImage(url) || experimentChart(url))) || (linkTarget(url, base).kind === 'text' ? '' : url)

type AnchorProps = ComponentProps<'a'>

/** The jobs a text reports on: a place it links to is looked for in the files as they read them. */
export const ReportJobs = createContext<string[]>([])

/** A link of the text, where links.ts sends it. `base`: the folder its relative links start from. */
function MarkdownLink({ href, base, children, ...props }: AnchorProps & { base: string }) {
  const target = href ? linkTarget(href, base) : null
  if (!target || target.kind === 'text') return <>{children}</>
  if (target.kind === 'file') return <FileLink {...props} path={target.path} lines={target.lines} page={target.page}>{children}</FileLink>
  if (target.kind === 'anchor') {
    // A place in the same text (a footnote and its way back). The app's address is its own: following the link
    // scrolls to the place instead of changing the address.
    const jump = (event: MouseEvent<HTMLAnchorElement> | KeyboardEvent<HTMLAnchorElement>) => {
      event.preventDefault()
      const text = event.currentTarget.closest('.prose, .prose-inline')
      text?.querySelector('#' + CSS.escape(target.id))?.scrollIntoView({ block: 'center' })
    }
    return <a {...props} role="link" tabIndex={0} onClick={jump}
      onKeyDown={event => { if (event.key === 'Enter') jump(event) }}>{children}</a>
  }
  return <a {...props} href={target.href} target="_blank"
    rel={target.kind === 'web' ? 'noopener noreferrer nofollow' : 'noopener noreferrer'}>{children}</a>
}

/** A file of the open folder, opened in the viewer beside the text as a citation is. Its address can still be opened
 * in another tab or copied. In the desktop app, a link of a reply is first looked for in the linked folder. */
function FileLink({ path, lines, page, title, children, ...props }: AnchorProps & { path: string } & Place) {
  const route = useRoute()
  const base = useContext(FolderBase), reply = useContext(ReplyFolder), jobs = useContext(ReportJobs)
  // A report names the source relative to the open folder. The viewer
  // expects the full path, even if a place lookup fails or opens in a new tab.
  const workspace = jobs.length ? getState().status?.workspace_path : ''
  const place = { ...(lines && { lines }), ...(page && { place: { page, y: 0 } }) }
  const target: ViewerTarget = base === null ? { kind: 'file', path: workspace ? workspace + '/' + path : path, ...place } : { kind: 'folder', path, folder: base, ...place }
  const at = lines ? (lines.end > lines.start ? `, lines ${lines.start}–${lines.end}` : `, line ${lines.start}`) : page ? `, page ${page}` : ''
  return <a {...props} href={viewerHref(route, target)} title={title || path + at} onClick={event => {
    if (base === null && mayBeLinked(reply) && !jobs.length) {
      event.preventDefault()
      event.stopPropagation()
      const chat = route.id
      void linkedTarget(path, reply).then(({ target, note }) => { if (parse(window.location.hash).id === chat) openViewer({ ...target, ...place }, { note }) })
      return
    }
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    event.stopPropagation()
    if (!at || !jobs.length) { openViewer(target); return }
    // A report names the lines of the version it read: the file opens where they are now.
    api.reportPlace(path, jobs, lines).then((now) => {
      const note = now.state === 'edited' ? 'These lines were edited after the report.'
        : now.state === 'removed' ? 'The lines the report speaks of are no longer in this file. They stood here.' : ''
      openViewer({ ...target, path: now.path, ...(now.start && now.end && { lines: { start: now.start, end: now.end } }) }, { note, reread: true })
    }, () => openViewer(target, { note: 'The current location could not be verified. Showing the original position.', reread: true }))
  }}>{children}</a>
}

/** An image that a reply, or a file of the linked folder, shows: drawn when the linked folder has it, once it comes near
 * the screen; `children`, its link, otherwise. */
function LinkedImage({ path, alt, children }: { path: string; alt?: string; children: ReactNode }) {
  const base = useContext(FolderBase), reply = useContext(ReplyFolder), route = useRoute()
  const folder = base ?? reply
  const place = useRef<HTMLSpanElement>(null)
  const [image, setImage] = useState<{ url: string; folder: string } | null>(null)
  useEffect(() => {
    setImage(null)
    if (!mayBeLinked(folder) || !place.current) return
    let active = true
    const observer = new IntersectionObserver(seen => {
      if (!seen.some(entry => entry.isIntersecting)) return
      observer.disconnect()
      linkedImage(path, folder).then(found => { if (active) setImage(found) }, () => { /* its link stays */ })
    }, { rootMargin: '100% 0px' })
    observer.observe(place.current)
    return () => { active = false; observer.disconnect() }
  }, [path, folder])
  if (!mayBeLinked(folder)) return children
  if (!image) return <span ref={place}>{children}</span>
  const target: ViewerTarget = { kind: 'folder', path, folder: image.folder }
  return <a href={viewerHref(route, target)} title={path + ' · linked folder'} onClick={event => {
    event.preventDefault()
    event.stopPropagation()
    openViewer(target)
  }}><img className="experiment-inline" src={image.url} alt={alt || fileName(path)} /></a>
}

export function SourceLink({ token, label }: { token: string; label: ReactNode }) {
  const chat = citationChat(useRoute())
  return <PassageLink key={JSON.stringify([chat, token])} chat={chat} token={token} label={label} />
}

// Switching conversations must also close the previous passage and discard its text.
function PassageLink({ chat, token, label }: { chat: ReturnType<typeof citationChat>; token: string; label: ReactNode }) {
  const [open, setOpen] = useState(false)
  return <span>
    <button type="button" className="document-cite" aria-expanded={open} onClick={() => setOpen(!open)}><FileIcon size={13} />{label}</button>
    {open && <SourcePassage chat={chat} token={token} />}
  </span>
}

/** The passages on the page: one opened in a reply being written is there at once when the saved reply takes its place. */
const passages = new Map<string, Awaited<ReturnType<typeof api.repositoryPassage>>>()

/** A passage of the linked folder in the version the Assistant read, asked for when it is shown. */
export function SourcePassage({ chat, token }: { chat: ReturnType<typeof citationChat>; token: string }) {
  const name = chat + ':' + token
  const [excerpt, setExcerpt] = useState(() => passages.get(name))
  const [error, setError] = useState(false)
  useEffect(() => {
    if (!chat) return
    let active = true
    api.repositoryPassage(chat, token).then(data => { if (active) { passages.set(name, data); setExcerpt(data) } })
      .catch(() => { if (active) setError(true) })
    return () => { active = false; passages.delete(name) }
  }, [chat, token])
  return <span className="source-passage" role="status">
    {!chat || error ? 'This version is unavailable. Ask Square to inspect it again.' : !excerpt ? 'Opening version…' :
      <><strong>{excerpt.path} · {excerpt.first_line}–{excerpt.last_line}</strong>
        <small title={'Version ' + excerpt.digest}>As read in {folderVersion(excerpt.view)}</small><code>{excerpt.text}</code></>}
  </span>
}

const inlineText = ({ children }: { children?: ReactNode }) => <>{children}</>
type HastNode = { type: string; value?: string; children?: HastNode[] }
const hastText = (node?: HastNode): string => node ? (node.value ?? (node.children || []).map(hastText).join('')) : ''
/** The language a code block's fence names (```python → 'python'), or null. */
function fenceName(pre: unknown): string | null {
  const code = (pre as HastElement | undefined)?.children?.[0]
  const classes = code?.tagName === 'code' ? code.properties?.className : undefined
  const name = Array.isArray(classes) ? classes.map(String).find((item) => item.startsWith('language-')) : undefined
  return name ? name.slice('language-'.length) : null
}

/** A fenced block whose info string names a language the file viewer colours (```julia, ```cpp, ```py), short enough
 * to colour: its text and language. Any other block stays plain. */
function colouredFence(pre?: Element): { text: string; language: Language } | undefined {
  const code = pre?.children[0]
  if (code?.type !== 'element' || code.tagName !== 'code') return
  const classes = code.properties.className
  const name = Array.isArray(classes) ? classes.map(String).find(item => item.startsWith('language-')) : undefined
  const language = name ? languageOfFence(name.slice('language-'.length)) : null
  if (!language) return
  const text = hastText(code as HastNode)
  return text.length > MAX_COLOURED ? undefined : { text, language }
}

// The coloured HTML escapes all of the text; its only markup is <span class="tok-…">.
const ColouredCode = memo(function ColouredCode({ text, language }: { text: string; language: Language }) {
  const html = useMemo(() => highlight(text, language), [text, language])
  return <code className={'language-' + language} dangerouslySetInnerHTML={{ __html: html }} />
})

type HastElement = { type: string; value?: string; tagName?: string; properties?: Record<string, unknown>; children?: HastElement[] }
const NUMERIC = /^[\s~≈<>≤≥±+−-]*[€$£¥]?\s?\d[\d\s.,'’]*(?:[eE×][\s\d^{}−+-]*)?\s?(?:%|‰|[€$£¥]|[a-zA-Zµ°]{1,4})?\**$/

/** Columns whose every body cell is a number are set flush right, header included, unless the table says otherwise. */
function rehypeNumericColumns() {
  const cells = (row: HastElement) => (row.children || []).filter(cell => cell.tagName === 'td' || cell.tagName === 'th')
  const visit = (node: HastElement) => {
    if (node.tagName === 'table') {
      const rows = (node.children || []).flatMap(part => part.tagName === 'tr' ? [part] : (part.children || []).filter(row => row.tagName === 'tr'))
      const body = rows.filter(row => cells(row).some(cell => cell.tagName === 'td'))
      const width = Math.max(0, ...rows.map(row => cells(row).length))
      for (let column = 0; column < width; column++) {
        const values = body.map(row => hastText(cells(row)[column]).trim().replace(/^\*\*|\*\*$/g, '')).filter(Boolean)
        if (!values.length || !values.every(value => NUMERIC.test(value))) continue
        for (const row of rows) {
          const cell = cells(row)[column]
          if (cell && !cell.properties?.align && !cell.properties?.style) cell.properties = { ...cell.properties, className: ['numeric'] }
        }
      }
      return
    }
    for (const child of node.children || []) visit(child)
  }
  return (tree: unknown) => visit(tree as HastElement)
}

const CLOSING = '.,;:!?)]}’”»…'

/** What closes a formula in the line (a comma, a full stop, a bracket) is kept in one box with it, where no line breaks
 * between the two (content.css, .formula-end). */
function rehypeFormulaEnds() {
  const visit = (node: HastElement) => {
    const children = node.children
    if (!children) return
    for (let at = 0; at < children.length; at++) {
      const child = children[at], next = children[at + 1]
      if (!([] as unknown[]).concat(child.properties?.className).includes('katex')) { visit(child); continue }
      const text = next?.type === 'text' ? next.value || '' : ''
      let end = 0
      while (end < text.length && CLOSING.includes(text[end])) end++
      if (!end) continue
      next.value = text.slice(end)
      children[at] = { type: 'element', tagName: 'span', properties: { className: ['formula-end'] }, children: [child, { type: 'text', value: text.slice(0, end) }] }
    }
  }
  return (tree: unknown) => visit(tree as HastElement)
}

// A command KaTeX does not know (\cE, \Tr: a macro of the writer's own) is shown as its name, upright, instead of the
// formula's raw source. Which names KaTeX knows is learnt once per name.
const known = new Map<string, boolean>()
function unknownCommand(name: string, macros: Record<string, unknown>) {
  if (('\\' + name) in macros) return false
  let defined = known.get(name)
  if (defined === undefined) {
    try { renderToString('\\' + name, { ...KATEX, throwOnError: true }); defined = true }
    catch (error) { defined = !/Undefined control sequence/.test(String((error as Error).message)) }
    known.set(name, defined)
  }
  return !defined
}

function rehypeUnknownMacros(settings: { macros: Record<string, string | object> }) {
  const visit = (node: HastElement) => {
    const classes = node.properties?.className
    if (Array.isArray(classes) && (classes.includes('math-inline') || classes.includes('math-display'))) {
      for (const match of hastText(node as HastNode).matchAll(/(?<!\\)\\([A-Za-z]+)/g)) {
        if (unknownCommand(match[1], settings.macros)) settings.macros['\\' + match[1]] = `\\textrm{${match[1]}}`
      }
      return
    }
    for (const child of node.children || []) visit(child)
  }
  return (tree: unknown) => visit(tree as HastElement)
}

/** Less than this out of view (rounded widths) is nothing to scroll to. */
const SHORT_OF_END = 2
const atEnd = (formula: HTMLElement) => formula.scrollLeft + formula.clientWidth >= formula.scrollWidth - SHORT_OF_END

// A displayed formula is set larger than the text around it: down to this share of its size it still reads easily.
const SMALLEST_FORMULA = 0.75

/** The share of its size at which a display formula fits its column (above 1, it fits with room). KaTeX puts the number
 * of an equation over the right edge, outside the formula's width: the formula is centred, so room is kept on both sides. */
function fittingShare(formula: HTMLElement) {
  const number = formula.classList.contains('katex-broken') ? null : formula.querySelector('.katex-html > .tag')
  const parts = number ? [...formula.querySelectorAll('.katex-html > .base')].map((part) => part.getBoundingClientRect()) : []
  if (!number || !parts.length) return formula.clientWidth / Math.max(1, formula.scrollWidth - 1)
  // Its rows, when it has several, are not of one length.
  const wide = Math.max(...parts.map((part) => part.right)) - Math.min(...parts.map((part) => part.left))
  return formula.clientWidth / (wide + 2 * number.getBoundingClientRect().width + parseFloat(getComputedStyle(formula).fontSize))
}

/** A display formula wider than its column is set smaller, down to SMALLEST_FORMULA. One that would need less is broken
 * after its relations and operators instead, as in a line of text; what still does not fit (a matrix, a long fraction)
 * scrolls sideways, its right edge fading while more of it is hidden. */
function useWideFormulas(box: RefObject<HTMLElement | null>, text: string | null) {
  useEffect(() => {
    const root = box.current
    if (!root || text === null || !text.includes('$$') || typeof ResizeObserver === 'undefined') return
    // The column's width and the text's size each formula was last fitted to: only a change of one measures it again.
    const fitted = new Map<HTMLElement, string>()
    // Every formula is measured first, then marked: marking one before measuring the next made the browser lay the
    // whole conversation out again for each formula.
    const fit = () => {
      const font = getComputedStyle(root).fontSize
      const changed = [...root.querySelectorAll<HTMLElement>('.katex-display')]
        .map((formula) => ({ formula, place: formula.clientWidth + ' ' + font }))
        .filter(({ formula, place }) => fitted.get(formula) !== place)
      for (const { formula } of changed) { formula.style.fontSize = ''; formula.classList.remove('katex-broken', 'katex-beside', 'katex-wide') }
      let tight = changed.map(({ formula }) => ({ formula, size: 1, share: fittingShare(formula) })).filter(({ share }) => share < 1)
      // A formula in one box has nowhere to break.
      const broken = tight.filter(({ formula, share }) => share < SMALLEST_FORMULA && formula.querySelectorAll('.katex-html > .base').length > 1)
      for (const { formula } of broken) formula.classList.add('katex-broken')
      for (const item of broken) item.share = fittingShare(item.formula)
      // The width does not follow the size exactly (glyph widths are rounded, and in a matrix that adds up): measured
      // again until it fits, or cannot be set smaller.
      while (tight.length) {
        for (const item of tight) item.size = Math.max(SMALLEST_FORMULA, item.size * Math.min(1, item.share) * 0.995)
        for (const { formula, size } of tight) formula.style.fontSize = size + 'em'
        for (const item of tight) item.share = fittingShare(item.formula)
        tight = tight.filter(({ size, share }) => share < 1 && size > SMALLEST_FORMULA)
      }
      // The number of one that still does not fit follows it, which can be enough; otherwise it scrolls with it.
      const over = changed.map(({ formula }) => fittingShare(formula) < 1)
      changed.forEach(({ formula }, index) => formula.classList.toggle('katex-beside', over[index]))
      const left = changed.map(({ formula }) => ({ hidden: formula.scrollWidth > formula.clientWidth + SHORT_OF_END, end: atEnd(formula) }))
      changed.forEach(({ formula, place }, index) => {
        fitted.set(formula, place)
        formula.classList.toggle('katex-wide', left[index].hidden)
        formula.classList.toggle('katex-end', left[index].end)
      })
    }
    const scrolled = (event: Event) => {
      const formula = event.target as HTMLElement
      if (formula.classList?.contains('katex-display')) formula.classList.toggle('katex-end', atEnd(formula))
    }
    // Measured before the fonts of the formulas arrived, a width is another font's.
    const fonts = () => { fitted.clear(); fit() }
    const observer = new ResizeObserver(fit)
    observer.observe(root)
    root.addEventListener('scroll', scrolled, true)
    document.fonts?.addEventListener('loadingdone', fonts)
    fit()
    return () => {
      observer.disconnect()
      root.removeEventListener('scroll', scrolled, true)
      document.fonts?.removeEventListener('loadingdone', fonts)
    }
  }, [box, text])
}

// Share concurrent lookups. A working manuscript can change between openings of the chat.
const citations = new Map<string, Promise<DocumentCitation>>()
function citationInfo(id: string, chat: string | null, start: number, end: number) {
  const key = chat ? [chat, id, start, end].join(':') : id
  const known = citations.get(key)
  if (known) return known
  const pending = api.document(id, chat, { start, end }).finally(() => citations.delete(key))
  citations.set(key, pending)
  return pending
}

function DocumentLink({ id, start, end, flagged, onPassage }: {
  id: string; start: number; end: number; flagged?: boolean; onPassage?: () => void
}) {
  const route = useRoute()
  const chat = citationChat(route)
  const { data, error, reload } = useLoad(() => citationInfo(id, chat, start, end), [id, chat, start, end])
  useEffect(() => {
    if (!chat) return
    window.addEventListener(REFRESH_CITATIONS, reload)
    return () => window.removeEventListener(REFRESH_CITATIONS, reload)
  }, [chat, reload])
  const source = error ? undefined : data?.source
  const title = source?.path.split('/').pop() || data?.title || (error ? 'Unavailable document' : 'Document')
  const target = citationTarget({ id, lines: { start, end } }, source)
  const shown = target.lines!
  const lines = shown.start === shown.end ? String(shown.start) : `${shown.start}–${shown.end}`
  if (error && onPassage) return <button type="button" className={'cite' + (flagged ? ' cite-flagged' : '')}
    onClick={onPassage} title="Show the saved passage">Saved passage:{lines}</button>
  return <a className={'document-cite' + (flagged ? ' cite-flagged' : '')} href={viewerHref(route, target)}
    title={error || (flagged ? 'Flagged citation. ' : '') + `Open ${source?.path || title} at ${shown.start === shown.end ? 'line' : 'lines'} ${lines}`}
    onClick={event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      event.stopPropagation()
      openViewer(target)
    }}><FileIcon size={13} />{title}<span className="document-cite-lines">:{lines}</span></a>
}

type Props = {
  children: string
  className?: string
  onCite?: (ref: string) => void
  flagged?: Set<string>
  inline?: boolean
  mathProse?: boolean
  papers?: PaperLinks
  /** Text the person typed: mathematics KaTeX cannot read keeps the text colour instead of error red. */
  quiet?: boolean
  /** Text still being written: a chart block whose JSON is not complete yet waits instead of reporting an error. */
  live?: boolean
  /** `children` already went through normalizeMath (the blocks of Markdown notes, numbered together). */
  prepared?: boolean
  /** Task list boxes can be clicked (Markdown notes: the viewer ticks the box in the file). */
  tasks?: boolean
  /** The folder, relative to the open folder, that the text's relative links start from: a Markdown file's or a
   * notebook's own folder. By default the open folder, from which answers name files. */
  linkBase?: string
  /** The text is itself inside a link (a conversation's row): its own links are shown as their text. */
  unlinked?: boolean
  /** A long text appears from its end (a conversation, read from its end) instead of from its start. */
  fromEnd?: boolean
  /** Asked once, as the text comes: whether to put all of it on the page at once, however long. */
  atOnce?: () => boolean
  /** Typeset and keep one section of the text (or the whole of a short one, 0) without drawing anything: Warmup. */
  only?: number
  /** The text may be a typo check's report: the ☐ column of its tables becomes tickboxes when `onSendTicked` is
   * given (a conversation, the check's page beside it), and is left out otherwise. Any other text keeps its ☐. */
  ticks?: boolean
  tickRows?: TickRows
  /** Sends the ticked corrections of a typo check's report; resolves to whether the message was sent. */
  onSendTicked?: (text: string) => Promise<boolean>
}

const FIRST_CHARS = 1200

export const Markdown = memo(function Markdown({ children, className, onCite, flagged, inline, mathProse, papers, quiet, live, only, fromEnd, atOnce, prepared, tasks, linkBase = '', unlinked, ticks, tickRows, onSendTicked }: Props) {
  const macros = useContext(MathMacros)
  const katex = useMemo(() => ({ ...KATEX, macros: { ...macros }, ...(quiet ? { errorColor: 'currentColor' } : {}) }), [macros, quiet])
  const components = useMemo<Components>(() => ({
    a: unlinked ? inlineText : ({ node: _node, href, children: label, ...props }) => {
      const token = href && sourceLink(href)
      return token ? <SourceLink token={token} label={label} />
        : <MarkdownLink {...props} href={href} base={linkBase}>{label}</MarkdownLink>
    },
    // A figure or a chart a sandbox run saved, placed in the text where it supports the argument.
    img: ({ src, alt }) => {
      // An image with no source is a slip of the writer, not something the reader should be told about.
      if (typeof src !== 'string' || !src) return null
      if (experimentChart(src)) return inline ? <span className="img-alt">(chart{alt ? `: ${alt}` : ''})</span>
        : <RunChart url={src} caption={alt || undefined} />
      if (experimentImage(src)) return <img className="experiment-inline" src={src} alt={alt || 'Sandbox figure'} loading="lazy" />
      // A file of this folder or of a run that the text does not draw (a PDF, an image of the folder): a link opens it.
      const target = linkTarget(src, linkBase)
      if (target.kind === 'file' || target.kind === 'run') {
        const label = alt || fileName(src)
        if (unlinked) return <>{label}</>
        const link = <MarkdownLink href={src} base={linkBase}>{label}</MarkdownLink>
        return target.kind === 'file' && !inline ? <LinkedImage path={target.path} alt={alt}>{link}</LinkedImage> : link
      }
      return <span className="img-alt">(image{alt ? `: ${alt}` : ''} not loaded)</span>
    },
    // A ```chart block is drawn and an ```email block is a letter; any other code block keeps its exact text one click
    // away, coloured as in the file viewer when its fence names a language the viewer knows, and in a reply can be
    // saved as a file (BlockFile.tsx).
    ...(inline ? {} : { p: ({ node, children }) => hasChartImage(node, url => !!experimentChart(url)) ? <div>{children}</div> : <p>{children}</p>,
      pre: ({ node, children: code }) => {
      const source = chartFence(node)
      if (source !== undefined) return <ChartBlock source={source} live={live} />
      if (!quiet) {
        const draft = emailFence(node)
        if (draft !== undefined) return <EmailDraft source={draft} live={live} />
      }
      const text = () => hastText(node as HastNode | undefined)
      const coloured = colouredFence(node)
      return <div className="md-code">
        <pre>{coloured ? <ColouredCode text={coloured.text} language={coloured.language} /> : code}</pre>
        <div className="code-actions">
          <CreateFile text={text} fence={fenceName(node)} />
          <CopyButton className="code-copy" label="Copy" title="Copy this code" text={text} />
        </div>
      </div>
    } }),
    // A task box of Markdown notes: the click reaches the notes (components/Notes.tsx), which tick it in the file.
    ...(tasks ? { input: ({ node: _node, ...props }) => props.type === 'checkbox'
      ? <input type="checkbox" className="task-box" checked={!!props.checked} readOnly
          aria-label={props.checked ? 'Done (click to untick)' : 'To do (click to tick)'} />
      : <input {...props} /> } : {}),
    // Compact previews keep heading text and inline math without heading size.
    ...(inline ? { p: inlineText, h1: inlineText, h2: inlineText, h3: inlineText,
      h4: inlineText, h5: inlineText, h6: inlineText } : {}),
    // The box column of a typo check's tables (TickTables.tsx): tickboxes in a conversation, left out elsewhere.
    td: ({ node: _node, ...props }) => {
      const fields = props as Record<string, unknown>
      return fields['data-tick'] !== undefined ? <TickCell id={String(fields['data-tick'])} /> : <td {...props} />
    },
    th: ({ node: _node, ...props }) => {
      const fields = props as Record<string, unknown>
      return fields['data-tick-all'] !== undefined ? <TickAllCell rows={String(fields['data-tick-all'])} /> : <th {...props} />
    },
    cite: (props) => {
      const fields = props as Record<string, unknown>
      const ref = String(fields['data-cite'] || '')
      const bad = flagged?.has(ref)
      if (fields['data-document']) {
        const id = String(fields['data-document'])
        return <DocumentLink key={ref} id={id} start={Number(fields['data-start'])} end={Number(fields['data-end'])}
          flagged={bad} onPassage={onCite && (() => onCite(ref))} />
      }
      return (
        <button type="button" className={'cite' + (bad ? ' cite-flagged' : '')}
          title={bad ? 'The controller flagged this citation' : 'Show the cited passage'}
          onClick={() => onCite?.(ref)}>
          {ref}
        </button>
      )
    },
  }), [onCite, flagged, inline, live, quiet, tasks, linkBase, unlinked])
  const source = useMemo(() => {
    const text = tickRows ? numberTicks(children || '', tickRows) : children || ''
    return prepared ? text : normalizeMath(text, mathProse)
  }, [children, mathProse, prepared, tickRows])
  const plugins = useMemo<PluggableList>(() => {
    const list: PluggableList = [[remarkGfm, GFM], remarkMath]
    if (!inline && !quiet) list.push(remarkDocumentLines)
    if (!inline && !quiet && globalThis.customElements?.get('square-commands')) list.push(remarkRepositoryLinks)
    if (onCite) list.push(remarkCitations)
    if (papers?.size) list.push([remarkPaperLinks, papers])
    return list
  }, [onCite, papers, inline, quiet])
  const Wrapper = inline ? 'span' : 'div'
  const box = useRef<HTMLElement>(null)
  useWideFormulas(box, inline ? null : source)
  // The typeset text: parsed, with its mathematics set by KaTeX, once per text and settings. A text drawn before (a
  // conversation opened again) takes its earlier result instead of setting it again (a long literature review is a
  // third of a second of KaTeX). Texts whose links call back into the page (citations) are set each time.
  // A long text is typeset in sections (mathtext's splitSections), each kept on its own: put end to end they are the
  // text typeset whole, and each is small enough to be prepared ahead without freezing the page (Warmup, `only`).
  // A text set each time (citations, flags, a text still arriving) is set whole and never in sections: its result is
  // not kept, so each section put on the page would set the whole text again, once a frame.
  const whole = !!(onCite || flagged || papers?.size || live)
  const sections = useMemo(() => (inline || whole || source.length <= LONG_TEXT ? null : splitSections(source)), [inline, whole, source])
  // How many sections are on the page: at first those holding the first FIRST_CHARS characters the reader sees (the
  // end of the text in a conversation, its start elsewhere), then more at each frame.
  const [all] = useState(() => !!atOnce?.())
  const first = useMemo(() => {
    if (!sections || all) return sections?.length ?? 0
    let chars = 0, n = 0
    while (n < sections.length && chars < FIRST_CHARS) chars += sections[fromEnd ? sections.length - 1 - n++ : n++].text.length
    return n
  }, [sections, fromEnd, all])
  const count = useSectionCount(sections && only === undefined ? sections.length : 0, first, box, fromEnd)
  const tree = useMemo(() => {
    const make = (text: string) => ReactMarkdown({
      remarkPlugins: plugins, components, urlTransform: safeUrl(linkBase), children: text,
      rehypePlugins: [rehypeNumericColumns, ...(ticks ? [[rehypeTickTables, { bound: !!tickRows }] as [typeof rehypeTickTables, { bound: boolean }]] : []),
        [rehypeUnknownMacros, katex], [rehypeKatex, katex], rehypeFormulaEnds],
    })
    if (whole) return only === undefined ? make(source) : null
    const key = (text: string, cont = false) => [inline ? 'i' : 'b', quiet ? 'q' : '', cont ? 'c' : '', ticks ? (tickRows ? 'tb' : 't') : '', linkBase, unlinked ? 'u' : '', macrosKey(macros), text].join('\u0000')
    if (!sections) return only === undefined || only === 0 ? typesetOnce(key(source), source.length, () => make(source)) : null
    const one = (section: Section) => typesetOnce(key(section.text, section.cont), section.text.length,
      () => (section.cont ? continuedList(make(section.text)) : make(section.text)))
    if (only !== undefined) { if (sections[only]) one(sections[only]); return null }
    // Only the sections put on the page so far (see `count` above) are typeset and drawn.
    const hidden = sections.length - Math.min(count, sections.length)
    return sections.map((section, index) => (fromEnd ? index >= hidden : index < sections.length - hidden)
      ? <Fragment key={index}>{one(section)}</Fragment> : null)
  }, [plugins, components, source, sections, only, count, fromEnd, katex, whole, inline, quiet, macros, ticks, linkBase, unlinked])
  if (only !== undefined) return null
  return (
    <Wrapper ref={box as RefObject<HTMLDivElement & HTMLSpanElement>} className={(inline ? 'prose-inline' : 'prose') + (className ? ' ' + className : '')}>
      {inline || !ticks ? tree : <TickProvider key={source} rows={tickRows} onSend={onSendTicked}>{tree}</TickProvider>}
    </Wrapper>
  )
})

// Typeset texts kept for the next drawing, the most recently used last, up to a total of TYPESET_CHARS characters.
const TYPESET_CHARS = 3_000_000
const typeset = new Map<string, { tree: ReactNode; size: number }>()
let typesetSize = 0
function typesetOnce(key: string, size: number, make: () => ReactNode) {
  const kept = typeset.get(key)
  if (kept) { typeset.delete(key); typeset.set(key, kept); return kept.tree }
  const tree = make()
  if (size > TYPESET_CHARS / 4) return tree
  typeset.set(key, { tree, size })
  typesetSize += size
  for (const [old, entry] of typeset) {
    if (typesetSize <= TYPESET_CHARS) break
    typeset.delete(old)
    typesetSize -= entry.size
  }
  return tree
}

/** One line of text with its mathematics typeset, shortened safely. `unlinked`: the line is itself inside a link. */
export function Inline({ children, limit, className, mathProse, unlinked }: { children: string; limit?: number; className?: string; mathProse?: boolean; unlinked?: boolean }) {
  const text = limit ? snippet(children, limit) : children.replace(/\s+/g, ' ').trim()
  return <Markdown inline mathProse={mathProse} unlinked={unlinked} className={className}>{text}</Markdown>
}

/** One line of a card the Assistant fills in, with its formulas and its code set and nothing else: no link, no markup. */
export function Literal({ children }: { children: string }) {
  return <Markdown inline prepared unlinked>{literalLine(children)}</Markdown>
}

export function StreamingMarkdown({ text, className }: { text: string; className?: string }) {
  // Prepared together: equation numbers go on from one block to the next, as they will in the saved text.
  const blocks = useMemo(() => normalizeMathBlocks(splitBlocks(text)), [text])
  return (
    <div className={'streaming' + (className ? ' ' + className : '')}>
      {blocks.map((block, index) => <Markdown key={index} live prepared>{block}</Markdown>)}
    </div>
  )
}
