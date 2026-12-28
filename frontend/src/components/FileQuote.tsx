// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Reply in a text file: a passage selected in the viewer's editor is quoted, with a comment, in the next message of
// the conversation open beside it, as a passage of a reply is (ReplyQuote.tsx: the same Reply button and bubble, the
// same chips above the message box, quoteDrafts.ts). The file shows the passages it has quoted: marked in its text,
// and their comments in its right margin (written out when the editor is wide, a marker each when it is narrow); a
// click on one opens the bubble on its passage, as its chip does.

import { useContext, useEffect, useLayoutEffect, useState, type RefObject } from 'react'
import { isFileQuote, type FileQuote, type ReplyQuote } from '../api'
import { quotedKey } from '../linkedFile'
import { asked, fileLines, offsetOf, passageText, posOfBound, posOfOffset, selectionsOf, type Pos } from '../selections'
import { EditorMargin } from './CodeEditor'
import type { EditorHandle } from '../editor/handle'
import { placeOfRange } from '../editor/place'
import type { Box } from './passageShapes'
import { CommentIcon, ReplyIcon } from './Icons'
import { charsBefore, type Picked, type QuoteSource } from './ReplyQuote'
import './FileQuote.css'

type Span = { start: Pos; end: Pos }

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

/** The file whose passages are quoted: its path in the workspace, or in the linked folder with that folder. */
type Quoted = Pick<FileQuote, 'file' | 'folder' | 'folder_name' | 'version'>

/** Passages of the text file `of` open in `editor`: the editor's own selection; a quote found again in the text as
 * it is now. */
export function fileSource(of: Quoted, editor: RefObject<EditorHandle | null>): QuoteSource {
  const placeOf = (lines: string[], span: Span) => editor.current?.placeOf(offsetOf(lines, span.start), offsetOf(lines, span.end)) ?? null
  return {
    placeholder: 'Comment on this passage',
    pick(): Picked | null {
      const selected = editor.current?.selection()
      if (!editor.current || !selected?.focused || selected.shown || selected.from === selected.to) return null
      const lines = fileLines(editor.current.text())
      const span = asked(lines, { id: '', start: posOfOffset(lines, selected.from), end: posOfOffset(lines, selected.to) })
      const bounds = boundsOf(lines, span)
      const place = bounds?.text.trim() ? placeOf(lines, span) : null
      if (!bounds || !place) return null
      return { where: { ...of, start: bounds.start, end: bounds.end }, text: bounds.text, place, marked: true, spot: null,
        upward: selected.backward }
    },
    locate(quote, _root, chip): Picked | null {
      if (!isFileQuote(quote) || quotedKey(quote) !== quotedKey(of)) return null
      if (!editor.current) return null
      const lines = fileLines(editor.current.text())
      const span = placed(lines, quote)
      const bounds = span && boundsOf(lines, span)
      const found = span && placeOf(lines, span)
      if (bounds && found) return { where: { ...of, start: bounds.start, end: bounds.end }, text: quote.text, place: found, marked: true,
        spot: null, upward: false }
      // Its text is no longer in the file: the bubble goes to the line it was on, unmarked.
      const line = { line: Math.min(quote.start[0], lines.length), ch: 0 }
      let place = placeOf(lines, { start: line, end: line })
      if (!place) {
        if (!chip) return null
        const range = document.createRange()
        range.selectNodeContents(chip)
        place = placeOfRange(range)
      }
      return { where: { ...of, start: quote.start, end: quote.end }, text: quote.text, place, marked: false, spot: null, upward: false }
    },
  }
}

/** A whole line of the text file `of` open in `editor`, from its number; null when it has no text. */
export function linePassage(of: Quoted, editor: EditorHandle, line: number): Picked | null {
  const lines = fileLines(editor.text())
  if (line > lines.length) return null
  const span = { start: { line, ch: 0 }, end: { line, ch: lines[line - 1].length } }, bounds = boundsOf(lines, span)
  if (!bounds?.text.trim()) return null
  return { where: { ...of, start: bounds.start, end: bounds.end }, text: bounds.text,
    place: editor.placeOf(offsetOf(lines, span.start), offsetOf(lines, span.end)), marked: true, spot: null, upward: false }
}
/** A whole line of the file `file` as it is now, from the cell of its number in a diff; null for any other cell, and when
 * the line has no text. */
export function rowPassage(file: string, target: Element): Picked | null {
  const row = target.closest('.diff-now')?.closest<HTMLElement>('tr[data-now]')
  const code = row?.querySelector('[data-version="new"] .diff-code, [data-version="both"] .diff-code')
  const text = (code?.textContent ?? '').replace(/\u200b/g, ''), line = Number(row?.dataset.now)
  if (!code || !text.trim()) return null
  const range = document.createRange()
  range.selectNodeContents(code)
  return { where: { file, start: [line, 1], end: [line, Array.from(text).length + 1] }, text, place: placeOfRange(range), marked: true, spot: null, upward: false }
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
        text, place: placeOfRange(range.cloneRange()), marked: true, spot: null, upward }
    },
  }
}

/** A quoted passage as drawn: its marks over the text, and its comment's place in the margin (`top`, before the
 * comments are kept from overlapping); `lost`, its text is no longer in the file. */
type Drawn = { quote: FileQuote; marks: Box[]; top: number; lost: boolean }

/**
 * The passages of this file quoted in the conversation's next message (the `overlay` of `editor`, with its `margin`):
 * marked in the text, their comments in the margin beside their first line, kept from overlapping. A click on a
 * comment (`onOpen`) opens the Reply bubble on its passage; the one being edited (`editing`) stands out.
 */
export function QuoteMargin({ editor, lines, quotes, editing, onOpen }: {
  editor: RefObject<EditorHandle | null>; lines: string[]; quotes: FileQuote[]; editing: ReplyQuote | null; onOpen: (quote: FileQuote) => void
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
    const text = editor.current
    if (!own || !text) { setDrawn([]); return }
    setDrawn(quotes.map((quote) => {
      const span = placed(lines, quote)
      const drawn = span && text.boxesOf(offsetOf(lines, span.start), offsetOf(lines, span.end))
      if (drawn) return { quote, marks: drawn.boxes, top: drawn.top, lost: false }
      return { quote, marks: [], top: text.topOfLine(Math.min(quote.start[0], lines.length)) ?? 0, lost: true }
    }).sort((a, b) => a.top - b.top))
  }, [editor, own, quotes, lines, size, mode])
  const any = quotes.length > 0
  useEffect(() => any ? editor.current?.onDrawn(() => setSize((n) => n + 1)) : undefined, [editor, own, any])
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
