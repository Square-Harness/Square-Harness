// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The steps of a proof, for its page and for its card. The engine's phases and its ends: proof.py (_advance, _review).
import type { ClaimOutcome, ProofDetail, ProofListItem } from '../api'
import { proofLook, proofResumable, type Variant } from '../components/Square'
import { plural } from '../format'
import type { RunState, Step, WorkerSteps } from '../workerSteps'

/** What the steps are read from: a proof's list entry has it all but the number of `objections`, which its page adds. */
type Proof = {
  status: string; running: boolean; version: number
  pending?: { index: number; phase: string; kind: string } | null
  attempts?: (NonNullable<ProofListItem['attempts']>[number] & { objections?: number })[]
  rounds?: { limit: number | null }
  /** What the accepted answer does with the statement. */
  claim_outcome?: ClaimOutcome
}

/** The state a proof's own record gives. The run of a conversation can say more: stopped by the person, or failed. */
export function proofState(p: Proof): RunState {
  const { status, running, version } = p
  if (running) return 'working'
  if (proofResumable(status, version)) return 'paused'
  // Attempts used up with a whole answer that was read: the reader's objections are the outcome.
  if (['candidate_complete', 'uncertain', 'review_unavailable'].includes(status)
    || status === 'attempts_exhausted' && objected(p)) return 'done'
  return ['attempts_exhausted', 'budget_exhausted', 'stalled', 'partial'].includes(status) || version === 1 && status !== 'error' ? 'stopped' : 'failed'
}

const refutes = ({ status, claim_outcome }: Proof) => status === 'candidate_complete' && claim_outcome === 'refuted'
const objected = ({ attempts = [] }: Proof) => attempts.some((attempt) => attempt.review_status === 'issues_found')

/** The square of a proof that has ended, on its card and on its page. */
export const proofSquare = (p: Proof): Variant => p.status === 'candidate_complete' ? (refutes(p) ? 'refuted' : 'reviewed')
  : p.status === 'attempts_exhausted' && objected(p) ? 'gap' : proofLook(p.status, false, p.version).variant

/** How an ended proof ended, in a sentence. `accepted`: the attempt whose answer the reader accepted. */
function outcome(p: Proof, accepted: number): string {
  const gaps = objected(p)
  switch (p.status) {
    case 'candidate_complete': {
      const at = accepted > 1 ? `, at attempt ${accepted}` : ''
      // An accepted answer can be a counterexample. Reviews saved before they said which are left to the reader.
      return refutes(p) ? `The answer refutes the statement. A second reader found no gap in it${at}.`
        : `A second reader found no gap${at}.` + (p.claim_outcome === 'unclassified' ? ' Read the answer to see whether it proves or refutes the statement.' : '')
    }
    case 'uncertain': return 'The check did not settle whether the answer is right.'
    case 'review_unavailable': return gaps ? 'The second reader found a gap, and the new proof could not be checked.' : 'The proof is written, but it could not be checked.'
    case 'attempts_exhausted': return gaps ? 'The second reader still has objections.' : 'It used all its attempts before a finished proof.'
    case 'budget_exhausted': return 'Its budget is used up.'
    case 'budget_violation': return 'The model server went over the token limit.'
    case 'needs_context': return 'It needs a model with a larger context.'
    case 'needs_recovery': return 'Its saved record needs recovery.'
    case 'error': case 'failed': return 'An error stopped the work.'
    default: return 'It stopped before a finished proof.'
  }
}

const READER = 'A second reader looks for a gap'

/** The steps, and one sentence: on the step under way (or the one a pause left), or on how the work ended. */
export function proofSteps(p: Proof): WorkerSteps {
  const { status, pending, attempts = [] } = p
  const state = proofState(p)
  const ended = state !== 'working' && state !== 'paused'
  const accepted = attempts.find((attempt) => attempt.review_status === 'no_issue_found')?.index || 0
  const last = Math.max(1, pending?.index || 0, ...attempts.map((attempt) => attempt.index))
  const end = outcome(p, accepted)
  // The earlier engine's jobs, and an entry read before it had any attempt, keep no steps to show.
  if (p.version === 1 || state === 'done' && !attempts.length) return { steps: [], now: ended ? end : 'Working on the proof.' }

  const steps: Step[] = []
  let now = ''
  let gap = false  // the reader found a gap in the attempt before
  let cut = false  // the attempt before ended before its answer did
  let gaps = 0, checks = 0
  // The step under way: marked as failed when an error ended the work there.
  const current = (title: string, sentence: string, line?: string) => {
    now = sentence
    steps.push({ title, line, kind: state === 'failed' ? 'failed' : 'now' })
  }
  const waiting = status !== 'waiting_for_evidence' ? '' : p.running ? 'A reference it needs is being looked up' : 'It needs a reference looked up'
  const writing = (fresh: boolean): [string, string] => gap ? ['Write it again, without the gap', 'Writing the proof again: the reader found a gap.']
    : cut && fresh ? ['Write it again from the start', 'Writing the proof again from the start.']
    : cut ? ['Finish writing it', 'Finishing the proof: the last answer was cut short.']
    : ['Write a proof', 'Writing a proof.']
  const checking = () => checks ? 'Check it again' : 'Check it'

  for (let index = 1; index <= last; index++) {
    const attempt = attempts.find((item) => item.index === index)
    const [title, sentence] = writing((attempt?.kind || pending?.kind) === 'retry')
    if (!attempt?.transport_complete) {
      if (index === last && state !== 'done') {
        current(title, waiting ? 'Looking up a reference the proof needs.' : attempt && pending?.kind !== 'retry' ? 'Finishing the proof from the work already saved.' : sentence,
          waiting || (!attempt ? undefined : p.running && pending?.kind !== 'retry' ? 'Continuing from the saved part' : 'Cut short before its end'))
        steps.push({ title: checking(), line: READER, kind: 'next' })
      } else steps.push({ title, line: 'Cut short before its end', kind: 'done' })
      gap = false; cut = true
      continue
    }
    steps.push({ title, line: 'Written', kind: 'done' })
    cut = false
    const review = attempt.review_status
    gap = review === 'issues_found'
    if (gap) {
      gaps++
      steps.push({ title: checking(), line: attempt.objections ? `A gap: ${plural(attempt.objections, 'objection')}` : 'It found a gap', kind: 'done', gap: true })
    } else if (review === 'no_issue_found') steps.push({ title: checking(), line: 'No gap found', kind: 'done' })
    else if (review === 'uncertain') steps.push({ title: checking(), line: 'It did not settle the question', kind: 'done' })
    else if (status === 'review_unavailable') steps.push({ title: checking(), line: review === 'unreviewed' ? 'Not checked: too little of its budget was left' : 'No usable check', kind: 'failed' })
    else current(checking(), waiting ? 'Looking up a reference the second reader needs.'
      : checks ? 'A second reader is checking the new proof.'
      : 'A second reader is checking the proof. It sees the statement and the proof, not how the proof was found.',
      waiting || (review === 'review_unavailable' ? 'The first check could not be used: it is done once more' : READER))
    checks++
  }
  // A gap was found and the next attempt has not begun: it is the step under way.
  if (gap && state !== 'done') {
    const [title, sentence] = writing(false)
    current(title, sentence)
    steps.push({ title: checking(), line: READER, kind: 'next' })
  }
  // Before any gap, what a gap would lead to, as long as an attempt is left for it.
  const room = !p.rounds?.limit || last < p.rounds.limit
  if (!gaps && room && (accepted || state !== 'done')) steps.push({ title: 'Fix it, if the reader finds a gap',
    line: accepted ? 'Not needed' : 'Then it is checked again', kind: accepted ? 'skipped' : 'next' })
  steps.push({ title: refutes(p) ? 'Give you the refutation' : 'Give you the proof', kind: state === 'done' ? 'done' : 'next', line: state !== 'done' || accepted ? undefined
    : status === 'uncertain' ? 'Not confirmed by the check' : gaps ? 'With the reader’s objections' : 'Not checked' })
  return { steps, now: ended ? end : now }
}

/** The last review of an answer that gave a usable reply. */
export const lastReview = (data: ProofDetail, candidate: string) =>
  [...data.reviews].reverse().find((review) => review.candidate === candidate && review.response)

/** What the steps are read from, in a proof's page: each attempt by its last answer, as the list entry has it. */
export function proofOf(data: ProofDetail): Proof {
  const last = new Map(data.candidates.map((candidate) => [candidate.attempt, candidate]))
  return {
    status: data.status, running: data.running, version: data.version, pending: data.pending, rounds: data.budget.rounds,
    claim_outcome: data.claim_outcome,
    attempts: [...last].map(([index, candidate]) => ({
      index, kind: candidate.kind, review_status: candidate.review_status, transport_complete: candidate.transport_complete,
      objections: lastReview(data, candidate.id)?.response?.issues.length,
    })),
  }
}
