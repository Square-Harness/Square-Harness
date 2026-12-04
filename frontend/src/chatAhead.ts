// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Reading a conversation a little ahead: when the pointer rests on its row, or is pressed on it, its saved messages
// are asked for at once; the view that opens it a moment later takes that answer instead of asking again. An answer
// is used once and within a few seconds, so nothing stale is ever shown.
import { api, type Chat } from './api'

const KEEP = 4000
const ahead = new Map<string, { at: number; answer: Promise<Chat> }>()

export function readAhead(id: string) {
  const held = ahead.get(id)
  if (held && performance.now() - held.at < KEEP) return
  const answer = api.chat(id)
  answer.catch(() => undefined)  // the view that opens it reports a failure; a read ahead that fails is silent
  ahead.set(id, { at: performance.now(), answer })
  if (ahead.size > 8) for (const [key, value] of ahead) if (performance.now() - value.at >= KEEP) ahead.delete(key)
}

/** The answer read ahead for this conversation, once; otherwise a fresh request. */
export function chatNow(id: string): Promise<Chat> {
  const held = ahead.get(id)
  ahead.delete(id)
  return held && performance.now() - held.at < KEEP ? held.answer : api.chat(id)
}
