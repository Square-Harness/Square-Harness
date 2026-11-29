// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useState, type ReactNode } from 'react'
import { api, type Chat, type DiffRow, type Revision, type TranscriptItem } from '../api'
import { ago, plural } from '../format'
import { closeFile, openFile, openResult } from '../router'
import { canRevert, revertRevision } from '../revisions'
import { useApp } from '../store'
import { ViewerHead, ViewerPanel } from '../views/FileView'
import { ErrorNote, Loading, useLoad } from './common'
import { DocumentActions } from './JobDownloads'
import { Markdown } from './Markdown'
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
  return null
}

/**
 * The changes a Revise worker made to a file, in the viewer beside the conversation: the list of changes, then
 * (for code, LaTeX and data) the diff, line by line as in a code review, with the changed words marked and the
 * unchanged runs folded. Right after the turn that made them, Revert puts the file back.
 */
export function ChangesPanel({ chat, revision, card }: { chat: Chat; revision: string; card: number | null }) {
  const item = card != null ? chat.transcript[card] : undefined
  const reverted = item?.outputs?.reverted || ''
  const { data, error } = useLoad(() => api.revision(chat.id, revision), [chat.id, revision, reverted])
  const status = useApp().status
  const folder = status?.workspace_path ? status.workspace_path + '/' : ''
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const path = data?.path || item?.outputs?.document || ''
  const name = path.split('/').pop() || 'the file'
  const revertable = canRevert(chat, card) && !data?.reverted
  const revert = async () => {
    setBusy(true); setFailure('')
    try { await revertRevision(chat.id, revision, path) } catch (reason) { setFailure((reason as Error).message) }
    finally { setBusy(false) }
  }
  const meta = data ? <><span className="changes-added">+{data.added}</span> <span className="changes-removed">−{data.removed}</span>
    {' · '}{plural(data.added + data.removed, 'line')} changed · {ago(data.created)}</> : ''
  return <ViewerPanel label={'Changes to ' + name}>
    <ViewerHead name={'Changes to ' + name} title={path} meta={meta} onClose={closeFile} tools={<>
      {data && data.current !== 'missing' && <button type="button" className="btn btn-quiet btn-small"
        onClick={() => openFile(folder + data.path)}>View file</button>}
      {revertable && <button type="button" className="btn btn-small" disabled={busy} onClick={() => void revert()}
        title="Put the file back as it was before these changes">Revert</button>}
    </>} />
    <div className="file-view changes-view">
      <ErrorNote>{error || failure}</ErrorNote>
      {!data && !error && <Loading />}
      {data && <>
        {stateNote(data)}
        {data.summary && <section className="changes-summary" aria-label="List of changes"><Markdown>{data.summary}</Markdown></section>}
        {data.diff && data.rows && <DiffTable rows={data.rows} />}
        {data.truncated && <p className="muted small">The diff stops here: the changes are too long to show in full.</p>}
      </>}
    </div>
  </ViewerPanel>
}

const SIGN = { context: ' ', del: '−', add: '+' } as const
const SAID = { context: '', del: 'Removed: ', add: 'Added: ' } as const

/** A line's text with its changed words marked. */
function marked(text: string, spans?: [number, number][]) {
  if (!spans?.length) return text
  const parts: ReactNode[] = []
  let at = 0
  spans.forEach(([start, end], i) => {
    if (start > at) parts.push(text.slice(at, start))
    parts.push(<mark key={i} className="diff-word">{text.slice(start, end)}</mark>)
    at = end
  })
  if (at < text.length) parts.push(text.slice(at))
  return parts
}

function Line({ row }: { row: Exclude<DiffRow, { type: 'skip' }> }) {
  return <tr className={'diff-line diff-' + row.type}>
    <td className="diff-number">{row.old ?? ''}</td>
    <td className="diff-number">{row.new ?? ''}</td>
    <td className="diff-text"><span className="diff-sign" aria-hidden="true">{SIGN[row.type]}</span>
      {SAID[row.type] && <span className="sr-only">{SAID[row.type]}</span>}{marked(row.text, row.spans)}</td>
  </tr>
}

function DiffTable({ rows }: { rows: DiffRow[] }) {
  const [unfolded, setUnfolded] = useState<Set<number>>(new Set())
  return <div className="diff-scroll">
    <table className="diff-table">
      <thead className="sr-only"><tr><th>Line before</th><th>Line after</th><th>Text</th></tr></thead>
      <tbody>{rows.flatMap((row, i) => {
        if (row.type !== 'skip') return [<Line key={i} row={row} />]
        if (unfolded.has(i) && row.lines) return row.lines.map((text, k) =>
          <Line key={i + ':' + k} row={{ type: 'context', old: row.old + k, new: row.new + k, text }} />)
        return [<tr key={i} className="diff-fold"><td colSpan={3}>{row.lines
          ? <button type="button" className="link-btn" onClick={() => setUnfolded(open => new Set(open).add(i))}>
              Show {plural(row.count, 'unchanged line')}</button>
          : <span className="muted">{plural(row.count, 'unchanged line')}</span>}</td></tr>]
      })}</tbody>
    </table>
  </div>
}
