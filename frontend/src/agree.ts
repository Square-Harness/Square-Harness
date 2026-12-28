// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What cannot be put back is asked about first. A browser has its own question, but it cannot offer to save: the page asks
// (components/Agree.tsx) when files would lose their text. In the desktop app it always asks: that window answers
// `window.confirm` at once, without showing it, with a promise that reads as a yes.

import { useSyncExternalStore } from 'react'

/** `text`: the question, on its own. `yes`: what the button that agrees says. `unsaved`: the files whose text would be lost,
 * which can be saved instead. */
export type Question = { text: string; yes: string; unsaved?: string[] }
type Asked = Question & { then: () => void }

let asked: Asked | null = null
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const put = (next: Asked | null) => { asked = next; listeners.forEach((listener) => listener()) }

/** Runs `then` once the reader agrees: before this returns when the browser asks, later when the page does. Not agreed: nothing. */
export function agree(question: Question, then: () => void) {
  if (question.unsaved || globalThis.customElements?.get('square-commands')) put({ ...question, then })
  else if (window.confirm(question.text)) then()
}
export const closeQuestion = () => put(null)
export const useQuestion = () => useSyncExternalStore(subscribe, () => asked)
