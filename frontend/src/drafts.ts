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

/** The current attempt at a card of questions, keyed by ChatView like the card itself. */
const answersKey = (draft: string) => PREFIX + 'answers:' + draft

export function loadDraftAnswers(draft: string): unknown {
  try { return JSON.parse(sessionStorage.getItem(answersKey(draft)) || 'null') } catch { return null }
}

export function saveDraftAnswers(draft: string, answers: unknown[] | null) {
  try {
    if (answers) sessionStorage.setItem(answersKey(draft), JSON.stringify(answers))
    else sessionStorage.removeItem(answersKey(draft))
  } catch { /* private mode or a full store: the answers live only on the page */ }
}

/** The message of the next commit in a linked folder (git.ts), by the revision of its link. '' is kept: the reader
 * emptied the message Git had prepared. */
const commitKey = (folder: string) => PREFIX + 'commit:' + folder

export function loadDraftCommit(folder: string): string | null {
  try { return sessionStorage.getItem(commitKey(folder)) } catch { return null }
}

export function saveDraftCommit(folder: string, text: string | null) {
  try {
    if (text === null) sessionStorage.removeItem(commitKey(folder))
    else sessionStorage.setItem(commitKey(folder), text)
  } catch { /* private mode or a full store: the message lives only on the page */ }
}

/** Said by the page of a worker that ended without its result (Ask again): the message that started the card `card` of
 * the conversation goes back into its message box. */
export const ASK_AGAIN = 'square-ask-again'
export type AskAgain = { chat: string; card: number }

/** Text added to a message being written, after what is already there. */
export const joinDraft = (draft: string, text: string) => draft.trim() ? draft.trimEnd() + '\n\n' + text : text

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
