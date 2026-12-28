// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The text file editor, on CodeMirror 6 (FileEditor.tsx loads it). It draws only the lines shown, so
// nothing may read the text or a place from its elements: EditorHandle answers instead.

import { closeBrackets, insertBracket } from '@codemirror/autocomplete'
import { history, historyField, indentLess, indentMore, insertNewlineAndIndent, isolateHistory } from '@codemirror/commands'
import { bracketMatching, indentOnInput, indentService, indentUnit, syntaxTree } from '@codemirror/language'
import { diff, presentableDiff } from '@codemirror/merge'
import { openSearchPanel } from '@codemirror/search'
import { Annotation, ChangeSet, Compartment, EditorSelection, EditorState, RangeSet, StateEffect, StateField, Text, Transaction, type Extension, type Range as Marked } from '@codemirror/state'
import { Decoration, EditorView, GutterMarker, gutterLineClass, keymap, layer, lineNumbers, RectangleMarker, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { colourLines, EditorMargin, useMarginMode, useRevealLines, type EditorProps } from '../components/CodeEditor'
import { ErrorNote, modalOpen } from '../components/common'
import { shapeOf } from '../components/passageShapes'
import { languageOf, MAX_COLOURED, tokensIn, tokensOf, type Token } from '../highlight'
import { useInFront } from '../keptTabs'
import { actionOf } from '../shortcuts'
import type { EditorHandle } from './handle'
import { merge } from './merge'
import { centre } from './place'
import { editorKeys } from './keys'
import { fileSearch } from './search'
import { texComplete, texNamesOf } from './texComplete'
import './CodeMirrorEditor.css'

const texts = new WeakMap<Text, string>()
/** The whole text, kept with the document it is the text of. */
export function textOf(doc: Text): string {
  let text = texts.get(doc)
  if (text === undefined) texts.set(doc, text = doc.toString())
  return text
}

/** The lines marked: cited (`start`–`end`) and stopped at by the last compile, by their numbers. */
type Marks = { start: number; end: number; errors?: ReadonlySet<number> }
const setMarks = StateEffect.define<Marks>()
export const marks = StateField.define<Marks>({
  create: () => ({ start: 0, end: 0 }),
  update: (value, transaction) => transaction.effects.reduce((now, effect) => effect.is(setMarks) ? effect.value : now, value),
  provide: (field) => [
    EditorView.decorations.compute([field, 'doc'], (state) =>
      Decoration.set(linesMarked(state).map(({ at, error }) => (error ? errorLine : citedLine).range(at)), true)),
    gutterLineClass.compute([field, 'doc'], (state) =>
      RangeSet.of(linesMarked(state).map(({ at, error }) => (error ? errorNumber : citedNumber).range(at)), true)),
  ],
})
class NumberClass extends GutterMarker { constructor(readonly elementClass: string) { super() } }
const citedLine = Decoration.line({ class: 'cited-source-selected' }), errorLine = Decoration.line({ class: 'code-line-error' })
const citedNumber = new NumberClass('cited-line-number'), errorNumber = new NumberClass('error-line-number')

/** The passage a comment is being typed on (Reply); it follows its text. */
const setQuoted = StateEffect.define<{ from: number; to: number } | null>()
const quotedMark = Decoration.mark({ class: 'reply-quoted' })
const quoted = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, transaction) => transaction.effects.reduce((now, effect) => !effect.is(setQuoted) ? now
    : effect.value && effect.value.from < effect.value.to ? Decoration.set(quotedMark.range(effect.value.from, effect.value.to)) : Decoration.none,
  value.map(transaction.changes)),
  provide: (field) => EditorView.decorations.from(field),
})

/** Where the marked lines start, and which mark each has. */
function linesMarked(state: EditorState) {
  const { start, end, errors } = state.field(marks), found: { at: number; error: boolean }[] = []
  if (start) for (let line = start; line <= Math.min(end, state.doc.lines); line++) found.push({ at: state.doc.line(line).from, error: false })
  errors?.forEach((line) => { if (line >= 1 && line <= state.doc.lines) found.push({ at: state.doc.line(line).from, error: true }) })
  return found
}

const kinds = new Map<string, Decoration>()
const tokenMark = (kind: string) => {
  let mark = kinds.get(kind)
  if (!mark) kinds.set(kind, mark = Decoration.mark({ class: 'tok-' + kind }))
  return mark
}

const recolour = StateEffect.define<null>()
/** Longer than this (ms, half a frame), finding the colours waits for a pause in the typing (`PAUSE`). */
const SLOW = 8, PAUSE = 150

/** highlight.ts's colours: found in the whole text when it changes, drawn for the lines shown. In a text where that is
 * slow, the colours drawn follow the text as it is typed, and are found again at the next pause. */
export const colours = (name: string) => ViewPlugin.fromClass(class {
  tokens: Token[]
  decorations: DecorationSet
  cost = 0
  waiting = 0
  constructor(view: EditorView) { this.tokens = this.timed(view.state); this.decorations = this.draw(view) }
  destroy() { window.clearTimeout(this.waiting) }
  update(update: ViewUpdate) {
    const now = update.startState.field(marks) !== update.state.field(marks)
      || update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(recolour)))
    if (update.docChanged && !now && this.cost > SLOW) {
      window.clearTimeout(this.waiting)
      this.waiting = window.setTimeout(() => update.view.dispatch({ effects: recolour.of(null) }), PAUSE)
      this.tokens = this.tokens.map((token) => ({ ...token, from: update.changes.mapPos(token.from, 1), to: update.changes.mapPos(token.to, -1) })).filter((token) => token.from < token.to)
      this.decorations = this.draw(update.view)
      return
    }
    if (now || update.docChanged) { window.clearTimeout(this.waiting); this.tokens = this.timed(update.state) }
    if (now || update.docChanged || update.viewportChanged) this.decorations = this.draw(update.view)
  }
  timed(state: EditorState) {
    const start = performance.now(), tokens = this.find(state)
    this.cost = performance.now() - start
    return tokens
  }
  find(state: EditorState) {
    const text = textOf(state.doc), language = languageOf(name), { start, end } = state.field(marks)
    if (!language) return []
    if (text.length <= MAX_COLOURED) return tokensIn(text, language)
    return start ? tokensOf(colourLines(text, language, start, end)) : []  // a large source: its cited passage only
  }
  draw(view: EditorView) {
    const drawn: Marked<Decoration>[] = []
    for (const { from, to } of view.visibleRanges) {
      let low = 0, high = this.tokens.length  // the first token that ends after `from`
      while (low < high) {
        const middle = (low + high) >> 1
        if (this.tokens[middle].to <= from) low = middle + 1; else high = middle
      }
      for (; low < this.tokens.length && this.tokens[low].from < to; low++) {
        const token = this.tokens[low]
        drawn.push(tokenMark(token.kind).range(Math.max(from, token.from), Math.min(to, token.to)))
      }
    }
    return Decoration.set(drawn)
  }
}, { decorations: (plugin) => plugin.decorations })

const FOUR = '    '
/** One indentation as the file writes it: a tab, or the step most of its indented lines take; four spaces when none is.
 * `known`: the one in use, for a file open here. Several of it on a line (Tab pressed again) are not a longer one, and it
 * stays when nothing tells otherwise. `apart`: the lines being indented now, which tell nothing. */
function indentationOf(doc: Text, known?: string, apart?: (line: number) => boolean): string {
  const steps = new Map<string, number>()
  let before = 0, number = 0
  for (const line of doc.iterLines()) {
    if (apart?.(++number) || !line.trim()) continue
    const spaces = /^ */.exec(line)![0].length
    let step = line.startsWith('\t') ? '\t' : spaces - before > 1 ? ' '.repeat(spaces - before) : ''
    if (step && known && known !== '\t' && step !== '\t' && step.length % known.length === 0) step = known
    if (step) steps.set(step, (steps.get(step) ?? 0) + 1)
    before = spaces
  }
  const most = [...steps].sort((a, b) => b[1] - a[1])[0]
  if (!most) return known ?? FOUR
  // Seen once, 8 or 12 spaces are rather two or three times the four that Tab writes here.
  return !known && most[1] === 1 && most[0] !== '\t' && most[0].length % FOUR.length === 0 ? FOUR : most[0]
}

/** Set by the viewer (Reload, a block edited elsewhere), not typed here. */
const External = Annotation.define<boolean>()

export const changesTo = (now: string, next: string) =>
  ChangeSet.of(diff(now, next, { scanLimit: 500 }).map(({ fromA, toA, fromB, toB }) => ({ from: fromA, to: toA, insert: next.slice(fromB, toB) })), now.length)

/** Where `at` goes when the piece it is in is replaced: as many lines further in the new piece, at the same column. In a
 * file mostly rewritten that piece is large, and its edge is far from what was shown. Undefined outside such a piece. */
function placeIn(changes: ChangeSet, was: Text, doc: Text, at: number) {
  let place: number | undefined
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (at <= fromA || at >= toA) return
    const line = was.lineAt(at), number = doc.lineAt(fromB).number + line.number - was.lineAt(fromA).number
    if (number > doc.lineAt(toB).number) { place = toB; return }
    const to = doc.line(number)
    place = Math.max(fromB, Math.min(to.from + at - line.from, to.to, toB))
  })
  return place
}

/** Replaces the text by `next` where the two differ only, so that the caret, the scroll and the undo history stay.
 * `scanLimit` (CodeMirror's own for its diffs) bounds the search on texts with little in common: the pieces replaced
 * are then larger, the result is the same. A selection whose text is replaced becomes a caret: what comes in its place
 * was not selected by anyone. `reread`: nothing was unsaved and the file changed on the disk. Undo then takes back what was
 * typed here, and never gives an older file in silence. `before`: what it was, to mark the lines that changed. */
function replaceText(view: EditorView, next: string, reread: boolean, before?: string) {
  const now = textOf(view.state.doc)
  if (now === next) return
  const changes = changesTo(now, next)
  const { from, to, head } = view.state.selection.main
  const doc = Text.of(next.split('\n'))
  const caret = reread ? placeIn(changes, view.state.doc, doc, head) : undefined
  // Marked in the same step: another one, before the lines are measured, would lose the place shown.
  const effects: StateEffect<unknown>[] = before === undefined ? [] : [setUpdated.of(linesUpdated(before, doc))]
  if (reread && view.scrollDOM.clientHeight) {
    const top = view.scrollDOM.getBoundingClientRect().top - view.documentTop, first = view.lineBlockAtHeight(top)
    const at = placeIn(changes, view.state.doc, doc, first.from)
    if (at !== undefined) effects.push(EditorView.scrollIntoView(at, { y: 'start', yMargin: first.top - top }))
  }
  view.dispatch({ changes, effects,
    selection: caret !== undefined ? { anchor: caret } : from < to && changes.touchesRange(from, to) ? { anchor: changes.mapPos(head) } : undefined,
    annotations: [External.of(true), isolateHistory.of('full'), ...reread ? [Transaction.addToHistory.of(false)] : []] })
}

/** The lines that another program added or changed: marked from the text before, until the next edit. */
const setUpdated = StateEffect.define<DecorationSet>()
const updatedLine = Decoration.line({ class: 'code-line-updated' })
const updated = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, transaction) => transaction.effects.reduce((now, effect) => effect.is(setUpdated) ? effect.value : now,
    transaction.docChanged ? transaction.annotation(External) ? value.map(transaction.changes) : Decoration.none : value),
  provide: (field) => EditorView.decorations.from(field),
})
function linesUpdated(before: string, doc: Text): DecorationSet {
  const now = textOf(doc), starts = new Set<number>()
  for (const { fromA, toA, fromB, toB } of presentableDiff(before, now, { scanLimit: 500 })) {
    // Whole lines removed leave nothing to mark. Lines added after the end of one do not change that one.
    const removed = before.slice(fromA, toA), whole = (text: string, start: boolean, end: boolean) => start && text.endsWith('\n') || end && text.startsWith('\n')
    const starting = !fromB || now[fromB - 1] === '\n', ending = fromB === now.length || now[fromB] === '\n'
    if (fromB === toB && whole(removed, starting, ending)) continue
    const from = fromA === toA && !starting && now[fromB] === '\n' ? fromB + 1 : fromB
    const last = doc.lineAt(toB > from && now[toB - 1] === '\n' ? toB - 1 : Math.max(from, toB)).number
    for (let line = doc.lineAt(from).number; line <= last; line++) starts.add(doc.line(line).from)
  }
  return Decoration.set([...starts].map((at) => updatedLine.range(at)), true)
}

function codeMirrorHandle(view: EditorView, scroller: HTMLElement, listeners: Set<() => void>): EditorHandle {
  const { contentDOM: content } = view
  const clamp = (at: number) => Math.max(0, Math.min(at, view.state.doc.length))
  const blockOf = (line: number) => line >= 1 && line <= view.state.doc.lines ? view.lineBlockAt(view.state.doc.line(line).from) : null
  const topInView = (line: number) => {
    const block = blockOf(line)
    return block && view.documentTop + block.top - scroller.getBoundingClientRect().top
  }
  /** Draws the lines at the present scroll now, instead of at the next frame. */
  const draw = () => { view.requestMeasure(); view.lineBlockAtHeight(0) }
  const showLine = (line: number, top: number) => {
    // The height of a line never drawn is an estimate: each scroll draws the lines around the target, which corrects
    // it. The distance left shrinks at each turn, or the loop ends.
    for (let left = Infinity; ;) {
      draw()
      const now = topInView(line)
      if (now === null || Math.abs(now - top) < 0.5 || Math.abs(now - top) >= left) return
      left = Math.abs(now - top)
      scroller.scrollTop += now - top
    }
  }
  const text = () => textOf(view.state.doc)
  /** The boxes of the drawn part of a passage. */
  const marked = (from: number, to: number, origin: { left: number; top: number }) => {
    const { doc } = view.state, { from: first, to: last } = view.viewport
    if (to < first || from > last) return []
    const posOf = (at: number) => { const line = doc.lineAt(at); return { line: line.number, ch: at - line.from } }
    const rowOf = (line: number) => {
      const { node } = view.domAtPos(doc.line(line).from)
      return (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('.cm-line') ?? null
    }
    return shapeOf(rowOf, origin, { start: posOf(Math.max(from, first)), end: posOf(Math.min(to, last)) })?.rows ?? []
  }
  const focused = () => document.activeElement === content
  let shown: EditorSelection | null = null  // the last selection that `select` made
  return {
    text,
    selection: () => {
      const { from, to, head, anchor } = view.state.selection.main
      return { from, to, backward: head < anchor, focused: focused(), shown: view.state.selection === shown }
    },
    select: (from, to) => {
      content.focus({ preventScroll: true })
      view.dispatch({ selection: EditorSelection.single(clamp(to), clamp(from)) })
      shown = view.state.selection
    },
    focus: () => view.focus(),
    lineInView: () => {
      const { from } = view.state.selection.main, caret = view.state.doc.lineAt(from).number
      const shown = scroller.getBoundingClientRect(), block = view.lineBlockAt(from), top = view.documentTop
      if (top + block.bottom > shown.top && top + block.top < shown.bottom && (from > 0 || focused())) return caret
      const third = shown.top + shown.height / 3 - top
      if (third > view.lineBlockAt(view.state.doc.length).bottom) return caret  // the text ends above: no line is there
      return view.state.doc.lineAt(view.lineBlockAtHeight(third).from).number
    },
    topOfLine: (line) => {
      const top = topInView(line)
      return top === null ? null : top + scroller.getBoundingClientRect().top - view.scrollDOM.getBoundingClientRect().top + view.scrollDOM.scrollTop
    },
    topInView,
    showLine,
    reveal: (from, _to, onlyIfHidden = false) => {
      const line = view.state.doc.lineAt(clamp(from)).number, top = topInView(line)
      if (top === null || onlyIfHidden && top >= 0 && top < scroller.clientHeight) return
      showLine(line, scroller.clientHeight / 4)
    },
    boxesOf: (from, to) => {
      draw()
      const at = clamp(from), end = clamp(to)
      const first = view.viewport.from <= at && at <= view.viewport.to ? view.coordsAtPos(at, 1) : null
      // From the layer they are drawn on, which is in the editor even when something around it scrolls (DiffEditor.tsx).
      const { scrollDOM } = view, layer = scrollDOM.getBoundingClientRect(), line = view.lineBlockAt(at), origin = layer.top - scrollDOM.scrollTop
      return { top: (first ? first.top : view.documentTop + line.top) - origin,
        boxes: at === end ? [] : marked(at, end, { left: layer.left, top: origin }) }
    },
    onDrawn: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    placeOf: (start, stop) => {
      const line = view.state.doc.lineAt(clamp(start))
      const [from, to] = start === stop ? [line.from, line.to] : [clamp(start), clamp(stop)]
      let left: number | null = null  // where the passage starts across, once seen: kept while it is out of sight
      const rects = () => {
        draw()
        const { from: first, to: last } = view.viewport, found: DOMRect[] = []
        /** The lines of the passage from `a` to `b`, which are not drawn: where they would be. */
        const undrawn = (a: number, b: number) => {
          const top = view.documentTop + view.lineBlockAt(clamp(a)).top, bottom = view.documentTop + view.lineBlockAt(clamp(b)).bottom
          found.push(new DOMRect(left ?? content.getBoundingClientRect().left, top, 1, bottom - top))
        }
        if (from < first) undrawn(from, Math.min(to, first - 1))
        if (to >= first && from <= last) {
          const start = view.domAtPos(clamp(Math.max(from, first)), 1), end = view.domAtPos(clamp(Math.min(to, last)), -1)
          const range = document.createRange()
          range.setStart(start.node, start.offset)
          range.setEnd(end.node, end.offset)
          const seen = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 || rect.height > 0)
          if (!seen.length) {  // an empty line
            const at = view.coordsAtPos(clamp(from))
            if (at) seen.push(new DOMRect(at.left, at.top, 0, at.bottom - at.top))
          }
          if (from >= first && seen.length) left = seen[0].left
          found.push(...seen)
        }
        if (to > last) undrawn(Math.max(from, last + 1), to)
        if (!found.length) undrawn(from, to)
        return found
      }
      return {
        rects,
        under: (element) => element.contains(scroller),
        bringIntoView: () => {
          const { from: first, to: last } = view.viewport
          if (to < first || to > last) {
            showLine(view.state.doc.lineAt(clamp(to)).number, scroller.clientHeight / 2)
            draw()
            const shown = scroller.getBoundingClientRect()
            scroller.scrollTop += rects().at(-1)!.bottom - (shown.top + shown.height / 2)
          } else centre(rects().at(-1)!.bottom, scroller)
        },
        mark: () => {
          view.dispatch({ effects: setQuoted.of({ from: clamp(from), to: clamp(to) }) })
          return () => { if (scroller.isConnected) view.dispatch({ effects: setQuoted.of(null) }) }
        },
      }
    },
    scroller: () => scroller,
  }
}

const unit = new Compartment()
/** Indent as the file is indented now. `lines`: the selected lines are about to be indented. */
function fileUnit(view: EditorView, lines = false) {
  const { doc, selection } = view.state
  const chosen = lines ? selection.ranges.map(({ from, to }) => [doc.lineAt(from).number, doc.lineAt(to).number]) : []
  const now = indentationOf(doc, view.state.facet(indentUnit), (line) => chosen.some(([first, last]) => first <= line && line <= last))
  if (view.state.facet(indentUnit) !== now) view.dispatch({ effects: unit.reconfigure(indentUnit.of(now)) })
}

/** The grammars that know how a new line is indented; for the other languages, and until this one is loaded, it is
 * indented as the line above. The colours stay highlight.ts's. */
const grammar = new Compartment()
const GRAMMARS: { [language: string]: () => Promise<Extension> } = {
  python: async () => (await import('@codemirror/lang-python')).pythonLanguage,
  julia: async () => [(await import('@plutojl/lang-julia')).juliaLanguage, openDefinition],
}
/** After `function f(x)` or `macro m(x)` whose `end` is not written yet: the grammar has no definition there, only the
 * keyword on its own, and would not indent. */
const openDefinition = indentService.of((context, pos) => {
  const { from } = context.state.doc.lineAt(pos)
  let open = false
  syntaxTree(context.state).iterate({ from, to: pos, enter: ({ name, node }) => {
    if ((name === 'function' || name === 'macro') && node.from >= from && node.nextSibling && !node.parent?.name.endsWith('Definition')) open = true
  } })
  return open ? context.lineIndent(pos, -1) + context.unit : undefined
})

/** What brings its closing half when typed: brackets and `"` everywhere, never `$`. `'` too in code, but not where it is
 * also written alone: an apostrophe in prose, a transpose in Julia (`(A * B)'`), a lifetime in Rust. */
const pairsOf = (name: string) => {
  const language = languageOf(name), brackets = ['(', '[', '{', '"']
  if (language === 'python') brackets.push("'", '"""', "'''")
  else if (language === 'julia') brackets.push('"""')
  else if (language && !['latex', 'paper', 'bibtex', 'rust'].includes(language)) brackets.push("'")
  return EditorState.languageData.of(() => [{ closeBrackets: { brackets } }])
}

/** A bracket typed on whole lines selected by clicks or with Shift+↓, whose last line break is selected too, goes around
 * their text: its closing half does not start the next line. */
const aroundLines = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view, { doc, selection } = state
  if (view.compositionStarted || state.readOnly || from !== selection.main.from || to !== selection.main.to) return false
  const ranges = selection.ranges.map((range) => {
    if (range.empty || doc.lineAt(range.to).from !== range.to) return range
    return range.anchor < range.head ? EditorSelection.range(range.anchor, range.head - 1) : EditorSelection.range(range.anchor - 1, range.head)
  })
  if (ranges.every((range, i) => range === selection.ranges[i])) return false
  const typed = insertBracket(state.update({ selection: EditorSelection.create(ranges, selection.mainIndex) }).state, text)
  if (!typed) return false
  view.dispatch({ changes: typed.changes, selection: typed.selection, effects: typed.effects, scrollIntoView: true, userEvent: 'input.type' })
  return true
})

/** The bracket at the caret and the one that goes with it, while the caret is in the text. */
const framed = new Compartment()

/** The carets and selections other than the first, which the browser does not draw. */
const otherSelections = layer({
  above: true, class: 'code-editor-selections',
  update: (update) => update.docChanged || update.selectionSet || update.geometryChanged || update.viewportChanged,
  markers: (view) => view.state.selection.ranges.filter((range) => range !== view.state.selection.main)
    .flatMap((range) => RectangleMarker.forRange(view, range.empty ? 'code-editor-caret' : 'code-editor-selected', range)),
})

function insertUnit(view: EditorView) {
  view.dispatch(view.state.update(view.state.replaceSelection(view.state.facet(indentUnit)), { scrollIntoView: true, userEvent: 'input' }))
  return true
}

/** What an editor hands to the one that takes its place at once in the same viewer (its `handle`): that of the file, or that
 * of the file with its changes (DiffEditor.tsx, `diff`). The caret, the undo history, the scroll and the focus go on. */
type Handed = { diff: boolean; text: string; history: unknown; selection: EditorSelection; line: number; top: number; focused: boolean }
const handed = new WeakMap<object, Handed>()
export function handOver(handle: RefObject<EditorHandle | null>, view: EditorView, diff: boolean) {
  const line = handle.current?.lineInView() ?? 1
  handed.set(handle, { diff, text: textOf(view.state.doc), history: view.state.field(historyField), selection: view.state.selection, line, top: handle.current?.topInView(line) ?? 0, focused: view.hasFocus })
  queueMicrotask(() => handed.delete(handle))  // no other editor came in the same drawing
}
export const takeOver = (handle: RefObject<EditorHandle | null> | undefined, text: string, diff: boolean) => {
  const left = handle && handed.get(handle)
  if (!left || left.diff === diff) return undefined
  if (left.text === text) return left
  // The file changed in the same drawing: as when it does under one editor (replaceText).
  const from = EditorState.create({ doc: left.text, selection: left.selection, extensions: [history(), historyField.init(() => left.history), EditorState.allowMultipleSelections.of(true)] })
  const { doc } = from, { state, changes } = from.update({ changes: changesTo(left.text, text), annotations: [isolateHistory.of('full'), Transaction.addToHistory.of(false)] })
  const line = doc.line(Math.min(left.line, doc.lines)).from
  return { ...left, text, history: state.field(historyField), selection: state.selection, line: state.doc.lineAt(changes.mapPos(line)).number }
}

/** Puts the editor of a text in the page; DiffEditor.tsx has its own, with the version before. `scroller`: what scrolls it. */
export type Mount = (parent: HTMLElement, state: { doc: string; extensions: Extension; selection?: EditorSelection }) => { view: EditorView; scroller: HTMLElement; destroy: () => void }
const alone: Mount = (parent, state) => {
  const view = new EditorView({ parent, state: EditorState.create(state) })
  return { view, scroller: view.scrollDOM, destroy: () => view.destroy() }
}

export default function CodeMirrorEditor({ name, value, onChange, autoFocus = false, lines, onSyncClick, onNumber, errorLines, caret, overlay, margin = false, handle, readOnly = false, mount = alone, className = '', rows = 0, texPath, before, disk }: EditorProps & { mount?: Mount; className?: string
  /** Leave room for the numbers of this many lines at least. */
  rows?: number
  /** A LaTeX file of the workspace, by its path, or of the linked folder, by its key: \cite and \ref are completed. */
  texPath?: string }) {
  const box = useRef<HTMLDivElement>(null), texNow = useRef(texPath)
  texNow.current = texPath ?? texNow.current
  const [parts] = useState(() => {
    const over = document.createElement('div')
    over.className = 'code-editor-over'
    return { over, named: new Compartment(), view: { current: null as EditorView | null } }
  })
  const { over, named, view } = parts
  const live = useRef({ onChange, onSyncClick, onNumber })
  useLayoutEffect(() => { live.current = { onChange, onSyncClick, onNumber } })
  // The texts given to onChange that have not come back as `value` yet: one that comes back late is not a change.
  const sent = useRef([value])
  const [count, setCount] = useState(() => value.split(/\r\n?|\n/).length)
  const [editor, setEditor] = useState<EditorHandle>()

  const namedAs = (name: string) => [colours(name), pairsOf(name), EditorView.contentAttributes.of({ 'aria-label': readOnly ? name : `Edit ${name}`, ...(readOnly && { 'aria-readonly': 'true' }) }), EditorState.readOnly.of(readOnly)]
  useLayoutEffect(() => {
    const listeners = new Set<() => void>()
    let pressed: EditorSelection | null = null  // the selection when the pointer went down
    const numbered = (act: (line: number, event: MouseEvent) => boolean) => (view: EditorView, { from }: { from: number }, event: Event) => {
      const line = view.state.doc.lineAt(from), text = !!live.current.onNumber && !!line.text.trim()
      if (event.type === 'mouseover' && event.target instanceof HTMLElement) {
        event.target.title = text ? `Comment on line ${line.number}` : ''
        event.target.classList.toggle('commented-line-number', text)
      }
      return text && act(line.number, event as MouseEvent)
    }
    const numbers = lineNumbers({ domEventHandlers: {
      mouseover: numbered(() => false),
      mousedown: numbered((line, event) => {
        if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false
        event.preventDefault()  // the bubble takes the keyboard
        live.current.onNumber!(line)
        return true
      }),
    } })
    const left = mount === alone ? takeOver(handle, value, false) : undefined
    const { view: made, scroller, destroy } = mount(box.current!, { doc: value, selection: left?.selection, extensions: [
      left ? historyField.init(() => left.history) : [], history(), marks, quoted, updated, numbers, EditorView.lineWrapping, EditorState.tabSize.of(4), named.of(namedAs(name)),
      unit.of(indentUnit.of(indentationOf(Text.of(value.split(/\r\n?|\n/))))), grammar.of([]), aroundLines, closeBrackets(), framed.of([]), indentOnInput(), fileSearch, texPath ? texComplete(() => texNamesOf(texNow.current!)) : [],
      EditorView.focusChangeEffect.of((_, focusing) => framed.reconfigure(focusing ? bracketMatching() : [])),
      // Cmd+click goes to the PDF.
      EditorState.allowMultipleSelections.of(true), EditorView.clickAddsSelectionRange.of((event) => event.altKey), otherSelections,
      keymap.of([
        // Escape, then Tab, leaves the editor (CodeMirror's own rule).
        { key: 'Tab', run: (view) => { if (view.state.readOnly) return false; fileUnit(view, true); return view.state.selection.main.empty ? insertUnit(view) : indentMore(view) },
          shift: (view) => { fileUnit(view, true); return indentLess(view) } },
        { key: 'Enter', run: (view) => { fileUnit(view); return insertNewlineAndIndent(view) }, shift: insertNewlineAndIndent },
        ...editorKeys,
      ]),
      EditorView.domEventHandlers({
        // What was redrawn without the focus (colours, a reload) may have moved the browser's caret: the editor's own is put back.
        focus: (_, view) => { view.focus() },
        click: (event, view) => {
          const go = live.current.onSyncClick
          if (go && (event.metaKey || event.ctrlKey)) go(view.state.doc.lineAt(view.state.selection.main.from).number)
        },
        // Only text that was already selected when the pointer went down can be dragged elsewhere. The browser also starts
        // a drag on text selected by the same gesture, when CodeMirror wrongly takes the press for one in the selection
        // (the page had none left): the text would move instead of being selected.
        mousedown: (_, view) => { pressed = view.state.selection },
        dragstart: (_, view) => !pressed?.eq(view.state.selection),
      }),
      EditorView.updateListener.of((update) => {
        // Later, because a place read while React renders can draw lines.
        if (update.geometryChanged || update.viewportChanged) queueMicrotask(() => listeners.forEach((listener) => listener()))
        if (update.geometryChanged) over.style.height = update.view.contentHeight + 'px'
        if (update.docChanged) {
          setCount(update.state.doc.lines)
          if (!update.transactions.some((transaction) => transaction.annotation(External))) {
            const text = textOf(update.state.doc)
            sent.current.push(text)
            live.current.onChange(text)
          }
        }
        // As a text field says its selection changed, for Reply (ReplyQuote.tsx).
        if (update.selectionSet) queueMicrotask(() => update.view.contentDOM.dispatchEvent(new Event('select', { bubbles: true })))
      }),
    ] })
    made.scrollDOM.append(over)
    view.current = made
    setCount(made.state.doc.lines)
    const own = codeMirrorHandle(made, scroller, listeners)
    setEditor(own)
    if (handle) handle.current = own  // now, before the viewer's own effects read it
    if (left) { if (left.focused) made.focus(); own.showLine(left.line, left.top) }
    return () => { if (handle && mount === alone) handOver(handle, made, false); destroy(); view.current = null; if (handle) handle.current = null }
  }, [])  // the view lives as long as the component: what changes afterwards is told to it below

  // Before a new text: a step after it, before the lines are measured, would lose the place shown.
  const start = lines?.start ?? 0, end = lines?.end ?? 0
  useLayoutEffect(() => { view.current?.dispatch({ effects: setMarks.of({ start, end, errors: errorLines }) }) }, [start, end, errorLines])
  /** The version before that the marked lines are told from. */
  const marked = useRef<string | undefined>(undefined)
  /** The text shown and that of the disk, when last drawn. */
  const drawn = useRef({ value, disk })
  useLayoutEffect(() => {
    const was = drawn.current
    drawn.current = { value, disk }
    if (value === was.value) return
    const late = sent.current.indexOf(value)
    if (late >= 0) { sent.current.splice(0, late); return }
    sent.current = [value]
    if (!view.current) return
    // Read again from the disk, or merged with it: no step to undo, or Cmd+Z would drop what the disk brought.
    // The disk's text in place of one that had more is what the reader chose, and can be undone.
    const reread = disk !== was.disk && (value !== disk || was.value === was.disk || merge(was.disk ?? '', was.value, value)?.text === value)
      || value === disk && was.value === was.disk
    replaceText(view.current, value.replace(/\r\n?/g, '\n'), reread, before)
    marked.current = before
  }, [value, disk])
  useLayoutEffect(() => {
    const editor = view.current
    if (!editor || marked.current === before) return
    marked.current = before
    editor.dispatch({ effects: setUpdated.of(before === undefined ? Decoration.none : linesUpdated(before, editor.state.doc)) })
  }, [before])
  useLayoutEffect(() => { view.current?.dispatch({ effects: named.reconfigure(namedAs(name)) }) }, [name, readOnly])
  useEffect(() => {
    let wanted = true
    const load = GRAMMARS[languageOf(name) ?? '']
    const use = (language: Extension) => { if (wanted) view.current?.dispatch({ effects: grammar.reconfigure(language) }) }
    if (load) load().then(use, () => use([])); else use([])
    return () => { wanted = false }
  }, [name, view])

  useRevealLines(box, lines, editor)
  useLayoutEffect(() => { if (autoFocus) editor?.focus() }, [autoFocus, editor])
  useLayoutEffect(() => {
    if (!caret || !editor || !view.current) return
    const { doc } = view.current.state, at = caret.line <= doc.lines ? doc.line(caret.line).from : doc.length
    editor.select(at, at)
    editor.showLine(caret.line, editor.scroller()!.clientHeight / 3)
  }, [caret, editor])  // once per double-click: `caret` is a new object each time
  // A tab kept behind another is not measured: measured again when it comes back in front.
  const inFront = useInFront()
  useLayoutEffect(() => { if (inFront) view.current?.requestMeasure() }, [inFront])
  // Find in this file, unless a field outside the editor has the focus (the message box: then the browser's search). The
  // browser alone would miss the lines not drawn.
  useEffect(() => {
    if (!inFront) return
    const keys = (event: KeyboardEvent) => {
      if (event.defaultPrevented || modalOpen() || actionOf(event) !== 'find') return
      const field = document.activeElement?.matches('input, textarea, select, [contenteditable="true"]')
      if (field && !view.current?.dom.contains(document.activeElement)) return
      if (view.current) { event.preventDefault(); openSearchPanel(view.current) }
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [inFront, view])

  const marginMode = useMarginMode(box, margin)
  return <>
    {lines && lines.end > count && <ErrorNote>The citation extends past the end of this file.</ErrorNote>}
    <div ref={box} className={'code-editor code-editor-cm' + className + (marginMode ? ' code-editor-margin-' + marginMode : '')}
      style={{ '--gutter': Math.max(2, String(Math.max(count, rows)).length) + 'ch' } as CSSProperties}>
      {createPortal(<EditorMargin.Provider value={marginMode}>{overlay}</EditorMargin.Provider>, over)}
    </div>
  </>
}
