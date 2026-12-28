// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// A file beside its version before, in one column or in two (FileEditor.tsx loads it): the file's own editor
// (CodeMirrorEditor.tsx), with the changes drawn by @codemirror/merge. Only the file as it is now is edited; the version
// before and the removed lines are read. The text belongs to whoever shows the editor, as with the file's own.

import { historyField } from '@codemirror/commands'
import { Change, Chunk, diff, getChunks, getOriginalDoc, MergeView, presentableDiff, unifiedMergeView, updateOriginalDoc } from '@codemirror/merge'
import { EditorState, Prec, StateEffect, StateField, Text, type Transaction, type EditorSelection, type Extension, type Range as Marked } from '@codemirror/state'
import { BlockType, Decoration, EditorView, lineNumbers, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, type RefObject } from 'react'
import type { EditorProps } from '../components/CodeEditor'
import { plural } from '../format'
import { languageOf, MAX_COLOURED, tokensIn, type Token } from '../highlight'
import CodeMirrorEditor, { changesTo, colours, handOver, marks, takeOver, textOf, type Mount } from './CodeMirrorEditor'
import { placeOfRange, type Place } from './place'
import { FileConflicts, FileFollow } from './FileEditor'
import { followed } from './ownLines'
import type { EditorHandle } from './handle'
import './DiffEditor.css'

/** Lines `from` to `to`, counted from 0, `to` left out: equal when there are none. */
export type Lines = { from: number; to: number }
/** A change: its lines in the version before (`a`) and in the file (`b`). */
export type Block = { a: Lines; b: Lines }
/** Unchanged lines folded: where they start in each version. */
export type Fold = { a: number; b: number; count: number }
/** Two versions and what differs, as the server compared them. */
export type Compared = { before: string; now: string; blocks: Block[]; folds: Fold[] }
/** Where a change is drawn, in pixels from the top of what scrolls. */
export type Drawn = { block: number; top: number; bottom: number }

export type DiffHandle = {
  drawn: () => Drawn[]
  /** Whether lines still folded are among these characters. */
  folded: (from: number, to: number) => boolean
  focusRevert: (block: number) => boolean
  /** Put a block back as it was before, or all of them, in the text on screen only. */
  putBack: (block?: number) => void
  /** The passage selected in the version before, removed lines included: its bounds there, from 1, and the text. */
  before: () => { start: [number, number]; end: [number, number]; text: string; place: Place } | null
}

/** Beyond this many differing characters in a stretch, a coarser comparison: CodeMirror's own value for its diffs. */
const SCAN = { scanLimit: 500 }

const linesOf = (doc: Text, from: number, to: number): Lines => {
  const first = doc.lineAt(Math.min(from, doc.length)).number - 1
  return { from: first, to: from === to ? first : doc.lineAt(Math.min(to - 1, doc.length)).number }
}

/** The characters of a block in both versions, as one change that keeps the line breaks around it. */
function spanOf({ a, b }: Block, A: Text, B: Text): Change {
  const start = (doc: Text, line: number) => doc.line(line + 1).from
  if (a.to < A.lines && b.to < B.lines) return new Change(start(A, a.from), start(A, a.to), start(B, b.from), start(B, b.to))
  if (a.from && b.from) return new Change(start(A, a.from - 1) + A.line(a.from).length, A.length, start(B, b.from - 1) + B.line(b.from).length, B.length)
  return new Change(0, A.length, 0, B.length)
}

/** The server's blocks, with the words that differ in each. */
const changesIn = (blocks: Block[], A: Text, B: Text) => blocks.flatMap((block) => {
  const { fromA, toA, fromB, toB } = spanOf(block, A, B)
  return presentableDiff(A.sliceString(fromA, toA), B.sliceString(fromB, toB), SCAN)
    .map((part) => new Change(part.fromA + fromA, part.toA + fromA, part.fromB + fromB, part.toB + fromB))
})
const flat = (chunks: readonly Chunk[]) => chunks.flatMap((chunk) =>
  chunk.changes.map((part) => new Change(part.fromA + chunk.fromA, part.toA + chunk.fromA, part.fromB + chunk.fromB, part.toB + chunk.fromB)))

/** `initial` for the first comparison, of the whole texts; CodeMirror's own for the stretch around each edit after it. */
function diffFrom(initial: Change[] | undefined) {
  return { ...SCAN, override: (a: string, b: string) => {
    const first = initial
    initial = undefined
    return first ?? diff(a, b, SCAN)
  } }
}

/** The changes as the text is typed: CodeMirror's chunks, cut where a whole line between two changes is the same. */
function blocksIn(chunks: readonly Chunk[], A: Text, B: Text): Block[] {
  return chunks.flatMap((chunk) => {
    const whole: Block = { a: linesOf(A, chunk.fromA, chunk.toA), b: linesOf(B, chunk.fromB, chunk.toB) }
    const found: Block[] = []
    let start = { a: whole.a.from, b: whole.b.from }
    chunk.changes.forEach((part, i) => {
      const next = chunk.changes[i + 1]
      if (!next) return
      const end = chunk.fromB + part.toB, line = B.lineAt(Math.min(end, B.length))
      const same = line.from === end ? line : line.number < B.lines ? B.line(line.number + 1) : null
      if (!same || same.to >= chunk.fromB + next.fromB) return
      // The same line in the version before: as far from the end of the change.
      const other = A.lineAt(Math.min(A.length, chunk.fromA + part.toA + same.from - end)).number - 1
      found.push({ a: { from: start.a, to: other }, b: { from: start.b, to: same.number - 1 } })
      // The next change starts at the line it is on.
      start = { a: A.lineAt(Math.min(A.length, chunk.fromA + next.fromA)).number - 1, b: B.lineAt(Math.min(B.length, chunk.fromB + next.fromB)).number - 1 }
    })
    return [...found, { a: { from: start.a, to: whole.a.to }, b: { from: start.b, to: whole.b.to } }]
  })
}

/** "line 12" or "lines 12–14". */
const said = ({ from, to }: Lines) => to - from > 1 ? `lines ${from + 1}–${to}` : `line ${from + 1}`

/** What can be done with a change, when it is not Revert. `attributes`: put on its button. */
export type Act = { text: string; title: string; attributes?: Record<string, string> }
/** Those of each change, by its number among the server's blocks; null: the text is no longer the one it compared.
 * `stamp`: another one when they are others. */
export type Acts = { stamp: string; of: (index: number | null) => Act[] }

class Bar extends WidgetType {
  readonly buttons: (Act & { label: string })[]
  constructor(readonly className: string, text: string, label: string, title: string, readonly index: number,
    readonly height: number, readonly run: (index: number, button: number) => void, buttons?: (Act & { label: string })[]) {
    super()
    this.buttons = buttons ?? [{ text, label, title }]
  }
  eq(other: Bar) {
    return other.className === this.className && other.index === this.index && other.run === this.run && other.buttons.length === this.buttons.length
      && other.buttons.every((button, i) => { const mine = this.buttons[i]; return button.text === mine.text && button.label === mine.label && JSON.stringify(button.attributes) === JSON.stringify(mine.attributes) })
  }
  toDOM() {
    const row = document.createElement('div')
    row.className = this.className
    row.dataset.index = String(this.index)
    row.append(...this.buttons.map(({ text, label, title, attributes }, i) => {
      const button = document.createElement('button')
      Object.assign(button, { type: 'button', className: 'btn btn-small', textContent: text, title })
      button.setAttribute('aria-label', label)
      for (const name in attributes) button.setAttribute(name, attributes[name])
      button.addEventListener('mousedown', (event) => event.preventDefault())  // the caret and the scroll stay
      button.addEventListener('click', () => this.run(this.index, i))
      return button
    }))
    return row
  }
  get estimatedHeight() { return this.height }
  ignoreEvent() { return true }
}

/** Unchanged lines, folded or shown again: where they are in this version. */
type Run = { id: number; from: number; to: number; count: number; open: boolean }
/** Which runs are open; one left out is no longer unchanged. */
const setRuns = StateEffect.define<ReadonlyMap<number, boolean>>()
const stateOf = (runs: Run[]) => new Map(runs.map(({ id, open }) => [id, open]))
const sameRuns = (a: Run[], b: Run[]) => a.length === b.length && a.every((run, i) => run.id === b[i].id && run.open === b[i].open)

const runsField = (first: Run[], toggle: (id: number, open: boolean) => void) => {
  const show = (id: number) => toggle(id, true), hide = (id: number) => toggle(id, false)
  return StateField.define<Run[]>({
    create: () => first,
    update: (runs, transaction) => {
      let next = runs
      const { changes, selection } = transaction
      if (transaction.docChanged) next = next.filter(({ from, to }) => !changes.touchesRange(from, to))
        .map((run) => ({ ...run, from: changes.mapPos(run.from, 1), to: changes.mapPos(run.to, -1) }))
      for (const effect of transaction.effects) if (effect.is(setRuns))
        next = next.filter(({ id }) => effect.value.has(id)).map((run) => ({ ...run, open: effect.value.get(run.id)! }))
      // The caret, or a match of the search, never stays out of sight.
      const at = selection?.main
      if (at && next.some(({ open, from, to }) => !open && from <= at.from && at.to <= to))
        next = next.map((run) => run.from <= at.from && at.to <= run.to ? { ...run, open: true } : run)
      return next
    },
    provide: (field) => EditorView.decorations.compute([field], (state) => Decoration.set(state.field(field).map(({ id, from, to, count, open }) => open
      ? Decoration.widget({ block: true, side: -3, widget: new Bar('diff-hide', 'Hide', `Hide the ${plural(count, 'unchanged line')} shown here`, 'Fold these unchanged lines again', id, 0, hide) }).range(from)
      : Decoration.replace({ block: true, widget: new Bar('diff-show', `Show ${plural(count, 'unchanged line')}`, `Show ${plural(count, 'unchanged line')}`, '', id, 24, show) }).range(from, to)), true)),
  })
}

/** Side by side, Revert stands over the end of the line before its change: that line keeps clear of it, in both versions, so
 * that it wraps alike and they stay face to face. */
const besideRevert = (blocks: Block[], doc: Text, side: 'a' | 'b') => blocks.filter((block) => block[side].from > 0)
  .map((block) => Decoration.line({ class: 'diff-beside-revert' }).range(doc.line(block[side].from).from))
const setBeside = StateEffect.define<DecorationSet>()
const besideField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, transaction) => transaction.effects.reduce((now, effect) => effect.is(setBeside) ? effect.value : now, value),
  provide: (field) => EditorView.decorations.from(field),
})

/** `server`: the server's blocks, while the text is the one it compared; null: they are found as the text is typed. */
type Told = { server: Block[] | null; revertable: boolean; acts?: Acts }
const setTold = StateEffect.define<Told>()
/** `served`: for each block, its number among the server's, null when it is none of them. */
type Review = Told & { chunks: readonly Chunk[]; blocks: Block[]; served: (number | null)[] }

const IN_WORD = /[\p{L}\p{N}_]/u
/** The words that differ, whole: "50" and "51", not "0" and "1". A line that is new or removed as a whole is not marked.
 * Gives the characters of the document. */
function* words(chunk: Chunk, doc: Text, side: 'A' | 'B') {
  const start = chunk[`from${side}`]
  let last: { from: number; to: number } | null = null
  for (const part of chunk.changes) {
    const from = start + part[`from${side}`], to = Math.min(doc.length, start + part[`to${side}`])
    for (let at = from; at < to;) {
      const line = doc.lineAt(at), end = Math.min(to, line.to)
      if (end > at && (at > line.from || end < line.to)) {
        const { text } = line, inside = (i: number) => IN_WORD.test(text[i] ?? '') && IN_WORD.test(text[i - 1] ?? '')
        let first = at - line.from, past = end - line.from
        while (inside(first)) first--
        while (inside(past)) past++
        const found: { from: number; to: number } = { from: line.from + first, to: line.from + past }
        if (last && found.from <= last.to) last.to = Math.max(last.to, found.to)
        else { if (last) yield last; last = found }
      }
      at = line.to + 1
    }
  }
  if (last) yield last
}
const word = Decoration.mark({ class: 'diff-word' })
const wordMarks = (side: 'A' | 'B') => ViewPlugin.fromClass(class {
  decorations: DecorationSet
  chunks: readonly Chunk[] | undefined
  constructor(view: EditorView) { this.decorations = this.draw(view) }
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged || getChunks(update.state)?.chunks !== this.chunks) this.decorations = this.draw(update.view)
  }
  draw(view: EditorView) {
    const { from, to } = view.viewport, drawn: Marked<Decoration>[] = []
    this.chunks = getChunks(view.state)?.chunks
    for (const chunk of this.chunks ?? []) {
      if (chunk[`from${side}`] > to) break
      if (chunk[`to${side}`] < from) continue
      for (const part of words(chunk, view.state.doc, side)) drawn.push(word.range(part.from, part.to))
    }
    return Decoration.set(drawn, true)
  }
}, { decorations: (plugin) => plugin.decorations })

/** In one column, CodeMirror draws the removed lines as plain text: their numbers, colours and changed words are added. */
const removedLines = (before: Text, tokens: Token[], lineBefore: (doc: Text, at: number) => number | null) => ViewPlugin.fromClass(class {
  done = new WeakSet<Element>()
  constructor(readonly view: EditorView) { queueMicrotask(() => this.docViewUpdate(view)) }  // the first lines are drawn after it is made
  docViewUpdate(view: EditorView) {
    for (const box of view.contentDOM.querySelectorAll<HTMLElement>('.cm-deletedChunk')) {
      if (this.done.has(box)) continue
      const at = view.posAtDOM(box), chunk = getChunks(view.state)?.chunks.find((item) => item.fromB === at)
      if (!chunk) continue
      this.done.add(box)
      // A press there takes the focus out of the editor: else it takes the selection back, and typing would go to its caret.
      box.tabIndex = -1
      this.dress(box, chunk)
      // A very long removal is cut in its middle, until asked for.
      box.querySelector('.cm-collapsedLines')?.addEventListener('click', () => this.dress(box, chunk))
    }
  }
  dress(box: HTMLElement, chunk: Chunk) {
    const A = getOriginalDoc(this.view.state), { from, to } = linesOf(A, chunk.fromA, chunk.toA), changed = [...words(chunk, A, 'A')]
    const rows = [...box.querySelectorAll<HTMLElement>('.cm-deletedLine')], cut = box.querySelector('.cm-collapsedLines')
    rows.forEach((row, i) => {
      if (row.dataset.old) return
      const late = cut && cut.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING
      const number = late ? to - (rows.length - i) : from + i
      if (number < from || number >= to) return
      const line = A.line(number + 1), text = row.querySelector('del'), first = lineBefore(A, number)
      row.dataset.old = String((first ?? number) + 1)
      if (!text || !line.length) return
      // The colours were found in the version before as it was read.
      const shift = first === null ? 0 : line.from - before.line(first + 1).from
      // Cut wherever a colour or a changed word starts or ends.
      let low = first === null ? tokens.length : 0, high = tokens.length
      while (low < high) { const middle = (low + high) >> 1; if (tokens[middle].to + shift <= line.from) low = middle + 1; else high = middle }
      const own: Token[] = []
      for (; low < tokens.length && tokens[low].from + shift < line.to; low++) own.push({ ...tokens[low], from: tokens[low].from + shift, to: tokens[low].to + shift })
      const marked = changed.filter((part) => part.from < line.to && part.to > line.from)
      const cuts = [...new Set([line.from, line.to, ...[...own, ...marked].flatMap((part) => [part.from, part.to])])]
        .filter((at) => at >= line.from && at <= line.to).sort((a, b) => a - b)
      const holds = (part: { from: number; to: number }, at: number) => part.from <= at && at < part.to
      text.replaceChildren(...cuts.slice(0, -1).map((at, k) => {
        const piece = document.createElement('span'), token = own.find((token) => holds(token, at))
        piece.textContent = A.sliceString(at, cuts[k + 1])
        if (token) piece.className = 'tok-' + token.kind
        if (!marked.some((part) => holds(part, at))) return piece
        const changedWord = document.createElement('span')  // around the colour, which it would replace
        changedWord.className = 'diff-word'
        changedWord.append(piece)
        return changedWord
      }))
    })
  }
})
/** Text selected in the removed lines is the browser's: CodeMirror would copy or cut the caret's line instead. */
const removedCopy = Prec.highest(EditorView.domEventHandlers({
  copy: (event) => copyRemoved(event), cut: (event) => copyRemoved(event),
}))
function copyRemoved(event: ClipboardEvent) {
  const selection = window.getSelection(), at = selection?.anchorNode
  if (!selection || selection.isCollapsed || !(at instanceof Element ? at : at?.parentElement)?.closest('.cm-deletedChunk')) return false
  event.clipboardData?.setData('text/plain', selection.toString())
  event.preventDefault()
  return true
}

/** What the editor hands to the one that takes its place, in the other layout or with another version before. */
type Left = { compared: Compared; text: string; chunks: readonly Chunk[]; runs: [Run[], Run[]]; history: unknown; selection: EditorSelection; line: number; top: number; focused: boolean }

export default function DiffEditor({ split, compared, server, onBlocks, onRevert, acts, onAct, diff: api, file, conflicts, mine = false, ...props }: EditorProps & {
  /** The key of the file, when this stands for the file's own editor: names are followed there too. */
  file?: string
  /** The key of the file, where the conflicts of a merge can be settled in its text. */
  conflicts?: string
  /** As for the file's own editor: \cite and \ref are completed. */
  texPath?: string
  /** The version before on the left, the file on the right. */
  split: boolean
  /** What the text is first compared with. Another one is drawn anew: the caret, the undo history and the scroll stay. */
  compared: Compared
  /** The blocks as the server numbers them, while the text is the one it compared. */
  server: Block[] | null
  /** The changes, each time they are others. */
  onBlocks: (blocks: Block[]) => void
  /** Put a block back; none: it cannot be. */
  onRevert?: (block: Block, index: number) => void
  /** In place of Revert, these for each change, and what a click on one asks: the change, then the button, by number. */
  acts?: Acts
  onAct?: (block: number, button: number, served: number | null) => void
  /** What is typed outside the changes is the reader's own, and no change (ownLines.ts). */
  mine?: boolean
  diff: RefObject<DiffHandle | null>
}) {
  const own = useRef<EditorHandle>(null), handle = props.handle ?? own
  const { name } = props, told: Told = { server, revertable: !!onRevert || !!acts, acts }
  const live = useRef({ onBlocks, onRevert, onAct, told })
  useLayoutEffect(() => { live.current = { onBlocks, onRevert, onAct, told } })
  const left = useRef<Left | null>(null)
  const now = useRef<{ view: EditorView; review: StateField<Review>; runs: StateField<Run[]>; before: () => Text } | null>(null)
  const [A, tokens] = useMemo(() => {
    const language = languageOf(name), { before } = compared
    return [Text.of(before.split('\n')), language && before.length <= MAX_COLOURED ? tokensIn(before, language) : []] as const
  }, [compared.before])
  const drawings = useRef({ compared, count: 0 })
  if (drawings.current.compared !== compared) drawings.current = { compared, count: drawings.current.count + 1 }

  const box = useRef<HTMLElement>(null!)
  const mount: Mount = (parent, { doc, extensions }) => {
    box.current = parent.closest<HTMLElement>('.file-view')!  // found now: a ref above is not set yet, and is no longer when all is removed
    const same = left.current?.text === doc ? left.current : null, before = same ?? takeOver(handle, doc, true)
    left.current = null
    const B = Text.of(doc.split('\n')), { now: seen, blocks, folds } = compared
    // The version before, then with the lines the reader types: each has where its lines were (followed).
    const from = new WeakMap<Text, (at: number) => number | null>()
    const ahead = (text: string, last: Text) => {
      const { before, line } = followed(compared, text), doc = before === textOf(last) ? last : Text.of(before.split('\n'))
      from.set(doc, line)
      return doc
    }
    const lineBefore = (doc: Text, at: number) => (from.get(doc) ?? ((at: number) => at))(at)
    const A0 = mine ? ahead(doc, A) : A
    let initial: Change[] | undefined, runs: [Run[], Run[]]
    if (same?.compared === compared) { initial = flat(same.chunks); runs = same.runs }
    else {
      const S = Text.of(seen.split('\n')), changes = changesTo(seen, doc)
      const run = (doc: Text, first: number, count: number) => ({ from: doc.line(first + 1).from, to: doc.line(first + count).to, count, open: false })
      // With another comparison, the lines the reader had shown stay so, and those of the caret are never folded away.
      const stay = seen === doc && before ? [...same?.runs[1].filter((run) => run.open) ?? [], ...before.focused ? before.selection.ranges : []] : []
      const kept = folds.map((fold, id) => ({ id, a: run(A, fold.a, fold.count), b: run(S, fold.b, fold.count) }))
        .map(({ id, a, b }) => { const shown = { open: stay.some(({ from, to }) => from <= b.to && to >= b.from) }; return { id, a: { ...a, ...shown }, b: { ...b, ...shown } } })
        .filter(({ b }) => !changes.touchesRange(b.from, b.to))
      const own = A0 === A ? null : changesTo(textOf(A), textOf(A0))
      runs = [kept.map(({ id, a }) => ({ id, ...a, ...own && { from: own.mapPos(a.from, 1), to: own.mapPos(a.to, -1) } })), kept.map(({ id, b }) => ({ id, ...b, from: changes.mapPos(b.from, 1), to: changes.mapPos(b.to, -1) }))]
      initial = own ? undefined : changesIn(blocks, A, S)
      // Unsaved text: compared from the file as the server read it.
      if (initial && !changes.empty) initial = flat(Chunk.updateB(Chunk.build(A, S, diffFrom(initial)), A, B, changes, SCAN))
    }
    const toggle = (id: number, open: boolean) => {
      const { view, runs } = now.current!
      view.dispatch({ effects: setRuns.of(stateOf(view.state.field(runs)).set(id, open)) })
    }
    const revert = (index: number) => { const block = now.current!.view.state.field(review).blocks[index]; if (block) live.current.onRevert?.(block, index) }
    const act = (index: number, button: number) => live.current.onAct?.(index, button, now.current!.view.state.field(review).served[index] ?? null)
    const S = Text.of(seen.split('\n'))
    const original = (state: EditorState) => split ? other?.state.doc ?? A0 : getOriginalDoc(state)
    const read = (state: EditorState, { server, revertable, acts }: Told): Review => {
      const chunks = getChunks(state)?.chunks ?? [], A = original(state), found = server ?? blocksIn(chunks, A, state.doc)
      const served = server ? found.map((_, i) => i) : mine ? found.map(({ a, b }) => {
        const i = blocks.findIndex((block) => block.a.to - block.a.from === a.to - a.from && block.b.to - block.b.from === b.to - b.from
          && (a.to > a.from ? lineBefore(A, a.from) === block.a.from : lineBefore(A, a.from - 1) === block.a.from - 1 || lineBefore(A, a.from) === block.a.from))
        if (i < 0) return null
        for (let k = 0; k < b.to - b.from; k++) if (state.doc.line(b.from + k + 1).text !== S.line(blocks[i].b.from + k + 1).text) return null
        return i
      }) : []
      return { chunks, server, revertable, acts, blocks: found, served }
    }
    const review = StateField.define<Review>({
      create: (state) => read(state, live.current.told),
      update: (value, transaction) => {
        const told = transaction.effects.find((effect) => effect.is(setTold))?.value as Told | undefined
        if (told) return read(transaction.state, told)
        if (!transaction.docChanged && (getChunks(transaction.state)?.chunks ?? value.chunks) === value.chunks) return value
        return read(transaction.state, transaction.docChanged ? { ...value, server: null } : value)
      },
    })
    const bars = EditorView.decorations.compute([review], (state) => state.field(review).revertable ? Decoration.set([...split ? besideRevert(state.field(review).blocks, state.doc, 'b') : [], ...state.field(review).blocks.map(({ a, b }, index) => {
      const label = b.to > b.from ? 'Revert the change at ' + said(b) : 'Put back the removed ' + said(a), last = b.from >= state.doc.lines
      const { acts, served } = state.field(review)
      const buttons = acts?.of(served[index] ?? null).map((item) => ({ ...item, label: item.text + (b.to > b.from ? ' the change at ' + said(b) : ' the removal of ' + said(a)) }))
      return Decoration.widget({ block: true, side: last ? 2 : -2, widget: buttons ? new Bar('diff-revert diff-acts', '', '', '', index, split ? 0 : 30, act, buttons)
        : new Bar('diff-revert', 'Revert', label, 'Put this change back as it was before, and keep the others', index, split ? 0 : 30, revert) })
        .range(last ? state.doc.length : state.doc.line(b.from + 1).from)
    })], true) : Decoration.none)
    const runsB = runsField(runs[1], toggle), runsA = runsField(runs[0], toggle)
    let other: EditorView | null = null, both: MergeView | null = null
    const facing = ({ blocks, revertable }: Review) => other?.dispatch({ effects: setBeside.of(Decoration.set(revertable ? besideRevert(blocks, other.state.doc, 'a') : [], true)) })
    // Side by side, the lines are measured again when a font comes after the first drawing (they wrap otherwise), and the space
    // that keeps the two face to face after each change of height: MergeView skips one that comes while it is about to
    // measure. A change of none of its options is the way to ask it.
    const again = () => { other?.requestMeasure(); view.requestMeasure() }
    // Not for the spaces it has just set: measured again before their line is, they would come and go without end.
    const spaced = (transaction: Transaction) => !transaction.docChanged && transaction.effects.some((effect) => !effect.is(setRuns) && !effect.is(setBeside) && !effect.is(setTold))
    const level = EditorView.updateListener.of((update) => { if (update.heightChanged && !update.transactions.some(spaced)) both?.reconfigure({}) })
    const follow = EditorView.updateListener.of(({ state, startState, view, docChanged }) => {
      if (mine && other && docChanged) {
        const { doc } = other.state, next = ahead(textOf(state.doc), doc)
        if (next !== doc) { other.dispatch({ changes: changesTo(textOf(doc), textOf(next)) }); from.set(other.state.doc, from.get(next)!); return }  // called again for it
      }
      const value = state.field(review), chosen = state.field(runsB)
      // A run that a change has come into is no longer one.
      const spoilt = value.chunks === startState.field(review).chunks ? [] : chosen.filter(({ from, to }) => value.chunks.some((chunk) => chunk.fromB <= to && chunk.endB >= from))
      if (spoilt.length) queueMicrotask(() => { if (now.current?.view === view) view.dispatch({ effects: setRuns.of(stateOf(view.state.field(runsB).filter(({ id }) => !spoilt.some((run) => run.id === id)))) }) })
      if (other && !sameRuns(chosen, other.state.field(runsA))) other.dispatch({ effects: setRuns.of(stateOf(chosen)) })
      const shown = startState.field(review)
      if (value.blocks !== shown.blocks || value.revertable !== shown.revertable) facing(value)
      if (value.blocks !== shown.blocks) live.current.onBlocks(value.blocks)
    })
    const file: Extension = [extensions, review, bars, runsB, wordMarks('B'), follow, before ? historyField.init(() => before.history) : []]
    const config = { diffConfig: diffFrom(initial), gutter: false, highlightChanges: false }
    const own = EditorState.transactionExtender.of(({ docChanged, startState, newDoc }) => {
      if (!docChanged) return null
      const doc = getOriginalDoc(startState), next = ahead(textOf(newDoc), doc)
      return next === doc ? null : { effects: updateOriginalDoc.of({ doc: next, changes: changesTo(textOf(doc), textOf(next)) }) }
    })
    let view: EditorView, destroy: () => void
    if (split) {
      const merge = new MergeView({ parent, ...config, b: { doc: B, selection: before?.selection, extensions: [file, level] },
        a: { doc: A0, extensions: [marks, lineNumbers(), EditorView.lineWrapping, EditorState.tabSize.of(4), EditorState.readOnly.of(true), colours(name), runsA, besideField, level, wordMarks('A'),
          EditorView.contentAttributes.of({ 'aria-label': name + ' before the changes', 'aria-readonly': 'true' })] } })
      view = merge.b; other = merge.a; both = merge
      document.fonts.addEventListener('loadingdone', again)
      destroy = () => { document.fonts.removeEventListener('loadingdone', again); merge.destroy() }
    } else {
      view = new EditorView({ parent, state: EditorState.create({ doc: B, selection: before?.selection, extensions: [file, removedCopy, removedLines(A, tokens, lineBefore), mine ? own : [],
        unifiedMergeView({ original: A0, ...config, mergeControls: false, syntaxHighlightDeletions: false })] }) })
      destroy = () => view.destroy()
    }
    now.current = { view, review, runs: runsB, before: () => original(view.state) }
    if (split) {
      view.dispatch({ effects: setTold.of(live.current.told) })  // its chunks came after its state
      facing(view.state.field(review))
    }
    live.current.onBlocks(view.state.field(review).blocks)
    if (before?.focused) view.focus()  // at once: a key pressed before the next frame is not lost
    if (before) requestAnimationFrame(() => { if (now.current?.view === view) handle.current?.showLine(before.line, before.top) })
    return { view, scroller: box.current, destroy: () => {
      const { state } = view, line = handle.current?.lineInView() ?? 1
      left.current = { compared, text: textOf(state.doc), chunks: getChunks(state)?.chunks ?? [], history: state.field(historyField), selection: state.selection, line,
        runs: [other?.state.field(runsA) ?? runs[0].flatMap((run) => { const same = state.field(runsB).find(({ id }) => id === run.id); return same ? [{ ...run, open: same.open }] : [] }), state.field(runsB)],
        top: handle.current?.topInView(line) ?? 0, focused: view.hasFocus }
      handOver(handle, view, true)
      now.current = null
      destroy()
    } }
  }
  // Each time drawn: the same blocks are given again once the text typed is taken back.
  useEffect(() => {
    const { view, review } = now.current!
    const known = view.state.field(review)
    if (known.server !== server || known.revertable !== told.revertable || known.acts?.stamp !== told.acts?.stamp) view.dispatch({ effects: setTold.of(told) })
  })
  useImperativeHandle(api, () => ({
    before: () => {
      const selection = window.getSelection(), { view, before } = now.current!
      if (!selection?.rangeCount || selection.isCollapsed) return null
      const range = selection.getRangeAt(0).cloneRange(), A = before()
      let beside: EditorView | null = null, element = (node: Node) => node instanceof Element ? node : node.parentElement
      /** Where a point of the page is in the version before: beside the file, or in its removed lines. */
      const at = (node: Node, offset: number) => {
        const from = element(node), row = from?.closest<HTMLElement>('.cm-deletedLine[data-old]')
        if (row && view.dom.contains(row)) {
          const line = A.line(Math.min(A.lines, Number(row.dataset.old))), ahead = document.createRange()
          ahead.setStart(row, 0); ahead.setEnd(node, offset)
          return line.from + Math.min(line.length, ahead.toString().length)
        }
        const editor = from?.closest<HTMLElement>('.cm-editor'), other = editor && EditorView.findFromDOM(editor)
        return other && other !== view && box.current?.contains(editor) && other.contentDOM.contains(node) ? (beside = other).posAtDOM(node, offset) : null
      }
      const from = at(range.startContainer, range.startOffset), end = at(range.endContainer, range.endOffset)
      if (from === null || end === null || from >= end) return null
      const to = A.lineAt(end).from === end && end - 1 > from ? end - 1 : end, editor = beside as EditorView | null  // a whole line, without its break
      // The editor beside draws its lines again as it likes: they are asked for each time.
      const drawnNow = () => {
        if (editor?.dom.isConnected) {
          const first = editor.domAtPos(from, 1), last = editor.domAtPos(to, -1)
          range.setStart(first.node, first.offset); range.setEnd(last.node, last.offset)
        }
        return placeOfRange(range)
      }
      const bound = (place: number): [number, number] => { const line = A.lineAt(place); return [line.number, Array.from(line.text.slice(0, place - line.from)).length + 1] }
      return { start: bound(from), end: bound(to), text: A.sliceString(from, to),
        place: { rects: () => drawnNow().rects(), under: (element) => element.contains(view.dom), bringIntoView: (scroller) => drawnNow().bringIntoView(scroller), mark: () => drawnNow().mark() } }
    },
    drawn: () => {
      const { view, review } = now.current!, { doc } = view.state
      const origin = view.documentTop - box.current.getBoundingClientRect().top + box.current.scrollTop
      return view.state.field(review).blocks.map(({ b }, block) => {
        const first = view.lineBlockAt(b.from < doc.lines ? doc.line(b.from + 1).from : doc.length)
        if (b.to > b.from) return { block, top: origin + first.top, bottom: origin + view.lineBlockAt(doc.line(b.to).from).bottom }
        // Removed lines are drawn before the line that follows them; side by side they face an empty space.
        const parts = Array.isArray(first.type) ? first.type : [first], text = parts.find((part) => part.type === BlockType.Text) ?? first
        return { block, top: origin + first.top, bottom: origin + Math.max(text.top, first.top) }
      })
    },
    folded: (from, to) => now.current!.view.state.field(now.current!.runs).some((run) => !run.open && run.from < to && run.to > from),
    focusRevert: (block) => {
      const button = now.current!.view.contentDOM.querySelector<HTMLElement>(`.diff-revert[data-index="${block}"] button`)
      button?.focus({ preventScroll: true })
      return !!button
    },
    putBack: (index) => {
      const { view, review, before } = now.current!, B = view.state.doc, A = before(), { blocks } = view.state.field(review)
      view.dispatch({ userEvent: 'input', changes: blocks.filter((_, i) => index === undefined || i === index).map((block) => {
        const { fromA, toA, fromB, toB } = spanOf(block, A, B)
        return { from: fromB, to: toB, insert: A.slice(fromA, toA) }
      }) })
      view.focus()  // the button may have gone with the change; the text is now to save, or to undo
    },
  }), [])
  const drawing = (split ? 'two' : 'one') + drawings.current.count
  return <><CodeMirrorEditor key={drawing} {...props} handle={handle} mount={mount} rows={A.lines} className=" code-editor-diff" />
    {file && <FileFollow key={drawing + file} file={file} name={name} handle={handle} />}
    {conflicts && <FileConflicts key={drawing + 'conflicts'} file={conflicts} handle={handle} readOnly={!!props.readOnly} />}</>
}
