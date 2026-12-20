// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Actionable tables in a typo check's report end with a column of boxes (☐, mathagent/typocheck.py TICK). In a
// conversation they become tickboxes: one per row, and one in the header that ticks or unticks the whole table. The
// ticked rows are sent as one message asking to apply exactly those corrections to the manuscript, and nothing else.
// On the check's own page the column is left out. Only a text that Markdown is told is a typo check's report
// (`ticks`) is read this way: any other table keeps its ☐, which is a character anyone may type in a checklist.
// The state lives in a context, not in the typeset tree, which Markdown keeps and reuses (typesetOnce).
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { tickedMessage, type TickRows } from '../tickTables'

export { rehypeTickTables } from '../tickTables'

type Ticks = { rows: TickRows; selected: Set<string>; set: (ids: string[], on: boolean) => void }
const TickContext = createContext<Ticks | null>(null)

/** The box of one row; nothing where nothing can be sent (the column is then left out); an empty cell for a row of a
 * tick table that is no correction of the check (the Assistant changed it), so that the table keeps its shape. */
export function TickCell({ id }: { id: string }) {
  const ticks = useContext(TickContext)
  if (!ticks) return null
  if (!ticks.rows[id]) return <td className="tick-cell" />
  const on = ticks.selected.has(id)
  return <td className="tick-cell">
    <input type="checkbox" className="task-box" checked={on} aria-label={on ? 'Ticked: untick this row' : 'Tick this row to send it'}
      onChange={(event) => ticks.set([id], event.target.checked)} />
  </td>
}

/** The header box: ticks or unticks every row of its table; half ticked when only some are. */
export function TickAllCell({ rows: list }: { rows: string }) {
  const ticks = useContext(TickContext)
  const all_ = useMemo(() => JSON.parse(list) as string[], [list])
  // The rows of the table that are corrections of the check: the header box ticks those.
  const items = useMemo(() => all_.filter(id => !!ticks?.rows[id]), [all_, ticks?.rows])
  const box = useRef<HTMLInputElement>(null)
  const count = ticks ? items.filter(id => ticks.selected.has(id)).length : 0
  useEffect(() => { if (box.current) box.current.indeterminate = count > 0 && count < items.length }, [count, items.length])
  if (!ticks) return null
  if (!items.length) return <th className="tick-cell" />
  const all = count === items.length && count > 0
  return <th className="tick-cell">
    <input ref={box} type="checkbox" className="task-box" checked={all}
      aria-label={all ? 'Untick every row of this table' : 'Tick every row of this table'}
      onChange={(event) => ticks.set(items, event.target.checked)} />
  </th>
}

/** The tickboxes of one report and, once some are ticked, the button that sends them. */
export function TickProvider({ rows, onSend, children }: { rows?: TickRows; onSend?: (text: string) => Promise<boolean>; children: ReactNode }) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [sending, setSending] = useState(false)
  const ticks = useMemo<Ticks>(() => ({
    rows: rows || {},
    selected,
    set: (ids, on) => setSelected(now => {
      const next = new Set(now)
      for (const id of ids) { if (on) next.add(id); else next.delete(id) }
      return next
    }),
  }), [rows, selected])
  if (!onSend || !rows) return <>{children}</>
  const send = () => {
    const edits = [...selected].map(id => rows[id])
    if (!edits.length || edits.some(row => !row?.manuscript)) return
    setSending(true)
    void onSend(tickedMessage(edits, null)).then(sent => { if (sent) setSelected(new Set()) })
      .finally(() => setSending(false))
  }
  return <TickContext.Provider value={ticks}>
    {children}
    <div className="tick-bar">
      <span className="field-hint">{selected.size ? `${selected.size} correction${selected.size === 1 ? '' : 's'} ticked.`
        : 'Tick the corrections to apply; the box in a table’s header ticks the whole table.'}</span>
      {selected.size > 0 && <>
        <button type="button" className="btn" disabled={sending} onClick={send}>
          {sending ? 'Sending…' : 'Send the ticked corrections'}</button>
        <button type="button" className="link-btn" disabled={sending} onClick={() => setSelected(new Set())}>Untick all</button>
      </>}
    </div>
  </TickContext.Provider>
}
