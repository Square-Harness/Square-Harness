// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { api, fileDownloadUrl, fileRawUrl, PDF_FIT, REFRESH_CITATIONS, type CitedDocument, type ViewedFile } from '../api'
import { PdfView, type PdfHandle, type PdfPoint } from '../components/PdfView'
import { CodeEditor, CodeView } from '../components/CodeEditor'
import { ErrorNote, Loading } from '../components/common'
import { CloseIcon, DownloadIcon, FileIcon } from '../components/Icons'
import { NotesDocument, updateAsked, useAsked, type AskedQuestion } from '../components/Notes'
import { OfficeFilePreview } from '../components/OfficeFiles'
import { PanelGrip, usePanelWidth, usePublishedWidth, useWide } from '../components/PanelResize'
import { ago, bytes, displayPath } from '../format'
import { filePanelWidth, rememberFilePanelWidth } from '../panels'
import { toggleTask, type NoteBlock } from '../notes'
import { citationChat, citationTarget, closeFile, href, leaveFile, openViewer, parse, REVEAL_LINES, setUnsavedFile, useRoute, type LineRange, type PdfPlace, type ViewerTarget } from '../router'
import { useApp, useTick } from '../store'

// Unsaved edits of a file the viewer left without a decision (the browser's Back button): reopening the file
// brings them back while the file on disk is unchanged.
const drafts = new Map<string, { sha256: string; text: string }>()
// What the switch between a LaTeX source and its PDF has to say about the file it opens (unsaved changes left out of
// the PDF, a compile that failed, a place that is only estimated), shown once there.
const switchNotes = new Map<string, string>()
const MOD_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl'
// Where the reader was in some notes when Ask opened their conversation in a new viewer (beside it, or the notes in
// their project's folder): the block asked about and its distance from the top of the view, for the next viewer of
// those notes, which shows that block at the same height.
const notesPlaces = new Map<string, { line: number; top: number; at: number }>()
// A project's notebook is the project's, edited from the project: it has no notes conversation.
const PROJECT_NOTEBOOK = /(^|\/)projects\/[0-9a-f-]{36}\/project(-deleted)?\.md$/i

/** The viewer page (#/file?path=…), for a file opened where no conversation is open; the bar above leads back. */
export function FileView({ target }: { target?: ViewerTarget }) {
  if (!target) return <div className="file-view"><ErrorNote>No file was given.</ErrorNote></div>
  return <FileViewer target={target} />
}

/** A workspace file in the viewer beside a conversation. */
export function FilePanel({ target }: { target: ViewerTarget }) {
  const label = target.kind === 'document' ? 'Cited document' : 'File ' + target.path.split('/').pop()
  return <ViewerPanel label={label} notes={target.kind === 'file' && /\.md$/i.test(target.path)}><FileViewer target={target} onClose={closeFile} /></ViewerPanel>
}

/**
 * The viewer beside a conversation, in the notebook's place (the notebook comes back when it closes): a workspace
 * file, or a document an agent produced (ResultPanel). It is resized like the notebook, up to 75% of the window,
 * so that the reader can write a message while reading.
 */
export function ViewerPanel({ label, notes = false, children }: { label: string; notes?: boolean; children: ReactNode }) {
  const wide = useWide()
  // Markdown notes are read at a measure 20% wider (Notes.css): their panel opens 20% wider too.
  const [width, setWidth] = usePanelWidth(() => filePanelWidth(notes) ?? Math.round(window.innerWidth * (notes ? 0.54 : 0.45)))
  const [dragging, setDragging] = useState(false)
  const pane = useRef<HTMLElement>(null)
  usePublishedWidth(pane, width)
  // Covering the page on a narrow screen, it closes with Escape like the notebook.
  useEffect(() => {
    if (wide) return
    const keys = (event: KeyboardEvent) => { if (event.key === 'Escape' && !document.querySelector('.modal-scrim')) closeFile() }
    document.addEventListener('keydown', keys)
    return () => document.removeEventListener('keydown', keys)
  }, [wide])
  return <>
    {!wide && <div className="work-panel-scrim" onClick={closeFile} aria-hidden="true" />}
    <aside ref={pane} className={'work-panel file-panel' + (dragging ? ' file-panel-dragging' : '')}
      role={wide ? 'complementary' : 'dialog'} aria-modal={!wide || undefined} aria-label={label}
      style={{ '--work-panel-width': width + 'px' } as CSSProperties}>
      {wide && <PanelGrip label="File viewer width" width={width} onWidth={setWidth} onCommit={(value) => rememberFilePanelWidth(value, notes)} onDragging={setDragging} />}
      {children}
    </aside>
  </>
}

/** The viewer panel's header, for a file or a document: its name and facts, its tools (Edit, Save), then Download
 * and Close on the same line, so that the document below keeps the height. */
export function ViewerHead({ name, title, meta, tools, download, downloadName, downloadTitle, onClose }: {
  name: string; title?: string; meta: ReactNode; tools?: ReactNode
  download?: string; downloadName?: string; downloadTitle?: string; onClose: () => void
}) {
  return <header className="work-panel-head file-panel-head">
    <span className="notebook-header-mark" aria-hidden="true"><FileIcon size={17} /></span>
    <div className="notebook-heading">
      <h2 title={title || name}>{name}</h2>
      <span className="notebook-head-status">{meta}</span>
    </div>
    {tools}
    {download && <a className="icon-btn" href={download} download={downloadName || true} aria-label={'Download ' + name}
      title={downloadTitle || 'Download'}><DownloadIcon size={18} /></a>}
    <button type="button" className="icon-btn" aria-label="Close the viewer" title="Close the viewer" onClick={onClose}><CloseIcon size={18} /></button>
  </header>
}

/**
 * A file of the workspace: a PDF in the browser's viewer, fitted to the width; Markdown rendered; other text as
 * text, coloured for TeX and code; an image as it is. Markdown and text files are edited in place: click in the
 * text, write, save (Ctrl/Cmd+S). A save is refused if the file changed since it was opened. While changes are
 * unsaved, whatever replaces the viewer (another file, the notebook, a link) asks first (router.leaveFile).
 * `onClose` makes it the panel's content, with the notebook's header; without it, the page's.
 */
export function FileViewer({ target, onClose }: { target: ViewerTarget; onClose?: () => void }) {
  const [original, setFile] = useState<ViewedFile | null>(null)
  const [snapshot, setSnapshot] = useState<CitedDocument | null>(null)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState('')
  const [recheck, setRecheck] = useState(0)
  // Rendered Markdown notes: where a double-click opens the editor, and the questions asked from them.
  const [caret, setCaret] = useState<{ line: number }>()
  const { status, snapshot: tasks } = useApp()
  const changed = useTick('files')
  const file = snapshot ? null : original
  const path = original?.path || target.path
  const { kind, path: requestedPath } = target
  const docId = kind === 'document' ? requestedPath : target.citation?.id
  const cited = kind === 'document' ? target.lines : target.citation?.lines
  const chat = citationChat(useRoute())
  const [lines, setLines] = useState<LineRange>()
  const dirty = !!original && original.text !== undefined && draft !== original.text
  const panel = !!onClose
  // The switch between a LaTeX source and its PDF (file.pair), at the same place: the PDF's point on screen, the
  // switch in progress, and what the switch that opened this file had to say.
  const view = useRef<HTMLDivElement>(null)
  const pdfHandle = useRef<PdfHandle | null>(null)
  const [switching, setSwitching] = useState('')
  const [note, setNote] = useState('')
  useEffect(() => {
    setNote(switchNotes.get(target.path) || '')
    switchNotes.delete(target.path)
  }, [target.path, target.place, target.lines])

  // An in-flight source lookup or a second citation in this file must preserve the reader's live draft.
  const showFile = useEffectEvent((value: ViewedFile) => {
    const kept = drafts.get(value.path)
    const current = dirty && original?.path === value.path ? { sha256: original.sha256, text: draft } : kept
    if (docId && current && current.sha256 !== value.sha256) return false
    const text = current && current.sha256 === value.sha256 ? current.text : value.text ?? ''
    setFile(value); setDraft(text)
    // Rendered notes always show the saved file (Ask points at its lines): a kept draft opens in the editor.
    if ((target.lines || text !== value.text) && value.kind === 'markdown') setEditing(true)
    if (!panel) document.title = value.name + ' · Square Harness'
    if (docId && target.lines && text !== value.text) {
      const { start, end } = target.lines
      const passage = (s: string) => s.split(/\r\n|[\n\r]/).slice(start - 1, end).join('\n')
      if (passage(text) !== passage(value.text ?? '')) return false
    }
    setSnapshot(null); setLines(target.lines)
    return true
  })
  const hasDraft = useEffectEvent(() => dirty || drafts.has(requestedPath))

  useEffect(() => {
    let active = true
    async function load() {
      if (!docId) {
        const value = await api.viewFile(requestedPath)
        if (active) showFile(value)
        return
      }
      if (chat && cited) {
        const source = await api.document(docId, chat, cited).then(info => info.source, () => undefined)
        if (!active) return
        if (source) {
          const value = await api.viewFile(source.path).catch(() => null)
          if (!active) return
          if (value?.editable && value.sha256 === source.sha256) {
            // Old document URLs and bookmarks whose TeX line numbers moved resolve to the current file URL.
            if (kind !== 'file' || requestedPath !== source.path ||
                target.lines?.start !== source.start || target.lines.end !== source.end) {
              if (kind === 'file') window.dispatchEvent(new Event(REFRESH_CITATIONS))
              openViewer(citationTarget({ id: docId, lines: cited }, source), { replace: true })
              return
            }
            if (showFile(value)) return
          }
        }
      }
      if (kind === 'file' && cited && !hasDraft()) {
        window.dispatchEvent(new Event(REFRESH_CITATIONS))
        openViewer(citationTarget({ id: docId, lines: cited }), { replace: true })
        return
      }
      const doc = await api.documentContent(docId)
      if (!active) return
      // A local text originally cited on its own lines may still be identical to the archived edition.
      if (kind === 'document' && doc.workspace_path && doc.sha256) {
        const value = await api.viewFile(doc.workspace_path).catch(() => null)
        if (!active) return
        if (value?.editable && value.sha256 === doc.sha256 && showFile(value)) return
      }
      setSnapshot(doc); setLines(cited)
      if (!panel) document.title = doc.title + ' · Square Harness'
    }
    setError(''); setLines(undefined)
    load().catch((reason: Error) => { if (active) setError(reason.message) })
    return () => { active = false }
  }, [kind, requestedPath, docId, chat, cited?.start, cited?.end, target.lines?.start, target.lines?.end, panel, recheck])

  useEffect(() => {
    if (!docId) return
    const reveal = () => setRecheck((n) => n + 1)
    window.addEventListener(REVEAL_LINES, reveal)
    return () => window.removeEventListener(REVEAL_LINES, reveal)
  }, [docId])

  /** Save `text` (the draft by default); false when it was refused or failed. */
  const save = useCallback(async (text?: string) => {
    const content = text ?? draft
    if (!file || !file.sha256 || saving || content === file.text) return !!file && content === file.text
    setSaving(true); setError('')
    try {
      const result = await api.saveFile(path, content, file.sha256)
      setFile({ ...file, text: content, sha256: result.sha256, size: result.size, updated_at: new Date().toISOString() })
      setSaved('Saved')
      window.dispatchEvent(new Event(REFRESH_CITATIONS))
      return true
    } catch (reason) {
      setError((reason as Error).message)
      return false
    } finally {
      setSaving(false)
    }
  }, [file, path, draft, saving])

  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && file?.editable) { event.preventDefault(); void save() }
    }
    const leave = (event: BeforeUnloadEvent) => { if (dirty) event.preventDefault() }
    window.addEventListener('keydown', keys)
    window.addEventListener('beforeunload', leave)
    return () => { window.removeEventListener('keydown', keys); window.removeEventListener('beforeunload', leave) }
  }, [save, dirty, file?.editable])
  useEffect(() => { if (dirty) setSaved('') }, [dirty])
  // Unsaved changes: kept for a reopening, announced to whatever would replace the viewer.
  useEffect(() => {
    if (!original?.sha256) return
    if (dirty) drafts.set(path, { sha256: original.sha256, text: draft })
    else drafts.delete(path)
  }, [path, original?.sha256, draft, dirty])
  useEffect(() => {
    if (!dirty) return
    setUnsavedFile({ path, discard: () => { drafts.delete(path) } })
    return () => setUnsavedFile(null)
  }, [dirty, path])
  // Links (Back to conversation, the sidebar, a job) replace the viewer in this window: unsaved changes ask first.
  useEffect(() => {
    if (!dirty) return
    const guard = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null
      if (!link || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      const next = parse(link.getAttribute('href') || '').viewer
      const same = next?.kind === kind && next.path === requestedPath
      if (!same && !leaveFile()) { event.preventDefault(); event.stopPropagation() }
    }
    document.addEventListener('click', guard, true)
    return () => document.removeEventListener('click', guard, true)
  }, [dirty, kind, requestedPath])

  /** The line the reader is at in the source: the caret's, when it is on screen, else a third of the way down. */
  const currentLine = () => {
    const area = view.current?.querySelector('textarea')
    if (!area) return 1
    const caret = area.value.slice(0, area.selectionStart).split('\n').length
    const scroll = view.current?.querySelector<HTMLElement>('.code-editor')
    if (!scroll) return caret
    const box = scroll.getBoundingClientRect()
    const rows = Array.from(scroll.querySelectorAll<HTMLElement>('.code-line'))
    const row = rows[caret - 1]?.getBoundingClientRect()
    if (row && row.bottom > box.top && row.top < box.bottom && (area.selectionStart > 0 || document.activeElement === area)) return caret
    const third = box.top + box.height / 3
    const seen = rows.find((element) => element.getBoundingClientRect().bottom >= third)
    return seen ? Number(seen.dataset.line) : caret
  }
  /** From the source to its PDF at `line`: the saved source is compiled first when needed, never with unsaved changes
   * (they stay as a draft for the switch back). */
  const toPdf = async (line: number) => {
    if (!file?.pair || switching) return
    setSwitching(dirty ? 'Opening…' : 'Compiling…'); setError('')
    try {
      const found = await api.syncForward(path, line, dirty)
      if (found.note) switchNotes.set(found.pdf, found.note)
      const place: PdfPlace = found.page && found.y !== undefined
        ? { page: found.page, y: found.y, box: [found.h ?? 0, (found.v ?? found.y) - (found.H ?? 0), found.W ?? 0, found.H ?? 0] }
        : { fraction: found.fraction ?? 0 }
      openViewer({ kind: 'file', path: found.pdf, place }, { keep: true })
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setSwitching('')
    }
  }
  /** From the PDF to its source at the line of `point` (an estimate without SyncTeX data for this PDF). */
  const toSource = async (point: PdfPoint | null | undefined) => {
    if (!file?.pair || switching || !point) return
    setSwitching('Opening…'); setError('')
    try {
      const found = await api.syncInverse(path, point.page, point.x, point.y, point.fraction)
      if (found.approximate) switchNotes.set(found.tex, 'This place is estimated: this PDF was not compiled here with '
        + 'SyncTeX. Click View PDF in the source to compile it, then the switch lands on the exact line.')
      openViewer({ kind: 'file', path: found.tex, lines: { start: found.line, end: found.line } }, { keep: true })
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setSwitching('')
    }
  }
  const switchButton = file?.pair && (file.kind === 'text'
    ? <button type="button" className="btn btn-quiet btn-small" disabled={!!switching} onClick={() => void toPdf(currentLine())}
        title={`Show the PDF at this place (or ${MOD_KEY}+click a line)${dirty ? '. Unsaved changes are not compiled' : '; the source is compiled first if needed'}`}>
        {switching || 'View PDF'}</button>
    : file.kind === 'pdf'
      ? <button type="button" className="btn btn-quiet btn-small" disabled={!!switching} onClick={() => void toSource(pdfHandle.current?.current())}
          title={`Show the LaTeX source at this place (or ${MOD_KEY}+click the page)`}>{switching || 'View source'}</button>
      : null)

  // A worker changed the file (the notes worker, a revision) or another tab saved it: show it again unless the
  // viewer holds changes of its own (their save is then refused, and offers to reload).
  useEffect(() => {
    if (!changed || !original || docId || snapshot || dirty || saving) return
    let active = true
    api.viewFile(path).then((value) => {
      if (!active || (value.sha256 === original.sha256 && value.updated_at === original.updated_at)) return
      setFile(value); setDraft(value.text ?? '')
    }, () => undefined)
    return () => { active = false }
  }, [changed])  // only when the folder's files change

  // Markdown notes of the open folder have a conversation of their own (Ask), where their questions are answered.
  const prefix = status?.workspace_path ? status.workspace_path + '/' : ''
  const notesPath = file?.kind === 'markdown' && file.editable && !snapshot && path.startsWith(prefix)
    && /\.md$/i.test(path) && !PROJECT_NOTEBOOK.test(path) ? path.slice(prefix.length) : null
  const asked = useAsked(path)
  const ask = async (block: NoteBlock, question: string) => {
    const box = view.current
    const element = box?.querySelector<HTMLElement>(`.notes-block[data-line="${block.start}"]`)
    const top = box && element ? element.getBoundingClientRect().top - box.getBoundingClientRect().top : null
    const id = Math.random().toString(36).slice(2)
    const entry: AskedQuestion = { id, start: block.start, source: block.source, question, state: 'sending', sent: Date.now() }
    updateAsked(path, (list) => [...list, entry])
    let shown = path
    try {
      const chat = await api.notesChat(notesPath!)
      // Notes outside a project go into a new project's folder on their first question: the viewer follows them.
      const bound = prefix + (chat.notes?.path || notesPath!)
      if (bound !== path) {
        updateAsked(path, (list) => list.filter((item) => item.id !== id))
        updateAsked(bound, (list) => [...list, entry])
        shown = bound
      }
      const sent = await api.route(chat.id, { content: question, files: [], upload_ids: [],
        notes: { start: block.start, end: block.end, text: block.source } }, undefined, true)
      updateAsked(shown, (list) => list.map((item) => item.id === id ? { ...item, state: 'working', task: sent.task?.id } : item))
      // The conversation opens beside the notes, which stay open.
      const route = parse(window.location.hash)
      if (route.id !== chat.id || shown !== path) {
        if (top !== null) notesPlaces.set(shown, { line: block.start, top, at: Date.now() })
        window.location.hash = href('free', chat.id, null, null, undefined, { kind: 'file', path: shown })
      }
    } catch (reason) {
      updateAsked(shown, (list) => list.filter((item) => item.id !== id))
      throw reason
    }
  }
  // A new viewer of notes just asked about shows the block asked about where it was (not the top of the notes).
  useLayoutEffect(() => {
    const place = notesPlaces.get(path)
    const box = view.current
    if (!place || !box || file?.kind !== 'markdown' || editing) return
    notesPlaces.delete(path)
    if (Date.now() - place.at > 30_000) return
    const blocks = Array.from(box.querySelectorAll<HTMLElement>('.notes-block'))
    const element = blocks.filter((item) => Number(item.dataset.line) <= place.line).at(-1) || blocks[0]
    if (!element) return
    const top = Math.max(0, Math.min(place.top, box.clientHeight - 80))
    box.scrollTop += element.getBoundingClientRect().top - box.getBoundingClientRect().top - top
  }, [path, file, editing])
  // A question is shown under its block until the turn that answers it ends (or, never seen running, after a while).
  useEffect(() => {
    const settle = () => updateAsked(path, (list) => {
      const next = list.flatMap((item) => {
        if (item.state !== 'working') return [item]
        const busy = !!item.task && ((tasks.tasks || []).some((entry) => entry.task.id === item.task) || tasks.queue.some((task) => task.id === item.task))
        if (busy) return [item.seen ? item : { ...item, seen: true }]
        return item.seen || Date.now() - item.sent > 30_000 ? [] : [item]
      })
      return next.length === list.length && next.every((item, index) => item === list[index]) ? list : next
    })
    settle()
    if (!asked.some((item) => item.state === 'working')) return
    const timer = window.setInterval(settle, 5000)
    return () => window.clearInterval(timer)
  }, [tasks, asked, path])
  /** Tick or untick a task box of the rendered notes: saved at once, as a click in a checklist would be. */
  const tick = (line: number) => {
    if (saving || dirty) return
    const next = toggleTask(draft, line)
    if (next === draft) return
    setDraft(next)
    void save(next).then((ok) => { if (!ok) setDraft(original?.text ?? draft) })
  }
  /** Leave the editor of Markdown notes for their rendering, saved first. */
  const saveAndView = async () => {
    if (dirty && !(await save())) return
    setEditing(false); setCaret(undefined)
  }

  const reload = () => {
    setError('')
    drafts.delete(path)
    api.viewFile(path).then((value) => {
      setFile(value); setDraft(value.text ?? ''); setSaved('')
      if (docId) setRecheck((n) => n + 1)
    }, (reason: Error) => setError(reason.message))
  }
  const name = file?.name || snapshot?.title || (kind === 'document' ? 'Cited document' : path.split('/').pop() || 'File')
  const folder = !snapshot && path.includes('/') ? displayPath(path.slice(0, path.lastIndexOf('/'))) : ''
  const lineLabel = lines && (lines.start === lines.end ? 'Line ' + lines.start : `Lines ${lines.start}–${lines.end}`)
  const meta = (snapshot ? 'Cited source' : '') + (folder ? folder + ' · ' : '') + (file ? `${bytes(file.size)} · modified ${ago(file.updated_at)}` : '')
    + (lineLabel ? ' · ' + lineLabel : '')
    + (file?.encoding && file.encoding !== 'utf-8' ? ` · ${file.encoding}` : '')
  const conflict = error.includes('changed since it was opened')
  const state = saving ? 'Saving…' : dirty ? 'Unsaved changes' : saved
  const workingFile = snapshot && original && <button type="button" className="btn btn-quiet btn-small"
    onClick={() => { setSnapshot(null); setLines(undefined); setEditing(true) }}>{dirty ? 'Return to draft' : 'Open working file'}</button>
  // Markdown notes: Edit opens the editor; Save and view saves and goes back to the rendering (Ctrl+S saves alone).
  const markdownMode = file?.kind === 'markdown' && (editing
    ? <button type="button" className="btn btn-primary btn-small file-view-mode" disabled={saving} onClick={() => void saveAndView()}
        title="Save and go back to the rendered notes">{dirty ? 'Save and view' : 'View'}</button>
    : <button type="button" className="btn btn-quiet btn-small file-view-mode" onClick={() => setEditing(true)}
        title="Edit the source (or double-click where to edit)">Edit</button>)
  const saveButton = file?.editable && file.kind !== 'markdown' && <button type="button" className="btn btn-primary btn-small"
    disabled={!dirty || saving} onClick={() => void save()} title="Save (Ctrl+S)">Save</button>
  const actions = <>
    {workingFile}
    {file && <a className="btn btn-quiet btn-small" href={fileDownloadUrl(path)} download={file.name}
      title={dirty ? 'Download the file as last saved; save first to include your changes' : 'Download this file'}>
      <DownloadIcon size={14} /> Download</a>}
    {switchButton}
    {file?.editable && <span className="muted small file-view-state" role="status">{state}</span>}
    {markdownMode}
    {saveButton}
  </>
  return (
    <>
      {panel && <ViewerHead name={name} title={snapshot?.title || displayPath(path)} onClose={onClose!}
        meta={<>{meta}{state && <> · <span className="file-view-state-inline">{state}</span></>}<span className="sr-only" role="status">{state}</span></>}
        tools={<>
          {workingFile}
          {switchButton}
          {markdownMode}
          {saveButton}
        </>}
        download={file ? fileDownloadUrl(path) : undefined} downloadName={file?.name}
        downloadTitle={dirty ? 'Download the file as last saved; save first to include your changes' : 'Download this file'} />}
      <div ref={view} className={'file-view' + (file?.kind === 'pdf' ? ' file-view-pdf' : file?.kind === 'markdown' ? ' file-view-notes' : '')}>
        {!panel && (
          <header className="file-view-head">
            <FileIcon size={18} />
            <div className="file-view-title"><h1>{name}</h1><p className="muted small">{meta}</p></div>
            {actions}
          </header>
        )}
        {!conflict && <ErrorNote>{error}</ErrorNote>}
        {note && <p className="warning-note file-view-switch-note" role="status">{note}{' '}
          <button type="button" className="link-btn" onClick={() => setNote('')}>Dismiss</button></p>}
        {conflict && <p className="warning-note" role="alert">This file changed on disk after you opened it, so your changes were not saved. <button type="button" className="link-btn" onClick={reload}>Reload it</button> (this discards them), or copy your text before reloading.</p>}
        {!file && !snapshot && !error && <Loading />}
        {snapshot && <CodeView name={snapshot.title} text={snapshot.text} syntax={snapshot.syntax} lines={lines} />}
        {file?.kind === 'pdf' && (file.pair
          ? <PdfView path={path} name={file.name} version={file.updated_at} place={target.place} handle={pdfHandle}
              onSource={(point) => void toSource(point)} />
          : <iframe className="file-view-frame" title={file.name} src={fileRawUrl(path) + PDF_FIT} />)}
        {file?.kind === 'image' && <div className="file-view-image"><img src={fileRawUrl(path)} alt={file.name} /></div>}
        {(file?.kind === 'docx' || file?.kind === 'xlsx') && <OfficeFilePreview format={file.kind} name={file.name}
          key={file.path + ':' + file.updated_at} preview={file.office} warnings={file.note ? [file.note] : undefined}
          load={async (offset, sheet) => {
            const result = await api.viewFile(path, { sheet, offset })
            if (!result.office) throw new Error(result.note || 'This part of the file could not be opened.')
            return result.office
          }} />}
        {file?.kind === 'markdown' && (editing
          ? <CodeEditor name={file.name} value={draft} onChange={setDraft} lines={lines} caret={caret} autoFocus={!caret} />
          : <NotesDocument text={draft} onEdit={(line) => { setCaret({ line }); setEditing(true) }} onToggle={tick}
              onAsk={notesPath ? ask : undefined} asked={asked}
              onDismiss={(id) => updateAsked(path, (list) => list.filter((item) => item.id !== id))} />)}
        {file?.kind === 'text' && <CodeEditor name={file.name} value={draft} onChange={setDraft} lines={lines}
          onSyncClick={file.pair ? (line) => void toPdf(line) : undefined} />}
        {file?.kind === 'too_large' && <p className="muted file-view-note">{file.note || 'This file is too large to open here.'}</p>}
        {file?.kind === 'unsupported' && <p className="muted file-view-note">{file.note || 'This kind of file cannot be shown here.'}</p>}
      </div>
    </>
  )
}
