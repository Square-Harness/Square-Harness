// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Where a conversation is read. While work runs, the view follows it at the bottom. A finished conversation opens at
// the start of its last answer, its worker's card above it, and one left half-read opens again where it was left.
import { Component, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react'

/** A point of a conversation: a turn, how far its top is from the top of the view, and how many items there were. */
type Place = { turn: number; offset: number; items: number }
const places = new Map<string, Place>()

/** What is held at a distance from the top of the view while the page around it settles: a turn, the start of the last
 * answer (`asked`: how many messages of the reader it came after), the block a reader was at `within` a reply (`near`:
 * that block is not on the page, its reply is held in its place), or what they clicked to open or close something
 * (`opened`). */
type Anchor = { turn?: number; offset: number; node?: HTMLElement | null; asked?: number; within?: Block; near?: boolean; opened?: { part: HTMLElement; click: Click } }

/** A click in the conversation, or a key that does the same: on what, how far from the top of the view that and the click
 * itself were, how high the conversation was, and when. */
type Click = { node: HTMLElement; offset: number; y: number; height: number; time: number }

/** The block at the top of the view in a reply being written: where it is in the conversation, its text, how many blocks
 * after it have the same, and how far it is from the top of the view. The reply: its element, how far down it the view
 * is, the turn its saved text goes to (or a later one) and how many replies are saved from there on. */
type Block = { node: HTMLElement; at: number; text: string; after: number; offset: number; reply: HTMLElement; depth: number; turn: number; saved: number }

/** Space left above the start of an answer: the page's own at the start of a conversation. */
const ABOVE = 24
/** While a conversation just drawn settles, only the reader's own scrolling moves them: the browser moving the view as
 * content arrives above (Firefox does) must not. */
const SETTLES = 1500, BY_HAND = 400
/** Most browsers keep the view in its place when something above it changes height. The desktop app's does not. */
const ANCHORS = globalThis.CSS?.supports('overflow-anchor', 'auto')

/** Around a conversation: gives the view back the place it had before a change. The desktop app's engine lays the page out
 * between what a change takes away and what it brings, and cuts the view short there: a reply that gave way to its saved
 * text took whoever read its start up by most of a page. React tells only a class that a change is about to be made. */
export class KeepsPlace extends Component<{ of: RefObject<HTMLElement | null>; children: ReactNode }> {
  getSnapshotBeforeUpdate() { return ANCHORS ? 0 : this.props.of.current?.scrollTop ?? 0 }
  componentDidUpdate(_props: unknown, _state: unknown, before: number) {
    const el = this.props.of.current
    if (before && el && el.scrollTop < before) el.scrollTop = before
  }
  render() { return this.props.children }
}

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

/** How far from the top of the view to keep what was clicked to open a part of the page: where it was. When it was low in
 * the view it gives way upwards, until all that came shows, or to the middle when that is too long for the view.
 * `now`: where it is kept so far. */
function placeOfOpened({ part, click }: { part: HTMLElement; click: Click }, now: number, el: HTMLElement) {
  if (performance.now() - click.time > SETTLES) return now
  const came = el.scrollHeight - click.height
  const hidden = click.offset + part.getBoundingClientRect().bottom - click.node.getBoundingClientRect().top - el.clientHeight
  return click.offset - Math.max(0, Math.min(came, hidden <= click.offset - ABOVE ? hidden : click.y - el.clientHeight / 2))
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
  return { node: blocks[at], at: topOf(blocks[at], sheet, el), text, after: blocks.slice(at + 1).filter((block) => block.textContent === text).length, offset: blocks[at].getBoundingClientRect().top - top,
    reply, depth: top - reply.getBoundingClientRect().top, turn, saved: savedFrom(sheet, turn).length }
}

/** Where that reader is in the saved text: at the same block, or as far down it (`near`) when it was changed or the block
 * is still to come. Null until the text is on the page. A worker's card can split it in several replies. */
function savedPlace(sheet: HTMLElement, { text, after, offset, depth, turn, saved }: Block) {
  const replies = savedFrom(sheet, turn).slice(saved)
  const same = replies.flatMap(blocksOf).filter((block) => block.textContent === text).at(-1 - after)
  return same ? { node: same, offset, near: false } : replies.length ? { node: replies[0], offset: -depth, near: true } : null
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
  const click = useRef<Click>(undefined)
  const clickOn = useCallback((node: HTMLElement, y?: number) => {
    const el = scroller.current!, top = el.getBoundingClientRect().top, offset = node.getBoundingClientRect().top - top
    click.current = { node, offset, y: y === undefined ? offset : y - top, height: el.scrollHeight, time: performance.now() }
  }, [scroller])
  /** A click made with a key has no place of its own. */
  const clicked = useCallback((event: MouseEvent<HTMLElement>) => clickOn(event.target as HTMLElement, event.detail ? event.clientY : undefined), [clickOn])

  /** What is held. Something the reader opened is, until the part of the page it is in goes. */
  const heldAt = useCallback(() => {
    if (anchor.current?.opened && !anchor.current.node?.isConnected) anchor.current = null
    return anchor.current
  }, [])
  const hold = useCallback(() => {
    const el = scroller.current, inner = sheet.current, at = heldAt(), { block } = held.current
    if (!el) return
    if (pinned.current) { anchor.current = null; el.scrollTop = el.scrollHeight }
    else if (at && inner) {
      if (at.node?.isConnected && !at.near) { /* held already */ }
      else if (at.turn !== undefined) at.node = inner.querySelector<HTMLElement>(`[data-turn="${at.turn}"]`)
      else if (at.within) Object.assign(at, savedPlace(inner, at.within) ?? { node: null })
      else {
        // An answer just written leaves the page for a moment, until its saved turn is drawn: wait for it.
        const { asked, reply, start } = lastAnswer(inner, el.clientHeight)
        const there = at.asked === undefined || (reply && asked >= at.asked)
        at.asked = Math.max(asked, at.asked ?? 0)
        at.node = there ? start : null
      }
      if (at.node && at.opened) at.offset = placeOfOpened(at.opened, at.offset, el)
      if (at.node) el.scrollTop = topOf(at.node, inner, el) - at.offset
    } else if (!ANCHORS && inner && block?.node.isConnected) el.scrollTop += topOf(block.node, inner, el) - block.at
    held.current = { top: el.scrollTop, height: el.scrollHeight, block: inner && !pinned.current ? blockRead(inner, el, block) : undefined }
  }, [heldAt, scroller, sheet])

  // What the reader opens or closes stays where they clicked it, whatever comes under it, at the end of the conversation
  // too: they read there from then on. The desktop app says the same of what it draws, from its place in the page: a click
  // of theirs, or a line it `brought` into view.
  useEffect(() => {
    const el = scroller.current
    const toggled = (event: Event) => {
      const part = event.target as HTMLElement
      const { open, brought } = part instanceof HTMLDetailsElement ? { open: part.open } : (event as CustomEvent<{ open: boolean; brought?: boolean }>).detail
      if (brought) clickOn(part)
      const at = click.current
      if (!el || !at || performance.now() - at.time > BY_HAND || !part.contains(at.node)) return
      anchor.current = { node: at.node, offset: at.offset, opened: { part, click: at } }
      pinned.current = false
      hold()
      // Closed again at the end of the conversation: the view follows it again.
      if (open || el.scrollHeight - el.scrollTop - el.clientHeight >= 80) return
      anchor.current = null
      pinned.current = true
    }
    el?.addEventListener('toggle', toggled, true)
    return () => el?.removeEventListener('toggle', toggled, true)
  }, [clickOn, hold, scroller])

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
    const now = performance.now()
    if (!pinned.current && !heldAt() && block && !block.reply.isConnected) {
      anchor.current = { offset: block.offset, within: block }
      settling.current = now
    }
    if (el && inner && pinned.current && before && now - settling.current > SETTLES && el.scrollHeight - before > el.clientHeight) {
      const { reply } = lastAnswer(inner, el.clientHeight)
      if (reply && reply.offsetHeight > el.clientHeight && topOf(reply, inner, el) + el.clientHeight > before) {
        pinned.current = false
        anchor.current = { offset: ABOVE }
        settling.current = now
      }
    }
    hold()
  }, [heldAt, hold, scroller, sheet])

  const scrolled = useCallback(() => {
    const el = scroller.current
    if (!el) return
    const now = performance.now(), settled = now - settling.current > SETTLES, byHand = now - lastMove.current < BY_HAND
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    // Still where the page put it: the reader has not moved, whatever has come below since.
    const still = Math.abs(el.scrollTop - held.current.top) < 2
    const at = anchor.current
    if (at) {
      // The page moves the view as a reply gives way to its saved text: the reader does only after they are back at
      // their line, not with a turn of the wheel just before. What they opened gives way to any other move: a button can
      // bring something else into view.
      const free = at.opened || settled || byHand && (!at.within || !!at.node && lastMove.current > settling.current)
      if (!free || still) return
      anchor.current = null
      pinned.current = near
    } else if (near || !still && (settled || byHand)) pinned.current = near
    // Slow scrolling adds up: the place is a new one only once the reader has moved.
    if (!still) held.current.top = el.scrollTop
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

  return { left, pinned, settling, moved, clicked, hold, open, follow, scrolled, inside, pageKeys }
}
