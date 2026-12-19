// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Unsent messages, kept per conversation in this browser tab (sessionStorage): a draft survives a reload and a
// visit to another conversation, and goes when the tab closes or the account signs out. Only the text is kept;
// attachments are chosen again; passages quoted with Reply are kept too. Nothing is sent to the server.
const PREFIX = 'square-draft:'
const key = (chat: string | null) => PREFIX + (chat || 'new')

export function loadDraft(chat: string | null): string {
  try { return sessionStorage.getItem(key(chat)) || '' } catch { return '' }
}

export function saveDraft(chat: string | null, text: string) {
  try {
    if (text.trim()) sessionStorage.setItem(key(chat), text)
    else sessionStorage.removeItem(key(chat))
  } catch { /* private mode or a full store: the draft lives only on the page */ }
}

/** The passages quoted in a conversation's unsent message (Reply, components/ReplyQuote.tsx), kept the same way. */
const quotesKey = (chat: string | null) => PREFIX + 'quotes:' + (chat || 'new')

export function loadDraftQuotes(chat: string | null): unknown {
  try { return JSON.parse(sessionStorage.getItem(quotesKey(chat)) || '[]') } catch { return [] }
}

export function saveDraftQuotes(chat: string | null, quotes: unknown[]) {
  try {
    if (quotes.length) sessionStorage.setItem(quotesKey(chat), JSON.stringify(quotes))
    else sessionStorage.removeItem(quotesKey(chat))
  } catch { /* private mode or a full store: the quotes live only on the page */ }
}

/** The answers being given on a card of questions (components/QuestionCard.tsx), kept the same way, per card: the
 * conversation and the transcript index of the reply that asked. */
const answersKey = (chat: string, reply: number) => PREFIX + 'answers:' + chat + ':' + reply

export function loadDraftAnswers(chat: string, reply: number): unknown {
  try { return JSON.parse(sessionStorage.getItem(answersKey(chat, reply)) || 'null') } catch { return null }
}

export function saveDraftAnswers(chat: string, reply: number, answers: unknown[] | null) {
  try {
    if (answers) sessionStorage.setItem(answersKey(chat, reply), JSON.stringify(answers))
    else sessionStorage.removeItem(answersKey(chat, reply))
  } catch { /* private mode or a full store: the answers live only on the page */ }
}

/** Said when the drafts are cleared: what the page holds of them (quoteDrafts.ts) goes too. */
export const DRAFTS_CLEARED = 'square-drafts-cleared'

/** Another person may use this tab next (sign-out, account change). */
export function clearDrafts() {
  try {
    for (let index = sessionStorage.length - 1; index >= 0; index--) {
      const name = sessionStorage.key(index)
      if (name?.startsWith(PREFIX)) sessionStorage.removeItem(name)
    }
  } catch { /* nothing was stored */ }
  window.dispatchEvent(new Event(DRAFTS_CLEARED))
}
