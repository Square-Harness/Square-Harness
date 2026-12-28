// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The only way into the file editor for the code around it (Reply and its margin, the switch to the PDF, a place shown
// again): nothing outside the editor reads how it draws its text.

import type { Box } from '../components/passageShapes'
import { fileLines } from '../selections'
import type { Place } from './place'

/** The characters `from`–`to` of the editor's text: UTF-16 units, a line break counting for one. */
export type Span = { from: number; to: number }

/** The text file open in an editor. Lines count from 1; what a line has is null when it is not in the text. */
export type EditorHandle = {
  text: () => string
  /** What is selected; `backward`: drawn from its end to its start. `focused`: the editor has the keyboard.
   * `shown`: by `select`, to show a place, not by the reader. */
  selection: () => Span & { backward: boolean; focused: boolean; shown: boolean }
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
   * from the first; without those out of sight, since only the lines shown are drawn (`onDrawn`). */
  boxesOf: (from: number, to: number) => { top: number; boxes: Box[] }
  /** Calls `listener` when other lines are drawn or lines move; gives what stops it. */
  onDrawn: (listener: () => void) => () => void
  /** Where a passage is on the page; an empty one is the whole line it is on. */
  placeOf: (from: number, to: number) => Place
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
