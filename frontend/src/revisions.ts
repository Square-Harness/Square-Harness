// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { Chat } from './api'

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
