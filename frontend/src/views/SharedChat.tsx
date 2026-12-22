// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { Fragment, memo, useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import type { Element } from 'hast'
import { render as renderMath } from 'katex'
import 'katex/dist/katex.min.css'
import 'katex/contrib/copy-tex'
import { ChevronIcon, CommentIcon, DownloadIcon, FileIcon, NotebookIcon } from '../components/Icons'
import { Glyph, type Cover } from '../components/Glyph'
import { ChartBlock, chartFence, hasChartImage } from '../components/Chart'
import { EmailDraft, emailFence } from '../components/EmailDraft'
import { KATEX, MathMacros, MathMacrosProvider, withMacros } from '../components/MathMacros'
import { bytes } from '../format'
import { continuedList, useSectionCount } from '../components/MarkdownSections'
import { AsWritten } from '../components/AsWritten'
import { GFM, literalUnderscores, LONG_TEXT, normalizeMath, rehypeSides, remarkShallow, splitSections, tooDeep, type Section } from '../mathtext'
import { isSharedFigure, SharedFigure } from './SharedFigure'
import './SharedChat.css'

type SharedFile = { id: string; name: string; mime: string; size: number }
type Quote = { text: string; comment?: string; file?: boolean }
type Message = {
  role: string; title?: string; time?: string; text: string; files?: string[]; reply_to?: number | null; quotes?: Quote[]
}
type Run = { purpose?: string; status?: string; code: string; output?: string }
type Entry = { section?: string; title: string; text: string; files?: string[]; experiment?: Run }
type Snapshot = {
  title: string; messages: Message[]; notebook: Entry[]; files: SharedFile[]
  warnings?: string[]; math_macros?: Record<string, string>
}
type FileIndex = Map<string, SharedFile>
const base = location.pathname.replace(/\/$/, '')
const fileUrl = (file: SharedFile) => base + '/files/' + encodeURIComponent(file.id)
const fileFromMarkdown = (url: string, files: FileIndex) => {
  const id = /^(?:\.\/)?files\/([a-f0-9]{32})$/.exec(url)?.[1]
  return id ? files.get(id) : undefined
}

function sectionsOf(text: string, role?: string): Section[] {
  try {
    const source = normalizeMath(role === 'user' ? literalUnderscores(text) : text)
    return (source.length > LONG_TEXT && splitSections(source)) || [{ text: source, cont: false }]
  } catch { return [{ text, cont: false }] }
}

// Keep file links local to this snapshot. No workspace lookups, even for a document citation.
// ReactMarkdown renders raw HTML as inert text. Dropping those nodes loses inequalities like a<b>c.
const SharedSection = memo(function SharedSection({ section, role, files, katex }: {
  section: Section; role?: string; files: FileIndex; katex: typeof KATEX & { macros: Record<string, string | object> }
}) {
  const isChart = (url: string) => fileFromMarkdown(url, files)?.name.endsWith('.chart.json') ?? false
  // Let KaTeX build its DOM once. Round-tripping each formula through HTML,
  // a Markdown tree and React elements is expensive in a long conversation.
  const formula = (node: Element | undefined, displayMode: boolean) => {
    if (node?.tagName !== 'code') return
    const classes = node.properties.className
    if (!Array.isArray(classes) || !classes.includes('language-math')) return
    const source = node.children.map(child => child.type === 'text' ? child.value : '').join('')
    const Wrapper = displayMode ? 'div' : 'span'
    return <Wrapper ref={target => {
      if (!target) return
      try { withMacros(source, displayMode, katex.macros, macros => renderMath(source, target, { ...katex, macros, displayMode }))
        if (tooDeep(target)) throw new Error('nested too deep') }
      catch { target.textContent = source; target.className = 'katex-error' }
    }} />
  }
  const tree = ReactMarkdown({
    children: section.text, remarkPlugins: [[remarkGfm, GFM], remarkMath, remarkShallow], rehypePlugins: [rehypeSides],
    urlTransform: (url, key) => {
      if (fileFromMarkdown(url, files)) return url
      return key === 'href' && /^(https?:\/\/|mailto:)/i.test(url) ? url : ''
    },
    components: {
      p: ({ node, children }) => hasChartImage(node, isChart) ? <div>{children}</div> : <p>{children}</p>,
      code: ({ node, ...props }) => formula(node, false) ?? <code {...props} />,
      pre: ({ node, children }) => {
        const code = node?.children[0]
        const math = code?.type === 'element' && formula(code, true)
        if (math) return math
        const source = chartFence(node)
        if (source !== undefined) return <ChartBlock source={source} />
        if (role === 'assistant') {
          const draft = emailFence(node)
          if (draft !== undefined) return <EmailDraft source={draft} />
        }
        return <pre>{children}</pre>
      },
      a: ({ href, children }) => {
        if (!href) return <>{children}</>
        const file = fileFromMarkdown(href, files)
        return file ? <a href={fileUrl(file)} download={file.name}>{children}</a>
          : <a href={href} target="_blank" rel="noopener noreferrer nofollow">{children}</a>
      },
      img: ({ src, alt }) => {
        const file = typeof src === 'string' && fileFromMarkdown(src, files)
        if (file && file.name.endsWith('.chart.json')) return <TextPreview key={file.id} file={file} />
        return file && isSharedFigure(file) ? <SharedFigure file={file} url={fileUrl(file)} alt={alt || file.name} />
          : <span className="img-alt">{alt || 'Image'}</span>
      },
    },
  })
  return section.cont ? continuedList(tree) : tree
})

function SharedText(props: Parameters<typeof SetText>[0]) {
  return <AsWritten text={props.text}><SetText {...props} /></AsWritten>
}

function SetText({ text, role, files, sections, count }: {
  text: string; role?: string; files: FileIndex; sections?: Section[]; count?: number
}) {
  const macros = useContext(MathMacros)
  const katex = useMemo(() => ({ ...KATEX, macros: { ...macros } }), [macros])
  const parts = useMemo(() => sections ?? sectionsOf(text, role), [sections, text, role])
  // A notebook result opens on its own. Conversation messages share one frame budget.
  const shown = useSectionCount(count === undefined ? parts.length : 0, count)
  // Markdown normally inserts a newline between blocks. Copy-TeX reads the
  // DOM text, so retain that separator across independently rendered sections.
  return <div className="prose">{parts.slice(0, shown).map((section, index) =>
    <Fragment key={index}>
      {index > 0 && !section.cont && '\n'}
      <SharedSection section={section} role={role} files={files} katex={katex} />
    </Fragment>)}</div>
}

// Keep the preview small enough to open a long manuscript on a phone. Its download always has all bytes.
const PREVIEW_BYTES = 512 * 1024
const textFile = (file: SharedFile) => file.mime.startsWith('text/') ||
  /\.(?:tex|sty|cls|bib|md|txt|json|ipynb|yaml|yml|toml|csv|tsv|py|jl|sage|m|c|cpp|h|hpp|f|f90|r|sh|rs)$/i.test(file.name)

async function readPreview(file: SharedFile, signal: AbortSignal) {
  const response = await fetch(fileUrl(file), { signal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' })
  if (!response.ok || !response.body) throw new Error()
  const stream = response.body.getReader()
  const length = Math.min(file.size, file.name.endsWith('.chart.json') ? 16_000_000 : PREVIEW_BYTES)
  const data = new Uint8Array(length)
  let offset = 0
  try {
    while (offset < length) {
      const { done, value } = await stream.read()
      if (done) throw new Error()
      const part = value.subarray(0, length - offset)
      data.set(part, offset)
      offset += part.length
    }
  } finally {
    await stream.cancel()
  }
  const partial = file.size > length
  // UTF-16 documents from older editors carry a BOM. Keep UTF-8 sequences intact at a preview boundary.
  const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le'
    : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8'
  let text: string
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(data, { stream: partial })
  } catch {
    text = new TextDecoder('windows-1252').decode(data)
  }
  return { text, partial }
}

function TextPreview({ file }: { file: SharedFile }) {
  const [preview, setPreview] = useState<{ text: string; partial: boolean } | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    readPreview(file, controller.signal).then(value => {
      if (!controller.signal.aborted) setPreview(value)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [file])
  if (failed) return <p role="alert">This file preview could not be loaded.</p>
  if (!preview) return <p role="status">Loading file…</p>
  if (file.name.endsWith('.chart.json') && !preview.partial) return <ChartBlock source={preview.text} />
  return <>
    {preview.text ? <pre tabIndex={0} aria-label={file.name}>{preview.text}</pre> : <p>This file is empty.</p>}
    {preview.partial && <p>Showing the first {bytes(PREVIEW_BYTES)}. Download the file to read the rest.</p>}
  </>
}

function FileRow({ file }: { file: SharedFile }) {
  const [expanded, setExpanded] = useState(false)
  const previewId = useId()
  const title = <><FileIcon /><span>{file.name}</span></>
  return <li>
    <div className="shared-file-row">
      {textFile(file) ? <button type="button" className="shared-filename" aria-expanded={expanded}
        aria-controls={previewId} title={'Read ' + file.name} onClick={() => setExpanded(open => !open)}>{title}</button>
        : file.mime === 'application/pdf' ? <a className="shared-filename" href={fileUrl(file)} target="_blank"
          rel="noopener noreferrer" title={'Open ' + file.name + ' in a new tab'}>{title}</a>
        : <span className="shared-filename">{title}</span>}
      <small>{bytes(file.size)}</small>
      <a className="shared-download" href={fileUrl(file)} download={file.name} aria-label={'Download ' + file.name} title={'Download ' + file.name}>
        <DownloadIcon size={17} />
      </a>
    </div>
    <div className="shared-text-preview" id={previewId} hidden={!expanded}>{expanded && <TextPreview file={file} />}</div>
    {isSharedFigure(file) && <SharedFigure file={file} url={fileUrl(file)} alt={file.name} />}
  </li>
}

function FileLinks({ files }: { files: SharedFile[] }) {
  if (!files.length) return null
  return <ul className="shared-files">{files.map(file => <FileRow key={file.id} file={file} />)}</ul>
}

const EntryBody = memo(function EntryBody({ entry, files, sections, count }: {
  entry: Message | Entry; files: FileIndex; sections?: Section[]; count?: number
}) {
  const role = 'role' in entry ? entry.role : undefined
  const attachments = (entry.files || []).map(id => files.get(id)).filter((file): file is SharedFile => !!file)
  return <>
    {'quotes' in entry && entry.quotes?.map((quote, index) =>
      <div className="shared-quote" key={index}>
        <blockquote aria-label={quote.file ? 'Quoted file passage' : 'Quoted reply'}>
          {quote.file ? <pre>{quote.text}</pre> : <SharedText text={quote.text} files={files} />}
        </blockquote>
        {quote.comment && <SharedText text={quote.comment} role="user" files={files} />}
      </div>)}
    {entry.text && <SharedText text={entry.text} role={role} files={files} sections={sections} count={count} />}
    <FileLinks files={attachments} />
  </>
})

// Older snapshots also contain tool calls and route cards. A clarification
// is the one route that actually speaks to the reader.
function conversationMessages(messages: Message[]) {
  // Several messages can be queued before the first answer arrives. Keep every completed
  // answer with its own question. Older copies without an association retain their saved order.
  const groups: Message[][] = []
  const questions = new Map<number, Message[]>()
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user' || message.role === 'review') {
      const group = [message]
      groups.push(group)
      if (message.role === 'user') questions.set(index, group)
      continue
    }
    let reply: Message | undefined
    if (message.role === 'revision' ||
      (message.role === 'assistant' && (message.reply_to !== undefined || messages[index + 1]?.role !== 'tool'))) {
      if (message.text.trim() || message.files?.length) reply = message
    } else if (message.role === 'route' && message.title === 'Question') {
      const question = message.text.split(/\n\n(?:proposed|accepted|answered|dismissed|pending|done)(?:\n\n|$)/, 1)[0]
      if (question.trim()) reply = { ...message, role: 'assistant', text: question }
    }
    if (!reply) continue
    const owner = message.reply_to == null ? undefined : questions.get(message.reply_to)
    if (owner) owner.push(reply)
    else groups.push([reply])
  }
  return groups.flat()
}

const successLine = /^(?:ok|done|finished|complete|completed|ran)(?:\n\n|$)/i
const covers = new Map<string, Cover>([
  ['Proof', 'prove'], ['Proof check', 'proof_check'], ['Literature check', 'check'], ['Literature review', 'literature'],
  ['Review', 'referee'], ['Write-up', 'writeup'], ['Explanation', 'explain'], ['Typo', 'typo'],
])

function NotebookEntry({ title, cover, children }: {
  title: string; cover: Cover; children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  return <details className="shared-result" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <span aria-hidden="true" className={'route-cover mode-' + cover}><Glyph mode={cover} /></span>
      <span>{title}</span><ChevronIcon size={16} />
    </summary>
    {open && <div className="shared-result-body">{children}</div>}
  </details>
}

// Older snapshots used a fixed fence for arbitrary code. If there are multiple possible
// boundaries, show the original record verbatim instead of presenting code as output.
function legacyRun(text: string): Run | undefined {
  const opening = /(?:^|\n\n)~~~python\n/.exec(text)
  if (!opening) return
  const body = text.slice(opening.index + opening[0].length)
  const fence = /\n~~~(?=\n\n|$)/g
  const closing = fence.exec(body)
  if (!closing || fence.exec(body)) return
  const parts = text.slice(0, opening.index).split('\n\n')
  const last = parts[parts.length - 1]
  const status = /^(?:ok|done|completed?|ran|error|timeout|memory|output_limit|cancelled|sandbox_error)$/.test(last) ? parts.pop() : ''
  return {
    purpose: parts.join(' ').trim(), status, code: body.slice(0, closing.index),
    output: body.slice(closing.index + closing[0].length).replace(/^\n\n/, ''),
  }
}

function Experiment({ entry, files }: { entry: Entry; files: FileIndex }) {
  const run = entry.experiment ?? legacyRun(entry.text)
  return <NotebookEntry title={run?.purpose || entry.title} cover="python_lab">
    <EntryBody entry={{ ...entry, text: '' }} files={files} />
    {!run && entry.text && <pre className="shared-run-output" aria-label="Saved experiment" tabIndex={0}>{entry.text}</pre>}
    {run?.status && !successLine.test(run.status) && <p className="shared-run-status">Run status · {run.status.replaceAll('_', ' ')}</p>}
    {run?.output && <pre className="shared-run-output" aria-label="Experiment output" tabIndex={0}>{run.output}</pre>}
    {run?.code && <details className="shared-code"><summary>Python code</summary><pre tabIndex={0}><code>{run.code}</code></pre></details>}
  </NotebookEntry>
}

function Notebook({ entries, files }: { entries: Entry[]; files: FileIndex }) {
  const results: Entry[] = []
  const experiments: Entry[] = []
  for (const entry of entries) {
    if (entry.section !== 'Results') continue
    if (entry.title === 'Numerical experiment') {
      experiments.push(entry)
      continue
    }
    const answer = entry.title === 'Worker answer'
    const text = answer || entry.title === 'Literature check' ? entry.text.replace(successLine, '') : entry.text
    if (text.trim() || entry.files?.length) results.push({ ...entry, title: answer ? 'Answer' : entry.title, text })
  }
  return <section aria-label="Notebook">
    {results.length > 0 && <section className="shared-group"><h2>Results</h2>
      {results.map((entry, i) => <NotebookEntry key={i} title={entry.title} cover={covers.get(entry.title) || 'free'}>
        <EntryBody entry={entry} files={files} />
      </NotebookEntry>)}</section>}
    {experiments.length > 0 && <section className="shared-group"><h2>Numerical experiments</h2>
      {experiments.map((entry, i) => <Experiment key={i} entry={entry} files={files} />)}</section>}
    {!results.length && !experiments.length && <p className="shared-empty">No saved results in this conversation.</p>}
  </section>
}

const timestamps = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function MessageTime({ value }: { value?: string }) {
  const time = value && Date.parse(value)
  return typeof time === 'number' && Number.isFinite(time) ? <time dateTime={value}>{timestamps.format(time)}</time> : null
}

// Schedule the transcript in reading order. Mounting every message at once would still
// typeset the first section of every answer in the same frame.
function Conversation({ messages, files }: { messages: Message[]; files: FileIndex }) {
  const { rows, prepare } = useMemo(() => {
    // Defer Markdown preparation as well as typesetting. Every unopened message
    // contributes at least one section until its actual layout is known.
    const rows: { message: Message; sections: Section[]; start: number }[] = []
    let total = 0
    const prepare = (count: number) => {
      while (total < count && rows.length < messages.length) {
        const message = messages[rows.length]
        const sections = sectionsOf(message.text, message.role)
        rows.push({ message, sections, start: total })
        total += sections.length
      }
      return total + messages.length - rows.length
    }
    return { rows, prepare }
  }, [messages])
  const count = useSectionCount(prepare)
  if (!rows.length) return <p className="shared-empty">No messages in this snapshot.</p>
  return rows.map(({ message, sections, start }, index) => {
    if (start >= count) return null
    const speaker = message.role === 'user' ? 'User' : message.role === 'review' ? 'Review'
      : message.role === 'revision' ? 'Revision' : 'Square Harness'
    return <article className={'shared-message shared-' + message.role} key={index}>
      <header><h2>{speaker}</h2><MessageTime value={message.time} /></header>
      <EntryBody entry={message} files={files} sections={sections} count={Math.min(count - start, sections.length)} />
    </article>
  })
}

const tabs = [
  { key: 'conversation', name: 'Conversation', Icon: CommentIcon },
  { key: 'notebook', name: 'Notebook', Icon: NotebookIcon },
  { key: 'files', name: 'Files', Icon: FileIcon },
]
const selectedTab = () => tabs.find(item => '#' + item.key === location.hash)?.key || 'conversation'

function Reader({ snapshot }: { snapshot: Snapshot }) {
  const [tab, setTab] = useState(selectedTab)
  useEffect(() => {
    const select = () => setTab(selectedTab())
    window.addEventListener('hashchange', select)
    return () => window.removeEventListener('hashchange', select)
  }, [])
  const files = useMemo(() => new Map(snapshot.files.map(file => [file.id, file])), [snapshot.files])
  const messages = useMemo(() => conversationMessages(snapshot.messages), [snapshot.messages])
  return <MathMacrosProvider definitions={snapshot.math_macros}>
    <header className="shared-heading"><p>Shared conversation</p><h1>{snapshot.title || 'Untitled conversation'}</h1></header>
    <nav className="shared-sections" aria-label="Shared conversation sections">{tabs.map(({ key, name, Icon }) =>
      <a key={key} href={'#' + key} aria-current={tab === key ? 'page' : undefined}><Icon size={17} />{name}</a>)}</nav>
    {tab === 'conversation' && <section aria-label="Conversation">
      <Conversation messages={messages} files={files} />
    </section>}
    {tab === 'notebook' && <Notebook entries={snapshot.notebook} files={files} />}
    {tab === 'files' && <section aria-label="Files" className="shared-file-section">
      {files.size ? <FileLinks files={snapshot.files} /> : <p className="shared-empty">No files in this snapshot.</p>}
      {!!snapshot.warnings?.length && <aside aria-label="File availability"><h2>File availability</h2>
        <ul>{snapshot.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></aside>}
    </section>}
  </MathMacrosProvider>
}

export function SharedChat() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    document.title = 'Shared conversation · Square Harness'
    if (!/^\/s\/[A-Za-z0-9_-]+$/.test(base)) { setError('This shared link is unavailable.'); return }
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch(base + '/snapshot.json', {
          credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal,
        })
        if (response.status === 404 || response.status === 410) {
          setError('This shared link is unavailable. It may have been revoked.')
          return
        }
        if (!response.ok) throw new Error()
        const data: Snapshot = await response.json()
        if (!Array.isArray(data.messages) || !Array.isArray(data.notebook) || !Array.isArray(data.files)) throw new Error()
        if (!controller.signal.aborted) {
          setSnapshot(data)
          document.title = (data.title || 'Shared conversation') + ' · Square Harness'
        }
      } catch {
        if (!controller.signal.aborted) setError('The shared conversation could not be loaded. Try reloading the page.')
      }
    }
    void load()
    return () => controller.abort()
  }, [])
  return <div className="shared-page paper">
    <header className="shared-brand"><img src="/icon.svg" width="28" height="28" alt="" />Square Harness</header>
    <main className="shared-sheet">
      {snapshot ? <Reader snapshot={snapshot} /> : <p role={error ? 'alert' : 'status'}>{error || 'Loading shared conversation…'}</p>}
    </main>
  </div>
}
