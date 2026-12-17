// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { Chat, TranscriptItem } from './api'

/**
 * Whether the changes a Revise worker made (the card at `index`) can still be reverted: right after the turn that
 * made them, while the conversation is idle and has no later message, and only once. The server checks the same.
 */
export function canRevert(chat: Chat | null | undefined, index: number | null | undefined) {
  if (!chat || index == null) return false
  const item = chat.transcript[index]
  if (!item?.outputs?.revision || item.outputs.reverted) return false
  if (chat.transcript.slice(index + 1).some(entry => entry.role === 'user')) return false
  return !['running', 'queued'].includes(chat.assistant_status || '')
}

/**
 * The Revise cards of a conversation whose file was written again later in it, each with the latest revision of that
 * file ('' when it is a document created anew): the conversation keeps the versions of the latest change alone, so an
 * earlier card's changes can no longer be shown.
 */
export function laterRevisions(transcript: TranscriptItem[] | undefined): Map<string, string> {
  const latest = new Map<string, string>(), cards: [string, string][] = []
  for (const item of transcript || []) {
    const outputs = item.role === 'route' ? item.outputs : undefined
    if (!outputs?.document) continue
    if (outputs.revision) cards.push([outputs.revision, outputs.document])
    latest.set(outputs.document, outputs.revision || '')
  }
  return new Map(cards.flatMap(([revision, path]) => latest.get(path) === revision ? [] : [[revision, latest.get(path)!]]))
}
