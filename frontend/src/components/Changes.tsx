// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { api, ApiError, REVISION_CHANGED, type Chat, type DiffRow, type Revision, type TranscriptItem } from '../api'
import { ago, plural } from '../format'
import { colouredLines, languageOf, withMarks } from '../highlight'
import { closeFile, openFile, openResult } from '../router'
import { canRevert } from '../revisions'
import { useApp, useTick } from '../store'
import { ViewerHead, ViewerPanel } from '../views/FileView'
import { MAX_COLOURED } from './CodeEditor'
import { ErrorNote, Loading, Modal } from './common'
import { ChevronIcon, UndoIcon } from './Icons'
import { DocumentActions } from './JobDownloads'
import { Markdown } from './Markdown'
import './CodeEditor.css'
import './Changes.css'

/** The id of a revision's changes among the conversation's results (outputs.ts). */
export const changesId = (revision: string) => 'changes:' + revision

/** For each Revise card whose file the conversation wrote again later, the latest revision of it (revisions.ts
 * laterRevisions), provided by the conversation's view. */
export const LaterRevisions = createContext<Map<string, string>>(new Map())

/** The live file and the exact saved changes, including revisions saved before prose diffs were available. A card
 * whose file was written again later in the conversation says so instead: only the latest change to a file keeps its
 * versions. */
export function RevisionActions({ outputs }: { outputs: NonNullable<TranscriptItem['outputs']> }) {
  const later = useContext(LaterRevisions).get(outputs.revision || '')
  return <>
    <DocumentActions outputs={outputs} lead={outputs.revision && later === undefined && <button type="button"
      className="btn btn-small btn-primary" onClick={() => openResult(changesId(outputs.revision!))}>View changes</button>} />
    {later !== undefined ? <span className="muted small revision-later">Modified again later in this conversation
      {later && <>{': '}<button type="button" className="link-btn" onClick={() => openResult(changesId(later))}>see the latest changes</button></>}</span>
      : outputs.reverted && <span className="muted small revision-reverted">Reverted {ago(outputs.reverted)}</span>}
  </>
}

/** What the diff compares, and where the file stands when it is no longer as the revision left it. */
function stateNote(revision: Revision): ReactNode {
  if (revision.current === 'missing') return <p className="changes-state">The file is no longer in the folder: the changes are shown as the revision saved them.</p>
  if (revision.reverted && revision.current === 'before') return <p className="changes-state">These changes were reverted {ago(revision.reverted)}: they are shown faded, as the revision saved them.</p>
  if (revision.current === 'before') return <p className="changes-state">The file is back to its version before these changes: they are shown faded, as the revision saved them.</p>
  return <p className="changes-state changes-scope">The file before this revision, compared with the file as it is now
    {revision.current === 'changed' ? ': the edits made to it since, yours included, are among the changes.' : '.'}</p>
}

const NONE: number[] = []

/**
 * The changes a Revise worker made to a file, in the viewer beside the conversation: the account of the changes, then
 * the document, removed lines struck in red and added ones in green, with marks beside the scroll bar where the
 * changes are and, in the header, the steps from one change to the next. Right after the turn that made them, Revert
 * all puts the file back (it asks first), and each changed block has its own Revert.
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
  const load = useCallback(async () => {
    const mine = ++request.current
    try {
      const value = await api.revision(chat.id, revision)
      if (mine !== request.current) return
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
  const [conflict, setConflict] = useState(false)
  const refocus = useRef<number | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const path = data?.path || item?.outputs?.document || ''
  const name = path.split('/').pop() || 'the file'
  const revertable = data && !data.reverted && data.current !== 'missing' && data.current !== 'before' && canRevert(chat, card)
  const changed = conflict || data?.current === 'changed'
  const revertAll = async () => {
    setBusy(true); setFailure(''); setNote('')
    try {
      await api.revertRevision(chat.id, revision, changed)
      setAsking(false)
      await load()
    } catch (reason) {
      // Busy conversations are refused with 409 too: only a file changed since is asked again.
      if (!changed && reason instanceof ApiError && reason.status === 409 && reason.message.includes(REVISION_CHANGED)) setConflict(true)
      else setFailure((reason as Error).message)
    } finally { setBusy(false) }
  }
  // A block put back is an edit of the file like the user's own: the diff read again no longer has it. A file changed
  // since the diff was read is refused, and the diff is read again.
  const digest = data?.digest
  const revertBlock = useCallback(async (block: number) => {
    setBusy(true); setFailure(''); setNote('')
    try {
      const result = await api.revertRevision(chat.id, revision, false, block, digest)
      setNote(result.note || '')
      refocus.current = block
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
    {blocks.length > 0 && <><span className="changes-nav" role="group" aria-label="Go to a change">
      <button type="button" className="icon-btn changes-nav-up" aria-label="Previous change" title="Previous change"
        disabled={at <= 0} onClick={() => go(at - 1)}><ChevronIcon size={15} /></button>
      <button type="button" className="icon-btn changes-nav-down" aria-label="Next change" title="Next change"
        disabled={at >= blocks.length - 1} onClick={() => go(at + 1)}><ChevronIcon size={15} /></button>
    </span>{' '}<span role="status">{at < 0 ? plural(blocks.length, 'change') : `Change ${at + 1} of ${blocks.length}`}</span>{' · '}</>}
    <span className="changes-added">+{data.added}</span> <span className="changes-removed">−{data.removed}</span>
    {' · '}{plural(data.added + data.removed, 'line')} changed · {ago(data.created)}</> : ''
  return <ViewerPanel label={'Changes to ' + name}>
    <ViewerHead name={'Changes to ' + name} title={path} meta={meta} onClose={closeFile} tools={<>
      {data && data.current !== 'missing' && <button type="button" className="btn btn-quiet btn-small"
        onClick={() => openFile(folder + data.path)}>View file</button>}
      {revertable && <button type="button" className="btn btn-small" disabled={busy}
        onClick={() => { setFailure(''); setConflict(false); setAsking(true) }}
        title="Put the file back as it was before all these changes">Revert all</button>}
    </>} />
    <div className="changes-body">
      <div ref={scroller} className="file-view changes-view" tabIndex={0} role="region" aria-label="The document with its changes">
        <ErrorNote>{error || (!asking && failure)}</ErrorNote>
        {note && <p className="changes-state">{note}</p>}
        {!data && !error && <Loading />}
        {data && <>
          {stateNote(data)}
          {/* The reply beside this panel already says it; here the changes themselves come first. */}
          {data.summary && (data.diff && data.rows
            ? <details className="work-fold changes-summary"><summary>What changed, in words</summary><Markdown>{data.summary}</Markdown></details>
            : <section className="changes-summary" aria-label="What changed"><Markdown>{data.summary}</Markdown></section>)}
          {data.diff && data.rows && <DiffTable rows={data.rows} path={data.path} reverted={back} current={blocks[at]}
            onRevert={revertable && data.compared === 'now' && data.digest ? revertBlock : undefined} busy={busy} />}
          {data.truncated && <p className="muted small">The document stops here: it is too long to show in full.</p>}
        </>}
      </div>
      {data?.diff && data.rows && <OverviewRuler scroller={scroller} rows={data.rows} reverted={back} />}
    </div>
    {asking && <Modal title="Revert these changes?" icon={<UndoIcon />} tone="danger" onClose={busy ? undefined : () => setAsking(false)}>
      <p><strong>{name}</strong> is put back as it was before these changes.</p>
      {changed && <p>The file was changed after these changes were made, and those edits are among the changes shown: reverting also discards them.</p>}
      <ErrorNote>{failure}</ErrorNote>
      <div className="modal-actions">
        <button type="button" className="btn" disabled={busy} onClick={() => setAsking(false)}>Cancel</button>
        <button type="button" className="btn btn-delete" disabled={busy} onClick={() => void revertAll()}>
          <UndoIcon size={16} /> {busy ? 'Reverting…' : changed ? 'Revert and discard later changes' : 'Revert all'}
        </button>
      </div>
    </Modal>}
  </ViewerPanel>
}

type Mark = { block: number; top: number; height: number; kind: 'add' | 'del' | 'both' }

/** Beside the scroll bar, a mark where each changed block is (green added, red removed, both for a replacement), at its
 * place in the whole panel, and a box for the part on screen. It works as a scroll bar: a click anywhere on it brings
 * that point of the document to the middle of the panel, and dragging along it scrolls. The header's arrows do the
 * same from the keyboard. */
const OverviewRuler = memo(function OverviewRuler({ scroller, rows, reverted }: { scroller: RefObject<HTMLDivElement | null>; rows: DiffRow[]; reverted: number[] | 'all' }) {
  const [marks, setMarks] = useState<Mark[]>([])
  const [view, setView] = useState({ top: 0, height: 1 })
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box) return
    const measure = () => {
      const total = box.scrollHeight
      if (!total) return
      const origin = box.getBoundingClientRect().top - box.scrollTop
      const found = new Map<number, { top: number; bottom: number; add: boolean; del: boolean }>()
      box.querySelectorAll<HTMLElement>('tr[data-block]').forEach((row) => {
        const block = Number(row.dataset.block)
        const rect = row.getBoundingClientRect()
        const mark = found.get(block) || { top: rect.top - origin, bottom: rect.bottom - origin, add: false, del: false }
        mark.top = Math.min(mark.top, rect.top - origin)
        mark.bottom = Math.max(mark.bottom, rect.bottom - origin)
        if (row.classList.contains('diff-add')) mark.add = true
        else mark.del = true
        found.set(block, mark)
      })
      setMarks([...found].map(([block, mark]) => ({ block, top: Math.min(1, Math.max(0, mark.top / total)), height: (mark.bottom - mark.top) / total,
        kind: mark.add && mark.del ? 'both' : mark.add ? 'add' : 'del' })))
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
  }, [scroller, rows, reverted])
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
  const at: number[] = []  // for each row, its line in `before` (a removed line) or in `after` (the others)
  for (const row of rows) {
    if (row.type === 'del') { at.push(before.length); before.push(row.text) }
    else if (row.type === 'add') { at.push(after.length); after.push(row.text) }
    else {
      at.push(after.length)
      const lines = row.type === 'skip' ? row.lines ?? [''] : [row.text]
      for (const line of lines) { before.push(line); after.push(line) }
    }
  }
  const earlier = before.join('\n'), later = after.join('\n')
  const language = Math.max(earlier.length, later.length) > MAX_COLOURED ? null : languageOf(path)
  const old = colouredLines(earlier, language), now = colouredLines(later, language)
  return rows.map((row, i) => {
    if (row.type === 'skip') return row.lines ? now.slice(at[i], at[i] + row.lines.length) : []
    const html = (row.type === 'del' ? old : now)[at[i]] ?? ''
    return [row.spans?.length ? withMarks(html, row.spans, 'diff-word') : html]
  })
}

const Line = memo(function Line({ type, old, now, block, html, action }: {
  type: 'context' | 'del' | 'add'; old: number | null; now: number | null; block?: number; html: string; action?: ReactNode
}) {
  return <tr className={'diff-line diff-' + type} data-block={block}>
    <td className="diff-number">{old ?? ''}</td>
    <td className="diff-number">{now ?? ''}</td>
    <td className="diff-text"><span className="diff-sign" aria-hidden="true">{SIGN[type]}</span>
      {SAID[type] && <span className="sr-only">{SAID[type]}</span>}
      <span className="diff-code" dangerouslySetInnerHTML={{ __html: html }} />{action}</td>
  </tr>
})

/** "lines 12–14" or "line 12", for the name of a block's Revert. */
const lineSpan = (numbers: number[]) => numbers.length > 1 ? `lines ${numbers[0]}–${numbers[numbers.length - 1]}` : `line ${numbers[0]}`

/** The document with its changes: unchanged lines, then each changed block (its removed and added lines) as one group,
 * whose Revert appears on hover or focus while the changes can be reverted; a block already put back is faded. A run
 * of unchanged lines the server folded opens from either end, FOLD_STEP lines at a time, while its text was sent. */
const DiffTable = memo(function DiffTable({ rows, path, reverted, current, onRevert, busy }: {
  rows: DiffRow[]; path: string; reverted: number[] | 'all'; current?: number; onRevert?: (block: number) => void; busy: boolean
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
  /** Unchanged rows, in tbody elements: a run of folded lines partly or wholly shown is its own, with Hide (in the
   * design of a change's Revert) on its first line, to fold it again. */
  const plain = (group: { start: number; rows: DiffRow[] }) => {
    const out: ReactNode[] = []
    let pending: ReactNode[] = []
    const flush = () => { if (pending.length) out.push(<tbody key={group.start + ':' + out.length}>{pending}</tbody>); pending = [] }
    group.rows.forEach((row, k) => {
      const i = group.start + k
      if (row.type !== 'skip') { pending.push(<Line key={i} type={row.type} old={row.old} now={row.new} html={colours[i][0]} />); return }
      const total = row.lines?.length ?? 0
      const shown = expanded[row.old]
      const top = Math.min(shown?.top ?? 0, total), bottom = Math.min(shown?.bottom ?? 0, total - top)
      const remaining = row.count - top - bottom
      const open = (first: number, last: number) => setExpanded((all) => ({ ...all, [row.old]: { top: top + first, bottom: bottom + last } }))
      const fold = remaining > 0 && <tr key={i} className="diff-fold"><td colSpan={3}>{!row.lines ? <span className="muted">{plural(remaining, 'unchanged line')}</span>
        : remaining <= FOLD_STEP ? <button type="button" className="link-btn" onClick={() => open(remaining, 0)}>Show {plural(remaining, 'unchanged line')}</button>
        : <><span className="muted">{plural(remaining, 'unchanged line')}</span>{' · '}
          <button type="button" className="link-btn" onClick={() => open(FOLD_STEP, 0)}>Show the first {FOLD_STEP}</button>{' · '}
          <button type="button" className="link-btn" onClick={() => open(0, FOLD_STEP)}>Show the last {FOLD_STEP}</button></>}</td></tr>
      if (!top && !bottom) { pending.push(fold); return }
      flush()
      const hide = <button type="button" className="btn btn-small diff-block-action" title="Fold these unchanged lines again"
        aria-label={'Hide the ' + plural(top + bottom, 'unchanged line') + ' shown here'}
        onClick={() => setExpanded((all) => { const next = { ...all }; delete next[row.old]; return next })}>
        <span className="diff-hide-mark" aria-hidden="true"><ChevronIcon size={13} /></span><span className="diff-block-action-text">Hide unchanged lines</span></button>
      const line = (n: number, first: boolean) => <Line key={i + ':' + n} type="context" old={row.old + n} now={row.new + n}
        html={colours[i][n] ?? ''} action={first ? hide : undefined} />
      out.push(<tbody key={'shown:' + row.old} className="diff-revealed">
        {Array.from({ length: top }, (_, n) => line(n, n === 0))}
        {fold}
        {Array.from({ length: bottom }, (_, n) => line(total - bottom + n, !top && n === 0))}
      </tbody>)
    })
    flush()
    return out
  }
  return <div className="diff-scroll">
    <table className="diff-table">
      <thead className="sr-only"><tr><th>Line before</th><th>Line after</th><th>Text</th></tr></thead>
      {groups.map((group) => {
        if (group.block === undefined) return plain(group)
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
          {group.rows.map((row, k) => row.type === 'skip' ? null
            : <Line key={k} type={row.type} old={row.old} now={row.new} block={row.block} html={colours[group.start + k][0]} action={k === 0 ? action : undefined} />)}
        </tbody>
      })}
    </table>
  </div>
})
