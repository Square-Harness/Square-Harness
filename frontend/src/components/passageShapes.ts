// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Where a passage of a text is on screen, in the numbered copy of the text the editor draws (CodeEditor's
// `pre.code-numbered`, one child per line): its DOM range and the boxes a quoted passage is marked with (FileQuote.tsx).

import type { Passage } from '../selections'

export type Box = { left: number; top: number; width: number; height: number }
export type Shape = { rows: Box[]; first: Box; last: Box }

export const rowsOf = (pre: HTMLElement) => pre.children as HTMLCollectionOf<HTMLElement>

/** The text node and offset of a line's character `ch` (an empty line holds a zero-width space). */
function domPoint(row: HTMLElement, ch: number): { node: Node; offset: number } {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  let left = ch, last: Text | null = null
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text
    const length = text.data === '​' ? 0 : text.data.length
    if (left <= length) return { node: text, offset: left }
    left -= length
    last = text
  }
  return last ? { node: last, offset: last.data.length } : { node: row, offset: 0 }
}

/** The screen rows of the characters `from`–`to` of a line, one box per row (a wrapped line has several). */
function segment(row: HTMLElement, from: number, to: number): DOMRect[] {
  const range = document.createRange()
  const a = domPoint(row, from), b = domPoint(row, to)
  range.setStart(a.node, a.offset)
  range.setEnd(b.node, b.offset)
  const rects = Array.from(range.getClientRects()).filter((rect) => rect.height > 0)
  if (!rects.length) {
    const rect = range.getBoundingClientRect()
    if (rect.height > 0) rects.push(rect)
  }
  const out: DOMRect[] = []
  for (const rect of rects) {  // token spans give their own boxes: one box per row, from its leftmost to its rightmost
    const same = out.find((item) => Math.abs(item.top - rect.top) < 3)
    if (same) {
      const left = Math.min(same.left, rect.left), right = Math.max(same.right, rect.right)
      out[out.indexOf(same)] = new DOMRect(left, same.top, right - left, Math.max(same.height, rect.height))
    } else out.push(rect)
  }
  return out.sort((a, b) => a.top - b.top)
}

/** A passage of the numbered copy of the text (`pre`, CodeEditor) as a DOM range: its screen rows, and a highlight. */
export function passageRange(pre: HTMLElement, passage: Pick<Passage, 'start' | 'end'>): Range | null {
  const rows = rowsOf(pre)
  const first = rows[passage.start.line - 1], last = rows[passage.end.line - 1]
  if (!first || !last) return null
  const from = domPoint(first, passage.start.ch), to = domPoint(last, passage.end.ch)
  const range = document.createRange()
  range.setStart(from.node, from.offset)
  range.setEnd(to.node, to.offset)
  return range
}

/** Where a passage is drawn, relative to `origin` (the layer): its rows as a text editor shows a selection (from its
 * first character to the right edge, whole rows between, then to its last character), its first and last rows.
 * `rowOf`: the element a line is drawn in. */
export function shapeOf(rowOf: (line: number) => HTMLElement | null, origin: { left: number; top: number }, passage: Pick<Passage, 'start' | 'end'>): Shape | null {
  const { start, end } = passage
  if (!rowOf(start.line) || !rowOf(end.line)) return null
  const boxes: Box[] = []
  const add = (left: number, right: number, top: number, bottom: number) =>
    boxes.push({ left: left - origin.left, top: top - origin.top, width: Math.max(4, right - left), height: bottom - top })
  for (const line of [start.line, end.line].filter((line, index) => index === 0 || line !== start.line)) {
    const row = rowOf(line)!, box = row.getBoundingClientRect()
    const from = line === start.line ? start.ch : 0
    const to = line === end.line ? end.ch : Infinity
    const parts = segment(row, from, to)
    if (!parts.length) add(box.left, box.left, box.top, box.bottom)
    parts.forEach((part, index) => add(index === 0 ? part.left : box.left,
      index === parts.length - 1 && line === end.line ? part.right : box.right, part.top, part.bottom))
    if (line === start.line && end.line > start.line + 1) {
      // The whole lines between: one block.
      const top = rowOf(start.line + 1)!.getBoundingClientRect(), bottom = rowOf(end.line - 1)!.getBoundingClientRect()
      add(top.left, top.right, top.top, bottom.bottom)
    }
  }
  boxes.sort((a, b) => a.top - b.top)
  return { rows: boxes, first: boxes[0], last: boxes[boxes.length - 1] }
}
