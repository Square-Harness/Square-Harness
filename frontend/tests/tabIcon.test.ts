// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { orbitAt } from '../src/tabIcon.ts'

test('the tab icon square pauses at each corner and glides between them, round in 2.6 s', () => {
  assert.deepEqual(orbitAt(0), [0, 0])
  assert.deepEqual(orbitAt(0.29 * 2600), [-7, 0])
  assert.deepEqual(orbitAt(0.54 * 2600), [-7, -7])
  assert.deepEqual(orbitAt(0.79 * 2600), [0, -7])
  assert.deepEqual(orbitAt(2600 + 0.29 * 2600), [-7, 0])
  const [x, y] = orbitAt(((0.08 + 0.25) / 2) * 2600)
  assert.ok(x < 0 && x > -7 && y === 0)
})
