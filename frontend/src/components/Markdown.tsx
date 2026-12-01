// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Markdown with typeset mathematics. Model and source text is untrusted:
// no raw HTML, no external images, KaTeX with trust disabled, and only http(s)/mailto links.
// The one image source allowed is an image saved by a sandbox run in this folder, which the
// authenticated /api/artifacts endpoint serves after validating its id and name.
import { memo, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { KATEX, MathMacros } from './MathMacros'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
// Copying a selection that contains typeset mathematics puts its LaTeX source, between $ or $$, in plain text.
import 'katex/contrib/copy-tex'
import { normalizeMath, remarkCitations, remarkDocumentLines, remarkPaperLinks, snippet, splitBlocks, type PaperLinks } from '../mathtext'
import type { PluggableList } from 'unified'
import { experimentChart, experimentImage } from '../artifacts'
import { ChartBlock, RunChart, chartFence, hasChartImage } from './Chart'
import { EmailDraft, emailFence } from './EmailDraft'
import { api, REFRESH_CITATIONS, type DocumentCitation } from '../api'
import { citationChat, citationTarget, openViewer, useRoute, viewerHref } from '../router'
import { CopyButton, useLoad } from './common'
import { FileIcon } from './Icons'

export { MathMacrosProvider } from './MathMacros'

// -- rendering ---------------------------------------------------------------------

const safeUrl = (url: string) => (/^(https?:|mailto:)/i.test(url) ? url : experimentImage(url) || experimentChart(url))
const inlineText = ({ children }: { children?: ReactNode }) => <>{children}</>
type HastNode = { type: string; value?: string; children?: HastNode[] }
const hastText = (node?: HastNode): string => node ? (node.value ?? (node.children || []).map(hastText).join('')) : ''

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
}

export const Markdown = memo(function Markdown({ children, className, onCite, flagged, inline, mathProse, papers, quiet, live, prepared, tasks }: Props) {
  const macros = useContext(MathMacros)
  const katex = useMemo(() => ({ ...KATEX, macros: { ...macros }, ...(quiet ? { errorColor: 'currentColor' } : {}) }), [macros, quiet])
  const components = useMemo<Components>(() => ({
    a: ({ href, title, children: label }) => (
      <a href={href} title={title} target="_blank" rel="noopener noreferrer nofollow">{label}</a>
    ),
    // A figure or a chart a sandbox run saved, placed in the text where it supports the argument.
    img: ({ src, alt }) => (typeof src === 'string' && experimentChart(src) ? (inline ? <span className="img-alt">(chart{alt ? `: ${alt}` : ''})</span>
        : <RunChart url={src} caption={alt || undefined} />)
      : typeof src === 'string' && experimentImage(src)
      ? <img className="experiment-inline" src={src} alt={alt || 'Sandbox figure'} loading="lazy" />
      // An image with no source is a slip of the writer, not something the reader should be told about.
      : src ? <span className="img-alt">(image{alt ? `: ${alt}` : ''} not loaded)</span> : null),
    // A ```chart block is drawn and an ```email block is a letter; any other code block keeps its exact text one click away.
    ...(inline ? {} : { p: ({ node, children }) => hasChartImage(node, url => !!experimentChart(url)) ? <div>{children}</div> : <p>{children}</p>,
      pre: ({ node, children: code }) => {
      const source = chartFence(node)
      if (source !== undefined) return <ChartBlock source={source} live={live} />
      if (!quiet) {
        const draft = emailFence(node)
        if (draft !== undefined) return <EmailDraft source={draft} live={live} />
      }
      return <div className="md-code">
        <pre>{code}</pre>
        <CopyButton className="code-copy" label="Copy" title="Copy this code" text={() => hastText(node as HastNode | undefined)} />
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
  }), [onCite, flagged, inline, live, quiet, tasks])
  const source = useMemo(() => prepared ? children || '' : normalizeMath(children || '', mathProse), [children, mathProse, prepared])
  const plugins = useMemo<PluggableList>(() => {
    const list: PluggableList = [remarkGfm, remarkMath]
    if (!inline && !quiet) list.push(remarkDocumentLines)
    if (onCite) list.push(remarkCitations)
    if (papers?.size) list.push([remarkPaperLinks, papers])
    return list
  }, [onCite, papers, inline, quiet])
  const Wrapper = inline ? 'span' : 'div'
  return (
    <Wrapper className={(inline ? 'prose-inline' : 'prose') + (className ? ' ' + className : '')}>
      <ReactMarkdown
        remarkPlugins={plugins}
        rehypePlugins={[rehypeNumericColumns, [rehypeKatex, katex]]}
        components={components}
        urlTransform={safeUrl}
      >
        {source}
      </ReactMarkdown>
    </Wrapper>
  )
})

/** One line of text with its mathematics typeset, shortened safely. */
export function Inline({ children, limit, className, mathProse }: { children: string; limit?: number; className?: string; mathProse?: boolean }) {
  const text = limit ? snippet(children, limit) : children.replace(/\s+/g, ' ').trim()
  return <Markdown inline mathProse={mathProse} className={className}>{text}</Markdown>
}

export function StreamingMarkdown({ text, className }: { text: string; className?: string }) {
  const blocks = splitBlocks(text)
  return (
    <div className={'streaming' + (className ? ' ' + className : '')}>
      {blocks.map((block, index) => <Markdown key={index} live>{block}</Markdown>)}
    </div>
  )
}
