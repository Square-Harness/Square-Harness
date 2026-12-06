// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import 'katex/contrib/copy-tex'
import { ChevronIcon, CommentIcon, DownloadIcon, FileIcon, NotebookIcon } from '../components/Icons'
import { Glyph, type Cover } from '../components/Glyph'
import { ChartBlock, chartFence, hasChartImage } from '../components/Chart'
import { EmailDraft, emailFence } from '../components/EmailDraft'
import { KATEX, MathMacros, MathMacrosProvider } from '../components/MathMacros'
import { bytes } from '../format'
import { normalizeMath } from '../mathtext'
import { isSharedFigure, SharedFigure } from './SharedFigure'
import './SharedChat.css'

type SharedFile = { id: string; name: string; mime: string; size: number }
type Message = { role: string; title?: string; time?: string; text: string; files?: string[] }
type Entry = { section?: string; title: string; text: string; files?: string[] }
type Snapshot = {
  title: string; messages: Message[]; notebook: Entry[]; files: SharedFile[]
  warnings?: string[]; math_macros?: Record<string, string>
}
type FileIndex = Map<string, SharedFile>
const base = location.pathname.replace(/\/$/, '')
const fileUrl = (file: SharedFile) => base + '/files/' + encodeURIComponent(file.id)
const fileFromMarkdown = (url: string, files: FileIndex) => {
  const id = /^files\/([a-f0-9]{32})$/.exec(url)?.[1]
  return id ? files.get(id) : undefined
}

// The private Markdown renderer resolves document citations and images against a workspace.
// Here published file IDs are the only source for embedded content.
function SharedText({ entry, files }: { entry: Message | Entry; files: FileIndex }) {
  const macros = useContext(MathMacros)
  const katex = useMemo(() => ({ ...KATEX, macros: { ...macros } }), [macros])
  const source = useMemo(() => normalizeMath(entry.text), [entry.text])
  const isChart = (url: string) => fileFromMarkdown(url, files)?.name.endsWith('.chart.json') ?? false
  return <div className="prose"><ReactMarkdown skipHtml remarkPlugins={[remarkGfm, remarkMath]}
    rehypePlugins={[[rehypeKatex, katex]]}
    urlTransform={(url, key) => {
      if (fileFromMarkdown(url, files)) return url
      return key === 'href' && /^(https?:\/\/|mailto:)/i.test(url) ? url : ''
    }}
    components={{
      p: ({ node, children }) => hasChartImage(node, isChart) ? <div>{children}</div> : <p>{children}</p>,
      pre: ({ node, children }) => {
        const source = chartFence(node)
        if (source !== undefined) return <ChartBlock source={source} />
        if ('role' in entry && entry.role === 'assistant') {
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
    }}>{source}</ReactMarkdown></div>
}

// Keep the preview small enough to open a long manuscript on a phone. Its download always has all bytes.
const PREVIEW_BYTES = 512 * 1024
const textFile = (file: SharedFile) => file.mime.startsWith('text/') ||
  /\.(?:tex|sty|cls|bib|md|txt|json|yaml|yml|toml|csv|tsv|py|jl|sage|m|c|cpp|h|hpp|f|f90|r|sh|rs)$/i.test(file.name)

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

function EntryBody({ entry, files }: { entry: Message | Entry; files: FileIndex }) {
  const attachments = (entry.files || []).map(id => files.get(id)).filter((file): file is SharedFile => !!file)
  return <>
    {entry.text && <SharedText entry={entry} files={files} />}
    <FileLinks files={attachments} />
  </>
}

// The published transcript also contains tool calls and route cards. A clarification
// is the one route that actually speaks to the reader.
function conversationMessages(messages: Message[]) {
  const visible: Message[] = []
  let reply: Message | undefined
  function finishReply() {
    if (reply) visible.push(reply)
    reply = undefined
  }
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user' || message.role === 'review') {
      finishReply()
      visible.push(message)
    } else if (message.role === 'aside_question' || message.role === 'aside_answer' || message.role === 'parallel_result') {
      // What was said during a run, and the result of a request run in parallel, stand where they happened.
      finishReply()
      if (message.text.trim() || message.files?.length) visible.push(message)
    } else if (message.role === 'assistant' && messages[index + 1]?.role !== 'tool') {
      if (message.text.trim() || message.files?.length) reply = message
    } else if (message.role === 'route' && message.title === 'Question') {
      const question = message.text.split(/\n\n(?:proposed|accepted|answered|dismissed|pending|done)(?:\n\n|$)/, 1)[0]
      if (question.trim()) reply = { ...message, role: 'assistant', text: question }
    }
  }
  finishReply()
  return visible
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

// Snapshots already in circulation store the purpose, run status, fenced code and
// output together. If the saved format differs, keep the original text readable.
function Experiment({ entry, files }: { entry: Entry; files: FileIndex }) {
  const opening = /(?:^|\n\n)~~~python\n/.exec(entry.text)
  const body = opening ? entry.text.slice(opening.index + opening[0].length) : ''
  const closing = /\n~~~(?:\n\n|$)/.exec(body)
  if (!opening || !closing) return <NotebookEntry title={entry.title} cover="python_lab"><EntryBody entry={entry} files={files} /></NotebookEntry>
  const code = body.slice(0, closing.index)
  const output = body.slice(closing.index + closing[0].length)
  const parts = entry.text.slice(0, opening.index).split('\n\n')
  const status = parts[parts.length - 1]
  const known = /^(?:ok|done|completed?|ran|error|timeout|memory|output_limit|cancelled|sandbox_error)$/.test(status)
  if (known) parts.pop()
  const title = parts.join(' ').trim() || entry.title
  return <NotebookEntry title={title} cover="python_lab">
    <EntryBody entry={{ ...entry, text: '' }} files={files} />
    {known && !successLine.test(status) && <p className="shared-run-status">Run status · {status.replaceAll('_', ' ')}</p>}
    {output && <pre className="shared-run-output" aria-label="Experiment output" tabIndex={0}>{output}</pre>}
    <details className="shared-code"><summary>Python code</summary><pre tabIndex={0}><code>{code}</code></pre></details>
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
      {messages.length ? messages.map((message, index) =>
        <article className={'shared-message shared-' + (message.role === 'aside_question' ? 'user' : message.role === 'aside_answer' || message.role === 'parallel_result' ? 'assistant' : message.role)} key={index}>
          <header><h2>{message.role === 'user' ? 'User' : message.role === 'aside_question' ? 'User, during the run'
            : message.role === 'aside_answer' ? 'Square Harness, during the run' : message.role === 'parallel_result' ? message.title || 'Result run in parallel'
            : message.role === 'review' ? 'Review' : 'Square Harness'}</h2><MessageTime value={message.time} /></header>
          <EntryBody entry={message} files={files} />
        </article>)
        : <p className="shared-empty">No messages in this snapshot.</p>}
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
