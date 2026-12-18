// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rehypeTickTables, tickedMessage, TICK, type TickRow } from '../src/tickTables.ts'

type Node = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: Node[] }
const cell = (tag: string, text: string): Node => ({ type: 'element', tagName: tag, children: [{ type: 'text', value: text }] })
const row = (tag: string, texts: string[]): Node => ({ type: 'element', tagName: 'tr', children: texts.map(text => cell(tag, text)) })
const table = (header: string[], body: string[][]): Node => ({ type: 'element', tagName: 'table', children: [
  { type: 'element', tagName: 'thead', children: [row('th', header)] },
  { type: 'element', tagName: 'tbody', children: body.map(texts => row('td', texts)) }] })
const marked = (node: Node) => { rehypeTickTables()({ type: 'root', children: [node] }); return node }
const lastCell = (node: Node, at: number) => node.children![1].children![at].children!.at(-1)!

test('a report table gets a box on each row and one for the table', () => {
  const node = marked(table(['Place', 'Text', 'Suggested', TICK], [['line 3', 'soluton', 'solution', TICK], ['line 9', 'teh', 'the', TICK]]))
  assert.deepEqual(node.properties?.className, ['tick-table'])
  assert.equal(typeof lastCell(node, 0).properties?.dataTick, 'string')
  assert.equal(JSON.parse(String(node.children![0].children![0].children!.at(-1)!.properties?.dataTickAll)).length, 2)
})

test('a checklist of two columns keeps its last column', () => {
  const node = marked(table(['Task', TICK], [['Write the abstract', TICK], ['Check the references', '☑']]))
  assert.equal(node.properties, undefined)
  assert.equal(lastCell(node, 0).properties, undefined)
})

test('a table with a row of another length is left alone', () => {
  const node = marked(table(['Place', 'Text', 'Suggested', TICK], [['line 3', 'soluton', 'solution', TICK], ['line 9', 'teh']]))
  assert.equal(node.properties, undefined)
  assert.equal(lastCell(node, 1).properties, undefined)
})

const reportRow = (place: string, text: string, suggested: string): TickRow => ({
  headers: ['Place', 'Text', 'Suggested'], cells: [{ text: place, code: false }, { text, code: true }, { text: suggested, code: true }] })

test('a correction made at several places is sent as the changed words and every place', () => {
  const message = tickedMessage([reportRow('2 places: lines 1, 2', 'soluton', 'solution')], 'paper.tex')
  assert.equal(message, 'Apply exactly these corrections to `paper.tex`, and nothing else:\n'
    + '1. 2 places: lines 1, 2: `soluton` → `solution` (the same correction at each of these places)')
})

test('a row without the cells of a correction is not sent', () => {
  const message = tickedMessage([{ headers: ['Task'], cells: [{ text: 'Write the abstract', code: false }] }, reportRow('line 3', 'teh', 'the')], null)
  assert.equal(message.split('\n').length, 2)
  assert.match(message, /1\. line 3: `teh` → `the`$/)
})

test('rows bound in a reply that left out the box column get one', async () => {
  const { numberTicks } = await import('../src/tickTables.ts')
  const reply = ['The two that matter most:', '', '| Where | Text | Fix |', '|---|---|---|', '| line 29 | `an unique` | `a unique` |',
    '| line 3 | `teh` | `the` |', '', '| a | b |', '|---|---|', '| 1 | 2 |'].join('\n')
  const row: TickRow = { headers: ['Place', 'Text', 'Suggested'], cells: [], manuscript: 'paper.tex' }
  const lines = numberTicks(reply, { '4': row }).split('\n')
  assert.equal(lines[2], '| Where | Text | Fix | ' + TICK + ' |')
  assert.equal(lines[3], '|---|---|---|---|')
  assert.equal(lines[4], '| line 29 | `an unique` | `a unique` | ' + TICK + '4 |')
  assert.equal(lines[5], '| line 3 | `teh` | `the` | ' + TICK + ' |')
  assert.deepEqual(lines.slice(7), ['| a | b |', '|---|---|', '| 1 | 2 |'])
})

test('a report shown as written keeps its column and numbers its rows', async () => {
  const { numberTicks } = await import('../src/tickTables.ts')
  const report = ['| Place | Text | Suggested | ' + TICK + ' |', '|---|---|---|---|', '| line 3 | `teh` | `the` | ' + TICK + ' |'].join('\n')
  const row: TickRow = { headers: ['Place', 'Text', 'Suggested'], cells: [], manuscript: 'paper.tex' }
  assert.equal(numberTicks(report, { '2': row }).split('\n')[2], '| line 3 | `teh` | `the` | ' + TICK + '2 |')
})

test('another table of the same reply is left as written, its own box column included', async () => {
  const { numberTicks } = await import('../src/tickTables.ts')
  const checklist = ['| Task | Owner | ' + TICK + ' |', '|---|---|---|', '| Write the abstract | me | ' + TICK + ' |']
  const reply = ['| Where | Text | Fix |', '|---|---|---|', '| line 3 | `teh` | `the` |', '', ...checklist, '', '```', '| line 3 | `teh` | `the` |', '```'].join('\n')
  const row: TickRow = { headers: ['Place', 'Text', 'Suggested'], cells: [], manuscript: 'paper.tex' }
  const lines = numberTicks(reply, { '2': row }).split('\n')
  assert.deepEqual(lines.slice(4, 7), checklist)
  assert.equal(lines[9], '| line 3 | `teh` | `the` |')
})

test('a table that cannot be numbered cleanly is not touched at all', async () => {
  const { numberTicks } = await import('../src/tickTables.ts')
  const row: TickRow = { headers: ['Place', 'Text', 'Suggested'], cells: [], manuscript: 'paper.tex' }
  const ragged = ['| Where | Text | Fix |', '|---|---|---|', '| line 3 | `teh` | `the` |', '| a stray row |'].join('\n')
  assert.equal(numberTicks(ragged, { '2': row }), ragged)
  const halfBoxed = ['| Where | Text | Fix | ' + TICK + ' |', '|---|---|---|---|', '| line 3 | `teh` | `the` | ' + TICK + ' |', '| line 9 | `adn` | `and` | done |'].join('\n')
  assert.equal(numberTicks(halfBoxed, { '2': row }), halfBoxed)
})

test('in a conversation only a table with a numbered row is a tick table', () => {
  const visit = (node: Node, bound: boolean) => { rehypeTickTables({ bound })({ type: 'root', children: [node] }); return node }
  const checklist = () => table(['Task', 'Owner', TICK], [['Write the abstract', 'me', TICK], ['Check references', 'you', TICK]])
  assert.equal(visit(checklist(), true).properties, undefined)
  assert.deepEqual(visit(checklist(), false).properties?.className, ['tick-table'])
  const report = table(['Place', 'Text', 'Suggested', TICK], [['line 3', 'teh', 'the', TICK + '2'], ['line 9', 'adn', 'und', TICK]])
  assert.deepEqual(visit(report, true).properties?.className, ['tick-table'])
})
