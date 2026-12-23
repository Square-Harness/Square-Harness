// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { api, type Activity, type Chat, type ThinkingLevel, type WebSource } from '../api'
import { activeAgent, agentLabels, agentSquares, deriveAgents, findLane, heldBack, liveAgents, skillName, stamp, type AgentLane } from '../agents'
import { count, duration, elapsed, plural } from '../format'
import { focusPage, pageSection, setPageSection } from '../panels'
import { fileTabKey, openNotebookPage, openResult, openWorkPanel, pageKey, useRoute, type Route } from '../router'
import { activeTasks } from '../concurrency'
import { ASK_AGAIN, type AskAgain } from '../drafts'
import { canRevert } from '../revisions'
import { conversationAction, runAction, useApp, useNow, useTick } from '../store'
import { neverBegan, sandboxFailed } from '../steps/lane'
import { guideOf } from '../workerGuide'
import { haltingAt, pausedAt, STATE_WORDS, stepAt, stoppedAt } from '../workerSteps'
import { activityCaption, workNotice } from '../workNotice'
import { CopyButton, DownloadText, ErrorNote, useLoad } from './common'
import { candidateLook, proofLook, researchLook } from './Square'
import { ChevronIcon, CloseIcon, PauseIcon, PlayIcon, StopIcon } from './Icons'
import { Glyph } from './Glyph'
import { changesId, LaterRevision, LaterRevisions, RevisionActions } from './Changes'
import { DocumentActions, hasDocument, JobDownloads, writeupFiles } from './JobDownloads'
import { Inline, Markdown, MathMacrosProvider } from './Markdown'
import { pauseAllTitle, stopAllTitle } from './JobActions'
import { levelLabel } from './ReasoningMenu'
import { WriteupReceipts } from './Memory'
import { DrawnFigure, SavedDocument } from './SavedDocument'
import { SkillCover } from './SkillCover'
import { HowItWorks, Piece, SkillTab, stepSquare, type SkillViews, type ViewId, viewOf, WorkerResult } from './SkillTab'
import { CountSquares, countsInSquares, Square, type Variant } from './Square'
import '../agentGroups.css'

export { SkillCover }

export function AgentSquares({ agents }: { agents: AgentLane[] }) {
  // Pauses, web reports with limitations and files held back have a more specific mark than their run state.
  const look = (agent: AgentLane) => agent.result.variant === 'paused' || agent.mode === 'web_research' || heldBack(agent)
    ? agent.result : { variant: agentSquares[agent.status], label: agentLabels[agent.status] }
  return <span className="agent-squares">{agents.slice(0, 8).map(agent =>
    <Square key={agent.id} variant={look(agent).variant} size={12} label={skillName(agent.mode) + ' · ' + look(agent).label} />
  )}{agents.length > 8 && <span>+{agents.length - 8}</span>}</span>
}

function laneEnd(lane: AgentLane, now: number) {
  return lane.ended_at ? stamp(lane.ended_at) : lane.status === 'running' ? now : NaN
}

export function WaitingForResults({ tasks }: { tasks: Chat['waiting_for_results'] }) {
  if (!tasks?.length) return null
  return <section className="agent-task-section waiting-for-results"><h3>Waiting for an earlier result</h3>
    <ul className="agent-picker">{tasks.map((task, index) =>
      <li key={index} className="agent-choice"><Square variant="waiting" size={13} />
        <span className="agent-choice-copy"><strong>{skillName(task.mode)}</strong>
          <span className="agent-choice-objective"><Inline mathProse limit={210}>{task.objective}</Inline></span></span>
      </li>)}</ul>
  </section>
}

/** How long a worker ran (or has been running), in seconds: as its run counts it, pauses and waits left out. Work
 * without a run is timed from its start to its end. */
export function laneSeconds(lane: AgentLane, now: number) {
  if (lane.run && (lane.run.seconds || lane.run.running_since))
    return lane.run.seconds + (lane.run.running_since ? Math.max(0, now - stamp(lane.run.running_since)) / 1000 : 0)
  const a = stamp(lane.started_at), b = laneEnd(lane, now)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return NaN
  const span = Math.max(0, b - a) / 1000
  return lane.status === 'finished' && lane.usage?.seconds ? Math.min(lane.usage.seconds, span) : span
}

type TimedJob = { id: string; running: boolean; seconds?: { used: number }; received?: number }

/** How long a worker's work has run: its job's own working time when it has one (what the skill's page shows, pauses
 * and resumes included), otherwise the worker's own span. */
export function workSeconds(lane: AgentLane, now: number, jobs: TimedJob[]) {
  const job = lane.job_id ? jobs.find((item) => item.id === lane.job_id) : undefined
  if (!job?.seconds) return laneSeconds(lane, now)
  return job.seconds.used + (job.running && job.received ? Math.max(0, now - job.received) / 1000 : 0)
}

/** A worker's line of status: what it is doing while it works, how it ended once it stopped. */
export function laneStatus(lane: AgentLane) {
  return activeAgent(lane) && lane.step ? lane.step
    : lane.status === 'finished' ? (lane.result.label === 'Done' && lane.step) || lane.result.label : lane.step || lane.stateLabel
}

/** A proof's attempts, counted in squares beside its status once there are several. The proof list carries the count. */
export function LaneAttempts({ lane }: { lane: AgentLane }) {
  const app = useApp()
  const job = lane.mode === 'prove' && lane.job_id ? app.proofs?.find((item) => item.id === lane.job_id) : undefined
  if (!job || job.version !== 2 || job.rounds.used < 2) return null
  return <CountSquares used={job.rounds.used} limit={job.rounds.limit} running={job.running} label={`Attempt ${job.rounds.used} of ${job.rounds.limit}`} />
}

export function LaneMark({ lane }: { lane: AgentLane }) {
  return <Square variant={lane.status === 'stopped' || lane.status === 'finished' || lane.mode === 'web_research' || heldBack(lane) ? lane.result.variant : agentSquares[lane.status]} size={12} />
}

/** A card's steps, one small square each, while the work is open. Not for a worker that chooses its steps as it goes:
 * their number would say nothing about what is left. */
function CardStages({ lane }: { lane: AgentLane }) {
  const { steps, free } = lane.steps
  if (free || steps.length < 2 || (lane.state !== 'working' && lane.state !== 'paused')) return null
  const done = steps.filter((step) => step.kind === 'done' || step.kind === 'skipped').length
  return <span className="skill-card-stages" role="img" aria-label={`${done} of ${steps.length} steps done`}>
    {steps.map((step, i) => <Square key={i} variant={stepSquare(step, lane.state === 'paused' ? 'paused' : lane.status === 'waiting' ? 'waiting' : 'running')} size={11} />)}</span>
}

/** How long a worker at work has worked, counting up to the second. */
function LaneTimer({ lane }: { lane: AgentLane }) {
  const app = useApp()
  const seconds = workSeconds(lane, useNow(), [...(app.proofs || []), ...(app.research || [])])
  return Number.isFinite(seconds) ? <time className="timer">{duration(seconds)}</time> : null
}

/** What a finished worker's result is worth, as its page says it. A document that was not written has none. */
const limitOf = (lane: AgentLane) => lane.mode === 'document' && !lane.documents ? undefined : guideOf(lane.mode)?.limit

/** One skill the assistant delegated: its icon, its name, one status line with its state square and, while it works,
 * its working time, its steps in squares, and one way into the notebook (plus the document buttons a write-up has).
 * The model and the other figures (tokens, attempts) are in the Details of the skill's notebook tab. */
function SkillCard({ lane, chatId }: { lane: AgentLane; chatId?: string }) {
  const route = useRoute()
  const shown = notebookShowing(route, lane)
  const writeup = writeupJob(lane)
  // A changed file's says how to put it back: its buttons do that. None while the job's list still says it runs.
  const limit = lane.state === 'done' && lane.result.variant !== 'running' && lane.mode !== 'revise' ? limitOf(lane) : undefined
  return <><section className={'skill-card' + (activeAgent(lane) ? ' skill-card-active' : '')} aria-label={skillName(lane.mode) + ' activity'}>
    <div className="skill-card-row">
      <SkillCover mode={lane.mode} />
      <span className="skill-card-text">
        <span className="skill-card-name">{skillName(lane.mode)}</span>
        <span className="skill-card-status"><LaneMark lane={lane} /><span className="skill-card-line" title={lane.state === 'failed' ? laneStatus(lane) : undefined}>{laneStatus(lane)}</span>{lane.status === 'running' && <LaneTimer lane={lane} />}</span>
        {limit && <span className="skill-card-limit">{limit}</span>}
      </span>
      <CardStages lane={lane} />
      {/* One button in both states: the keyboard comes back to it when the notebook closes. */}
      <button type="button" className={shown ? 'skill-card-shown' : 'btn skill-card-open'} aria-label={shown ? `${skillName(lane.mode)} is shown in the notebook: go to its page` : `Open ${skillName(lane.mode)} in the notebook`}
        onClick={() => openLane(lane)}>{shown ? 'Shown in the notebook' : <><span className="phone-hidden">Open in notebook</span><span className="phone-only">Open</span></>}</button>
    </div>
    {(lane.documents || (chatId && lane.answer_id && activeAgent(lane))) && <div className="skill-card-more"><LaneFigure lane={lane} /><LaneDocuments lane={lane} /></div>}
  </section>
  {writeup && <WriteupReceipts job={writeup} />}</>
}

/** A write-up's or a summary's job, whose card says what it was given of the person's own (WriteupReceipts). */
const writeupJob = (lane: AgentLane) => (lane.mode === 'writeup' || lane.mode === 'summarize') && lane.job_id ? lane.job_id : null

/** The model a job ran on, by its name in the model menu when it is one of them. */
export function useModelName(model?: string) {
  const choices = useApp().status?.model_choices
  return model ? choices?.find((choice) => choice.id === model)?.name || model : ''
}

/** The Reasoning level a worker was started with, in its line of figures; nothing when it was not kept. */
const reasoningText = (level?: ThinkingLevel | 'none' | null) => level ? 'reasoning ' + levelLabel(level).toLowerCase() : ''

/** Output tokens over working time, once the work has run long enough for the figure to mean something. */
const speed = (tokens: number | undefined, seconds: number) =>
  tokens && Number.isFinite(seconds) && seconds >= 5 ? (tokens / seconds < 10 ? (tokens / seconds).toFixed(1) : count(Math.round(tokens / seconds))) : ''

/** A skill's average speed in its Details, the same for every skill that has a measured count: the output tokens the
 * provider reported for the job's calls (budget.tokens.used, from reporting.job_output_budget) over its working time.
 * Never what is charged or held for a call in progress (a worker's usage.output_tokens is that: see LaneFigures).
 * Nothing under five seconds of work or without a count. */
export function AverageSpeed({ tokens, seconds }: { tokens: number | undefined; seconds: number }) {
  const value = speed(tokens, seconds)
  if (!value) return null
  return <div className="figure">
    <span className="figure-label">Average speed</span>
    <span><strong>≈ {value}</strong><span className="figure-of"> tokens/s</span></span>
  </div>
}

/** A figure as "value of limit", with a thin meter when there is a limit. `squares`: a count of attempts or rounds,
 * drawn in squares when it is small enough, in place of the bar. */
/** `allowed`: the limit is an allowance, said in words ("1 h 28 min of 44 h 59 min allowed"), not a count to reach. */
function Figure({ label, used, limit, format = count, squares = false, running = false, allowed = false }: { label: string; used: number; limit?: number | null; format?: (value: number) => string; squares?: boolean; running?: boolean; allowed?: boolean }) {
  const ratio = limit ? Math.max(0, Math.min(1, used / limit)) : null
  const counted = squares && countsInSquares(limit)
  return <div className="figure">
    <span className="figure-label">{label}</span>
    <span><strong>{format(used)}</strong>{limit ? <span className="figure-of"> of {format(limit)}{allowed ? ' allowed' : ''}</span> : null}</span>
    {counted && <CountSquares used={used} limit={limit} running={running} />}
    {!counted && ratio !== null && <span className="figure-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={limit!} aria-valuenow={used}>
      <span className="figure-bar" style={{ width: Math.max(ratio * 100, 2) + '%' }} /></span>}
  </div>
}

const span = (seconds: number) => elapsed(seconds) || '0 s'

/** The block at the top of a skill's notebook tab: its status line and working time, its attempts (or rounds) in
 * squares, output tokens and working time against their limits, then the model, the speed and the model calls. The
 * worker's own status (the card's) leads when the tab belongs to a worker of the conversation; a skill without a
 * record of its own shows what its worker reported. */
/** `bare`: the figures alone, without the status line (a skill page's Details, under its own head). */
export function SkillStats({ lane, job, mode, bare = false }: { lane?: AgentLane; job?: string | null; mode?: string; bare?: boolean }) {
  const id = job ?? lane?.job_id
  const skill = mode ?? lane?.mode
  if (skill === 'prove' && id) return <ProofFigures job={id} lane={lane} bare={bare} />
  if (id && (job || lane?.notebook)) return <ResearchFigures job={id} lane={lane} bare={bare} />
  return lane ? <LaneFigures lane={lane} bare={bare} /> : null
}

function StatsFrame({ lane, look, seconds, children, line, bare }: { lane?: AgentLane; look: { variant: Variant; label: string }; seconds: number; children: ReactNode; line: string[]; bare: boolean }) {
  return <section className="skill-stats" aria-label="Figures">
    {!bare && <p className="skill-stats-status">
      {lane ? <LaneMark lane={lane} /> : <Square variant={look.variant} size={12} />}
      <span>{lane ? laneStatus(lane) : look.label}</span>
      {Number.isFinite(seconds) && seconds >= 1 && <time>{span(seconds)}</time>}
    </p>}
    {!bare && lane && <WebIssues lane={lane} />}
    {children}
    {line.length > 0 && <p className="figure-line">{line.join(', ')}</p>}
  </section>
}

function WebIssues({ lane }: { lane: AgentLane }) {
  if (!lane.webDetails?.length) return null
  return <div className="web-issues">{lane.webDetails.map((detail, i) => <div key={i}>{detail}</div>)}</div>
}

/** A running job's working time goes on from the moment its record was read, as the card's header does. */
export function useLiveSeconds(data: { running: boolean; budget: { seconds: { used: number } } } | null | undefined) {
  const now = useNow()
  const read = useMemo(() => Date.now(), [data])
  return data ? data.budget.seconds.used + (data.running ? Math.max(0, now - read) / 1000 : 0) : 0
}

function ProofFigures({ job, lane, bare }: { job: string; lane?: AgentLane; bare: boolean }) {
  const tick = useTick(job)
  const { data, error } = useLoad(() => api.proof(job), [job], tick)
  const seconds = useLiveSeconds(data)
  const model = useModelName(data?.settings?.model)
  if (!data) return <p className="figure-note">{error || 'Loading…'}</p>
  const b = data.budget
  const reviewed = data.candidates.map((candidate) => candidateLook(candidate).label.toLowerCase())
  const same = reviewed.length > 1 && reviewed.every((label) => label === reviewed[0])
  const line = [model, reasoningText(data.settings.reasoning_effort), plural(data.calls.length, 'model call'),
    b.context ? `input context ${count(b.context.used)}${b.context.limit ? ` of ${count(b.context.limit)}` : ''} tokens` : '',
    reviewed.length ? `${plural(reviewed.length, 'answer')} so far, ${same ? (reviewed.length === 2 ? 'both ' : 'all ') + reviewed[0] : reviewed.join(', ')}` : '']
  return <StatsFrame lane={lane} look={proofLook(data.status, data.running, data.version)} seconds={seconds} line={line.filter(Boolean)} bare={bare}>
    <div className="figures">
      <Figure label={data.legacy ? 'Rounds' : 'Attempts'} used={b.rounds.used} limit={b.rounds.limit} squares running={data.running} />
      <Figure label="Output tokens" used={b.tokens.used} limit={b.tokens.limit} allowed />
      <Figure label="Working time" used={seconds} limit={b.seconds.limit} format={span} allowed />
      <AverageSpeed tokens={b.tokens.used} seconds={seconds} />
    </div>
  </StatsFrame>
}

function ResearchFigures({ job, lane, bare }: { job: string; lane?: AgentLane; bare: boolean }) {
  const tick = useTick(job)
  const { data, error } = useLoad(() => api.research(job), [job], tick)
  const seconds = useLiveSeconds(data)
  const model = useModelName(data?.settings?.model)
  if (!data) return <p className="figure-note">{error || 'Loading…'}</p>
  const b = data.budget
  // A write-up counts its rounds in review_round (its rounds_started stays 0); max_rounds bounds them, the pass
  // after the last round included.
  // A review counts no rounds (its count is of model calls); a pipeline's are model calls.
  const rounds = data.kind === 'writeup' ? { used: data.review_round || 0, limit: b.rounds.limit } : data.variant ? { used: 0, limit: 0 } : b.rounds
  // budget.requests counts web requests to literature sources, not model calls.
  const line = [model, reasoningText(data.settings.reasoning_effort), plural(data.calls.length, 'model call'),
    b.requests?.used ? plural(b.requests.used, 'web request') : '',
    b.input_tokens?.limit != null ? `${count(b.input_tokens.used)} of ${count(b.input_tokens.limit)} input tokens`
      : b.input_tokens?.used ? `${count(b.input_tokens.used)} input tokens in all` : '']
  return <StatsFrame lane={lane} look={researchLook(data.status, data.running, data.kind)} seconds={seconds} line={line.filter(Boolean)} bare={bare}>
    <div className="figures">
      {/* A write-up is reviewed and revised in rounds; the other skills name theirs plainly. */}
      {rounds.limit ? <Figure label={data.kind === 'writeup' ? 'Review rounds' : data.pipeline ? 'Model calls' : 'Rounds'} used={rounds.used} limit={rounds.limit} squares running={data.running} /> : null}
      <Figure label="Output tokens" used={b.tokens.used} limit={b.tokens.limit} allowed />
      <Figure label="Working time" used={seconds} limit={b.seconds.limit} format={span} allowed />
      <AverageSpeed tokens={b.tokens.used} seconds={seconds} />
    </div>
  </StatsFrame>
}

/** A skill without its own record: what the worker reported. */
function LaneFigures({ lane, bare }: { lane: AgentLane; bare: boolean }) {
  const now = useNow()
  const usage = lane.usage || {}
  const seconds = laneSeconds(lane, now)
  const time = Number.isFinite(seconds) ? seconds : usage.seconds
  const model = useModelName(lane.model || undefined)
  // usage.output_tokens is what the work has been charged against its allowance, which includes the tokens held
  // for a call in progress: it is not what the model wrote, so no speed is drawn from it. Even once the worker has
  // finished it is not: a call that ended without a provider count stays charged its whole cap, and an interrupted one
  // an estimate (assistant_budget.py, _stream). An average needs the measured count of the worker's own calls, which
  // the server does not pass (the pool keeps measured_tokens, the worker's usage does not).
  const line = [model, reasoningText(lane.reasoning), usage.requests ? plural(usage.requests, 'model call') : '',
    usage.input_tokens ? count(usage.input_tokens) + ' input tokens' : ''].filter(Boolean)
  return <StatsFrame lane={lane} look={lane.result} seconds={time ?? NaN} line={line} bare={bare}>
    {usage.output_tokens !== undefined || time !== undefined ? <div className="figures">
      {usage.output_tokens !== undefined && <Figure label="Output allowance used" used={usage.output_tokens} limit={lane.allowance} />}
      {time !== undefined && <Figure label="Working time" used={time} format={span} />}
    </div> : <p className="figure-note">No usage has been recorded for this worker yet.</p>}
  </StatsFrame>
}

/** Open a worker's page, as a tab of the notebook, and go to it. */
export const openLane = (lane: AgentLane) => { openNotebookPage(lane.page); focusPage(pageKey(lane.page)) }

/** Whether the notebook has this worker's page in front. */
export function notebookShowing(route: Route, lane: AgentLane) {
  // A file or a result named by the address is the tab in front, whatever the panel still names.
  if (!route.panel || fileTabKey(route)) return false
  return route.panel.tab === 'page' && route.panel.selected === pageKey(lane.page)
}

/** The card of one delegated skill, or of a batch of them: it names the skill, not the request. */
export function AgentGroup({ lanes, chatId }: { lanes: AgentLane[]; chatId?: string }) {
  return <>
    {lanes.length === 1 ? <SkillCard lane={lanes[0]} chatId={chatId} /> : <AgentBatch lanes={lanes} chatId={chatId} />}
    {lanes.map(lane => lane.hasPreliminary && lane.job_id && <FirstReading key={lane.job_id} job={lane.job_id} />)}
  </>
}

/** Read the checkpoint once when it becomes available. The card drops this view when the review finishes. */
export function FirstReading({ job }: { job: string }) {
  const { data } = useLoad(() => api.research(job), [job])
  if (!data?.preliminary || !data.draft) return null
  return <div className="entry message message-model">
    <span className="in-margin speaker speaker-model mode-referee"><Glyph mode="referee" /></span>
    <div className="message-body">
      <p className="notice" role="status">{data.preliminary}</p>
      <Markdown className="answer" mathProse>{data.draft}</Markdown>
    </div>
  </div>
}

/** A finished agent's answer, readable in place while the other agents of its batch are still working. */
function EarlyAnswer({ chat, lane }: { chat: string; lane: AgentLane }) {
  const { data } = useLoad(() => api.savedChatAnswer(chat, lane.answer_id!), [chat, lane.answer_id])
  if (!data?.answer) return null
  return <div className="agent-early">
    <div className="agent-early-text"><Markdown mathProse>{data.answer}</Markdown></div>
    <button type="button" className="agent-early-more" onClick={() => openLane(lane)}>
      Read the full answer <ChevronIcon size={12} />
    </button>
  </div>
}

/** "2 literature checks": a batch of one skill, named by its count. */
function skillCount(mode: string, n: number) {
  const name = skillName(mode)
  const lower = name.startsWith('TikZ') || name.startsWith('Python') ? name : name.toLowerCase()
  return n + ' ' + (lower.endsWith('ch') ? lower + 'es' : /[^aeiou]y$/.test(lower) ? lower.slice(0, -1) + 'ies' : lower + 's')
}

function batchTitle(lanes: AgentLane[]) {
  const n = lanes.length, running = lanes.filter(lane => lane.status === 'running').length
  const waiting = lanes.filter(lane => lane.status === 'waiting').length
  const limited = lanes.filter(lane => lane.result.variant === 'limited').length
  const done = lanes.filter(lane => lane.status === 'finished' || lane.result.variant === 'limited').length
  const agents = (k: number) => k === 1 ? '1 agent' : k + ' agents'
  const pausing = lanes.filter(lane => lane.run?.state === 'pausing')
  if (pausing.length && pausing.length === running) return (pausing.length === 1 ? 'Agent' : pausing.length + ' agents')
    + (pausing.every(lane => lane.run?.stop_requested) ? ' stopping…' : ' pausing…')
  if (running) return agents(running) + (running > 1 ? ' working in parallel' : ' working') + (waiting ? ' · ' + waiting + ' waiting' : '')
  if (waiting) return agents(waiting) + ' waiting to start'
  const scheduled = lanes.filter(lane => lane.status === 'scheduled').length
  if (scheduled === n) return n === 1 ? 'Scheduled' : n + ' scheduled'
  if (done === n) return agents(n) + ' finished' + (limited ? ' · ' + plural(limited, 'partial report') : '')
  const paused = lanes.filter(lane => lane.result.variant === 'paused').length
  const stopped = lanes.filter(lane => lane.state === 'stopped').length
  if (stopped && done + stopped === n) return (done ? done + ' of ' + n + ' agents finished · ' : '') + (stopped === 1 && !done ? 'Agent stopped' : stopped + ' stopped')
  if (paused && done + paused === n) return (done ? done + ' of ' + n + ' agents finished · ' : '') + (paused === 1 && !done ? 'Agent paused' : paused + ' paused')
  const failed = lanes.filter(lane => lane.state === 'failed').length
  return [done && done + ' of ' + n + ' agents finished', failed && failed + ' stopped by an error', stopped && stopped + ' stopped', paused && paused + ' paused']
    .filter(Boolean).join(' · ')
}

function AgentBatch({ lanes, chatId }: { lanes: AgentLane[]; chatId?: string }) {
  const id = useId()
  const route = useRoute()
  const active = lanes.some(activeAgent)
  const running = lanes.filter(lane => lane.status === 'running').length
  const [folded, setFolded] = useState<{ active: boolean; value: boolean } | null>(null)
  const open = folded?.active === active ? folded.value : active
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!running) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running])
  const starts = lanes.map(lane => stamp(lane.started_at)).filter(Number.isFinite)
  const ends = lanes.map(lane => laneEnd(lane, now)).filter(Number.isFinite)
  const start = Math.min(...starts), span = Math.max(1, Math.max(...ends) - start)
  const measured = starts.length > 0 && ends.length > 0
  const title = batchTitle(lanes)
  const sameSkill = lanes.every((lane) => lane.mode === lanes[0].mode)
  return <section className={'agent-group' + (active ? ' agent-group-active' : '')} aria-label={title}>
    <button type="button" className="agent-group-toggle" aria-expanded={open} aria-controls={id}
      onClick={() => setFolded({ active, value: !open })}>
      {sameSkill ? <SkillCover mode={lanes[0].mode} /> : <AgentSquares agents={lanes} />}
      <span className="agent-group-text">
        <span className="agent-group-name">{sameSkill ? skillCount(lanes[0].mode, lanes.length) : plural(lanes.length, 'agent')}</span>
        <span className="agent-group-title">{active && running > 0 && <Square variant="running" size={14} />}{title}</span>
      </span>
      {measured && <time className="agent-group-time">{elapsed(Math.max(...lanes.map(lane => laneSeconds(lane, now)).filter(Number.isFinite)))}</time>}
      <ChevronIcon size={15} />
    </button>
    {open ? <ul id={id} className="agent-lanes">{lanes.map(lane => {
      const a = stamp(lane.started_at), b = laneEnd(lane, now)
      const timed = Number.isFinite(a) && Number.isFinite(b)
      const working = lane.status === 'running'
      return <li key={lane.id} className={'agent-lane agent-lane-' + lane.status} data-run={lane.run?.id}>
        <SkillCover mode={lane.mode} />
        <div className="agent-lane-copy">
          <span className="agent-lane-head">
            <button className="agent-row-link" type="button" onClick={() => openLane(lane)}>
              {skillName(lane.mode)}<span className="agent-sr-only"> · {lane.objective}</span>
            </button>
            {lane.step && lane.step !== lane.result.label && activeAgent(lane) && lane.status !== 'waiting' &&
              <span className="agent-step"><Square variant={agentSquares[lane.status]} size={14} />{lane.step}</span>}
            <CardStages lane={lane} />
          </span>
          <span className="agent-objective"><Inline mathProse limit={210}>{lane.objective}</Inline></span>
          <button type="button" className={notebookShowing(route, lane) ? 'skill-card-shown' : 'btn btn-small agent-lane-open'} onClick={() => openLane(lane)}>
            {notebookShowing(route, lane) ? 'Shown in the notebook' : 'Open in notebook'}</button>
          <LaneFigure lane={lane} /><LaneDocuments lane={lane} />
          {writeupJob(lane) && <WriteupReceipts job={writeupJob(lane)!} />}
          {active && chatId && lane.status === 'finished' && lane.answer_id && <EarlyAnswer chat={chatId} lane={lane} />}
          {chatId && lane.status === 'waiting' && lane.run && <WaitingCancel chat={chatId} run={lane.run.id} />}
        </div>
        <span className="agent-state"><Square variant={lane.result.variant} size={13} />
          {lane.status === 'finished' ? laneStatus(lane) : lane.stateLabel}
          {timed && <time>{duration(laneSeconds(lane, now))}</time>}
        </span>
        {timed && lanes.length > 1 && <span className="agent-axis" aria-hidden="true">
          <i className={working ? 'agent-axis-live' : ''} style={{
            left: ((a - start) * 100 / span) + '%', width: Math.max(.7, (b - a) * 100 / span) + '%',
          }} /></span>}
      </li>
    })}</ul> : <ul id={id} className="agent-results">{lanes.map(lane => {
      const content = <><SkillCover mode={lane.mode} /><span className="agent-chip-name">{skillName(lane.mode)}</span>
        <span className="agent-chip-outcome"><Square variant={lane.result.variant} size={12} />{lane.status === 'finished' ? laneStatus(lane) : lane.result.label}</span></>
      return <li key={lane.id} className={documentOf(lane) ? 'agent-result-document' : undefined}>
        <button type="button" className="agent-chip" onClick={() => openLane(lane)}>{content}</button>
        <LaneDocuments lane={lane} /></li>
    })}</ul>}
  </section>
}

/** The document of a worker that has stopped working, if it saved one. */
const documentOf = (lane: AgentLane) => !activeAgent(lane) && lane.documents && hasDocument(lane.documents.outputs) ? lane.documents : null

/** A drawn figure, seen in the conversation; clicked, its page opens. */
const LaneFigure = ({ lane }: { lane: AgentLane }) => {
  const documents = lane.mode === 'tikz' ? documentOf(lane) : null
  return documents && <DrawnFigure outputs={documents.outputs} onOpen={() => openLane(lane)} />
}

/** A finished write-up, summary or review in its box: View opens it in a notebook tab; the other actions are the files
 * it was saved as. A write-up still at work shows what it already has to open, with Open in notebook as the main
 * action. */
function LaneDocuments({ lane }: { lane: AgentLane }) {
  const active = activeAgent(lane)
  const documents = !active ? documentOf(lane) : lane.documents?.job && writeupFiles(lane.documents.outputs) ? lane.documents : null
  if (!documents) return null
  // A Document worker's file is in the folder: View opens it in the file viewer. A Revision also shows its changes.
  if (documents.outputs.revision) return <div className="agent-document-actions">
    <RevisionActions outputs={documents.outputs} /></div>
  if (documents.outputs.document) return <div className="agent-document-actions"><DocumentActions outputs={documents.outputs} /></div>
  if (!documents.job) return null
  // A review's page shows its text: View would open the same text in a second tab.
  const view = lane.page.mode === 'worker' ? lane.result.outputId : null
  return <div className="agent-document-actions">
    <JobDownloads job={documents.job} outputs={documents.outputs} partial={lane.status === 'stopped' || lane.result.variant === 'partial'} view={view}
      lead={!active && (!!view || writeupFiles(documents.outputs))} />
  </div>
}

/** A delivered write-up asks whether its review should run, under the Assistant's reply: Yes reopens the job, No
 * leaves the document as it is. The reply itself asks the question. `past`: the conversation went on since. */
export function ReviewOffer({ job, past }: { job: string; past?: boolean }) {
  const app = useApp()
  const [acting, setActing] = useState(false)
  const [error, setError] = useState('')
  const research = app.research?.find(item => item.id === job)
  if (research?.review_offer !== 'offered' || research.running) return null
  const answer = (action: 'run' | 'skip') => {
    setActing(true)
    setError('')
    api.writeupReview(job, action).catch((reason: Error) => setError(reason.message)).finally(() => setActing(false))
  }
  return <div className="review-offer">
    <button type="button" className={past ? 'btn' : 'btn btn-primary'} disabled={acting} onClick={() => answer('run')}>Yes, verify it</button>
    <button type="button" className="btn" disabled={acting} onClick={() => answer('skip')}>No</button>
    {error && <ErrorNote>{error}</ErrorNote>}
  </div>
}

/** The design of a talk asks whether to write its slides, under the Assistant's reply; the plan of a poster,
 * whether to write the poster. Yes sends the button's own label as the user's message, with the button itself as
 * data (api's TurnButton): the server starts the write-up on that, not on the words. Changes, or another design,
 * are typed instead. */
const WRITE_LABELS = { slides: 'Yes, write the slides', poster: 'Yes, write the poster' }
export function SlidesAnswer({ kind = 'slides', onYes }: { kind?: 'slides' | 'poster'; onYes: (label: string) => Promise<void> }) {
  const [sending, setSending] = useState(false)
  const label = WRITE_LABELS[kind]
  return <div className="review-offer">
    <button type="button" className="btn btn-primary" disabled={sending}
      onClick={() => { setSending(true); void onYes(label).finally(() => setSending(false)) }}>{label}</button>
  </div>
}

function NotebookAction({ lane, primary = false }: { lane: AgentLane; primary?: boolean }) {
  if (!lane.notebook) return null
  return <a className={'agent-native-link' + (primary ? ' btn btn-primary btn-small' : '')} href={lane.notebook.url}>
    {lane.notebook.label} <ChevronIcon size={14} />
  </a>
}

function timeline(lane: AgentLane, current: Activity[]) {
  const events = [...lane.timeline || [], ...current.filter(e => e.child_id === lane.id ||
    (lane.card_index != null && e.card_index === lane.card_index) || (lane.job_id && e.id === lane.job_id))]
  const observations = new Map<string, { time: number; text: string }>()
  for (const event of events) {
    const text = activityCaption(event)
    if (text && Number.isFinite(event.time)) observations.set(event.time + '/' + text, { time: event.time, text })
  }
  return [...observations.values()].sort((a, b) => a.time - b.time)
}

/** A waiting lane's Cancel (7.1 of the stage-3 specification): shown while its run offers it, with the run's version. */
function WaitingCancel({ chat, run }: { chat: string; run: string }) {
  const app = useApp()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const summary = app.conversationStates[chat]?.runs.find((item) => item.id === run)
  if (!summary?.run_actions?.includes('cancel')) return null
  const cancel = async () => {
    setPending(true)
    setError('')
    try { await runAction(chat, run, 'cancel', summary.version ?? 0) } catch (reason) { setError((reason as Error).message) }
    finally { setPending(false) }
  }
  return <span className="agent-lane-cancel">
    <button type="button" className="btn btn-small" disabled={pending} title="Do not start it" onClick={() => void cancel()}>
      <CloseIcon size={14} /> Cancel</button>
    <ErrorNote>{error}</ErrorNote>
  </span>
}

/** The workers of a conversation, as saved and as their live events say. */
export function useLanes(chat: Chat | null) {
  const { proofs, research, snapshot, stages } = useApp()
  const tasks = chat ? activeTasks(snapshot).filter(({ task }) => task.origin_chat === chat.id || task.target === chat.id) : []
  // The activity of these tasks is read again when one of them has a new event, not at each word of a live reply.
  const events = tasks.map(({ task, activity }) => [task.id, activity.length, activity.at(-1)?.time].join('/')).join()
  return useMemo(() => chat ? deriveAgents(liveAgents(chat, tasks.flatMap(({ activity }) => activity), stages), proofs || [], research || []) : [],
    [chat, events, stages, proofs, research])
}

/** Pause all, Resume all and Stop all, in the head of a worker's page while its work is open: they act on the whole
 * conversation, as the buttons beside its message box do. */
function LaneControls({ lane, chat, title, onError }: { lane: AgentLane; chat: string; title: string; onError: (message: string) => void }) {
  const state = useApp().conversationStates[chat]
  if (!state) return null
  const { pause_all, resume_all, stop_all } = state.controls
  const act = (action: 'pause' | 'resume' | 'stop') => { onError(''); conversationAction(chat, action, state.version).catch((reason: Error) => onError(reason.message)) }
  return <>
    {lane.state === 'paused' ? resume_all && <button type="button" className="btn btn-primary" title={`Resumes every paused job of ${title}`} onClick={() => act('resume')}>
      <PlayIcon size={16} /> Resume all</button>
      : <button type="button" className="btn" disabled={!pause_all} title={pauseAllTitle(title)} onClick={() => act('pause')}><PauseIcon size={16} /> Pause all</button>}
    {(lane.state !== 'paused' || stop_all) && <button type="button" className="btn btn-delete" disabled={!stop_all}
      title={stopAllTitle(title)} onClick={() => act('stop')}><StopIcon size={16} /> Stop all</button>}
  </>
}

/** Under the steps while the work is open: when its result will be here. */
const QUIET: Record<string, string> = {
  explain: 'The explanation appears here when it is finished.', document: 'The document appears here when it is saved.',
  tikz: 'The figure appears here when it is compiled.', revise: 'The changes appear here when they are saved in your file.',
  python_lab: 'The results appear here when the calculation is finished.', sanity_check: 'The results appear here when the test is finished.',
}

/** The sentence at the top of a worker's page: what it is doing, or how it ended. */
function laneSentence(lane: AgentLane, saved: boolean) {
  const at = stepAt(lane.steps.steps), reason = lane.run?.reason
  switch (lane.state) {
    case 'working': return lane.status === 'scheduled' ? lane.result.label + '.' : lane.run?.state === 'pausing' ? haltingAt(lane.run.stop_requested)
      : lane.using ? lane.step : lane.steps.now
    // A pause nobody asked for says why.
    case 'paused': return reason === 'retryable_error' ? lane.step : neverBegan(lane) ? 'Paused before it started. Resume starts it.' : pausedAt(at, reason)
    case 'stopped': return heldBack(lane) ? lane.step + '.' : neverBegan(lane) && reason !== 'retired' ? 'Stopped before it started.' : stoppedAt(at, saved, reason)
    case 'failed': return sandboxFailed(lane) ? lane.steps.now : stoppedAt(at, saved)
    case 'done': return lane.webDetails ? lane.result.label : lane.steps.now
  }
}

/** A worker's page in a notebook tab, for a worker whose record is the conversation's own. */
export function WorkerPage({ chat, id }: { chat: Chat; id: string }) {
  const app = useApp()
  const lane = findLane(useLanes(chat), id)
  const task = app.snapshot.tasks?.find((item) => item.task.origin_chat === chat.id || item.task.target === chat.id)
  // A conversation saved before its workers were recorded still has what they gave.
  if (!lane) return <p className="empty-note">This worker’s page is not available. <button type="button" className="link-btn" onClick={() => openWorkPanel('outputs', id)}>Look for its saved result</button></p>
  return <MathMacrosProvider definitions={chat.math_macros}><LaneTab lane={lane} chat={chat} events={timeline(lane, task?.activity || [])} /></MathMacrosProvider>
}

/** Ended without its result: the message it came from goes back into the message box, to be changed and sent again.
 * Nothing starts by itself. */
function AskAgainButton({ chat, card }: AskAgain) {
  return <button type="button" className="btn" title="Puts your message back in the message box, to change it and send it"
    onClick={() => window.dispatchEvent(new CustomEvent<AskAgain>(ASK_AGAIN, { detail: { chat, card } }))}>Ask again</button>
}

/** What an error said, as it was said, to read or to pass on. */
const Reported = ({ text, command }: { text: string; command?: string }) => <>It reported: {workNotice(text)} {command
  ? <span className="sk-command"><code>{command}</code><CopyButton text={command} label="Copy" title="Copy the command" /></span>
  : <CopyButton text={text} label="Copy" title="Copy what it reported" />}</>

/** What a worker without a job page saved: its answer, a check's `reading` of its report, the pages a search opened. */
type Saved = { answer: string; reading?: string | null; web_sources?: WebSource[] }

/** The pages a Web Search opened, each with its link. */
function WebSources({ pages }: { pages: WebSource[] }) {
  return <>{pages.map((page) => <Piece key={page.source_url} name={<a href={page.source_url} target="_blank" rel="noreferrer">{page.title || page.source_url}</a>}
    line={page.passage_read ? 'It read a passage of this page.' : 'Opened. No passage of it was read.'} />)}</>
}

/** The page of a skill without a job page of its own, laid out as every skill's page (SkillTab). */
function LaneTab({ lane, chat: conversation, events }: { lane: AgentLane; chat: Chat; events: { time: number; text: string }[] }) {
  const { id: chat, title } = conversation
  const key = pageKey(lane.page)
  const [view, setView] = useState<ViewId>(() => viewOf(pageSection(key), {}))
  const show = (next: ViewId) => { setPageSection(key, next); setView(next) }
  const [error, setError] = useState('')
  const now = useNow()
  const { state } = lane
  const seconds = laneSeconds(lane, now)
  const open = state === 'working' || state === 'paused'
  // A Literature Check keeps its answer with its job, the other workers with the conversation.
  const answerId = open ? null : lane.answer_id
  const checkId = state === 'done' && !answerId && lane.mode === 'check' ? lane.job_id : null
  const { data: saved, error: unread } = useLoad((): Promise<Saved | null> => answerId ? api.savedChatAnswer(chat, answerId) : checkId ? api.chatCheck(chat, checkId)
    : Promise.resolve(null), [chat, answerId, checkId])
  // A check's report file also holds its record: the page shows the answer alone, and the download has it all.
  const answer = saved && (saved.reading || saved.answer)
  const documents = documentOf(lane)
  // Only the latest change to a file keeps its versions.
  const later = useContext(LaterRevisions).get(documents?.outputs.revision || '')
  const revertable = later === undefined && canRevert(conversation, lane.card_index)
  const unstarted = sandboxFailed(lane)
  const pages = saved?.web_sources || []
  const outcome = workNotice(lane.outcome || '')
  // Some work that ends without its result has no error recorded: its closing sentence says why.
  const reason = lane.error?.message || lane.outcome
  // The server's closing sentence when all went well says what the head says already; any other one is shown.
  const files = documents?.outputs
  const routine = [`${skillName(lane.mode)} finished.`, ...(files ? [`Saved ${files.document}.`, `Saved ${files.document} and ${files.pdf}.`,
    ...['Modified', 'Updated'].map((word) => `${word} ${files.document} (+${files.added} −${files.removed}).`)] : [])]
  const start = stamp(lane.started_at), end = stamp(lane.ended_at)
  // Paused on the way, what happened is dated: a time since the start would count the pause as work.
  const paused = Number.isFinite(seconds) && Number.isFinite(end) && (end - start) / 1000 - seconds >= 60
  const since = (time: number) => paused ? new Date(time).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : Number.isFinite(start) ? span(Math.max(0, time - start) / 1000) : new Date(time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  const views: SkillViews = {
    result: { content: <WorkerResult state={state} waiting={state === 'working' && lane.status !== 'running'} steps={lane.steps.steps} quiet={QUIET[lane.mode] || 'The answer appears here when it is finished.'}
      left={unstarted && lane.error?.message ? [<Reported text={lane.error.message} command={lane.error.command} />] : undefined}>
      {documents && (later === undefined ? <SavedDocument chat={chat} outputs={documents.outputs} /> : <LaterRevision later={later} />)}
      {unread ? <ErrorNote>{unread}</ErrorNote> : (answerId || checkId) && (!saved ? <p className="sk-quiet">Loading…</p>
        : answer ? <Markdown mathProse>{answer}</Markdown> : <p className="sk-quiet">No answer was saved.</p>)}
      {!open && !answerId && !checkId && !documents && !lane.notebook && lane.result.outputId && <div className="sk-acts">
        <button type="button" className="btn" onClick={() => openWorkPanel('outputs', lane.result.outputId)}>{lane.mode === 'check' ? 'View the record of its search' : 'View the result'} <ChevronIcon size={13} /></button></div>}
    </WorkerResult> },
    sources: pages.length ? { count: pages.length, content: <WebSources pages={pages} /> } : null,
    details: { content: <>
      <div className="sk-figures"><SkillStats lane={lane} bare /></div>
      {documents && <div className="sk-group"><p className="sk-label"><span>Its files</span></p><LaneDocuments lane={lane} /></div>}
      <div className="sk-group"><p className="sk-label"><span>What was asked</span></p><Markdown mathProse>{lane.objective}</Markdown></div>
      {(events.length > 0 || Number.isFinite(end)) && <div className="sk-group"><p className="sk-label"><span>What happened, and when</span></p>
        <ol className="sk-log">
          {events.map((event) => <li key={event.time + event.text}><time dateTime={new Date(event.time * 1000).toISOString()}>{since(event.time * 1000)}</time><span>{event.text}</span></li>)}
          {Number.isFinite(end) && <li><time dateTime={new Date(end).toISOString()}>{since(end)}</time><span>{outcome || lane.result.label}</span></li>}
        </ol></div>}
      <HowItWorks mode={lane.mode} />
    </> },
  }
  return <SkillTab mode={lane.mode} variant={lane.status === 'running' ? 'running' : lane.result.variant}
    word={state === 'working' && lane.status !== 'running' ? lane.stateLabel : state === 'stopped' ? lane.result.label : unstarted ? 'Could not start' : STATE_WORDS[state]}
    seconds={Number.isFinite(seconds) ? seconds : undefined} now={laneSentence(lane, !!answerId || !!documents || !!lane.result.outputId)}
    limit={state === 'done' && (lane.mode !== 'revise' || revertable) ? limitOf(lane) : undefined}
    action={<>
      {open && <LaneControls lane={lane} chat={chat} title={title} onError={setError} />}
      {documents?.outputs.document ? <DocumentActions outputs={documents.outputs} brief lead={documents.outputs.revision && later === undefined && <button type="button" className="btn"
        onClick={() => openResult(changesId(documents.outputs.revision!))}>View changes</button>} /> : <LaneDocuments lane={lane} />}
      {!open && answer && <CopyButton text={answer} label="Copy" title="Copy the answer" />}
      {!open && saved?.answer && <DownloadText text={saved.answer} name={checkId ? 'literature-check.md' : 'answer.md'}
        title={checkId ? 'Download the full report, with the record of its search (.md)' : 'Download the answer (.md)'} />}
      {lane.notebook && !activeAgent(lane) && <NotebookAction lane={lane} primary={!open} />}
      {(state === 'failed' || state === 'stopped') && lane.run?.reason !== 'retired' && !heldBack(lane) && lane.card_index !== null && <AskAgainButton chat={chat} card={lane.card_index} />}
    </>}
    notes={<>
      {state === 'stopped' && lane.error?.code === 'worker_budget_exhausted' && <p className="sk-limit">{workNotice(lane.error.message || '')}</p>}
      {state === 'failed' && !unstarted && reason && <p className="sk-limit"><Reported text={reason} /></p>}
      {state === 'done' && outcome && outcome !== lane.steps.now && !routine.includes(outcome) && <p className="sk-limit">{outcome}</p>}
      <WebIssues lane={lane} />
      {error && <ErrorNote>{error}</ErrorNote>}
    </>} views={views} view={view} onView={show} />
}
