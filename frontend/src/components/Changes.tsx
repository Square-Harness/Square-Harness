// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { api, type Chat, type DiffRow, type Revision, type TranscriptItem } from '../api'
import { ago, plural } from '../format'
import { colouredLines, languageOf, withMarks } from '../highlight'
import { closeFile, openFile, openResult } from '../router'
import { canRevert, revertRevision } from '../revisions'
import { useApp } from '../store'
import { ViewerHead, ViewerPanel } from '../views/FileView'
import { ErrorNote, Loading, useLoad } from './common'
import { DocumentActions } from './JobDownloads'
import { Markdown } from './Markdown'
import './CodeEditor.css'
import './Changes.css'

/** The id of a revision's changes among the conversation's results (outputs.ts). */
export const changesId = (revision: string) => 'changes:' + revision

/**
 * A file a Revise worker changed, in its box: View and Download (and the PDF of a LaTeX file) as for a document;
 * View changes for a file whose changes are shown line by line (code, LaTeX, data), where they can be reverted;
 * Revert in the box itself for a note, whose changes are only listed. Revert is offered right after the turn.
 */
export function RevisionActions({ chatId, outputs, revertable }: {
  chatId?: string; outputs: NonNullable<TranscriptItem['outputs']>; revertable: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const revision = outputs.revision
  if (!revision || !outputs.document) return <DocumentActions outputs={outputs} />
  const revert = async () => {
    if (!chatId) return
    setBusy(true); setError('')
    try { await revertRevision(chatId, revision, outputs.document!) } catch (reason) { setError((reason as Error).message) }
    finally { setBusy(false) }
  }
  return <>
    <DocumentActions outputs={outputs} />
    {outputs.diff
      ? <button type="button" className="btn btn-small" onClick={() => openResult(changesId(revision))}>View changes</button>
      : revertable && chatId && <button type="button" className="btn btn-small" disabled={busy} onClick={() => void revert()}
          title="Put the file back as it was before these changes">Revert</button>}
    {outputs.reverted && <span className="muted small revision-reverted">Reverted {ago(outputs.reverted)}</span>}
    <ErrorNote>{error}</ErrorNote>
  </>
}

/** Where the file stands now, when it is no longer as the revision left it. */
function stateNote(revision: Revision): ReactNode {
  if (revision.reverted) return <p className="changes-state">These changes were reverted {ago(revision.reverted)}: the file is back to its version before them.</p>
  if (revision.current === 'missing') return <p className="changes-state">The file is no longer in the folder.</p>
  if (revision.current === 'changed') return <p className="changes-state">The file was changed after these changes were made: they are shown as the revision saved them.</p>
  if (revision.current === 'before') return <p className="changes-state">The file is back to its version before these changes.</p>
  const back = revision.reverted_blocks?.length || 0
  if (back) return <p className="changes-state">{back === 1 ? 'One change was' : `${back} changes were`} reverted: {back === 1 ? 'it is' : 'they are'} shown faded below.</p>
  return null
}

/**
 * The changes a Revise worker made to a file, in the viewer beside the conversation: the account of the changes, then
 * (for code, LaTeX and data) the whole document, removed lines struck in red and added ones in green, with marks
 * beside the scroll bar where the changes are. Right after the turn that made them, Revert puts the file back, and
 * each changed block has its own Revert on hover.
 */
export function ChangesPanel({ chat, revision, card }: { chat: Chat; revision: string; card: number | null }) {
  const item = card != null ? chat.transcript[card] : undefined
  const reverted = item?.outputs?.reverted || ''
  const [version, setVersion] = useState(0)
  const { data, error } = useLoad(() => api.revision(chat.id, revision), [chat.id, revision, reverted, version])
  const status = useApp().status
  const folder = status?.workspace_path ? status.workspace_path + '/' : ''
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [note, setNote] = useState('')
  const scroller = useRef<HTMLDivElement>(null)
  const path = data?.path || item?.outputs?.document || ''
  const name = path.split('/').pop() || 'the file'
  const revertable = canRevert(chat, card) && !data?.reverted
  const revert = async () => {
    setBusy(true); setFailure(''); setNote('')
    try { await revertRevision(chat.id, revision, path) } catch (reason) { setFailure((reason as Error).message) }
    finally { setBusy(false) }
  }
  const revertBlock = async (block: number) => {
    setBusy(true); setFailure(''); setNote('')
    try {
      const result = await api.revertRevision(chat.id, revision, false, block)
      setNote(result.note || '')
      setVersion((n) => n + 1)
    } catch (reason) { setFailure((reason as Error).message) }
    finally { setBusy(false) }
  }
  const back = data?.reverted ? 'all' : data?.reverted_blocks || []
  const meta = data ? <><span className="changes-added">+{data.added}</span> <span className="changes-removed">−{data.removed}</span>
    {' · '}{plural(data.added + data.removed, 'line')} changed · {ago(data.created)}</> : ''
  return <ViewerPanel label={'Changes to ' + name}>
    <ViewerHead name={'Changes to ' + name} title={path} meta={meta} onClose={closeFile} tools={<>
      {data && data.current !== 'missing' && <button type="button" className="btn btn-quiet btn-small"
        onClick={() => openFile(folder + data.path)}>View file</button>}
      {revertable && <button type="button" className="btn btn-small" disabled={busy} onClick={() => void revert()}
        title="Put the file back as it was before all these changes">Revert all</button>}
    </>} />
    <div className="changes-body">
      <div ref={scroller} className="file-view changes-view">
        <ErrorNote>{error || failure}</ErrorNote>
        {note && <p className="changes-state">{note}</p>}
        {!data && !error && <Loading />}
        {data && <>
          {stateNote(data)}
          {data.summary && <section className="changes-summary" aria-label="What changed"><Markdown>{data.summary}</Markdown></section>}
          {data.diff && data.rows && <DiffTable rows={data.rows} path={data.path} reverted={back}
            onRevert={revertable && data.current === 'after' ? (block) => void revertBlock(block) : undefined} busy={busy} />}
          {data.truncated && <p className="muted small">The document stops here: it is too long to show in full.</p>}
        </>}
      </div>
      {data?.diff && data.rows && <OverviewRuler scroller={scroller} rows={data.rows} reverted={back} />}
    </div>
  </ViewerPanel>
}

type Mark = { block: number; top: number; height: number; kind: 'add' | 'del' | 'both' }

/** Beside the scroll bar, a mark where each changed block is (green added, red removed, both for a replacement), at its
 * place in the whole panel, and a box for the part on screen. It works as a scroll bar: a click anywhere on it brings
 * that point of the document to the middle of the panel, and dragging along it scrolls. */
function OverviewRuler({ scroller, rows, reverted }: { scroller: RefObject<HTMLDivElement | null>; rows: DiffRow[]; reverted: number[] | 'all' }) {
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
    const resized = () => { measure(); visible() }
    resized()
    const observer = new ResizeObserver(resized)
    observer.observe(box)
    for (const child of Array.from(box.children)) observer.observe(child)
    box.addEventListener('scroll', visible, { passive: true })
    return () => { observer.disconnect(); box.removeEventListener('scroll', visible) }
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
}

const SIGN = { context: ' ', del: '−', add: '+' } as const
const SAID = { context: '', del: 'Removed: ', add: 'Added: ' } as const

/**
 * The coloured HTML of every row, in the file's syntax colours: the version before (unchanged and removed lines) and
 * the version after (unchanged and added lines) are each coloured as a whole, so that a comment or an environment
 * spanning lines keeps its colour, then cut into lines; a modified line's changed words are marked. Folded lines take
 * their place too; when their text was not sent, blank lines stand in for them.
 */
function rowColours(rows: DiffRow[], path: string) {
  const before: string[] = [], after: string[] = []
  const at: number[] = []  // for each row, its line in `before` (a removed line) or in `after` (the others)
  for (const row of rows) {
    if (row.type === 'del') { at.push(before.length); before.push(row.text) }
    else if (row.type === 'add') { at.push(after.length); after.push(row.text) }
    else {
      at.push(after.length)
      const lines = row.type === 'skip' ? row.lines ?? Array<string>(row.count).fill('') : [row.text]
      before.push(...lines); after.push(...lines)
    }
  }
  const language = languageOf(path)
  const old = colouredLines(before.join('\n'), language), now = colouredLines(after.join('\n'), language)
  return rows.map((row, i) => {
    if (row.type === 'skip') return now.slice(at[i], at[i] + row.count)
    const html = (row.type === 'del' ? old : now)[at[i]] ?? ''
    return [row.spans?.length ? withMarks(html, row.spans, 'diff-word') : html]
  })
}

function Line({ row, html, action }: { row: Exclude<DiffRow, { type: 'skip' }>; html: string; action?: ReactNode }) {
  return <tr className={'diff-line diff-' + row.type} data-block={row.block}>
    <td className="diff-number">{row.old ?? ''}</td>
    <td className="diff-number">{row.new ?? ''}</td>
    <td className="diff-text"><span className="diff-sign" aria-hidden="true">{SIGN[row.type]}</span>
      {SAID[row.type] && <span className="sr-only">{SAID[row.type]}</span>}
      <span className="diff-code" dangerouslySetInnerHTML={{ __html: html }} />{action}</td>
  </tr>
}

/** The document with its changes: unchanged lines, then each changed block (its removed and added lines) as one group,
 * whose Revert appears on hover while the changes can be reverted; a block already put back is faded. */
function DiffTable({ rows, path, reverted, onRevert, busy }: {
  rows: DiffRow[]; path: string; reverted: number[] | 'all'; onRevert?: (block: number) => void; busy: boolean
}) {
  const [unfolded, setUnfolded] = useState<Set<number>>(new Set())
  const colours = useMemo(() => rowColours(rows, path), [rows, path])
  const groups: { block?: number; start: number; rows: DiffRow[] }[] = []
  rows.forEach((row, i) => {
    const block = row.type === 'skip' ? undefined : row.block
    const last = groups[groups.length - 1]
    if (last && last.block === block) last.rows.push(row)
    else groups.push({ block, start: i, rows: [row] })
  })
  const plain = (row: DiffRow, i: number) => {
    if (row.type !== 'skip') return [<Line key={i} row={row} html={colours[i][0]} />]
    if (unfolded.has(i) && row.lines) return row.lines.map((text, k) =>
      <Line key={i + ':' + k} row={{ type: 'context', old: row.old + k, new: row.new + k, text }} html={colours[i][k] ?? ''} />)
    return [<tr key={i} className="diff-fold"><td colSpan={3}>{row.lines
      ? <button type="button" className="link-btn" onClick={() => setUnfolded(open => new Set(open).add(i))}>
          Show {plural(row.count, 'unchanged line')}</button>
      : <span className="muted">{plural(row.count, 'unchanged line')}</span>}</td></tr>]
  }
  return <div className="diff-scroll">
    <table className="diff-table">
      <thead className="sr-only"><tr><th>Line before</th><th>Line after</th><th>Text</th></tr></thead>
      {groups.map((group) => {
        if (group.block === undefined) return <tbody key={group.start}>{group.rows.flatMap((row, k) => plain(row, group.start + k))}</tbody>
        const back = reverted === 'all' || reverted.includes(group.block)
        const block = group.block
        const action = back ? <span className="diff-block-action diff-block-tag">Reverted</span>
          : onRevert && <button type="button" className="btn btn-small diff-block-action" disabled={busy}
              title="Put this change back as it was before, and keep the others" onClick={() => onRevert(block)}>Revert this change</button>
        return <tbody key={group.start} className={'diff-block' + (back ? ' diff-block-reverted' : '')}>
          {group.rows.map((row, k) => row.type === 'skip' ? null
            : <Line key={k} row={row} html={colours[group.start + k][0]} action={k === 0 ? action : undefined} />)}
        </tbody>
      })}
    </table>
  </div>
}
