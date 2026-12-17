// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What the tick tables of a typo check's report are, and the message their ticked rows make: no interface here
// (components/TickTables.tsx draws the boxes).

export const TICK = '☐'

type Cell = { text: string; code: boolean }
export type TickRow = { headers: string[]; cells: Cell[] }
type HastNode = { type: string; value?: string; tagName?: string; properties?: Record<string, unknown>; children?: HastNode[] }
const text = (node?: HastNode): string => node ? (node.value ?? (node.children || []).map(text).join('')) : ''
const hasCode = (node?: HastNode): boolean => !!node && (node.tagName === 'code' || (node.children || []).some(hasCode))
const cells = (row: HastNode) => (row.children || []).filter(cell => cell.tagName === 'td' || cell.tagName === 'th')
const rows = (table: HastNode) => (table.children || []).flatMap(part => part.tagName === 'tr' ? [part] : (part.children || []).filter(row => row.tagName === 'tr'))

/** Marks the tick tables: the last cell of each body row carries its row (data-tick, data-tick-row), the last header
 * cell the rows of its table (data-tick-all). A table is one when its last header cell is ☐, it has the columns of a
 * report row before it (a place, a text) and every row has as many cells as the header. */
export function rehypeTickTables() {
  const visit = (node: HastNode) => {
    if (node.tagName === 'table') {
      const [head, ...body] = rows(node)
      const header = head ? cells(head) : []
      if (header.length < 3 || text(header[header.length - 1]).trim() !== TICK) return
      if (body.some(row => cells(row).length !== header.length)) return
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

const code = (value: string) => value.includes('`') ? '`` ' + value + ' ``' : '`' + value + '`'

/** The message that asks to apply the ticked rows: the manuscript, then one numbered line per row. */
export function tickedMessage(list: TickRow[], manuscript: string | null) {
  const lines = list.filter(row => row.cells.length >= 2).map((row, index) => {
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
