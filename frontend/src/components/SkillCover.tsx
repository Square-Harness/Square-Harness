// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { RouteMode } from '../api'
import { coverOf, MODE_CALLS } from '../modeCalls'
import { Glyph } from './Glyph'

function skillCover(mode: string) {
  if (mode === 'web_research') return mode
  if (mode === 'notes') return coverOf('notes')  // the hidden notes writer: Revise's cover
  return MODE_CALLS.some(call => call.mode === mode) ? coverOf(mode as RouteMode) : 'free'
}

/** A worker's cover: its sign on its colour. */
export function SkillCover({ mode, size }: { mode: string; size?: 'small' }) {
  const cover = skillCover(mode)
  return <span className={'agent-cover mode-' + cover + (size ? ' agent-cover-' + size : '')} aria-hidden="true"><Glyph mode={cover} /></span>
}
