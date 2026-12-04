// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The start page and a conversation are one view (ChatView). Its key is the same before and after the first message,
// so React keeps the message box: the draft, the focus and the attachments survive, and the box glides to its place.
// Going back to a new conversation mounts a fresh view, which plays the same movement in reverse. Every other change
// of view (a conversation opened from the list, from another conversation or from a project's page) is a fresh view
// too: it takes the message box from where the last view left it, and its content fades in.

export const GLIDE = 550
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
// The old conversation used to vanish, the pane stayed empty while the new one loaded, then its messages appeared at
// once. Now it is one movement, played on the page's own elements (opacity and a small vertical shift, nothing else):
//   1. at the click the old conversation steps back (it dims and lifts a little, in 120 ms) and its title fades;
//   2. the address changes; the new conversation's pane is empty for the moment it takes to read and draw it;
//   3. its messages rise into place, with the easing of the start page's glide.
// The browser's view transitions were tried for step 2 (they hold a picture of the old page meanwhile) and removed
// on 2026-12-05: a picture of the conversation is rescaled when the two states differ in size, and Louis saw the
// conversation "go super wide" in his Firefox. Nothing here takes a picture of anything. With reduced motion
// nothing moves.

/** Step 1: the conversation on screen steps back at once (its inner column, not the scrolling pane). */
export const STEP_BACK = 120
export function stepBack(): Promise<void> {
  const column = document.querySelector('.chat:not(.chat-start) > .chat-scroll .chat-inner')
  if (!column || !('animate' in column) || reducedMotion()) return Promise.resolve()
  const animation = (column as HTMLElement).animate([{ opacity: 1, transform: 'none' }, { opacity: 0.18, transform: 'translateY(-6px)' }],
    { duration: STEP_BACK, easing: 'ease-out', fill: 'forwards' })
  // The title leaves with it, so that the new one never appears over it.
  const title = document.querySelector('.chat:not(.chat-start) .chat-title')
  if (title && 'animate' in title) (title as HTMLElement).animate([{ opacity: 1 }, { opacity: 0 }], { duration: STEP_BACK, easing: 'ease-out', fill: 'forwards' })
  return animation.finished.then(() => undefined, () => undefined)
}
/** The conversation about to open rises in when its messages arrive. */
let risePending = false
export const setRise = (value: boolean) => { risePending = value }
export const takeRise = () => { const value = risePending; risePending = false; return value }
/** Step 3: the new messages rise into place. */
export const RISE: Keyframe[] = [{ opacity: 0, transform: 'translateY(20px)' }, { opacity: 1, transform: 'none' }]
