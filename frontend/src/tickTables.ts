// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What the tick tables of a typo check's report are, and the message their ticked rows make: no interface here
// (components/TickTables.tsx draws the boxes).

export const TICK = '☐'

type Cell = { text: string; code: boolean }
export type TickRow = { headers: string[]; cells: Cell[]; manuscript?: string; repeated?: boolean }
export type TickRows = Record<string, TickRow>

/** Bind the original reply's line numbers before math normalization and splitting for progressive display.
 * Only the row ID travels through Markdown. The file, location and replacement stay in the transcript. */
export function numberTicks(source: string, rows: TickRows) {
  const lines = source.split('\n')
  for (const id of Object.keys(rows)) {
    const n = Number(id)
    if (lines[n]?.endsWith('| ' + TICK + ' |')) lines[n] = lines[n].slice(0, -2) + id + ' |'
  }
  return lines.join('\n')
}

type HastNode = { type: string; value?: string; tagName?: string; properties?: Record<string, unknown>; children?: HastNode[] }
const text = (node?: HastNode): string => node ? (node.value ?? (node.children || []).map(text).join('')) : ''
const cells = (row: HastNode) => (row.children || []).filter(cell => cell.tagName === 'td' || cell.tagName === 'th')
const rows = (table: HastNode) => (table.children || []).flatMap(part => part.tagName === 'tr' ? [part] : (part.children || []).filter(row => row.tagName === 'tr'))

/** In a typo report, replace the last column by controls. Unnumbered rows (job view,
 * older saved reports) have no associated edit, so the column is hidden there. */
export function rehypeTickTables() {
  const visit = (node: HastNode) => {
    if (node.tagName === 'table') {
      const [head, ...body] = rows(node)
      const header = head ? cells(head) : []
      if (header.length < 3 || text(header.at(-1)).trim() !== TICK) return
      const ids = body.map(row => text(cells(row).at(-1)).trim())
      if (body.some((row, i) => cells(row).length !== header.length || !/^☐[0-9]*$/.test(ids[i]))) return
      const keys = ids.map(id => id.slice(1))
      body.forEach((row, i) => {
        const last = cells(row).at(-1)!
        last.properties = { ...last.properties, dataTick: keys[i] }
      })
      const last = header.at(-1)!
      last.properties = { ...last.properties, dataTickAll: JSON.stringify(keys) }
      // Every table of the report as wide as the text, so that the boxes of all its tables line up on the right.
      node.properties = { ...node.properties, className: ['tick-table'] }
      return
    }
    for (const child of node.children || []) visit(child)
  }
  return (tree: unknown) => visit(tree as HastNode)
}

function code(value: string) {
  const fence = '`'.repeat(1 + (value.match(/`+/g) || []).reduce((n, run) => Math.max(n, run.length), 0))
  const pad = /^[ `]|[ `]$/.test(value) ? ' ' : ''
  return fence + pad + value + pad + fence
}

/** The message that asks to apply the ticked rows: the manuscript, then one numbered line per row. */
export function tickedMessage(list: TickRow[], manuscript: string | null) {
  const files = new Map<string | null, TickRow[]>()
  for (const row of list) {
    if (row.cells.length < 2) continue
    const file = row.manuscript ?? manuscript
    const group = files.get(file)
    if (group) group.push(row)
    else files.set(file, [row])
  }
  return Array.from(files, ([file, group]) => instructions(group, file)).join('\n\n')
}

function instructions(list: TickRow[], manuscript: string | null) {
  const lines = list.map((row, index) => {
    const [place, first, second] = row.cells
    const what = row.headers[1]
    const many = row.repeated ?? /^\d+ places:/.test(place?.text || '')
    let line: string
    if (what === 'Formula') line = `${code(first.text)} (${second?.text || 'to check'}): correct this formula only if it is wrong`
    else if (second?.text) line = second.code ? `${code(first.text)} → ${code(second.text)}` : `${code(first.text)}: ${second.text}`
    else line = `${code(first.text)}: ${row.cells[3]?.text || 'correct it'}`
    return `${index + 1}. ${place?.text || ''}: ${line}${many ? ' (the same correction at each of these places)' : ''}`
  })
  return `Apply exactly these corrections to ${manuscript ? code(manuscript) : 'the manuscript of the check above'}, and nothing else:\n`
    + lines.join('\n')
}
