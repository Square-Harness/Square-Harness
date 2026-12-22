// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { REVIEW_PIPELINE } from './api'
import type { Agent, AgentStatus, Chat, ProofListItem, ResearchListItem, RunSummary, TranscriptItem, WebDiagnostics } from './api'
import { proofLook, researchLook, type Variant } from './components/Square'
import { plural } from './format'
import { conversationAnswers, literatureReviewLink, literatureReviewState, researchModeName } from './outputs'
import { href, PAGE_MODES, type NotebookPage, type PageMode } from './router'
import { VERDICTS } from './review'
import { PHASES, workProgressText } from './workProgress'
import { activityCaption, taskNotice, workNotice } from './workNotice'

export const agentLabels: Record<AgentStatus, string> = {
  scheduled: 'Scheduled', waiting: 'Waiting', running: 'Working', finished: 'Done', failed: 'Interrupted', stopped: 'Stopped',
}
// A worker stopped because the person paused or stopped the work is drawn as a pause, in the neutral colour: red is
// for failures only.
export const agentSquares: Record<AgentStatus, Variant> = {
  scheduled: 'ready', waiting: 'waiting', running: 'running', finished: 'complete', failed: 'halted', stopped: 'paused',
}
export const skillName = researchModeName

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
 * "running 3 min", "waiting for a slot", "waits for r4 (writing paper.tex)", "paused", "scheduled after r5", "due".
 * `now`: seconds, for a running time. */
export function runWords(run: RunSummary, now?: number) {
  if (run.state === 'running') {
    const since = run.started_at ? Date.parse(run.started_at) / 1000 : null
    return 'running' + (now && since ? ` ${Math.max(0, Math.floor((now - since) / 60))} min` : '')
  }
  if (run.state === 'pausing') return run.stop_requested ? 'stopping' : 'pausing'
  if (run.state === 'paused') return 'paused'
  if (run.state === 'waiting') {
    if (run.reason === 'file' && run.target) return `waits for ${run.target.holder || 'another run'}`
      + (run.target.path ? ` (writing ${run.target.path.split('/').pop()})` : '')
    return run.reason === 'slot' ? 'waiting for a slot' : 'waiting'
  }
  if (run.state === 'scheduled') {
    if (run.reason === 'due') return 'due'
    if (run.reason === 'prerequisite_failed') return 'blocked by missing evidence'
    if (run.reason === 'predecessor_stopped' || run.reason === 'proof_not_accepted') return 'waiting for you'
    return run.after?.length ? `scheduled after ${run.after.join(', ')}` : 'scheduled'
  }
  if (run.state === 'proposed') return 'proposed'
  return run.state
}
const summaryStages: Record<string, string> = {
  scope: 'Reading the conversation', plan: 'Planning the summary', outline: 'Outlining the summary',
  section: 'Writing the summary', write: 'Writing the summary', draft: 'Writing the summary',
  assemble: 'Assembling the summary', compile: 'Typesetting the summary', review: 'Checking the summary',
  repair: 'Adjusting the typesetting', export: 'Saving the summary',
}
export type AgentLane = Agent & {
  step: string
  webDetails?: string[]
  stateLabel: string
  hasPreliminary: boolean
  notebook: { url: string; label: string } | null
  /** The skill's own page (proof, literature review, manuscript review, write-up), opened as a notebook tab. */
  page: NotebookPage | null
  result: { label: string; variant: Variant; outputId: string | null }
  /** The document a write-up, summary or literature review produced (its card's downloads), once saved. */
  documents: { job: string | null; outputs: NonNullable<TranscriptItem['outputs']> } | null
  /** A Revision whose changes can still be reverted (right after its turn). */
}

/** The durable child identity survives card creation, resume and chat reload. */
export function deriveAgents(chat: Chat, proofs: ProofListItem[] = [], research: ResearchListItem[] = []): AgentLane[] {
  const oldAnswers = conversationAnswers(chat)
  return (chat.agents || []).map(agent => {
    const item = agent.card_index == null ? chat.transcript.find(card => card.role === 'route' && card.child_id === agent.id)
      : chat.transcript[agent.card_index]
    const proof = proofs.find(p => p.id === agent.job_id)
    const job = research.find(j => j.id === agent.job_id)
    const status = agent.status
    const diagnostic = agent.web_diagnostics || item?.web_diagnostics
    const report = agent.mode === 'web_research' && (status === 'failed' || status === 'finished')
      && agent.error?.code !== 'worker_budget_exhausted'
      && (!item?.native_status || ['partial', 'incomplete'].includes(item.native_status))
      && diagnostic?.retained != null ? webReport(diagnostic) : null
    const operational = status === 'failed' || status === 'stopped'
    let look = { label: agentLabels[status], variant: agentSquares[status] }
    // A worker stopped by pausing the Assistant waits for Resume: paused, not failed. With a run, its state says it.
    const run = agent.run
    const pausedHere = run ? run.state === 'paused'
      : status === 'stopped' && chat.assistant_status === 'paused' && chat.assistant_resumable !== false
    if (pausedHere && agent.error?.code !== 'worker_budget_exhausted') look = { label: 'Paused', variant: 'paused' }
    else if (report) look = { label: report.label, variant: report.variant }
    else if (operational && agent.error?.code) {
      if (agent.error.code === 'worker_budget_exhausted') look = { label: 'Work limit reached', variant: 'spent' }
    } else if (status === 'finished') {
      if (proof) {
        look = proofLook(proof.status, proof.running, proof.version)
        if (proof.status === 'candidate_complete' && proof.version !== 1) look.label = 'Answer reviewed'
      } else if (job) look = (job.verdict && VERDICTS[job.verdict]) || researchLook(job.status, job.running, job.kind)
      else if (agent.mode === 'prove') look = { label: 'Review status unavailable', variant: 'uncertain' }
      else if (agent.answer_id || (agent.card_index != null && oldAnswers.has(agent.card_index))) look.label = 'Done'
      else if (agent.mode === 'check') look.label = 'Done'
    }
    const phaseId = agent.progress?.phase || job?.phase || ''
    const survey = agent.mode === 'literature' && agent.progress?.unit === 'tools'
    const phase = (agent.mode === 'summarize' && summaryStages[phaseId]) ||
      (agent.progress && (survey || agent.progress.total > 1)
        ? workProgressText(agent.progress, status, status === 'running', survey ? REVIEW_PIPELINE : undefined) : PHASES[phaseId])
    const latest = agent.timeline?.map(activityCaption).filter(Boolean).at(-1)
    // A Proof that asked for a reference check: the card names the skill at work, then what it is doing.
    const nested = status === 'running' && agent.using ? 'Using ' + skillName(agent.using.mode) : ''
    const pausedStep = !run ? 'Paused with the Assistant; Resume continues it'
      : run.reason === 'interrupted' ? 'Paused when the interface stopped; Resume continues it'
      : run.reason === 'retryable_error' ? 'Paused: ' + (run.error?.message || 'the model stopped answering')
      : 'Paused with the conversation; Resume continues it'
    if (status === 'scheduled') look = { label: run?.reason === 'due' ? 'Due'
      : run?.reason === 'prerequisite_failed' ? 'Blocked by missing evidence'
      : run?.reason === 'predecessor_stopped' || run?.reason === 'proof_not_accepted'
      ? 'Waiting for you' : run?.after?.length ? 'Scheduled after ' + run.after.join(', ') : 'Scheduled', variant: 'ready' }
    const step = run?.state === 'pausing' ? 'Pausing…'
      : status === 'scheduled' ? look.label
      : status === 'waiting' ? 'Waiting to start'
      : pausedHere && look.variant === 'paused' ? pausedStep
      : run?.state === 'stopped' && run.reason === 'user' ? 'Stopped by the user.'
      : report ? report.label
      : operational ? (agent.error?.code === 'worker_budget_exhausted' ? '' : taskNotice(agent.error?.message || agent.outcome || '', chat.investigation?.tasks || []))
      : status === 'running' ? (nested ? [nested, latest].filter(Boolean).join(' · ') : phase || latest || 'Starting work')
      : workNotice(agent.outcome || '')
    const cardOutput = agent.card_index != null && (item?.outputs || oldAnswers.has(agent.card_index))
    const nativeOutput = agent.job_id && (agent.mode === 'check' || proof || job) ? agent.job_id : null
    let outputId = agent.answer_id || nativeOutput || (cardOutput ? 'card-' + agent.card_index : null)
    // A missing legacy job stays in the activity view. Only link to a native notebook that exists.
    const book = proof ? 'prove' : job?.kind
    const review = agent.mode === 'literature' ? literatureReviewState(job, item?.outputs) : null
    if (review && !review.readable) outputId = review.outputs.bib && agent.job_id ? agent.job_id + ':bib' : null
    const notebook = !book || !agent.job_id ? null : review
      ? literatureReviewLink(chat.mode, chat.id, agent.job_id, review.readable)
      : { url: href(book, agent.job_id, null, chat.id), label: 'Open ' + skillName(agent.mode).toLowerCase() }
    const documentJob = agent.job_id || item?.job_id
    const outputs = review?.outputs || job?.outputs || item?.outputs
    // A write-up's or a review's downloads belong to its job; a Document's file has none (outputs.document).
    const documents = outputs && (documentJob || outputs.document) ? { job: documentJob || null, outputs } : null
    const page = agent.job_id && book && (PAGE_MODES as readonly string[]).includes(book) ? { mode: book as PageMode, id: agent.job_id } : null
    return { ...agent, step, notebook, page, webDetails: report?.details, hasPreliminary: !!job?.has_preliminary, stateLabel: look.label,
      result: { ...look, outputId }, documents }
  })
}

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

export const activeAgent = (agent: { status: AgentStatus }) => agent.status === 'running' || agent.status === 'waiting'
export const stamp = (value: string | null) => value ? Date.parse(value) : NaN
