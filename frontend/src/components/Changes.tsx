// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactElement,
  type ReactNode, type RefObject } from 'react'
import { api, ApiError, REVISION_CHANGED, type Chat, type DiffRow, type Revision, type TranscriptItem } from '../api'
import { ago, plural } from '../format'
import { colouredLines, languageOf, MAX_COLOURED, withMarks } from '../highlight'
import { closeFile, openFile, openResult, openViewer } from '../router'
import { canRevert } from '../revisions'
import { useApp, useTick } from '../store'
import { hasDraft } from '../fileDrafts'
import { PANEL_MIN } from './PanelResize'
import { loadDiffEditor } from '../editor/FileEditor'
import type { Block, Compared, DiffHandle, Fold as FoldedLines } from '../editor/DiffEditor'
import { FileViewer, ViewerHead, ViewerPanel, type ShownFile } from '../views/FileView'
import { ErrorNote, Loading, Modal, useLoad } from './common'
import { ChevronIcon, UndoIcon } from './Icons'
import { diffSource, rowPassage } from './FileQuote'
import { QUOTE_SEND, ReplySelection, type Picked, type QuoteSend } from './ReplyQuote'
import { useDraftQuotes } from '../quoteDrafts'
import { DocumentActions } from './JobDownloads'
import { Markdown } from './Markdown'
import './CodeEditor.css'
import './Changes.css'

// The key that opens a line from the changes: Cmd on a Mac, Ctrl elsewhere (both work everywhere).
const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)

/** The id of a revision's changes among the conversation's results (outputs.ts). */
export const changesId = (revision: string) => 'changes:' + revision

/** For each Revise card whose file the conversation wrote again later, the latest revision of it (revisions.ts
 * laterRevisions), provided by the conversation's view. */
export const LaterRevisions = createContext<Map<string, string>>(new Map())

/** Said in place of a revision's changes once its file was written again: `later`, the revision that has the latest
 * ones ('' when the file was created anew). */
export function LaterRevision({ later }: { later: string }) {
  return <span className="muted small revision-later">Modified again later in this conversation
    {later && <>{': '}<button type="button" className="link-btn" onClick={() => openResult(changesId(later))}>see the latest changes</button></>}</span>
}

/** The live file and the exact saved changes, including revisions saved before prose diffs were available. A card
 * whose file was written again later in the conversation says so instead: only the latest change to a file keeps its
 * versions. */
export function RevisionActions({ outputs }: { outputs: NonNullable<TranscriptItem['outputs']> }) {
  const later = useContext(LaterRevisions).get(outputs.revision || '')
  return <>
    <DocumentActions outputs={outputs} lead={outputs.revision && later === undefined && <button type="button"
      className="btn btn-small btn-primary" onClick={() => openResult(changesId(outputs.revision!))}>View changes</button>} />
    {later !== undefined ? <LaterRevision later={later} />
      : outputs.reverted && <span className="muted small revision-reverted">Reverted {ago(outputs.reverted)}</span>}
  </>
}

/** What the diff compares, and where the file stands when it is no longer as the revision left it. */
function stateNote(revision: Revision): ReactNode {
  if (revision.current === 'missing') return <p className="changes-state">The file is no longer in the folder: the changes are shown as the revision saved them.</p>
  if (revision.reverted && revision.current === 'before') return <p className="changes-state">These changes were reverted {ago(revision.reverted)}: they are shown faded, as the revision saved them.</p>
  if (revision.current === 'before') return <p className="changes-state">The file is back to its version before these changes: they are shown faded, as the revision saved them.</p>
  return <p className="changes-state changes-scope">The file before this revision, compared with the file as it is now
    {revision.current === 'changed' ? ': the edits made to it since, yours included, are among the changes.' : '.'}
    {revision.partly_reverted && ' Part of what the revision did was put back since: it is no longer among the changes, and what it said of them was written before.'}</p>
}

export const NONE: number[] = []
/** The width of the panel's document from which the diff is shown side by side: VS Code's diff editor switches at
 * this width too (its renderSideBySideInlineBreakpoint), where each side still holds a line of about 50 characters. */
const SPLIT_FROM = 900

/** A line of the changes in the file: its number after the changes, when the diff compares with the file as it is now
 * (`compared` 'now'); none when it shows the versions the revision saved (the file is back before them, or gone). */
function liveLine(line: number | null, revision: Revision | null) {
  return line && revision?.compared === 'now' ? line : null
}

/** Side by side from SPLIT_FROM pixels on, as VS Code's diff editor does; one column below. A layout chosen by the reader
 * decides instead, but two versions are never narrower than a panel each: without that `room`, one column. `drawn`:
 * another one, when the element is another. */
export function useSplit(scroller: RefObject<HTMLDivElement | null>, drawn: unknown, chosen?: Layout) {
  const [wide, setWide] = useState(false), [room, setRoom] = useState(false)
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box) return
    const measure = () => {
      if (!box.clientWidth) return  // a tab behind has no width
      setWide(box.clientWidth >= SPLIT_FROM); setRoom(box.clientWidth >= 2 * PANEL_MIN)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    return () => observer.disconnect()
  }, [scroller, drawn])
  return { split: chosen ? chosen === 'split' && room : wide, room }
}

/** The two layouts, in the header of the changes. Side by side waits for the room it needs. */
export const LayoutChoice = ({ split, room, choose }: { split: boolean; room: boolean; choose: (value: Layout) => void }) =>
  <span className="segmented changes-layout" role="group" aria-label="Layout of the changes">
    <button type="button" aria-pressed={!split} onClick={() => choose('inline')}>Inline</button>
    <button type="button" aria-pressed={split} aria-disabled={!room || undefined} title={room ? undefined : 'Widen the notebook to see the two versions side by side'}
      onClick={() => { if (room) choose('split') }}>Side by side</button>
  </span>

/**
 * The changes a Revise worker made to a file, in the viewer beside the conversation: the account of the changes, then
 * the document, removed lines struck in red and added ones in green, with marks beside the scroll bar where the
 * changes are and, in the header, the steps from one change to the next. Right after the turn that made them, Revert
 * all puts the file back (it asks first), and each changed block has its own Revert. While the changes shown are those
 * of the file as it is now, the file is edited there (LiveChanges), with the text its own tab has.
 */
export function ChangesPanel({ chat, revision, card }: { chat: Chat; revision: string; card: number | null }) {
  const item = card != null ? chat.transcript[card] : undefined
  const reverted = item?.outputs?.reverted || ''
  const filesChanged = useTick('files')
  const [data, setData] = useState<Revision | null>(null)
  const [error, setError] = useState('')
  // The revision as last read: a reading that changed nothing keeps the one shown, and all that is drawn from it.
  const shown = useRef('')
  const request = useRef(0)
  const Editor = useRef<Awaited<ReturnType<typeof loadDiffEditor>>>(undefined)
  const load = useCallback(async () => {
    const mine = ++request.current
    try {
      const [value, editor] = await Promise.all([api.revision(chat.id, revision), loadDiffEditor()])
      if (mine !== request.current) return
      Editor.current = editor
      const text = JSON.stringify(value)
      if (text !== shown.current) { shown.current = text; setData(value) }
      setError('')
    } catch (reason) {
      if (mine === request.current) setError((reason as Error).message)
    }
  }, [chat.id, revision])
  useEffect(() => { void load() }, [load, reverted, filesChanged])
  const status = useApp().status
  const folder = status?.workspace_path ? status.workspace_path + '/' : ''
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [note, setNote] = useState('')
  // Revert all asks first; `conflict` once the server answered that the file changed after the panel read it.
  const [asking, setAsking] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  // Typed in here: the file stays open for editing even once its text is the version before again, or it is gone.
  const typedHere = useRef(false)
  const live = !!data?.diff && !!data.rows && !data.truncated && status?.workspace_path !== undefined && !!Editor.current && (data.compared === 'now' || typedHere.current)
  const { split } = useSplit(scroller, live)
  const diff = useRef<DiffHandle>(null)
  // A passage that goes over folded lines is not quoted: they were not seen.
  const seen = useCallback((from: number, to: number) => !diff.current?.folded(from, to), [])
  const [conflict, setConflict] = useState(false)
  const refocus = useRef<number | null>(null)
  // The changes are read here, not edited: typing in them says where the file is edited, at the line last clicked.
  const [notice, setNotice] = useState<'read' | 'copy' | null>(null)
  const [clicked, setClicked] = useState<number | null>(null)
  const typed = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey) return
    if ((event.key.length === 1 && event.key !== ' ') || event.key === 'Backspace' || event.key === 'Delete' || event.key === 'Enter') setNotice('read')
  }
  const path = data?.path || item?.outputs?.document || ''
  const name = path.split('/').pop() || 'the file'
  // Reply: a passage of the file as it is now (unchanged or added lines), selected in the diff, is quoted with a
  // comment in the conversation's next message, as in the file itself (FileQuote.tsx); it is edited from the file.
  const { setQuotes } = useDraftQuotes(chat.id)
  const quoteSource = useMemo(() => diffSource(folder + path), [folder, path])
  const opener = useRef<((passage: Picked) => void) | null>(null)
  const onNumber = useCallback((cell: Element, press: boolean) => {
    const passage = rowPassage(folder + path, cell)
    if (passage && press) opener.current?.(passage)
    return !!passage
  }, [folder, path])
  const quotable = !!data?.diff && !!data.rows && data.current !== 'missing' && data.current !== 'before'
  const standing = data && !data.reverted && data.current !== 'missing' && data.current !== 'before'
  const revertable = standing && canRevert(chat, card)
  // The controls go with the person's next message: the panel says so, or they look lost.
  const past = standing && card !== null && card >= 0 && chat.transcript.slice(card + 1).some((entry) => entry.role === 'user')
  const changed = conflict || data?.current === 'changed'
  const revertAll = async () => {
    setBusy(true); setFailure(''); setNote('')
    try {
      await api.revertRevision(chat.id, revision, changed)
      typedHere.current = false
      setAsking(false)
      await load()
    } catch (reason) {
      // Busy conversations are refused with 409 too: only a file changed since is asked again.
      if (!changed && reason instanceof ApiError && reason.status === 409 && reason.message.includes(REVISION_CHANGED)) setConflict(true)
      else setFailure((reason as Error).message)
    } finally { setBusy(false) }
  }
  // A block put back changes the file: the diff read again no longer has it. A file changed
  // since the diff was read is refused, and the diff is read again.
  const digest = data?.digest
  const revertBlock = useCallback(async (block: number) => {
    setBusy(true); setFailure(''); setNote('')
    try {
      const result = await api.revertRevision(chat.id, revision, false, block, digest)
      setNote(result.note || '')
      refocus.current = block
      if (result.reverted) typedHere.current = false
      await load()
    } catch (reason) {
      setFailure((reason as Error).message)
      if (reason instanceof ApiError && reason.status === 409) await load()
    } finally { setBusy(false) }
  }, [chat.id, revision, load, digest])
  // Once a block is put back, the focus its button had goes to the next change (the block put back left the diff, and
  // the next change now has its number), or to the document.
  useEffect(() => {
    const box = scroller.current, block = refocus.current
    if (busy || block === null || !box) return
    refocus.current = null
    if (document.activeElement !== document.body && !box.contains(document.activeElement)) return
    const next = box.querySelector<HTMLElement>(`tr[data-block="${block}"] .diff-block-action`) || box
    next.focus({ preventScroll: true })
  }, [busy])
  // Changes put back as a whole are shown faded, as the revision saved them.
  const back = data?.compared === 'saved' && data.current === 'before' ? 'all' as const : NONE
  // An editor tab may have its own unsaved lines. Never select disk coordinates in a draft.
  const currentLine = useCallback((saved: number | null) =>
    busy || error || failure || conflict || hasDraft(folder + path) ? null : liveLine(saved, data),
  [busy, error, failure, conflict, folder, path, data])
  const editLine = notice === 'read' ? currentLine(clicked) : null
  const target = useMemo(() => ({ kind: 'file' as const, path: folder + path }), [folder, path])
  const jump = useCallback((saved: number | null) => {
    if (!data || data.current === 'missing' || busy) return
    const line = currentLine(saved)
    openViewer({ kind: 'file', path: folder + data.path, ...(line ? { lines: { start: line, end: line } } : {}) })
  }, [data, currentLine, folder, busy])
  // The changed blocks, in the document's order, and the one the header's arrows last went to.
  const blocks = useMemo(() => [...new Set((data?.diff && data.rows || []).flatMap((row) => row.type !== 'skip' && row.block !== undefined ? [row.block] : []))], [data])
  const [at, setAt] = useState(-1)
  const go = (index: number) => {
    const box = scroller.current
    const row = box?.querySelector<HTMLElement>(`tr[data-block="${blocks[index]}"]`)
    if (!box || !row) return
    setAt(index)
    box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3
  }
  const meta = data ? <>
    {blocks.length > 0 && <><ChangesNav at={at} count={blocks.length} go={go} />{' · '}</>}
    <span className="changes-added">+{data.added}</span> <span className="changes-removed">−{data.removed}</span>
    {' · '}{plural(data.added + data.removed, 'line')} changed · {ago(data.created)}</> : ''
  const askRevertAll = () => { setFailure(''); setConflict(false); setAsking(true) }
  const dialog = asking && <Modal title="Revert these changes?" icon={<UndoIcon />} tone="danger" onClose={busy ? undefined : () => setAsking(false)}>
      <p><strong>{name}</strong> is put back as it was before these changes.</p>
      {changed && <p>The file was changed after these changes were made, and those edits are among the changes shown: reverting also discards them.</p>}
      <ErrorNote>{failure}</ErrorNote>
      <div className="modal-actions">
        <button type="button" className="btn" disabled={busy} onClick={() => setAsking(false)}>Cancel</button>
        <button type="button" className="btn btn-delete" disabled={busy} onClick={() => void revertAll()}>
          <UndoIcon size={16} /> {busy ? 'Reverting…' : changed ? 'Revert and discard later changes' : 'Revert all'}
        </button>
      </div>
    </Modal>
  if (live) {
    const DiffEditor = Editor.current!
    return <ViewerPanel label={'Changes to ' + name}>
      <FileViewer key={path} target={target} onClose={closeFile} changes={{ chat: chat.id, seen, draw: (shown) =>
        <LiveChanges {...{ shown, data, diff, name, path, DiffEditor, busy, note, refocus, onRevertAll: revertable ? askRevertAll : undefined, onRevert: revertable ? revertBlock : undefined }}
          failure={error || (!asking && failure) || ''} onView={jump} onTyped={() => { typedHere.current = true }} /> }} />
      {dialog}
    </ViewerPanel>
  }
  return <ViewerPanel label={'Changes to ' + name}>
    <ViewerHead name={'Changes to ' + name} title={path} meta={meta} onClose={closeFile} tools={<>
      {data && data.current !== 'missing' && <button type="button" className="btn btn-quiet btn-small"
        title="Open the file as it is now, to read or edit it" onClick={() => openFile(folder + data.path)}>View file</button>}
      {revertable && <button type="button" className="btn btn-small" disabled={busy}
        onClick={askRevertAll}
        title="Put the file back as it was before all these changes">Revert all</button>}
    </>} />
    {notice === 'copy' && <p className="changes-state changes-notice" role="alert">
      Nothing copied. Some folded lines are unavailable here. Select a smaller range or copy from the file.</p>}
    {notice === 'read' && data && <p className="changes-state changes-notice" role="status">
      The changes cannot be edited here. {data.current !== 'missing' && <>
        <button type="button" className="link-btn" disabled={busy} onClick={() => jump(clicked)}>
          {editLine ? `Edit at line ${editLine}` : 'Edit the file'}</button>
        {editLine && ` or ${MAC ? 'Cmd' : 'Ctrl'}+click a line.`}</>}</p>}
    <div className="changes-body">
      <div ref={scroller} className="file-view changes-view" tabIndex={0} role="region" aria-label="The document with its changes"
        onKeyDown={typed} onPaste={() => setNotice('read')}>
        <ErrorNote>{error || (!asking && failure)}</ErrorNote>
        {note && <p className="changes-state">{note}</p>}
        {!data && !error && <Loading />}
        {data && <>
          {stateNote(data)}
          {past && <p className="changes-state">These changes could be reverted here until your next message. To undo or adjust one now, ask for it in the conversation.</p>}
          {/* The reply beside this panel already says it; here the changes themselves come first. */}
          {data.summary && (data.diff && data.rows
            ? <details className="work-fold changes-summary"><summary>What changed, in words</summary><Markdown>{data.summary}</Markdown></details>
            : <section className="changes-summary" aria-label="What changed"><Markdown>{data.summary}</Markdown></section>)}
          {data.diff && data.rows && <DiffTable rows={data.rows} path={data.path} reverted={back} current={blocks[at]}
            onRevert={revertable && data.compared === 'now' && data.digest ? revertBlock : undefined} busy={busy} split={split}
            onLine={setClicked} onNumber={quotable ? onNumber : undefined} onJump={jump} onCopyNotice={setNotice} />}
          {data.truncated && <p className="muted small">The document stops here: it is too long to show in full.</p>}
        </>}
      </div>
      {data?.diff && data.rows && <OverviewRuler scroller={scroller} marks={tableMarks} drawn={data.rows} reverted={back} />}
    </div>
    <ReplySelection root={scroller} enabled={quotable} comment={opener} source={quoteSource} sendable editing={null}
      onQuote={(quote) => setQuotes((now) => [...now, quote])} onEdit={() => {}} onEditEnd={() => {}}
      onSend={(quote, text, turn) => window.dispatchEvent(new CustomEvent<QuoteSend>(QUOTE_SEND, { detail: { chat: chat.id, quote, text, turn } }))} />
    {dialog}
  </ViewerPanel>
}

/** The changes of a revision on its worker's page, to read: the tab View changes opens puts them back. */
export function RevisionDiff({ chat, revision }: { chat: string; revision: string }) {
  const tick = useTick('files')
  const folder = useApp().status?.workspace_path
  const { data, error } = useLoad(() => api.revision(chat, revision), [chat, revision], tick)
  if (error) return <ErrorNote>{error}</ErrorNote>
  if (!data) return <Loading />
  return <div className="changes-view">
    {stateNote(data)}
    {data.diff && data.rows ? <DiffTable rows={data.rows} path={data.path} reverted={data.compared === 'saved' && data.current === 'before' ? 'all' : NONE}
      busy={false} split={false} onLine={ignore} onJump={() => openFile((folder ? folder + '/' : '') + data.path)} onCopyNotice={ignore} />
      : data.summary && <Markdown>{data.summary}</Markdown>}
    {data.truncated && <p className="muted small">The document stops here: it is too long to show in full.</p>}
  </div>
}
const ignore = () => {}

export type Layout = 'inline' | 'split'
export const LAYOUT = 'square-changes-layout'
/** The layout the reader chose, kept for the other files; none: the width of the panel decides. */
export function chosenLayout(): Layout | undefined {
  try { const value = localStorage.getItem(LAYOUT); return value === 'inline' || value === 'split' ? value : undefined } catch { return undefined }
}

/** The two versions the rows of a diff are of, as an editor holds them; `text`, the file as it is now, gives the folded
 * lines the server left out. Null when they cannot be told, or are not the text of the editor. */
export function comparedIn(rows: DiffRow[], text: string | null): Compared | null {
  const whole = text?.split('\n'), before: string[] = [], now: string[] = [], blocks: Block[] = [], folds: FoldedLines[] = []
  for (const row of rows) {
    if (row.type === 'skip') {
      const lines = row.lines ?? whole?.slice(row.new - 1, row.new - 1 + row.count)
      if (lines?.length !== row.count) return null
      folds.push({ a: before.length, b: now.length, count: row.count })
      for (const line of lines) { before.push(line); now.push(line) }
      continue
    }
    if (row.block !== undefined) blocks[row.block] ??= { a: { from: before.length, to: before.length }, b: { from: now.length, to: now.length } }
    if (row.type !== 'add') before.push(row.text)
    if (row.type !== 'del') now.push(row.text)
    if (row.block !== undefined) { blocks[row.block].a.to = before.length; blocks[row.block].b.to = now.length }
  }
  // In a file that mixes line breaks, a line keeps its \r: the editor has them all as \n.
  const joined = (lines: string[]) => lines.map((line) => line.replace(/\r$/, '')).join('\n')
  const found = { before: joined(before), now: joined(now), blocks, folds }
  return found.before.includes('\r') || found.now.includes('\r') || text !== null && text !== found.now ? null : found
}

const sameLines = (a: Block, b: Block) => a.a.from === b.a.from && a.a.to === b.a.to && a.b.from === b.b.from && a.b.to === b.b.to

/** The changes drawn by the editor: the one gone to last, how to go to one, and their marks beside the scroll bar. */
export function useBlocks(editor: RefObject<DiffHandle | null>, box: RefObject<HTMLDivElement | null>, blocks: Block[]) {
  const [at, setAt] = useState(-1)
  const scrollTo = (index: number) => {
    const place = editor.current?.drawn()[index], view = box.current
    if (!place || !view) return
    setAt(index)
    // Lines never drawn have an estimated height: again once those around are drawn.
    view.scrollTop = place.top - view.clientHeight / 3
    requestAnimationFrame(() => { const again = editor.current?.drawn()[index]; if (again) view.scrollTop = again.top - view.clientHeight / 3 })
  }
  useEffect(() => { if (at >= blocks.length) setAt(-1) }, [blocks, at])
  const marks = useCallback((view: HTMLElement): Mark[] => (editor.current?.drawn() ?? []).map(({ block, top, bottom }) => {
    const { a, b } = blocks[block] ?? { a: { from: 0, to: 0 }, b: { from: 0, to: 0 } }, total = view.scrollHeight
    return { block, top: Math.min(1, Math.max(0, top / total)), height: (bottom - top) / total, kind: a.to > a.from ? b.to > b.from ? 'both' : 'del' : 'add' }
  }), [blocks])
  return { at, scrollTo, marks }
}

/** The changes of the file as it is now, edited in place: the text, its unsaved changes and Save are those of the file's
 * own tab (`shown`, from FileViewer). A change is put back in the file as saved, so not while there is unsaved text. */
function LiveChanges({ shown, data, diff: editor, name, path, DiffEditor, busy, note, failure, refocus, onRevertAll, onRevert, onView, onTyped }: {
  shown: ShownFile; data: Revision; diff: RefObject<DiffHandle | null>; name: string; path: string; DiffEditor: NonNullable<Awaited<ReturnType<typeof loadDiffEditor>>>
  busy: boolean; note: string; failure: string; refocus: RefObject<number | null>
  onRevertAll?: () => void; onRevert?: (block: number) => void
  onView: (line: number | null) => void; onTyped: () => void
}) {
  const { box, file, text, dirty } = shown
  const [layout, setLayout] = useState(chosenLayout)
  const { split, room } = useSplit(box, null, layout)
  const choose = (value: Layout) => { setLayout(value); try { localStorage.setItem(LAYOUT, value) } catch { /* for this file only */ } }
  // The changes of the file as last read, once it is the one the server compared.
  const read = !!file && file.sha256 === data.digest
  const compared = useMemo(() => data.compared === 'now' ? comparedIn(data.rows!, read ? file.text! : null) : null, [data, read, file?.text])
  const first = useRef<Compared | null>(null)  // the version before is the same in all
  if (!first.current && file) first.current = compared
  const matched = read && !dirty && !!compared
  const [blocks, setBlocks] = useState<Block[]>([])
  // Refused with unsaved text: it is not in what the server compares, and would be lost or left out without a word.
  const [held, setHeld] = useState(false)
  useEffect(() => { if (!dirty) setHeld(false) }, [dirty])
  const revertBlock = (block: Block) => {
    if (dirty) { setHeld(true); return }
    const index = matched && !busy ? compared.blocks.findIndex((item) => sameLines(item, block)) : -1
    if (index >= 0) onRevert!(index)
  }
  const { at, scrollTo, marks } = useBlocks(editor, box, blocks)
  // A change put back: the focus its button had goes to the next one, which now has its number, or to the document.
  useEffect(() => {
    const block = refocus.current
    if (busy || block === null || !matched) return
    refocus.current = null
    if (document.activeElement !== document.body && !box.current?.contains(document.activeElement)) return
    if (!editor.current?.focusRevert(block)) shown.editor.current?.focus()
  }, [busy, matched, blocks])
  const added = blocks.reduce((sum, { b }) => sum + b.to - b.from, 0), removed = blocks.reduce((sum, { a }) => sum + a.to - a.from, 0)
  const meta = <>{shown.state && <><span className="file-view-state-inline">{shown.state}</span>{' · '}</>}
    {blocks.length > 0 && <><ChangesNav at={at} count={blocks.length} go={scrollTo} />{' · '}</>}
    <span className="changes-added">+{added}</span> <span className="changes-removed">−{removed}</span>
    {' · '}{plural(added + removed, 'line')} changed · {ago(data.created)}<span className="sr-only" role="status">{shown.state}</span></>
  return <>
    <ViewerHead name={'Changes to ' + name} title={path} meta={meta} onClose={closeFile} tools={<>
      <LayoutChoice {...{ split, room, choose }} />
      {shown.saveButton}
      <button type="button" className="btn btn-quiet btn-small" title="Open the file in its own tab" onClick={() => onView(null)}>View file</button>
      {onRevertAll && <button type="button" className="btn btn-small" disabled={busy} onClick={() => dirty ? setHeld(true) : onRevertAll()}
        title="Put the file back as it was before all these changes">Revert all</button>}
    </>} />
    <div className="changes-body">
      <div ref={box} className="file-view changes-view" role="region" aria-label="The document with its changes">
        <ErrorNote>{failure}</ErrorNote>
        {shown.notices}
        {held && <p className="warning-note" role="alert">You have unsaved text in this file. Save it first, then put changes back.</p>}
        {note && <p className="changes-state">{note}</p>}
        {data.compared === 'now' ? stateNote(data) : <p className="changes-state">{data.current === 'missing' ? 'The file is no longer in the folder. Your text is still here.'
          : 'The saved file is the version before these changes again.'}</p>}
        {data.summary && <details className="work-fold changes-summary"><summary>What changed, in words</summary><Markdown>{data.summary}</Markdown></details>}
        {file && first.current ? <DiffEditor split={split} name={file.name} value={text} disk={file.text} readOnly={!file.editable} handle={shown.editor} diff={editor} conflicts={file.path}
            compared={first.current} server={matched ? compared.blocks : null} onBlocks={setBlocks}
            onRevert={onRevert ? revertBlock : undefined} onChange={(next) => { onTyped(); shown.onText(next) }} onSyncClick={onView} onNumber={shown.comment} />
          : file ? <DiffView rows={data.rows!} path={data.path} /> : !failure && <Loading />}
      </div>
      <OverviewRuler scroller={box} marks={marks} drawn={blocks} reverted={NONE} />
    </div>
    {shown.reply}
  </>
}

/** The arrows from one change to the next, and the place among them. */
export const ChangesNav = ({ at, count, go }: { at: number; count: number; go: (index: number) => void }) => <><span className="changes-nav" role="group" aria-label="Go to a change">
  <button type="button" className="icon-btn changes-nav-up" aria-label="Previous change" title="Previous change"
    disabled={at <= 0} onClick={() => go(at - 1)}><ChevronIcon size={15} /></button>
  <button type="button" className="icon-btn changes-nav-down" aria-label="Next change" title="Next change"
    disabled={at >= count - 1} onClick={() => go(at + 1)}><ChevronIcon size={15} /></button>
</span>{' '}<span role="status">{at < 0 ? plural(count, 'change') : `Change ${at + 1} of ${count}`}</span></>

export type Mark = { block: number; top: number; height: number; kind: 'add' | 'del' | 'both' }

/** The changes drawn in the table, in fractions of the whole panel. */
function tableMarks(box: HTMLElement): Mark[] {
  const total = box.scrollHeight, origin = box.getBoundingClientRect().top - box.scrollTop
  const found = new Map<number, { top: number; bottom: number; add: boolean; del: boolean }>()
  box.querySelectorAll<HTMLElement>('tr[data-block]').forEach((row) => {
    const block = Number(row.dataset.block)
    const rect = row.getBoundingClientRect()
    const mark = found.get(block) || { top: rect.top - origin, bottom: rect.bottom - origin, add: false, del: false }
    mark.top = Math.min(mark.top, rect.top - origin)
    mark.bottom = Math.max(mark.bottom, rect.bottom - origin)
    if (row.classList.contains('diff-add') || row.classList.contains('diff-has-add')) mark.add = true
    if (row.classList.contains('diff-del') || row.classList.contains('diff-has-del')) mark.del = true
    found.set(block, mark)
  })
  return [...found].map(([block, mark]) => ({ block, top: Math.min(1, Math.max(0, mark.top / total)), height: (mark.bottom - mark.top) / total,
    kind: mark.add && mark.del ? 'both' : mark.add ? 'add' : 'del' }))
}

/** Beside the scroll bar, a mark where each changed block is (green added, red removed, both for a replacement), at its
 * place in the whole panel, and a box for the part on screen. It works as a scroll bar: a click anywhere on it brings
 * that point of the document to the middle of the panel, and dragging along it scrolls. The header's arrows do the
 * same from the keyboard. */
export const OverviewRuler = memo(function OverviewRuler({ scroller, marks: find, drawn, reverted }: { scroller: RefObject<HTMLDivElement | null>; reverted: number[] | 'all'
  marks: (box: HTMLElement) => Mark[]
  /** What the marks are of: measured again when it is another. */
  drawn: unknown }) {
  const [marks, setMarks] = useState<Mark[]>([])
  const [view, setView] = useState({ top: 0, height: 1 })
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box) return
    const measure = () => {
      if (box.scrollHeight) setMarks(find(box))
    }
    // The part of the document on screen, for the box over the marks.
    const visible = () => setView(box.scrollHeight ? { top: box.scrollTop / box.scrollHeight, height: box.clientHeight / box.scrollHeight }
      : { top: 0, height: 1 })
    // A panel being resized rewraps the document at every step: the marks are measured once per frame.
    let frame = 0
    const resized = () => { frame ||= requestAnimationFrame(() => { frame = 0; measure(); visible() }) }
    measure(); visible()
    const observer = new ResizeObserver(resized)
    observer.observe(box)
    for (const child of Array.from(box.children)) observer.observe(child)
    box.addEventListener('scroll', visible, { passive: true })
    return () => { cancelAnimationFrame(frame); observer.disconnect(); box.removeEventListener('scroll', visible) }
  }, [scroller, find, drawn, reverted])
  // The point under the pointer, as a fraction of the strip, comes to the middle of the panel.
  const jump = (event: ReactPointerEvent<HTMLDivElement>) => {
    const box = scroller.current
    if (!box) return
    const strip = event.currentTarget.getBoundingClientRect()
    const at = Math.min(1, Math.max(0, (event.clientY - strip.top) / strip.height))
    box.scrollTop = at * box.scrollHeight - box.clientHeight / 2
  }
  return <div className="diff-ruler" aria-hidden="true" title="Click or drag to move through the document"
    onPointerDown={(event) => { if (event.button !== 0) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); jump(event) }}
    onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) jump(event) }}
    onPointerUp={(event) => event.currentTarget.releasePointerCapture(event.pointerId)}>
    {view.height < 1 && <span className="diff-ruler-view" style={{ top: `${view.top * 100}%`, height: `${view.height * 100}%` }} />}
    {marks.map((mark) => <span key={mark.block}
      className={'diff-ruler-mark diff-ruler-' + mark.kind + (reverted === 'all' || reverted.includes(mark.block) ? ' diff-ruler-reverted' : '')}
      style={{ top: `${mark.top * 100}%`, height: `max(5px, ${mark.height * 100}%)` }} />)}
  </div>
})

const SIGN = { context: ' ', del: '−', add: '+' } as const
const SAID = { context: '', del: 'Removed: ', add: 'Added: ' } as const
const FOLD_STEP = 250

/**
 * The coloured HTML of every row, in the file's syntax colours: the version before (unchanged and removed lines) and
 * the version after (unchanged and added lines) are each coloured as a whole, so that a comment or an environment
 * spanning lines keeps its colour, then cut into lines; a modified line's changed words are marked. Folded lines take
 * their place too; when their text was not sent, one blank line separates the visible portions. A version too long
 * for the file viewer to colour stays plain here as well.
 */
function rowColours(rows: DiffRow[], path: string) {
  const before: string[] = [], after: string[] = []
  for (const row of rows) {
    if (row.type === 'del') before.push(row.text)
    else if (row.type === 'add') after.push(row.text)
    else {
      const lines = row.type === 'skip' ? row.lines ?? [''] : [row.text]
      for (const line of lines) { before.push(line); after.push(line) }
    }
  }
  const earlier = before.join('\n'), later = after.join('\n')
  const language = Math.max(earlier.length, later.length) > MAX_COLOURED ? null : languageOf(path)
  const old = colouredLines(earlier, language), now = colouredLines(later, language)
  // Even identical lines can be inside a multiline comment in only one version.
  let left = 0, right = 0
  return rows.map((row) => {
    const i = left, j = right
    const count = row.type === 'skip' ? row.lines?.length ?? 1 : 1
    if (row.type !== 'add') left += count
    if (row.type !== 'del') right += count
    if (row.type === 'skip' || row.type === 'context') return { before: old.slice(i, left), html: now.slice(j, right) }
    const html = row.type === 'del' ? old[i] : now[j]
    return { html: [row.spans?.length ? withMarks(html, row.spans, 'diff-word') : html] }
  })
}

/** Which version a line's text belongs to, for copying: the version before (removed lines), after (added lines), or
 * both (unchanged lines in one column). */
type Version = 'old' | 'new' | 'both'

const Line = memo(function Line({ type, old, now, block, html, action }: {
  type: 'context' | 'del' | 'add'; old: number | null; now: number | null; block?: number; html: string; action?: ReactNode
}) {
  // `data-now`: the line's number in the file as it is now (a removed line has none), for Reply (FileQuote.tsx).
  return <tr className={'diff-line diff-' + type} data-block={block} data-now={type === 'del' ? undefined : now ?? undefined}>
    <td className="diff-number">{old ?? ''}</td>
    <td className={'diff-number' + (type === 'del' ? '' : ' diff-now')}>{now ?? ''}</td>
    <td className="diff-text" data-version={type === 'del' ? 'old' : type === 'add' ? 'new' : 'both'}>
      <span className="diff-sign" aria-hidden="true">{SIGN[type]}</span>
      {SAID[type] && <span className="sr-only">{SAID[type]}</span>}
      <span className="diff-code" dangerouslySetInnerHTML={{ __html: html }} />{action}</td>
  </tr>
})

/** One side of a row in the side-by-side view: a line of the version before (left) or after (right). */
type Side = { type: 'context' | 'del' | 'add'; number: number | null; html: string }

const sideCells = (side: Side | undefined, version: Version, action?: ReactNode) => side ? <>
  <td className={'diff-number diff-' + side.type + (version === 'new' ? ' diff-now' : '')}>{side.number ?? ''}</td>
  <td className={'diff-text diff-' + side.type} data-version={version}><span className="diff-sign" aria-hidden="true">{SIGN[side.type]}</span>
    {SAID[side.type] && <span className="sr-only">{SAID[side.type]}</span>}
    <span className="diff-code" dangerouslySetInnerHTML={{ __html: side.html }} />{action}</td>
</> : <><td className="diff-number diff-filler" /><td className="diff-text diff-filler">{action}</td></>

/** A row of the side-by-side view: the line before on the left, the line after on the right; a side with no line (an
 * added line has none before, a removed one none after) is hatched. A block's Revert sits on its right side. */
const SplitLine = memo(function SplitLine({ left, right, block, action }: { left?: Side; right?: Side; block?: number; action?: ReactNode }) {
  return <tr className={'diff-line diff-split' + (left?.type === 'del' ? ' diff-has-del' : '') + (right?.type === 'add' ? ' diff-has-add' : '')}
    data-block={block} data-now={right?.number ?? undefined}>
    {sideCells(left, 'old')}{sideCells(right, 'new', action)}
  </tr>
})

/** A line of the diff as drawn, and a run of folded unchanged lines (row `row`, `top` and `bottom` lines shown). */
type Drawn = { key: string; type: 'context' | 'del' | 'add'; old: number | null; now: number | null; html: string; before?: string; block?: number
  /** On the first line shown of a folded run: the row, to fold it again (Hide). */
  hide?: number }
type Fold = { key: string; type: 'fold'; row: number; remaining: number; top: number; bottom: number; text: boolean }

/** Where a drag that selects text starts says which version is selected: the other one is left out of the selection
 * and of what is copied, so that a copy gives lines of one file, without line numbers or signs. */
function pickVersion(event: ReactMouseEvent<HTMLTableElement>) {
  const cell = (event.target as Element).closest<HTMLElement>('[data-version]')
  const version = cell?.dataset.version === 'old' ? 'old' : 'new'
  // A press on a line the selection spans but does not show (the other version) starts a new selection, not a drag.
  if (cell && event.currentTarget.dataset.copy && event.currentTarget.dataset.copy !== version && cell.dataset.version !== 'both') window.getSelection()?.removeAllRanges()
  event.currentTarget.dataset.copy = version
}

/** The changes from one text to another, to read. */
export const DiffView = ({ rows, path }: { rows: DiffRow[]; path: string }) =>
  <DiffTable rows={rows} path={path} reverted={NONE} busy={false} split={false} onLine={() => {}} onJump={() => {}} onCopyNotice={() => {}} />

/** "lines 12–14" or "line 12", for the name of a block's Revert. */
const lineSpan = (numbers: number[]) => numbers.length > 1 ? `lines ${numbers[0]}–${numbers[numbers.length - 1]}` : `line ${numbers[0]}`

/** The document with its changes: unchanged lines, then each changed block (its removed and added lines) as one group,
 * with its Revert while the changes can be reverted; a block already put back is faded. A run
 * of unchanged lines the server folded opens from either end, FOLD_STEP lines at a time, while its text was sent, and
 * its Hide folds it again. `split`: side by side, the version before left and the file now right, a block's removed
 * and added lines face to face (the place of a line one side has alone is hatched on the other). */
const DiffTable = memo(function DiffTable({ rows, path, reverted, current, onRevert, busy, split, onLine, onNumber, onJump, onCopyNotice }: {
  rows: DiffRow[]; path: string; reverted: number[] | 'all'; current?: number; onRevert?: (block: number) => void; busy: boolean
  /** Side by side: the version before on the left, the version after on the right. */
  split: boolean
  /** A click on a line: its number after the changes (none for a removed line). */
  onLine: (line: number | null) => void
  /** The number of a line of the file as it is now pressed, or under the pointer (`press` false): whether it takes a comment. */
  onNumber?: (cell: Element, press: boolean) => boolean
  /** Cmd+click (Ctrl+click) on a line: the file opened in the viewer at that line (a removed line: the file). */
  onJump: (line: number | null) => void
  onCopyNotice: (notice: 'copy' | null) => void
}) {
  // For each run of unchanged lines the server folded (it keeps CONTEXT lines around each change), by its first line in
  // the version before the revision, the lines shown from its start and from its end.
  const [expanded, setExpanded] = useState<Record<number, { top: number; bottom: number }>>({})
  const colours = useMemo(() => rowColours(rows, path), [rows, path])
  const groups = useMemo(() => {
    const groups: { block?: number; start: number; rows: DiffRow[] }[] = []
    rows.forEach((row, i) => {
      const block = row.type === 'skip' ? undefined : row.block
      const last = groups[groups.length - 1]
      if (last && last.block === block) last.rows.push(row)
      else groups.push({ block, start: i, rows: [row] })
    })
    return groups
  }, [rows])
  const drawn = (row: DiffRow, i: number): (Drawn | Fold)[] => {
    const { html, before } = colours[i]
    if (row.type !== 'skip') return [{ key: String(i), type: row.type, old: row.old, now: row.new, html: html[0], before: before?.[0], block: row.block }]
    const total = row.lines?.length ?? 0
    const top = Math.min(expanded[i]?.top ?? 0, total), bottom = Math.min(expanded[i]?.bottom ?? 0, total - top)
    const line = (k: number): Drawn => ({ key: i + ':' + k, type: 'context', old: row.old + k, now: row.new + k, html: html[k], before: before?.[k] })
    const result: (Drawn | Fold)[] = Array.from({ length: top }, (_, k) => line(k))
    if (top) result[0] = { ...(result[0] as Drawn), hide: i }
    const remaining = row.count - top - bottom
    if (remaining > 0) result.push({ key: String(i), type: 'fold', row: i, remaining, top, bottom, text: !!row.lines })
    for (let k = total - bottom; k < total; k++) result.push(k === total - bottom && !top ? { ...line(k), hide: i } : line(k))
    return result
  }
  // A copy gives the lines of one version in order, the folded lines it spans included (when their text was sent).
  const copy = (event: ReactClipboardEvent<HTMLTableElement>) => {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || !selection.rangeCount) return
    const range = selection.getRangeAt(0)
    const version = event.currentTarget.dataset.copy === 'old' ? 'old' : 'new'
    const parts = [...event.currentTarget.querySelectorAll<HTMLElement>(
      `[data-version="${version}"] .diff-code, [data-version="both"] .diff-code, tr[data-fold]`)].filter((part) => range.intersectsNode(part))
    if (!parts.length) return
    event.preventDefault()
    const lines: string[] = []
    for (const part of parts) {
      if (part.dataset.fold !== undefined) {
        const row = rows[Number(part.dataset.fold)]
        if (row?.type !== 'skip' || row.lines?.length !== row.count) {
          onCopyNotice('copy')
          return
        }
        const top = Math.min(expanded[Number(part.dataset.fold)]?.top ?? 0, row.lines.length)
        const bottom = Math.min(expanded[Number(part.dataset.fold)]?.bottom ?? 0, row.lines.length - top)
        for (let k = top; k < row.lines.length - bottom; k++) lines.push(row.lines[k])
        continue
      }
      const piece = document.createRange()
      piece.selectNodeContents(part)
      if (range.compareBoundaryPoints(Range.START_TO_START, piece) > 0) piece.setStart(range.startContainer, range.startOffset)
      if (range.compareBoundaryPoints(Range.END_TO_END, piece) < 0) piece.setEnd(range.endContainer, range.endOffset)
      lines.push(piece.toString())
    }
    onCopyNotice(null)
    event.clipboardData.setData('text/plain', lines.join('\n'))
  }
  const foldRow = (fold: Fold) => {
    const open = (first: number, last: number) => setExpanded((all) => ({ ...all, [fold.row]: { top: fold.top + first, bottom: fold.bottom + last } }))
    const remaining = fold.remaining
    return <tr key={fold.key} className="diff-fold" data-fold={fold.row}><td colSpan={split ? 4 : 3}>{!fold.text ? <span className="muted">{plural(remaining, 'unchanged line')}</span>
      : remaining <= FOLD_STEP ? <button type="button" className="link-btn" onClick={() => open(remaining, 0)}>Show {plural(remaining, 'unchanged line')}</button>
      : <><span className="muted">{plural(remaining, 'unchanged line')}</span>{' · '}
        <button type="button" className="link-btn" onClick={() => open(FOLD_STEP, 0)}>Show the first {FOLD_STEP}</button>{' · '}
        <button type="button" className="link-btn" onClick={() => open(0, FOLD_STEP)}>Show the last {FOLD_STEP}</button></>}</td></tr>
  }
  const hide = (row: number, count: number) => <button type="button" className="btn btn-small diff-block-action" title="Fold these unchanged lines again"
    aria-label={'Hide the ' + plural(count, 'unchanged line') + ' shown here'}
    onClick={() => setExpanded((all) => { const next = { ...all }; delete next[row]; return next })}>
    <span className="diff-hide-mark" aria-hidden="true"><ChevronIcon size={13} /></span><span className="diff-block-action-text">Hide unchanged lines</span></button>
  /** A line's action: its block's Revert on the block's first line, Hide on the first line shown of a folded run. */
  const actionOf = (item: Drawn, first: boolean, action?: ReactNode) => first && action ? action
    : item.hide !== undefined ? hide(item.hide, (expanded[item.hide]?.top ?? 0) + (expanded[item.hide]?.bottom ?? 0)) : undefined
  const unified = (items: (Drawn | Fold)[], action?: ReactNode) => items.map((item, k) => item.type === 'fold' ? foldRow(item)
    : <Line key={item.key} type={item.type} old={item.old} now={item.now} block={item.block} html={item.html} action={actionOf(item, k === 0, action)} />)
  const side = (item: Drawn): Side => ({ type: item.type, number: item.type === 'del' ? item.old : item.now, html: item.html })
  // Side by side, the removed lines of a change face the lines added in their place, in order.
  const sideBySide = (items: (Drawn | Fold)[], action?: ReactNode) => {
    const out: ReactElement[] = []
    let removed: Drawn[] = [], added: Drawn[] = []
    const flush = () => {
      for (let k = 0; k < Math.max(removed.length, added.length); k++) {
        const left = removed[k], right = added[k]
        out.push(<SplitLine key={(right ?? left).key} block={(left ?? right).block} left={left && side(left)} right={right && side(right)}
          action={out.length === 0 ? action : undefined} />)
      }
      removed = []; added = []
    }
    for (const item of items) {
      if (item.type === 'fold') { flush(); out.push(foldRow(item)) }
      else if (item.type === 'del') { if (added.length) flush(); removed.push(item) }
      else if (item.type === 'add') added.push(item)
      else {
        flush()
        out.push(<SplitLine key={item.key} left={{ type: 'context', number: item.old, html: item.before ?? item.html }} right={side(item)}
          action={actionOf(item, out.length === 0, action)} />)
      }
    }
    flush()
    return out
  }
  const clickedLine = (target: EventTarget) => {
    const cell = target as Element
    if (cell.closest('.diff-del, .diff-filler')) return null
    const line = cell.closest<HTMLElement>('tr[data-now]')?.dataset.now
    return line ? Number(line) : null
  }
  return <div className="diff-scroll">
    <table className={'diff-table' + (split ? ' diff-table-split' : '')} onCopy={copy}
      onMouseOver={(event) => {
        const cell = onNumber && event.target instanceof HTMLElement && event.target.closest<HTMLElement>('.diff-now')
        if (!cell) return
        const takes = onNumber(cell, false)
        cell.title = takes ? `Comment on line ${cell.textContent}` : ''
        cell.classList.toggle('diff-commented', takes)
      }}
      onMouseDown={(event) => {
        if (!event.button && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && onNumber?.(event.target as Element, true)) { event.preventDefault(); return }
        pickVersion(event)
        onLine(clickedLine(event.target))
      }}
      onClick={(event) => {
        if (!(event.metaKey || event.ctrlKey) || (event.target as Element).closest('button')) return
        onJump(clickedLine(event.target))
      }}>
      {split ? <>
        <colgroup><col className="diff-col-number" /><col /><col className="diff-col-number" /><col /></colgroup>
        <thead className="sr-only"><tr><th>Line before</th><th>Text before</th><th>Line after</th><th>Text after</th></tr></thead>
      </> : <thead className="sr-only"><tr><th>Line before</th><th>Line after</th><th>Text</th></tr></thead>}
      {groups.map((group) => {
        const items = group.rows.flatMap((row, k) => drawn(row, group.start + k))
        if (group.block === undefined) return <tbody key={group.start} className={items.some((item) => item.type !== 'fold' && item.hide !== undefined) ? 'diff-revealed' : undefined}>{split ? sideBySide(items) : unified(items)}</tbody>
        const back = reverted === 'all' || reverted.includes(group.block)
        const block = group.block
        const added = group.rows.flatMap((row) => row.type === 'add' && row.new !== null ? [row.new] : [])
        const removed = group.rows.flatMap((row) => row.type === 'del' && row.old !== null ? [row.old] : [])
        const action = back ? <span className="diff-block-action diff-block-tag" tabIndex={-1} data-block={block}>Reverted</span>
          : onRevert && <button type="button" className="btn btn-small diff-block-action" disabled={busy}
              aria-label={added.length ? 'Revert the change at ' + lineSpan(added) : 'Put back the removed ' + lineSpan(removed)}
              title="Put this change back as it was before, and keep the others" onClick={() => onRevert(block)}>
              <UndoIcon size={13} /><span className="diff-block-action-text">Revert this change</span></button>
        return <tbody key={group.start} className={'diff-block' + (back ? ' diff-block-reverted' : '') + (block === current ? ' diff-block-current' : '')}>
          {split ? sideBySide(items, action) : unified(items, action)}
        </tbody>
      })}
    </table>
  </div>
})
