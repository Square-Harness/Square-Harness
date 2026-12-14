// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Reply in a text file: a passage selected in the viewer's editor is quoted, with a comment, in the next message of
// the conversation open beside it, as a passage of a reply is (ReplyQuote.tsx: the same Reply button and bubble, the
// same chips above the message box, quoteDrafts.ts). The file shows the passages it has quoted: marked in its text,
// and their comments in its right margin (written out when the editor is wide, a marker each when it is narrow); a
// click on one opens the bubble on its passage, as its chip does. Markdown notes are quoted the same way from their
// rendering (notesSource): the passage quoted is their source.

import { useContext, useEffect, useLayoutEffect, useState } from 'react'
import { isFileQuote, type FileQuote, type ReplyQuote } from '../api'
import { asked, fileLines, offsetOf, passageText, posOfBound, posOfOffset, selectionsOf, type Pos } from '../selections'
import { EditorMargin } from './CodeEditor'
import { passageRange, rowsOf, shapeOf, type Box } from './DocumentAsk'
import { CommentIcon, ReplyIcon } from './Icons'
import { charsBefore, type Picked, type QuoteSource } from './ReplyQuote'
import './FileQuote.css'

type Span = { start: Pos; end: Pos }

/** The editor's parts under `root` (CodeEditor): its textarea and the numbered copy of its text. */
const partsOf = (root: HTMLElement) => ({
  area: root.querySelector<HTMLTextAreaElement>('textarea.code-editor-input'),
  pre: root.querySelector<HTMLElement>('pre.code-numbered'),
})

/** Where a quoted passage is in the text as it is now: at its bounds while they still hold its text, otherwise at the
 * occurrence of its text nearest to them (the text was edited above it); null when its text is no longer there. */
export function placed(lines: string[], quote: FileQuote): Span | null {
  const at = { id: '', start: posOfBound(lines, quote.start), end: posOfBound(lines, quote.end) }
  if (quote.end[0] <= lines.length && passageText(lines, at) === quote.text) return at
  const whole = lines.join('\n'), hint = offsetOf(lines, at.start)
  let best = -1, seen = 0
  for (let found = whole.indexOf(quote.text); found >= 0 && seen < 1000; found = whole.indexOf(quote.text, found + 1), seen++)
    if (best < 0 || Math.abs(found - hint) < Math.abs(best - hint)) best = found
  return best < 0 ? null : { start: posOfOffset(lines, best), end: posOfOffset(lines, best + quote.text.length) }
}

/** The bounds and text of a span as a quote carries them (selections.ts). */
const boundsOf = (lines: string[], span: Span) => selectionsOf(lines, [{ id: '', ...span }])[0] ?? null

/** Passages of the text file `path` in the editor under ReplySelection's root: the editor's own selection, read from
 * its textarea; a quote found again in the text as it is now. */
export function fileSource(path: string): QuoteSource {
  return {
    placeholder: 'Comment on this passage',
    pick(root): Picked | null {
      const { area, pre } = partsOf(root)
      if (!area || !pre || document.activeElement !== area || area.selectionStart === area.selectionEnd) return null
      const lines = fileLines(area.value)
      const span = asked(lines, { id: '', start: posOfOffset(lines, area.selectionStart), end: posOfOffset(lines, area.selectionEnd) })
      const bounds = boundsOf(lines, span)
      const range = bounds?.text.trim() ? passageRange(pre, span) : null
      if (!bounds || !range) return null
      return { where: { file: path, start: bounds.start, end: bounds.end }, text: bounds.text, range, marked: true, spot: null,
        upward: area.selectionDirection === 'backward' }
    },
    locate(quote, root, chip): Picked | null {
      if (!isFileQuote(quote) || quote.file !== path) return null
      const { area, pre } = partsOf(root)
      if (!area || !pre) return null
      const lines = fileLines(area.value)
      const span = placed(lines, quote)
      const bounds = span && boundsOf(lines, span)
      const range = span && passageRange(pre, span)
      if (bounds && range) return { where: { file: path, start: bounds.start, end: bounds.end }, text: quote.text, range, marked: true,
        spot: null, upward: false }
      // Its text is no longer in the file: the bubble goes to the line it was on, unmarked.
      const anchor = rowsOf(pre)[Math.min(quote.start[0], rowsOf(pre).length) - 1] ?? chip
      if (!anchor) return null
      const place = document.createRange()
      place.selectNodeContents(anchor)
      return { where: { file: path, start: quote.start, end: quote.end }, text: quote.text, range: place, marked: false, spot: null, upward: false }
    },
  }
}

/** The part of one line of a diff (its `.diff-code`) that a selection covers, as characters [from, to] of its text. */
function covered(code: Element, range: Range): [number, number] {
  const whole = document.createRange()
  whole.selectNodeContents(code)
  const length = whole.toString().length
  const at = (node: Node, offset: number) => {
    const side = whole.comparePoint(node, offset)
    return side < 0 ? 0 : side > 0 ? length : charsBefore(code, node, offset)
  }
  return [at(range.startContainer, range.startOffset), at(range.endContainer, range.endOffset)]
}

/** Passages of the text file `file` (its path as the viewer opens it) selected in the diff of a revision of it under
 * ReplySelection's root (Changes.tsx): the lines of the file as it is now, unchanged or added (each row says its
 * number in `data-now`, its text in the cell of version 'new' or 'both'); removed lines, and a selection made in the
 * version before, are not in the file and are left out. A passage across lines the diff folds,
 * or of removed lines only, is not quoted. Its quotes are edited in the file itself (`locate` finds none here). */
export function diffSource(file: string): QuoteSource {
  return {
    placeholder: 'Comment on this passage',
    locate: () => null,
    pick(root): Picked | null {
      const selection = window.getSelection()
      if (!selection || !selection.rangeCount || selection.isCollapsed) return null
      const range = selection.getRangeAt(0)
      const table = root.querySelector<HTMLElement>('.diff-table')
      if (!table || !table.contains(range.commonAncestorContainer)) return null
      // A selection started in the version before (Changes.tsx pickVersion) is of lines that are not in the file.
      if (table.dataset.copy === 'old') return null
      const parts = Array.from(table.querySelectorAll<HTMLElement>('tr.diff-line[data-now]')).flatMap((row) => {
        // Side by side, a row holds both versions: the file as it is now is the right one.
        const code = row.querySelector('[data-version="new"] .diff-code, [data-version="both"] .diff-code')
        if (!code || !range.intersectsNode(row)) return []
        const [from, to] = covered(code, range)
        const text = (code.textContent ?? '').replace(/​/g, '')
        return [{ line: Number(row.dataset.now), text, from: Math.min(from, text.length), to: Math.min(to, text.length) }]
      })
      // A first line selected from its end on, or a last one up to its start, gives nothing of itself.
      while (parts.length > 1 && parts[0].from >= parts[0].text.length) parts.shift()
      while (parts.length > 1 && parts[parts.length - 1].to === 0) parts.pop()
      if (!parts.length || parts.some((part, index) => index > 0 && part.line !== parts[index - 1].line + 1)) return null
      const first = parts[0], last = parts[parts.length - 1]
      const pieces = parts.map((part, index) => part.text.slice(index === 0 ? part.from : 0, index === parts.length - 1 ? part.to : part.text.length))
      const text = pieces.join('\n')
      if (!text.trim()) return null
      const column = (line: string, ch: number) => Array.from(line.slice(0, ch)).length + 1
      const { anchorNode, anchorOffset, focusNode, focusOffset } = selection
      const upward = !!anchorNode && !!focusNode && (anchorNode === focusNode ? focusOffset < anchorOffset
        : !!(anchorNode.compareDocumentPosition(focusNode) & Node.DOCUMENT_POSITION_PRECEDING))
      return { where: { file, start: [first.line, column(first.text, first.from)], end: [last.line, column(last.text, last.to)] },
        text, range: range.cloneRange(), marked: true, spot: null, upward }
    },
  }
}

/** The rendered block of Markdown notes (Notes.tsx) that holds line `line` of the file, or null. */
function blockAt(root: HTMLElement, line: number): HTMLElement | null {
  return Array.from(root.querySelectorAll<HTMLElement>('.notes-block[data-line]'))
    .find((block) => Number(block.dataset.line) <= line && line <= Number(block.dataset.end)) ?? null
}

/** Where a piece of rendered text is in the source lines `from`-`to` of `lines` (a block's), or -1: the occurrence of
 * `piece` nearest to the same fraction of the source as `fraction` is of the rendered block. The rendering drops the
 * Markdown around words (emphasis, links, list marks), not the words themselves. */
function sourceOffset(lines: string[], from: number, to: number, piece: string, fraction: number): number {
  const start = offsetOf(lines, { line: from, ch: 0 }), end = offsetOf(lines, { line: to, ch: lines[to - 1]?.length ?? 0 })
  const region = lines.join('\n').slice(start, end), hint = fraction * region.length
  let best = -1
  for (let found = region.indexOf(piece); found >= 0; found = region.indexOf(piece, found + 1))
    if (best < 0 || Math.abs(found - hint) < Math.abs(best - hint)) best = found
  return best < 0 ? -1 : start + best
}

/** The first (or `last`) word of `range` inside `block`, read in the text node where the range starts (ends) there:
 * the text of a whole range runs the blocks' words together (`end` + `Start` → `endStart`). */
function edgeWord(range: Range, block: HTMLElement, last: boolean): string | undefined {
  const words = (text: string) => text.match(/[\p{L}\p{N}]+/gu) ?? []
  const piece = range.cloneRange(), whole = document.createRange()
  whole.selectNodeContents(block)
  if (piece.compareBoundaryPoints(Range.START_TO_START, whole) < 0) piece.setStart(whole.startContainer, whole.startOffset)
  if (piece.compareBoundaryPoints(Range.END_TO_END, whole) > 0) piece.setEnd(whole.endContainer, whole.endOffset)
  const node = last ? piece.endContainer : piece.startContainer
  if (node instanceof Text) {
    const from = node === piece.startContainer ? piece.startOffset : 0
    const to = node === piece.endContainer ? piece.endOffset : node.data.length
    const found = words(node.data.slice(from, to))
    if (found.length) return last ? found[found.length - 1] : found[0]
  }
  const found = words(piece.toString())
  return last ? found[found.length - 1] : found[0]
}

/** The source `from`-`to` widened over the Markdown marks that hug it on its line (emphasis, inline code, the brackets
 * and target of a link), so that a quote does not cut a mark in two: `**word` rather than `word` in `**word**`. */
function widened(source: string, from: number, to: number): [number, number] {
  const mark = /[*_~`$[]/
  while (from > 0 && mark.test(source[from - 1]!)) from--
  const close = () => { while (to < source.length && /[*_~`$\]]/.test(source[to]!)) to++ }
  close()
  if (source[to - 1] === ']' && source[to] === '(') {
    const target = source.indexOf(')', to)
    if (target >= 0 && !source.slice(to, target).includes('\n')) { to = target + 1; close() }
  }
  return [from, to]
}

/** The fraction of `block`'s rendered text before the point (node, offset): 0 before the block, 1 after it. */
function fractionIn(block: HTMLElement, node: Node, offset: number): number {
  const whole = document.createRange()
  whole.selectNodeContents(block)
  const side = whole.comparePoint(node, offset)
  if (side) return side < 0 ? 0 : 1
  return charsBefore(block, node, offset) / Math.max(1, whole.toString().length)
}

/** Passages of the Markdown file `path` selected in its rendering (Notes.tsx), whose source is `text()`: the source
 * from the first to the last word selected, found in the lines of the blocks the selection runs through; the whole
 * blocks when the words are not found as such in the source (formulas). A quote found again goes to its block. */
export function notesSource(path: string, text: () => string): QuoteSource {
  return {
    placeholder: 'Comment on this passage',
    pick(root): Picked | null {
      const selection = window.getSelection()
      if (!selection || !selection.rangeCount || selection.isCollapsed) return null
      const range = selection.getRangeAt(0)
      const notes = root.querySelector('.notes')
      const cell = notes?.querySelector('.notes-cell')
      if (!notes || !notes.contains(range.commonAncestorContainer) || (cell && range.intersectsNode(cell))) return null
      const blocks = Array.from(notes.querySelectorAll<HTMLElement>('.notes-block[data-line]')).filter((block) => range.intersectsNode(block))
      if (!blocks.length) return null
      const lines = fileLines(text())
      const first = blocks[0], last = blocks[blocks.length - 1]
      const from = Number(first.dataset.line), to = Number(last.dataset.end)
      const opening = edgeWord(range, first, false), closing = edgeWord(range, last, true)
      let span: Span = { start: { line: from, ch: 0 }, end: { line: to, ch: lines[to - 1]?.length ?? 0 } }
      if (opening && closing) {
        const head = sourceOffset(lines, from, Number(first.dataset.end), opening, fractionIn(first, range.startContainer, range.startOffset))
        const tail = sourceOffset(lines, Number(last.dataset.line), to, closing, fractionIn(last, range.endContainer, range.endOffset))
        const end = tail + closing.length
        if (head >= 0 && tail >= 0 && head < end) {
          const [from, to] = widened(lines.join('\n'), head, end)
          span = { start: posOfOffset(lines, from), end: posOfOffset(lines, to) }
        }
      }
      const bounds = boundsOf(lines, span)
      if (!bounds?.text.trim()) return null
      const { anchorNode, anchorOffset, focusNode, focusOffset } = selection
      const upward = !!anchorNode && !!focusNode && (anchorNode === focusNode ? focusOffset < anchorOffset
        : !!(anchorNode.compareDocumentPosition(focusNode) & Node.DOCUMENT_POSITION_PRECEDING))
      return { where: { file: path, start: bounds.start, end: bounds.end }, text: bounds.text, range: range.cloneRange(),
        marked: true, spot: null, upward }
    },
    locate(quote, root): Picked | null {
      if (!isFileQuote(quote) || quote.file !== path) return null
      const lines = fileLines(text())
      const span = placed(lines, quote)
      const bounds = span && boundsOf(lines, span)
      const block = blockAt(root, span ? span.start.line : quote.start[0])
      if (!block) return null
      const place = document.createRange()
      place.selectNodeContents(block)
      return { where: { file: path, start: bounds?.start ?? quote.start, end: bounds?.end ?? quote.end }, text: quote.text,
        range: place, marked: false, spot: null, upward: false }
    },
  }
}

/** A quoted passage as drawn: its marks over the text, and its comment's place in the margin (`top`, before the
 * comments are kept from overlapping); `lost`, its text is no longer in the file. */
type Drawn = { quote: FileQuote; marks: Box[]; top: number; lost: boolean }

/** How a quoted passage is drawn in the layer over a view of the file (`origin`, the layer's box), or null when the
 * view does not show it. */
export type Measure = (layer: HTMLElement, origin: DOMRect, lines: string[], quote: FileQuote) => Omit<Drawn, 'quote'> | null

/** In the editor (CodeEditor): marked over its numbered copy of the text. */
const codeMeasure: Measure = (layer, origin, lines, quote) => {
  const pre = layer.querySelector<HTMLElement>('pre.code-numbered')
  if (!pre) return null
  const span = placed(lines, quote)
  const shape = span && shapeOf(pre, origin, lines, span)
  if (shape) return { marks: shape.rows, top: shape.first.top, lost: false }
  const rows = rowsOf(pre)
  const row = rows[Math.min(quote.start[0], rows.length) - 1]
  return { marks: [], top: row ? row.getBoundingClientRect().top - origin.top : 0, lost: true }
}

/** In rendered Markdown notes (Notes.tsx): a bar beside the block that holds the passage. */
export const notesMeasure: Measure = (layer, origin, lines, quote) => {
  const span = placed(lines, quote)
  const block = blockAt(layer, span ? span.start.line : quote.start[0])
  if (!block) return null
  const box = block.getBoundingClientRect()
  const top = box.top - origin.top
  return { marks: span ? [{ left: box.left - origin.left - 5, top, width: 3, height: box.height }] : [], top, lost: !span }
}

/**
 * The passages of this file quoted in the conversation's next message (CodeEditor's `overlay`, with its `margin`):
 * marked in the text, their comments in the margin beside their first line, kept from overlapping. A click on a
 * comment (`onOpen`) opens the Reply bubble on its passage; the one being edited (`editing`) stands out.
 */
export function QuoteMargin({ lines, quotes, editing, onOpen, measure = codeMeasure }: {
  lines: string[]; quotes: FileQuote[]; editing: ReplyQuote | null; onOpen: (quote: FileQuote) => void
  /** How the view under the layer shows a passage: the editor's (default) or rendered notes' (notesMeasure). */
  measure?: Measure
}) {
  const mode = useContext(EditorMargin)
  const [own, setOwn] = useState<HTMLDivElement | null>(null)
  const [drawn, setDrawn] = useState<Drawn[]>([])
  const [tops, setTops] = useState<number[]>([])
  // Measured again when the editor is resized (the lines wrap again) and once the fonts are there.
  const [size, setSize] = useState(0)
  useEffect(() => {
    const layer = own?.parentElement
    if (!layer) return
    const observer = new ResizeObserver(() => setSize((n) => n + 1))
    observer.observe(layer)
    void document.fonts.ready.then(() => setSize((n) => n + 1))
    return () => observer.disconnect()
  }, [own])
  useLayoutEffect(() => {
    const layer = own?.parentElement
    if (!layer) { setDrawn([]); return }
    const origin = layer.getBoundingClientRect()
    setDrawn(quotes.flatMap((quote) => {
      const shown = measure(layer, origin, lines, quote)
      return shown ? [{ quote, ...shown }] : []
    }).sort((a, b) => a.top - b.top))
  }, [own, quotes, lines, size, mode, measure])
  // The comments in the margin, each at its passage's first line or just under the one above it.
  useLayoutEffect(() => {
    const notes = own ? Array.from(own.querySelectorAll<HTMLElement>('.quote-margin-note')) : []
    let floor = -Infinity
    const next = drawn.map((item, index) => {
      const top = Math.max(item.top, floor)
      floor = top + (notes[index]?.offsetHeight ?? 0) + 4
      return top
    })
    setTops((now) => now.length === next.length && now.every((top, index) => top === next[index]) ? now : next)
  }, [own, drawn, mode])
  if (!mode) return null
  return <div ref={setOwn} className="quote-layer">
    {drawn.map((item, index) => item.marks.map((box, part) => <div key={index + ':' + part}
      className={'quote-mark' + (item.quote === editing ? ' quote-mark-open' : '')}
      style={{ left: box.left, top: box.top, width: box.width, height: box.height }} />))}
    {drawn.map((item, index) => {
      const words = (item.quote.comment || item.quote.text).replace(/\s+/g, ' ').trim()
      const title = (item.lost ? 'This passage is no longer in the file. ' : '') + `“${item.quote.text}”`
        + (item.quote.comment ? '\n\n' + item.quote.comment : '') + '\n\nEdit this comment and its passage'
      return <button key={index} type="button" data-quote-margin=""
        className={'quote-margin-note quote-margin-' + mode + (item.quote === editing ? ' quote-margin-open' : '')
          + (item.quote.comment ? '' : ' quote-margin-passage') + (item.lost ? ' quote-margin-lost' : '')}
        style={{ top: tops[index] ?? item.top }} title={title} aria-label={'Your comment: ' + words}
        onClick={() => onOpen(item.quote)}>
        {item.quote.comment ? <CommentIcon size={14} /> : <ReplyIcon size={14} />}
        {mode === 'wide' && <span className="quote-margin-words">{words}</span>}
      </button>
    })}
  </div>
}
