// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { Agent, AgentStatus, Chat, ProofListItem, ResearchListItem, TaskSummary, TranscriptItem } from './api'
import { assistantResumable } from './assistant'
import { proofLook, researchLook, type Variant } from './components/Square'
import { conversationAnswers, literatureReviewLink, literatureReviewState, researchModeName } from './outputs'
import { href, PAGE_MODES, type NotebookPage, type PageMode } from './router'
import { VERDICTS } from './review'
import { PHASES, workProgressText } from './workProgress'
import { activityCaption, taskNotice, workNotice } from './workNotice'

export const agentLabels: Record<AgentStatus, string> = {
  waiting: 'Waiting', running: 'Working', finished: 'Done', failed: 'Interrupted', stopped: 'Stopped', scheduled: 'Scheduled',
}
const scheduledStep = (held: boolean) => held ? 'Scheduled: waiting, the work before it was paused or stopped'
  : 'Scheduled: starts when the running work ends'
// A worker stopped because the person paused or stopped the work is drawn as a pause, in the neutral colour: red is
// for failures only.
export const agentSquares: Record<AgentStatus, Variant> = {
  waiting: 'waiting', running: 'running', finished: 'complete', failed: 'halted', stopped: 'paused', scheduled: 'ready',
}
export const skillName = researchModeName
const summaryStages: Record<string, string> = {
  scope: 'Reading the conversation', plan: 'Planning the summary', outline: 'Outlining the summary',
  section: 'Writing the summary', write: 'Writing the summary', draft: 'Writing the summary',
  assemble: 'Assembling the summary', compile: 'Typesetting the summary', review: 'Checking the summary',
  repair: 'Adjusting the typesetting', export: 'Saving the summary',
}
export type AgentLane = Agent & {
  step: string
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

/** The requests scheduled for when the conversation's work ends, in order, as agents that have not started: the queue
 * holds them (`queue`), under the skill named when each was scheduled. */
function scheduledAgents(chat: Chat, queue: TaskSummary[]): Agent[] {
  // Run now as a new turn sets the conversation's paused turn aside (an investigation is refused instead).
  const turnPaused = assistantResumable(chat) && !chat.investigation?.current
  const investigationPaused = assistantResumable(chat) && !!chat.investigation?.current
  return queue.filter(item => item.followup && item.target === chat.id).map((task) => {
    const id = 'scheduled-' + task.id
    return { id, turn_id: id, batch_id: id, mode: task.skill || '', objective: task.title, effort: '', status: 'scheduled' as const,
      card_index: null, job_id: null, answer_id: null, started_at: null, ended_at: null, progress: null, allowance: null,
      usage: {}, error: null, outcome: '', timeline: [], task: task.id, held: !!task.held, turn_paused: turnPaused,
      beside: !!task.parallel, investigation_paused: investigationPaused, proposal: task.proposal || null }
  })
}

/** The durable child identity survives card creation, resume and chat reload. */
export function deriveAgents(chat: Chat, proofs: ProofListItem[] = [], research: ResearchListItem[] = [], queue: TaskSummary[] = []): AgentLane[] {
  const oldAnswers = conversationAnswers(chat)
  return [...(chat.agents || []), ...scheduledAgents(chat, queue)].map(agent => {
    const item = agent.card_index == null ? chat.transcript.find(card => card.role === 'route' && card.child_id === agent.id)
      : chat.transcript[agent.card_index]
    const proof = proofs.find(p => p.id === agent.job_id)
    const job = research.find(j => j.id === agent.job_id)
    const status = agent.status
    const operational = status === 'failed' || status === 'stopped'
    let look = { label: agentLabels[status], variant: agentSquares[status] }
    // A worker stopped by pausing the Assistant waits for Resume: paused, not failed.
    // A worker of a request run in parallel follows that turn of its own (`side_status`): paused with it, it resumes
    // with it. A job run in parallel by an earlier version resumes from its own page.
    const pausedHere = !agent.parallel && status === 'stopped' && chat.assistant_status === 'paused' && chat.assistant_resumable !== false
    const pausedBeside = agent.side_status === 'paused' && status !== 'finished'
    const pausedJob = agent.parallel && !agent.side_chat && status === 'stopped'
    if (pausedHere && agent.error?.code !== 'worker_budget_exhausted') look = { label: 'Paused', variant: 'paused' }
    else if (pausedBeside || pausedJob) look = { label: 'Paused', variant: 'paused' }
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
    const phase = (agent.mode === 'summarize' && summaryStages[phaseId]) ||
      (agent.progress && agent.progress.total > 1 ? workProgressText(agent.progress, status, status === 'running') : PHASES[phaseId])
    const latest = agent.timeline?.map(activityCaption).filter(Boolean).at(-1)
    // A Proof that asked for a reference check: the card names the skill at work, then what it is doing.
    const nested = status === 'running' && agent.using ? 'Using ' + skillName(agent.using.mode) : ''
    const step = status === 'scheduled' ? scheduledStep(!!agent.held) : status === 'waiting' ? 'Waiting to start'
      : pausedHere && look.variant === 'paused' ? 'Paused with the Assistant; Resume continues it'
      : pausedBeside ? 'Paused, run in parallel; Resume continues it'
      : pausedJob ? 'Paused: its work is saved, and it resumes from its own page'
      : operational ? (agent.error?.code === 'worker_budget_exhausted' ? '' : taskNotice(agent.error?.message || agent.outcome || '', chat.investigation?.tasks || []))
      : status === 'running' ? (nested ? [nested, latest].filter(Boolean).join(' · ') : phase || latest || 'Starting work')
      : workNotice(agent.outcome || '')
    // A worker of a request run in parallel stands at that request's card; its files are those of its own card there.
    const card = agent.side_chat ? { outputs: agent.card_outputs || undefined, job_id: undefined } : item
    const cardOutput = agent.card_index != null && (card?.outputs || (!agent.side_chat && oldAnswers.has(agent.card_index)))
    const nativeOutput = agent.job_id && (agent.mode === 'check' || proof || job) ? agent.job_id : null
    let outputId = agent.answer_id || nativeOutput || (cardOutput ? 'card-' + agent.card_index : null)
    // A missing legacy job stays in the activity view. Only link to a native notebook that exists.
    const book = proof ? 'prove' : job?.kind
    const review = agent.mode === 'literature' ? literatureReviewState(job, card?.outputs) : null
    if (review && !review.readable) outputId = review.outputs.bib && agent.job_id ? agent.job_id + ':bib' : null
    const notebook = !book || !agent.job_id ? null : review
      ? literatureReviewLink(chat.mode, chat.id, agent.job_id, review.readable)
      : { url: href(book, agent.job_id, null, chat.id), label: 'Open ' + skillName(agent.mode).toLowerCase() }
    const documentJob = agent.job_id || card?.job_id
    const outputs = review?.outputs || job?.outputs || card?.outputs
    // A write-up's or a review's downloads belong to its job; a Document's file has none (outputs.document).
    const documents = outputs && (documentJob || outputs.document) ? { job: documentJob || null, outputs } : null
    const page = agent.job_id && book && (PAGE_MODES as readonly string[]).includes(book) ? { mode: book as PageMode, id: agent.job_id } : null
    // The proposal it came from: keyboard focus moves to its card once the proposal is answered (ChatView).
    const proposal = agent.proposal ?? (agent.side_chat ? item?.proposal ?? null : null)
    return { ...agent, step, notebook, page, hasPreliminary: !!job?.has_preliminary, stateLabel: look.label,
      result: { ...look, outputId }, documents, proposal }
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
