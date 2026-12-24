// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The only way into the file editor for the code around it (Reply and its margin, the switch to the PDF, a place shown
// again): nothing outside the editor reads how it draws its text.

import type { RefObject } from 'react'
import { fileLines, posOfOffset } from '../selections'
import { passageRange, rowsOf, shapeOf, type Box } from '../components/passageShapes'
import { placeOfRange, type Place } from './place'

/** The characters `from`–`to` of the editor's text: UTF-16 units, a line break counting for one. */
export type Span = { from: number; to: number }

/** The text file open in an editor. Lines count from 1. What needs the text drawn is null when it is not (a large file
 * shown without line numbers) or when the line is not in it. */
export type EditorHandle = {
  text: () => string
  /** What is selected; `backward`: drawn from its end to its start. `focused`: the editor has the keyboard. */
  selection: () => Span & { backward: boolean; focused: boolean }
  /** Select these characters, the caret at their start, and take the keyboard, without scrolling. */
  select: (from: number, to: number) => void
  focus: () => void
  /** The line the reader is at: the caret's when it is on screen, else the one a third of the way down. */
  lineInView: () => number
  /** Where a line starts, from the top of the text (the coordinates of the editor's overlay). */
  topOfLine: (line: number) => number | null
  /** Where a line starts, from the top of what is shown. */
  topInView: (line: number) => number | null
  /** Scroll so that a line starts `top` pixels under the top of what is shown. */
  showLine: (line: number, top: number) => void
  /** Scroll so that these characters start a quarter of the way down; with `onlyIfHidden`, only when they are out of sight. */
  reveal: (from: number, to: number, onlyIfHidden?: boolean) => void
  /** Where a passage is, in the coordinates of the overlay: the top of its first line, and the boxes it is marked with,
   * from the first; without those out of sight in an editor that draws only the lines shown (`onDrawn`). */
  boxesOf: (from: number, to: number) => { top: number; boxes: Box[] } | null
  /** Calls `listener` when other lines are drawn or lines move; gives what stops it. Absent when all lines stay drawn. */
  onDrawn?: (listener: () => void) => () => void
  /** Where a passage is on the page; an empty one is the whole line it is on. */
  placeOf: (from: number, to: number) => Place | null
  /** The element that scrolls the text. */
  scroller: () => HTMLElement | null
}

/** The characters of the lines `start`–`end`, or null when the first is not in the text. */
export function spanOfLines(text: string, start: number, end: number): Span | null {
  const lines = fileLines(text)
  if (start > end || start > lines.length) return null
  const from = lines.slice(0, start - 1).reduce((offset, line) => offset + line.length + 1, 0)
  return { from, to: from + lines.slice(start - 1, end).join('\n').length }
}

/** The handle of CodeEditor's textarea (`input`) over the numbered copy of its text (`copy`), scrolled by `box`.
 * `drawn` is the text the copy was made from: a lone carriage return in it is a line break in the textarea only. */
export function textareaHandle({ box, input, copy, drawn }: {
  box: RefObject<HTMLElement | null>; input: RefObject<HTMLTextAreaElement | null>; copy: RefObject<HTMLElement | null>
  drawn: RefObject<string>
}): EditorHandle {
  let split = { text: '', lines: [''] }
  const linesDrawn = () => {
    if (split.text !== drawn.current) split = { text: drawn.current, lines: fileLines(drawn.current) }
    return split.lines
  }
  const text = () => input.current?.value ?? ''
  const passage = (lines: string[], from: number, to: number) => ({ start: posOfOffset(lines, from), end: posOfOffset(lines, to) })
  const rowOf = (line: number) => copy.current ? rowsOf(copy.current)[line - 1] ?? null : null
  const topUnder = (line: number, element?: HTMLElement | null) => {
    const row = rowOf(line)
    return row && element ? row.getBoundingClientRect().top - element.getBoundingClientRect().top : null
  }
  const topInView = (line: number) => topUnder(line, box.current)
  const showLine = (line: number, top: number) => {
    const now = topInView(line)
    if (box.current && now !== null) box.current.scrollTop += now - top
  }
  return {
    text,
    selection: () => {
      const area = input.current
      return { from: area?.selectionStart ?? 0, to: area?.selectionEnd ?? 0, backward: area?.selectionDirection === 'backward',
        focused: !!area && document.activeElement === area }
    },
    select: (from, to) => {
      input.current?.focus({ preventScroll: true })
      input.current?.setSelectionRange(from, to, 'backward')
    },
    focus: () => input.current?.focus(),
    lineInView: () => {
      const area = input.current, scroller = box.current
      if (!area) return 1
      const caret = area.value.slice(0, area.selectionStart).split('\n').length
      if (!scroller || !copy.current) return caret
      const view = scroller.getBoundingClientRect()
      const row = rowOf(caret)?.getBoundingClientRect()
      if (row && row.bottom > view.top && row.top < view.bottom && (area.selectionStart > 0 || document.activeElement === area)) return caret
      const third = view.top + view.height / 3
      const seen = Array.from(rowsOf(copy.current)).findIndex((element) => element.getBoundingClientRect().bottom >= third)
      return seen < 0 ? caret : seen + 1
    },
    topOfLine: (line) => topUnder(line, copy.current?.parentElement),
    topInView,
    showLine,
    reveal: (from, to, onlyIfHidden = false) => {
      const line = passage(fileLines(text()), from, to).start.line, top = topInView(line), scroller = box.current
      if (!scroller || top === null || onlyIfHidden && top >= 0 && top < scroller.clientHeight) return
      showLine(line, scroller.clientHeight / 4)
    },
    boxesOf: (from, to) => {
      const layer = copy.current?.parentElement
      const shape = copy.current && layer && shapeOf(rowOf, layer.getBoundingClientRect(), passage(linesDrawn(), from, to))
      return shape ? { top: shape.first.top, boxes: shape.rows } : null
    },
    placeOf: (from, to) => {
      if (!copy.current) return null
      const span = passage(fileLines(text()), from, to)
      const range = from !== to ? passageRange(copy.current, span) : document.createRange()
      if (from === to) {
        const row = rowOf(span.start.line)
        if (!row) return null
        range!.selectNodeContents(row)
      }
      return range && placeOfRange(range)
    },
    scroller: () => box.current,
  }
}
