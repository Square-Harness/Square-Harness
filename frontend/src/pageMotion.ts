// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The start page and a conversation are one view (ChatView). Its key is the same before and after the first message,
// so React keeps the message box: the draft, the focus and the attachments survive, and the box glides to its place.
// Going back to a new conversation mounts a fresh view, which plays the same movement in reverse. Every other change
// of view (a conversation opened from the list, from another conversation or from a project's page) is a fresh view
// too: it takes the message box from where the last view left it, and its content fades in.

// Every part starts at the click (the chips 40 to 60 ms later): waits of 80 to 340 ms before the parts moved read as
// a slow start ("they take some time to launch", Louis, 2026-12-05).
export const GLIDE = 450
export const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)'
export const reducedMotion = () => typeof window === 'undefined' || !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

let startKey = 0
let adopted: { chat: string; key: string } | null = null

/** The key App gives ChatView: a new conversation's start page keeps it once its first message has created the chat. */
export function chatViewKey(mode: string, id: string | null) {
  if (!id) return 'start-' + startKey
  return adopted?.chat === id ? adopted.key : mode + id
}

/** The start page on screen becomes this conversation; the next new conversation gets a fresh view. */
export function adoptChat(chat: string) {
  adopted = { chat, key: 'start-' + startKey }
  startKey += 1
}

/** Where a view's message field was when the view left, and whether that view was a start page, for the view that
 * replaces it. */
type Place = { top: number; bottom: number; width: number; start: boolean; at: number }
let lastField: Place | null = null
export function rememberField(element: Element | null | undefined, start = false) {
  if (!element) return
  const box = element.getBoundingClientRect()
  lastField = { top: box.top, bottom: box.bottom, width: box.width, start, at: performance.now() }
}
/** The fade and the small movement of the start page's parts when they give way. */
export const HERO_OUT: Keyframe[] = [{ opacity: 1 }, { opacity: 0, offset: 0.55 }, { opacity: 0, transform: 'translateY(-28px)' }]
export const BELOW_OUT: Keyframe[] = [{ opacity: 1 }, { opacity: 0, offset: 0.45 }, { opacity: 0, transform: 'translateY(40px)' }]
/** The place recorded by the view that has just been replaced (in the same commit), if any. */
export function takeField() {
  const place = lastField
  lastField = null
  return place && performance.now() - place.at < 200 ? place : null
}

/** A FLIP move: from an offset (and a width difference on the right) back to the element's own place. */
export function glide(element: Element | null | undefined, frames: Keyframe[], options: KeyframeAnimationOptions = {}) {
  if (!element || !('animate' in element)) return
  ;(element as HTMLElement).animate(frames, { duration: GLIDE, easing: EASE, fill: 'backwards', ...options })
}

/** The parts of the start page that give way are drawn one last time where they were, as inert copies outside the
 * app (so React never sees them), and fade out with their own movement. */
export function ghostOut(parts: [Element | null | undefined, Keyframe[]][]) {
  for (const [element, frames] of parts) {
    if (!element) continue
    const box = element.getBoundingClientRect()
    const ghost = document.createElement('div')
    ghost.className = 'start-ghost'
    ghost.setAttribute('aria-hidden', 'true')
    ghost.inert = true
    Object.assign(ghost.style, { left: box.left + 'px', top: box.top + 'px', width: box.width + 'px' })
    const copy = element.cloneNode(true) as HTMLElement
    copy.style.margin = '0'
    ghost.append(copy)
    document.body.append(ghost)
    const animation = ghost.animate(frames, { duration: GLIDE, easing: EASE, fill: 'forwards' })
    animation.finished.catch(() => undefined).finally(() => ghost.remove())
  }
}

// -- One conversation to another ------------------------------------------------------------------------------------
// One short movement, played on the page's own elements (opacity and a small vertical shift, nothing else). The click
// changes the address at once (nothing is held back); the row clicked takes the open look in the same frame; the new
// conversation is drawn at once from its last copy when it has one (chatAhead.ts), else as soon as it is read, and its
// messages rise into place in RISE_TIME. A long conversation draws its last turns first (ChatView).
// Measured on 2026-12-05 (headless Chromium, 1440x900, the median of five): the earlier version held the old
// conversation for a 120 ms step back, then rose in 420 ms after the messages arrived, and drew a long transcript
// whole before showing it. The browser's view transitions were tried and removed: a picture of the conversation is
// rescaled when the two states differ in size ("it goes super wide", Louis, Firefox). With reduced motion nothing
// moves.

/** The conversation about to open rises in when its messages are drawn. */
let risePending = false
export const setRise = (value: boolean) => { risePending = value }
export const takeRise = () => { const value = risePending; risePending = false; return value }
/** The new messages rise into place: from a little below and already partly visible, so that nothing flashes. */
export const RISE: Keyframe[] = [{ opacity: 0.35, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }]
export const RISE_TIME = 200
