// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The passages quoted in a conversation's next message (Reply, components/ReplyQuote.tsx), and the one being edited,
// shared by the conversation (its chips above the message box) and the file viewer beside it (the passages quoted
// from the file, marked in its text and its margin). Kept in this tab with the conversation's draft (drafts.ts).

import { useCallback, useSyncExternalStore } from 'react'
import type { ReplyQuote } from './api'
import { DRAFTS_CLEARED, loadDraftQuotes, saveDraftQuotes } from './drafts'
import { restoredQuotes, storedQuotes } from './components/ReplyQuote'

type Entry = { quotes: ReplyQuote[]; editing: ReplyQuote | null }
type Change<T> = T | ((now: T) => T)

/** Per conversation (`''`: a new one, not created yet). */
const entries = new Map<string, Entry>()
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
window.addEventListener(DRAFTS_CLEARED, () => { entries.clear(); listeners.forEach((listener) => listener()) })

// A new conversation's start page has no conversation yet: what is quoted beside it (a file in the viewer) is that
// page's own, kept on the page only, sent with its first message, dropped when the page is left (dropNewQuotes).
// Kept for every new conversation, it showed up on the next one, about a file no longer in view, and went with its
// first message. Quotes kept for new conversations by earlier versions are dropped once.
saveDraftQuotes(null, [])

function entry(chat: string | null): Entry {
  let found = entries.get(chat || '')
  if (!found) {
    found = { quotes: chat ? restoredQuotes(loadDraftQuotes(chat)) : [], editing: null }
    entries.set(chat || '', found)
  }
  return found
}

const notify = () => listeners.forEach((listener) => listener())

function update(chat: string | null, change: (now: Entry) => Entry) {
  const before = entry(chat), after = change(before)
  if (after === before) return
  // An edit ends when its quote leaves the message box (removed, sent).
  const next = after.editing && !after.quotes.includes(after.editing) ? { ...after, editing: null } : after
  entries.set(chat || '', next)
  if (chat && next.quotes !== before.quotes) saveDraftQuotes(chat, storedQuotes(next.quotes))
  notify()
}

/** A start page left: what was quoted beside it goes with it. */
export function dropNewQuotes() {
  if (!entries.get('')?.quotes.length) return
  entries.delete('')
  notify()
}

/** Linking a folder adopts the start page without submitting its message. */
export function adoptNewQuotes(chat: string) {
  const pending = entries.get('')
  if (pending?.quotes.length) update(chat, () => pending)
}

/** The quotes of `chat`'s next message, the one being edited, and their setters (the state ChatView had). */
export function useDraftQuotes(chat: string | null) {
  const { quotes, editing } = useSyncExternalStore(subscribe, () => entry(chat))
  const setQuotes = useCallback((change: Change<ReplyQuote[]>) => update(chat, (now) => {
    const quotes = typeof change === 'function' ? change(now.quotes) : change
    return quotes === now.quotes ? now : { ...now, quotes }
  }), [chat])
  const setEditing = useCallback((change: Change<ReplyQuote | null>) => update(chat, (now) => {
    const editing = typeof change === 'function' ? change(now.editing) : change
    return editing === now.editing ? now : { ...now, editing }
  }), [chat])
  return { quotes, editing, setQuotes, setEditing }
}
