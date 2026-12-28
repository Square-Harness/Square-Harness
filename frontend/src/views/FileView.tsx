// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { createContext, Fragment, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { api, apiFetch, ApiError, fileDownloadUrl, fileRawUrl, isFileQuote, REFRESH_CITATIONS, type CitedDocument, type DiffRow, type FileQuote, type ReplyQuote, type CompileError, type FileCompile, type FilePlacement, type NotesAnchor, type PlacementChoice, type ViewedFile } from '../api'
import { PdfView, type PdfHandle, type PdfPoint } from '../components/PdfView'
import { CodeView } from '../components/CodeEditor'
import { FileEditor, loadEditor } from '../editor/FileEditor'
import { fileSource, linePassage, QuoteMargin } from '../components/FileQuote'
import type { EditorHandle } from '../editor/handle'
import { QUOTE_SEND, ReplySelection, type Picked, type QuoteSend } from '../components/ReplyQuote'
import { FilePlacementDialog } from '../components/FileProject'
import { CopyButton, ErrorNote, Loading, Modal, modalOpen } from '../components/common'
import { ChevronIcon, CloseIcon, DownloadIcon, FileIcon, SideBySideIcon, TrashIcon } from '../components/Icons'
import { NotebookDocument } from '../components/Notebook'
import { NotesDocument, updateAsked, useAsked, type AskedQuestion, type NotesCell } from '../components/Notes'
import { OfficeFilePreview } from '../components/OfficeFiles'
import { PanelGrip, usePanelWidth, usePublishedWidth, useWide } from '../components/PanelResize'
import { ago, bytes, displayPath, plural } from '../format'
import { actionOf, keysShown, useShortcuts } from '../shortcuts'
import { filePanelWidth, rememberFilePanelWidth } from '../panels'
import { replaceBlock, toggleTask, type NoteBlock } from '../notes'
import { fileLines } from '../selections'
import { useDraftQuotes } from '../quoteDrafts'
import { ESTIMATED_LINE, ESTIMATED_PLACE, placeOf, showResultPlace, type ResultPlace } from '../resultPlaces'
import { assistantChat, citationChat, citationTarget, closeFile, closeGoneTabs, fileTabKey, filesDeleted, href, leaveFile, linkedKey, openingNotes, OPENING_NOTE, openResult, openViewer, parse, READ_AGAIN, REVEAL_LINES, useRouteValue, type LineRange, type OpeningNote, type ViewerTarget } from '../router'
import { useInFront, useOnScreen } from '../keptTabs'
import { Beside } from '../components/SideBySide'
import { folderOf } from '../links'
import { useApp, useTick } from '../store'
import { dataUrl, FolderBase, linkedChange, quotedKey, readLinkedFile, sameChange, unreadable, useUnlinked, type LinkedChange } from '../linkedFile'
import { compileFolderFile, FOLDER_BUILT, FOLDER_LINKED, FOLDER_SAVED, folderAct, folderDiff, folderForward, folderInverse, folderTexMains, hasFolder, repositoryOf, saveFolderFile, type FolderDiff, type FolderRefusal, type FolderSaved } from '../folder'
import { drafts, followCompile, saveDocument, showLinked, linkedPath, texDrafts, useOpenFile, useUnsavedFiles, type NotSaved } from '../fileDrafts'
import { DiffView } from '../components/Changes'
import { LinkButton, NOT_LINKED } from '../components/FolderActions'
import { FilesMenu } from '../components/FolderPanel'
import { filePagesUrl } from '../api'

const MOD_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl'
// Where the reader was in some notes when Ask opened their conversation in a new viewer (beside it, or the notes in
// their project's folder): the block asked about and its distance from the top of the view, for the next viewer of
// those notes, which shows that block at the same height.
const notesPlaces = new Map<string, { line: number; top: number; at: number }>()
// A project's notebook is the project's, edited from the project: it has no notes conversation.
const PROJECT_NOTEBOOK = /(^|\/)projects\/[0-9a-f-]{36}\/project(-deleted)?\.md$/i
/** A Jupyter notebook: a text file the viewer draws as cells (components/Notebook.tsx) until Edit opens its JSON. */
const isJupyter = (file: ViewedFile | null | undefined) => file?.kind === 'text' && file.name.toLowerCase().endsWith('.ipynb')

/**
 * A write-up's (or a summary's) LaTeX or PDF kept with its job: a conversation's write-up is not written into the
 * folder. The viewer shows it as it shows a file of the folder (the same editor, Reply, the switch between the source
 * and the PDF), and nothing is in the folder until the reader saves an edit, compiles, or replies to a passage: the
 * write-up is then copied into the folder with that edit (api.writeupToFolder) and the viewer goes on with the copy,
 * a file like any other. Once a copy is there, the viewer opens it instead.
 */
export type WriteupSource = {
  job: string; part: 'tex' | 'pdf'; texName: string; texUrl: string; updated: string
  pdfName?: string; pdfUrl?: string; pdfDownload?: string }
/** A file shown with its changes: the conversation its passages are quoted in, and how it is drawn. The text, its unsaved
 * changes, Save and what they have to say are the file's own, whatever draws it. */
export type InChanges = { chat: string
  /** Whether the reader sees all these characters: a passage with folded lines is not quoted. */
  seen: (from: number, to: number) => boolean
  draw: (shown: ShownFile) => ReactNode
  /** Only while this says so, asked each time it is drawn; otherwise the file is shown as it is, by the same viewer. */
  when?: (file: ViewedFile | null, dirty: boolean) => boolean }
export type ShownFile = {
  /** The element that scrolls it. */
  box: RefObject<HTMLDivElement | null>
  file: ViewedFile | null; text: string; onText: (text: string) => void; dirty: boolean
  editor: RefObject<EditorHandle | null>
  /** The lines it was opened at. */
  lines?: LineRange
  /** Makes the text save on a real shortcut (linked folder): for the element that scrolls it. */
  saves: Record<string, string | undefined>
  /** What a save, a conflict or a compile has to say. */
  notices: ReactNode
  /** "Unsaved changes", "Saving…", "Saved". */
  state: string; saveButton: ReactNode; reply: ReactNode
  /** For a LaTeX source: Compile and the way to its PDF; the document it is a part of. */
  build: ReactNode; main: ReactNode
  /** Comment on a line, where its passages can be quoted. */
  comment?: (line: number) => void
  /** The passages quoted from the file, for the margin of the editor: in the file's own tab only. */
  quotes?: ReactNode
}
/** The name the viewer keeps a write-up's file under while it is not in the folder (its drafts, its tab): no path of
 * the folder starts this way. */
export const writeupPath = (job: string, name: string) => 'writeup:' + job + '/' + name

const fileName = (path: string) => path.split('/').pop()!
/** Which document to compile, for a file that is a part of several, or of none that Square found. The choice is kept.
 * `gesture`: what makes the button compile in the linked folder. */
function MainDialog({ file, mains, main, folder, gesture, onChoose, onClose }: { file: string; mains: string[]; main?: string; folder: string
  gesture: (main: string) => { 'data-square-compile'?: string }; onChoose: (main: string) => void; onClose: () => void }) {
  const [typed, setTyped] = useState(folder), named = typed.trim()
  return <Modal title="Choose the main document" icon={<FileIcon />} onClose={onClose}>
    <p>{mains.length > 1 ? <><strong>{file}</strong> is a part of several documents. Compile builds the one you choose.</>
      : mains.length ? <>Compile builds this document for <strong>{file}</strong>.</>
      : <>Square did not find the main document of <strong>{file}</strong>: the .tex file that starts with <code>\documentclass</code> and reads it.</>}</p>
    {mains.length > 0 && <div className="main-choices">{mains.map((item) => <button key={item} type="button" className="btn" aria-current={item === main || undefined}
      {...gesture(item)} onClick={() => onChoose(item)}>{displayPath(item)}{item === main ? ' (used now)' : ''}</button>)}</div>}
    <label className="field main-other">Another file<input type="text" className="text-input" value={typed} spellCheck={false} autoComplete="off" placeholder="main.tex"
      onChange={(event) => setTyped(event.target.value)} /></label>
    <div className="modal-actions">
      <button type="button" className="btn" onClick={onClose}>Cancel</button>
      <button type="button" className="btn btn-primary" disabled={!/\.tex$/i.test(named)} {...gesture(named)} onClick={() => onChoose(named)}>Compile this file</button>
    </div>
  </Modal>
}
const LEFT_OUT = 'Not in this PDF: the unsaved changes in'
/** The unsaved texts that a PDF just built does not have. One saved since then is no longer named. */
function LeftOut({ files, onOpen }: { files: string[]; onOpen: (path: string) => void }) {
  const unsaved = useUnsavedFiles(), left = files.filter((file) => unsaved.includes(file))
  return left.length > 0 && <p className="warning-note file-view-switch-note" role="status">{LEFT_OUT} {left.map((file, i) => <Fragment key={file}>
    {i > 0 && ', '}<button type="button" className="link-btn" title={displayPath(file)} onClick={() => onOpen(file)}>{fileName(file)}</button></Fragment>)}.</p>
}

/** A file ready to be shown: the editor of a text is loaded, and its lines end as the editor gives them back, so that a
 * text typed back to what it was is not an unsaved change. The server puts the file's own line breaks back (save_text). */
export async function openable(value: ViewedFile): Promise<ViewedFile> {
  if (value.text === undefined) return value
  await loadEditor()
  return { ...value, text: value.text.replace(/\r\n?/g, '\n') }
}
/** The comparison read the other way: from the second version to the first. */
function reversed(rows: DiffRow[]): DiffRow[] {
  const all: DiffRow[] = []
  let added: DiffRow[] = []
  for (const row of rows) {
    const back = { ...row, old: row.new, new: row.old, ...(row.type === 'del' ? { type: 'add' } : row.type === 'add' ? { type: 'del' } : {}) } as DiffRow
    if (back.type === 'add') { added.push(back); continue }
    if (back.type !== 'del') { all.push(...added); added = [] }  // the removed lines come first, as in any comparison
    all.push(back)
  }
  return [...all, ...added]
}
const readFile = async (path: string) => openable(await api.viewFile(path))

/** The viewer page (#/file?path=…), for a file opened where no conversation is open; the bar above leads back. */
export function FileView({ target }: { target?: ViewerTarget }) {
  if (!target) return <div className="file-view"><ErrorNote>No file was given.</ErrorNote></div>
  return <FileViewer target={target} />
}

/** A file of the workspace or of the linked folder in the viewer beside a conversation. */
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

/** An image of the linked folder. */
function BlobImage({ blob, name }: { blob: Blob; name: string }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    let active = true
    dataUrl(blob).then((value) => { if (active) setUrl(value) }, () => { /* a blob in memory can always be read */ })
    return () => { active = false }
  }, [blob])
  return url ? <img src={url} alt={name} /> : <Loading />
}

/** The viewer panel's header, for a file or a document: its name and facts, its tools (Edit, Save), then Download
 * and Close on the same line, so that the document below keeps the height. */
export function ViewerHead({ name, title, meta, tools, download, downloadName, downloadTitle, onClose, files }: {
  name: string; title?: string; meta: ReactNode; tools?: ReactNode
  /** The name opens the files of the linked folder. */
  files?: FilesMenu | null
  download?: string; downloadName?: string; downloadTitle?: string; onClose: () => void
}) {
  const inTab = useContext(InNotebookTab)
  return <header className="work-panel-head file-panel-head">
    <span className="notebook-header-mark" aria-hidden="true"><FileIcon size={17} /></span>
    <div className="notebook-heading">
      <h2 title={title || name}>{files ? <button type="button" className="file-name-menu" data-files-menu aria-haspopup="dialog" aria-expanded={files.open}
        onClick={(event) => files.toggle(event.currentTarget)}><span>{name}</span><ChevronIcon size={13} /></button> : name}</h2>
      <span className="notebook-head-status">{meta}</span>
    </div>
    {tools}
    {download && <a className="icon-btn" href={download} download={downloadName || true} aria-label={'Download ' + name}
      title={downloadTitle || 'Download'}><DownloadIcon size={18} /></a>}
    {/* In a notebook tab, the tab's own cross closes the file: one cross, not two. */}
    {!inTab && <button type="button" className="icon-btn" aria-label="Close the viewer" title="Close the viewer" onClick={onClose}><CloseIcon size={18} /></button>}
  </header>
}

const isGone = (reason: unknown) => reason instanceof ApiError && reason.status === 404

/**
 * A file of the workspace: a PDF in the browser's viewer, fitted to the width; Markdown rendered; other text as
 * text, coloured for TeX and code; an image as it is. Markdown and text files are edited in place: click in the
 * text, write, save (Ctrl/Cmd+S). A save is refused if the file changed since it was opened. While changes are
 * unsaved, whatever replaces the viewer (another file, the notebook, a link) asks first (router.leaveFile).
 * A file of the linked folder (`target.kind` 'folder') is edited in the same way, when it can be written back exactly.
 * While nothing is unsaved in it, its text follows the disk by itself, the changed lines marked (`before`); with unsaved
 * changes, only the reader's choice changes the text on screen.
 * `onClose` makes it the panel's content, with the notebook's header; without it, the page's. `writeup`: the file is a
 * write-up kept with its job (WriteupSource), named by `target.path`; `note`, what the switch that showed it says.
 * `changes`: the file is shown with the changes made to it, in its own frame (components/Changes.tsx).
 */
export function FileViewer({ target, onClose, writeup, note: shown, changes: given }: {
  target: ViewerTarget; onClose?: () => void; writeup?: WriteupSource; note?: ResultPlace; changes?: InChanges }) {
  const linked = target.kind === 'folder' ? target : null
  // A file of the linked folder goes by its tab's key instead of its path: whatever is kept or asked by path (drafts,
  // quotes, notes, a compile) never meets the file of the same name in the workspace.
  const { kind } = target, requestedPath = linked ? fileTabKey({ viewer: linked })! : target.path
  const unlinked = useUnlinked(linked), repository = linked && unlinked === 'repository' && repositoryOf(linked.folder!, linked.path)
  const { file: original, text: draft, error, saving, saved, open, now, show, put } = useOpenFile(requestedPath)
  const setDraft = useCallback((text: string) => put({ text }), [put])
  const setError = useCallback((error: string) => put({ error }), [put])
  const [snapshot, setSnapshot] = useState<CitedDocument | null>(null)
  // Deleted, moved or renamed since it was opened: it stays as it is shown, and is said to be.
  const [gone, setGone] = useState(false)
  const [editing, setEditing] = useState(!!given && !given.when)
  const [recheck, setRecheck] = useState(0)
  // Rendered Markdown notes: where a double-click opens the editor, and the questions asked from them.
  const [caret, setCaret] = useState<{ line: number }>()
  // The block of rendered Markdown notes being edited in place (a double-click), its changes in the draft.
  const [cell, setCell] = useState<NotesCell | null>(null)
  const { status, snapshot: tasks } = useApp()
  // A source and its PDF, side by side in the notebook. Not with the changes made to a file of the workspace, which have a
  // tab of their own; in the linked folder (`given.when`), its own tab shows them.
  const notebook = useContext(Beside), halves = kind !== 'document' && !writeup && (!given || given.when) ? notebook : null
  const tabKey = fileTabKey({ viewer: target })!
  const pair = halves?.pairs.find(({ source, pdf }) => source === tabKey || pdf === tabKey)
  const split = halves?.room ? pair : undefined
  // A kept tab can still hold an older PDF when switching from a verified build. Beside its source, a PDF is always the
  // last one built: another build is shown as it comes, and `place` is only of the build it was found in.
  const otherBuild = !!target.pdfSha && original?.kind === 'pdf' && original.sha256 !== target.pdfSha
  const changedPdf = otherBuild && !pair && !linked
  const file = snapshot || changedPdf ? null : original
  const path = original?.path || requestedPath
  // The LaTeX of a file: its path in its folder, the workspace or the linked one, and from such a path, the key of what is
  // kept for that file and where it opens.
  const own = linked?.path ?? path
  const keyOf = (file: string) => linked ? linkedKey(linked.folder!, file) : file
  const inPlace = (file: string): ViewerTarget => linked ? { kind: 'folder', path: file, folder: linked.folder } : { kind: 'file', path: file }
  const docId = kind === 'document' ? requestedPath : target.citation?.id
  const cited = kind === 'document' ? target.lines : target.citation?.lines
  const chat = useRouteValue(citationChat)
  // In a notebook tab not in front, the file keeps its state but answers no shortcut, link or reveal.
  const inFront = useInFront(), onScreen = useOnScreen()
  const inTab = useContext(InNotebookTab)
  const filesMenu = useContext(FilesMenu)
  const filesChanged = useTick('files')
  const [lines, setLines] = useState<LineRange>()
  const dirty = !!original && original.text !== undefined && draft !== original.text
  // With its changes, before any other way to draw it. Notes shown so go on as their source, where the reader was.
  const changes = given?.when && !given.when(original, dirty) ? undefined : given
  if (changes && !editing) setEditing(true)
  const panel = !!onClose
  // The switch between a LaTeX source and its PDF (file.pair), at the same place: the PDF's point on screen, the
  // switch in progress, and what the switch that opened this file had to say.
  const view = useRef<HTMLDivElement>(null)
  /** The editor of the text shown, when it is shown in one. */
  const textEditor = useRef<EditorHandle>(null)
  const pdfHandle = useRef<PdfHandle | null>(null)
  const [switching, setSwitching] = useState('')
  const [note, setNote] = useState<OpeningNote | undefined>(() => openingNotes.get(requestedPath))
  useEffect(() => {
    if (!onScreen) return
    const tell = () => {
      if (!openingNotes.has(requestedPath)) return
      setNote(openingNotes.get(requestedPath))
      openingNotes.delete(requestedPath)
    }
    tell()
    window.addEventListener(OPENING_NOTE, tell)
    return () => window.removeEventListener(OPENING_NOTE, tell)
  }, [requestedPath, onScreen])
  useEffect(() => {
    if (linked) return  // compared with the disk by itself
    const again = (event: Event) => { if ((event as CustomEvent<string>).detail === requestedPath) setRecheck((n) => n + 1) }
    window.addEventListener(READ_AGAIN, again)
    return () => window.removeEventListener(READ_AGAIN, again)
  }, [requestedPath, !linked])
  useEffect(() => { if (shown) setNote(shown.note ? { text: shown.note } : undefined) }, [shown])
  // A write-up kept with its job: whether its copy in the folder holds an earlier version, and the copy under way.
  const [outdated, setOutdated] = useState(false)
  const copying = useRef<Promise<{ tex: string; compiled: boolean } | null> | null>(null)
  const copied = useRef(false)

  // Why what is shown is no longer the file on the disk, and the two compared, when asked for. For a file of the
  // workspace, only while there are unsaved changes: otherwise it follows the disk.
  const [stale, setChange] = useState<LinkedChange | null>(null)
  const setStale = useCallback((next: LinkedChange | null) => setChange((now) => sameChange(now, next) ? now : next), [])
  const [compared, setCompared] = useState<Exclude<FolderDiff, FolderRefusal> | Awaited<ReturnType<typeof api.compareFile>> | null>(null)
  /** The text that a file of the linked folder had before it changed on the disk and was read again by itself. Forgotten as
   * soon as the reader types, saves or closes it. */
  const [before, setBefore] = useState<string>()
  const beforeNow = useRef(before)
  beforeNow.current = before
  useEffect(() => { setCompared(null) }, [stale, before, original?.sha256])
  /** The text on screen now, before React has drawn it. The editor of a tab behind another keeps the text it had when it
   * left: the file itself has what was typed since. */
  const textNow = useRef(() => draft)
  textNow.current = () => inFront && textEditor.current ? textEditor.current.text() : now.current.state.text
  const following = useRef<(write: Promise<FolderSaved>, sent: string) => Promise<string>>(null!)
  const viewed = useRef({ text: () => textNow.current(), follow: (write: Promise<FolderSaved>, sent: string) => following.current(write, sent) }).current
  useLayoutEffect(() => linked ? showLinked(requestedPath, viewed) : undefined, [requestedPath])
  useLayoutEffect(() => { if (linked && inFront) showLinked(requestedPath, viewed) }, [requestedPath, inFront])
  const changeOf = (disk: ViewedFile, again = false): LinkedChange => disk.sha256 ? { text: 'This file changed on disk.', disk, again } : { text: disk.note!, gone: disk.gone }
  /** The file on the disk is not the one shown: show it when nothing is unsaved, else say so, unless it holds the very text
   * on screen. When only the right to edit it changed, the viewer follows, but never locks a text that is not saved: it may
   * be for a moment. */
  const meet = (change: LinkedChange | null) => {
    // As it is now, not as last drawn: a key may have been typed while the disk was read.
    const { file: known, text: typed, saving } = now.current.state, disk = change?.disk
    if (linked && disk?.text !== undefined && known?.text !== undefined && disk.path === known.path && disk.sha256 !== known.sha256
      && !saving && !writes.current && typed === known.text && textNow.current() === typed) {
      const from = beforeNow.current ?? known.text, same = !!changes || from === disk.text  // the changes to review are coloured already
      setBefore(same ? undefined : from)
      show(disk, disk.text); put({ saved: same ? '' : 'Updated from disk' })
      setCell(null); setStale(null); setLines(undefined)  // the lines asked for may be others now
      return
    }
    if (linked && disk?.kind === 'pdf' && known?.kind === 'pdf' && (disk.sha256 === known.sha256 || disk.pair)) {
      show(disk, ''); setStale(null)  // a build made here takes the place of the last one
      return
    }
    const text = textNow.current()
    if (change?.disk && change.disk.sha256 === original?.sha256) {
      if (change.disk.editable || text === original?.text) show(change.disk, text)
      setStale(null)
    } else if (change?.disk?.text === text && text !== original?.text) {
      show(change.disk, text); setStale(null)
    } else setStale(change)
  }
  const read = (path = requestedPath) => linked ? readLinkedFile(linked).then(openable) : readFile(path)

  // An in-flight source lookup or a second citation in this file must preserve the reader's live draft.
  const showFile = useEffectEvent((value: ViewedFile) => {
    // Asked for again at other lines: the text the reader has in front changes as it does by itself.
    if (linked && original && original.sha256 !== value.sha256) {
      if (!choosing()) meet(changeOf(value)); setLines(target.lines)
      return true
    }
    setStale(null)
    const kept = drafts.get(value.path)
    const current = dirty && original?.path === value.path ? { base: original, text: draft } : kept
    if (current && current.base.sha256 !== value.sha256 && current.text !== value.text) {
      if (docId) return false
      show(current.base, current.text); setSnapshot(null)
      if (linked) setStale(changeOf(value))
      else setError('The file changed since it was opened.')
      return true
    }
    const text = current?.text ?? value.text ?? ''
    show(value, text)
    // Rendered notes always show the saved file (Ask points at its lines): a kept draft opens in the editor.
    if ((target.lines || text !== value.text) && (value.kind === 'markdown' || isJupyter(value))) setEditing(true)
    if (!panel) document.title = value.name + ' · Square Harness'
    if (docId && target.lines && text !== value.text) {
      const { start, end } = target.lines
      const passage = (s: string) => s.split(/\r\n|[\n\r]/).slice(start - 1, end).join('\n')
      if (passage(text) !== passage(value.text ?? '')) return false
    }
    setSnapshot(null); setLines(target.lines)
    return true
  })
  /** The unsaved text of a file whose folder cannot be read any more stays on screen. */
  const keepDraft = useEffectEvent(() => {
    const kept = drafts.get(requestedPath)
    if (kept && !original) { show(kept.base, kept.text); setEditing(true) }
  })
  /** The reader has a choice to make between their text and one version of the file. Whatever happens to the file since,
   * that choice stays as it is: Keep my text replaces the version they were told of, and no other. */
  const choosing = useEffectEvent(() => dirty && !!stale?.disk)
  const hasDraft = useEffectEvent(() => dirty || drafts.has(requestedPath))
  const isInFront = useEffectEvent(() => inFront)
  /** A write-up's copy in the folder takes the place of the write-up kept with its job: the viewer opens `copy` (when
   * this viewer is the one in front) and the tabs of the write-up's own LaTeX and PDF close. */
  const leaveForCopy = (copy: ViewerTarget | null) => {
    if (!writeup) return
    // The tabs close first (the notebook then shows its contents), so that the copy opens over them, not they over it.
    closeGoneTabs(['', ':tex', ':pdf'].map((part) => 'result:' + writeup.job + part))
    if (copy) openViewer(copy, { replace: true })
  }

  const linkedNow = useRef(linked)
  linkedNow.current = linked
  const loaded = useRef('')
  useEffect(() => {
    let active = true
    // The file shown goes by another path (renamed, its folder linked again): it stays as it is, and is only compared.
    const moved = !!linked && !!loaded.current && loaded.current !== requestedPath && now.current.state.file?.path === requestedPath
    loaded.current = requestedPath
    if (moved) { void compare(); return }
    async function load() {
      if (writeup) {
        if (copied.current) return  // this viewer is leaving for the copy it just made
        const copy = await api.writeupCopy(writeup.job).catch(() => null)
        if (!active || copied.current) return
        if (copy?.tex && !copy.outdated && !hasDraft()) {
          // The write-up is in the folder: its copy is the file to read, edit and quote. A tab behind another one
          // only closes: it does not change what the reader is looking at.
          const found = isInFront() && writeup.part === 'pdf' && copy.pdf
            ? await api.syncForward(copy.tex, 1, drafts.has(copy.tex)).catch(() => null) : null
          if (!active || copied.current || hasDraft()) return
          leaveForCopy(!isInFront() ? null : found?.ok && found.pdf_sha && found.pdf === copy.pdf
            ? { kind: 'file', path: found.pdf, pdfSha: found.pdf_sha, place: target.place }
            : { kind: 'file', path: copy.tex, lines: target.lines })
          return
        }
        setOutdated(!!copy?.tex && copy.outdated)
        if (writeup.part === 'pdf') {
          showFile({ path: requestedPath, name: writeup.pdfName || 'writeup.pdf', kind: 'pdf', size: 0, updated_at: writeup.updated,
            pair: writeupPath(writeup.job, writeup.texName) })
          return
        }
        const response = await apiFetch(writeup.texUrl)
        if (!response.ok) throw new Error('The source file could not be opened.')
        const text = await response.text()
        const value = await openable({ path: requestedPath, name: writeup.texName, kind: 'text', size: new Blob([text]).size, updated_at: writeup.updated,
          text, sha256: 'writeup:' + writeup.updated, editable: true, compilable: true,
          ...(writeup.pdfUrl && { pair: writeupPath(writeup.job, writeup.pdfName || 'writeup.pdf') }) })
        if (active) showFile(value)
        return
      }
      if (!docId) {
        const value = await read()
        if (active) showFile(value)
        return
      }
      if (chat && cited) {
        const source = await api.document(docId, chat, cited).then(info => info.source, () => undefined)
        if (!active) return
        if (source) {
          const value = await readFile(source.path).catch(() => null)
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
        const value = await readFile(doc.workspace_path).catch(() => null)
        if (!active) return
        if (value?.editable && value.sha256 === doc.sha256 && showFile(value)) return
      }
      setSnapshot(doc); setLines(cited)
      if (!panel) document.title = doc.title + ' · Square Harness'
    }
    setError(''); setGone(false); setLines(undefined)
    load().catch((reason: Error) => {
      if (!active) return
      if (!linked) { setError(kind === 'file' && isGone(reason) ? `There is no ${displayPath(requestedPath)} in your folder.` : reason.message); return }
      keepDraft()
      void unreadable(linked, reason).then((change) => { if (active) setStale(change) })
    })
    return () => { active = false }
  }, [kind, requestedPath, docId, chat, cited?.start, cited?.end, target.lines?.start, target.lines?.end, target.pdfSha, panel, recheck, writeup?.job, writeup?.part, writeup?.updated])

  // A file of the workspace changed on the disk under unsaved changes, as a save or a files event told: read what is there
  // now, for the reader to choose.
  const conflict = !linked && !writeup && error.includes('changed since it was opened')
  const choose = useEffectEvent((disk: ViewedFile) => {
    const { text: draft } = now.current.state  // as in refreshFile
    if (disk.text === draft) { show(disk, draft); setError(''); setStale(null) }
    else setChange((now) => now?.disk && now.disk.sha256 === disk.sha256 ? now : changeOf(disk, !!now?.disk))
  })
  useEffect(() => {
    if (!conflict) return
    let active = true
    readFile(path).then((disk) => { if (active) choose(disk) }, () => { /* the refusal of the save stays on screen */ })
    return () => { active = false }
  }, [conflict, path])
  useEffect(() => { if (!linked && !dirty) setStale(null) }, [linked, dirty])

  // A files event (a save, a worker's document, a compile) reads the open file's facts again: its PDF pair, its date,
  // and its text while nothing is unsaved. The place, the notices and the editing state stay as the reader has them.
  // While its deletion is under way the file is not read again.
  const leaving = useRef(false)
  const openPath = useEffectEvent(() => leaving.current ? undefined : original?.path)
  const refreshFile = useEffectEvent((value: ViewedFile) => {
    // As it is now, not as this viewer last drew it: behind another tab it draws nothing, and the other one may have typed.
    const { file: original, text: draft, saving } = now.current.state
    const dirty = original?.text !== undefined && draft !== original.text
    if (!original || original.path !== value.path || saving) return
    if (value.sha256 !== original.sha256 && dirty && draft !== value.text) { setError('The file changed since it was opened.'); return }
    const facts = (item: ViewedFile) => [item.kind, item.sha256, item.updated_at, item.size, item.pair, item.existing_pdf, item.editable, item.main, item.outdated].join('\n')
    if (facts(value) === facts(original)) return
    show(value, dirty ? draft : value.text ?? '')
    if (!dirty) setCell(null)  // a block open with nothing typed closes on new text
  })
  useEffect(() => {
    const open = openPath()
    if (!open || linked) return
    if (writeup) { setRecheck((n) => n + 1); return }  // its copy may have come into the folder
    let active = true
    readFile(open).then((value) => { if (active) { setGone(false); refreshFile(value) } }, (reason) => { if (active && isGone(reason)) setGone(true) })
    return () => { active = false }
  }, [filesChanged])

  // The linked folder announces nothing: the file is compared with the disk when the reader comes back to the window, to
  // this tab or to this panel, and each time the conversation moves on (a command or a reply ends).
  const moves = useTick(linked ? chat : null)
  const shownFile = useRef(original)
  shownFile.current = original
  const staleNow = useRef(stale)
  staleNow.current = stale
  /** Saves of a file of the linked folder under way. */
  const writes = useRef(0)
  const comparing = useRef<'once' | 'again' | null>(null)
  const compare = useEffectEvent(async () => {
    if (!linked || document.visibilityState !== 'visible') return
    if (!original) { if (stale) setRecheck((n) => n + 1); return }
    if (comparing.current) { comparing.current = 'again'; return }
    do {
      comparing.current = 'once'
      const shown = shownFile.current!, linked = linkedNow.current!
      // A permission changed meanwhile refuses one answer: ask twice before saying anything.
      const found = await linkedChange(linked, shown).catch(() => linkedChange(linked, shown))
        .then(async (change) => change?.disk ? { ...change, disk: await openable(change.disk) } : change,
          (reason: Error) => unreadable(linked, reason))
      if (fileTabKey({ viewer: linkedNow.current! }) !== fileTabKey({ viewer: linked })) { comparing.current = 'again'; continue }  // asked of the path it had
      // During a save, the disk already holds the text the save has not reported yet.
      if (shownFile.current !== shown || writes.current) continue
      const { current: told } = staleNow
      if (!choosing()) meet(found)
      // The version to choose from is the same: only the right to replace it may have changed.
      else if (found?.disk && told?.disk && told.disk.sha256 === found.disk.sha256) setStale({ ...told, disk: found.disk })
    } while ((comparing.current as string) === 'again')
    comparing.current = null
  })
  useEffect(() => { if (inFront) void compare() }, [inFront, moves])
  // Another program changes the file while the reader looks at it: it is also compared from time to time, in the tab in
  // front of a page that is shown. As often as a proof's page reads its job again (ProofView.tsx), and less for a file
  // that takes long to read: twenty times what the last reading took, so that this stays under a twentieth of the time.
  useEffect(() => {
    if (!linked || !inFront) return
    let timer = 0, alive = true
    const again = (wait: number) => { timer = window.setTimeout(async () => {
      const start = performance.now()
      if (document.visibilityState === 'visible') await compare()
      if (alive) again(Math.max(3000, 20 * (performance.now() - start)))
    }, wait) }
    again(3000)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [requestedPath, inFront])
  useEffect(() => {
    if (!linked || !inFront) return
    const back = () => { void compare() }
    window.addEventListener('focus', back)
    window.addEventListener(FOLDER_LINKED, back)
    window.addEventListener(FOLDER_BUILT, back)
    document.addEventListener('visibilitychange', back)
    view.current?.addEventListener('pointerenter', back)
    const box = view.current
    return () => {
      window.removeEventListener('focus', back)
      window.removeEventListener(FOLDER_LINKED, back)
      window.removeEventListener(FOLDER_BUILT, back)
      document.removeEventListener('visibilitychange', back)
      box?.removeEventListener('pointerenter', back)
    }
  }, [requestedPath, inFront])

  // A PDF beside its source, or behind it, follows what is built and saved here.
  const linkedPdf = !!linked && original?.kind === 'pdf'
  useEffect(() => {
    if (!linkedPdf) return
    const again = () => { void compare() }
    window.addEventListener(FOLDER_BUILT, again)
    window.addEventListener(FOLDER_SAVED, again)
    return () => { window.removeEventListener(FOLDER_BUILT, again); window.removeEventListener(FOLDER_SAVED, again) }
  }, [linkedPdf, requestedPath])

  useEffect(() => {
    if (!docId || !inFront) return
    const reveal = () => setRecheck((n) => n + 1)
    window.addEventListener(REVEAL_LINES, reveal)
    return () => window.removeEventListener(REVEAL_LINES, reveal)
  }, [docId, inFront])

  /** Save `text` (the draft by default); false when it was refused or failed, true when there is nothing to save. */
  /** A write-up kept with its job goes into the folder, with the reader's edit of it if any: the copy made (the same
   * one for requests that overlap), or null when it could not be made. Nothing is unsaved afterwards. */
  const toFolder = useCallback(() => {
    if (!writeup || !original) return Promise.resolve(null)
    if (copying.current) return copying.current
    put({ saving: true, error: '' })
    const text = draft
    const run = async () => {
      try {
        const result = await api.writeupToFolder(writeup.job, chat, { update: outdated, ...(text !== original.text && { text }) })
        copied.current = true
        show({ ...original, text }, now.current.state.text)  // what was typed meanwhile stays, unsaved
        return result
      } catch (reason) {
        setError((reason as Error).message)
        return null
      } finally {
        copying.current = null
        put({ saving: false })
      }
    }
    copying.current = run()
    return copying.current
  }, [writeup, original, draft, chat, outdated, path])
  /** The viewer goes on with the copy of the write-up in the folder, at the line the reader was at. */
  const openCopy = (tex: string) => {
    const { file: kept, text } = now.current.state
    if (kept?.text !== undefined && text !== kept.text) {
      setOutdated(true)
      setError('The copy in your folder does not have what you typed while it was made. Save again to add it.')
      return
    }
    const line = currentLine(), top = textEditor.current?.topInView(line) ?? null
    if (top !== null) notesPlaces.set(tex, { line, top, at: Date.now() })
    leaveForCopy({ kind: 'file', path: tex })
  }
  /** Save the text on screen in the linked folder. The bridge took it from the user's gesture, which is still under way:
   * nothing may come before saveFolderFile(). */
  const saveLinked = async () => {
    const sent = textNow.current()
    return !await following.current(saveFolderFile(), sent)
  }
  /** What becomes of a save of this file, asked for here or before a message (saveUnsaved): '' once it is written, or
   * why it is not. */
  following.current = async (write, sent) => {
    writes.current++
    put({ saving: true, error: '' })
    try {
      let change: LinkedChange | null, failed = ''
      const unsaved = 'Your text is still here, not saved. '
      try {
        const got = await write
        if (!('refused' in got)) {
          const { file } = now.current.state
          if (file) now.current.wrote({ ...file, text: got.text, sha256: got.sha256, size: got.size, updated_at: got.modified_at }, 'Saved')
          setChange((now) => now?.left ? now : null)
          window.dispatchEvent(new Event(FOLDER_SAVED))
          return ''
        }
        change = { text: got.note }
      } catch (reason) {
        failed = (reason as Error).message
        // Without an answer, only the disk can tell.
        setError(reason instanceof TypeError ? 'Square could not tell whether your text was saved. It is still here.' : unsaved + failed)
        change = null
      }
      // The file changed, or the answer was lost, perhaps after the text was written: the disk says which.
      const disk = await readLinkedFile(linkedNow.current!).then(openable, () => null)
      if (disk?.text === sent) {
        put({ error: '' }); now.current.wrote(disk, 'Saved'); setStale(null)
        return ''
      }
      if (disk && failed) setError(unsaved + failed)
      // Nothing is read in a folder left behind, not even to compare.
      if (!disk && change && staleNow.current?.left) { setError(unsaved + change.text + ' Link its folder again to compare them.'); return change.text }
      if (disk && disk.sha256 !== shownFile.current?.sha256) {
        setChange((now) => now?.disk && now.disk.sha256 === disk.sha256 ? now : changeOf(disk, !!now?.disk))
      }
      else if (change) setStale(disk ? null : change)
      return failed || change?.text || 'This file changed on disk.'
    } finally {
      if (!--writes.current) put({ saving: false })
    }
  }
  /** `over`: the version on the disk that the reader was shown and chose to replace. */
  const save = useCallback((text?: string, over?: ViewedFile) => {
    if (linked) setBefore(undefined)
    if (linked) return !file?.editable ? false : textNow.current() === file.text ? true : saveLinked()
    const content = text ?? draft
    if (writeup) return toFolder().then((copy) => { if (copy) openCopy(copy.tex); return !!copy })
    return open.save(content, over)
  }, [file, open, path, draft, dirty, writeup, toFolder])

  // Saves need not wait for a build. Only the latest requested build waits its turn,
  // and only its unchanged, still visible source may switch to the PDF.
  const toPdfLatest = useRef<(line: number, tex?: string, autoOpen?: () => boolean, aside?: boolean, left?: string[], hint?: string) => Promise<void>>(async () => {})
  const latest = useRef(0)
  const building = useRef<Promise<void> | null>(null)
  const editor = useRef({ draft, inFront, split })
  editor.current = { draft, inFront, split }
  const [compiling, setCompiling] = useState(false)
  const [compiled, setCompiled] = useState<FileCompile | null>(null)
  const [replacing, setReplacing] = useState(false)
  /** Not compiled: files of the document could not be saved, or (`why`) could not be told. */
  const [stopped, setStopped] = useState<{ failed: NotSaved[]; why?: string } | null>(null)
  /** Files with unsaved texts when the PDF was built without them. */
  const [leftOut, setLeftOut] = useState<string[]>([])
  /** The documents this file can be compiled in, for the reader to choose; `path`, the one they type. */
  const [choosingMain, setChoosingMain] = useState<{ mains: string[]; main?: string } | null>(null)
  useEffect(() => { setCompiled(null); setReplacing(false); setStopped(null); setLeftOut([]); setChoosingMain(null) }, [path])
  /** What a compile gave, whichever folder it was in. `current`: the reader is still where they asked for it. */
  const settle = (result: FileCompile, line: number, current: () => boolean, left: string[]) => {
    setCompiled(result.ok || result.mains ? null : result)
    setLeftOut(left.map(keyOf))
    if (result.mains) { if (current()) setChoosingMain({ mains: result.mains }) }
    else if (result.needs_rebuild && current()) setReplacing(true)
    else if (result.ok && current()) return toPdfLatest.current(line, result.tex, current, undefined, left, result.hint)
    else if (result.compiled && result.note) setNote({ text: result.note, pdf: result.pdf })
  }
  /** In the linked folder, the bridge took the texts and the source from the reader's gesture, which is still under way:
   * nothing may come before compileFolderFile(). */
  const compileLinked = async () => {
    const request = ++latest.current
    setError('')
    try {
      const job = compileFolderFile()
      // Told below, once the saves are.
      job.compiled.catch(() => {})
      setCompiling(true); setNote(undefined); setStopped(null); setLeftOut([]); setCompiled(null); setBefore(undefined)
      const typed = textNow.current()
      const failed = (await followCompile(job)).filter(({ key }) => key !== path)
      if (request === latest.current && failed.length) setStopped({ failed })
      const result = await job.compiled
      if ('stopped' in result) return
      if (result.compiled) window.dispatchEvent(new Event(FOLDER_BUILT))
      if (request !== latest.current || !view.current) return
      const here = own.slice(0, own.lastIndexOf('/') + 1)
      const left = !result.ok ? [] : Object.keys(texDrafts((key) => key !== path && key.startsWith(keyOf(''))))
        .filter((file) => result.document?.[file] || file.startsWith(here))
      const current = () => request === latest.current && !!view.current && editor.current.inFront
        && (!!editor.current.split || textNow.current() === typed)
      void compare()  // its PDF, its main document
      await settle(result, currentLine(), current, left)
    } catch (reason) {
      if (request === latest.current) setError((reason as Error).message)
    } finally {
      if (request === latest.current) setCompiling(false)
    }
  }
  const compile = useCallback(async (pdfSha?: string, makeCopy = false, main?: string) => {
    if (!file?.compilable) return
    if (linked) return compileLinked()
    if (writeup) {
      // Compiled where it can be edited: the copy in the folder is built as it is made, and its PDF opens at this line.
      const line = currentLine()
      setCompiling(true)
      try {
        const copy = await toFolder()
        if (!copy) return
        if (!copy.compiled) {
          openingNotes.set(copy.tex, { text: 'The copy in the folder did not compile. Compile shows the errors.' })
          openCopy(copy.tex)
          return
        }
        const found = await api.syncForward(copy.tex, line, false).catch(() => null)
        if (!found?.ok || !found.pdf_sha) { openCopy(copy.tex); return }
        if (found.note) openingNotes.set(found.pdf, { text: found.note })
        leaveForCopy({ kind: 'file', path: found.pdf, pdfSha: found.pdf_sha, place: placeOf(found) })
      } finally {
        setCompiling(false)
      }
      return
    }
    const request = ++latest.current
    if ((dirty || open.writing) && !(await save())) return
    const others = () => Object.keys(texDrafts()).filter((file) => file !== path)
    const part = !!main || file.chapter || !!file.main
    let document: string[] = [], chosen = main
    if (others().length || part) {
      try {
        const { files, failed, main: found, mains } = await saveDocument(path, part, main)
        if (request !== latest.current) return
        if (mains) { setChoosingMain({ mains }); return }
        chosen = found
        if (failed.length) { setStopped({ failed }); return }
        document = files
      } catch (reason) {
        if (request === latest.current) setStopped({ failed: [], why: (reason as Error).message })
        return
      }
    }
    if (building.current) await building.current
    if (request !== latest.current || !view.current) return
    const current = () => request === latest.current && !!view.current && editor.current.inFront
      // Beside its source, the PDF comes without taking the place of the text being typed.
      && (!!editor.current.split || editor.current.draft === draft)
    const build = async () => {
      setCompiling(true); setError(''); setNote(undefined); setStopped(null); setLeftOut([])
      try {
        const result = await api.compileFile(path, pdfSha, makeCopy, chosen, !!main)
        if (request !== latest.current) return
        // The document's own (typed in since), and those beside it, which nothing says are part of it.
        const folder = path.slice(0, path.lastIndexOf('/') + 1)
        const left = result.ok ? others().filter((file) => document.includes(file) || file.startsWith(folder)) : []
        await settle(result, currentLine(), current, left)
        // A chapter knows its main document from now on: when nothing was built, no event says so.
        if (part && !result.compiled) refreshFile(await readFile(path))
      } catch (reason) {
        if (request === latest.current) {
          if (reason instanceof ApiError && reason.status === 409) {
            setNote({ text: reason.message })
            setRecheck((value) => value + 1)
          } else setError((reason as Error).message)
        }
      } finally {
        building.current = null
        setCompiling(false)
      }
    }
    building.current = build()
    await building.current
  }, [file?.compilable, dirty, save, path, draft, writeup, toFolder])
  const errorLines = useMemo(() => new Set((compiled?.errors || []).filter((e) => e.file === own && e.line).map((e) => e.line as number)), [compiled, own])
  /** An error's line: in this source, selected in the editor; in an \input file, opened in its own tab. */
  const showError = (error: CompileError) => {
    if (!error.file || !error.line) return
    const range = { start: error.line, end: error.line }
    if (error.file !== own) { openViewer({ ...inPlace(error.file), lines: range }, { keep: true }); return }
    setLines(range)
    window.dispatchEvent(new Event(REVEAL_LINES))
  }

  useEffect(() => {
    if (!inFront) return
    const keys = (event: KeyboardEvent) => {
      // A key a field of the page has used (Enter in the Reply bubble) is not a shortcut of the file.
      if (event.defaultPrevented) return
      const command = event.ctrlKey || event.metaKey, saves = actionOf(event) === 'save'
      // A LaTeX source that compiles: Save, like Ctrl+Enter, saves and compiles; elsewhere it only saves.
      // A chapter saved before its main document is known is only saved: no question comes with each save.
      if ((saves && (!file?.chapter || file.main) || command && event.key === 'Enter') && file?.compilable && !modalOpen()) { event.preventDefault(); void compile() }
      else if (saves && file?.editable) { event.preventDefault(); void save() }
      else if (saves && linked) event.preventDefault()  // nothing to save, and not the browser's "save the page"
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [save, compile, file?.editable, file?.compilable, inFront, kind])
  useEffect(() => { if (dirty) { put({ saved: '' }); setBefore(undefined) } }, [dirty])
  // Links (Back to conversation, the sidebar, a job) replace the viewer in this window: unsaved changes ask first.
  // In the notebook, a link that stays in the conversation keeps this file's tab, and so its changes.
  useEffect(() => {
    if (!dirty) return
    const guard = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null
      if (!link || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      const route = parse(link.getAttribute('href') || '')
      const same = fileTabKey(route) === fileTabKey({ viewer: target })
      if (same || inTab && route.id && route.id === parse(window.location.hash).id) return
      if (!leaveFile(undefined, () => { if (link.isConnected) (link as HTMLAnchorElement).click(); else window.location.hash = link.getAttribute('href')! })) { event.preventDefault(); event.stopPropagation() }
    }
    document.addEventListener('click', guard, true)
    return () => document.removeEventListener('click', guard, true)
  }, [dirty, kind, requestedPath, inTab])

  /** The line the reader is at in the source: the caret's, when it is on screen, else a third of the way down. */
  const currentLine = () => textEditor.current?.lineInView() ?? 1
  /** From the source to its PDF at `line`: the saved source is compiled first when needed, never with unsaved changes
   * (they stay as a draft for the switch back). Recheck automatic navigation after the lookup too. */
  const toPdf = async (line: number, tex = path, autoOpen?: () => boolean, aside = !!split, left: string[] = [], hint = '') => {
    if (!(file?.pair || file?.compilable) || switching) return
    const location = window.location.href
    if (writeup) {
      // The PDF its job keeps, at this line: nothing is compiled, and an edit not yet saved is not in it.
      if (!file.pair) return
      setSwitching('Opening…'); setError('')
      try {
        const found = await api.researchForward(writeup.job, line)
        if (window.location.href !== location) return
        showResultPlace(writeup.job + ':pdf', { place: placeOf(found),
          note: dirty ? 'This PDF shows the write-up without your unsaved changes. Compile copies it into the folder and builds it with them.'
            : found.approximate ? ESTIMATED_PLACE : undefined })
        openResult(writeup.job)
      } catch (reason) {
        setError((reason as Error).message)
      } finally {
        setSwitching('')
      }
      return
    }
    setSwitching('Opening…'); setError(''); setNote(undefined)
    try {
      const typed = () => now.current.state.text !== now.current.state.file?.text
      const unsaved = autoOpen ? !!split && typed() : dirty
      const found = await (linked ? folderForward(own, linked.folder!, line, unsaved) : api.syncForward(tex, line, unsaved))
      if (window.location.href !== location || (autoOpen && !autoOpen())) return
      if (!found.ok || !found.pdf_sha) {
        if (!found.needs_rebuild) setNote({ text: found.note })
        setRecheck((value) => value + 1)
        return
      }
      const pdf: ViewerTarget = { ...inPlace(found.pdf), pdfSha: found.pdf_sha, place: placeOf(found) }
      const source = linked ? inPlace(own) : inPlace(tex), pdfKey = keyOf(found.pdf)
      if (halves?.room && (aside || autoOpen && !halves.closed(fileTabKey({ viewer: source })!))) {
        const text = [found.note, hint].filter(Boolean).join(' ')
        openingNotes.set(pdfKey, text ? { text } : undefined)
        halves.open(source, pdf)
        window.dispatchEvent(new Event(OPENING_NOTE))
        if (tex !== path) openViewer(source, { keep: true })  // a copy was compiled, under a new name
        return
      }
      // The source, which says it too, is no longer on screen.
      const text = [found.note, left.length ? `${LEFT_OUT} ${left.map(fileName).join(', ')}.` : '', hint].filter(Boolean).join(' ')
      if (text) openingNotes.set(pdfKey, { text })
      openViewer(pdf, { keep: true })
    } catch (reason) {
      if (!autoOpen || autoOpen()) setError((reason as Error).message)
    } finally {
      setSwitching('')
    }
  }
  toPdfLatest.current = toPdf
  /** From the PDF to its source at the line of `point` (an estimate without SyncTeX data for this PDF). */
  const toSource = async (point: PdfPoint | null | undefined, aside = !!split) => {
    if (!file?.pair || switching) return
    if (writeup) {
      if (!point) { openResult(writeup.job + ':tex'); return }
      const location = window.location.href
      setSwitching('Opening…'); setError('')
      try {
        const found = await api.researchInverse(writeup.job, point.page, point.x, point.y, point.fraction)
        if (window.location.href !== location) return
        showResultPlace(writeup.job + ':tex', { lines: { start: found.line, end: found.line }, note: found.approximate ? ESTIMATED_LINE : undefined })
        openResult(writeup.job + ':tex')
      } catch (reason) {
        setError((reason as Error).message)
      } finally {
        setSwitching('')
      }
      return
    }
    // A PDF no longer in the folder is no build of its source: the source opens at its start.
    if (gone) { openViewer({ kind: 'file', path: file.pair }, { keep: true }); return }
    const location = window.location.href
    setSwitching('Opening…'); setError('')
    try {
      const at = [point?.page ?? 1, point?.x ?? 0, point?.y ?? 0, point?.fraction ?? 0] as const
      const found = await (linked ? folderInverse(own, linked.folder!, ...at) : api.syncInverse(path, ...at))
      if (window.location.href !== location) return
      if (found.approximate) openingNotes.set(keyOf(found.tex), { text: found.generated ? `This source line is an estimate. LaTeX generated this part of the PDF (${found.generated}).`
        : 'This source line is an estimate. The current PDF has no matching SyncTeX map.' })
      const source = inPlace(found.tex)
      if (aside && halves && split?.source !== fileTabKey({ viewer: source })) halves.open(source, target)
      openViewer({ ...source, lines: { start: found.line, end: found.line } }, { keep: true })
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setSwitching('')
    }
  }
  const saveKeys = keysShown(useShortcuts().save, '+'), orSave = saveKeys && ` or ${saveKeys}`
  const saveTitle = writeup ? 'Save your changes: the write-up is copied into your folder with them' + (saveKeys && ` (${saveKeys} also compiles it there)`)
    : file?.compilable ? 'Save without compiling' + (saveKeys && ` (${saveKeys} saves and compiles)`) : 'Save' + (saveKeys && ` (${saveKeys})`)
  /** What makes a button, or the text, compile this file of the linked folder on a real gesture (command_bridge.js). */
  const compiles = (more: { main?: string; chosen?: boolean; replace?: string } = {}) => linked && file?.compilable
    ? { 'data-square-compile': JSON.stringify({ file: path, ...more }) } : {}
  const builds = file?.main || own
  const compileButton = file?.compilable && <button type="button" className="btn btn-quiet btn-small" disabled={compiling || saving} {...compiles()}
    onClick={() => void compile()} title={writeup ? `Copy this write-up into your folder and compile it there (${MOD_KEY}+Enter${orSave})`
      : `Compile ${file.chapter && !file.main ? 'the document this file is a part of' : 'into ' + fileName(builds).replace(/\.tex$/i, '.pdf')} (${MOD_KEY}+Enter${orSave})${dirty ? '; your changes are saved first' : ''}`}>
    {compiling ? 'Compiling…' : 'Compile'}</button>
  const pdfName = compiled?.pdf.split('/').pop() || ''
  const askMain = async () => {
    try {
      const found = await (linked ? folderTexMains(own, linked.folder!) : api.texMains(path, texDrafts()))
      setChoosingMain({ mains: found.mains, main: found.main ?? undefined })
    } catch (reason) {
      setError((reason as Error).message)
    }
  }
  const mainButton = file?.main && <><button type="button" className="link-btn file-main" onClick={() => void askMain()}
    title={`Main document: ${displayPath(file.main)}. Compile builds it. Click to choose another one`}>Main document {fileName(file.main)}</button> · </>
  const noLatex = compiled?.no_latex && <div className="warning-note file-view-compile" role="alert">
    <p><strong>LaTeX is not ready on this computer.</strong> {dirty ? 'Your text is still here.' : 'Your text is saved.'} {compiled.note}{' '}
      {hasFolder() && <button type="button" className="btn btn-small" data-square-act="latex"
        onClick={() => { folderAct().catch((reason: Error) => setError(reason.message)) }}>Open LaTeX Settings</button>}{' '}
      <button type="button" className="link-btn" onClick={() => setCompiled(null)}>Dismiss</button></p></div>
  const compileNote = noLatex || compiled && !compiled.needs_rebuild && !compiled.ok && (
    <div className="error-note file-view-compile" role="alert">
        <p>{[compiled.errors.length > 0 && 'The document did not compile.', compiled.note].filter(Boolean).join(' ')}{' '}
          <button type="button" className="link-btn" onClick={() => setCompiled(null)}>Dismiss</button></p>
        {compiled.errors.length > 0 && <ul>{compiled.errors.map((error, index) => <li key={index}>
          {error.file && error.line
            ? <button type="button" className="link-btn" onClick={() => showError(error)}>
                {error.file === own ? '' : error.file.split('/').pop() + ', '}line {error.line}</button>
            : null}{error.file && error.line ? ': ' : ''}{error.message}
          {error.detail && <details><summary>What LaTeX said</summary><code>{error.detail}</code></details>}</li>)}</ul>}
      </div>)
  const switchButton = file?.pair && (file.kind === 'text'
    ? <button type="button" className="btn btn-quiet btn-small" disabled={!!switching} onClick={() => void toPdf(currentLine())}
        title={`Show the PDF at this place (or ${MOD_KEY}+click a line)${dirty ? '. Unsaved changes are not compiled' : writeup || linked ? '' : '; the source is compiled first if needed'}`}>
        {switching || 'View the PDF'}</button>
    : file.kind === 'pdf'
      ? <button type="button" className="btn btn-quiet btn-small" disabled={!!switching} onClick={() => void toSource(pdfHandle.current?.current())}
          title={`Show the LaTeX source at this place (or ${MOD_KEY}+click the page)`}>{switching || 'View source'}</button>
      : null)

  const sideBySide = () => {
    if (split) { halves!.close(split); return }
    if (file?.kind === 'pdf') { void toSource(pdfHandle.current?.current(), true); return }
    if (file?.pair) { void toPdf(currentLine(), path, undefined, true); return }
    halves!.reopen(tabKey)
    void compile()
  }
  // Beside its source, a PDF leaves the button to it.
  const splitButton = halves?.room && (split ? split.source === tabKey : file?.compilable || file?.kind === 'pdf' && file.pair)
    && <button type="button" className="icon-btn file-split-toggle" aria-pressed={!!split} disabled={!split && (compiling || saving || !!switching)}
      {...(!split && file?.kind === 'text' && !file.pair ? compiles() : {})}
      aria-label="Source and PDF side by side" title={split ? 'Show the source alone' : 'Source and PDF side by side' + (file?.pair ? '' : '; the source is compiled first')}
      onClick={sideBySide}><SideBySideIcon size={17} /></button>

  // Markdown notes of the open folder have a conversation of their own (Ask), where their questions are answered.
  const prefix = status?.workspace_path ? status.workspace_path + '/' : ''
  const notesPath = file?.kind === 'markdown' && file.editable && !linked && !snapshot && path.startsWith(prefix)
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
    const entry: AskedQuestion = { id: Math.random().toString(36).slice(2), start: block.start, source: block.source, question, state: 'sending', sent: Date.now() }
    await askIn(notesPath!, entry, { start: block.start, end: block.end, text: block.source }, top !== null ? { line: block.start, top } : null)
  }

  // Reply in a text file: a passage selected in the editor is quoted, with a comment, in the next message of the
  // Assistant conversation open beside the file (FileQuote.tsx, as a passage of a reply is); the passages quoted
  // from this file are marked in it, their comments in its margin. Markdown notes are quoted from their editor only:
  // rendered, they keep their block-by-block Ask, which goes to their own conversation.
  const beside = useRouteValue(assistantChat), quoteChat = changes ? changes.chat : beside
  const { quotes: chatQuotes, editing: chatEditing, setQuotes, setEditing: setQuoteEditing } = useDraftQuotes(quoteChat ?? null)
  const jupyter = isJupyter(file)
  // From the linked folder, a passage is what the user copies into the message: only of a file the Assistant may read, in
  // the folder linked now. The quote says which folder, and is looked for on the disk as it is sent (linkedFile.ts).
  const quotable = quoteChat != null && !snapshot && (!linked || !unlinked && !!original?.quotable) && (file?.kind === 'text' && (!jupyter || editing) || file?.kind === 'markdown' && editing)
  const quotedOf = useMemo(() => linked ? { file: linked.path, folder: linked.folder, folder_name: original?.folderName ?? '' } : { file: path }, [path, linked?.folder, linked?.path, original?.folderName])
  const fileQuotes = useMemo(() => chatQuotes.filter((quote): quote is FileQuote => isFileQuote(quote) && quotedKey(quote) === quotedKey(quotedOf)), [chatQuotes, quotedOf])
  // A file of the linked folder is drawn in its own tab with the changes left to review in it.
  const ownTab = !changes || !!changes.when
  const editingHere = quotable && ownTab && chatEditing && fileQuotes.includes(chatEditing as FileQuote) ? chatEditing : null
  const inChanges = !!changes, seen = changes?.seen
  const quoteSource = useMemo(() => {
    const source = fileSource(quotedOf, textEditor)
    // A quote is edited in the file's own tab.
    if (!seen || ownTab) return source
    const pick: typeof source.pick = (...given) => {
      const selected = textEditor.current?.selection()
      return selected && seen(selected.from, selected.to) ? source.pick(...given) : null
    }
    return { ...source, pick, locate: linked ? source.locate : () => null }
  }, [quotedOf, seen, ownTab, !linked])
  const editorBox = useMemo(() => ({ get current() { return textEditor.current?.scroller() ?? null } }), [])
  const draftLines = useMemo(() => fileLines(draft), [draft])
  /** The file a passage is quoted from, as the conversation will read it: the passage is located in the file as saved,
   * so unsaved changes are saved first, and a write-up kept with its job is copied into the folder (the viewer then
   * goes on with the copy). Null when that failed: the message above says why, and nothing is quoted. */
  const quotedFile = async () => {
    if (writeup) return (await toFolder())?.tex ?? null
    // In the linked folder, only the user's own gesture on Save writes: the message waits for it (UnsavedHold).
    return linked || !dirty || await save() ? path : null
  }
  const inFile = (quote: ReplyQuote, file: string) => isFileQuote(quote) && !linked ? { ...quote, file } : quote
  const opener = useRef<((passage: Picked) => void) | null>(null)
  const commentLine = quotable ? (line: number) => {
    const passage = textEditor.current && linePassage(quotedOf, textEditor.current, line)
    if (passage) opener.current?.(passage)
  } : undefined
  const quoting = quotable && <ReplySelection root={editorBox} enabled comment={opener} source={quoteSource} sendable={!!quoteChat} editing={editingHere}
    onQuote={(quote) => void quotedFile().then((file) => {
      if (!file) return
      setQuotes((now) => [...now, inFile(quote, file)])
      if (writeup) openCopy(file)
    })}
    onEdit={(quote, changed) => setQuotes((now) => changed ? now.map((item) => item === quote ? changed : item) : now.filter((item) => item !== quote))}
    onEditEnd={() => setQuoteEditing(null)}
    onSend={(quote, text, turn) => void quotedFile().then((file) => {
      if (!file) return
      window.dispatchEvent(new CustomEvent<QuoteSend>(QUOTE_SEND, { detail: { chat: quoteChat!, quote: inFile(quote, file), text, turn } }))
      if (writeup) openCopy(file)
    })} />
  const quoteMargin = quotable ? <QuoteMargin editor={textEditor} lines={draftLines} quotes={fileQuotes} editing={editingHere} onOpen={setQuoteEditing} /> : undefined
  // A new viewer of notes just asked about shows the block asked about where it was (not the top of the notes).
  useLayoutEffect(() => {
    const place = notesPlaces.get(path)
    const box = view.current
    if (!place || !box || !(file?.kind === 'markdown' && !editing || file?.kind === 'text')) return
    notesPlaces.delete(path)
    if (Date.now() - place.at > 30_000) return
    if (file.kind === 'text') {
      const scroller = textEditor.current?.scroller()
      if (scroller) textEditor.current?.showLine(place.line, Math.max(0, Math.min(place.top, scroller.clientHeight - 80)))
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
    const text = now.current.state.text, next = toggleTask(text, line)
    if (next === text) return
    setDraft(next)
    if (linked) return  // only its Save button, or its shortcut, writes in the linked folder
    // Not saved, the box goes back to what the file says, unless there is other unsaved text: that stays, with the tick.
    void Promise.resolve(save(next)).then((ok) => { if (!ok && !dirty && now.current.state.text === next) setDraft(text) })
  }
  /** Leave the editor of Markdown notes for their rendering, saved first. */
  const saveAndView = async () => {
    if (dirty && !(await save())) return
    setEditing(false); setCaret(undefined)
  }
  /** Leave the block edited in place, saving its changes: as a click elsewhere, Escape, Shift+Enter or Ask do. */
  const leaveCell = () => {
    setCell(null)
    if (dirty && !linked) void save()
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
      if (!inTab || fileTabKey(parse(window.location.hash)) === tabKey) closeFile()  // the notebook may show the other of the two by now
    } catch (reason) {
      leaving.current = false; setDeleteError((reason as Error).message); setDeleting('ask')
    }
  }
  const deletable = !!file && !snapshot && !writeup && kind === 'file'

  const reload = () => {
    const dropped = now.current.state.text
    setError('')
    if (!linked) drafts.delete(path)  // there, the text on screen is dropped once the file is read
    read(path).then((value) => {
      if (linked && value.path !== now.current.path) { void compare(); return }  // it has another path since the click
      if (linked && dirty && value.text === undefined) { setStale({ text: value.note!, gone: value.gone }); return }
      if (now.current.state.text !== dropped) {  // typed since the click: the reader chooses again
        if (linked) setStale(changeOf(value)); else setError('The file changed since it was opened.')
        return
      }
      setBefore(undefined)
      show(value, value.text ?? ''); put({ saved: '' }); setStale(null)
      if (docId) setRecheck((n) => n + 1)
    }, (reason: Error) => linked ? void unreadable(linked, reason).then(setStale) : setError(reason.message))
  }
  /** Its folder cannot be read now: the same path in the folder linked now, in a tab of its own, when there is one there. */
  const elsewhere = stale?.there ? <button type="button" className="btn btn-small"
    onClick={() => openViewer({ kind: 'folder', path: linked!.path, folder: stale.there, lines: linked!.lines })}>Open it in the folder linked now</button>
    : stale?.apart && !stale.left && <button type="button" className="btn btn-small" onClick={() => void compare()}>Try again</button>
  /** What makes a button, or the text, save this file on a real gesture (command_bridge.js): the file, and the version its
   * text replaces, '' for a file that is gone, with the line breaks it had. */
  const saves = (over = original?.sha256) => linked && file?.editable
    ? { 'data-square-save': path, 'data-square-sha': over, ...(over === '' && file.line_breaks && { 'data-square-breaks': file.line_breaks }) } : {}
  const conflicting = stale && dirty && (linked || conflict || saving) ? stale : null, theirs = conflicting?.disk
  const showChanges = async () => {
    if (compared || !theirs) { setCompared(null); return }
    try {
      const value = linked ? await folderDiff(linked.path, textNow.current(), linked.folder) : await api.compareFile(path, textNow.current())
      if ('refused' in value) setStale({ text: value.note, gone: value.refused === 'missing' })
      else if (value.sha256 === theirs.sha256) setCompared(value)
      else setStale(changeOf(await read(), true))
    } catch (reason) {
      setError((reason as Error).message)
    }
  }
  /** The unsaved text and the version on the disk, put together in the editor and not saved. */
  const mergeBoth = async () => {
    const { merge, merged } = await import('../editor/merge')  // comes with the editor: this page does without it
    const base = file?.text, disk = theirs
    if (!disk || disk.text === undefined || base === undefined) return
    const both = merge(base, textNow.current(), disk.text)
    if (!both) { setError('This file is too long to be merged here.'); return }
    if (both.conflicts) { merged.add(path); setEditing(true) }  // they are settled in the text, not in rendered notes
    setCompared(null); setError(''); setBefore(undefined)
    show(disk, both.text); setStale(null)
    setNote({ text: both.conflicts ? `Merged: ${plural(both.conflicts, 'conflict')} to settle in the text. Nothing is saved yet.` : 'Merged: the text holds your changes and those made on the disk. Nothing is saved yet.' })
  }
  /** The version before the last changes made on the disk, and the file as it is now. */
  const showBefore = async () => {
    if (compared || !linked || before === undefined) { setCompared(null); return }
    try {
      const value = await folderDiff(linked.path, before, linked.folder)
      if (beforeNow.current !== before) return
      if (!('refused' in value) && value.sha256 === now.current.state.file?.sha256) setCompared({ ...value, rows: reversed(value.rows) })
      else void compare()  // it changed once more, or is gone
    } catch (reason) {
      setError((reason as Error).message)
    }
  }
  const whatChanged = linked && before !== undefined && <button type="button" className="btn btn-quiet btn-small" aria-expanded={!!compared}
    onClick={() => void showBefore()} title={compared ? 'Go back to the file' : 'This file changed on disk while it was open. Compare it with the version before'}>{compared ? 'Back to the file' : 'What changed'}</button>
  const name = file?.name || snapshot?.title || (kind === 'document' ? 'Cited document' : target.path.split('/').pop() || 'File')
  const folder = linked ? [(unlinked ? '' : 'Linked folder ') + (original?.folderName || ''), folderOf(linked.path)].filter(Boolean).join(' · ') : !snapshot && !writeup && path.includes('/') ? displayPath(path.slice(0, path.lastIndexOf('/'))) : ''
  const lineLabel = lines && (lines.start === lines.end ? 'Line ' + lines.start : `Lines ${lines.start}–${lines.end}`)
  // The source's draft parked by the switch to this PDF: said here, since nothing else on screen shows it.
  const parked = file?.kind === 'pdf' && file.pair && drafts.has(keyOf(file.pair)) ? file.pair.split('/').pop() : ''
  // A write-up kept with its job: said, with what brings it into the folder.
  const kept = writeup && (file?.kind === 'pdf' ? 'Write-Up · not in your folder'
    : outdated ? 'Write-Up · newer than its copy in your folder; Save, Compile or Reply copies this version there'
    : 'Write-Up · not in your folder yet: Save, Compile or Reply copies it there')
  const download = !file || linked ? undefined : !writeup ? fileDownloadUrl(path, file.kind === 'pdf' ? file.sha256 : undefined)
    : file.kind === 'pdf' ? writeup.pdfDownload || writeup.pdfUrl : writeup.texUrl
  const meta = (snapshot ? 'Cited source' : '') + (folder ? folder + (linked && !file?.updated_at ? '' : ' · ') : '')
    + (kept ? `${kept} · written ${ago(writeup.updated)}` : file && file.updated_at ? `${bytes(file.size)} · modified ${ago(file.updated_at)}` : '')
    + (lineLabel ? ' · ' + lineLabel : '')
    + (file?.kind === 'pdf' && file.outdated ? ' · Last version that compiled: your latest changes are not in it' : '')
    + (parked ? ` · Unsaved changes in ${parked}` : '')
    + (file?.encoding && file.encoding !== 'utf-8' ? ` · ${file.encoding}` : '')
  const state = saving ? 'Saving…' : dirty ? 'Unsaved changes' : saved
  const workingFile = snapshot && original && <button type="button" className="btn btn-quiet btn-small"
    onClick={() => { setSnapshot(null); setLines(undefined); setEditing(true) }}>{dirty ? 'Return to draft' : 'Open working file'}</button>
  /** A file of the linked folder that cannot be edited here. */
  const fixed = !!linked && !file?.editable
  // Markdown notes: Edit opens the whole source; Save and view saves and goes back to the rendering (Ctrl+S saves
  // alone). On the rendering, a block double-clicked is edited in place: Save writes the notes and shows it again.
  const markdownMode = file?.kind === 'markdown' && (editing
    ? <button type="button" className="btn btn-primary btn-small file-view-mode" disabled={saving} onClick={() => void saveAndView()} {...saves()}
        title={fixed ? 'Go back to the rendered notes' : 'Save and go back to the rendered notes'}>{dirty ? 'Save and view' : 'View'}</button>
    : <>
      {(cell || dirty) && <button type="button" className="btn btn-primary btn-small file-view-mode" disabled={!dirty || saving} {...saves()}
        onClick={() => void Promise.resolve(save()).then((ok) => { if (ok) setCell(null) })} title={'Save the notes' + (saveKeys && ` (${saveKeys})`)}>Save</button>}
      <button type="button" className="btn btn-quiet btn-small file-view-mode"
        onClick={() => { if (cell) setCaret({ line: cell.caret ?? cell.start }); setCell(null); setEditing(true) }}
        title={fixed ? 'Show the source of these notes' : 'Edit the whole source (double-click a block to edit it alone)'}>{fixed ? 'Source' : 'Edit'}</button>
    </>)
  // A notebook: Edit opens its JSON in the editor, View draws its cells again (unsaved changes drawn too).
  const notebookMode = jupyter && <button type="button" className="btn btn-quiet btn-small file-view-mode" onClick={() => setEditing(!editing)}
    title={editing ? 'Show the notebook as cells' : fixed ? 'Show the notebook\'s text (its JSON)' : 'Edit the notebook\'s text (its JSON)'}>{editing ? 'View' : fixed ? 'Source' : 'Edit'}</button>
  const readOnly = linked && (original || stale) && !file?.editable && <span className="file-view-readonly">Read-only</span>
  const saveButton = file?.editable && (inChanges || file.kind !== 'markdown') && <button type="button" className="btn btn-primary btn-small"
    disabled={!dirty || saving} onClick={() => void save()} title={saveTitle} {...saves()}>Save</button>
  const actions = <>
    {workingFile}
    {copyText}
    {file && download && <a className="btn btn-quiet btn-small" href={download} download={file.name}
      title={dirty ? (writeup ? 'Download the write-up as it was written, without your changes' : 'Download the file as last saved; save first to include your changes') : 'Download this file'}>
      <DownloadIcon size={14} /> Download</a>}
    {compileButton}
    {switchButton}
    {deletable && <button type="button" className="btn btn-quiet btn-small" onClick={() => { setDeleteError(''); setDeleting('ask') }}
      title="Delete this file from its folder"><TrashIcon size={14} /> Delete</button>}
    {file?.editable && <span className="muted small file-view-state" role="status">{state}</span>}
    {markdownMode}
    {notebookMode}
    {saveButton}
  </>
  const notices = <>
    {!conflict && <ErrorNote>{error}</ErrorNote>}
    {compileNote}
    {stopped && <div className="error-note file-view-compile" role="alert">
      <p>{stopped.why ? `Not compiled: Square could not tell which of your unsaved files are part of this document. ${stopped.why}`
        : `Not compiled: ${stopped.failed.length > 1 ? 'files of this document were' : 'a file of this document was'} not saved. Your text is still there.`}{' '}
        <button type="button" className="link-btn" onClick={() => setStopped(null)}>Dismiss</button></p>
      {stopped.failed.length > 0 && <ul>{stopped.failed.map(({ key, why }) => <li key={key}><button type="button" className="link-btn" title={displayPath(key)}
        onClick={() => openViewer(inPlace(linked ? linkedPath(key) : key), { keep: true })}>Open {fileName(key)}</button>: {why}</li>)}</ul>}
    </div>}
    <LeftOut files={leftOut} onOpen={(file) => openViewer(inPlace(linked ? linkedPath(file) : file), { keep: true })} />
    {file?.existing_pdf && <p className="warning-note file-view-switch-note" role="status">
      <strong>{file.existing_pdf.split('/').pop()}</strong> may belong to another document.{' '}
      <button type="button" className="btn btn-small" onClick={() => openViewer(inPlace(file.existing_pdf!), { keep: true })}>Open existing PDF</button>{' '}
      {!linked && <button type="button" className="btn btn-small" onClick={() => void compile(undefined, true)} disabled={compiling || saving || dirty}
        title={dirty ? 'Save your changes first' : 'Create a numbered source and PDF without replacing either file'}>Compile a copy</button>}
    </p>}
    {note && <p className="warning-note file-view-switch-note" role="status">{note.text}{' '}
      {note.pdf && <><button type="button" className="link-btn" onClick={() => {
        openingNotes.set(keyOf(note.pdf!), { text: note.text })
        openViewer(inPlace(note.pdf!), { keep: true })
      }}>Open this PDF</button>{' '}</>}
      <button type="button" className="link-btn" onClick={() => setNote(undefined)}>Dismiss</button></p>}
    {conflicting ? <div className="warning-note file-view-conflict" role="alert">
      <strong>{theirs ? `This file changed on disk ${conflicting.again ? 'again ' : ''}while you were editing.` : conflicting.text}</strong> Your text is still here, not saved.
      {conflicting.left && ' Save writes it back in that folder, without linking it.'}
      {theirs && !theirs.editable && ` The file on disk cannot be edited here. ${theirs.note ?? ''}`}
      <div>
        {theirs?.text !== undefined && <>
          {!inChanges && <button type="button" className="btn btn-small" aria-expanded={!!compared} onClick={() => void showChanges()}>{compared ? 'Back to my text' : 'Compare'}</button>}
          {!conflicting.left && theirs.editable && file?.text !== undefined && <button type="button" className="btn btn-small" disabled={saving} onClick={mergeBoth}
            title="Put your changes and those made on the disk together. Where both changed the same lines, you choose">Merge</button>}
          {theirs.editable && <button type="button" className="btn btn-quiet btn-small" disabled={saving} onClick={() => void save(undefined, theirs)} {...saves(theirs.sha256)}
            title="Replace the file on disk with your text">Keep my text</button>}
          <button type="button" className="btn btn-quiet btn-small" onClick={reload} title="Drop your changes and show the file as it is on disk">Use the file on disk</button></>}
        {conflicting.gone && file?.editable && <button type="button" className="btn btn-small" disabled={saving} onClick={() => void save()} {...saves('')}
          title="Create this file again, with your text">Save it again here</button>}
        {elsewhere}
      </div></div>
      : conflict && <p className="warning-note" role="alert">This file changed on disk after you opened it, so your changes were not saved.</p>}
  </>
  const changed = linked && stale && !conflicting && <p className="warning-note" role="alert">{stale.text}{' '}
    {stale.apart ? elsewhere : <button type="button" className="btn btn-small" onClick={reload}>Reload</button>}</p>
  const replaceDialog = replacing && file && compiled && <Modal title="Replace this PDF?" icon={<FileIcon />} tone="caution" onClose={() => setReplacing(false)}>
    <p><strong>{pdfName}</strong> may belong to another document. {linked ? 'Square did not make it. Replace it if the build succeeds?'
      : 'Compile a copy to save the source and PDF under a new name, or replace this PDF if the build succeeds.'}</p>
    {linked ? <p><button type="button" className="link-btn" onClick={() => { setReplacing(false); openViewer(inPlace(compiled.pdf), { keep: true }) }}>Open it first</button> to see what it holds.</p>
      : <p><a href={fileDownloadUrl(compiled.pdf, compiled.pdf_sha)} download={pdfName}>Download it first</a> if you want to keep this version.</p>}
    <div className="modal-actions">
      <button type="button" className="btn" onClick={() => setReplacing(false)}>Cancel</button>
      <button type="button" className="btn btn-delete" {...compiles({ replace: compiled.pdf_sha })}
        onClick={() => { void compile(compiled.pdf_sha); setReplacing(false) }}>Replace PDF</button>
      {!linked && <button type="button" className="btn btn-primary" onClick={() => { setReplacing(false); void compile(undefined, true) }}>Compile a copy</button>}
    </div>
  </Modal>
  const mainDialog = choosingMain && file && <MainDialog file={file.name} {...choosingMain} folder={own.slice(0, own.lastIndexOf('/') + 1)}
    gesture={(main) => compiles({ main, chosen: true })} onClose={() => setChoosingMain(null)}
    onChoose={(main) => { void compile(undefined, false, main); setChoosingMain(null) }} />
  if (changes) return <>
    {!!linked && <Fragment key="reply">{quoting}</Fragment>}
    {changes.draw({ box: view, file, text: draft, onText: setDraft, dirty, editor: textEditor, lines, saves: { ...saves(), ...compiles() }, notices: <>{notices}{changed}</>, state, saveButton, build: <>{compileButton}{ownTab && splitButton}{switchButton}</>, main: mainButton, reply: !linked && quoting, comment: commentLine, quotes: ownTab && quoteMargin })}
    {replaceDialog}
    {mainDialog}
  </>
  return (
    <>
      {!!linked && <Fragment key="reply">{quoting}</Fragment> /* the bubble stays open when the changes to review are drawn, or no longer */}
      {panel && <ViewerHead name={name} title={snapshot?.title || (linked ? `${linked.path} · ${unlinked ? '' : 'linked folder '}${original?.folderName || ''}` : displayPath(path))} onClose={onClose!} files={linked && filesMenu}
        meta={<>{mainButton}{hasFolder() || split ? <>{state && <><span className="file-view-state-inline">{state}</span> · </>}{meta}</>  // a long path is cut, never the state
          : <>{meta}{state && <> · <span className="file-view-state-inline">{state}</span></>}</>}<span className="sr-only" role="status">{state}</span></>}
        tools={<>
          {readOnly}
          {whatChanged}
          {workingFile}
          {copyText}
          {compileButton}
          {splitButton}
          {switchButton}
          {markdownMode}
          {notebookMode}
          {saveButton}
          {deletable && <button type="button" className="icon-btn" aria-label={'Delete ' + name} title="Delete this file from its folder"
            onClick={() => { setDeleteError(''); setDeleting('ask') }}><TrashIcon size={17} /></button>}
        </>}
        download={download} downloadName={file?.name}
        downloadTitle={dirty ? (writeup ? 'Download the write-up as it was written, without your changes' : 'Download the file as last saved; save first to include your changes') : 'Download this file'} />}
      {unlinked && <p className="file-unlinked" role="status">{NOT_LINKED}{repository && <LinkButton folder={linked!.folder!} path={repository} onFail={(reason) => setError(typeof reason === 'string' ? reason : (reason as Error).message)} />}</p>}
      <div ref={view} {...saves()} {...compiles()} className={'file-view' + (compared ? ' file-view-comparing' : '') + (file?.kind === 'pdf' ? ' file-view-pdf' : file?.kind === 'markdown' ? ' file-view-notes' : '')}>
        {!panel && (
          <header className="file-view-head">
            <FileIcon size={18} />
            <div className="file-view-title"><h1>{name}</h1><p className="muted small">{mainButton}{meta}</p></div>
            {actions}
          </header>
        )}
        {notices}
        {gone && file && <p className="warning-note file-view-switch-note" role="status">{file.name} is no longer in your folder. {dirty
          ? 'Your changes are not saved: copy your text, or put the file back.' : 'This is how it was when it was last read here.'}</p>}
        {fixed && file?.text !== undefined && <p className="muted small file-view-fixed">Read-only. {file.note}</p>}
        {compared && <section className="file-view-compare" aria-label={before === undefined ? 'The file on disk and your text' : 'The version before and the file now'}>
          <p className="muted small"><span className="changes-removed">−</span> {before === undefined ? 'on disk' : 'before'} · <span className="changes-added">+</span> {before === undefined ? 'your text' : 'now'}</p>
          <DiffView rows={compared.rows} path={linked?.path ?? path} />
          {compared.truncated && <p className="muted small">The comparison stops here: it is too long to show in full.</p>}</section>}
        {changed}
        {changedPdf ? <ErrorNote>The PDF changed. Open it again from the source.</ErrorNote> : !file && !snapshot && !error && !stale && <Loading />}
        {snapshot && <CodeView name={snapshot.title} text={snapshot.text} syntax={snapshot.syntax} lines={lines} />}
        {file?.kind === 'pdf' && <PdfView {...(file.blob ? { blob: file.blob } : writeup ? { url: writeup.pdfUrl } : { path, sha256: file.sha256, size: file.size })} name={file.name} version={file.updated_at} place={otherBuild ? undefined : target.place}
          handle={file.pair ? pdfHandle : undefined} onSource={file.pair ? (point) => void toSource(point) : undefined} />}
        {file?.kind === 'image' && <div className="file-view-image">{file.blob ? <BlobImage blob={file.blob} name={file.name} /> : <img src={fileRawUrl(path)} alt={file.name} />}</div>}
        {(file?.kind === 'docx' || file?.kind === 'xlsx') && <OfficeFilePreview format={file.kind} name={file.name}
          key={file.path + ':' + file.updated_at} preview={file.office} pagesUrl={filePagesUrl(path) + '&v=' + encodeURIComponent(file.updated_at)} warnings={file.note ? [file.note] : undefined}
          load={async page => {
            const result = await api.viewFile(path, page)
            if (!result.office) throw new Error(result.note || 'This part of the file could not be opened.')
            return result.office
          }} />}
        {file?.kind === 'markdown' && (editing
          ? <FileEditor file={path} id={open.id} before={before} disk={original?.text} name={file.name} value={draft} onChange={setDraft} handle={textEditor} lines={lines} caret={caret} autoFocus={!caret} readOnly={fixed}
              overlay={quoteMargin} margin={!!quoteMargin} />
          : <FolderBase.Provider value={linked?.folder ?? null}><NotesDocument text={draft} linkBase={folderOf(linked?.path ?? file.path)} onEdit={(line) => { setCaret({ line }); setEditing(true) }} onToggle={fixed ? undefined : tick}
              cell={cell} onCell={file.editable ? (block, line) => setCell({ start: block.start, end: block.end, caret: line }) : undefined}
              onCellText={editCell} onCellClose={leaveCell}
              onAsk={notesPath ? ask : undefined} asked={asked}
              onDismiss={(id) => updateAsked(path, (list) => list.filter((item) => item.id !== id))} /></FolderBase.Provider>)}
        {file?.kind === 'text' && (jupyter && !editing ? <FolderBase.Provider value={linked?.folder ?? null}><NotebookDocument text={draft} linkBase={folderOf(linked?.path ?? file.path)} /></FolderBase.Provider>
          : <FileEditor file={path} id={open.id} before={before} disk={original?.text} name={file.name} value={draft} onChange={setDraft} handle={textEditor} lines={lines} errorLines={errorLines} readOnly={fixed}
          onSyncClick={file.pair ? (line) => void toPdf(line) : undefined} overlay={quoteMargin} margin={!!quoteMargin} />)}
        {!linked && quoting}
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
      {replaceDialog}
      {mainDialog}
    </>
  )
}
