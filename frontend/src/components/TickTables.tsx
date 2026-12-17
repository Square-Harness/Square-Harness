// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The tables of a typo check's report end with a column of boxes (☐, mathagent/typocheck.py TICK). In a
// conversation they become tickboxes: one per row, and one in the header that ticks or unticks the whole table. The
// ticked rows are sent as one message asking to apply exactly those corrections to the manuscript, and nothing else.
// On the check's own page the column is left out. Only a text that Markdown is told is a typo check's report
// (`ticks`) is read this way: any other table keeps its ☐, which is a character anyone may type in a checklist.
// The state lives in a context, not in the typeset tree, which Markdown keeps and reuses (typesetOnce).
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { TICK, tickedMessage, type TickRow } from '../tickTables'

export { rehypeTickTables } from '../tickTables'

type Ticks = { selected: Map<string, TickRow>; set: (items: { key: string; row: TickRow }[], on: boolean) => void }
const TickContext = createContext<Ticks | null>(null)

/** The box of one row; nothing outside a conversation. */
export function TickCell({ id, row }: { id: string; row: string }) {
  const ticks = useContext(TickContext)
  if (!ticks) return null
  const on = ticks.selected.has(id)
  return <td className="tick-cell">
    <input type="checkbox" className="task-box" checked={on} aria-label={on ? 'Ticked: untick this row' : 'Tick this row to send it'}
      onChange={(event) => ticks.set([{ key: id, row: JSON.parse(row) as TickRow }], event.target.checked)} />
  </td>
}

/** The header box: ticks or unticks every row of its table; half ticked when only some are. */
export function TickAllCell({ rows: list }: { rows: string }) {
  const ticks = useContext(TickContext)
  const items = useMemo(() => JSON.parse(list) as { key: string; row: TickRow }[], [list])
  const box = useRef<HTMLInputElement>(null)
  const count = ticks ? items.filter(item => ticks.selected.has(item.key)).length : 0
  useEffect(() => { if (box.current) box.current.indeterminate = count > 0 && count < items.length }, [count, items.length])
  if (!ticks) return null
  const all = count === items.length && count > 0
  return <th className="tick-cell">
    <input ref={box} type="checkbox" className="task-box" checked={all}
      aria-label={all ? 'Untick every row of this table' : 'Tick every row of this table'}
      onChange={(event) => ticks.set(items, event.target.checked)} />
  </th>
}

/** The tickboxes of one report and, once some are ticked, the button that sends them. */
export function TickProvider({ source, onSend, children }: { source: string; onSend?: (text: string) => Promise<boolean>; children: ReactNode }) {
  const [selected, setSelected] = useState<Map<string, TickRow>>(() => new Map())
  const [sending, setSending] = useState(false)
  const ticks = useMemo<Ticks>(() => ({
    selected,
    set: (items, on) => setSelected(now => {
      const next = new Map(now)
      for (const { key, row } of items) { if (on) next.set(key, row); else next.delete(key) }
      return next
    }),
  }), [selected])
  // Without a way to send (the check's own page), the context is absent and the cells draw nothing: no column.
  if (!onSend || !source.includes('| ' + TICK + ' |')) return <>{children}</>
  const manuscript = source.match(/^Manuscript: `([^`]+)`/m)?.[1] || null
  const send = () => {
    setSending(true)
    // The ticks leave only once the message is sent: a failed or refused send keeps them for another try.
    void onSend(tickedMessage([...selected.values()], manuscript)).then((sent) => { if (sent) setSelected(new Map()) })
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
        <button type="button" className="link-btn" disabled={sending} onClick={() => setSelected(new Map())}>Untick all</button>
      </>}
    </div>
  </TickContext.Provider>
}
