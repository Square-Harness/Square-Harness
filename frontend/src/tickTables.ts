// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What the tick tables of a typo check's report are, and the message their ticked rows make: no interface here
// (components/TickTables.tsx draws the boxes).

export const TICK = '☐'

type Cell = { text: string; code: boolean }
export type TickRow = { headers: string[]; cells: Cell[]; manuscript?: string; repeated?: boolean }
export type TickRows = Record<string, TickRow>

/** Bind the original reply's line numbers before math normalization and splitting for progressive display.
 * Only the row ID travels through Markdown. The file, location and replacement stay in the transcript.
 * A table holding a bound row gets the box column when it has none: a reply that copied rows of a report may have
 * left the column out, and the rows are bound by what they show (gui/store.py _bind_typo_rows).
 * Only such a table is touched, and only when it can be numbered cleanly (every row with the cells of its header,
 * and with its box when the table has the column): any other table of the reply, a checklist with its own ☐
 * included, stays as written, and no number is ever left in a table the next step would not read. */
export function numberTicks(source: string, rows: TickRows) {
  const lines = source.split('\n')
  const bound = new Set(Object.keys(rows).map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < lines.length))
  const isRow = (line: string) => { const t = line.trim(); return t.length > 1 && t.startsWith('|') && t.endsWith('|') }
  const separator = (line: string) => /^\s*\|[\s:|-]+\|\s*$/.test(line)
  const boxed = (line: string) => line.trimEnd().endsWith('| ' + TICK + ' |')
  const cellCount = (line: string) => (line.trim().match(/(?<!\\)\|/g) || []).length - 1
  for (let start = 0; start < lines.length;) {
    if (!isRow(lines[start])) { start++; continue }
    let end = start
    while (end < lines.length && isRow(lines[end])) end++
    const body = Array.from({ length: Math.max(0, end - start - 2) }, (_, i) => start + 2 + i)
    const column = boxed(lines[start])
    const width = cellCount(lines[start])
    const clean = body.every(n => cellCount(lines[n]) === width && (!column || boxed(lines[n])))
    if (body.length && separator(lines[start + 1]) && body.some(n => bound.has(n)) && clean) {
      if (!column) {
        lines[start] = lines[start].trimEnd() + ' ' + TICK + ' |'
        lines[start + 1] = lines[start + 1].trimEnd() + '---|'
      }
      for (const n of body) {
        const id = bound.has(n) ? String(n) : ''
        const line = lines[n].trimEnd()
        if (column && boxed(line)) lines[n] = line.slice(0, -2) + id + ' |'
        else if (!column) lines[n] = line + ' ' + TICK + id + ' |'
      }
    }
    start = end
  }
  return lines.join('\n')
}

type HastNode = { type: string; value?: string; tagName?: string; properties?: Record<string, unknown>; children?: HastNode[] }
const text = (node?: HastNode): string => node ? (node.value ?? (node.children || []).map(text).join('')) : ''
const cells = (row: HastNode) => (row.children || []).filter(cell => cell.tagName === 'td' || cell.tagName === 'th')
const rows = (table: HastNode) => (table.children || []).flatMap(part => part.tagName === 'tr' ? [part] : (part.children || []).filter(row => row.tagName === 'tr'))

/** Replace the last column of tick tables by controls. On the check's own page (`bound` false: the text is a typo
 * report, no row has an edit) every table ending with the box column is one, and the column is hidden there. In a
 * conversation (`bound`) a table is one only if `numberTicks` numbered a row of it: a reply holds other tables too,
 * and a checklist with its own ☐ column is not a report. */
export function rehypeTickTables({ bound = false }: { bound?: boolean } = {}) {
  const visit = (node: HastNode) => {
    if (node.tagName === 'table') {
      const [head, ...body] = rows(node)
      const header = head ? cells(head) : []
      if (header.length < 3 || text(header.at(-1)).trim() !== TICK) return
      const ids = body.map(row => text(cells(row).at(-1)).trim())
      if (body.some((row, i) => cells(row).length !== header.length || !/^☐[0-9]*$/.test(ids[i]))) return
      if (bound && !ids.some(id => id.length > 1)) return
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
