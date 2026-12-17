// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The tables of a typo check's report end with a column of boxes (☐, mathagent/typocheck.py TICK). In a
// conversation they become tickboxes: one per row, and one in the header that ticks or unticks the whole table. The
// ticked rows are sent as one message asking to apply exactly those corrections to the manuscript, and nothing else.
// Elsewhere (a job page, an export) the column is left out. The state lives in a context, not in the typeset tree,
// which Markdown keeps and reuses (typesetOnce).
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

export const TICK = '☐'

type Cell = { text: string; code: boolean }
export type TickRow = { headers: string[]; cells: Cell[] }
type HastNode = { type: string; value?: string; tagName?: string; properties?: Record<string, unknown>; children?: HastNode[] }
const text = (node?: HastNode): string => node ? (node.value ?? (node.children || []).map(text).join('')) : ''
const hasCode = (node?: HastNode): boolean => !!node && (node.tagName === 'code' || (node.children || []).some(hasCode))
const cells = (row: HastNode) => (row.children || []).filter(cell => cell.tagName === 'td' || cell.tagName === 'th')
const rows = (table: HastNode) => (table.children || []).flatMap(part => part.tagName === 'tr' ? [part] : (part.children || []).filter(row => row.tagName === 'tr'))

/** Marks the tick tables: the last cell of each body row carries its row (data-tick, data-tick-row), the last header
 * cell the rows of its table (data-tick-all). A table is one when its last header cell is ☐. */
export function rehypeTickTables() {
  const visit = (node: HastNode) => {
    if (node.tagName === 'table') {
      const [head, ...body] = rows(node)
      const header = head ? cells(head) : []
      if (!header.length || text(header[header.length - 1]).trim() !== TICK) return
      const headers = header.slice(0, -1).map(cell => text(cell).trim())
      const marked: { key: string; row: TickRow }[] = []
      for (const row of body) {
        const all = cells(row)
        const data: TickRow = { headers, cells: all.slice(0, -1).map(cell => ({ text: text(cell).trim(), code: hasCode(cell) })) }
        const key = JSON.stringify(data.cells.map(cell => cell.text))
        const last = all[all.length - 1]
        if (last) last.properties = { ...last.properties, dataTick: key, dataTickRow: JSON.stringify(data) }
        marked.push({ key, row: data })
      }
      const last = header[header.length - 1]
      last.properties = { ...last.properties, dataTickAll: JSON.stringify(marked) }
      // Every table of the report as wide as the text, so that the boxes of all its tables line up on the right.
      node.properties = { ...node.properties, className: ['tick-table'] }
      return
    }
    for (const child of node.children || []) visit(child)
  }
  return (tree: unknown) => visit(tree as HastNode)
}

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

const code = (value: string) => value.includes('`') ? '`` ' + value + ' ``' : '`' + value + '`'

/** The message that asks to apply the ticked rows: the manuscript, then one numbered line per row. */
export function tickedMessage(list: TickRow[], manuscript: string | null) {
  const lines = list.map((row, index) => {
    const [place, first, second] = row.cells
    const what = row.headers[1]
    const many = /^\d+ places:/.test(place?.text || '')
    let line: string
    if (what === 'Formula') line = `${code(first.text)} (${second?.text || 'to check'}): correct this formula only if it is wrong`
    else if (what === 'Written') line = `${code(first.text)} → ${code(second.text)}`
    else if (second?.text) line = second.code ? `${code(first.text)} → ${code(second.text)}` : `${code(first.text)}: ${second.text}`
    else line = `${code(first.text)}: ${row.cells[3]?.text || 'correct it'}`
    return `${index + 1}. ${place?.text || ''}: ${line}${many ? ' (the same correction at each of these places)' : ''}`
  })
  return `Apply exactly these corrections to ${manuscript ? code(manuscript) : 'the manuscript of the check above'}, and nothing else:\n`
    + lines.join('\n')
}

/** The tickboxes of one report and, once some are ticked, the button that sends them. */
export function TickProvider({ source, onSend, children }: { source: string; onSend?: (text: string) => Promise<void>; children: ReactNode }) {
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
  if (!onSend || !source.includes('| ' + TICK + ' |')) return <>{children}</>
  const manuscript = source.match(/^Manuscript: `([^`]+)`/m)?.[1] || null
  const send = () => {
    setSending(true)
    void onSend(tickedMessage([...selected.values()], manuscript)).then(() => setSelected(new Map())).finally(() => setSending(false))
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
