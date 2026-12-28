// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { Activity, Agent, AgentStatus, Chat, ProofListItem, ResearchListItem, RunSummary, TranscriptItem, WebDiagnostics } from './api'
import { proofLook, researchLook, type Variant } from './components/Square'
import { plural } from './format'
import { workerName } from './modeCalls'
import { conversationAnswers, literatureReviewState } from './outputs'
import { PAGE_MODES, type NotebookPage, type PageMode } from './router'
import { VERDICTS } from './review'
import { laneSteps, neverBegan, sandboxFailed } from './steps/lane'
import { proofSquare, proofSteps } from './steps/proof'
import { researchSteps } from './steps/research'
import { writeupSteps } from './steps/writeup'
import { activityCaption, taskNotice, workNotice } from './workNotice'
import { guideOf, REVIEWED } from './workerGuide'
import { lineOf, REPLACED, stepAt, type RunState, type WorkerSteps } from './workerSteps'

export const agentLabels: Record<AgentStatus, string> = {
  scheduled: 'Scheduled', waiting: 'Waiting', running: 'Working', finished: 'Done', failed: 'Stopped by an error', stopped: 'Stopped',
}
// Work the person stopped has the neutral colour, as work they paused: red is for failures only.
export const agentSquares: Record<AgentStatus, Variant> = {
  scheduled: 'ready', waiting: 'waiting', running: 'running', finished: 'complete', failed: 'error', stopped: 'spent',
}

// Keep the run state for scheduling. A failed citation check can still leave a readable report.
function webReport(diagnostic: WebDiagnostics) {
  const kept = (diagnostic.retained ?? 0) > 0
  const issues = diagnostic.issues.map(({ code, count, sources }) => {
    let reason: string
    switch (code) {
      case 'unknown_label': reason = plural(sources?.length || count || 1, 'unknown citation'); break
      case 'unverified_destination': reason = plural(count || 1, 'unverified link'); break
      case 'passage_required': reason = 'Source reading incomplete'; break
      case 'no_citation': reason = 'Missing citations'; break
      case 'no_source': reason = 'No source opened'; break
      case 'generation_incomplete': reason = 'Writing interrupted'; break
      case 'invalid_report': reason = 'Invalid report format'; break
      default: reason = 'Report could not be verified'
    }
    return { reason, sources }
  })
  const limit = diagnostic.limitations?.length || 0
  const reason = issues[0]?.reason || (limit ? plural(limit, 'limitation') : '')
  const label = [kept ? 'Partial report' : 'No verified report', reason].filter(Boolean).join(' · ')
  const details = issues.filter(issue => issues.length > 1 || issue.sources?.length)
    .map(({ reason, sources }) => [reason, sources?.join(', ')].filter(Boolean).join(' · '))
  const variant: Variant = kept ? 'limited' : 'halted'
  return { label, variant, details }
}

/** What an open run of an Assistant conversation is doing, in a few words (in Parallel work):
 * "running 3 min", "waiting for a slot", "waits for the Revision (writing paper.tex)", "paused", "scheduled after the
 * Proof", "ready to start". `runs`: the conversation's open runs, to name another one; `now`: seconds, for a running time. */
export function runWords(run: RunSummary, runs: RunSummary[], now?: number) {
  const named = (id: string) => { const other = runs.find((item) => item.id === id); return other ? 'the ' + workerName(other.skill) : 'earlier work' }
  if (run.state === 'running') {
    const since = run.started_at ? Date.parse(run.started_at) / 1000 : null
    return 'running' + (now && since ? ` ${Math.max(0, Math.floor((now - since) / 60))} min` : '')
  }
  if (run.state === 'pausing') return run.stop_requested ? 'stopping' : 'pausing'
  if (run.state === 'paused') return 'paused'
  if (run.state === 'waiting') {
    if (run.reason === 'file' && run.target) return `waits for ${run.target.holder ? named(run.target.holder) : 'another worker'}`
      + (run.target.path ? ` (writing ${run.target.path.split('/').pop()})` : '')
    return run.reason === 'slot' ? 'waiting for a slot' : 'waiting'
  }
  if (run.state === 'scheduled') {
    if (run.reason === 'due') return 'ready to start'
    if (run.reason === 'prerequisite_failed') return 'blocked by missing evidence'
    if (run.reason === 'predecessor_stopped' || run.reason === 'proof_not_accepted') return 'waiting for you'
    return run.after?.length ? `scheduled after ${[...new Set(run.after.map(named))].join(' and ')}` : 'scheduled'
  }
  if (run.state === 'proposed') return 'proposed'
  return run.state
}
/** A page's sentence as the card's status line: its first part (before a colon or a second sentence), no full stop. */
function short(sentence: string) {
  const ends = [sentence.indexOf('. '), sentence.indexOf(': ')].filter((at) => at > 0)
  const first = ends.length ? sentence.slice(0, Math.min(...ends)) : sentence
  return first.endsWith('.') ? first.slice(0, -1) : first
}
export type AgentLane = Agent & {
  step: string
  /** Where its work stands, on its page and in the card's squares: its job's steps, or those of its own record. */
  steps: WorkerSteps
  state: RunState
  webDetails?: string[]
  stateLabel: string
  hasPreliminary: boolean
  /** The worker's page, opened as a notebook tab: its job's (PAGE_MODES), or its own when it has no job page. */
  page: NotebookPage
  result: { label: string; variant: Variant; outputId: string | null }
  /** The document a write-up, summary or literature review produced (its card's downloads), once saved. */
  documents: { job: string | null; outputs: NonNullable<TranscriptItem['outputs']> } | null
  /** What its result is worth once it has ended (limitOf). */
  limit?: string
}

/** The conversation's workers as last saved, with what their live events have said since: their latest activity and what
 * each model is doing now (`stages`, by worker; a worker it does not name keeps what the server said). */
export function liveAgents(chat: Chat, activity: Activity[], stages: Record<string, Agent['stage']>): Chat {
  if (!chat.agents?.some((agent) => agent.status === 'running')) return chat
  return { ...chat, agents: chat.agents.map((agent) => {
    if (agent.status !== 'running') return agent
    const last = agent.timeline.at(-1)?.time ?? 0
    const since = activity.filter((event) => event.child_id === agent.id && event.time > last)
    return { ...agent, stage: agent.id in stages ? stages[agent.id] : agent.stage, timeline: since.length ? [...agent.timeline, ...since] : agent.timeline }
  }) }
}

/** Whether the worker's file was held back by a newer message, which made it wait for a reviewed proof. */
export const heldBack = (agent: Pick<Agent, 'status' | 'error'>) => agent.status === 'failed' && agent.error?.code === 'condition_pending'
const HELD_BACK = 'Written, but not saved: your newer message makes its file wait for a reviewed proof'

/** What a worker's result is worth, as its page says it: nothing when nothing was written, or when the reader it speaks
 * of read nothing. */
function limitOf(mode: string, written: boolean, proof?: ProofListItem, job?: ResearchListItem) {
  const nothing = proof ? proof.version === 2 && !proof.reviewed
    : job ? job.status === 'needs_input' || job.verdict === 'unavailable' : mode === 'document' && !written
  return nothing ? undefined : mode === 'writeup' && job?.reviewed ? REVIEWED : guideOf(mode)?.limit
}

export function deriveAgents(chat: Chat, proofs: ProofListItem[] = [], research: ResearchListItem[] = []): AgentLane[] {
  const oldAnswers = conversationAnswers(chat)
  const agents = chat.agents || []
  // Another worker is named as in Contents: by its skill, and its number when there are several.
  const named = (run: string) => {
    const other = agents.find((agent) => agent.run?.id === run)
    const number = other ? workerNumber(agents, other) : 0
    return other ? 'the ' + workerName(other.mode) + (number ? ' ' + number : '') : 'earlier work'
  }
  return agents.map(agent => {
    const item = agent.card_index == null ? chat.transcript.find(card => card.role === 'route' && card.child_id === agent.id)
      : chat.transcript[agent.card_index]
    const proof = proofs.find(p => p.id === agent.job_id)
    const job = research.find(j => j.id === agent.job_id)
    const status = agent.status
    const spent = agent.error?.code === 'worker_budget_exhausted'
    const diagnostic = agent.web_diagnostics || item?.web_diagnostics
    const report = agent.mode === 'web_research' && (status === 'failed' || status === 'finished')
      && !spent
      && (!item?.native_status || ['partial', 'incomplete'].includes(item.native_status))
      && diagnostic?.retained != null ? webReport(diagnostic) : null
    const operational = status === 'failed' || status === 'stopped'
    let look = { label: agentLabels[status], variant: agentSquares[status] }
    // Its runs are saved, but not what it makes of them (workers.py).
    const partial = agent.mode === 'python_lab' && item?.native_status === 'partial'
    // A worker stopped by pausing the Assistant waits for Resume: paused, not failed. With a run, its state says it.
    const run = agent.run
    const pausedHere = run ? run.state === 'paused'
      : status === 'stopped' && chat.assistant_status === 'paused' && chat.assistant_resumable !== false
    // Written, but not saved: a newer message made its file wait for a proof (hub.py, check_condition). Nothing failed.
    const held = heldBack(agent)
    if (pausedHere && !spent) look = { label: 'Paused', variant: 'paused' }
    else if (report) look = { label: report.label, variant: report.variant }
    else if (operational && agent.error?.code) {
      if (spent) look = { label: 'Work limit reached', variant: 'spent' }
      else if (held) look = { label: 'Not saved', variant: 'waiting' }
    } else if (status === 'finished') {
      if (proof) {
        look = proofLook(proof.status, proof.running, proof.version)
      } else if (job) look = (job.verdict && VERDICTS[job.verdict]) || researchLook(job.status, job.running, job.kind)
      else if (agent.mode === 'prove') look = { label: 'Review status unavailable', variant: 'uncertain' }
      else if (partial) look = { label: 'Partial result', variant: 'limited' }
      else if (agent.answer_id || (agent.card_index != null && oldAnswers.has(agent.card_index))) look.label = 'Done'
      else if (agent.mode === 'check') look.label = 'Done'
    }
    const state: RunState = status === 'finished' || (report?.variant === 'limited' && agent.answer_id) ? 'done'
      : pausedHere && !spent ? 'paused' : status === 'stopped' || (operational && spent) || held ? 'stopped' : status === 'failed' ? 'failed' : 'working'
    const steps = proof ? proofSteps(proof) : job ? (job.kind === 'writeup' ? writeupSteps(job) : researchSteps(job))
      : laneSteps({ ...agent, status: state === 'done' ? 'finished' : state === 'stopped' ? 'stopped' : status, outputs: item?.outputs, partial, interpreted: item?.interpreted })
    // A finished proof or report ends on its card in the words of its page. A write-up's page has its own.
    if (status === 'finished' && !report) {
      if (proof && !proof.running && proof.version === 2 && proof.attempts?.length) look = { label: lineOf(steps.now), variant: proofSquare(proof) }
      else if (job && job.kind !== 'writeup' && !job.verdict && !job.running && ['reviewed', 'complete', 'listed'].includes(job.status)) look = { ...look, label: lineOf(steps.now) }
    }
    const at = stepAt(steps.steps)
    const latest = agent.timeline?.map(activityCaption).filter(Boolean).at(-1)
    // A Proof that asked for a reference check: the card names the skill at work, then what it is doing.
    const nested = status === 'running' && agent.using ? 'Using ' + workerName(agent.using.mode) : ''
    const pausedStep = !run ? (at ? `Paused at “${at}”` : 'Paused with the Assistant; Resume continues it')
      : run.reason === 'interrupted' ? 'Paused when the interface stopped; Resume continues it'
      : run.reason === 'retryable_error' ? 'Paused: ' + (run.error?.message || 'the model stopped answering')
      : neverBegan({ run }) ? 'Paused before it started' : at ? `Paused at “${at}”` : 'Paused with the conversation; Resume continues it'
    // The same words as its page (AgentGroup.tsx, laneSentence): work ended for good has nothing to resume.
    const stoppedStep = run?.reason === 'retired' ? lineOf(REPLACED) : neverBegan({ run }) ? 'Stopped before it started' : at ? `Stopped at “${at}”` : 'Stopped'
    if (status === 'scheduled') look = { label: run?.reason === 'due' ? 'Ready to start'
      : run?.reason === 'prerequisite_failed' ? 'Blocked by missing evidence'
      : run?.reason === 'predecessor_stopped' || run?.reason === 'proof_not_accepted'
      ? 'Waiting for you' : run?.after?.length ? 'Scheduled after ' + run.after.map(named).join(' and ') : 'Scheduled', variant: 'ready' }
    const step = run?.state === 'pausing' ? (run.stop_requested ? 'Stopping…' : 'Pausing…')
      : status === 'scheduled' ? look.label
      : status === 'waiting' ? (run?.started ? 'Waiting to continue' : 'Waiting to start')
      : pausedHere && look.variant === 'paused' ? pausedStep
      : report ? report.label
      : sandboxFailed(agent) ? 'The Python sandbox could not start'
      : spent ? '' : held ? HELD_BACK : status === 'stopped' ? stoppedStep
      : operational ? taskNotice(agent.error?.message || agent.outcome || '', chat.investigation?.tasks || [])
      : status === 'running' ? (nested ? [nested, latest].filter(Boolean).join(' · ') : short(steps.now))
      // Done without a verdict of its own: how it ended, as its page says it.
      : look.label === 'Done' ? lineOf(steps.now) : workNotice(agent.outcome || '')
    const cardOutput = agent.card_index != null && (item?.outputs || oldAnswers.has(agent.card_index))
    const nativeOutput = agent.job_id && (agent.mode === 'check' || proof || job) ? agent.job_id : null
    let outputId = agent.answer_id || nativeOutput || (cardOutput ? 'card-' + agent.card_index : null)
    // A missing legacy job keeps the worker's own page: only link to a job that exists.
    const book = proof ? 'prove' : job?.kind
    const review = agent.mode === 'literature' ? literatureReviewState(job, item?.outputs) : null
    if (review && !review.readable) outputId = review.outputs.bib && agent.job_id ? agent.job_id + ':bib' : null
    const documentJob = agent.job_id || item?.job_id
    const outputs = review?.outputs || job?.outputs || item?.outputs
    // A write-up's or a review's downloads belong to its job; a Document's file has none (outputs.document).
    const documents = outputs && (documentJob || outputs.document) ? { job: documentJob || null, outputs } : null
    const page = agent.job_id && book && (PAGE_MODES as readonly string[]).includes(book) ? { mode: book as PageMode, id: agent.job_id }
      : { mode: 'worker' as const, id: agent.id }
    return { ...agent, step, steps, state, page, webDetails: report?.details, hasPreliminary: !!job?.has_preliminary, stateLabel: look.label,
      result: { ...look, outputId }, documents, limit: limitOf(agent.mode, !!documents, proof, job) }
  })
}

/** The worker an address names: by its own id, by its job's or its answer's, or by its card (work saved before workers
 * had an id). */
export const findLane = (lanes: AgentLane[], id: string) => lanes.find((lane) => lane.id === id || lane.job_id === id || lane.answer_id === id
  || (lane.card_index != null && ['card-' + lane.card_index, 'c-' + lane.card_index].includes(id)))

export function groupsOf(lanes: AgentLane[]) {
  const groups = new Map<string, AgentLane[]>()
  for (const lane of lanes) {
    const id = lane.turn_id + '/' + lane.batch_id
    const group = groups.get(id)
    if (group) group.push(lane)
    else groups.set(id, [lane])
  }
  return [...groups.values()]
}

/** A worker's place among the conversation's workers of its kind, in the order they started ("Proof 2"); 0 when it is the
 * only one. A job continued by another worker keeps its number. */
export function workerNumber(agents: Agent[], worker: Agent) {
  const of = (agent: Agent) => agent.job_id || agent.id
  // What has not started comes after the rest, so that it never takes the number of work under way.
  const planned = (agent: Agent) => agent.status === 'scheduled' || !agent.started_at
  const kin = agents.filter((agent) => agent.mode === worker.mode).sort((a, b) => Number(planned(a)) - Number(planned(b))
    || (planned(a) ? 0 : stamp(a.started_at) - stamp(b.started_at)))
  const alike = [...new Set(kin.map(of))]
  return alike.length > 1 ? alike.indexOf(of(worker)) + 1 : 0
}

export const activeAgent = (agent: { status: AgentStatus }) => agent.status === 'running' || agent.status === 'waiting'
export const stamp = (value: string | null) => value ? Date.parse(value) : NaN
