// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The graph of the commits of the linked folder: which column each commit and each line takes, and how names and messages
// that anyone may have written are shown. No screen and no request here (GitGraph.tsx, folder.ts).

export interface GitRef { name: string; kind: 'branch' | 'remote' | 'tag' }
/** `time` in seconds, null when the commit holds none that can be read. */
export interface GitCommit { id: string; parents: string[]; author: string; time: number | null; refs: GitRef[]; subject: string }

/** What each column waits for between two rows: the commit its line goes down to, or null when it is free. */
export type Lanes = readonly (string | null)[]
/** A commit in its column. `above` and `below`: the lines of the two halves of the row, as columns from the top to the
 * middle and from the middle to the bottom. A line that passes by is in both. `lanes`: how many columns the row takes. */
export interface GraphRow { col: number; above: [number, number][]; below: [number, number][]; lanes: number }

const free = (lanes: (string | null)[]) => { const i = lanes.indexOf(null); return i < 0 ? lanes.length : i }

/** Draw one commit under `before`. A line keeps its column until the commit it goes to: the first parent goes on in the
 * column of its child, each other parent takes a free one unless a line already goes there. */
export function step(before: Lanes, { id, parents }: Pick<GitCommit, 'id' | 'parents'>): { row: GraphRow; after: Lanes } {
  const after = before.map((lane) => lane === id ? null : lane)
  const known = before.indexOf(id), col = known < 0 ? free(after) : known
  const below: [number, number][] = after.flatMap((lane, i) => lane === null ? [] : [[i, i] as [number, number]])
  parents.forEach((parent, n) => {
    let to = n ? after.indexOf(parent) : col
    if (to < 0) to = free(after)
    after[to] = parent
    below.push([col, to])
  })
  while (after.length && after[after.length - 1] === null) after.pop()
  const above = before.flatMap((lane, i) => lane === null ? [] : [[i, lane === id ? col : i] as [number, number]])
  return { row: { col, above, below, lanes: Math.max(before.length, after.length, col + 1) }, after }
}

/** The state of the columns is kept once every so many commits, and the rows on screen are drawn again from there: keeping
 * every row of a long history with many branches would take far more memory than the commits. */
const EVERY = 128

/** A history as it arrives, page after page. */
export class GraphLayout {
  readonly commits: GitCommit[] = []
  /** The place of each commit. */
  readonly at = new Map<string, number>()
  /** The widest row so far. */
  lanes = 0
  private marks: Lanes[] = []
  private end: Lanes = []

  add(commits: GitCommit[]) {
    for (const commit of commits) {
      if (this.commits.length % EVERY === 0) this.marks.push(this.end)
      const { row, after } = step(this.end, commit)
      this.end = after
      this.lanes = Math.max(this.lanes, row.lanes)
      this.at.set(commit.id, this.commits.length)
      this.commits.push(commit)
    }
  }

  /** The rows from `first` to `last`, excluded. */
  rows(first: number, last: number): GraphRow[] {
    const rows: GraphRow[] = [], from = Math.floor(first / EVERY)
    let lanes = this.marks[from] ?? []
    for (let i = from * EVERY; i < Math.min(last, this.commits.length); i++) {
      const { row, after } = step(lanes, this.commits[i])
      lanes = after
      if (i >= first) rows.push(row)
    }
    return rows
  }
}

// Characters that show nothing, or that change the order or the look of what is around them: controls, bidirectional
// marks, zero-width characters, line separators, fillers, lone surrogates.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/gu
// The same, apart from what ordinary writing needs: joiners in emoji and in the scripts that use them, and the emoji form.
const HIDDEN_IN_TEXT = /(?!(?<=[^\p{ASCII}\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])[\u200c\u200d]|(?<=\p{Emoji})\ufe0f)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/gu
const named = (char: string) => `‹U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}›`

/** A name (a branch, a file, a person) with every hidden character written out: two names that differ look different. */
export const plainName = (name: string) => name.replace(HIDDEN, named)
/** The same for a sentence. `lines`: a whole message, which keeps its lines and tabs. */
export const plainText = (text: string, lines = false) => text.replace(/\r\n/g, '\n')
  .replace(HIDDEN_IN_TEXT, (char) => lines && (char === '\n' || char === '\t') ? char : named(char))
