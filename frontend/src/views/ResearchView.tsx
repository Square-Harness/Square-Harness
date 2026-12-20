// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useCallback, useMemo, useState, type ReactElement } from 'react'
import { api, LIST_PIPELINE, REVIEW_PIPELINE, type Evidence, type ResearchDetail, type ReviewCoverage } from '../api'
import { SkillStats, useLiveSeconds } from '../components/AgentGroup'
import { Collapse, ErrorNote, Loading, SourceLines, WorkProgressNote, useLoad } from '../components/common'
import { ResumeMore } from '../components/JobActions'
import { SkillTab, viewOf, type Progress, type SkillViews, type ViewId, WorkerAbout } from '../components/SkillTab'
import { Inline, Markdown } from '../components/Markdown'
import { researchLook, researchResumable, Square, type Variant } from '../components/Square'
import { ago, count, firstLine, plural } from '../format'
import { go, useRouteValue } from '../router'
import { activeTasks, taskForJob } from '../concurrency'
import { useApp, useTick } from '../store'
import { Files, Request } from './ProofView'
import { ActivityLog, ArtifactViewer, BusyNote, JobErrors, JobFrame, JobLoading, jobSentence, PauseStop, Prompt, ResumeButton, RunningFor, StreamBody, roleInfo, toolLine, useChatHint, useJobControl, useLiveStream, type Embedded } from './shared'
import { FIXED_VARIANTS, READINGS_PIPELINE, PIPELINE_STEPS, VARIANT_CAVEATS, VARIANT_NAMES, VARIANT_STEP_NAMES, VARIANT_STEPS, VERDICTS, resumeAdditionalSeconds } from '../review'
import { workerName } from '../modeCalls'

const STEPS = ['plan', 'investigate', 'draft', 'review', 'revise', 'done']
// Earlier reviews followed fixed stages. New surveys show their actual calls in order.
const REVIEW_STEPS = ['scope', 'search', 'screen', 'expand', 'rank', 'read', 'outline', 'write', 'check', 'assemble', 'done']
// Older literature jobs built a reading list: code searched and followed citations, the model screened and organised.
const LIST_STEPS = ['scope', 'sweep', 'graph', 'screen', 'organise', 'annotate', 'write', 'done']
const STEP_NAMES: Record<string, string> = {
  plan: 'Plan', investigate: 'Investigate', draft: 'Draft', review: 'Review', revise: 'Revise', done: 'Done',
  scope: 'Scope', sweep: 'Search', graph: 'Citations', screen: 'Screen', organise: 'Organise', annotate: 'Annotate', write: 'Write',
  search: 'Search', expand: 'Citations', rank: 'Select', read: 'Read', outline: 'Outline', check: 'Check', assemble: 'Bibliography',
}
// Coverage names the sources by key; show them as they write themselves.
const SOURCE_NAMES: Record<string, string> = {
  read_work: 'paper reads', open_url: 'web pages', search_web: 'web searches', find_quotes: 'citation searches',
  lookup_identifier: 'identifier lookups', read_page: 'page reads', search_page: 'page searches', read_references: 'reference lists',
  zbmath: 'zbMATH', arxiv: 'arXiv', crossref: 'Crossref', s2: 'Semantic Scholar', semantic_scholar: 'Semantic Scholar', semanticscholar: 'Semantic Scholar',
}
type Sources = { id: string; path: string; sha256: string; content: string }[]

// The sections of the earlier page, as the views that now hold them (old links keep working).
const LEGACY: Record<string, ViewId> = { report: 'result', notes: 'steps', checks: 'checks', review: 'checks', evidence: 'sources', sources: 'sources', files: 'details' }

export function ResearchView({ id, tab, embedded }: { id: string; tab: string | null; embedded?: Embedded }) {
  const tick = useTick(id)
  // The conversation the page is shown in, as a notebook tab: it need not name itself.
  const shownIn = useRouteValue((route) => embedded ? route.id : null)
  const hint = useChatHint(shownIn)
  const { data, error } = useLoad(() => api.research(id, hint), [id, tick, hint])
  const sources = useLoad(() => api.researchSources(id), [id, tick])
  const [artifact, setArtifact] = useState<string | null>(null)
  const [cite, setCite] = useState<string | null>(null)
  const seconds = useLiveSeconds(data)
  const control = useJobControl('research', id, data)
  const { task, ours, owner, busy, queued, act } = control
  const onView = useCallback((next: ViewId) => {
    const value = next === 'result' ? null : next
    if (embedded) embedded.onTab(value); else go(data?.kind || 'literature', id, value)
  }, [embedded, data?.kind, id])
  const openCite = useCallback((ref: string) => { setCite(ref); onView('checks') }, [onView])
  // Kept while the data is the same: a new set would render the whole report again (its Markdown is memoized), which
  // for a long review is a third of a second on every render of this page.
  const flagged = useMemo(() => data ? flaggedCitations(data) : new Set<string>(), [data])

  if (!data) return <JobLoading error={error} />
  const issues = [...new Set([...data.citation_issues, ...data.review_context_issues, ...data.warnings])]
  const look = researchLook(data.status, data.running, data.kind)
  // Running or paused: Result keeps what it does and where it stands open; folded once the work has ended.
  const unfinished = data.running || look.variant === 'paused'
  const exhausted = data.status === 'budget_exhausted'
  const additionalSeconds = exhausted ? 0 : resumeAdditionalSeconds(data.budget.seconds)
  const additionalMinutes = additionalSeconds / 60
  const extensionLabel = Number.isInteger(additionalMinutes) ? additionalMinutes : additionalMinutes.toFixed(1)
  const standalone = data.progress?.resumable ?? researchResumable(data.status)
  // A job a conversation owns resumes with its conversation (Resume all), or continues once its run has ended.
  const resumable = control.resumable(standalone)
  const canExtend = [data.budget.tokens, data.budget.input_tokens, data.budget.seconds].some(b => b.limit != null)
  const extendable = !ours && !data.running && canExtend && (standalone || exhausted) && data.kind !== 'style'
  const extension = extendable && <ResumeMore kind="research" id={data.id} disabled={queued} run={data.run}
    usage={{ ...data.budget, exhausted: data.budget_resource, serverInputLimit: data.server_input_limit }} />
  const kindName = data.variant ? VARIANT_NAMES[data.variant] : data.kind === 'referee' ? workerName('referee') : data.pipeline === REVIEW_PIPELINE ? workerName('literature') : data.pipeline ? 'Reading list' : 'Literature report'
  const reason = { input_tokens: 'Input limit reached', tokens: 'Output limit reached', seconds: 'Working time used up' }
  const sentence = jobSentence(control, 'Working', resumable && look.variant === 'paused',
    data.budget_resource ? reason[data.budget_resource] : look.label)
  const partialReview = !['complete', 'reviewed'].includes(data.status)
  const download = data.outputs?.review ? <a className="btn" href={api.reviewMarkdownUrl(data.id)} download>{partialReview ? 'Download partial review (.md)' : 'Download review (.md)'}</a>
    : data.outputs?.bib ? <a className="btn" href={api.researchBibDownloadUrl(data.id)} download>BibTeX (.bib)</a> : null
  const action = ours ? <PauseStop control={control} />
    : exhausted && extension ? extension
    : resumable ? control.run ? <ResumeButton queued={queued} busy={busy} onResume={() => control.resume(() => api.resumeResearch(data.id, true))}
        what="work" label={control.resumeLabel} conversation={control.run.chat_title} />
      : <ResumeButton queued={queued} busy={busy} onResume={() => act(api.resumeResearch(data.id, true, additionalSeconds))}
        alone={!!shownIn} what="work" name={kindName.toLowerCase()} extra={additionalSeconds ? ` (+${extensionLabel} min)` : ''} />
    : download
  const evidence = data.review_evidence_count ?? data.evidence.length
  // The worker whose page this is: a review's kind is a worker of its own (Proof Check, Typo Check).
  const worker = data.kind === 'referee' ? { quick: 'quick_review', typos: 'typo_check', explain: 'explain' }[data.variant as string] || 'referee' : data.kind
  const views: SkillViews = {
    result: { content: <>
      {unfinished && <WorkerAbout mode={worker} working progress={researchProgress(data)}
        live={data.running && data.pipeline !== READINGS_PIPELINE && data.live && <LiveResearch id={data.id} role={data.live.role} file={data.live.file} request={data.calls.find((call) => call.stream === data.live!.file)?.request} pipeline={data.pipeline} owner={data.owner_task} />} />}
      <Report data={data} flagged={flagged} issues={issues} onCite={openCite} onChecks={() => onView('checks')} headDownload={!ours && !resumable && !!download} live={false} />
      {!unfinished && <WorkerAbout mode={worker} working={false} progress={researchProgress(data)} />}
    </> },
    steps: data.variant ? null : { content: data.survey ? <SurveySteps data={data} onArtifact={setArtifact} />
      : <><Workflow data={data} /><Notes data={data} /></> },
    checks: issues.length || data.review || cite ? { count: issues.length || undefined, content: <>
      <div className="ledger-tab"><Checks data={data} sources={sources.data?.sources || null} issues={issues} cite={cite} onCite={setCite} /></div>
      {data.review && <Collapse summary="Model review"><Markdown>{data.review}</Markdown></Collapse>}
    </> } : null,
    sources: data.sources.length || evidence ? { count: (data.sources.length + evidence) || undefined, content: <>
      {data.sources.length > 0 && (sources.error ? <><ErrorNote>{sources.error}</ErrorNote><button type="button" className="btn" onClick={sources.reload}>Retry loading sources</button></>
        : <SourcesTab data={data} sources={sources.data?.sources || null} />)}
      {evidence > 0 && <section><h3 className="section-title">Evidence</h3>
        {data.pipeline === REVIEW_PIPELINE ? <ReviewEvidenceList key={data.id} data={data} /> : <EvidenceList evidence={data.evidence} />}</section>}
    </> } : null,
    details: { content: <ResearchDetails data={data} kindName={kindName} extension={exhausted ? false : extension} onArtifact={setArtifact} /> },
  }
  return (
    <JobFrame embedded={embedded}
      after={artifact && <ArtifactViewer job="research" id={id} name={artifact} pipeline={data.pipeline} onClose={() => setArtifact(null)} />}>
      <SkillTab variant={ours ? 'running' : look.variant} sentence={sentence} action={action}
        // A review counts no rounds (its count is of model calls); a pipeline's are model calls, as Details names them.
        progress={!data.variant && data.budget.rounds.limit ? { label: data.pipeline ? 'Model call' : 'Round', used: data.budget.rounds.used, limit: data.budget.rounds.limit, running: data.running } : undefined}
        seconds={seconds} views={views} view={viewOf(tab, LEGACY)} onView={onView}
        notes={<>
          {data.running && <WorkProgressNote progress={data.progress} status={data.status} running={data.running} pipeline={data.pipeline} taskId={task?.id} />}
          {data.running && <RunningFor owner={owner} shownIn={shownIn} title={control.run?.chat_title} />}
          {data.running && !ours && !owner && <p className="muted small">Running in another process, such as a terminal.</p>}
          {!ours && busy && resumable && !queued && <BusyNote queue />}
          <JobErrors action={control.actionError} refresh={error} />
        </>} />
    </JobFrame>
  )
}

export function flaggedCitations(data: ResearchDetail): Set<string> {
  const refs = new Set<string>()
  for (const issue of [...data.citation_issues, ...data.review_context_issues]) {
    const match = issue.match(/\[([^\]]+)\]/)
    if (match) refs.add(match[1])
  }
  return refs
}

function SurveySteps({ data, onArtifact }: { data: ResearchDetail; onArtifact: (name: string) => void }) {
  if (!data.calls.length && !data.evidence.length) return <p className="empty-note">No research calls recorded yet.</p>
  const saved = new Set(data.artifacts.map(file => file.name))
  return <div className="notes">
    {!!data.calls.length && <section>
      <h3 className="section-title">{plural(data.calls.length, 'model call')}</h3>
      <div className="calls-wrap">
        <table className="calls">
          <thead><tr><th>Call</th><th>Status</th><th>Saved work</th></tr></thead>
          <tbody>{data.calls.map((call, index) => (
            <tr key={call.stream}>
              <td>{index + 1}. {roleInfo(call.role, data.pipeline)?.name || call.role}</td>
              <td>{call.status === 'running' && !data.running ? 'interrupted' : call.status}</td>
              <td className="call-links">
                {saved.has(call.request) && <button type="button" className="link-btn" onClick={() => onArtifact(call.request)}>Request</button>}
                {saved.has(call.stream) && <button type="button" className="link-btn" onClick={() => onArtifact(call.stream)}>Output</button>}
              </td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    </section>}
    {!!data.evidence.length && <section>
      <h3 className="section-title">{plural(data.evidence.length, 'tool call')}</h3>
      <ol className="tool-list">{data.evidence.map(item => (
        <li key={item.id} className="tool-line">
          {saved.has(item.artifact) ? <button type="button" className="link-btn" title="Open the saved tool result" onClick={() => onArtifact(item.artifact)}>{item.id}</button> : item.id}
          {' '}{toolLine({ function: { name: item.tool, arguments: item.arguments } })}
        </li>
      ))}</ol>
    </section>}
  </div>
}

/** The workflow's phases, each with its state and its name: done, in progress (or paused), to come. */
function phases(data: ResearchDetail) {
  const steps = data.variant ? (data.pipeline && PIPELINE_STEPS[data.pipeline]) || VARIANT_STEPS[data.variant] : data.pipeline === REVIEW_PIPELINE ? REVIEW_STEPS : data.pipeline ? LIST_STEPS : STEPS
  const names = data.variant ? VARIANT_STEP_NAMES : STEP_NAMES
  const current = steps.indexOf(data.phase === 'plan' && data.pipeline && !data.variant ? 'scope' : data.phase)
  return steps.map((step, index) => {
    const variant: Variant = index < current || data.phase === 'done' ? 'complete' : index === current ? (data.running ? 'running' : 'paused') : 'ready'
    return { step, variant, name: data.pipeline === READINGS_PIPELINE && step === 'plan' ? 'Prepare' : data.variant === 'explain' && step === 'check' ? 'Accuracy' : names[step] }
  })
}

/** The workflow's phases, each with its square. */
function Workflow({ data }: { data: ResearchDetail }) {
  return <ol className="phases phases-wide" aria-label="Workflow">
    {phases(data).map(({ step, variant, name }) => <li key={step} className={'phase phase-' + variant}><Square variant={variant} size={10} />{name}</li>)}
  </ol>
}

/** Result's list of where the work stands, the stage under way marked: a review's independent readings and the
 * final reading that checks them (the readings run side by side, so they are counted, not named), or the phases. */
function researchProgress(data: ResearchDetail): Progress {
  const at = (variant: Variant) => variant === 'running' ? 'Now' : undefined
  const progress = data.progress
  if (data.pipeline === READINGS_PIPELINE && progress && progress.total > 1) {
    const going: Variant = data.running ? 'running' : 'paused'
    const reading = data.phase === 'review' || data.phase === 'done'
    const readings = progress.total - 1
    const done = Math.min(progress.completed, readings)
    const final: Variant = data.phase === 'done' || progress.completed > readings ? 'complete' : reading && done === readings ? going : 'ready'
    const stages = [
      { title: 'Prepare the manuscript', variant: (reading ? 'complete' : going) as Variant },
      ...Array.from({ length: readings }, (_, index) => {
        const variant: Variant = index < done ? 'complete' : reading ? going : 'ready'
        return { title: `Reading ${index + 1}`, variant }
      }),
      { title: 'Final reading: both checked against the paper', variant: final },
    ]
    return { label: 'Its stages', stages: stages.map((stage) => ({ ...stage, line: at(stage.variant) })) }
  }
  return { label: 'Its stages', stages: phases(data).filter(({ step }) => step !== 'done').map(({ variant, name }) => ({ variant, title: name, line: at(variant) })) }
}

/** Details: what it cost, how it ran, what was asked, and every file of the run. */
function ResearchDetails({ data, kindName, extension, onArtifact }: { data: ResearchDetail; kindName: string; extension: ReactElement | false; onArtifact: (name: string) => void }) {
  const [files, setFiles] = useState(false)
  return <>
    <div className="sk-figures"><SkillStats job={data.id} mode={data.kind} bare /></div>
    <dl className="sk-kv">
      <dt>Kind</dt><dd>{kindName}</dd>
      {data.level && !(data.variant && FIXED_VARIANTS.includes(data.variant)) && <><dt>Effort</dt><dd>{data.level === 'poincare' ? 'Poincaré' : data.level === 'xhigh' ? 'Extra high' : data.level.charAt(0).toUpperCase() + data.level.slice(1)}</dd></>}
      {data.unit && <><dt>Unit</dt><dd>{data.unit}</dd></>}
      {data.sources.length > 0 && <><dt>Files given</dt><dd>{data.sources.map((source) => source.path === 'pasted-text.md' ? 'pasted text' : source.path).join(', ')}</dd></>}
      <dt>Started</dt><dd>{ago(data.created_at)}</dd>
      {data.stop_reason && !data.running && <><dt>Stopped</dt><dd>{data.stop_reason}</dd></>}
      {data.coverage?.candidates !== undefined && <><dt>Coverage</dt><dd>{coverageText(data.coverage, data.survey)}</dd></>}
      {data.pipeline !== REVIEW_PIPELINE && !!data.budget.chars.limit && (!data.variant || data.variant === 'journal' || data.variant === 'review') &&
        <><dt>Evidence read</dt><dd>{count(data.budget.chars.used)} of {count(data.budget.chars.limit)} characters</dd></>}
    </dl>
    <Request goal={data.goal} label="The request" more="Show all of it" />
    <div className="sk-acts">
      {extension}
      {data.artifacts.length > 0 && <button type="button" className="btn" aria-expanded={files} onClick={() => setFiles(!files)}>All files of this run ({data.artifacts.length})</button>}
    </div>
    {files && <Files names={data.artifacts} onOpen={onArtifact} />}
  </>
}

function reviewCaveat(data: ResearchDetail) {
  if (data.survey && !data.references?.length && data.phase === 'done') return 'No papers are cited in this result. See Steps for the research calls.'
  return data.survey ? 'The bibliography uses retrieved records. Check the mathematical claims against the cited papers.'
    : 'Every reference comes from a returned bibliographic record. Statements of results come from abstracts and, where marked, from full texts; this is a model-written survey to check against the papers.'
}

export function Report({ data, flagged, issues, onCite, onChecks, headDownload = false, live = true }: {
  data: ResearchDetail; flagged: Set<string>; issues: string[]; onCite: (ref: string) => void
  /** Show what is being written now, above the report (the page's Result shows it under So far instead). */
  live?: boolean
  /** Open the Checks view, where every gap is listed. */
  onChecks?: () => void
  /** The head already offers the review's download: Result offers only the others. */
  headDownload?: boolean
}) {
  // The saved partial report identifies interrupted work even when the agent streamed some prose.
  const readings = data.pipeline === READINGS_PIPELINE
  const report = readings ? (data.running ? data.draft : data.report || data.draft) : data.draft || data.report
  const partial = !['complete', 'reviewed'].includes(data.status)
  const gaps = issues.length === 1 ? 'One gap' : issues.length + ' gaps'
  // The result first: one line on what is missing (the list itself is in Checks), the downloads, the text; the caveat
  // on how it was made after it.
  const state = issues.length > 0 ? <p className="result-state">
    {data.variant ? `${issues.length === 1 ? 'One note' : issues.length + ' notes'} from the controller` : `${gaps} in this ${partial && !data.running ? 'partial ' : ''}result`}
    {onChecks ? <>: <button type="button" className="link-btn" onClick={onChecks}>see Checks</button>.</> : ', listed in Checks.'}</p> : null
  const caveat = report && !readings ? <p className="caveat">{data.pipeline === 'review-v1' ? 'This earlier review assessed the presentation and gave an overview of the manuscript. Its workflow did not check the proofs.' : data.variant ? VARIANT_CAVEATS[data.variant] : data.pipeline === REVIEW_PIPELINE
    ? reviewCaveat(data)
    : data.pipeline
    ? 'Every entry is a record returned by Crossref, arXiv, zbMATH or Semantic Scholar, with its identifier as returned. The model chose, grouped and annotated them from titles and abstracts.'
    : 'Model draft. Citations link to the passages the harness recorded; red ones cite lines that were never read.'}</p> : null
  const reviewDownload = data.outputs?.review && !headDownload
  const bibDownload = data.outputs?.bib && (data.outputs.review || !headDownload)
  return (
    <div className={data.pipeline === REVIEW_PIPELINE ? 'report literature-review' : 'report'}>
      {live && !readings && data.running && data.live && <LiveResearch id={data.id} role={data.live.role} file={data.live.file} request={data.calls.find((call) => call.stream === data.live!.file)?.request} pipeline={data.pipeline} owner={data.owner_task} />}
      {state}
      {data.variant === 'quick' && data.verdict && VERDICTS[data.verdict] && (
        <p className={'verdict verdict-' + VERDICTS[data.verdict].variant}>
          <Square variant={VERDICTS[data.verdict].variant} size={20} /> {VERDICTS[data.verdict].label}
        </p>
      )}
      {report ? (
        <>
          {(reviewDownload || bibDownload) && (
            <div className="outputs">
              {reviewDownload && <a className="btn btn-small btn-primary" href={api.reviewMarkdownUrl(data.id)} download>{partial ? 'Download partial review (.md)' : 'Download review (.md)'}</a>}
              {bibDownload && <a className={'btn btn-small' + (reviewDownload ? '' : ' btn-primary')} href={data.outputs!.review ? api.reviewBibtexUrl(data.id) : api.researchBibDownloadUrl(data.id)} download>BibTeX (.bib)</a>}
            </div>
          )}
          {data.preliminary && <p role="status" className="notice">{data.preliminary}</p>}
          <Markdown className="report-text" onCite={onCite} flagged={flagged} ticks={data.variant === 'typos'}>{report}</Markdown>
          {caveat}
        </>
      ) : data.survey ? (
        <p className="empty-note">{data.running ? 'The review will appear here when the research and checks finish.' : 'No review was saved. See Steps for the research calls.'}</p>
      ) : (
        <p className="empty-note">No draft yet. {readings ? (data.running ? 'The readers are examining the manuscript.' : '') : data.running
          ? (data.pipeline === REVIEW_PIPELINE ? 'The review is written once the key papers are read and the sections planned.' : data.pipeline ? 'The list is written once the candidates are screened and organised.' : 'The draft follows the investigation.')
          : data.variant ? '' : 'The plan and working notes are under Steps.'}</p>
      )}
    </div>
  )
}

/** One line on what a literature review searched and kept, and which sources failed. */
function coverageText(coverage: ReviewCoverage, survey = false) {
  const kept = survey ? `${plural(coverage.candidates, 'candidate record')}, ${count(coverage.cited)} cited. Passages consulted in ${plural(coverage.full_text, 'paper')}.`
    : `${count(coverage.candidates ?? 0)} candidate records, ${count(coverage.screened ?? 0)} screened, ${count(coverage.selected ?? 0)} selected, ${count(coverage.cited ?? 0)} cited, ${count(coverage.full_text ?? 0)} with full-text passages consulted.`
  const failed = Object.entries(coverage.sources || {})
    .filter(([, source]) => source.answered < source.asked || source.errors?.length)
    .map(([key, source]) => `${SOURCE_NAMES[key.toLowerCase()] || key} (${source.answered < source.asked
      ? `${count(source.asked - source.answered)} of ${count(source.asked)} queries unanswered`
      : source.errors.length === 1 ? 'one error' : `${count(source.errors.length)} errors`})`)
  return failed.length ? `${kept} Requests failed for ${failed.join(', ')}.` : kept
}

function LiveResearch({ id, role, file, request, pipeline, owner }: { id: string; role: string; file: string; request?: string; pipeline?: string | null; owner?: ResearchDetail['owner_task'] }) {
  const stream = useLiveStream('research', id, file)
  const app = useApp()
  const task = taskForJob(app.snapshot, 'research', id)?.task || owner
  const ours = !!task
  return (
    <div className="live" id="live">
      <p className="live-head"><Square variant="running" size={14} /> {role === 'scope' && pipeline === LIST_PIPELINE ? 'Defining the scope of the reading list' : roleInfo(role, pipeline)?.active || role}</p>
      {ours && <ActivityLog items={activeTasks(app.snapshot).find((entry) => entry.task.id === task?.id)?.activity || []} />}
      <Prompt job="research" id={id} name={request} />
      <StreamBody stream={stream} role={role} pipeline={pipeline} live />
    </div>
  )
}

function Checks({ data, sources, issues, cite, onCite }: {
  data: ResearchDetail; sources: Sources | null; issues: string[]; cite: string | null; onCite: (ref: string | null) => void
}) {
  return (
    <div className="ledger">
      {cite && <Passage refText={cite} data={data} sources={sources} onClose={() => onCite(null)} />}
      {(data.pipeline !== READINGS_PIPELINE || issues.length > 0) && <section className="aside-section">
        <h3 className="aside-title">{data.survey ? 'Review checks' : 'Citation checks'}</h3>
        {issues.length ? (
          <ul className="issue-list">{issues.map((issue) => <li key={issue}><Inline>{issue}</Inline></li>)}</ul>
        ) : (
          <p className="muted small">{data.pipeline === REVIEW_PIPELINE ? reviewCaveat(data)
            : data.pipeline === LIST_PIPELINE ? 'Entries are checked against returned bibliographic records. This does not verify their mathematical claims or full text.' : data.draft ? 'No invalid source locators were detected. This checks locations, not mathematical correctness.' : 'Checks run when the draft is written.'}</p>
        )}
      </section>}
      {data.sources.length > 0 && (
        <section className="aside-section">
        <h3 className="aside-title">Source reading</h3>
        <p className="muted small">Lines supplied to the model. This does not measure proof verification.</p>
          {data.sources.map((source) => (
            <Coverage key={source.id} id={source.id} path={source.path} lines={source.lines} ranges={data.manuscript_ranges[source.id] || []} />
          ))}
        </section>
      )}
      {/* What it used is under Details, once. */}
    </div>
  )
}

export function Coverage({ id, path, lines, ranges }: { id: string; path: string; lines: number; ranges: [number, number][] }) {
  const read = new Set<number>()
  ranges.forEach(([a, b]) => { for (let n = a; n <= Math.min(b, lines); n++) read.add(n) })
  return (
    <div className="coverage">
      <div className="coverage-text"><span>{id} {path}</span><span className="muted">{count(read.size)} of {count(lines)} lines read</span></div>
      <svg className="coverage-strip" viewBox={`0 0 ${Math.max(lines, 1)} 1`} preserveAspectRatio="none" role="img"
        aria-label={`${read.size} of ${lines} lines read`}>
        <rect x="0" y="0" width={Math.max(lines, 1)} height="1" className="coverage-track" />
        {ranges.map(([a, b], index) => <rect key={index} x={a - 1} y="0" width={Math.max(1, Math.min(b, lines) - a + 1)} height="1" className="coverage-read" />)}
      </svg>
    </div>
  )
}

export function Passage({ refText, data, sources, onClose }: { refText: string; data: ResearchDetail; sources: Sources | null; onClose: () => void }) {
  const [source, range] = refText.split(':L')
  const [start, end] = range ? range.split(/-L?/).map(Number) : [NaN, NaN]
  const last = Number.isFinite(end) ? end : start
  const manuscript = data.sources.find((item) => item.id === source)
  const readRanges = data.manuscript_ranges[source] || []
  const unread = Number.isFinite(start) ? Array.from({ length: Math.max(0, last - start + 1) }, (_, i) => start + i)
    .filter((n) => !readRanges.some(([a, b]) => n >= a && n <= b)) : []
  const needJournal = data.survey && !manuscript
  const journal = useLoad(() => needJournal ? api.researchJournal(data.id) : Promise.resolve(null), [data.id, needJournal])
  const evidence = needJournal ? journal.data : data.evidence
  const passages = useMemo(() => evidence ? findPassages(evidence, source, start, last) : [], [evidence, source, start, last])
  return (
    <section className="aside-section passage">
      <div className="passage-head">
        <h3 className="aside-title">{refText}</h3>
        <button type="button" className="link-btn" onClick={onClose}>Close</button>
      </div>
      {manuscript ? (
        <>
          <p className="muted small">{manuscript.path}</p>
          {unread.length > 0 && <p className="objection small">The model cited {unread.length === 1 ? 'a line' : 'lines'} it never read: {firstLine(unread.join(', '), 80)}.</p>}
          {!sources && <Loading />}
          {sources && (() => {
            const text = sources.find((item) => item.id === source)?.content || ''
            const all = text.split('\n')
            const from = Number.isFinite(start) ? Math.max(1, start) : 1
            const to = Number.isFinite(start) ? Math.min(all.length, last) : Math.min(all.length, 40)
            return <SourceLines content={all.slice(from - 1, to).join('\n')} start={from} highlight={readRanges} />
          })()}
        </>
      ) : journal.error ? <ErrorNote>{journal.error}</ErrorNote> : !evidence ? <Loading /> : passages.length ? (
        passages.map((passage, index) => (
          <div key={index} className="passage-quote">
            <p className="muted small">{passage.label}</p>
            <pre className="source">{passage.text}</pre>
          </div>
        ))
      ) : (
        <p className="objection small">No saved passage covers this citation. It may cite search metadata only, or lines that were never read.</p>
      )}
    </section>
  )
}

function findPassages(evidence: Evidence[], source: string, start: number, end: number) {
  const found: { label: string; text: string }[] = []
  for (const item of evidence) {
    let value: Record<string, unknown>
    try { value = JSON.parse(item.result) } catch { continue }
    if (value.document_id !== source) continue
    const a = value.start_line as number | undefined
    const b = value.end_line as number | undefined
    if (typeof value.passage === 'string' && (!Number.isFinite(start) || (a !== undefined && b !== undefined && a <= end && b >= start))) {
      found.push({ label: `${item.id}: ${item.tool}, lines ${a}–${b}`, text: value.passage })
    }
    for (const match of (value.matches as { line: number; passage: string }[] | undefined) || []) {
      if (!Number.isFinite(start) || (match.line >= start && match.line <= end)) found.push({ label: `${item.id}: search hit, line ${match.line}`, text: match.passage })
    }
  }
  return found
}

function Notes({ data }: { data: ResearchDetail }) {
  return (
    <div className="notes">
      <section>
        <h3 className="section-title">{data.pipeline ? 'Scope' : 'Plan'}</h3>
        {data.plan ? <Markdown>{data.plan}</Markdown> : <p className="empty-note">No plan yet.</p>}
      </section>
      {data.notes.filter((note) => note.text.trim()).map((note, index) => (
        <section key={index}>
          <h3 className="section-title">{note.title || `Working note, round ${note.round}`}{note.complete ? '' : ', unfinished'}</h3>
          <Markdown>{note.text}</Markdown>
        </section>
      ))}
      {!data.notes.some((note) => note.text.trim()) && <p className="muted small">The investigation rounds left no written notes; their tool calls are under Evidence.</p>}
    </div>
  )
}

function ReviewEvidenceList({ data }: { data: ResearchDetail }) {
  const evidence = useLoad(() => api.reviewEvidence(data.id), [data.id, data.updated_at])
  if (evidence.error) return <ErrorNote>{evidence.error}</ErrorNote>
  if (!evidence.data) return <Loading />
  if (!evidence.data.items.length) return <p className="empty-note">{data.phase === 'done' ? 'This review contains no cited source.' : 'Source passages and abstracts appear as the review reads papers.'}</p>
  return (
    <div className="evidence">
      {evidence.data.items.map((item) => {
        const kind = item.passages.length ? 'Paper passage' + (item.passages.length === 1 ? '' : 's') : item.abstract ? 'Abstract' : item.review ? 'zbMATH review' : 'Bibliographic record'
        const links = [
          item.doi && ['DOI', 'https://doi.org/' + encodeURIComponent(item.doi).replace(/%2F/gi, '/')],
          item.arxiv && ['arXiv', 'https://arxiv.org/abs/' + encodeURIComponent(item.arxiv).replace(/%2F/gi, '/')],
          item.zbl && ['zbMATH', 'https://zbmath.org/?q=an:' + encodeURIComponent(item.zbl)],
          item.s2 && !item.doi && !item.arxiv && !item.zbl && ['Semantic Scholar', 'https://www.semanticscholar.org/paper/' + encodeURIComponent(item.s2)],
        ].filter((link): link is string[] => Array.isArray(link))
        return (
          <Collapse key={item.n} className="evidence-item" summary={<><strong>{item.k ? `[${item.k}] ` : ''}{item.title}</strong> <span className="evidence-kind">{kind}</span></>}>
            {item.passages.map((passage) => <div className="passage-quote" key={passage.lines + passage.locator}>
              <span className="muted small">{passage.locator && passage.locator.replace(/\.$/, '') + ' · '}{passage.lines.replace(/^L(\d+)-L(\d+)$/, 'Lines $1–$2')}</span>
              <pre className="source">{passage.text}</pre>
            </div>)}
            {item.abstract && <div className="passage-quote"><span className="muted small">Abstract excerpt from the source record</span><pre className="source">{item.abstract}</pre></div>}
            {item.review && <div className="passage-quote"><span className="muted small">zbMATH review from the source record</span><pre className="source">{item.review}</pre></div>}
            {!item.passages.length && !item.abstract && !item.review && <p className="muted small">Bibliographic record only: no source passage, abstract or review was saved.</p>}
            {links.length > 0 && <p className="small">{links.map(([label, url], i) => <span key={label}>{i > 0 && ' · '}<a href={url} target="_blank" rel="noreferrer">{label}</a></span>)}</p>}
          </Collapse>
        )
      })}
    </div>
  )
}

function EvidenceList({ evidence }: { evidence: Evidence[] }) {
  if (!evidence.length) return <p className="empty-note">No source was read yet. Evidence appears as the investigation calls its tools.</p>
  return (
    <div className="evidence">
      {evidence.map((item) => {
        let body: ReactElement
        try {
          const value = JSON.parse(item.result)
          if (Array.isArray(value.lines)) body = <SourceLines content={value.lines.map((line: { text: string }) => line.text).join('\n')} start={value.start_line} />
          else if (typeof value.passage === 'string') body = <pre className="source">{value.passage}</pre>
          else if (value.error) body = <p className="objection small">{String(value.error)}</p>
          else body = <pre className="plain">{JSON.stringify(value, null, 2)}</pre>
        } catch {
          body = <pre className="plain">{item.result}</pre>
        }
        return (
          <Collapse key={item.id} summary={<><strong>{item.id}</strong> <span className="tool-line">{item.tool}</span> <span className="muted">{firstLine(JSON.stringify(item.arguments), 90)}</span></>}>
            {body}
          </Collapse>
        )
      })}
    </div>
  )
}

export function SourcesTab({ data, sources }: { data: ResearchDetail; sources: Sources | null }) {
  if (!data.sources.length) return <p className="empty-note">No manuscript was pinned for this job.</p>
  if (!sources) return <Loading />
  return (
    <div className="sources">
      {sources.map((source) => (
        <section key={source.id}>
          <h3 className="section-title">{source.id} {source.path}</h3>
          <p className="muted small">Snapshot saved when the job started. Lines the harness read are marked in the margin.</p>
          <SourceLines content={source.content} highlight={data.manuscript_ranges[source.id] || []} />
        </section>
      ))}
    </div>
  )
}
