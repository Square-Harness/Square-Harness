// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apiFetch, onUnauthorized, SessionExpired } from '../src/api.ts'

// Access answers an expired session with a redirect: that, and not a network failure, asks the user to sign in again.
test('only a confirmed Access redirect expires a hosted session', async () => {
  let reply: 'network' | 'redirect' = 'network'
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input))
    if (reply === 'network') throw new TypeError('Failed to fetch')
    return { type: 'opaqueredirect', status: 0, ok: false } as unknown as Response
  }) as typeof fetch
  const expiries: string[] = []
  onUnauthorized((reason) => expiries.push(reason))

  await assert.rejects(apiFetch('/api/chats', { method: 'POST' }), (error) => !(error instanceof SessionExpired))
  assert.deepEqual([calls, expiries], [['/api/chats'], []])

  reply = 'redirect'
  await assert.rejects(apiFetch('/api/chats', { method: 'POST' }), SessionExpired)
  assert.deepEqual([calls.slice(1), expiries], [['/api/chats', '/api/account'], ['expired']])
})
