// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The passages of a text file selected to ask about them (the file viewer's Ask, components/DocumentAsk.tsx), as
// places in the file's lines. Pure functions (no React, no DOM).

/** A place between two characters: the line (from 1) and the characters of that line before it (UTF-16 units, as
 * the line's string counts them). */
export type Pos = { line: number; ch: number }
/** A passage selected: from `start` to `end` (the characters between them). `id` follows it while it is moved or
 * stretched; the passages a merge joins keep the id of the first. */
export type Passage = { id: string; start: Pos; end: Pos }

/** The lines of a file as the viewer shows them (its line breaks removed). */
export const fileLines = (text: string) => text.split('\n').map((line) => line.endsWith('\r') ? line.slice(0, -1) : line)

export const compare = (a: Pos, b: Pos) => a.line - b.line || a.ch - b.ch
const earlier = (a: Pos, b: Pos) => compare(a, b) <= 0 ? a : b
const later = (a: Pos, b: Pos) => compare(a, b) >= 0 ? a : b

/** A place inside the file: its line and character within the lines. */
export function clampPos(lines: string[], pos: Pos): Pos {
  const line = Math.min(Math.max(1, pos.line), Math.max(1, lines.length))
  return { line, ch: Math.min(Math.max(0, pos.ch), (lines[line - 1] ?? '').length) }
}

/** A passage with its bounds in order, inside the file. It is shown as it was selected: an end at the start of a
 * line stays there while it is moved (sent, it is the end of the line before: `asked`). */
export function ordered(lines: string[], passage: Passage): Passage {
  return { ...passage, start: clampPos(lines, earlier(passage.start, passage.end)), end: clampPos(lines, later(passage.start, passage.end)) }
}

/** A passage as it is asked about: one that ends at the start of a line ends at the end of the line before (the line
 * break alone is not a passage). */
export function asked(lines: string[], passage: Passage): Passage {
  const own = ordered(lines, passage)
  return own.end.ch === 0 && own.end.line > own.start.line
    ? { ...own, end: { line: own.end.line - 1, ch: (lines[own.end.line - 2] ?? '').length } } : own
}

export const isEmpty = (passage: Passage) => compare(passage.start, passage.end) === 0

/** The passages in the file's order, those that overlap or touch joined into one (it keeps the first one's id). */
export function merged(lines: string[], passages: Passage[]): Passage[] {
  const sorted = passages.map((passage) => ordered(lines, passage)).filter((passage) => !isEmpty(passage))
    .sort((a, b) => compare(a.start, b.start) || compare(a.end, b.end))
  const out: Passage[] = []
  for (const passage of sorted) {
    const last = out[out.length - 1]
    if (last && compare(passage.start, last.end) <= 0) out[out.length - 1] = { ...last, end: later(last.end, passage.end) }
    else out.push(passage)
  }
  return out
}

/** The passage that holds `pos` (bounds included), or undefined. */
export const passageAt = (passages: Passage[], pos: Pos) =>
  passages.find((passage) => compare(passage.start, pos) <= 0 && compare(pos, passage.end) <= 0)

/** The offset of a place in the whole text (the lines joined by line breaks). */
export function offsetOf(lines: string[], pos: Pos): number {
  let offset = 0
  for (let n = 0; n < pos.line - 1 && n < lines.length; n++) offset += lines[n].length + 1
  return offset + pos.ch
}

/**
 * Shift+click: the passage nearest to `pos` stretched to it (its start moved up to it when it is above, its end
 * down to it when it is below), then joined with those it now overlaps. Nothing changes without a passage, or when
 * `pos` is inside one. Returns the passages and the id of the one stretched.
 */
export function stretchNearest(lines: string[], passages: Passage[], pos: Pos): { passages: Passage[]; id?: string } {
  if (!passages.length || passageAt(passages, pos)) return { passages }
  const at = offsetOf(lines, pos)
  const distance = (passage: Passage) => Math.min(Math.abs(offsetOf(lines, passage.start) - at), Math.abs(offsetOf(lines, passage.end) - at))
  const nearest = passages.reduce((best, passage) => distance(passage) < distance(best) ? passage : best)
  const stretched = compare(pos, nearest.start) < 0 ? { ...nearest, start: pos } : { ...nearest, end: pos }
  const next = merged(lines, passages.map((passage) => passage.id === nearest.id ? stretched : passage))
  return { passages: next, id: (passageAt(next, stretched.start) || next[0])?.id }
}

/** Ctrl+selection: `passage` added to the others (joined with those it overlaps); without `add`, it replaces them.
 * Returns the passages and the id of the one that holds it. */
export function withPassage(lines: string[], passages: Passage[], passage: Passage, add: boolean): { passages: Passage[]; id?: string } {
  const own = ordered(lines, passage)
  if (isEmpty(own)) return { passages }
  const next = merged(lines, add ? [...passages, own] : [own])
  return { passages: next, id: (passageAt(next, own.start) || next[0])?.id }
}

const WORD = /[\p{L}\p{N}_\\@]/u

/** The word at `pos` (letters, digits, `_`, a TeX command's `\`): the place itself when there is none. */
export function wordAt(lines: string[], pos: Pos): { start: Pos; end: Pos } {
  const at = clampPos(lines, pos)
  const text = lines[at.line - 1] ?? ''
  let from = at.ch, to = at.ch
  // The word just before the place counts too (a double-click at the end of a word).
  if (!WORD.test(text[to] ?? '') && WORD.test(text[to - 1] ?? '')) from = to = to - 1
  if (!WORD.test(text[to] ?? '')) return { start: at, end: at.ch < text.length ? { line: at.line, ch: at.ch + 1 } : at }
  while (from > 0 && WORD.test(text[from - 1])) from--
  while (to < text.length && WORD.test(text[to])) to++
  return { start: { line: at.line, ch: from }, end: { line: at.line, ch: to } }
}

/** The text of a passage, its lines joined by line breaks. */
export function passageText(lines: string[], passage: Passage): string {
  const { start, end } = passage
  if (start.line === end.line) return (lines[start.line - 1] ?? '').slice(start.ch, end.ch)
  return [(lines[start.line - 1] ?? '').slice(start.ch), ...lines.slice(start.line, end.line - 1),
    (lines[end.line - 1] ?? '').slice(0, end.ch)].join('\n')
}

/** A column as the server counts it: characters (code points) from 1. */
const column = (line: string, ch: number) => Array.from(line.slice(0, ch)).length + 1

/** The passages as a request carries them (notes.checked_selections): [line, column] bounds, the end just after the
 * last character, and their text. */
export function selectionsOf(lines: string[], passages: Passage[]) {
  return passages.map((passage) => asked(lines, passage)).filter((passage) => !isEmpty(passage)).map((passage) => ({
    start: [passage.start.line, column(lines[passage.start.line - 1] ?? '', passage.start.ch)] as [number, number],
    end: [passage.end.line, column(lines[passage.end.line - 1] ?? '', passage.end.ch)] as [number, number],
    text: passageText(lines, passage),
  }))
}

/** The place of a [line, column] bound as `selectionsOf` gives it (columns in code points from 1), inside the file. */
export function posOfBound(lines: string[], [line, col]: [number, number]): Pos {
  const at = Math.min(Math.max(1, line), Math.max(1, lines.length))
  return { line: at, ch: Array.from(lines[at - 1] ?? '').slice(0, Math.max(0, col - 1)).join('').length }
}

/** The place `offset` characters into the text of `lines` (a textarea's selection), clamped to the text. */
export function posOfOffset(lines: string[], offset: number): Pos {
  let left = Math.max(0, offset)
  for (let n = 0; n < lines.length; n++) {
    if (left <= lines[n].length) return { line: n + 1, ch: left }
    left -= lines[n].length + 1
  }
  return { line: Math.max(1, lines.length), ch: (lines[lines.length - 1] ?? '').length }
}

/** "line 12", "lines 12–14": where a passage is, for its name. */
export const linesLabel = (passage: Pick<Passage, 'start' | 'end'>) =>
  passage.start.line === passage.end.line ? `line ${passage.start.line}` : `lines ${passage.start.line}–${passage.end.line}`
