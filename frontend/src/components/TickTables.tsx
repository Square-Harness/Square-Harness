// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Actionable tables in a typo check's report end with a column of boxes (☐, mathagent/typocheck.py TICK). In a
// conversation they become tickboxes: one per row, and one in the header that ticks or unticks all those not sent yet. The
// ticked rows are sent as one message asking to apply exactly those corrections to the manuscript, and nothing else.
// The check's own page has them too, beside its conversation; where nothing can be sent the column is left out. Only a
// text that Markdown is told is a typo check's report (`ticks`) is read this way: any other table keeps its ☐, which is
// a character anyone may type in a checklist.
// The state lives in a context, not in the typeset tree, which Markdown keeps and reuses (typesetOnce).
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { askedCorrections, correctionKey, tickedMessage, type TickRows } from '../tickTables'
import type { TranscriptItem } from '../api'

export { rehypeTickTables } from '../tickTables'

type Ticks = { rows: TickRows; ticked: Set<string>; asked: Map<string, 'sent' | 'reverted'>; set: (ids: string[], on: boolean) => void }
const TickContext = createContext<Ticks | null>(null)

/** The ticks of a conversation, by the corrections they name: the reply that brings a check's report and the check's own
 * page show the same corrections, and one set of ticks. `asked`: those a message already asked for (askedCorrections). */
type Shared = { ticked: Set<string>; setTicked: (change: (now: Set<string>) => Set<string>) => void; asked: Map<string, 'sent' | 'reverted'>; sendable: boolean }
const SharedTicks = createContext<Shared | null>(null)

/** `transcript`: this conversation's. `sendable`: a message can go now. */
export function ConversationTicks({ transcript, sendable, children }: { transcript?: TranscriptItem[]; sendable: boolean; children: ReactNode }) {
  const [ticked, setTicked] = useState<Set<string>>(() => new Set())
  const asked = useMemo(() => askedCorrections(transcript || []), [transcript])
  const value = useMemo<Shared>(() => ({ ticked, setTicked, asked, sendable }), [ticked, asked, sendable])
  return <SharedTicks.Provider value={value}>{children}</SharedTicks.Provider>
}

/** The box of one row; nothing where nothing can be sent (the column is then left out); an empty cell for a row of a
 * tick table that is no correction of the check (the Assistant changed it), so that the table keeps its shape. */
export function TickCell({ id }: { id: string }) {
  const ticks = useContext(TickContext)
  if (!ticks) return null
  if (!ticks.rows[id]) return <td className="tick-cell" />
  const on = ticks.ticked.has(id), asked = ticks.asked.get(id)
  return <td className="tick-cell">
    <input type="checkbox" className="task-box" checked={on} aria-label={(asked === 'sent' ? 'Already sent. ' : asked ? 'Sent, then reverted. ' : '') + (on ? 'Ticked: untick this row' : 'Tick this row to send it')}
      onChange={(event) => ticks.set([id], event.target.checked)} />
    {asked && <span className="tick-sent" aria-hidden="true">{asked}</span>}
  </td>
}

/** The header box: ticks or unticks every row of its table still to be sent; half ticked when some row is not. */
export function TickAllCell({ rows: list }: { rows: string }) {
  const ticks = useContext(TickContext)
  const all_ = useMemo(() => JSON.parse(list) as string[], [list])
  // The rows of the table that are corrections of the check. The header box ticks those not sent yet, or reverted since.
  const own = useMemo(() => all_.filter(id => !!ticks?.rows[id]), [all_, ticks?.rows])
  const items = useMemo(() => {
    const left = own.filter(id => ticks?.asked.get(id) !== 'sent')
    return left.length ? left : own
  }, [own, ticks?.asked])
  const box = useRef<HTMLInputElement>(null)
  const count = ticks ? items.filter(id => ticks.ticked.has(id)).length : 0
  const some = !!ticks && own.some(id => ticks.ticked.has(id)) && !own.every(id => ticks.ticked.has(id))
  useEffect(() => { if (box.current) box.current.indeterminate = some }, [some])
  if (!ticks) return null
  if (!items.length) return <th className="tick-cell" />
  const all = count === items.length && count > 0
  return <th className="tick-cell">
    <span className="tick-name">Apply</span>
    <input ref={box} type="checkbox" className="task-box" checked={all} title={all ? 'Untick them all' : 'Tick all those not sent yet, or reverted'}
      aria-label={all ? 'Untick every row of this table' : 'Tick every row of this table not sent yet, or reverted'}
      onChange={(event) => ticks.set(items, event.target.checked)} />
  </th>
}

/** Beside a conversation: sends a message to it from the page of a worker (the corrections ticked on a typo check's). */
export const SendFromPage = createContext<((text: string) => Promise<boolean>) | undefined>(undefined)

/** The tickboxes of one report and, once some are ticked, the button that sends them, kept in sight. */
export function TickProvider({ rows, onSend, children }: { rows?: TickRows; onSend?: (text: string) => Promise<boolean>; children: ReactNode }) {
  const shared = useContext(SharedTicks)
  const [sending, setSending] = useState(false)
  const [unsent, setUnsent] = useState(false)
  const keys = useMemo(() => new Map(Object.entries(rows || {}).map(([id, row]) => [id, correctionKey(row)])), [rows])
  const ticks = useMemo<Ticks | null>(() => {
    if (!rows || !shared) return null
    return {
      rows, ticked: new Set([...keys].flatMap(([id, key]) => shared.ticked.has(key) ? [id] : [])),
      asked: new Map([...keys].flatMap(([id, key]) => shared.asked.has(key) ? [[id, shared.asked.get(key)!]] : [])),
      set: (ids, on) => shared.setTicked(now => {
        const next = new Set(now)
        for (const id of ids) { const key = keys.get(id)!; if (on) next.add(key); else next.delete(key) }
        return next
      }),
    }
  }, [rows, keys, shared])
  if (!onSend || !rows || !ticks || !shared) return <>{children}</>
  // The same correction can stand in two rows of a report: it is asked for once.
  const edits = [...new Map([...ticks.ticked].map(id => [keys.get(id)!, rows[id]])).values()]
  const files = [...new Set(edits.map(row => row.manuscript?.split('/').pop()))]
  const clear = () => ticks.set([...ticks.ticked], false)
  const send = () => {
    if (!edits.length || edits.some(row => !row.manuscript)) return
    setSending(true)
    setUnsent(false)
    void onSend(tickedMessage(edits, null)).then(sent => { if (sent) clear(); else setUnsent(true) })
      .finally(() => setSending(false))
  }
  return <TickContext.Provider value={ticks}>
    {children}
    <div className={'tick-bar' + (edits.length ? ' tick-bar-on' : '')}>
      {!edits.length ? <span className="tick-hint">Tick the corrections to apply; the box in a table’s header ticks all those not sent yet, or reverted.</span> : <>
        <button type="button" className="btn" disabled={sending || !shared.sendable} onClick={send}
          title={shared.sendable ? undefined : 'A message cannot be sent right now. The message box says why.'}>
          {sending ? 'Sending…' : `Apply ${edits.length === 1 ? '1 correction' : edits.length + ' corrections'} to ${files.length === 1 ? files[0] : files.length + ' files'}`}</button>
        <button type="button" className="link-btn" disabled={sending} onClick={clear}>Untick all</button>
        <span className="tick-hint">{unsent ? <span role="alert">Not sent. The message box says why.</span>
          : 'This sends a message. The file is then revised, and you can put it back until your next message.'}</span>
      </>}
    </div>
  </TickContext.Provider>
}
