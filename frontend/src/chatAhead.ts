// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Conversations kept at hand, so that opening one is drawn at once:
// - the last conversations opened, and those read ahead, are kept in memory as they were last read. A view that
//   opens one shows that copy immediately and asks the server again at once (ChatView): what changed since replaces
//   it a moment later, so a copy is never the last word;
// - when the pointer rests on a row, or is pressed on it, its saved messages are asked for at once; the view that
//   opens it a moment later takes that answer instead of asking again (within a few seconds, once).
import { api, type Chat } from './api'

const KEEP = 4000
const ahead = new Map<string, { at: number; answer: Promise<Chat> }>()

// The copies: the most recently used last. Bounded by count and by size (a long literature review is about a
// megabyte of JSON), so that memory stays small. A copy's size is the number of characters of the response it was
// read from: everything the copy holds (messages, thinking, tool calls, cards, run states), not a list of fields.
const KEPT = 12
const KEPT_CHARS = 6_000_000
const copies = new Map<string, { chat: Chat; size: number }>()

// Told of every copy kept (components/Warmup typesets it before it is opened).
const keptListeners = new Set<(chat: Chat) => void>()
export function onChatKept(listener: (chat: Chat) => void) {
  keptListeners.add(listener)
  return () => { keptListeners.delete(listener) }
}
/** Whether a copy of this conversation is in memory (without counting as a use of it). */
export const hasChat = (id: string) => copies.has(id)

/** Keep this read of a conversation as its latest copy (`chars`: the size of the response it came in). */
export function rememberChat({ chat, chars }: { chat: Chat; chars: number }): Chat {
  copies.delete(chat.id)
  copies.set(chat.id, { chat, size: chars })
  for (const listener of keptListeners) listener(chat)
  let total = 0
  for (const copy of copies.values()) total += copy.size
  for (const [key, copy] of copies) {
    if (copies.size <= KEPT && total <= KEPT_CHARS) break
    if (key === chat.id) continue
    copies.delete(key)
    total -= copy.size
  }
  return chat
}

/** The latest copy of a conversation in memory, if any (shown at once, then brought up to date). */
export function keptChat(id: string): Chat | null {
  const copy = copies.get(id)
  if (!copy) return null
  copies.delete(id)
  copies.set(id, copy)
  return copy.chat
}

/** A deleted conversation leaves no copy behind. */
export function forgetChat(id: string) {
  copies.delete(id)
  ahead.delete(id)
}

export function readAhead(id: string) {
  const held = ahead.get(id)
  if (held && performance.now() - held.at < KEEP) return
  // The view that opens it reports a failure; a read ahead that fails is silent. One that arrives is kept.
  const answer = api.chat(id).then(rememberChat)
  answer.catch(() => undefined)
  ahead.set(id, { at: performance.now(), answer })
  if (ahead.size > 8) for (const [key, value] of ahead) if (performance.now() - value.at >= KEEP) ahead.delete(key)
}

/** The answer read ahead for this conversation, once; otherwise a fresh request. Either is kept as its copy. */
export function chatNow(id: string): Promise<Chat> {
  const held = ahead.get(id)
  ahead.delete(id)
  if (held && performance.now() - held.at < KEEP) return held.answer
  const answer = api.chat(id).then(rememberChat)
  answer.catch(() => undefined)
  return answer
}
