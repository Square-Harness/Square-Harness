// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, type Activity, type AgentStatus, type Chat, type RouteMode } from '../api'
import { activeAgent, agentLabels, agentSquares, deriveAgents, skillName, stamp, type AgentLane } from '../agents'
import { count, duration, elapsed, plural } from '../format'
import { coverOf, MODE_CALLS } from '../modeCalls'
import { fileTabKey, openFile, openNotebookPage, openResult, openWorkPanel, pageKey, useRoute, type Route } from '../router'
import { conversationAction, runAction, useApp, useNow, useTick } from '../store'
import { JobModel } from './ModelMark'
import { activityCaption } from '../workNotice'
import { ErrorNote, useLoad } from './common'
import { candidateLook, proofLook, researchLook } from './Square'
import { BackIcon, ChevronIcon, CloseIcon } from './Icons'
import { Glyph } from './Glyph'
import { changesId, RevisionActions } from './Changes'
import { DocumentActions, hasDocument, JobDownloads, writeupFiles } from './JobDownloads'
import { StopTurn } from './JobActions'
import { Inline, Markdown } from './Markdown'
import { WriteupReceipts } from './Memory'
import { SkillTab, type Progress, type SkillViews, type ViewId, WorkerAbout } from './SkillTab'
import { CountSquares, countsInSquares, Square, type Variant } from './Square'
import '../agentGroups.css'

export function AgentSquares({ agents }: { agents: { id: string; mode: string; status: AgentStatus; result?: { variant: Variant; label: string } }[] }) {
  // Pauses and web reports with limitations have a more specific mark than their run state.
  const look = (agent: (typeof agents)[number]) => agent.result && (agent.result.variant === 'paused' || agent.mode === 'web_research')
    ? agent.result : { variant: agentSquares[agent.status], label: agentLabels[agent.status] }
  return <span className="agent-squares">{agents.slice(0, 8).map(agent =>
    <Square key={agent.id} variant={look(agent).variant} size={12} label={skillName(agent.mode) + ' · ' + look(agent).label} />
  )}{agents.length > 8 && <span>+{agents.length - 8}</span>}</span>
}

function skillCover(mode: string) {
  if (mode === 'web_research') return mode
  if (mode === 'notes') return coverOf('notes')  // the hidden notes writer: Revise's cover
  return MODE_CALLS.some(call => call.mode === mode) ? coverOf(mode as RouteMode) : 'free'
}

export function SkillCover({ mode, size }: { mode: string; size?: 'small' }) {
  const cover = skillCover(mode)
  return <span className={'agent-cover mode-' + cover + (size ? ' agent-cover-' + size : '')} aria-hidden="true"><Glyph mode={cover} /></span>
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

/** How long a worker ran (or has been running), in seconds. */
export function laneSeconds(lane: AgentLane, now: number) {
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
  return activeAgent(lane) && lane.step ? lane.step : lane.status === 'finished' ? lane.result.label : lane.step || lane.stateLabel
}

/** A proof's attempts, counted in squares beside its status. The proof list carries the count. */
export function LaneAttempts({ lane }: { lane: AgentLane }) {
  const app = useApp()
  const job = lane.mode === 'prove' && lane.job_id ? app.proofs?.find((item) => item.id === lane.job_id) : undefined
  if (!job || job.version !== 2 || !job.rounds.used) return null
  return <CountSquares used={job.rounds.used} limit={job.rounds.limit} running={job.running} label={`Attempt ${job.rounds.used} of ${job.rounds.limit}`} />
}

export function LaneMark({ lane }: { lane: AgentLane }) {
  return <Square variant={lane.status === 'stopped' || lane.status === 'finished' || lane.mode === 'web_research' ? lane.result.variant : agentSquares[lane.status]} size={12} />
}

/** One skill the assistant delegated: its icon, its name, one status line with its state square, and one way into
 * the notebook (plus the document buttons a write-up has). The figures (time, tokens, attempts) are in the skill's
 * notebook tab. */
function SkillCard({ lane, chatId }: { lane: AgentLane; chatId?: string }) {
  const route = useRoute()
  const shown = notebookShowing(route, lane)
  const open = () => openLane(lane)
  const writeup = writeupJob(lane)
  return <><section className={'skill-card' + (activeAgent(lane) ? ' skill-card-active' : '')} aria-label={skillName(lane.mode) + ' activity'}>
    <div className="skill-card-row">
      <SkillCover mode={lane.mode} />
      <span className="skill-card-text">
        <span className="skill-card-name">{skillName(lane.mode)}<JobModel model={lane.model} /></span>
        <span className="skill-card-status"><LaneMark lane={lane} /><span>{laneStatus(lane)}</span></span>
      </span>
      {shown ? <span className="skill-card-shown" role="status">Shown in the notebook</span>
        : <button type="button" className={'btn skill-card-open' + (activeAgent(lane) ? ' btn-primary' : '')} onClick={open}><span className="phone-hidden">Open in notebook</span><span className="phone-only">Open</span></button>}
    </div>
    {(lane.documents || (chatId && lane.answer_id && activeAgent(lane))) && <div className="skill-card-more"><LaneDocuments lane={lane} /></div>}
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
  const line = [model, plural(data.calls.length, 'model call'),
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
  const line = [model, plural(data.calls.length, 'model call'),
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
  const time = usage.seconds ?? seconds
  // usage.output_tokens is what the work has been charged against its allowance, which includes the tokens held
  // for a call in progress: it is not what the model wrote, so no speed is drawn from it. Even once the worker has
  // finished it is not: a call that ended without a provider count stays charged its whole cap, and an interrupted one
  // an estimate (assistant_budget.py, _stream). An average needs the measured count of the worker's own calls, which
  // the server does not pass (the pool keeps measured_tokens, the worker's usage does not).
  const line = [usage.requests ? plural(usage.requests, 'model call') : '',
    usage.input_tokens ? count(usage.input_tokens) + ' input tokens' : ''].filter(Boolean)
  return <StatsFrame lane={lane} look={lane.result} seconds={time} line={line} bare={bare}>
    {usage.output_tokens !== undefined || usage.seconds !== undefined ? <div className="figures">
      {usage.output_tokens !== undefined && <Figure label="Output allowance used" used={usage.output_tokens} limit={lane.allowance} />}
      {usage.seconds !== undefined && <Figure label="Working time" used={usage.seconds} format={span} />}
    </div> : <p className="figure-note">No usage has been recorded for this worker yet.</p>}
  </StatsFrame>
}

/** Open a worker's page in the notebook (a skill with its own page), or its result as the notebook lists it. */
export function openLane(lane: AgentLane) {
  if (lane.page) { openNotebookPage(lane.page); return }
  if (lane.notebook) { window.location.hash = lane.notebook.url; return }
  if (lane.documents?.outputs.revision) { openResult(changesId(lane.documents.outputs.revision)); return }
  openWorkPanel(lane.result.outputId && !activeAgent(lane) ? 'outputs' : 'agents', lane.result.outputId && !activeAgent(lane) ? lane.result.outputId : lane.id)
}

/** Whether the notebook has this worker's page in front. */
export function notebookShowing(route: Route, lane: AgentLane) {
  // A file or a result named by the address is the tab in front, whatever the panel still names.
  if (!route.panel || fileTabKey(route)) return false
  return lane.page ? route.panel.tab === 'page' && route.panel.selected === pageKey(lane.page) : route.panel.selected === lane.id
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
    <button type="button" className="agent-early-more" onClick={() => openWorkPanel(lane.result.outputId ? 'outputs' : 'agents', lane.result.outputId || lane.id)}>
      Read the full answer <ChevronIcon size={12} />
    </button>
  </div>
}

/** "2 literature checks": a batch of one skill, named by its count. */
function skillCount(mode: string, n: number) {
  const name = skillName(mode)
  const lower = /^[A-Z][a-z]/.test(name) && !name.startsWith('Python') ? name.charAt(0).toLowerCase() + name.slice(1) : name
  const many = /research$/.test(lower) ? lower + ' tasks' : /[^aeiou]y$/.test(lower) ? lower.slice(0, -1) + 'ies' : lower + 's'
  return n + ' ' + many
}

function batchTitle(lanes: AgentLane[]) {
  const n = lanes.length, running = lanes.filter(lane => lane.status === 'running').length
  const waiting = lanes.filter(lane => lane.status === 'waiting').length
  const limited = lanes.filter(lane => lane.result.variant === 'limited').length
  const done = lanes.filter(lane => lane.status === 'finished' || lane.result.variant === 'limited').length
  const agents = (k: number) => k === 1 ? '1 agent' : k + ' agents'
  const pausing = lanes.filter(lane => lane.step === 'Pausing…').length
  if (pausing && pausing === running) return (pausing === 1 ? 'Agent pausing…' : pausing + ' agents pausing…')
  if (running) return agents(running) + (running > 1 ? ' working in parallel' : ' working') + (waiting ? ' · ' + waiting + ' waiting' : '')
  if (waiting) return agents(waiting) + ' waiting to start'
  const scheduled = lanes.filter(lane => lane.status === 'scheduled').length
  if (scheduled === n) return n === 1 ? 'Scheduled' : n + ' scheduled'
  if (done === n) return agents(n) + ' finished' + (limited ? ' · ' + plural(limited, 'partial report') : '')
  const paused = lanes.filter(lane => lane.result.variant === 'paused').length
  if (paused && done + paused === n) return (done ? done + ' of ' + n + ' agents finished · ' : '') + (paused === 1 && !done ? 'Agent paused' : paused + ' paused')
  return done ? done + ' of ' + n + ' agents finished' : n === 1 ? 'Agent interrupted' : 'Agents interrupted'
}

function AgentBatch({ lanes, chatId }: { lanes: AgentLane[]; chatId?: string }) {
  const status = useApp().status
  const folder = status?.workspace_path ? status.workspace_path + '/' : ''
  const id = useId()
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
      {measured && <time className="agent-group-time">{elapsed(span / 1000)}</time>}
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
            <button className="agent-row-link" type="button" onClick={() => openWorkPanel('agents', lane.id)}>
              {skillName(lane.mode)}<span className="agent-sr-only"> · {lane.objective}</span>
            </button>
            {lane.step && lane.step !== lane.result.label && activeAgent(lane) && lane.status !== 'waiting' &&
              <span className="agent-step"><Square variant={agentSquares[lane.status]} size={14} />{lane.step}</span>}
          </span>
          <span className="agent-objective"><Inline mathProse limit={210}>{lane.objective}</Inline></span>
          {lane.notebook && <NotebookAction lane={lane} />}
          <LaneDocuments lane={lane} />
          {writeupJob(lane) && <WriteupReceipts job={writeupJob(lane)!} />}
          {active && chatId && lane.status === 'finished' && lane.answer_id && <EarlyAnswer chat={chatId} lane={lane} />}
          {chatId && lane.status === 'waiting' && lane.run && <WaitingCancel chat={chatId} run={lane.run.id} />}
        </div>
        <span className="agent-state"><Square variant={lane.result.variant} size={13} />
          {lane.status === 'finished' ? lane.result.label : lane.stateLabel}
          {timed && <time>{duration(lane.status === 'finished' && lane.usage?.seconds ? Math.min(lane.usage.seconds, Math.max(0, b - a) / 1000) : Math.max(0, b - a) / 1000)}</time>}
        </span>
        {timed && lanes.length > 1 && <span className="agent-axis" aria-hidden="true">
          <i className={working ? 'agent-axis-live' : ''} style={{
            left: ((a - start) * 100 / span) + '%', width: Math.max(.7, (b - a) * 100 / span) + '%',
          }} /></span>}
      </li>
    })}</ul> : <ul id={id} className="agent-results">{lanes.map(lane => {
      const content = <><SkillCover mode={lane.mode} /><span className="agent-chip-name">{skillName(lane.mode)}</span>
        <span className="agent-chip-outcome"><Square variant={lane.result.variant} size={12} />{lane.result.label}</span></>
      return <li key={lane.id} className={documentOf(lane) ? 'agent-result-document' : undefined}>{lane.notebook
        ? <a className="agent-chip" href={lane.notebook.url}>{content}</a>
        : <button type="button" className="agent-chip" onClick={() => lane.documents?.outputs.revision
          ? openResult(changesId(lane.documents.outputs.revision))  // a revision opens its saved changes
          : lane.documents?.outputs.document
          ? openFile(folder + lane.documents.outputs.document)  // a Document's (or a revised note's) file: the file viewer
          : openWorkPanel(lane.result.outputId ? 'outputs' : 'agents', lane.result.outputId || lane.id)}>{content}</button>}
        <LaneDocuments lane={lane} /></li>
    })}</ul>}
  </section>
}

/** The document of a worker that has stopped working, if it saved one. */
const documentOf = (lane: AgentLane) => !activeAgent(lane) && lane.documents && hasDocument(lane.documents.outputs) ? lane.documents : null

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
  const output = lane.result.outputId
  return <div className="agent-document-actions">
    <JobDownloads job={documents.job} outputs={documents.outputs} partial={lane.status === 'stopped'} view={output} lead={!active} />
  </div>
}

/** A delivered write-up asks whether its review should run, under the Assistant's reply: Yes reopens the job, No
 * leaves the document as it is. The reply itself asks the question. */
export function ReviewOffer({ job }: { job: string }) {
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
    <button type="button" className="btn btn-primary" disabled={acting} onClick={() => answer('run')}>Yes, verify it</button>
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

function SavedAnswer({ chat, id }: { chat: string; id: string }) {
  const [open, setOpen] = useState(false)
  const { data, error } = useLoad(() => open ? api.savedChatAnswer(chat, id) : Promise.resolve(null), [open, chat, id])
  return <div className="agent-answer"><button className="btn btn-small" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
    {open ? 'Hide answer' : 'Read answer'}</button>
    {open && (error ? <ErrorNote>{error}</ErrorNote> : data ? data.answer ? <Markdown>{data.answer}</Markdown> :
      <p className="muted">No answer was saved.</p> : <p className="muted">Loading…</p>)}</div>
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

function TaskList({ title, lanes, onSelect }: { title: string; lanes: AgentLane[]; onSelect: (id: string) => void }) {
  if (!lanes.length) return null
  return <section className="agent-task-section"><h3>{title}</h3>
    <ul className="agent-picker">{lanes.map(lane => <li key={lane.id} className="agent-choice">
      <SkillCover mode={lane.mode} />
      <span className="agent-choice-copy">
        <button type="button" className="agent-row-link" data-task={lane.id} onClick={() => onSelect(lane.id)}>
          {skillName(lane.mode)}<span className="agent-sr-only"> · {lane.objective}</span>
        </button>
        <span className="agent-choice-objective"><Inline mathProse limit={150}>{lane.objective}</Inline></span>
        <span className="agent-choice-status"><Square variant={lane.result.variant} size={12} />
          {activeAgent(lane) && lane.step ? lane.step : lane.result.label}</span>
        {lane.notebook && <NotebookAction lane={lane} primary={activeAgent(lane)} />}
      </span>
      <ChevronIcon size={14} />
    </li>)}</ul>
  </section>
}

export function AgentsTab({ chat, selected, onSelect }: { chat: Chat; selected: string | null; onSelect: (id: string | null) => void }) {
  const app = useApp()
  const lanes = useMemo(() => deriveAgents(chat, app.proofs || [], app.research || []), [chat, app.proofs, app.research])
  const lane = selected ? lanes.find(l => l.id === selected || l.job_id === selected || l.answer_id === selected ||
    (l.card_index != null && ['card-' + l.card_index, 'c-' + l.card_index].includes(selected))) : undefined
  const task = app.snapshot.tasks?.find(t => t.task.origin_chat === chat.id || t.task.target === chat.id)
  const backButton = useRef<HTMLButtonElement>(null)
  const inspector = useRef<HTMLDivElement>(null)
  const lastSelected = useRef<string | null>(selected)
  useEffect(() => {
    const previous = lastSelected.current
    lastSelected.current = selected
    if (previous === selected) return
    if (selected) backButton.current?.focus({ preventScroll: true })
    else if (previous) inspector.current?.querySelector<HTMLButtonElement>('[data-task="' + CSS.escape(previous) + '"]')?.focus({ preventScroll: true })
  }, [selected])
  if (!lanes.length && !chat.waiting_for_results?.length) return <p className="empty-note">No agent has worked in this conversation yet. When the assistant delegates a proof, a search or an experiment, you can follow it here.</p>
  if (!selected) return <div className="agent-inspector" ref={inspector}>
    <TaskList title="Working now" lanes={lanes.filter(l => l.status === 'running')} onSelect={onSelect} />
    <TaskList title="Waiting" lanes={lanes.filter(l => l.status === 'waiting')} onSelect={onSelect} />
    <TaskList title="Scheduled" lanes={lanes.filter(l => l.status === 'scheduled')} onSelect={onSelect} />
    <WaitingForResults tasks={chat.waiting_for_results} />
    <TaskList title="Finished" lanes={lanes.filter(l => !activeAgent(l) && l.status !== 'scheduled').sort((a, b) =>
      (stamp(b.ended_at || b.started_at) || 0) - (stamp(a.ended_at || a.started_at) || 0))} onSelect={onSelect} />
  </div>
  const events = lane ? timeline(lane, task?.activity || []) : []
  return <div className="agent-inspector">
    <button className="agent-back" ref={backButton} onClick={() => onSelect(null)} type="button"><BackIcon size={15} /> Contents</button>
    {lane ? <section className="agent-details" key={lane.id} aria-label={skillName(lane.mode) + ' activity'}>
      <header><SkillCover mode={lane.mode} /><h3>{skillName(lane.mode)}</h3></header>
      <LaneTab lane={lane} chat={chat.id} title={chat.title} events={events} />
    </section> : <p className="empty-note">This task is unavailable.</p>}
  </div>
}

/** A skill without a page of its own, laid out as every skill's page (SkillTab): its result, its record, its figures. */
/** What a worker that works freely with tools has done, from its activity: each kind of step once, in the order it
 * first came, with how many times; while it works, the latest is marked as the one under way. Steps keeps the timeline. */
function laneDone(events: { time: number; text: string }[], working: boolean): Progress {
  const times = new Map<string, number>()
  for (const event of events) times.set(event.text, (times.get(event.text) || 0) + 1)
  const latest = events.at(-1)?.text
  return { label: 'What it has done', stages: [...times].map(([text, n]) => {
    const now = working && text === latest
    return { variant: now ? 'running' : 'complete', title: n > 1 ? `${text} (${n} times)` : text, line: now ? 'Now' : undefined }
  }) }
}

/** Pause all and Stop all of the conversation, in the head of a worker's tab while it works: what the Proof's and the
 * Write-Up's heads offer for conversation work, and the buttons beside the message box. */
function LaneControls({ chat, title, onError }: { chat: string; title: string; onError: (message: string) => void }) {
  const state = useApp().conversationStates[chat]
  if (!state) return null
  const act = (action: 'pause' | 'stop') => { onError(''); conversationAction(chat, action, state.version).catch((reason: Error) => onError(reason.message)) }
  return <>
    <button type="button" className="btn" disabled={!state.controls.pause_all} title={`Pauses every job of ${title}`} onClick={() => act('pause')}>Pause all</button>
    <StopTurn conversation={title} stopping={!state.controls.stop_all} onStop={() => act('stop')} />
  </>
}

function LaneTab({ lane, chat, title, events }: { lane: AgentLane; chat: string; title: string; events: { time: number; text: string }[] }) {
  const [view, setView] = useState<ViewId>('result')
  const [error, setError] = useState('')
  const now = useNow()
  const seconds = lane.usage?.seconds ?? laneSeconds(lane, now)
  const working = activeAgent(lane)
  // Working or paused: Result keeps what it does and what it has done open; folded once the work has ended.
  const unfinished = working || lane.result.variant === 'paused'
  const views: SkillViews = {
    result: { content: <>
      {unfinished && <WorkerAbout mode={lane.mode} working progress={laneDone(events, working)} />}
      {!unfinished && lane.result.label !== laneStatus(lane) && <p className="agent-outcome"><Square variant={lane.result.variant} size={15} /> {lane.result.label}</p>}
      {!unfinished && lane.step && lane.step !== lane.result.label && lane.step !== laneStatus(lane) && <p className="agent-outcome-note">{lane.step}</p>}
      <WebIssues lane={lane} />
      {lane.answer_id && <SavedAnswer key={lane.answer_id} chat={chat} id={lane.answer_id} />}
      {!lane.answer_id && !lane.notebook && lane.result.outputId && <div className="sk-acts">
        <button className="btn" onClick={() => openWorkPanel('outputs', lane.result.outputId)}>View the result <ChevronIcon size={13} /></button></div>}
      {!unfinished && <WorkerAbout mode={lane.mode} working={false} progress={laneDone(events, false)} />}
    </> },
    steps: events.length ? { count: events.length, content: <ol className="agent-timeline" aria-label="Activity history">
      {events.map(e => <li key={e.time + e.text}><span>{e.text}</span>
        <time dateTime={new Date(e.time * 1000).toISOString()}>{new Date(e.time * 1000).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</time></li>)}
    </ol> } : null,
    details: { content: <>
      <div className="sk-figures"><SkillStats lane={lane} bare /></div>
      <p className="sk-label"><span>What was asked</span></p>
      <div className="agent-question"><Markdown mathProse>{lane.objective}</Markdown></div>
    </> },
  }
  return <SkillTab variant={lane.status === 'running' ? 'running' : lane.result.variant} sentence={laneStatus(lane)}
    action={working ? <LaneControls chat={chat} title={title} onError={setError} /> : lane.notebook ? <NotebookAction lane={lane} primary /> : undefined}
    seconds={Number.isFinite(seconds) ? seconds : undefined} views={views} view={view} onView={setView} notes={<ErrorNote>{error}</ErrorNote>} />
}
