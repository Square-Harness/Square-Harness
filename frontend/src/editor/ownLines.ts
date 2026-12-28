// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The lines the reader types in a file with changes left to review are theirs, not changes to keep or undo: the version
// before follows them. Once the file is saved, square_review_state.py does the same from the journal, and decides.

import { diff } from '@codemirror/merge'
import type { Compared } from './DiffEditor'

/** A UTF-16 unit for each distinct line, short of the surrogates: beyond that many lines, none is told apart. */
const UNITS = 0xd800

/** Lines `from` to `to` of a text, now `lines`. */
export type Hunk = { from: number; to: number; lines: string[] }
/** What changed between two texts, line by line; null when they hold too many distinct lines. */
export function hunksOf(old: string[], now: string[]): Hunk[] | null {
  const units = new Map<string, number>()
  const written = (lines: string[]) => {
    const parts: string[] = []
    for (const line of lines) {
      let unit = units.get(line)
      if (unit === undefined) units.set(line, unit = units.size)
      parts.push(String.fromCharCode(unit))
    }
    return parts.join('')
  }
  const a = written(old), b = written(now)
  return units.size > UNITS ? null : diff(a, b, { scanLimit: 500 }).map(({ fromA, toA, fromB, toB }) => ({ from: fromA, to: toA, lines: now.slice(fromB, toB) }))
}

/** The version before, with what the reader has typed since outside the changes compared. A line of theirs inside one, or
 * against lines that are removed, stays part of it until the file is saved. `line`: where a line of the result was in the
 * version before, null when the reader typed it. */
export function followed({ before, now, blocks }: Compared, text: string): { before: string; line: (at: number) => number | null } {
  const same = { before, line: (at: number) => at }
  if (text === now) return same
  const hunks = hunksOf(now.split('\n'), text.split('\n'))
  if (!hunks) return same
  const out = before.split('\n').map((line, at): [string, number | null] => [line, at])
  let shift = 0, moved = 0, next = 0  // of the changes passed, of the lines typed so far, the change to look at
  for (const { from, to, lines } of hunks) {
    while (next < blocks.length && blocks[next].b.to <= from && !(blocks[next].b.from === blocks[next].b.to && blocks[next].b.to === from && from === to)) {
      const { a, b } = blocks[next++]
      shift += (a.to - a.from) - (b.to - b.from)
    }
    const block = blocks[next]
    if (block && (from === to ? block.b.from < from || block.b.from === block.b.to && block.b.from === from : block.b.from < to)) continue
    out.splice(from + shift + moved, to - from, ...lines.map((line): [string, null] => [line, null]))
    moved += lines.length - (to - from)
  }
  return { before: out.map(([line]) => line).join('\n'), line: (at) => out[at]?.[1] ?? null }
}
