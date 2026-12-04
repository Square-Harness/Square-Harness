// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The start page and a conversation are one view (ChatView). Its key is the same before and after the first message,
// so React keeps the message box: the draft, the focus and the attachments survive, and the box glides to its place.
// Going back to a new conversation mounts a fresh view, which plays the same movement in reverse.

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

/** Where a conversation's message field was when the view left it, for the start page that replaces it. */
type Place = { top: number; width: number; at: number }
let lastField: Place | null = null
export function rememberField(element: Element | null | undefined) {
  if (!element) return
  const box = element.getBoundingClientRect()
  lastField = { top: box.top, width: box.width, at: performance.now() }
}
/** The place recorded by the conversation that has just been replaced (in the same commit), if any. */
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
