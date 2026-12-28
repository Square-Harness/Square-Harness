// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Status is a square: the mathematician's end-of-proof mark in its states.
import { useMemo, type CSSProperties } from 'react'
import type { Candidate, ReviewIssue } from '../api'

export type Variant =
  | 'reviewed' | 'gap' | 'refuted' | 'uncertain' | 'complete'
  | 'running' | 'paused' | 'spent' | 'error' | 'ready' | 'partial' | 'limited' | 'waiting' | 'halted' | 'read'

const BOX = { x: 2.75, y: 2.75, width: 10.5, height: 10.5, rx: 1 }

/** The working square's cycle (shell.css: sq-pulse, sq-turn), in ms. */
export const WORKING_CYCLE = 4200

export function Square({ variant, size = 14, label }: { variant: Variant; size?: number; label?: string }) {
  // Every working square on screen is at the same point of the cycle, whenever it appeared: the animation starts at
  // its element's arrival, so it is moved back by the time elapsed since a multiple of the cycle on the clock.
  const running = variant === 'running'
  const phase = useMemo(() => running ? { '--sq-phase': `-${Date.now() % WORKING_CYCLE}ms` } as CSSProperties : undefined, [running])
  return (
    <svg className={`sq sq-${variant}`} width={size} height={size} viewBox="0 0 16 16" style={phase}
      role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {label && <title>{label}</title>}
      {variant === 'complete' || variant === 'read' ? (
        <rect {...BOX} className="sq-fill" />
      ) : variant === 'running' ? (
        // Frame and filling turn as one group, and the filling grows by its height, not by a transform: a browser
        // that moves a transform animation to its compositor rounds each moving layer to whole pixels on its own,
        // which put a small square's filling off centre in its frame (Firefox, 11 and 12 px).
        <g className="sq-turn">
          <rect {...BOX} className="sq-box" />
          <rect x="4.25" y="4.25" width="7.5" height="7.5" rx="0.75" className="sq-pulse" />
        </g>
      ) : (
        <rect {...BOX} className="sq-box" />
      )}
      {variant === 'reviewed' && <path d="M13.25 2.75V13.25H2.75Z" className="sq-fill" />}
      {(variant === 'partial' || variant === 'limited') && <rect x="2.75" y="8.5" width="10.5" height="4.75" className="sq-fill" />}
      {variant === 'refuted' && <path d="M5 5l6 6M11 5l-6 6" className="sq-mark" />}
      {variant === 'halted' && <path d="M4.5 11.5l7-7" className="sq-mark" />}
      {variant === 'paused' && <path d="M6.5 5.5v5M9.5 5.5v5" className="sq-mark" />}
      {variant === 'spent' && <path d="M5.2 8h5.6" className="sq-mark" />}
      {variant === 'uncertain' && <path d="M6.2 6.6a1.8 1.8 0 1 1 2.7 1.5c-.6.35-.9.6-.9 1.2M8 11v.3" className="sq-mark" />}
      {variant === 'error' && <path d="M8 5v3.6M8 10.6v.4" className="sq-mark" />}
    </svg>
  )
}

/** A small count against a known limit, drawn in squares: one square for each attempt or round that has started,
 * filled when it is done, the working square for the one in progress. Nothing is drawn for those still to come: a
 * second square appears when a second attempt starts. Above twelve it draws nothing and the caller keeps its bar.
 * A `label` names the count for a screen reader; without one the squares only repeat the text beside them. */
export const COUNT_SQUARES_MAX = 12
export const countsInSquares = (limit: number | null | undefined): limit is number =>
  !!limit && Number.isInteger(limit) && limit >= 1 && limit <= COUNT_SQUARES_MAX

export function CountSquares({ used, limit, running = false, label, size = 11 }: { used: number; limit: number | null | undefined; running?: boolean; label?: string; size?: number }) {
  if (!countsInSquares(limit)) return null
  const started = Math.max(0, Math.min(limit, Math.floor(used)))
  const live = running && started >= 1
  if (!started) return null
  return (
    <span className="count-squares" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true} title={label}>
      {Array.from({ length: started }, (_, i) =>
        <Square key={i} size={size} variant={live && i === started - 1 ? 'running' : 'complete'} />)}
    </span>
  )
}

type Look = { variant: Variant; label: string }

export function proofLook(status: string, running = false, version = 2): Look {
  if (status === 'waiting_for_evidence') return { variant: running ? 'running' : 'paused', label: running ? 'Gathering requested evidence' : 'Evidence request saved' }
  if (running) return { variant: 'running', label: 'Running' }
  if (version === 1 && status === 'candidate_complete') return { variant: 'complete', label: 'Complete candidate, audited by the v0.4 engine' }
  switch (status) {
    case 'candidate_complete': return { variant: 'complete', label: 'Response reviewed; proof or counterexample' }
    case 'uncertain': return { variant: 'uncertain', label: 'The model review is uncertain' }
    case 'review_unavailable': return { variant: 'spent', label: 'No usable review' }
    case 'attempts_exhausted': return { variant: 'spent', label: 'Attempts used up' }
    case 'budget_exhausted': return { variant: 'spent', label: 'Budget used up' }
    case 'budget_violation': return { variant: 'error', label: 'Stopped: the model server exceeded the token cap' }
    case 'paused': return { variant: 'paused', label: 'Paused' }
    case 'partial': return { variant: 'partial', label: 'Partial proof, checks pending' }
    case 'failed': return { variant: 'error', label: 'Work stopped' }
    case 'running': return { variant: 'paused', label: 'Interrupted, can resume' }
    case 'ready': return { variant: 'ready', label: 'Ready to start' }
    case 'needs_context': return { variant: 'error', label: 'Needs a larger context' }
    case 'needs_recovery': return { variant: 'error', label: 'Needs recovery' }
    // Statuses of legacy v0.4 jobs
    case 'stalled': return { variant: 'spent', label: 'Stalled' }
    case 'error': return { variant: 'error', label: 'Stopped by an error' }
    default: return { variant: 'uncertain', label: status }
  }
}

/** `kind` tells a finished literature review from a finished write-up; older literature jobs end 'listed'. */
export function researchLook(status: string, running = false, kind?: string): Look {
  if (running) return { variant: 'running', label: 'Running' }
  switch (status) {
    // The report is delivered: the green mark is for a check that found nothing, which only a verdict says.
    case 'reviewed': return { variant: 'complete', label: 'Reviewed by the model' }
    case 'complete': return { variant: 'complete', label: kind === 'literature' ? 'Review written' : 'Written and compiled' }
    case 'listed': return { variant: 'complete', label: 'Reading list checked' }
    case 'saved': return { variant: 'complete', label: 'Style saved' }
    case 'partial': return { variant: 'partial', label: 'Partial result: see what is missing' }
    case 'needs_input': return { variant: 'paused', label: 'Waiting for material: see what is missing' }
    case 'failed': return { variant: 'error', label: 'Work stopped' }
    case 'budget_exhausted': return { variant: 'spent', label: 'Budget used up' }
    case 'budget_violation': return { variant: 'error', label: 'Stopped: the model server exceeded the token cap' }
    case 'paused': return { variant: 'paused', label: 'Paused' }
    case 'running': return { variant: 'paused', label: 'Interrupted, can resume' }
    case 'ready': return { variant: 'ready', label: 'Ready to start' }
    case 'error': return { variant: 'error', label: 'Stopped by an error' }
    default: return { variant: 'uncertain', label: status }
  }
}

/** A candidate by its review; an unreviewed one by whether the answer was finished. */
export function candidateLook(candidate: Pick<Candidate, 'review_status' | 'transport_complete'>): Look {
  switch (candidate.review_status) {
    case 'no_issue_found': return { variant: 'reviewed', label: 'No gap found' }
    case 'issues_found': return { variant: 'gap', label: 'Issues found' }
    case 'uncertain': return { variant: 'uncertain', label: 'Review uncertain' }
    case 'review_unavailable': return { variant: 'spent', label: 'Review unavailable' }
    default: return candidate.transport_complete ? { variant: 'ready', label: 'Not reviewed yet' } : { variant: 'partial', label: 'Unfinished answer' }
  }
}

export const reviewStatusLook = (status: string) => candidateLook({ review_status: status as Candidate['review_status'], transport_complete: true })

export function issueLook(kind: ReviewIssue['kind'] | string): Look {
  switch (kind) {
    case 'invalid_inference': return { variant: 'refuted', label: 'Invalid inference' }
    case 'missing_justification': return { variant: 'gap', label: 'Missing justification' }
    default: return { variant: 'uncertain', label: 'Uncertainty' }
  }
}

// Mirrors the engine: finished jobs return their saved result instead of running,
// and legacy v0.4 jobs (version 1) are read-only.
export const proofResumable = (status: string, version = 2) => version === 2 && ['ready', 'running', 'waiting_for_evidence', 'paused'].includes(status)
export const researchResumable = (status: string) => ['ready', 'running', 'paused', 'error'].includes(status)
