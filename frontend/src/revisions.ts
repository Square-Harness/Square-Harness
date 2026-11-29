// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { api, REVISION_CHANGED, type Chat } from './api'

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

/** Revert once the reader confirms. A file changed since the revision asks a second time: those changes go too.
 * Resolves to whether the file was reverted. */
export async function revertRevision(chat: string, revision: string, path: string) {
  const name = path.split('/').pop()
  if (!window.confirm(`Put ${name} back as it was before these changes?`)) return false
  try {
    await api.revertRevision(chat, revision)
  } catch (reason) {
    if (!(reason as Error).message.includes(REVISION_CHANGED)) throw reason
    if (!window.confirm(`${name} was changed after these changes were made. Reverting also discards those later `
      + 'changes. Revert anyway?')) return false
    await api.revertRevision(chat, revision, true)
  }
  return true
}
