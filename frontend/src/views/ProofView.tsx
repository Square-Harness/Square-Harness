// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api, type Call, type Candidate, type Pending, type ProofDetail, type Review } from '../api'
import { SkillStats, useLiveSeconds } from '../components/AgentGroup'
import { Collapse, DownloadText, ErrorNote, Loading, SourceLines, useLoad } from '../components/common'
import { DeleteProof, ResumeMore } from '../components/JobActions'
import { HowItWorks, SkillTab, StepRow, viewOf, WorkerResult, type SkillViews, type ViewId } from '../components/SkillTab'
import { Inline, Markdown } from '../components/Markdown'
import { candidateLook, proofResumable, Square, type Variant } from '../components/Square'
import { ago, bytes, count, duration, plural } from '../format'
import { go, useRouteValue } from '../router'
import { taskForJob } from '../concurrency'
import { proofOf, proofSquare, proofState, proofStepsOf } from '../steps/proof'
import { useApp, useTick } from '../store'
import { ActivityLog, ArtifactViewer, BusyNote, JobErrors, JobFrame, JobLoading, LiveHead, PauseStop, Prompt, ResumeButton, ReviewBody, ROLES, RunningFor, StopPaused, StreamBody, useCallStart, useChatHint, useJobControl, useLiveStream, type Embedded } from './shared'
import { workerName } from '../modeCalls'
import { guideOf } from '../workerGuide'
import { endedWith, haltingAt, pausedAt, STATE_WORDS, stepAt, stoppedAt, waitingTo, type RunState } from '../workerSteps'

const KINDS: Record<string, string> = {
  initial: 'initial solve', repair: 'repair', continue: 'continuation', retry: 'fresh solve',
}
const SELECTIONS: Record<string, string> = {
  first_written_candidate: 'first written answer',
  finished_response_replaces_fragment: 'a finished answer replaces an unfinished one',
  whole_proof_review_found_no_issue: 'the whole-proof review found no blocking issue',
  uncertain_repair_replaces_candidate_with_known_issue: 'an uncertain repair replaces an answer with a concrete objection',
}

// Stopped on a limit: the saved work can continue once the person adds allowance.
const EXTENDABLE = ['attempts_exhausted', 'budget_exhausted', 'review_unavailable']

function outputCap(settings: ProofDetail['settings'], cap: number) {
  return Math.min(cap, settings.specialist_output_cap ?? cap)
}

/** An attempt's answers, in the order written: an answer cut off (interrupted, or stopped at its length limit) is
 * followed by its continuations, in the same attempt. `candidate` is the last one: it says where the attempt ended. */
type Attempt = { index: number; written: Candidate[]; candidate?: Candidate; reviews: Review[]; calls: Call[]; pending: Pending | null }

function attempts(data: ProofDetail): Attempt[] {
  const last = Math.max(data.budget.rounds.used, ...data.candidates.map((c) => c.attempt), data.pending?.index || 0)
  return Array.from({ length: last }, (_, i) => {
    const written = data.candidates.filter((c) => c.attempt === i + 1)
    return {
      index: i + 1, written, candidate: written.at(-1),
      reviews: data.reviews.filter((review) => written.some((candidate) => candidate.id === review.candidate)),
      calls: data.calls.filter((call) => call.round === i + 1),
      pending: data.pending && data.pending.index === i + 1 ? data.pending : null,
    }
  })
}

// The sections of the earlier proof page, as the views that now hold them (old links keep working).
const LEGACY: Record<string, ViewId> = { work: 'attempts', steps: 'attempts', checks: 'attempts', report: 'details', overview: 'details', files: 'details' }

export function ProofView({ id, tab, embedded }: { id: string; tab: string | null; embedded?: Embedded }) {
  const tick = useTick(id)
  // The conversation the page is shown in, as a notebook tab: it need not name itself.
  const shownIn = useRouteValue((route) => embedded ? route.id : null)
  const hint = useChatHint(shownIn)
  const { data, error, reload } = useLoad(() => api.proof(id, hint), [id, tick, hint])
  // The job that serves an evidence request saves its own state, not this proof's: while it runs,
  // read the page again so that its output tokens and working time keep growing here, and at once when its
  // conversation changes state (Pause all).
  const serving = !!data?.running && !!data.evidence_request
  const version = useApp().conversationStates[data?.run?.chat ?? '']?.version
  useEffect(() => {
    if (!serving) return
    reload()
    const timer = window.setInterval(reload, 3000)
    return () => window.clearInterval(timer)
  }, [serving, reload, version])
  const [artifact, setArtifact] = useState<string | null>(null)
  const seconds = useLiveSeconds(data)
  const callStart = useCallStart(data?.live)
  const control = useJobControl('proof', id, data)
  const { ours, owner, busy, queued } = control
  const onView = (next: ViewId) => { const value = next === 'result' ? null : next; if (embedded) embedded.onTab(value); else go('prove', id, value) }

  if (!data) return <JobLoading error={error} />
  const { steps, now: doing } = proofStepsOf(data)
  // Where the proof's own record says it stands, then what its conversation's run adds: stopped by the person, or failed.
  const record = proofOf(data)
  const recorded = proofState(record)
  const ended = endedWith(recorded, data.run)
  const state: RunState = ours ? 'working' : ended
  const waits = ours && data.run?.state === 'waiting'
  const standalone = proofResumable(data.status, data.version)
  // A proof a conversation owns resumes with its conversation (Resume all), or continues once its run has ended.
  const resumable = state !== 'done' && control.resumable(standalone)
  const extendable = !ours && !data.running && !data.legacy && (data.can_add_allowance ?? (standalone || EXTENDABLE.includes(data.status)))
  const settings = data.settings
  const step = outputCap(settings, settings.max_predict ?? 0) + outputCap(settings, settings.verify_tokens ?? 0)
  const selected = data.candidates.find((candidate) => candidate.id === data.selected_candidate)
  // Ended: the selected answer, the one Download gives. Until then, the last whole answer, or the beginning of one
  // that was cut short.
  const saved = (state === 'stopped' || state === 'failed') && selected || data.candidates.filter((candidate) => candidate.transport_complete).at(-1) || selected
  const shown = state === 'done' ? selected : saved
  const reviewed = !!shown && ['no_issue_found', 'issues_found', 'uncertain'].includes(shown.review_status)
  // What was asked, as written; when the harness prepared it into another statement, data.goal is the task it worked on.
  const reference = settings.reference_context
  const original = reference && typeof reference === 'object' && 'query' in reference && typeof reference.query === 'string' ? reference.query : data.goal
  // Waiting for evidence, the proof says so and asks its question in the head: Resume looks for the evidence.
  const asking = !data.running && data.status === 'waiting_for_evidence' ? data.evidence_request : null
  const title = stepAt(steps)
  const now = ours && control.pausing ? haltingAt(control.stopping) : waits ? waitingTo(data.budget.tokens.used > 0)
    : state === 'paused' ? (asking ? 'Waiting for a reference it asked for. Resume looks it up.' : pausedAt(title, data.run?.reason))
    : recorded === 'paused' && state !== 'working' ? stoppedAt(title, !!saved, data.run?.reason) : doing
  const variant: Variant = waits ? 'waiting' : state === 'working' ? 'running' : state === 'paused' ? 'paused' : state === 'stopped' ? 'spent' : state === 'failed' ? 'error'
    : proofSquare(record)
  const action = ours ? <PauseStop control={control} />
    : resumable ? <>
      <ResumeButton queued={queued} busy={busy} onResume={() => control.resume(() => api.resumeProof(data.id, true))} alone={!!shownIn && !control.run}
        what="proof" label={control.resumeLabel} conversation={control.run?.chat_title} />
      <StopPaused control={control} />
    </>
    : data.answer ? <DownloadText text={data.answer} name="proof.md" title="The selected answer, as proof.md" /> : null
  const list = attempts(data)
  // The reader found no gap, and the harness did not take that for an answer: the page says why.
  const refused = data.status === 'uncertain' && data.reviews.filter((review) => review.candidate === data.selected_candidate).at(-1)?.controller_override
  const views: SkillViews = {
    result: { content: <WorkerResult state={state} waiting={waits} steps={steps}
      left={shown && state !== 'working' && state !== 'paused' ? objections(data, shown) : undefined}
      saved={saved && { label: savedLabel(data, saved), long: true, content: <SavedAnswer data={data} candidate={saved} /> }}>
      {data.legacy ? <LegacyWork data={data} /> : state === 'done' && selected && <SelectedAnswer data={data} candidate={selected} />}
    </WorkerResult> },
    attempts: data.legacy || !list.length ? null : { count: list.length, content: <>
      {/* An old link to the reviewer's objections (tab=checks) opens the attempts that got some. */}
      <div className="sk-steps">{list.map((attempt) => <AttemptStep key={attempt.index} attempt={attempt} data={data} state={state} resumable={resumable}
        open={tab === 'checks' && attempt.reviews.some((review) => review.response?.issues.length)} onArtifact={setArtifact} />)}</div>
      {list.length > 1 && data.selection_history.length > 1 && <p className="muted small">
        Selection: {data.selection_history.map((entry) => `${answerOf(data, entry.selected)} (${SELECTIONS[entry.reason] || entry.reason})`).join(' → ')}.
        The first answer is always kept.</p>}
    </> },
    sources: data.sources.length ? { count: data.sources.length, content: <ProofSources id={id} goal={data.goal} original={original} /> } : null,
    details: { content: <>
      <ProofDetails data={data} original={original} queued={queued} extendable={extendable} step={step} onArtifact={setArtifact} />
      {data.running && data.live && <LiveCall id={data.id} role={data.live.role} file={data.live.file} since={callStart} request={data.calls.find((call) => call.stream === data.live!.file)?.request} ours={ours} />}
      {/* Opened when an old link asked for the Report tab (tab=report). */}
      {(data.legacy || data.calls.length > 0) && <ReportCollapse id={data.id} tick={tick} open={tab === 'report'} />}
      <HowItWorks mode="prove" />
    </> },
  }
  return (
    <JobFrame embedded={embedded} after={artifact && <ArtifactViewer job="proof" id={id} name={artifact} onClose={() => setArtifact(null)} />}>
      <SkillTab mode="prove" variant={variant} word={waits ? 'Waiting' : STATE_WORDS[state]} action={action} now={now}
        limit={state === 'done' && (reviewed || data.legacy && data.answer) ? guideOf('prove')?.limit : undefined}
        seconds={seconds} views={views} view={viewOf(tab, LEGACY)} onView={onView}
        notes={<>
          {/* Why it stopped, in the engine's words; for a run that failed, its error. */}
          {(state === 'stopped' || state === 'failed') && recorded !== 'paused' && data.stop_reason && <p className="muted small">{data.stop_reason}</p>}
          {refused && <p className="muted small">{refused.reason}</p>}
          {state === 'failed' && <ErrorNote>{data.run?.error?.message}</ErrorNote>}
          {state === 'paused' && data.run?.reason === 'retryable_error' && <p className="muted small">{data.run.error?.message || data.stop_reason}</p>}
          {/* The solver's or the reader's question, two lines of it until asked for the whole. */}
          {asking && <Request goal={asking.question} label={`The ${asking.role} asks`} more="Read all of it" />}
          {data.recovery_notice && <p className="warning-note">{data.recovery_notice}</p>}
          {/* While another skill serves the proof's request, say which: its usage is counted here. */}
          {data.running && data.evidence_request && <EvidenceNote request={data.evidence_request} />}
          {data.running && <RunningFor owner={owner} shownIn={shownIn} title={control.run?.chat_title} />}
          {data.running && !ours && !owner && <p className="muted small">Running in another process, such as a terminal.</p>}
          {!ours && busy && resumable && !queued && <BusyNote queue />}
          <JobErrors action={control.actionError} refresh={error} />
        </>} />
    </JobFrame>
  )
}

/** What the saved answer is, over its text, while the work is not over. */
function savedLabel(data: ProofDetail, { transport_complete, review_status, attempt }: Candidate) {
  if (!transport_complete) return 'The beginning of the proof, cut short before its end'
  // Which proof this is: the one an attempt before it had written in full, or a later one.
  const again = data.candidates.some((other) => other.transport_complete && other.attempt < attempt)
  if (review_status === 'issues_found') return again ? 'The new proof, with a gap' : 'First proof, with a gap'
  return review_status === 'unreviewed' || review_status === 'review_unavailable' ? (again ? 'The new proof, not checked yet' : 'The proof, not checked yet') : 'The proof'
}

/** A saved answer's text: the page has the selected one's; a later one is read from its file. */
function SavedAnswer({ data, candidate }: { data: ProofDetail; candidate: Candidate }) {
  const selected = candidate.id === data.selected_candidate
  const { data: file, error } = useLoad(() => selected ? Promise.resolve(null) : api.proofArtifact(data.id, candidate.artifact), [data.id, candidate.artifact, selected])
  if (selected) return data.answer === null ? <AlteredAnswer candidate={candidate} /> : <Markdown>{data.answer}</Markdown>
  if (error) return <ErrorNote>{error}</ErrorNote>
  return file ? <Markdown>{file.text}</Markdown> : <Loading />
}

const AlteredAnswer = ({ candidate }: { candidate: Candidate }) =>
  <p className="warning-note">The saved file of the selected answer {candidate.id} no longer matches its recorded digest, so it is not shown.</p>

/** What the last usable review of an answer objects to, in its own words: left for the reader once the work has ended. */
function objections(data: ProofDetail, candidate: Candidate) {
  const review = [...data.reviews].reverse().find((item) => item.candidate === candidate.id && item.response)
  return review?.response?.issues.map((issue) => <>{issue.location && <strong><Inline>{issue.location}</Inline></strong>}<Markdown>{issue.evidence}</Markdown></>)
}

/** The request, two lines of it until asked for the whole, which is offered when they do not hold it. */
export function Request({ goal, label, more }: { goal: string; label: string; more: string }) {
  const [open, setOpen] = useState(false)
  const [cut, setCut] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const text = box.current
    if (!text || open) return
    const measure = () => setCut(text.scrollHeight > text.clientHeight + 1)
    measure()
    // Its width changes with the notebook's, and its height once the formulas are drawn.
    const watch = new ResizeObserver(measure)
    watch.observe(text)
    if (text.firstElementChild) watch.observe(text.firstElementChild)
    return () => watch.disconnect()
  }, [goal, open])
  return <section>
    <p className="sk-label"><span>{label}</span>{(cut || open) && <button type="button" className="link-btn" onClick={() => setOpen(!open)}>{open ? 'Show less' : more}</button>}</p>
    <div ref={box} className={'sk-request' + (open ? ' sk-request-open' : '')}><Markdown mathProse>{goal}</Markdown></div>
  </section>
}

/** Where an attempt stands: what it is (an initial solve, a repair of an answer), its square and its line. */
function attemptState({ written, candidate, reviews, pending }: Attempt, data: ProofDetail, state: RunState) {
  // The attempt is what its first answer was (an initial solve, a repair); its continuations are part of it.
  const first = written[0]
  const kind = first?.kind || pending?.kind || 'initial'
  const parent = kind === 'retry' ? null : first ? first.parent : pending?.parent
  // A finished job keeps its last pending step on record; only live or resumable work is current.
  const current = !!pending && (pending.phase === 'solve' || pending.phase === 'review') && (data.running || proofResumable(data.status, data.version))
  const issues = [...reviews].reverse().find((item) => item.response)?.response?.issues.length || 0
  // Work its conversation stopped, or that failed, keeps the record of a pause: the page's state says how it ended.
  const cut = state === 'stopped' || state === 'failed' ? 'Stopped' : 'Paused'
  const variant: Variant = current ? (data.running ? 'running' : state === 'failed' ? 'error' : state === 'stopped' ? 'spent' : 'paused') : candidate ? candidateLook(candidate).variant : 'ready'
  const line = current ? (pending!.phase === 'review' ? (data.running ? 'A second reader is checking it.' : cut + ' before its check ended.') : data.running ? 'Being written.' : cut + ' before it was written.')
    : !candidate ? '' : candidate.review_status === 'no_issue_found' ? 'The second reader found no gap.'
    : candidate.review_status === 'issues_found' ? `A gap: ${plural(issues, 'objection')} from the second reader.`
    : candidate.review_status === 'uncertain' ? 'The check did not settle whether the answer is right.'
    : candidate.review_status === 'review_unavailable' ? 'No usable check.'
    : candidate.transport_complete ? 'Not checked.' : 'Cut short before its end.'
  return { kind, parent, current, variant, line }
}

/** A line of Attempts: the attempt, what came of it, its time; opened, its answers and their reviews. `resumable`: the
 * page offers Resume. The model calls are in Details. */
function AttemptStep({ attempt, data, state, resumable, open, onArtifact }: {
  attempt: Attempt; data: ProofDetail; state: RunState; resumable: boolean; open: boolean; onArtifact: (name: string) => void
}) {
  const { index, written, reviews, calls, pending } = attempt
  const { kind, parent, current, variant, line } = attemptState(attempt, data, state)
  const seconds = calls.reduce((sum, call) => sum + (call.seconds || 0), 0)
  return <StepRow variant={variant} open={open} time={seconds >= 1 ? duration(seconds) : undefined} line={line}
    title={`Attempt ${index}` + (current && data.budget.rounds.limit ? ` of up to ${data.budget.rounds.limit}` : '')}>
    {parent && <p className="muted small">This is a {KINDS[kind] || kind} of {answerOf(data, parent)}.</p>}
    {kind === 'retry' && <p className="muted small">The saved work did not fit a useful continuation, so the original problem was solved afresh.</p>}
    {(kind === 'continue' || pending?.kind === 'continue') && pending?.notes_chars_total !== undefined && pending.index === index && (
      <p className="muted small">Continues from the written text and {count(pending.notes_chars_kept || 0)} of {count(pending.notes_chars_total)} characters of saved notes.</p>
    )}
    {written.map((item) => <CandidateEntry key={item.id} data={data} candidate={item}
      selected={item.id === data.selected_candidate} onArtifact={onArtifact} />)}
    {reviews.map((item) => <ReviewEntry key={item.id} review={item} data={data} />)}
    {current && resumable && !data.running && <p className="muted small">Resuming continues from its last saved checkpoint; saved calls are not repeated.</p>}
  </StepRow>
}

/** Details: what it cost (figures), how it ran, what was asked, and every file of the run. */
function ProofDetails({ data, original, queued, extendable, step, onArtifact }: { data: ProofDetail; original: string; queued: boolean; extendable: boolean; step: number; onArtifact: (name: string) => void }) {
  const [files, setFiles] = useState(false)
  const settings = data.settings
  return <>
    <div className="sk-figures"><SkillStats job={data.id} mode="prove" bare /></div>
    <dl className="sk-kv">
      {!data.legacy && <><dt>Effort</dt><dd>Up to {plural(data.budget.rounds.limit ?? 0, 'attempt')}; a second reader checks each finished proof</dd></>}
      <dt>Context</dt><dd>{count(settings.ctx)} tokens</dd>
      {!data.legacy && settings.max_predict !== undefined && <><dt>Each solve</dt><dd>up to {count(outputCap(settings, settings.max_predict))} tokens</dd></>}
      {!data.legacy && settings.verify_tokens !== undefined && <><dt>Each review</dt><dd>up to {count(outputCap(settings, settings.verify_tokens))} tokens</dd></>}
      <dt>Started</dt><dd>{ago(data.created_at)}</dd>
    </dl>
    {data.legacy && <p className="warning-note">This proof was made by the earlier v0.4 engine. Its report, sources and files stay readable here, but v0.5 cannot resume it: start a new proof to continue the work.</p>}
    <Request goal={original} label="The request" more="Show all of it" />
    {original !== data.goal && <Request goal={data.goal} label="The prepared task" more="Show all of it" />}
    <div className="sk-acts">
      {extendable && <ResumeMore kind="proof" id={data.id} disabled={queued} tokenStep={step} run={data.run}
        usage={{ tokens: data.budget.tokens, seconds: data.budget.seconds, rounds: data.budget.rounds }} />}
      {data.artifacts.length > 0 && <button type="button" className="btn" aria-expanded={files} onClick={() => setFiles(!files)}>All files of this run ({data.artifacts.length})</button>}
      {!data.legacy && !data.running && !queued && <DeleteProof id={data.id} />}
    </div>
    {files && <Files names={data.artifacts} onOpen={onArtifact} />}
    {data.calls.length > 0 && <Collapse summary={plural(data.calls.length, 'model call')}><CallList calls={data.calls} onArtifact={onArtifact} /></Collapse>}
  </>
}

// The model often closes its proof with its own end mark; the page then adds none.
const ENDS_WITH_QED = /(?:∎|□|■|◻|\\(?:qed|qedhere|blacksquare|square|Box)|\\end\{proof\})[\s$.\\\])]*$/

/** The answer the work ended with; the head says what its check found, and Left for you what is open in it. */
function SelectedAnswer({ data, candidate }: { data: ProofDetail; candidate: Candidate }) {
  if (data.answer === null) return <AlteredAnswer candidate={candidate} />
  const clean = candidate.review_status === 'no_issue_found'
  const review = [...data.reviews].reverse().find((item) => item.candidate === candidate.id && item.response)
  return <>
    <Request goal={data.goal} label="What was asked" more="Show all of it" />
    {clean && review?.response && <Collapse summary={`What the second reader checked${review.response.critical_dependencies?.length ? ` (${plural(review.response.critical_dependencies.length, 'step')})` : ''}`}>
      <ReviewBody response={review.response} whole /></Collapse>}
    <Markdown>{data.answer}</Markdown>
    {clean && !ENDS_WITH_QED.test(data.answer) && <p className="tombstone" aria-hidden="true">∎</p>}
    {!clean && data.budget.rounds.used > 1 && <p className="muted small">This is the proof of attempt {candidate.attempt}. Every attempt is kept under Attempts.</p>}
  </>
}

function CandidateEntry({ data, candidate, selected, onArtifact }: {
  data: ProofDetail; candidate: Candidate; selected: boolean; onArtifact: (name: string) => void
}) {
  const [open, setOpen] = useState(false)
  const look = candidateLook(candidate)
  return (
    <details className="collapse attempt" onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <Square variant={look.variant} size={12} /> {candidate.kind === 'continue' ? 'Continued answer' : 'Written answer'}
        <span className="muted"> · {look.label}{selected ? ' · selected' : ''}</span>
      </summary>
      <div className="collapse-body">
        {!candidate.transport_complete && (
          <p className="muted small">The response stopped before a finished written answer, so it was kept as partial work and continued rather than reviewed.</p>
        )}
        {open && <SavedAnswer data={data} candidate={candidate} />}
        <p className="small"><button type="button" className="link-btn" onClick={() => onArtifact(candidate.artifact)}>Open its file</button></p>
      </div>
    </details>
  )
}

/** An answer named as the reader knows it: by the attempt that wrote it ("the answer of attempt 3"), not by its id.
 * An attempt continued after its answer was cut off has several: the first, then the continued one(s). */
function answerOf(data: ProofDetail, candidate: string) {
  const attempt = data.candidates.find((item) => item.id === candidate)?.attempt
  if (!attempt) return 'an earlier answer'
  const written = data.candidates.filter((item) => item.attempt === attempt)
  const order = written.findIndex((item) => item.id === candidate)
  if (written.length < 2) return `the answer of attempt ${attempt}`
  return order === 0 ? `the first answer of attempt ${attempt}`
    : `the continued answer of attempt ${attempt}` + (written.length > 2 ? ` (${order})` : '')
}

function ReviewEntry({ review, data }: { review: Review; data: ProofDetail }) {
  const refused = review.controller_override
  const clean = review.response?.verdict === 'no_issue_found' && !refused
  const earlier = data.reviews.filter((item) => item.candidate === review.candidate)
  const nth = earlier.length > 1 ? ['First', 'Second', 'Third', 'Fourth'][earlier.indexOf(review)] : ''
  const name = answerOf(data, review.candidate)
  return (
    <div className={'audit' + (clean ? ' audit-complete' : '')}>
      <p className="detail-label">{nth ? `${nth} review of ${name}` : `Review of ${name}`}</p>
      {refused && <p className="muted small">The reader found no gap, but this check was not accepted. {refused.reason}</p>}
      {review.response ? <ReviewBody response={review.response} /> : (
        <p className="muted small">No usable review: {review.protocol_error}. A format failure is not a mathematical objection.</p>
      )}
    </div>
  )
}

/** Names the skill that works for the proof while its request is served: its usage is counted with the proof's, in
 * the figures of Details. */
function EvidenceNote({ request }: { request: NonNullable<ProofDetail['evidence_request']> }) {
  const skill = workerName(request.kind || 'check').toLowerCase()
  const role = (ROLES[request.role]?.name || request.role).toLowerCase()
  return <p className="muted small">{`A ${skill} is running for the ${role}. Its output tokens and working time are counted under Details.`} Question: {request.question}</p>
}

/** What the model under way is writing, for who follows the work closely: folded, and read only while open. */
function LiveCall({ id, role, file, since, request, ours }: { id: string; role: string; file: string; since: number; request?: string; ours: boolean }) {
  const [open, setOpen] = useState(false)
  const stream = useLiveStream('proof', id, open ? file : null)
  const app = useApp()
  return (
    <details className="collapse" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>What it is writing now</summary>
      <div className="collapse-body">{open && <div className="live" aria-live="off">
        <LiveHead since={since}>{ROLES[role]?.active || role}</LiveHead>
        {ours && <ActivityLog items={taskForJob(app.snapshot, 'proof', id)?.activity || []} />}
        <Prompt job="proof" id={id} name={request} />
        <StreamBody stream={stream} role={role} live />
      </div>}</div>
    </details>
  )
}

function CallList({ calls, onArtifact }: { calls: Call[]; onArtifact: (name: string) => void }) {
  return (
    <div className="calls-wrap">
      <table className="calls">
        <thead><tr><th>Attempt</th><th>Role</th><th>Result</th><th>Input</th><th>Output</th><th>Time</th><th /></tr></thead>
        <tbody>
          {calls.map((call) => (
            <tr key={call.stream}>
              <td className="num">{call.round}</td>
              <td>{ROLES[call.role]?.name || call.role}</td>
              <td>{call.status === 'truncated' ? 'hit its output limit' : call.status}</td>
              <td className="num" title={call.context?.method}>{call.context ? count(call.context.input_tokens) : ''}</td>
              <td className="num">{call.stats?.eval_count !== undefined ? count(call.stats.eval_count)
                : call.status === 'rejected' ? '0' : `${count(call.charged_tokens ?? call.reserved_tokens)} held`}</td>
              <td className="num">{call.seconds !== undefined ? duration(call.seconds) : ''}</td>
              <td className="call-links">
                <button type="button" className="link-btn" onClick={() => onArtifact(call.request)}>Request</button>
                <button type="button" className="link-btn" onClick={() => onArtifact(call.stream)}>Output</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function LegacyWork({ data }: { data: ProofDetail }) {
  return (
    <div className="work">
      {data.answer ? (
        <section className="entry candidate">
          <span className="in-margin"><Square variant="complete" size={18} label="Audited candidate" /></span>
          <div>
            <h2 className="candidate-title">Audited candidate from the v0.4 engine</h2>
            <p className="caveat">The earlier engine's whole-proof audit by the same model found no gap. That is a model judgement, not verification.</p>
            <Markdown className="candidate-text">{data.answer}</Markdown>
          </div>
        </section>
      ) : (
        <p className="empty-note">This v0.4 job has no audited candidate.</p>
      )}
      <p className="muted small">Its rounds, claims and objections are in the harness's report, under Details with every saved request and answer.</p>
    </div>
  )
}

/** The harness's report, read when opened and again as the proof changes while it stays open. */
function ReportCollapse({ id, tick, open: initial }: { id: string; tick: number; open: boolean }) {
  const [open, setOpen] = useState(initial)
  return <details className="collapse" open={initial} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>The harness's report: what each attempt found</summary>
    <div className="collapse-body">{open && <ProofReport id={id} tick={tick} />}</div>
  </details>
}

function ProofReport({ id, tick }: { id: string; tick: number }) {
  const { data, error } = useLoad(() => api.proofReport(id), [id, tick])
  const [which, setWhich] = useState<'report' | 'ledger'>('report')
  return (
    <div className="report">
      {data?.ledger && (
        <div className="segmented" role="group" aria-label="Document">
          <button type="button" aria-pressed={which === 'report'} onClick={() => setWhich('report')}>Debrief</button>
          <button type="button" aria-pressed={which === 'ledger'} onClick={() => setWhich('ledger')}>Full ledger</button>
        </div>
      )}
      <ErrorNote>{error}</ErrorNote>
      {!data && !error && <Loading />}
      {data && (data[which] ? <Markdown>{data[which]}</Markdown> : <p className="empty-note">The harness has not written this file yet.</p>)}
    </div>
  )
}

function ProofSources({ id, goal, original }: { id: string; goal: string; original: string }) {
  const { data, error } = useLoad(() => api.proofSources(id), [id])
  return (
    <div className="sources">
      <section>
        <h3 className="section-title">Original request</h3>
        <pre className="plain">{original}</pre>
      </section>
      {goal !== original && (
        <section>
          <h3 className="section-title">Prepared task</h3>
          <Markdown>{goal}</Markdown>
          <p className="muted small">Prepared by the main agent. The original request and user hypotheses remain authoritative.</p>
        </section>
      )}
      <ErrorNote>{error}</ErrorNote>
      {!data && !error && <Loading />}
      {data && !data.sources.length && <p className="empty-note">No files were pinned. The saved model requests, under Details in “All files of this run”, show the full input, including reference context.</p>}
      {data?.sources.map((source) => (
        <section key={source.path}>
          <h3 className="section-title">{source.path}</h3>
          <p className="muted small">Source as it appeared when the proof started.</p>
          <SourceLines content={source.content} />
        </section>
      ))}
    </div>
  )
}

export function Files({ names, onOpen }: { names: { name: string; size: number }[]; onOpen: (name: string) => void }) {
  const describe = (name: string) => {
    const kind = name.replace(/^\d+-/, '').replace(/\.(md|jsonl)$/, '')
    if (kind.endsWith('-request')) return `What the ${kind.replace('-request', '')} received`
    if (name.endsWith('.jsonl') || kind.endsWith('-stream')) return `${kind.replace('-stream', '')} output as streamed`
    if (kind === 'proof-candidate') return 'Written answer, kept unchanged'
    if (kind === 'candidate') return 'Solver attempt'
    if (kind === 'checkpoint') return 'Checkpoint from a truncated attempt'
    if (kind === 'tool-result') return 'Tool result'
    if (kind.startsWith('evidence-')) return 'Saved evidence ' + kind.replace('evidence-', '')
    return kind
  }
  if (!names.length) return <p className="empty-note">No files saved yet.</p>
  return (
    <div className="files">
      <p className="muted small">Every request payload, streamed answer and intermediate result is saved, so you can see exactly what the model received and wrote.</p>
      <ul className="file-list">
        {names.map((file) => (
          <li key={file.name}>
            <button type="button" className="file-row" onClick={() => onOpen(file.name)}>
              <span className="file-name">{file.name}</span>
              <span className="file-desc">{describe(file.name)}</span>
              <span className="file-size">{bytes(file.size)}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="muted small">{plural(names.length, 'file')} in this job's artifacts folder.</p>
    </div>
  )
}
