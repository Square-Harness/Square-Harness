// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Fresh work uses High. Earlier levels can still be displayed on saved jobs.
import type { Defaults } from './api'

export type EffortKind = 'proof' | 'literature' | 'research' | 'writeup' | 'style'
export type EffortLevel = 'low' | 'medium' | 'high'

// Effort sets checking depth and attempts. Token estimates remain in this
// table for older integrations; they are not cumulative limits for new work.
export const EFFORTS: {
  id: EffortLevel; label: string; hint: string
  tries: number; minutes: number; tokens: number; input: number; requests: number; chars: number
}[] = [
  { id: 'low', label: 'Low', hint: 'One quick try', tries: 1, minutes: 1, tokens: 30_000, input: 120_000, requests: 20, chars: 15_000 },
  { id: 'medium', label: 'Medium', hint: 'Several passes with independent checks', tries: 3, minutes: 15, tokens: 60_000, input: 240_000, requests: 50, chars: 30_000 },
  { id: 'high', label: 'High', hint: 'Deeper checking and more approaches', tries: 5, minutes: 30, tokens: 100_000, input: 400_000, requests: 80, chars: 60_000 },
]

export const LEVELS = EFFORTS.map((effort) => effort.id)

export type Limits = {
  rounds?: number; tokens: number | null; seconds?: number; input_tokens?: number | null; requests?: number | null; chars?: number | null
  solve_tokens?: number; verify_tokens?: number
}

const count = (value: number) => new Intl.NumberFormat('en-US').format(Math.round(value))

export function isLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (LEVELS as string[]).includes(value)
}

/** Whether the server runs a hosted DS4 profile (deepinfra, openrouter): it then sends its DS4 budget profile. */
export function isDS4(defaults: Defaults): boolean {
  return !!defaults.budget_profile && defaults.budget_profile !== 'default'
}

export function effortLimits(kind: EffortKind, defaults: Defaults): Limits {
  const preset = defaults.effort_presets?.high
  if (kind === 'proof') {
    return { rounds: defaults.proof_rounds, seconds: timeLimit(defaults.proof_seconds), tokens: defaults.proof_tokens,
      solve_tokens: preset?.solve_tokens ?? defaults.proof_solve_tokens, verify_tokens: preset?.verify_tokens ?? defaults.proof_verify_tokens }
  }
  const base: Limits = { tokens: defaults.research_tokens, input_tokens: defaults.research_input_tokens,
    seconds: timeLimit(defaults.research_seconds) }
  if (kind === 'writeup' || kind === 'style') return base
  return { ...base, rounds: defaults.research_rounds, requests: sourceLimit(defaults.research_requests),
    chars: sourceLimit(defaults.research_chars) }
}

function timeLimit(seconds: number) {
  return seconds === Number.MAX_SAFE_INTEGER ? undefined : seconds
}

function sourceLimit(value: number | null | undefined) {
  return value == null || value === Number.MAX_SAFE_INTEGER ? null : value
}

export function minutesLabel(seconds: number) {
  if (seconds < 60) return `${Number(seconds.toFixed(2))} s`
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`
  const hours = seconds / 3600
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} h`
}

export function describeLimits(kind: EffortKind, limits: Limits) {
  const tries = (n: number, one: string) => `${count(n)} ${n === 1 ? one : one + 's'}`
  const details = []
  if (kind === 'proof') details.push(`Up to ${tries(limits.rounds!, 'attempt')} with independent review`,
    `${count(limits.solve_tokens!)} tokens per solve and ${count(limits.verify_tokens!)} per review`)
  else if (kind === 'writeup') details.push('The writer can work in parts before compiling')
  else if (kind === 'literature') details.push('The review checks sources and saves supporting passages')
  else details.push(`${EFFORTS.find((effort) => effort.tries === limits.rounds)?.label || 'Custom'} checking depth`)
  if (limits.seconds != null) details.push(`up to ${minutesLabel(limits.seconds)} of work`)
  if (limits.requests != null) details.push(tries(limits.requests, 'source request'))
  if (limits.tokens != null) details.push(`up to ${count(limits.tokens)} output tokens`)
  return details.join(', ')
}
