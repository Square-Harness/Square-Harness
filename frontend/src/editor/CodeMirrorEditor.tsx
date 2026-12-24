// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The text file editor on CodeMirror 6, with CodeEditor's properties and look. It draws only the lines shown, so
// nothing may read the text or a place from its elements: EditorHandle answers instead.

import { defaultKeymap, history, historyKeymap, indentLess, indentMore, isolateHistory } from '@codemirror/commands'
import { indentUnit } from '@codemirror/language'
import { diff } from '@codemirror/merge'
import { Annotation, Compartment, EditorSelection, EditorState, RangeSet, StateEffect, StateField, type Range as Marked, type Text } from '@codemirror/state'
import { Decoration, EditorView, GutterMarker, gutterLineClass, keymap, lineNumbers, RectangleMarker, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { colourLines, EditorMargin, useMarginMode, useRevealLines, type EditorProps } from '../components/CodeEditor'
import { ErrorNote } from '../components/common'
import { colour, languageOf, MAX_COLOURED, tokensOf, type Token } from '../highlight'
import { useInFront } from '../keptTabs'
import type { EditorHandle } from './handle'
import './CodeMirrorEditor.css'

const texts = new WeakMap<Text, string>()
/** The whole text, kept with the document it is the text of. */
function textOf(doc: Text): string {
  let text = texts.get(doc)
  if (text === undefined) texts.set(doc, text = doc.toString())
  return text
}

/** The lines marked: cited (`start`–`end`) and stopped at by the last compile, by their numbers. */
type Marks = { start: number; end: number; errors?: ReadonlySet<number> }
const setMarks = StateEffect.define<Marks>()
const marks = StateField.define<Marks>({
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

/** highlight.ts's colours: found in the whole text when it changes, drawn for the lines shown. */
const colours = (name: string) => ViewPlugin.fromClass(class {
  tokens: Token[]
  decorations: DecorationSet
  constructor(view: EditorView) { this.tokens = this.find(view.state); this.decorations = this.draw(view) }
  update(update: ViewUpdate) {
    const again = update.docChanged || update.startState.field(marks) !== update.state.field(marks)
    if (again) this.tokens = this.find(update.state)
    if (again || update.viewportChanged) this.decorations = this.draw(update.view)
  }
  find(state: EditorState) {
    const text = textOf(state.doc), language = languageOf(name), { start, end } = state.field(marks)
    if (!language) return []
    if (text.length <= MAX_COLOURED) return tokensOf(colour(text, language))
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

/** One indentation as the file writes it: a tab, or the step most of its indented lines take; four spaces when none is. */
function indentationOf(doc: Text): string {
  const steps = new Map<string, number>()
  let before = 0
  for (const line of doc.iterLines()) {
    if (!line.trim()) continue
    const spaces = /^ */.exec(line)![0].length
    const step = line.startsWith('\t') ? '\t' : spaces - before > 1 ? ' '.repeat(spaces - before) : ''
    if (step) steps.set(step, (steps.get(step) ?? 0) + 1)
    before = spaces
  }
  return [...steps].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '    '
}

/** Set by the viewer (Reload, a block edited elsewhere), not typed here. */
const External = Annotation.define<boolean>()

/** Replaces the text by `next` where the two differ only, so that the caret, the scroll and the undo history stay.
 * `scanLimit` (CodeMirror's own for its diffs) bounds the search on texts with little in common: the pieces replaced
 * are then larger, the result is the same. */
function replaceText(view: EditorView, next: string) {
  const now = textOf(view.state.doc)
  if (now === next) return
  view.dispatch({ changes: diff(now, next, { scanLimit: 500 }).map(({ fromA, toA, fromB, toB }) => ({ from: fromA, to: toA, insert: next.slice(fromB, toB) })),
    annotations: [External.of(true), isolateHistory.of('full')] })
}

function codeMirrorHandle(view: EditorView): EditorHandle {
  const { scrollDOM: scroller, contentDOM: content } = view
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
  const focused = () => document.activeElement === content
  return {
    text,
    selection: () => {
      const { from, to, head, anchor } = view.state.selection.main
      return { from, to, backward: head < anchor, focused: focused() }
    },
    select: (from, to) => {
      content.focus({ preventScroll: true })
      view.dispatch({ selection: EditorSelection.single(clamp(to), clamp(from)) })
    },
    focus: () => view.focus(),
    lineInView: () => {
      const { from } = view.state.selection.main, caret = view.state.doc.lineAt(from).number
      const shown = scroller.getBoundingClientRect(), block = view.lineBlockAt(from), top = view.documentTop
      if (top + block.bottom > shown.top && top + block.top < shown.bottom && (from > 0 || focused())) return caret
      return view.state.doc.lineAt(view.lineBlockAtHeight(shown.top + shown.height / 3 - top).from).number
    },
    topOfLine: (line) => {
      const top = topInView(line)
      return top === null ? null : top + scroller.scrollTop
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
      return RectangleMarker.forRange(view, '', EditorSelection.range(clamp(from), clamp(to)))
        .map(({ left, top, width, height }) => ({ left, top, width: Math.max(4, width ?? 0), height })).sort((a, b) => a.top - b.top)
    },
    rangeOf: (from, to) => {
      draw()
      const drawn = view.viewport
      if (from === to) { const line = view.state.doc.lineAt(clamp(from)); from = line.from; to = line.to }
      if (to < drawn.from || from > drawn.to) return null
      const start = view.domAtPos(Math.max(from, drawn.from), 1), end = view.domAtPos(Math.min(to, drawn.to), -1)
      const range = document.createRange()
      range.setStart(start.node, start.offset)
      range.setEnd(end.node, end.offset)
      return range
    },
    scroller: () => scroller,
  }
}

const unit = new Compartment()
/** Indent as the file is indented now. */
const fileUnit = (view: EditorView) => view.dispatch({ effects: unit.reconfigure(indentUnit.of(indentationOf(view.state.doc))) })
function insertUnit(view: EditorView) {
  view.dispatch(view.state.update(view.state.replaceSelection(view.state.facet(indentUnit)), { scrollIntoView: true, userEvent: 'input' }))
  return true
}

const unbound = new Set(['Mod-Enter'])  // saves and compiles (FileView)

export default function CodeMirrorEditor({ name, value, onChange, autoFocus = false, lines, onSyncClick, errorLines, caret, overlay, margin = false, handle }: EditorProps) {
  const box = useRef<HTMLDivElement>(null)
  const [parts] = useState(() => {
    const over = document.createElement('div')
    over.className = 'code-editor-over'
    return { over, named: new Compartment(), view: { current: null as EditorView | null } }
  })
  const { over, named, view } = parts
  const live = useRef({ onChange, onSyncClick })
  useLayoutEffect(() => { live.current = { onChange, onSyncClick } })
  // The texts given to onChange that have not come back as `value` yet: one that comes back late is not a change.
  const sent = useRef([value])
  const [count, setCount] = useState(() => value.split(/\r\n?|\n/).length)
  const [editor, setEditor] = useState<EditorHandle>()

  const namedAs = (name: string) => [colours(name), EditorView.contentAttributes.of({ 'aria-label': `Edit ${name}` })]
  useLayoutEffect(() => {
    const made = new EditorView({ parent: box.current!, state: EditorState.create({ doc: value, extensions: [
      history(), marks, lineNumbers(), EditorView.lineWrapping, EditorState.tabSize.of(4), named.of(namedAs(name)),
      unit.of([]),
      keymap.of([
        // Escape, then Tab, leaves the editor (CodeMirror's own rule).
        { key: 'Tab', run: (view) => { fileUnit(view); return view.state.selection.main.empty ? insertUnit(view) : indentMore(view) },
          shift: (view) => { fileUnit(view); return indentLess(view) } },
        ...historyKeymap, ...defaultKeymap.filter((binding) => !unbound.has(binding.key ?? '')),
      ]),
      EditorView.domEventHandlers({ click: (event, view) => {
        const go = live.current.onSyncClick
        if (go && (event.metaKey || event.ctrlKey)) go(view.state.doc.lineAt(view.state.selection.main.from).number)
      } }),
      EditorView.updateListener.of((update) => {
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
    ] }) })
    made.scrollDOM.append(over)
    view.current = made
    setCount(made.state.doc.lines)
    const own = codeMirrorHandle(made)
    setEditor(own)
    if (handle) handle.current = own  // now, before the viewer's own effects read it
    return () => { made.destroy(); view.current = null; if (handle) handle.current = null }
  }, [])  // the view lives as long as the component: what changes afterwards is told to it below

  useLayoutEffect(() => {
    const late = sent.current.indexOf(value)
    if (late >= 0) { sent.current.splice(0, late); return }
    sent.current = [value]
    if (view.current) replaceText(view.current, value.replace(/\r\n?/g, '\n'))
  }, [value])
  const start = lines?.start ?? 0, end = lines?.end ?? 0
  useLayoutEffect(() => { view.current?.dispatch({ effects: setMarks.of({ start, end, errors: errorLines }) }) }, [start, end, errorLines])
  useLayoutEffect(() => { view.current?.dispatch({ effects: named.reconfigure(namedAs(name)) }) }, [name])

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

  const marginMode = useMarginMode(box, margin)
  return <>
    {lines && lines.end > count && <ErrorNote>The citation extends past the end of this file.</ErrorNote>}
    <div ref={box} className={'code-editor code-editor-cm' + (marginMode ? ' code-editor-margin-' + marginMode : '')}
      style={{ '--gutter': Math.max(2, String(count).length) + 'ch' } as CSSProperties}>
      {createPortal(<EditorMargin.Provider value={marginMode}>{overlay}</EditorMargin.Provider>, over)}
    </div>
  </>
}
