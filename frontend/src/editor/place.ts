// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

/** Where a passage is on the page, for the Reply button and bubble (ReplyQuote.tsx). */
export type Place = {
  /** Its lines as they are now, in the window's coordinates, in order: also those out of sight. */
  rects: () => DOMRect[]
  /** Whether it is in this element. */
  under: (element: HTMLElement) => boolean
  /** Scrolls `scroller` so that its last line is in the middle of what is shown: the bubble goes under it. */
  bringIntoView: (scroller: HTMLElement) => void
  /** Marks it while a comment is typed; gives what takes the mark away. */
  mark: () => () => void
}

const HIGHLIGHT = 'reply-quote'

export function centre(bottom: number, scroller: HTMLElement) {
  const view = scroller.getBoundingClientRect()
  scroller.scrollBy({ top: bottom - (view.top + view.height / 2), behavior: 'smooth' })
}

/** The place of a passage that stays in the page: a reply, a diff. */
export const placeOfRange = (range: Range): Place => ({
  rects: () => {
    const all = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 || rect.height > 0)
    return all.length ? all : [range.getBoundingClientRect()]
  },
  under: (element) => element.contains(range.commonAncestorContainer),
  bringIntoView: (scroller) => centre(range.getBoundingClientRect().bottom, scroller),
  mark: () => {
    const highlights = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights
    const Highlight = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
    if (!highlights || !Highlight) return () => {}
    highlights.set(HIGHLIGHT, new Highlight(range))
    return () => { highlights.delete(HIGHLIGHT) }
  },
})
