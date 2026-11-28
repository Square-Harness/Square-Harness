// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useContext, useEffect, useId, useMemo, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import 'katex/contrib/copy-tex'
import { CommentIcon, DownloadIcon, FileIcon, NotebookIcon } from '../components/Icons'
import { KATEX, MathMacros, MathMacrosProvider } from '../components/MathMacros'
import { bytes } from '../format'
import { normalizeMath } from '../mathtext'
import './SharedChat.css'

type SharedFile = { id: string; name: string; mime: string; size: number }
type Message = { role: string; title?: string; time?: string; text: string; files?: string[] }
type Entry = { section?: string; title: string; text: string; files?: string[] }
type Snapshot = {
  title: string; messages: Message[]; notebook: Entry[]; files: SharedFile[]
  warnings?: string[]; math_macros?: Record<string, string>
}
type FileIndex = Map<string, SharedFile>
const roleNames: Record<string, string> = { user: 'User', assistant: 'Square Harness', tool: 'Tool', system: 'System' }
const raster = (file: SharedFile) => /^image\/(png|jpeg|webp)$/.test(file.mime)
const base = location.pathname.replace(/\/$/, '')
const fileUrl = (file: SharedFile) => base + '/files/' + encodeURIComponent(file.id)
const fileFromMarkdown = (url: string, files: FileIndex) => {
  const id = /^files\/([a-f0-9]{32})$/.exec(url)?.[1]
  return id ? files.get(id) : undefined
}

// The private Markdown renderer resolves document citations and images against a workspace.
// Here published file IDs are the only source for embedded content.
function SharedText({ text, files }: { text: string; files: FileIndex }) {
  const macros = useContext(MathMacros)
  const katex = useMemo(() => ({ ...KATEX, macros: { ...macros } }), [macros])
  const source = useMemo(() => normalizeMath(text), [text])
  return <div className="prose"><ReactMarkdown skipHtml remarkPlugins={[remarkGfm, remarkMath]}
    rehypePlugins={[[rehypeKatex, katex]]}
    urlTransform={(url, key) => {
      if (fileFromMarkdown(url, files)) return url
      return key === 'href' && /^(https?:\/\/|mailto:)/i.test(url) ? url : ''
    }}
    components={{
      a: ({ href, children }) => {
        if (!href) return <>{children}</>
        const file = fileFromMarkdown(href, files)
        return file ? <a href={fileUrl(file)} download={file.name}>{children}</a>
          : <a href={href} target="_blank" rel="noopener noreferrer nofollow">{children}</a>
      },
      img: ({ src, alt }) => {
        const file = typeof src === 'string' && fileFromMarkdown(src, files)
        return file && raster(file) ? <img src={fileUrl(file)} alt={alt || file.name} loading="lazy" />
          : <span className="img-alt">{alt || 'Image'}</span>
      },
    }}>{source}</ReactMarkdown></div>
}

// Keep the preview small enough to open a long manuscript on a phone. Its download always has all bytes.
const PREVIEW_BYTES = 512 * 1024
const textFile = (file: SharedFile) => file.mime.startsWith('text/') ||
  /\.(?:tex|sty|cls|bib|md|txt|json|yaml|yml|toml|csv|tsv|py|jl|sage|m|c|cpp|h|hpp|f|f90|r|sh|rs)$/i.test(file.name)

async function readPreview(file: SharedFile, signal: AbortSignal) {
  const response = await fetch(fileUrl(file), { signal, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' })
  if (!response.ok || !response.body) throw new Error()
  const stream = response.body.getReader()
  const length = Math.min(file.size, PREVIEW_BYTES)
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
    {raster(file) && <img src={fileUrl(file)} alt={file.name} loading="lazy" />}
  </li>
}

function FileLinks({ files }: { files: SharedFile[] }) {
  if (!files.length) return null
  return <ul className="shared-files">{files.map(file => <FileRow key={file.id} file={file} />)}</ul>
}

function EntryBody({ entry, files }: { entry: Message | Entry; files: FileIndex }) {
  const attachments = (entry.files || []).map(id => files.get(id)).filter((file): file is SharedFile => !!file)
  return <>
    {entry.text && <SharedText text={entry.text} files={files} />}
    <FileLinks files={attachments} />
  </>
}

function NotebookEntry({ entry, files }: { entry: Entry; files: FileIndex }) {
  const [open, setOpen] = useState(false)
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{entry.title || 'Notebook entry'}</summary>
    {open && <EntryBody entry={entry} files={files} />}
  </details>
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
  const sections = useMemo(() => {
    const grouped = new Map<string, Entry[]>()
    for (const entry of snapshot.notebook) {
      const title = entry.section || 'Notebook'
      if (!grouped.has(title)) grouped.set(title, [])
      grouped.get(title)!.push(entry)
    }
    return grouped
  }, [snapshot.notebook])
  return <MathMacrosProvider definitions={snapshot.math_macros}>
    <header className="shared-heading"><p>Shared conversation</p><h1>{snapshot.title || 'Untitled conversation'}</h1></header>
    <nav className="shared-sections" aria-label="Shared conversation sections">{tabs.map(({ key, name, Icon }) =>
      <a key={key} href={'#' + key} aria-current={tab === key ? 'page' : undefined}><Icon size={17} />{name}</a>)}</nav>
    {tab === 'conversation' && <section aria-label="Conversation">
      {snapshot.messages.length ? snapshot.messages.map((message, index) =>
        <article className="shared-message" key={index}>
          <header><h2>{message.title || roleNames[message.role] || message.role}</h2><MessageTime value={message.time} /></header>
          <EntryBody entry={message} files={files} />
        </article>)
        : <p className="shared-empty">No messages in this snapshot.</p>}
    </section>}
    {tab === 'notebook' && <section aria-label="Notebook">
      {sections.size ? Array.from(sections, ([section, entries]) => <section className="shared-group" key={section}>
        <h2>{section}</h2>{entries.map((entry, index) => <NotebookEntry key={index} entry={entry} files={files} />)}</section>) : <p className="shared-empty">No notebook entries in this snapshot.</p>}
    </section>}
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
