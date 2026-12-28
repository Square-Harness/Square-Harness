// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The reader's unsaved text and the version now on the disk, put together from the version both started from. Where both
// changed the same lines, or lines that touch, neither is chosen: the two are left between the marks that Git uses, and
// Conflicts.tsx draws the buttons that keep one or both.

import { hunksOf, type Hunk } from './ownLines'

/** The files merged here, by the key of their tab, whose conflicts may be left to settle. */
export const merged = new Set<string>()

/** null when the texts hold too many distinct lines to be compared. */
export function merge(base: string, mine: string, theirs: string): { text: string; conflicts: number } | null {
  const lines = base.split('\n'), a = hunksOf(lines, mine.split('\n')), b = hunksOf(lines, theirs.split('\n'))
  if (!a || !b) return null
  const out: string[] = []
  let at = 0, conflicts = 0, i = 0, j = 0
  while (i < a.length || j < b.length) {
    const from = Math.min(a[i]?.from ?? Infinity, b[j]?.from ?? Infinity), own: Hunk[] = [], other: Hunk[] = []
    let to = from
    for (;;) {  // the changes of either side that touch the lines taken so far
      if (i < a.length && a[i].from <= to) { to = Math.max(to, a[i].to); own.push(a[i++]) }
      else if (j < b.length && b[j].from <= to) { to = Math.max(to, b[j].to); other.push(b[j++]) }
      else break
    }
    const written = (hunks: Hunk[]) => {
      const text: string[] = []
      let next = from
      for (const hunk of hunks) { text.push(...lines.slice(next, hunk.from), ...hunk.lines); next = hunk.to }
      return [...text, ...lines.slice(next, to)]
    }
    const left = written(own), right = written(other)
    out.push(...lines.slice(at, from))
    if (!other.length || left.join('\n') === right.join('\n') && left.length === right.length) out.push(...left)
    else if (!own.length) out.push(...right)
    else { out.push('<<<<<<< Your text', ...left, '=======', ...right, '>>>>>>> On disk'); conflicts++ }
    at = to
  }
  return { text: [...out, ...lines.slice(at)].join('\n'), conflicts }
}
