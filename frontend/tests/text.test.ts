// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { callName, modeOptions, modeQuery, typedCall, validCall } from '../src/modeCalls.ts'
import { normalizeMath } from '../src/mathtext.ts'
import { chatTitle } from '../src/format.ts'

test('a skill is called by its name, and its earlier handle still calls it', () => {
  assert.equal(callName('quick_review'), 'proof_check')
  assert.equal(callName('referee'), 'review')
  assert.equal(callName('typo_check'), 'typo')
  assert.equal(callName('check'), 'literature_check')
  assert.equal(callName('prove'), 'prove')
  for (const [text, mode] of [['@proof_check the lemma', 'quick_review'], ['@quick_review the lemma', 'quick_review'],
    ['@review the paper', 'referee'], ['@referee the paper', 'referee'], ['@typo my draft', 'typo_check'],
    ['@typo_check my draft', 'typo_check'], ['@literature_check where?', 'check'], ['@check where?', 'check']] as const) {
    const call = typedCall(text)
    assert.equal(call?.mode, mode, text)
    assert.ok(validCall(text, call), text)
  }
  assert.equal(modeOptions('proof')[0].mode, 'quick_review')
  // The list follows a handle with an underscore as it is typed.
  assert.equal(modeQuery('@proof_c', 8)?.query, 'proof_c')
  assert.deepEqual(modeOptions('proof_c').map((item) => item.mode), ['quick_review'])
  assert.ok(modeOptions('ty').some((item) => item.mode === 'typo_check'))
})

test('an underscore that reads as a subscript never starts emphasis', () => {
  assert.equal(normalizeMath('Take (X12)_{1,2}=(X12)_{1,3}=1 here'), 'Take (X12)\\_{1,2}=(X12)\\_{1,3}=1 here')
  assert.equal(normalizeMath('an _emphasis_ stays'), 'an _emphasis_ stays')
  assert.equal(normalizeMath('$a_b$ and https://a.b/c_d'), '$a_b$ and https://a.b/c_d')
})

test('a conversation title is shown without a model label', () => {
  assert.equal(chatTitle('Conversation title: Energy inequality'), 'Energy inequality')
  assert.equal(chatTitle('Title of the paper'), 'Title of the paper')
})
