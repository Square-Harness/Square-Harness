// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { createContext, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { api, ApiError, fileDownloadUrl, fileRawUrl, REFRESH_CITATIONS, type CitedDocument, type CompileError, type FileCompile, type FilePlacement, type NotesAnchor, type PlacementChoice, type ViewedFile } from '../api'
import { PdfView, type PdfHandle, type PdfPoint } from '../components/PdfView'
import { CodeEditor, CodeView } from '../components/CodeEditor'
import { AskBubble, NO_SELECTION, newPassageId, SelectionLayer, type SelectionState } from '../components/DocumentAsk'
import { FilePlacementDialog } from '../components/FileProject'
import { CopyButton, ErrorNote, Loading, Modal, modalOpen } from '../components/common'
import { CloseIcon, DownloadIcon, FileIcon, TrashIcon } from '../components/Icons'
import { NotesDocument, updateAsked, useAsked, type AskedQuestion, type NotesCell } from '../components/Notes'
import { OfficeFilePreview } from '../components/OfficeFiles'
import { PanelGrip, usePanelWidth, usePublishedWidth, useWide } from '../components/PanelResize'
import { ago, bytes, displayPath } from '../format'
import { filePanelWidth, rememberFilePanelWidth } from '../panels'
import { replaceBlock, toggleTask, type NoteBlock } from '../notes'
import { fileLines, merged, posOfOffset, selectionsOf, withPassage } from '../selections'
import { citationChat, citationTarget, closeFile, filesDeleted, href, leaveFile, openViewer, parse, REVEAL_LINES, setUnsavedFile, useRouteValue, type LineRange, type PdfPlace, type ViewerTarget } from '../router'
import { useInFront } from '../keptTabs'
import { useApp, useTick } from '../store'
import { filePagesUrl } from '../api'

// Unsaved edits of a file the viewer left without a decision (the browser's Back button): reopening the file
// brings them back while the file on disk is unchanged.
const drafts = new Map<string, { base: ViewedFile; text: string }>()
// Switching to a PDF parks the source draft. It still needs protection if the tab closes on the PDF.
window.addEventListener('beforeunload', (event) => { if (drafts.size) event.preventDefault() })
/** A file was deleted: the unsaved edits kept for it go with it. */
export function dropDraft(path: string) { drafts.delete(path) }
/** Whether the file has unsaved edits, in a viewer or kept for its reopening. */
export const hasDraft = (path: string) => drafts.has(path)
// What the switch between a LaTeX source and its PDF has to say about the file it opens (unsaved changes left out of
// the PDF, a compile that failed, a place that is only estimated), shown once there.
type Rebuild = { tex: string; line: number; pdfSha: string }
type SwitchNote = { text: string; rebuild?: Rebuild }
const switchNotes = new Map<string, SwitchNote>()
const MOD_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl'
// Where the reader was in some notes when Ask opened their conversation in a new viewer (beside it, or the notes in
// their project's folder): the block asked about and its distance from the top of the view, for the next viewer of
// those notes, which shows that block at the same height.
const notesPlaces = new Map<string, { line: number; top: number; at: number }>()
// A project's notebook is the project's, edited from the project: it has no notes conversation.
const PROJECT_NOTEBOOK = /(^|\/)projects\/[0-9a-f-]{36}\/project(-deleted)?\.md$/i

/** Whether a press is on an element's own scroll bar (beside or below its content), not on what it holds. */
function onScrollbar(target: Element, event: PointerEvent) {
  if (!(target instanceof HTMLElement)) return false
  const box = target.getBoundingClientRect()
  const right = box.left + target.clientLeft + target.clientWidth, bottom = box.top + target.clientTop + target.clientHeight
  return (target.scrollHeight > target.clientHeight && event.clientX >= right && event.clientX <= box.right)
    || (target.scrollWidth > target.clientWidth && event.clientY >= bottom && event.clientY <= box.bottom)
}

/** The viewer page (#/file?path=…), for a file opened where no conversation is open; the bar above leads back. */
export function FileView({ target }: { target?: ViewerTarget }) {
  if (!target) return <div className="file-view"><ErrorNote>No file was given.</ErrorNote></div>
  return <FileViewer target={target} />
}

/** A workspace file in the viewer beside a conversation. */
export function FilePanel({ target }: { target: ViewerTarget }) {
  const label = target.kind === 'document' ? 'Cited document' : 'File ' + target.path.split('/').pop()
  return <ViewerPanel label={label}><FileViewer target={target} onClose={closeFile} /></ViewerPanel>
}

/**
 * The viewer beside a conversation, in the notebook's place (the notebook comes back when it closes): a workspace
 * file, or a document an agent produced (ResultPanel). It is resized like the notebook, up to 75% of the window,
 * so that the reader can write a message while reading.
 */
/** Inside a notebook tab, the viewer is the tab's content: the notebook gives it its frame, width and Escape. */
export const InNotebookTab = createContext(false)

export function ViewerPanel({ label, children }: { label: string; children: ReactNode }) {
  if (useContext(InNotebookTab)) return <div className="file-tab" aria-label={label}>{children}</div>
  return <SidePanel label={label}>{children}</SidePanel>
}

function SidePanel({ label, children }: { label: string; children: ReactNode }) {
  const wide = useWide()
  const [width, setWidth] = usePanelWidth(() => filePanelWidth() ?? Math.round(window.innerWidth * 0.45))
  const [dragging, setDragging] = useState(false)
  const pane = useRef<HTMLElement>(null)
  usePublishedWidth(pane, width)
  // Covering the page on a narrow screen, it closes with Escape like the notebook.
  useEffect(() => {
    if (wide) return
    const keys = (event: KeyboardEvent) => { if (event.key === 'Escape' && !modalOpen()) closeFile() }
    document.addEventListener('keydown', keys)
    return () => document.removeEventListener('keydown', keys)
  }, [wide])
  return <>
    {!wide && <div className="work-panel-scrim" onClick={closeFile} aria-hidden="true" />}
    <aside ref={pane} className={'work-panel file-panel' + (dragging ? ' file-panel-dragging' : '')}
      role={wide ? 'complementary' : 'dialog'} aria-modal={!wide || undefined} aria-label={label}
      style={{ '--work-panel-width': width + 'px' } as CSSProperties}>
      {wide && <PanelGrip label="File viewer width" width={width} onWidth={setWidth} onCommit={rememberFilePanelWidth} onDragging={setDragging} />}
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
  const inTab = useContext(InNotebookTab)
  return <header className="work-panel-head file-panel-head">
    <span className="notebook-header-mark" aria-hidden="true"><FileIcon size={17} /></span>
    <div className="notebook-heading">
      <h2 title={title || name}>{name}</h2>
      <span className="notebook-head-status">{meta}</span>
    </div>
    {tools}
    {download && <a className="icon-btn" href={download} download={downloadName || true} aria-label={'Download ' + name}
      title={downloadTitle || 'Download'}><DownloadIcon size={18} /></a>}
    {/* In a notebook tab, the tab's own cross closes the file: one cross, not two. */}
    {!inTab && <button type="button" className="icon-btn" aria-label="Close the viewer" title="Close the viewer" onClick={onClose}><CloseIcon size={18} /></button>}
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
  // The block of rendered Markdown notes being edited in place (a double-click), its changes in the draft.
  const [cell, setCell] = useState<NotesCell | null>(null)
  const { status, snapshot: tasks } = useApp()
  const file = snapshot ? null : original
  const path = original?.path || target.path
  const { kind, path: requestedPath } = target
  const docId = kind === 'document' ? requestedPath : target.citation?.id
  const cited = kind === 'document' ? target.lines : target.citation?.lines
  const chat = useRouteValue(citationChat)
  // In a notebook tab not in front, the file keeps its state but answers no shortcut, link or reveal.
  const inFront = useInFront()
  const inTab = useContext(InNotebookTab)
  const filesChanged = useTick('files')
  const [lines, setLines] = useState<LineRange>()
  const dirty = !!original && original.text !== undefined && draft !== original.text
  const panel = !!onClose
  // The switch between a LaTeX source and its PDF (file.pair), at the same place: the PDF's point on screen, the
  // switch in progress, and what the switch that opened this file had to say.
  const view = useRef<HTMLDivElement>(null)
  const pdfHandle = useRef<PdfHandle | null>(null)
  const [switching, setSwitching] = useState('')
  const [note, setNote] = useState<SwitchNote | undefined>(() => switchNotes.get(target.path))
  const [rebuilding, setRebuilding] = useState<Rebuild | null>(null)
  useEffect(() => { switchNotes.delete(target.path) }, [target.path])

  // An in-flight source lookup or a second citation in this file must preserve the reader's live draft.
  const showFile = useEffectEvent((value: ViewedFile) => {
    const kept = drafts.get(value.path)
    const current = dirty && original?.path === value.path ? { base: original, text: draft } : kept
    if (current && current.base.sha256 !== value.sha256 && current.text !== value.text) {
      if (docId) return false
      setFile(current.base); setDraft(current.text); setSnapshot(null)
      setError('The file changed since it was opened.')
      return true
    }
    const text = current?.text ?? value.text ?? ''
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

  // A files event (a save, a worker's document, a compile) reads the open file's facts again: its PDF pair, its date,
  // and its text while nothing is unsaved. The place, the notices and the editing state stay as the reader has them.
  // While its deletion is under way the file is not read again.
  const leaving = useRef(false)
  const openPath = useEffectEvent(() => leaving.current ? undefined : original?.path)
  const refreshFile = useEffectEvent((value: ViewedFile) => {
    if (!original || original.path !== value.path || saving) return
    if (value.sha256 !== original.sha256 && dirty && draft !== value.text) { setError('The file changed since it was opened.'); return }
    const facts = (item: ViewedFile) => [item.kind, item.sha256, item.updated_at, item.size, item.pair, item.editable].join('\n')
    if (facts(value) === facts(original)) return
    setFile(value)
    if (!dirty) { setDraft(value.text ?? ''); setCell(null) }  // a block open with nothing typed closes on new text
  })
  useEffect(() => {
    const open = openPath()
    if (!open) return
    let active = true
    api.viewFile(open).then((value) => { if (active) refreshFile(value) }, () => { /* a file that is gone stays as it is shown */ })
    return () => { active = false }
  }, [filesChanged])

  useEffect(() => {
    if (!docId || !inFront) return
    const reveal = () => setRecheck((n) => n + 1)
    window.addEventListener(REVEAL_LINES, reveal)
    return () => window.removeEventListener(REVEAL_LINES, reveal)
  }, [docId, inFront])

  // If another save-and-compile arrives during a write, save its snapshot next using the
  // digest returned by the first write. Typing alone never adds a save to the queue.
  const writing = useRef<Promise<boolean> | null>(null)
  const requestedText = useRef('')
  /** Save `text` (the draft by default); false when it was refused or failed, true when there is nothing to save. */
  const save = useCallback((text?: string) => {
    const content = text ?? draft
    if (!file?.sha256) return false
    if (writing.current) {
      if (!file.compilable) return false
      requestedText.current = content
      return writing.current
    }
    if (content === file.text) return true
    requestedText.current = content
    setSaving(true); setError('')
    const write = async (sha: string) => {
      try {
        let text: string
        do {
          text = requestedText.current
          const result = await api.saveFile(path, text, sha)
          sha = result.sha256
          setFile({ ...file, text, sha256: sha, size: result.size, updated_at: new Date().toISOString() })
          window.dispatchEvent(new Event(REFRESH_CITATIONS))
        } while (text !== requestedText.current)
        setSaved('Saved')
        return true
      } catch (reason) {
        setError((reason as Error).message)
        return false
      } finally {
        writing.current = null
        requestedText.current = ''
        setSaving(false)
      }
    }
    writing.current = write(file.sha256)
    return writing.current
  }, [file, path, draft, dirty])

  // Saves need not wait for a build. Only the latest requested build waits its turn,
  // and only its unchanged, still visible source may switch to the PDF.
  const toPdfLatest = useRef<(line: number, rebuild?: Rebuild, autoOpen?: () => boolean) => Promise<void>>(async () => {})
  const latest = useRef(0)
  const building = useRef<Promise<void> | null>(null)
  const editor = useRef({ draft, inFront })
  editor.current = { draft, inFront }
  const [compiling, setCompiling] = useState(false)
  const [compiled, setCompiled] = useState<FileCompile | null>(null)
  const [replacing, setReplacing] = useState(false)
  useEffect(() => { setCompiled(null); setReplacing(false) }, [path])
  const compile = useCallback(async (pdfSha?: string) => {
    if (!file?.compilable) return
    const request = ++latest.current
    if ((dirty || writing.current) && !(await save())) return
    if (building.current) await building.current
    if (request !== latest.current || !view.current) return
    const current = () => request === latest.current && !!view.current && editor.current.inFront && editor.current.draft === draft
    const build = async () => {
      setCompiling(true); setError('')
      try {
        const result = await api.compileFile(path, pdfSha)
        if (request !== latest.current) return
        setCompiled(result.ok ? null : result)
        if (result.needs_rebuild && current()) setReplacing(true)
        else if (result.ok && current()) await toPdfLatest.current(currentLine(), undefined, current)
      } catch (reason) {
        if (request === latest.current) setError((reason as Error).message)
      } finally {
        building.current = null
        setCompiling(false)
      }
    }
    building.current = build()
    await building.current
  }, [file?.compilable, dirty, save, path, draft])
  const errorLines = useMemo(() => new Set((compiled?.errors || []).filter((e) => e.file === path && e.line).map((e) => e.line as number)), [compiled, path])
  /** An error's line: in this source, selected in the editor; in an \input file, opened in its own tab. */
  const showError = (error: CompileError) => {
    if (!error.file || !error.line) return
    const range = { start: error.line, end: error.line }
    if (error.file !== path) { openViewer({ kind: 'file', path: error.file, lines: range }, { keep: true }); return }
    setLines(range)
    window.dispatchEvent(new Event(REVEAL_LINES))
  }

  useEffect(() => {
    if (!inFront) return
    const keys = (event: KeyboardEvent) => {
      const command = event.ctrlKey || event.metaKey, key = event.key.toLowerCase()
      // A LaTeX source that compiles: Ctrl+S, like Ctrl+Enter, saves and compiles; elsewhere Ctrl+S only saves.
      if (command && (key === 'enter' || key === 's') && file?.compilable && !modalOpen()) { event.preventDefault(); void compile() }
      else if (command && key === 's' && file?.editable) { event.preventDefault(); void save() }
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [save, compile, file?.editable, file?.compilable, inFront])
  useEffect(() => { if (dirty) setSaved('') }, [dirty])
  // Unsaved changes: kept for a reopening, announced to whatever would replace the viewer.
  useEffect(() => {
    if (!original?.sha256) return
    if (dirty) drafts.set(path, { base: original, text: draft })
    else drafts.delete(path)
  }, [path, original?.sha256, draft, dirty])
  useEffect(() => {
    if (!dirty) return
    setUnsavedFile(path, () => { drafts.delete(path) })
    return () => setUnsavedFile(path, null)
  }, [dirty, path])
  // Links (Back to conversation, the sidebar, a job) replace the viewer in this window: unsaved changes ask first.
  // In the notebook, a link that stays in the conversation keeps this file's tab, and so its changes.
  useEffect(() => {
    if (!dirty) return
    const guard = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null
      if (!link || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      const route = parse(link.getAttribute('href') || '')
      const same = route.viewer?.kind === kind && route.viewer.path === requestedPath
      if (same || inTab && route.id && route.id === parse(window.location.hash).id) return
      if (!leaveFile()) { event.preventDefault(); event.stopPropagation() }
    }
    document.addEventListener('click', guard, true)
    return () => document.removeEventListener('click', guard, true)
  }, [dirty, kind, requestedPath, inTab])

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
   * (they stay as a draft for the switch back). Recheck automatic navigation after the lookup too. */
  const toPdf = async (line: number, rebuild?: Rebuild, autoOpen?: () => boolean) => {
    if (!(file?.pair || file?.compilable) || switching) return
    const location = window.location.href
    setSwitching(rebuild ? 'Compiling…' : 'Opening…'); setError('')
    try {
      const tex = rebuild?.tex ?? path
      const found = await api.syncForward(tex, line, dirty, rebuild?.pdfSha)
      if (window.location.href !== location || (autoOpen && !autoOpen())) return
      const message = { text: found.note, rebuild: found.needs_rebuild && found.pdf_sha && !dirty
        ? { tex, line, pdfSha: found.pdf_sha } : undefined }
      if (rebuild) {
        setNote(found.note ? message : undefined)
        setRecheck((value) => value + 1)
      } else if (found.note) switchNotes.set(found.pdf, message)
      const place: PdfPlace = found.page && found.y !== undefined
        ? { page: found.page, y: found.y, box: [found.h ?? 0, (found.v ?? found.y) - (found.H ?? 0), found.W ?? 0, found.H ?? 0] }
        : { fraction: found.fraction ?? 0 }
      openViewer({ kind: 'file', path: found.pdf, place }, { keep: true })
    } catch (reason) {
      if (rebuild && reason instanceof ApiError && reason.status === 409) {
        setNote({ text: 'The PDF changed. Open it again from the source before recompiling.' })
        setRecheck((value) => value + 1)
      } else if (!autoOpen || autoOpen()) setError((reason as Error).message)
    } finally {
      setSwitching('')
    }
  }
  toPdfLatest.current = toPdf
  /** From the PDF to its source at the line of `point` (an estimate without SyncTeX data for this PDF). */
  const toSource = async (point: PdfPoint | null | undefined) => {
    if (!file?.pair || switching) return
    if (!point) { openViewer({ kind: 'file', path: file.pair }); return }
    const location = window.location.href
    setSwitching('Opening…'); setError('')
    try {
      const found = await api.syncInverse(path, point.page, point.x, point.y, point.fraction)
      if (window.location.href !== location) return
      if (found.approximate) switchNotes.set(found.tex, { text: 'This source line is an estimate. The current PDF has no matching SyncTeX map.' })
      openViewer({ kind: 'file', path: found.tex, lines: { start: found.line, end: found.line } }, { keep: true })
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setSwitching('')
    }
  }
  const saveTitle = file?.compilable ? `Save without compiling (${MOD_KEY}+S saves and compiles)` : `Save (${MOD_KEY}+S)`
  const compileButton = file?.compilable && <button type="button" className="btn btn-quiet btn-small" disabled={compiling || saving}
    onClick={() => void compile()} title={`Compile into ${file.name.replace(/\.tex$/i, '.pdf')} (${MOD_KEY}+Enter or ${MOD_KEY}+S)${dirty ? '; your changes are saved first' : ''}`}>
    {compiling ? 'Compiling…' : 'Compile'}</button>
  const pdfName = compiled?.pdf.split('/').pop() || ''
  const compileNote = compiled && !compiled.needs_rebuild && !compiled.ok && (
    <div className="error-note file-view-compile" role="alert">
        <p>The document did not compile.{compiled.note ? ' ' + compiled.note : ''}{' '}
          <button type="button" className="link-btn" onClick={() => setCompiled(null)}>Dismiss</button></p>
        {compiled.errors.length > 0 && <ul>{compiled.errors.map((error, index) => <li key={index}>
          {error.file && error.line
            ? <button type="button" className="link-btn" onClick={() => showError(error)}>
                {error.file === path ? '' : error.file.split('/').pop() + ', '}line {error.line}</button>
            : null}{error.file && error.line ? ': ' : ''}{error.message}</li>)}</ul>}
      </div>)
  const switchButton = file?.pair && (file.kind === 'text'
    ? <button type="button" className="btn btn-quiet btn-small" disabled={!!switching} onClick={() => void toPdf(currentLine())}
        title={`Show the PDF at this place (or ${MOD_KEY}+click a line)${dirty ? '. Unsaved changes are not compiled' : '; the source is compiled first if needed'}`}>
        {switching || 'View the PDF'}</button>
    : file.kind === 'pdf'
      ? <button type="button" className="btn btn-quiet btn-small" disabled={!!switching} onClick={() => void toSource(pdfHandle.current?.current())}
          title={`Show the LaTeX source at this place (or ${MOD_KEY}+click the page)`}>{switching || 'View source'}</button>
      : null)

  // Markdown notes of the open folder have a conversation of their own (Ask), where their questions are answered.
  const prefix = status?.workspace_path ? status.workspace_path + '/' : ''
  const notesPath = file?.kind === 'markdown' && file.editable && !snapshot && path.startsWith(prefix)
    && /\.md$/i.test(path) && !PROJECT_NOTEBOOK.test(path) ? path.slice(prefix.length) : null
  const asked = useAsked(path)
  /** Send a question asked from this file to the file's own conversation (`conversation`, its path in the open
   * folder), shown here while it is answered (`entry`); the conversation opens beside the file. `place`: the line
   * asked about and its distance from the top of the view, for a new viewer of the file. */
  const [placing, setPlacing] = useState<{ choice: PlacementChoice; resolve: (value: FilePlacement | null) => void } | null>(null)
  const askIn = async (conversation: string, entry: AskedQuestion, anchor: NotesAnchor, place: { line: number; top: number } | null) => {
    const id = entry.id
    updateAsked(path, (list) => [...list, entry])
    let shown = path
    try {
      let reply = await api.notesChat(conversation)
      if ('choose' in reply) {
        // A file in no project: where its conversation goes is the user's choice (FileProject.tsx).
        const offered = reply.choose
        const chosen = await new Promise<FilePlacement | null>((resolve) => setPlacing({ choice: offered, resolve }))
        setPlacing(null)
        if (!chosen) throw new Error('')  // cancelled: the question stays where it was written, unsent
        reply = await api.notesChat(conversation, chosen)
        if ('choose' in reply) throw new Error('The conversation of this file could not be created.')
      }
      const chat = reply
      // Notes outside a project go into a new project's folder on their first question: the viewer follows them.
      const bound = prefix + (chat.notes?.path || conversation)
      if (bound !== path) {
        updateAsked(path, (list) => list.filter((item) => item.id !== id))
        updateAsked(bound, (list) => [...list, entry])
        shown = bound
      }
      const sent = await api.route(chat.id, { content: entry.question, files: [], upload_ids: [], notes: anchor })
      updateAsked(shown, (list) => list.map((item) => item.id === id ? { ...item, state: 'working', task: sent.task?.id } : item))
      // The conversation opens beside the file, which stays open.
      const route = parse(window.location.hash)
      if (route.id !== chat.id || shown !== path) {
        if (place) notesPlaces.set(shown, { ...place, at: Date.now() })
        window.location.hash = href('free', chat.id, null, null, undefined, { kind: 'file', path: shown })
      }
    } catch (reason) {
      updateAsked(shown, (list) => list.filter((item) => item.id !== id))
      throw reason
    }
  }
  const ask = async (block: NoteBlock, question: string) => {
    // A question is about the notes as saved: edits not saved yet are saved first.
    if (dirty && !(await save())) throw new Error('The notes could not be saved, so the question was not sent: see the message above.')
    const box = view.current
    const element = box?.querySelector<HTMLElement>(`.notes-block[data-line="${block.start}"]`)
    const top = box && element ? element.getBoundingClientRect().top - box.getBoundingClientRect().top : null
    const entry: AskedQuestion = { id: newPassageId(), start: block.start, source: block.source, question, state: 'sending', sent: Date.now() }
    await askIn(notesPath!, entry, { start: block.start, end: block.end, text: block.source }, top !== null ? { line: block.start, top } : null)
  }

  // Any other text file of the open folder has a conversation of its own too (notes.py): Ask selects passages of it
  // (DocumentAsk.tsx), and the question about them goes there. Markdown notes keep their blocks' Ask.
  const documentPath = file?.kind === 'text' && file.editable && !snapshot ? file.conversation ?? null : null
  const [selecting, setSelecting] = useState(false)
  const [selection, setSelection] = useState<SelectionState>(NO_SELECTION)
  const [question, setQuestion] = useState('')
  const [sending, setSending] = useState(false)
  const [askError, setAskError] = useState('')
  const draftLines = useMemo(() => fileLines(draft), [draft])
  /** The editor's own selection while it has the focus ([start, end] in its text), to become the first passage. */
  const editorSelection = () => {
    const area = view.current?.querySelector<HTMLTextAreaElement>('textarea.code-editor-input, textarea.file-view-editor')
    return area && document.activeElement === area && area.selectionStart !== area.selectionEnd
      ? [area.selectionStart, area.selectionEnd] as const : null
  }
  const keptSelection = useRef<readonly [number, number] | null>(null)
  const startSelecting = (from: readonly [number, number] | null) => {
    let initial = NO_SELECTION
    if (from) {
      const made = withPassage(draftLines, [], { id: newPassageId(), start: posOfOffset(draftLines, from[0]), end: posOfOffset(draftLines, from[1]) }, false)
      if (made.id) initial = { passages: made.passages, focus: made.id, pending: null }
    }
    view.current?.querySelector<HTMLTextAreaElement>('textarea')?.blur()
    window.getSelection()?.removeAllRanges()
    setSelection(initial); setAskError(''); setSelecting(true)
  }
  const leaveSelecting = useCallback(() => { setSelecting(false); setSelection(NO_SELECTION); setAskError('') }, [])
  // Another file, or one that has no conversation, ends the selecting; new text from disk keeps the passages in it.
  useEffect(() => { if (!documentPath) leaveSelecting() }, [documentPath, leaveSelecting])
  useEffect(() => { leaveSelecting() }, [path, leaveSelecting])
  useEffect(() => {
    setSelection((value) => value.passages.length ? { ...value, passages: merged(draftLines, value.passages) } : value)
  }, [draftLines])
  // Ctrl+I (⌘+I) starts selecting, again stops it; Escape drops the passages, then stops.
  const shortcut = useEffectEvent((event: KeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'i') {
      event.preventDefault(); event.stopPropagation()
      if (selecting) leaveSelecting()
      else startSelecting(editorSelection())
    } else if (event.key === 'Escape' && selecting && !modalOpen()) {
      event.preventDefault(); event.stopPropagation()
      if (selection.passages.length || selection.pending) setSelection(NO_SELECTION)
      else leaveSelecting()
    }
  })
  useEffect(() => {
    if (!inFront || !documentPath) return
    window.addEventListener('keydown', shortcut, true)
    return () => window.removeEventListener('keydown', shortcut, true)
  }, [inFront, documentPath])
  // A click outside the file stops selecting and drops the passages. Scrolling never does: a drag, a scroll bar
  // (the browser's, or the app's thumbs) or a touch that scrolls is not a click.
  useEffect(() => {
    if (!selecting) return
    let down: { x: number; y: number } | null = null
    const pressed = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      down = target && !target.closest('.code-editor-selecting, .doc-ask-toggle, .doc-ask-hint, .modal-scrim, .modal, .scroll-rail')
        && !onScrollbar(target, event) ? { x: event.clientX, y: event.clientY } : null
    }
    const released = (event: PointerEvent) => {
      if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) < 6) leaveSelecting()
      down = null
    }
    const cancelled = () => { down = null }
    document.addEventListener('pointerdown', pressed, true)
    document.addEventListener('pointerup', released, true)
    document.addEventListener('pointercancel', cancelled, true)
    return () => {
      document.removeEventListener('pointerdown', pressed, true)
      document.removeEventListener('pointerup', released, true)
      document.removeEventListener('pointercancel', cancelled, true)
    }
  }, [selecting, leaveSelecting])
  const askDocument = async () => {
    const passages = selection.passages, text = question.trim()
    if (!documentPath || !passages.length || !text || sending) return
    setSending(true); setAskError('')
    try {
      // A question is about the file as saved: edits not saved yet are saved first.
      if (dirty && !(await save())) throw new Error('The file could not be saved, so the question was not sent: see the message above.')
      const scroller = view.current?.querySelector<HTMLElement>('.code-editor')
      const row = scroller?.querySelector<HTMLElement>(`.code-line[data-line="${passages[0].start.line}"]`)
      const top = scroller && row ? row.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null
      const entry: AskedQuestion = { id: newPassageId(), start: passages[0].start.line, source: '', question: text, state: 'sending',
        sent: Date.now(), passages: passages.map(({ start, end }) => ({ start, end })) }
      const selections = selectionsOf(draftLines, passages)
      if (!selections.length) throw new Error('The passages hold no text: select some.')
      await askIn(documentPath, entry, { selections }, top !== null ? { line: passages[0].start.line, top } : null)
      setQuestion('')
      leaveSelecting()
    } catch (reason) {
      setAskError((reason as Error).message)
    } finally {
      setSending(false)
    }
  }
  const askedPassages = useMemo(() => asked.flatMap((item) => item.passages ? [{ id: item.id, question: item.question, state: item.state,
    error: item.error, passages: item.passages }] : []), [asked])
  const askButton = documentPath && <button type="button" className={'btn btn-small doc-ask-toggle ' + (selecting ? 'btn-primary' : 'btn-quiet')}
    aria-pressed={selecting} onMouseDown={() => { keptSelection.current = editorSelection() }}
    onClick={() => { if (selecting) leaveSelecting(); else startSelecting(keptSelection.current); keptSelection.current = null }}
    title={selecting ? `Stop selecting (${MOD_KEY}+I, or a click outside the file)` : `Select passages of this file and ask about them (${MOD_KEY}+I)`}>
    Ask</button>
  // A new viewer of notes just asked about shows the block asked about where it was (not the top of the notes).
  useLayoutEffect(() => {
    const place = notesPlaces.get(path)
    const box = view.current
    if (!place || !box || !(file?.kind === 'markdown' && !editing || file?.kind === 'text')) return
    notesPlaces.delete(path)
    if (Date.now() - place.at > 30_000) return
    if (file.kind === 'text') {
      const scroller = box.querySelector<HTMLElement>('.code-editor')
      const row = scroller?.querySelector<HTMLElement>(`.code-line[data-line="${place.line}"]`)
      if (scroller && row) scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top
        - Math.max(0, Math.min(place.top, scroller.clientHeight - 80))
      return
    }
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
    void Promise.resolve(save(next)).then((ok) => { if (!ok) setDraft(original?.text ?? draft) })
  }
  /** Leave the editor of Markdown notes for their rendering, saved first. */
  const saveAndView = async () => {
    if (dirty && !(await save())) return
    setEditing(false); setCaret(undefined)
  }
  /** Leave the block edited in place, saving its changes: as a click elsewhere, Escape, Shift+Enter or Ask do. */
  const leaveCell = () => {
    setCell(null)
    if (dirty) void save()
  }
  const commitCell = useEffectEvent(leaveCell)  // for the listener below
  // While a block is edited in place, a click anywhere else leaves it, saved. Save and Edit at the top, and Ask, do
  // it themselves (Edit keeps the draft for the whole source).
  useEffect(() => {
    if (!cell) return
    const away = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (!target || target.closest('.notes-cell, .notes-ask, .file-view-mode, .modal-scrim')) return
      commitCell()
    }
    document.addEventListener('pointerdown', away, true)
    return () => document.removeEventListener('pointerdown', away, true)
  }, [cell])
  /** The block edited in place: its new source replaces its lines in the draft. */
  const editCell = (source: string) => {
    if (!cell) return
    const next = replaceBlock(draft, cell.start, cell.end, source)
    setDraft(next.text)
    if (next.end !== cell.end) setCell({ ...cell, end: next.end })
  }
  // Deleting the file shown: asked for here, confirmed in a dialog, and the viewer closes with the file.
  const [deleting, setDeleting] = useState<'ask' | 'busy' | null>(null)
  const [deleteError, setDeleteError] = useState('')
  const copyText = (file?.kind === 'markdown' || file?.kind === 'text')
    && <CopyButton label="Copy" title="Copy the whole text of this file, unsaved changes included" text={draft} />
  const remove = async () => {
    setDeleting('busy'); setDeleteError(''); leaving.current = true
    try {
      const { files } = await api.deleteFiles([path])
      if (!files[0]?.deleted) throw new Error(files[0]?.error || 'The file was not deleted.')
      // Its unsaved changes and its notebook tab go with it, so closing asks nothing.
      drafts.delete(path); filesDeleted([path])
      closeFile()
    } catch (reason) {
      leaving.current = false; setDeleteError((reason as Error).message); setDeleting('ask')
    }
  }
  const deletable = !!file && !snapshot && kind === 'file'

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
  // The source's draft parked by the switch to this PDF: said here, since nothing else on screen shows it.
  const parked = file?.kind === 'pdf' && file.pair && drafts.has(file.pair) ? file.pair.split('/').pop() : ''
  const meta = (snapshot ? 'Cited source' : '') + (folder ? folder + ' · ' : '') + (file ? `${bytes(file.size)} · modified ${ago(file.updated_at)}` : '')
    + (lineLabel ? ' · ' + lineLabel : '')
    + (parked ? ` · Unsaved changes in ${parked}` : '')
    + (file?.encoding && file.encoding !== 'utf-8' ? ` · ${file.encoding}` : '')
  const conflict = error.includes('changed since it was opened')
  const state = saving ? 'Saving…' : dirty ? 'Unsaved changes' : saved
  const workingFile = snapshot && original && <button type="button" className="btn btn-quiet btn-small"
    onClick={() => { setSnapshot(null); setLines(undefined); setEditing(true) }}>{dirty ? 'Return to draft' : 'Open working file'}</button>
  // Markdown notes: Edit opens the whole source; Save and view saves and goes back to the rendering (Ctrl+S saves
  // alone). On the rendering, a block double-clicked is edited in place: Save writes the notes and shows it again.
  const markdownMode = file?.kind === 'markdown' && (editing
    ? <button type="button" className="btn btn-primary btn-small file-view-mode" disabled={saving} onClick={() => void saveAndView()}
        title="Save and go back to the rendered notes">{dirty ? 'Save and view' : 'View'}</button>
    : <>
      {(cell || dirty) && <button type="button" className="btn btn-primary btn-small file-view-mode" disabled={!dirty || saving}
        onClick={() => void Promise.resolve(save()).then((ok) => { if (ok) setCell(null) })} title="Save the notes (Ctrl+S)">Save</button>}
      <button type="button" className="btn btn-quiet btn-small file-view-mode"
        onClick={() => { if (cell) setCaret({ line: cell.caret ?? cell.start }); setCell(null); setEditing(true) }}
        title="Edit the whole source (double-click a block to edit it alone)">Edit</button>
    </>)
  const saveButton = file?.editable && file.kind !== 'markdown' && <button type="button" className="btn btn-primary btn-small"
    disabled={!dirty || saving} onClick={() => void save()} title={saveTitle}>Save</button>
  const actions = <>
    {askButton}
    {workingFile}
    {copyText}
    {file && <a className="btn btn-quiet btn-small" href={fileDownloadUrl(path)} download={file.name}
      title={dirty ? 'Download the file as last saved; save first to include your changes' : 'Download this file'}>
      <DownloadIcon size={14} /> Download</a>}
    {compileButton}
    {switchButton}
    {deletable && <button type="button" className="btn btn-quiet btn-small" onClick={() => { setDeleteError(''); setDeleting('ask') }}
      title="Delete this file from its folder"><TrashIcon size={14} /> Delete</button>}
    {file?.editable && <span className="muted small file-view-state" role="status">{state}</span>}
    {markdownMode}
    {saveButton}
  </>
  return (
    <>
      {panel && <ViewerHead name={name} title={snapshot?.title || displayPath(path)} onClose={onClose!}
        meta={<>{meta}{state && <> · <span className="file-view-state-inline">{state}</span></>}<span className="sr-only" role="status">{state}</span></>}
        tools={<>
          {askButton}
          {workingFile}
          {copyText}
          {compileButton}
          {switchButton}
          {markdownMode}
          {saveButton}
          {deletable && <button type="button" className="icon-btn" aria-label={'Delete ' + name} title="Delete this file from its folder"
            onClick={() => { setDeleteError(''); setDeleting('ask') }}><TrashIcon size={17} /></button>}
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
        {compileNote}
        {note && <p className="warning-note file-view-switch-note" role="status">{note.text}{' '}
          {note.rebuild && <button type="button" className="btn btn-small" disabled={!!switching}
            onClick={() => setRebuilding(note.rebuild!)}>Recompile PDF</button>}{' '}
          <button type="button" className="link-btn" onClick={() => setNote(undefined)}>Dismiss</button></p>}
        {conflict && <p className="warning-note" role="alert">This file changed on disk after you opened it, so your changes were not saved. <button type="button" className="link-btn" onClick={reload}>Reload it</button> (this discards them), or copy your text before reloading.</p>}
        {!file && !snapshot && !error && <Loading />}
        {snapshot && <CodeView name={snapshot.title} text={snapshot.text} syntax={snapshot.syntax} lines={lines} />}
        {file?.kind === 'pdf' && <PdfView path={path} name={file.name} version={file.updated_at} place={target.place}
          handle={file.pair ? pdfHandle : undefined} onSource={file.pair ? (point) => void toSource(point) : undefined} />}
        {file?.kind === 'image' && <div className="file-view-image"><img src={fileRawUrl(path)} alt={file.name} /></div>}
        {(file?.kind === 'docx' || file?.kind === 'xlsx') && <OfficeFilePreview format={file.kind} name={file.name}
          key={file.path + ':' + file.updated_at} preview={file.office} pagesUrl={filePagesUrl(path) + '&v=' + encodeURIComponent(file.updated_at)} warnings={file.note ? [file.note] : undefined}
          load={async (offset, sheet) => {
            const result = await api.viewFile(path, { sheet, offset })
            if (!result.office) throw new Error(result.note || 'This part of the file could not be opened.')
            return result.office
          }} />}
        {file?.kind === 'markdown' && (editing
          ? <CodeEditor name={file.name} value={draft} onChange={setDraft} lines={lines} caret={caret} autoFocus={!caret} />
          : <NotesDocument text={draft} onEdit={(line) => { setCaret({ line }); setEditing(true) }} onToggle={tick}
              cell={cell} onCell={file.editable ? (block, line) => setCell({ start: block.start, end: block.end, caret: line }) : undefined}
              onCellText={editCell} onCellClose={leaveCell}
              onAsk={notesPath ? ask : undefined} asked={asked}
              onDismiss={(id) => updateAsked(path, (list) => list.filter((item) => item.id !== id))} />)}
        {selecting && <p className="doc-ask-hint muted small" role="status">Select a passage: drag across it, or double-click
          where it starts, then where it ends. <kbd>{MOD_KEY}</kbd> held adds another; <kbd>Shift</kbd>+click stretches the nearest
          one to the click; drag a passage's ends to move them. <kbd>{MOD_KEY}+I</kbd> or a click outside the file stops.</p>}
        {file?.kind === 'text' && <CodeEditor name={file.name} value={draft} onChange={setDraft} lines={lines} errorLines={errorLines}
          onSyncClick={file.pair ? (line) => void toPdf(line) : undefined} selecting={selecting}
          overlay={documentPath && (selecting || askedPassages.length > 0) ? <SelectionLayer lines={draftLines} active={selecting}
            value={selection} onChange={setSelection} asked={askedPassages}
            bubble={<AskBubble count={selection.passages.length} question={question} onQuestion={setQuestion}
              onSend={() => void askDocument()} onCancel={() => setSelection(NO_SELECTION)} sending={sending} error={askError} />} />
            : undefined} />}
        {file?.kind === 'too_large' && <p className="muted file-view-note">{file.note || 'This file is too large to open here.'}</p>}
        {file?.kind === 'unsupported' && <p className="muted file-view-note">{file.note || 'This kind of file cannot be shown here.'}</p>}
      </div>
      {deleting && file && <Modal title="Delete this file?" icon={<TrashIcon />} tone="danger" onClose={deleting === 'busy' ? undefined : () => setDeleting(null)}>
        <p><strong>{file.name}</strong> is deleted from {folder || 'the open folder'} and cannot be recovered.
          {dirty ? ' Your unsaved changes are lost with it.' : ''}
          {file.pair ? ` ${file.pair.split('/').pop()} stays in the folder.` : ''}</p>
        <ErrorNote>{deleteError}</ErrorNote>
        <div className="modal-actions">
          <button type="button" className="btn" disabled={deleting === 'busy'} onClick={() => setDeleting(null)}>Cancel</button>
          <button type="button" className="btn btn-delete" disabled={deleting === 'busy'} onClick={() => void remove()}>
            <TrashIcon size={15} /> {deleting === 'busy' ? 'Deleting…' : 'Delete file'}</button>
        </div>
      </Modal>}
      {placing && <FilePlacementDialog choice={placing.choice} onChoose={(value) => placing.resolve(value)} onCancel={() => placing.resolve(null)} />}
      {replacing && file && compiled && <Modal title="Replace this PDF?" icon={<FileIcon />} tone="caution" onClose={() => setReplacing(false)}>
        <p><strong>{pdfName}</strong> was not compiled here. It is replaced with a PDF compiled from the saved source. If the compilation fails, it stays.</p>
        <p><a href={fileDownloadUrl(compiled.pdf)} download={pdfName}>Download it first</a> if you want to keep this version.</p>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => setReplacing(false)}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={() => { setReplacing(false); void compile(compiled.pdf_sha) }}>Replace PDF</button>
        </div>
      </Modal>}
      {rebuilding && file && <Modal title="Recompile this PDF?" icon={<FileIcon />} tone="caution" onClose={() => setRebuilding(null)}>
        <p><strong>{file.name}</strong> is replaced with a PDF compiled from the saved source{parked ? `; the unsaved changes in ${parked} are not compiled` : ''}. If the compilation fails, this PDF stays.</p>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => setRebuilding(null)}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={() => { setRebuilding(null); void toPdf(rebuilding.line, rebuilding) }}>Recompile PDF</button>
        </div>
      </Modal>}
    </>
  )
}
