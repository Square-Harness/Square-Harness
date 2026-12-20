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
