// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useMemo, useState } from 'react'
import { api, type Call, type Candidate, type Pending, type ProofDetail, type Review } from '../api'
import { SkillStats, useLiveSeconds } from '../components/AgentGroup'
import { Collapse, ErrorNote, Loading, SourceLines, useLoad } from '../components/common'
import { DeleteProof, ResumeMore } from '../components/JobActions'
import { Piece, SkillTab, StepRow, viewOf, type Progress, type SkillViews, type ViewId, WorkerAbout } from '../components/SkillTab'
import { Markdown } from '../components/Markdown'
import { candidateLook, proofLook, proofResumable, Square, type Variant } from '../components/Square'
import { ago, bytes, count, duration, plural } from '../format'
import { go, useRouteValue } from '../router'
import { taskForJob } from '../concurrency'
import { useApp, useTick } from '../store'
import { ActivityLog, ArtifactViewer, BusyNote, JobErrors, JobFrame, JobLoading, jobSentence, PauseStop, Prompt, ResumeButton, ReviewBody, ROLES, RunningFor, StreamBody, useChatHint, useJobControl, useLiveStream, type Embedded } from './shared'
import { workerName } from '../modeCalls'

const KINDS: Record<string, string> = {
  initial: 'initial solve', repair: 'repair', continue: 'continuation', retry: 'fresh solve',
}
const PHASES: Record<string, string> = { solve: 'Solve', review: 'Review', repair: 'Repair', continue: 'Continuation' }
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
const LEGACY: Record<string, ViewId> = { work: 'steps', report: 'result', overview: 'details', files: 'details', sources: 'sources' }

export function ProofView({ id, tab, embedded }: { id: string; tab: string | null; embedded?: Embedded }) {
  const tick = useTick(id)
  // The conversation the page is shown in, as a notebook tab: it need not name itself.
  const shownIn = useRouteValue((route) => embedded ? route.id : null)
  const hint = useChatHint(shownIn)
  const { data, error, reload } = useLoad(() => api.proof(id, hint), [id, tick, hint])
  // The job that serves an evidence request saves its own state, not this proof's: while it runs,
  // read the page again so that its output tokens and working time keep growing here.
  const serving = !!data?.running && !!data.evidence_request
  useEffect(() => {
    if (!serving) return
    const timer = window.setInterval(reload, 3000)
    return () => window.clearInterval(timer)
  }, [serving, reload])
  const [artifact, setArtifact] = useState<string | null>(null)
  const seconds = useLiveSeconds(data)
  const control = useJobControl('proof', id, data)
  const { ours, owner, busy, queued } = control
  const onView = (next: ViewId) => { const value = next === 'result' ? null : next; if (embedded) embedded.onTab(value); else go('prove', id, value) }

  if (!data) return <JobLoading error={error} />
  const look = proofLook(data.status, data.running, data.version)
  // Running or paused: Result keeps what it does and where it stands open; folded once the work has ended.
  const unfinished = data.running || look.variant === 'paused'
  const standalone = proofResumable(data.status, data.version)
  // A proof a conversation owns resumes with its conversation (Resume all), or continues once its run has ended.
  const resumable = control.resumable(standalone)
  const extendable = !ours && !data.running && !data.legacy && (data.can_add_allowance ?? (standalone || EXTENDABLE.includes(data.status)))
  const settings = data.settings
  const step = outputCap(settings, settings.max_predict ?? 0) + outputCap(settings, settings.verify_tokens ?? 0)
  const selected = data.candidates.find((candidate) => candidate.id === data.selected_candidate)
  // What was asked, as written; when the harness prepared it into another statement, data.goal is the task it worked on.
  const reference = settings.reference_context
  const original = reference && typeof reference === 'object' && 'query' in reference && typeof reference.query === 'string' ? reference.query : data.goal
  // Waiting for evidence, the proof says so and asks its question in the head: Resume looks for the evidence.
  const asking = !data.running && data.status === 'waiting_for_evidence' ? data.evidence_request : null
  const sentence = jobSentence(control, 'Working on attempt ' + Math.max(1, data.budget.rounds.used), !asking && resumable && look.variant === 'paused',
    asking ? 'Waiting for evidence'
    : selected && data.answer !== null && !data.running ? (selected.review_status === 'no_issue_found' ? 'Finished: the review found no blocking issue'
      : selected.review_status === 'issues_found' ? 'Finished, with open objections' : look.label)
    : look.label)
  const action = ours ? <PauseStop control={control} />
    : resumable ? <ResumeButton queued={queued} busy={busy} onResume={() => control.resume(() => api.resumeProof(data.id, true))} alone={!!shownIn && !control.run}
        what="proof" label={control.resumeLabel} conversation={control.run?.chat_title} />
    : selected && data.answer ? <DownloadAnswer text={data.answer} /> : null
  const list = attempts(data).reverse()
  // Checks: the last review of each answer that raised objections, the selected answer's first.
  const reviewed = data.candidates.map((candidate) => [...data.reviews].reverse().find((review) => review.candidate === candidate.id && review.response))
    .filter((review): review is Review => !!review?.response?.issues.length).reverse()
  reviewed.sort((a, b) => Number(b.candidate === data.selected_candidate) - Number(a.candidate === data.selected_candidate))
  const objections = reviewed[0]?.response?.issues.length || 0
  const views: SkillViews = {
    // The harness's report is under Result, opened when an old link asked for the Report tab (tab=report).
    result: { content: <>
      {/* The solver's question, once: here, two lines of it until asked for the whole. */}
      {asking && <Request goal={asking.question} label={`The ${asking.role} asks`} more="Read all of it" />}
      {unfinished && <WorkerAbout mode="prove" working progress={data.legacy ? null : attemptProgress(data)}
        live={data.running && data.live && <LiveCall id={data.id} role={data.live.role} file={data.live.file} request={data.calls.find((call) => call.stream === data.live!.file)?.request} ours={ours} />} />}
      {data.legacy ? <LegacyWork data={data} /> : <ProofResult data={data} ours={ours} onArtifact={setArtifact} onSteps={() => onView('steps')} />}
      {(data.legacy || data.calls.length > 0) && <ReportCollapse id={data.id} tick={tick} open={tab === 'report'} />}
      {!unfinished && <WorkerAbout mode="prove" working={false} progress={data.legacy ? null : attemptProgress(data)} />}
    </> },
    steps: data.legacy || !list.length ? null : { count: list.length, content: <div className="sk-steps">
      {list.map((attempt, i) => <AttemptStep key={attempt.index} attempt={attempt} data={data} open={i === 0} onArtifact={setArtifact} />)}
      {data.selection_history.length > 1 && <p className="muted small">
        Selection: {data.selection_history.map((entry) => `${answerOf(data, entry.selected)} (${SELECTIONS[entry.reason] || entry.reason})`).join(' → ')}.
        The first answer is always kept.</p>}
    </div> },
    checks: reviewed.length ? { count: objections || undefined, content: <>{reviewed.map((review) => <ReviewEntry key={review.id} review={review} data={data} />)}</> } : null,
    sources: data.sources.length ? { count: data.sources.length, content: <ProofSources id={id} goal={data.goal} original={original} /> } : null,
    details: { content: <ProofDetails data={data} original={original} queued={queued} extendable={extendable} step={step} onArtifact={setArtifact} /> },
  }
  return (
    <JobFrame embedded={embedded} after={artifact && <ArtifactViewer job="proof" id={id} name={artifact} onClose={() => setArtifact(null)} />}>
      <SkillTab variant={ours ? 'running' : look.variant} sentence={sentence} action={action}
        progress={data.legacy ? undefined : { label: 'Attempt', used: data.budget.rounds.used, limit: data.budget.rounds.limit, running: data.running }}
        seconds={seconds} views={views} view={viewOf(tab, LEGACY)} onView={onView}
        notes={<>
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

/** The selected answer, saved as proof.md: built here from the text the page already has. */
function DownloadAnswer({ text }: { text: string }) {
  const url = useMemo(() => URL.createObjectURL(new Blob([text], { type: 'text/markdown' })), [text])
  useEffect(() => () => URL.revokeObjectURL(url), [url])
  return <a className="btn" href={url} download="proof.md" title="The selected answer, as proof.md">Download</a>
}

/** Result: the selected answer and its verdict; before one exists, where the work stands and the unfinished piece. */
function ProofResult({ data, ours, onArtifact, onSteps }: { data: ProofDetail; ours: boolean; onArtifact: (name: string) => void; onSteps: () => void }) {
  const selected = data.candidates.find((candidate) => candidate.id === data.selected_candidate)
  if (selected && data.answer !== null) return <>
    <SelectedAnswer data={data} candidate={selected} />
  </>
  if (selected) return <p className="warning-note">The saved file of the selected answer {selected.id} no longer matches its recorded digest, so it is not shown.</p>
  const last = [...data.candidates].sort((a, b) => b.attempt - a.attempt)[0]
  // The head already says how the work stands (working on attempt N, paused): Result says only what there is to read.
  const live = ours || data.running
  if (live || proofResumable(data.status, data.version)) return <>
    <p className="result-state">{last
      ? <>No finished proof yet; attempt {last.attempt} left an unfinished answer: <button type="button" className="link-btn" onClick={() => onArtifact(last.artifact)}>read it</button>.</>
      : <>No answer written yet{data.calls.length ? <>: <button type="button" className="link-btn" onClick={onSteps}>see the steps</button>.</> : '.'}</>}</p>
    <Request goal={data.goal} label="What was asked" more="Show the whole request" />
  </>
  return <>
    <h2 className="sk-title">No finished proof yet</h2>
    <p className="sk-text">{data.stop_reason || 'The work stopped before a written answer.'}</p>
    {last && <Piece variant={candidateLook(last).variant} name="Unfinished answer" line={'From attempt ' + last.attempt}>
      <button type="button" className="link-btn" onClick={() => onArtifact(last.artifact)}>Read what is written</button></Piece>}
    <Request goal={data.goal} label="What was asked" more="Show the whole request" />
  </>
}

/** The request, two lines of it until asked for the whole. */
export function Request({ goal, label, more }: { goal: string; label: string; more: string }) {
  const [open, setOpen] = useState(false)
  return <section>
    <p className="sk-label"><span>{label}</span>{goal.length > 160 && <button type="button" className="link-btn" onClick={() => setOpen(!open)}>{open ? 'Show less' : more}</button>}</p>
    <div className={'sk-request' + (open ? ' sk-request-open' : '')}><Markdown mathProse>{goal}</Markdown></div>
  </section>
}

/** A line of Steps: the attempt, what came of it, its time; opened, its answer, its review and its model calls. */
/** Where an attempt stands: what it is (an initial solve, a repair of an answer), its square and its line. */
function attemptState({ written, candidate, reviews, pending }: Attempt, data: ProofDetail) {
  // The attempt is what its first answer was (an initial solve, a repair); its continuations are part of it.
  const first = written[0]
  const kind = first?.kind || pending?.kind || 'initial'
  const parent = kind === 'retry' ? null : first ? first.parent : pending?.parent
  // A finished job keeps its last pending step on record; only live or resumable work is current.
  const current = !!pending && (pending.phase === 'solve' || pending.phase === 'review') && (data.running || proofResumable(data.status, data.version))
  const review = [...reviews].reverse().find((item) => item.response)
  const issues = review?.response?.issues.length || 0
  const variant: Variant = current ? (data.running ? 'running' : 'paused') : candidate ? candidateLook(candidate).variant : 'ready'
  const line = current ? (data.running ? (pending!.phase === 'review' ? 'Being reviewed' : 'Writing its answer') : `Stopped in the ${(PHASES[pending!.phase] || pending!.phase).toLowerCase()} phase`)
    : review ? (review.response!.verdict === 'no_issue_found' ? 'The reviewer found no blocking issue' : plural(issues, 'objection') + ' from the reviewer')
    : candidate ? candidateLook(candidate).label : ''
  return { kind, parent, current, variant, line }
}

/** Result's list of the attempts, the one under way marked: where the proof stands. */
function attemptProgress(data: ProofDetail): Progress {
  return { label: 'Its attempts', stages: attempts(data).map((attempt) => {
    const { kind, parent, variant, line } = attemptState(attempt, data)
    return { variant, line, title: <><strong>Attempt {attempt.index}</strong>, {KINDS[kind] || kind}{parent ? ` of ${answerOf(data, parent)}` : ''}</> }
  }) }
}

function AttemptStep({ attempt, data, open, onArtifact }: { attempt: Attempt; data: ProofDetail; open: boolean; onArtifact: (name: string) => void }) {
  const { index, written, reviews, calls, pending } = attempt
  const { kind, parent, current, variant, line } = attemptState(attempt, data)
  const seconds = calls.reduce((sum, call) => sum + (call.seconds || 0), 0)
  return <StepRow variant={variant} open={open} time={seconds >= 1 ? duration(seconds) : undefined} line={line}
    title={<><strong>Attempt {index}</strong>, {KINDS[kind] || kind}{parent ? ` of ${answerOf(data, parent)}` : ''}</>}>
    {kind === 'retry' && <p className="muted small">The saved work did not fit a useful continuation, so the original problem was solved afresh.</p>}
    {(kind === 'continue' || pending?.kind === 'continue') && pending?.notes_chars_total !== undefined && pending.index === index && (
      <p className="muted small">Continues from the written text and {count(pending.notes_chars_kept || 0)} of {count(pending.notes_chars_total)} characters of saved notes.</p>
    )}
    {written.map((item) => <CandidateEntry key={item.id} id={data.id} candidate={item} calls={calls}
      selected={item.id === data.selected_candidate} onArtifact={onArtifact} />)}
    {reviews.map((item) => <ReviewEntry key={item.id} review={item} data={data} />)}
    {current && !data.running && <p className="muted small">Resuming continues from its last saved checkpoint; saved calls are not repeated.</p>}
    {calls.length > 0 && <Collapse summary={plural(calls.length, 'model call')}><CallList calls={calls} onArtifact={onArtifact} /></Collapse>}
  </StepRow>
}

/** Details: what it cost (figures), how it ran, what was asked, and every file of the run. */
function ProofDetails({ data, original, queued, extendable, step, onArtifact }: { data: ProofDetail; original: string; queued: boolean; extendable: boolean; step: number; onArtifact: (name: string) => void }) {
  const [files, setFiles] = useState(false)
  const settings = data.settings
  return <>
    <div className="sk-figures"><SkillStats job={data.id} mode="prove" bare /></div>
    <dl className="sk-kv">
      {!data.legacy && <><dt>Effort</dt><dd>Up to {plural(data.budget.rounds.limit ?? 0, 'attempt')}, each reviewed</dd></>}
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
  </>
}

// The model often closes its proof with its own end mark; the page then adds none.
const ENDS_WITH_QED = /(?:∎|□|■|◻|\\(?:qed|qedhere|blacksquare|square|Box)|\\end\{proof\})[\s$.\\\])]*$/

export function SelectedAnswer({ data, candidate }: { data: ProofDetail; candidate: Candidate }) {
  const clean = candidate.review_status === 'no_issue_found'
  const look = candidateLook(candidate)
  const review = [...data.reviews].reverse().find((item) => item.candidate === candidate.id && item.response)
  const title = clean ? 'Answer accepted by the review'
    : candidate.review_status === 'issues_found' ? 'Selected answer, with open objections'
    : candidate.review_status === 'uncertain' ? 'Selected answer, review uncertain'
    : candidate.review_status === 'review_unavailable' ? 'Selected answer, no usable review'
    : !candidate.transport_complete ? 'Selected answer, unfinished' : 'Selected answer, not reviewed yet'
  return (
    <section className="entry candidate">
      <span className="in-margin"><Square variant={clean ? 'complete' : look.variant} size={18} label={look.label} /></span>
      <div>
        <h2 className="candidate-title">{title}</h2>
        <p className="caveat">
          {clean
            ? 'A fresh review by the same model found no blocking mathematical issue. Nonblocking notes may remain in the review. This is a model judgement, not a proof certificate.'
            : candidate.review_status === 'unreviewed'
              ? 'This is the answer the harness exports as proof.md. It has not been reviewed yet.'
              : 'This is the answer the harness exports as proof.md. It has not passed a review: Steps and Checks show what the reviewer said.'}
          {' '}It comes from the {KINDS[candidate.kind] || candidate.kind} in attempt {candidate.attempt}.
        </p>
        <Markdown className="candidate-text">{data.answer || ''}</Markdown>
        {clean && !ENDS_WITH_QED.test(data.answer || '') && <p className="tombstone" aria-hidden="true">∎</p>}
        {clean && review?.response?.explanation && (
          <Collapse summary="Why the reviewer accepted it"><Markdown>{review.response.explanation}</Markdown></Collapse>
        )}
      </div>
    </section>
  )
}

function CandidateEntry({ id, candidate, calls, selected, onArtifact }: {
  id: string; candidate: Candidate; calls: Call[]; selected: boolean; onArtifact: (name: string) => void
}) {
  const [open, setOpen] = useState(false)
  const call = calls.find((item) => item.key === candidate.call)
  const stream = useLiveStream('proof', id, open && call ? call.stream : null)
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
        {open && call && <Prompt job="proof" id={id} name={call.request} />}
        {open && call && <StreamBody stream={stream} role="solver" />}
        <p className="small">
          <button type="button" className="link-btn" onClick={() => onArtifact(candidate.artifact)}>Open the saved answer</button>
          {call && <> or the <button type="button" className="link-btn" onClick={() => onArtifact(call.request)}>request the solver received</button></>}
        </p>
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
  const clean = review.response?.verdict === 'no_issue_found'
  const earlier = data.reviews.filter((item) => item.candidate === review.candidate)
  const nth = earlier.length > 1 ? ['First', 'Second', 'Third', 'Fourth'][earlier.indexOf(review)] : ''
  const name = answerOf(data, review.candidate)
  return (
    <div className={'audit' + (clean ? ' audit-complete' : '')}>
      <p className="detail-label">{nth ? `${nth} review of ${name}` : `Review of ${name}`}</p>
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

function LiveCall({ id, role, file, request, ours }: { id: string; role: string; file: string; request?: string; ours: boolean }) {
  const stream = useLiveStream('proof', id, file)
  const app = useApp()
  return (
    <div className="live" id="live" aria-live="off">
      <p className="live-head"><Square variant="running" size={14} /> {ROLES[role]?.active || role}</p>
      {ours && <ActivityLog items={taskForJob(app.snapshot, 'proof', id)?.activity || []} />}
      <Prompt job="proof" id={id} name={request} />
      <StreamBody stream={stream} role={role} live />
    </div>
  )
}

function CallList({ calls, onArtifact }: { calls: Call[]; onArtifact: (name: string) => void }) {
  return (
    <div className="calls-wrap">
      <table className="calls">
        <thead><tr><th>Role</th><th>Result</th><th>Input</th><th>Output</th><th>Time</th><th /></tr></thead>
        <tbody>
          {calls.map((call) => (
            <tr key={call.stream}>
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
      <p className="muted small">Its rounds, claims and objections are in the harness's report below, and every saved request and answer is under Details.</p>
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
