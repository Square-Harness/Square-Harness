// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The passages of a text file quoted from the file viewer (Reply, components/FileQuote.tsx), as places in the file's
// lines. Pure functions (no React, no DOM).

/** A place between two characters: the line (from 1) and the characters of that line before it (UTF-16 units, as
 * the line's string counts them). */
export type Pos = { line: number; ch: number }
/** A passage: from `start` to `end` (the characters between them), with an id of its own. */
export type Passage = { id: string; start: Pos; end: Pos }

/** The lines of a file as the viewer shows them (its line breaks removed). */
export const fileLines = (text: string) => text.split('\n').map((line) => line.endsWith('\r') ? line.slice(0, -1) : line)

const compare = (a: Pos, b: Pos) => a.line - b.line || a.ch - b.ch
const earlier = (a: Pos, b: Pos) => compare(a, b) <= 0 ? a : b
const later = (a: Pos, b: Pos) => compare(a, b) >= 0 ? a : b

/** A place inside the file: its line and character within the lines. */
function clampPos(lines: string[], pos: Pos): Pos {
  const line = Math.min(Math.max(1, pos.line), Math.max(1, lines.length))
  return { line, ch: Math.min(Math.max(0, pos.ch), (lines[line - 1] ?? '').length) }
}

/** A passage with its bounds in order, inside the file. */
function ordered(lines: string[], passage: Passage): Passage {
  return { ...passage, start: clampPos(lines, earlier(passage.start, passage.end)), end: clampPos(lines, later(passage.start, passage.end)) }
}

/** A passage as it is asked about: one that ends at the start of a line ends at the end of the line before (the line
 * break alone is not a passage). */
export function asked(lines: string[], passage: Passage): Passage {
  const own = ordered(lines, passage)
  return own.end.ch === 0 && own.end.line > own.start.line
    ? { ...own, end: { line: own.end.line - 1, ch: (lines[own.end.line - 2] ?? '').length } } : own
}

const isEmpty = (passage: Passage) => compare(passage.start, passage.end) === 0

/** The offset of a place in the whole text (the lines joined by line breaks). */
export function offsetOf(lines: string[], pos: Pos): number {
  let offset = 0
  for (let n = 0; n < pos.line - 1 && n < lines.length; n++) offset += lines[n].length + 1
  return offset + pos.ch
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
