// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Where a conversation is read. While work runs, the view follows it at the bottom. A finished conversation opens at
// the start of its last answer, its worker's card above it, and one left half-read opens again where it was left.
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'

/** A point of a conversation: a turn, how far its top is from the top of the view, and how many items there were. */
type Place = { turn: number; offset: number; items: number }
const places = new Map<string, Place>()

/** What is held at a distance from the top of the view while the page around it settles: a turn, the start of the last
 * answer (`asked`: how many messages of the reader it came after), or the block a reader was at `within` a reply. */
type Anchor = { turn?: number; offset: number; node?: HTMLElement | null; asked?: number; within?: Block }

/** The block at the top of the view in a reply being written: its text, how many blocks after it have the same, and how
 * far it is from the top of the view. The reply: its element, how far down it the view is, the turn its saved text goes
 * to (or a later one) and how many replies are saved from there on. */
type Block = { text: string; after: number; offset: number; reply: HTMLElement; depth: number; turn: number; saved: number }

/** Space left above the start of an answer: the page's own at the start of a conversation. */
const ABOVE = 24
/** While a conversation just drawn settles, only the reader's own scrolling moves them: the browser moving the view as
 * content arrives above (Firefox does) must not. */
const SETTLES = 1500, BY_HAND = 400

/** Where something of the conversation is in its scrolled content, whatever movement the sheet is drawn with (it rises
 * into place as it opens). */
function topOf(node: HTMLElement, sheet: HTMLElement, el: HTMLElement) {
  return node.getBoundingClientRect().top - sheet.getBoundingClientRect().top + sheet.offsetTop - (sheet.offsetParent === el ? 0 : el.offsetTop)
}

/** The reply to the last of the reader's messages (`asked` counts them, but those still queued under the reply) and where
 * it starts: its turn's message when the reply begins in the first half of the view, otherwise the worker's card just above it. Without a reply, the last turn. */
function lastAnswer(sheet: HTMLElement, view: number) {
  const messages = sheet.querySelectorAll('.turn:not(.turn-queued) .message-user'), asked = messages.length
  const reply = [...sheet.querySelectorAll<HTMLElement>('.message-model')].at(-1)
  if (!reply || (asked && messages[asked - 1].compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_PRECEDING)) {
    return { asked, start: [...sheet.querySelectorAll<HTMLElement>('.turn')].at(-1) }
  }
  const turn = reply.closest<HTMLElement>('.turn')
  if (turn && reply.getBoundingClientRect().top - turn.getBoundingClientRect().top < view / 2) return { asked, reply, start: turn }
  const card = reply.previousElementSibling as HTMLElement | null
  return { asked, reply, start: card?.matches('.skill-card, .agent-group') ? card : reply }
}

const blocksOf = (reply: HTMLElement) => [...reply.querySelectorAll<HTMLElement>('.prose > *')]

/** The saved replies of a turn and of those after it. */
const savedFrom = (sheet: HTMLElement, turn: number) => [...sheet.querySelectorAll<HTMLElement>('[data-turn] .message-model')]
  .filter((reply) => Number(reply.closest<HTMLElement>('[data-turn]')!.dataset.turn) >= turn && !reply.querySelector('.streaming'))

/** Where the reader is in a reply being written, if they are inside one. `before`: where they were last. */
function blockRead(sheet: HTMLElement, el: HTMLElement, before?: Block): Block | undefined {
  const top = el.getBoundingClientRect().top
  const reply = [...sheet.querySelectorAll('.streaming')].map((text) => text.closest<HTMLElement>('.message-model'))
    .find((item) => item && item.getBoundingClientRect().top < top && item.getBoundingClientRect().bottom > top)
  if (!reply) return
  const blocks = blocksOf(reply), at = blocks.findIndex((block) => block.getBoundingClientRect().bottom > top)
  if (at < 0) return
  const text = blocks[at].textContent || ''
  // The next message can take its place in the conversation before this reply's saved text does.
  const turn = before?.reply === reply ? before.turn : Number([...sheet.querySelectorAll<HTMLElement>('[data-turn]')].at(-1)?.dataset.turn ?? 0)
  return { text, after: blocks.slice(at + 1).filter((block) => block.textContent === text).length, offset: blocks[at].getBoundingClientRect().top - top,
    reply, depth: top - reply.getBoundingClientRect().top, turn, saved: savedFrom(sheet, turn).length }
}

/** Where that reader is in the saved text: at the same block, or as far down it when it was changed. Null until it is
 * on the page. A worker's card can split it in several replies. */
function savedPlace(sheet: HTMLElement, { text, after, offset, depth, turn, saved }: Block) {
  const replies = savedFrom(sheet, turn).slice(saved)
  const same = replies.flatMap(blocksOf).filter((block) => block.textContent === text).at(-1 - after)
  return same ? { node: same, offset } : replies.length ? { node: replies[0], offset: -depth } : null
}

export function useReadingPlace(id: string | null, items: number, scroller: RefObject<HTMLDivElement | null>, sheet: RefObject<HTMLDivElement | null>) {
  const [left] = useState(() => id ? places.get(id) : undefined)
  /** The view follows the end of the conversation. */
  const pinned = useRef(true)
  const anchor = useRef<Anchor | null>(null)
  // When the conversation was last drawn anew, and when the reader last scrolled by hand (wheel, touch, key, pointer).
  const settling = useRef(0)
  const lastMove = useRef(0)
  const held = useRef<{ top: number; height: number; block?: Block }>({ top: 0, height: 0 })
  const moved = useCallback(() => { lastMove.current = performance.now() }, [])

  const hold = useCallback(() => {
    const el = scroller.current, inner = sheet.current
    if (!el) return
    if (pinned.current) { anchor.current = null; el.scrollTop = el.scrollHeight }
    else if (anchor.current && inner) {
      const at = anchor.current
      if (at.node?.isConnected) { /* held already */ }
      else if (at.turn !== undefined) at.node = inner.querySelector<HTMLElement>(`[data-turn="${at.turn}"]`)
      else if (at.within) Object.assign(at, savedPlace(inner, at.within) ?? { node: null })
      else {
        // An answer just written leaves the page for a moment, until its saved turn is drawn: wait for it.
        const { asked, reply, start } = lastAnswer(inner, el.clientHeight)
        const there = at.asked === undefined || (reply && asked >= at.asked)
        at.asked = Math.max(asked, at.asked ?? 0)
        at.node = there ? start : null
      }
      if (at.node) el.scrollTop = topOf(at.node, inner, el) - at.offset
    }
    held.current = { top: el.scrollTop, height: el.scrollHeight, block: inner && !pinned.current ? blockRead(inner, el, held.current.block) : undefined }
  }, [scroller, sheet])

  /** Opens a conversation, unless its reader has moved in it already. A finished one (`rest`): where it was left when
   * nothing was added since, otherwise at its last answer. Any other: at its end. */
  const open = useCallback((rest: boolean, count: number) => {
    if (lastMove.current) return
    pinned.current = !rest
    anchor.current = !rest ? null : left && left.items === count ? { turn: left.turn, offset: left.offset } : { offset: ABOVE }
  }, [left])

  /** After a change of what is shown. An answer that arrives whole and is longer than the view is shown from its start;
   * one being written is followed. Whoever reads the middle of one keeps their line when its saved text replaces it. */
  const follow = useCallback(() => {
    const el = scroller.current, inner = sheet.current, { height: before, block } = held.current
    const settles = performance.now()
    if (!pinned.current && !anchor.current && block && !block.reply.isConnected) {
      anchor.current = { offset: block.offset, within: block }
      settling.current = settles
    }
    if (el && inner && pinned.current && before && performance.now() - settling.current > SETTLES && el.scrollHeight - before > el.clientHeight) {
      const { reply } = lastAnswer(inner, el.clientHeight)
      if (reply && reply.offsetHeight > el.clientHeight && topOf(reply, inner, el) + el.clientHeight > before) {
        pinned.current = false
        anchor.current = { offset: ABOVE }
        settling.current = settles
      }
    }
    hold()
  }, [hold, scroller, sheet])

  const scrolled = useCallback(() => {
    const el = scroller.current
    if (!el) return
    const now = performance.now(), settled = now - settling.current > SETTLES, byHand = now - lastMove.current < BY_HAND
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    const at = anchor.current
    if (at) {
      // The page moves the view as a reply gives way to its saved text: the reader does only after they are back at
      // their line, not with a turn of the wheel just before.
      const free = settled || byHand && (!at.within || !!at.node && lastMove.current > settling.current)
      if (!free || Math.abs(el.scrollTop - held.current.top) < 2) return
      anchor.current = null
      pinned.current = near
    } else if (near || settled || byHand) pinned.current = near
    held.current.top = el.scrollTop
    held.current.block = sheet.current && !pinned.current ? blockRead(sheet.current, el, held.current.block) : undefined
  }, [scroller, sheet])

  /** Whether the reader is inside a reply being written, or was until its saved text came: that text is then put on the
   * page at once, not in pieces, so that their line is in it. */
  const inside = useCallback(() => !pinned.current && !!(held.current.block || anchor.current?.within), [])

  const shown = useRef({ id, items })
  shown.current = { id, items }
  useLayoutEffect(() => () => {
    const el = scroller.current, inner = sheet.current, { id, items } = shown.current
    if (!el || !inner || !id || !items) return
    const turn = [...inner.querySelectorAll<HTMLElement>('[data-turn]')].find((item) => topOf(item, inner, el) + item.offsetHeight > el.scrollTop)
    if (turn) places.set(id, { turn: Number(turn.dataset.turn), offset: topOf(turn, inner, el) - el.scrollTop, items })
  }, [scroller, sheet])

  /** The page keys read the conversation from its message box and the buttons around it: they have no use for them. In a
   * long draft they move in the draft; a dialog opened from the box, a field, and a page that does not scroll here (the
   * start page) keep theirs. */
  const pageKeys = useCallback((event: KeyboardEvent<HTMLElement>) => {
    const el = scroller.current, at = event.target as HTMLElement
    if (!el || event.defaultPrevented || event.altKey || event.metaKey || event.shiftKey || !event.currentTarget.contains(at)
      || at instanceof HTMLInputElement || el.scrollHeight <= el.clientHeight) return
    const draft = at instanceof HTMLTextAreaElement || at.isContentEditable
    const page = !event.ctrlKey && !(draft && at.scrollHeight > at.clientHeight + 1) ? { PageUp: -1, PageDown: 1 }[event.key] : undefined
    const end = event.ctrlKey && !(draft && ((at as HTMLTextAreaElement).value ?? at.textContent)) ? { Home: 0, End: el.scrollHeight }[event.key] : undefined
    if (page === undefined && end === undefined) return
    event.preventDefault()
    moved()
    el.scrollTo({ top: page ? el.scrollTop + page * el.clientHeight * 0.9 : end })
  }, [scroller, moved])

  return { left, pinned, settling, moved, hold, open, follow, scrolled, inside, pageKeys }
}
