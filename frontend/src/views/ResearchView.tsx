// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useCallback, useContext, useMemo, useState, type ReactElement, type ReactNode } from 'react'
import { api, LIST_PIPELINE, REVIEW_PIPELINE, type Evidence, type ResearchDetail, type ReviewCoverage } from '../api'
import { SkillStats, useLiveSeconds } from '../components/AgentGroup'
import { SendFromPage } from '../components/TickTables'
import { Collapse, CopyButton, DownloadText, ErrorNote, Loading, ModelWaitNote, SourceLines, useLoad } from '../components/common'
import { ResumeMore } from '../components/JobActions'
import { HowItWorks, SkillTab, viewOf, type SkillViews, type ViewId, WorkerResult } from '../components/SkillTab'
import { Inline, Markdown, ReportJobs } from '../components/Markdown'
import { researchLook, researchResumable, Square } from '../components/Square'
import { ago, count, firstLine, plural } from '../format'
import { go, useRouteValue } from '../router'
import { activeTasks, taskForJob } from '../concurrency'
import { DocumentDownloads } from '../components/JobDownloads'
import { useApp, useTick } from '../store'
import { Files, Request } from './ProofView'
import { ActivityLog, ArtifactViewer, BusyNote, JobErrors, JobFrame, JobLoading, LiveHead, PauseReason, PauseStop, Prompt, ResumeButton, RunningFor, StopPaused, StreamBody, roleInfo, toolLine, useCallStart, useChatHint, useJobControl, useLiveStream, type Embedded } from './shared'
import { FIXED_VARIANTS, READINGS_PIPELINE, VARIANT_CAVEATS, VARIANT_NAMES, VARIANT_WORKERS, VERDICTS, resumeAdditionalSeconds } from '../review'
import { workerName } from '../modeCalls'
import { researchSteps } from '../steps/research'
import { guideOf } from '../workerGuide'
import { workProgressText } from '../workProgress'
import { endedWith, haltingAt, pausedAt, STATE_WORDS, stepAt, stoppedAt, waitingTo, type RunState } from '../workerSteps'

// Coverage names the sources by key; show them as they write themselves.
const SOURCE_NAMES: Record<string, string> = {
  read_work: 'paper reads', open_url: 'web pages', search_web: 'web searches', find_quotes: 'citation searches',
  lookup_identifier: 'identifier lookups', read_page: 'page reads', search_page: 'page searches', read_references: 'reference lists',
  zbmath: 'zbMATH', arxiv: 'arXiv', crossref: 'Crossref', s2: 'Semantic Scholar', semantic_scholar: 'Semantic Scholar', semanticscholar: 'Semantic Scholar',
}
type Sources = { id: string; path: string; sha256: string; content: string }[]

// The sections of the earlier page, as the views that now hold them (old links keep working).
const LEGACY: Record<string, ViewId> = { report: 'result', steps: 'details', notes: 'details', checks: 'sources', review: 'details', evidence: 'sources', files: 'details' }
const EARLY_REVIEW = 'This earlier review assessed the presentation and gave an overview of the manuscript. It did not check the proofs.'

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
  const callStart = useCallStart(data?.live)
  const control = useJobControl('research', id, data)
  const { task, ours, owner, busy, queued, act } = control
  const onView = useCallback((next: ViewId) => {
    const value = next === 'result' ? null : next
    if (embedded) embedded.onTab(value); else go(data?.kind || 'literature', id, value)
  }, [embedded, data?.kind, id])
  const openCite = useCallback((ref: string) => { setCite(ref); onView('sources') }, [onView])
  // Kept while the data is the same: a new set would render the whole report again (its Markdown is memoized), which
  // for a long review is a third of a second on every render of this page.
  const flagged = useMemo(() => data ? flaggedCitations(data) : new Set<string>(), [data])

  if (!data) return <JobLoading error={error} />
  const issues = [...new Set([...data.citation_issues, ...data.review_context_issues, ...data.warnings])]
  const look = researchLook(data.status, data.running, data.kind)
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
  // The worker whose page this is: a review's kind is a worker of its own (Proof Check, Typo Check).
  const worker = data.kind === 'referee' ? (data.variant && VARIANT_WORKERS[data.variant]) || 'referee' : data.kind
  const working = ours || data.running
  const recorded: RunState = working ? 'working' : look.variant === 'paused' || data.status === 'ready' ? 'paused'
    : look.variant === 'error' ? 'failed' : data.phase === 'done' ? 'done' : 'stopped'
  const state = endedWith(recorded, data.run)
  const { steps, now } = researchSteps({ ...data, running: working, paper: data.kind === 'referee' ? data.sources[0] : undefined, selected: data.coverage?.selected })
  const at = stepAt(steps)
  const waits = ours && queued
  // The first reading of a review, or a review as far as it got: a text its worker saved, never one it is writing.
  const saved = state !== 'done' && data.draft ? { long: true, content: <Markdown className="report-text" onCite={openCite} flagged={flagged}>{resultText(data)}</Markdown>,
    label: data.pipeline === READINGS_PIPELINE ? 'The first reading: the final reading may change it' : 'Saved so far' } : null
  const reason = { input_tokens: 'Input limit reached', tokens: 'Output limit reached', seconds: 'Working time used up' }
  const sentence = state === 'working' ? control.pausing ? haltingAt(control.stopping) : waits ? waitingTo(data.budget.tokens.used > 0) : now
    : state === 'paused' ? ['ready', 'needs_input'].includes(data.status) ? look.label + '.' : pausedAt(at, data.run?.reason)
    : state === 'done' ? now : (data.budget_resource ? reason[data.budget_resource] + '. ' : '') + stoppedAt(at, !!saved, data.run?.reason)
  const downloads = <Downloads data={data} />
  const resume = exhausted && extension ? extension
    : resumable ? control.run ? <ResumeButton queued={queued} busy={busy} onResume={() => control.resume(() => api.resumeResearch(data.id, true))}
        what="work" label={control.resumeLabel} conversation={control.run.chat_title} />
      : <ResumeButton queued={queued} busy={busy} onResume={() => act(api.resumeResearch(data.id, true, additionalSeconds))}
        alone={!!shownIn} what="work" name={kindName.toLowerCase()} extra={additionalSeconds ? ` (+${extensionLabel} min)` : ''} />
    : null
  // The head has the actions of the state: pause and stop, resume, or what to do with the result. The downloads of
  // unfinished work are in Details.
  const inHead = !working && !resume
  const text = resultText(data)
  // What is left for the reader: the citations to look at, and the runner's warnings when it says that something is
  // missing (a literature review names what is missing among its citation issues). The other warnings are its log.
  const missing = data.status === 'partial' || data.source_incomplete
  const left = working || state === 'paused' ? [] : [...new Set([...data.citation_issues, ...data.review_context_issues,
    ...(missing && data.pipeline !== REVIEW_PIPELINE ? data.warnings : [])])]
  const notes = issues.filter((issue) => !left.includes(issue))
  const action = ours ? <PauseStop control={control} /> : resume ? <>{resume}<StopPaused control={control} /></> : (inHead && <>
    {state === 'done' && text && <CopyButton label="Copy" title="Copy the text" text={text} />}{downloads}</>)
  const evidence = data.review_evidence_count ?? data.evidence.length
  const views: SkillViews = {
    result: { content: <WorkerResult state={state} waiting={waits} steps={steps} saved={saved} left={left.map((issue) => <Inline key={issue}>{issue}</Inline>)}>
      {state === 'done' && <Report data={data} flagged={flagged} issues={issues} onCite={openCite} page />}
    </WorkerResult> },
    sources: data.sources.length || evidence || issues.length || cite ? { count: (data.sources.length + evidence) || undefined, content: <>
      {cite && <div className="ledger"><Passage refText={cite} data={data} sources={sources.data?.sources || null} onClose={() => setCite(null)} /></div>}
      {data.sources.length > 0 && <SourcesTab data={data} loaded={sources} fold={evidence > 0} />}
      {evidence > 0 && <section><h3 className="section-title">Evidence</h3>
        {data.pipeline === REVIEW_PIPELINE ? <ReviewEvidenceList key={data.id} data={data} /> : <EvidenceList evidence={data.evidence} />}</section>}
      {(data.pipeline !== READINGS_PIPELINE || issues.length > 0) && <Collapse summary={linesRecorded(data) ? 'Citation checks and lines read' : 'Citation checks'}>
        <Checks data={data} issues={issues} /></Collapse>}
    </> } : null,
    details: { content: <ResearchDetails data={data} kindName={kindName} worker={worker} extension={exhausted ? false : extension} downloads={!inHead && downloads} notes={notes} callStart={callStart} onArtifact={setArtifact} /> },
  }
  return (
    <JobFrame embedded={embedded}
      after={artifact && <ArtifactViewer job="research" id={id} name={artifact} pipeline={data.pipeline} onClose={() => setArtifact(null)} />}>
      <SkillTab mode={worker} description={data.pipeline === 'review-v1' ? EARLY_REVIEW : undefined}
        word={waits ? 'Waiting' : data.status === 'ready' && !working ? 'Not started' : state === 'done' && look.variant === 'partial' ? 'Partial result' : STATE_WORDS[state]}
        variant={waits ? 'waiting' : working ? 'running' : state === 'done' ? (data.verdict && VERDICTS[data.verdict] || look).variant : state !== recorded ? (state === 'failed' ? 'error' : 'spent') : look.variant} action={action}
        now={sentence} limit={state === 'done' && data.verdict !== 'unavailable' ? guideOf(worker)?.limit || readLimit(data) : undefined}
        seconds={seconds} views={views} view={viewOf(tab, LEGACY)} onView={onView}
        notes={<>
          {data.running && <ModelWaitNote taskId={task?.id} />}
          {state === 'failed' && (data.run?.error?.message || data.stop_reason) && <ErrorNote>{data.run?.error?.message || data.stop_reason}</ErrorNote>}
          {state === 'stopped' && recorded === 'stopped' && data.stop_reason && <p className="muted small">{data.stop_reason}</p>}
          <PauseReason state={state} data={data} />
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

/** Whether the harness kept which lines the model read. A review's readings are given the paper itself, and nothing says
 * which of its lines they read. */
const linesRecorded = (data: ResearchDetail) => data.pipeline !== READINGS_PIPELINE && Object.values(data.manuscript_ranges).some((ranges) => ranges.length > 0)

/** How long a given file is, and how much of it is recorded as read. */
function readText(data: ResearchDetail, source: ResearchDetail['sources'][number]) {
  const lines = linesRead(source.lines, data.manuscript_ranges[source.id] || [])
  return !lines ? plural(source.lines, 'line') : lines >= source.lines ? `Read in full, ${plural(source.lines, 'line')}` : `${count(lines)} of ${count(source.lines)} lines read`
}

/** What a literature review's references rest on, for the line under its sentence. */
function readLimit(data: ResearchDetail) {
  const total = data.references?.length
  if (!total) return undefined
  const read = data.references!.filter((reference) => reference.read === 'full_text').length
  if (read === total) return total === 1 ? 'It read passages of it.' : 'It read passages of all of them.'
  if (!read) return `It saw only the abstract or the record of ${total === 1 ? 'it' : 'each'}.`
  return `It read passages of ${read} of them. For the other ${total - read === 1 ? 'one' : total - read} it saw the abstract or the record only.`
}

/** The files of the result: the review's text and its references. */
function Downloads({ data }: { data: ResearchDetail }) {
  const partial = !['complete', 'reviewed'].includes(data.status)
  return <>
    {data.outputs?.review && <a className="btn" href={api.reviewMarkdownUrl(data.id)} download title={partial ? 'Download the partial review (.md)' : 'Download the review (.md)'}>{partial ? 'Download partial review' : 'Download'}</a>}
    {data.outputs?.bib && <a className="btn" href={data.outputs.review ? api.reviewBibtexUrl(data.id) : api.researchBibDownloadUrl(data.id)} download title="Download the references (.bib)">BibTeX</a>}
    {data.kind === 'referee' && data.variant === 'quick' && data.draft && <DownloadText text={data.draft} name="proof-check.md" title="The report, as proof-check.md" />}
    {(data.outputs?.review || (data.variant === 'quick' && data.draft)) && <DocumentDownloads base={'/api/research/' + data.id} />}
  </>
}

/** Details: what it cost, what was asked, how it ran, call by call, and every file of the run. */
function ResearchDetails({ data, kindName, worker, extension, downloads, notes, callStart, onArtifact }: {
  data: ResearchDetail; kindName: string; worker: string; extension: ReactElement | false; downloads: ReactNode; notes: string[]
  callStart: number; onArtifact: (name: string) => void
}) {
  const [files, setFiles] = useState(false)
  const caveat = caveatOf(data)
  return <>
    <div className="sk-figures"><SkillStats job={data.id} mode={data.kind} bare /></div>
    <dl className="sk-kv">
      <dt>Kind</dt><dd>{kindName}</dd>
      {data.level && data.level !== 'high' && !(data.variant && FIXED_VARIANTS.includes(data.variant)) && <><dt>Effort</dt><dd>{data.level === 'poincare' ? 'Poincaré' : data.level === 'xhigh' ? 'Extra high' : data.level.charAt(0).toUpperCase() + data.level.slice(1)}</dd></>}
      {data.unit && <><dt>Unit</dt><dd>{data.unit}</dd></>}
      {data.sources.length > 0 && <><dt>Files given</dt><dd>{data.sources.map((source) => source.path === 'pasted-text.md' ? 'pasted text' : source.path).join(', ')}</dd></>}
      <dt>Started</dt><dd>{ago(data.created_at)}</dd>
      {data.progress && <><dt>Progress</dt><dd>{workProgressText(data.progress, data.status, data.running, data.pipeline)}</dd></>}
      {data.stop_reason && !data.running && <><dt>Stopped</dt><dd>{data.stop_reason}</dd></>}
      {data.coverage?.candidates !== undefined && <><dt>Coverage</dt><dd>{coverageText(data.coverage, data.survey)}</dd></>}
      {data.pipeline !== REVIEW_PIPELINE && !!data.budget.chars.limit && (!data.variant || data.variant === 'journal' || data.variant === 'review') &&
        <><dt>Evidence read</dt><dd>{count(data.budget.chars.used)} of {count(data.budget.chars.limit)} characters</dd></>}
    </dl>
    <Request goal={data.goal} label="The request" more="Show all of it" />
    <div className="sk-acts">
      {extension}{downloads}
      {data.artifacts.length > 0 && <button type="button" className="btn" aria-expanded={files} onClick={() => setFiles(!files)}>All files of this run ({data.artifacts.length})</button>}
    </div>
    {files && <Files names={data.artifacts} onOpen={onArtifact} />}
    {notes.length > 0 && <Collapse summary={`Notes of the run (${notes.length})`}><ul className="issue-list">{notes.map((note) => <li key={note}><Inline>{note}</Inline></li>)}</ul></Collapse>}
    {data.running && data.live && <Collapse summary="What it is writing now"><LiveResearch data={data} live={data.live} since={callStart} /></Collapse>}
    {data.survey ? <Collapse summary="Its model calls and tool calls"><SurveySteps data={data} onArtifact={onArtifact} /></Collapse>
      : !data.variant && <Collapse summary="Its plan and its working notes"><Notes data={data} /></Collapse>}
    {data.review && <Collapse summary="Model review"><Markdown>{data.review}</Markdown></Collapse>}
    {!data.draft && data.phase !== 'done' && data.report && <Collapse summary="Its record so far"><Markdown className="report-text">{data.report}</Markdown></Collapse>}
    {caveat && data.pipeline !== 'review-v1' && <p className="sk-text">{caveat}</p>}
    {/* Only the current review pipeline used the two readers described in the guide. */}
    {(worker !== 'referee' || data.pipeline === READINGS_PIPELINE) && <HowItWorks mode={worker} />}
  </>
}

/** How the result was made and what it rests on; none before there is one. */
function caveatOf(data: ResearchDetail) {
  if (data.pipeline === READINGS_PIPELINE || !(data.draft || data.report)) return null
  if (data.pipeline === 'review-v1') return EARLY_REVIEW
  if (data.variant) return VARIANT_CAVEATS[data.variant]
  if (data.pipeline === REVIEW_PIPELINE) return reviewCaveat(data)
  return data.pipeline ? 'Every entry is a record returned by Crossref, arXiv, zbMATH or Semantic Scholar, with its identifier as returned. The model chose, grouped and annotated them from titles and abstracts.'
    : 'Model draft. Citations link to the passages the harness recorded; red ones cite lines that were never read.'
}

function reviewCaveat(data: ResearchDetail) {
  if (data.survey && !data.references?.length && data.phase === 'done') return 'No papers are cited in this result. See Details for the research calls.'
  return data.survey ? 'The bibliography uses retrieved records. Check the mathematical claims against the cited papers.'
    : 'Every reference comes from a returned bibliographic record. Statements of results come from abstracts and, where marked, from full texts; this is a model-written survey to check against the papers.'
}

/** The text of the result. The saved partial report identifies interrupted work even when the agent streamed some prose. */
const resultText = (data: ResearchDetail) =>
  data.pipeline === READINGS_PIPELINE ? (data.running ? data.draft : data.report || data.draft) : data.draft || data.report

export function Report({ data, flagged, issues, onCite, page = false }: {
  data: ResearchDetail; flagged: Set<string>; issues: string[]; onCite: (ref: string) => void
  /** On the worker's own page: the text alone. Its head says the verdict and has the downloads, Result lists the gaps,
   * and Details says how it was made. */
  page?: boolean
}) {
  const readings = data.pipeline === READINGS_PIPELINE
  const reported = useMemo(() => [data.id], [data.id])
  const callStart = useCallStart(data.live)
  const report = resultText(data)
  const partial = !['complete', 'reviewed'].includes(data.status)
  const gaps = issues.length === 1 ? 'One gap' : issues.length + ' gaps'
  // The result first: one line on what is missing (the list itself is on the page), the downloads, the text; the caveat
  // on how it was made after it.
  const state = issues.length > 0 && !page ? <p className="result-state">
    {data.variant ? `${issues.length === 1 ? 'One note' : issues.length + ' notes'} from the controller` : `${gaps} in this ${partial && !data.running ? 'partial ' : ''}result`}, listed on its page.</p> : null
  const caveat = page ? null : caveatOf(data)
  // On the page of a typo check beside a conversation, its corrections are ticked and sent from here.
  const send = useContext(SendFromPage)
  const ticked = page && send ? data.typo_rows : undefined
  return (
    <div className={data.pipeline === REVIEW_PIPELINE ? 'report literature-review' : 'report'}>
      {!page && !readings && data.running && data.live && <LiveResearch data={data} live={data.live} since={callStart} />}
      {state}
      {!page && data.variant === 'quick' && data.verdict && VERDICTS[data.verdict] && (
        <p className={'verdict verdict-' + VERDICTS[data.verdict].variant}>
          <Square variant={VERDICTS[data.verdict].variant} size={20} /> {VERDICTS[data.verdict].label}
        </p>
      )}
      {report ? (
        <>
          {!page && (data.outputs?.review || data.outputs?.bib) && (
            <div className="outputs">
              {data.outputs.review && <a className="btn btn-small btn-primary" href={api.reviewMarkdownUrl(data.id)} download>{partial ? 'Download partial review (.md)' : 'Download review (.md)'}</a>}
              {data.outputs.bib && <a className={'btn btn-small' + (data.outputs.review ? '' : ' btn-primary')} href={data.outputs.review ? api.reviewBibtexUrl(data.id) : api.researchBibDownloadUrl(data.id)} download>BibTeX (.bib)</a>}
            </div>
          )}
          {data.preliminary && <p role="status" className="notice">{data.preliminary}</p>}
          <ReportJobs.Provider value={reported}><Markdown className="report-text" onCite={onCite} flagged={flagged} ticks={data.variant === 'typos'} tickRows={ticked} onSendTicked={ticked && send}>{report}</Markdown></ReportJobs.Provider>
          {caveat && <p className="caveat">{caveat}</p>}
        </>
      ) : data.survey ? (
        <p className="empty-note">{data.running ? 'The review will appear here when the research and checks finish.' : 'No review was saved. See Details for the research calls.'}</p>
      ) : (
        <p className="empty-note">No draft yet. {readings ? (data.running ? 'The readers are examining the manuscript.' : '') : data.running
          ? (data.pipeline === REVIEW_PIPELINE ? 'The review is written once the key papers are read and the sections planned.' : data.pipeline ? 'The list is written once the candidates are screened and organised.' : 'The draft follows the investigation.')
          : data.variant ? '' : 'The plan and working notes are under Details.'}</p>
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

function LiveResearch({ data: { id, pipeline, calls, owner_task: owner }, live: { role, file }, since }: { data: ResearchDetail; live: NonNullable<ResearchDetail['live']>; since: number }) {
  const stream = useLiveStream('research', id, file)
  const app = useApp()
  const task = taskForJob(app.snapshot, 'research', id)?.task || owner
  const ours = !!task
  return (
    <div className="live" id="live">
      <LiveHead since={since}>{role === 'scope' && pipeline === LIST_PIPELINE ? 'Defining the scope of the reading list' : roleInfo(role, pipeline)?.active || role}</LiveHead>
      {ours && <ActivityLog items={activeTasks(app.snapshot).find((entry) => entry.task.id === task?.id)?.activity || []} />}
      <Prompt job="research" id={id} name={calls.find((call) => call.stream === file)?.request} />
      <StreamBody stream={stream} role={role} pipeline={pipeline} live />
    </div>
  )
}

/** What the controller checked: the citations, and the lines of each file the model was given. */
function Checks({ data, issues }: { data: ResearchDetail; issues: string[] }) {
  return (
    <div className="ledger">
      <section className="aside-section">
        <h3 className="aside-title">{data.survey ? 'Review checks' : 'Citation checks'}</h3>
        {issues.length ? (
          <ul className="issue-list">{issues.map((issue) => <li key={issue}><Inline>{issue}</Inline></li>)}</ul>
        ) : (
          <p className="muted small">{data.pipeline === REVIEW_PIPELINE ? reviewCaveat(data)
            : data.pipeline === LIST_PIPELINE ? 'Entries are checked against returned bibliographic records. This does not verify their mathematical claims or full text.' : data.draft ? 'No invalid source locators were detected. This checks locations, not mathematical correctness.' : 'Checks run when the draft is written.'}</p>
        )}
      </section>
      {linesRecorded(data) && (
        <section className="aside-section">
        <h3 className="aside-title">Source reading</h3>
        <p className="muted small">Lines supplied to the model. This does not measure proof verification.</p>
          {data.sources.map((source) => (
            <Coverage key={source.id} id={source.id} path={source.path} lines={source.lines} ranges={data.manuscript_ranges[source.id] || []} />
          ))}
        </section>
      )}
    </div>
  )
}

/** How many of a file's lines are in the ranges read, which can overlap. */
function linesRead(lines: number, ranges: [number, number][]) {
  const read = new Set<number>()
  ranges.forEach(([a, b]) => { for (let n = a; n <= Math.min(b, lines); n++) read.add(n) })
  return read.size
}

function Coverage({ id, path, lines, ranges }: { id: string; path: string; lines: number; ranges: [number, number][] }) {
  const read = linesRead(lines, ranges)
  return (
    <div className="coverage">
      <div className="coverage-text"><span>{id} {path}</span><span className="muted">{count(read)} of {count(lines)} lines read</span></div>
      <svg className="coverage-strip" viewBox={`0 0 ${Math.max(lines, 1)} 1`} preserveAspectRatio="none" role="img"
        aria-label={`${read} of ${lines} lines read`}>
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
  const unread = Number.isFinite(start) && data.pipeline !== READINGS_PIPELINE ? Array.from({ length: Math.max(0, last - start + 1) }, (_, i) => start + i)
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
      {!data.notes.some((note) => note.text.trim()) && <p className="muted small">The investigation rounds left no written notes; their tool calls are under Sources.</p>}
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

/** The files it was given, as they were when it started. A single one is laid out; several, or one beside what was found
 * elsewhere (`fold`), open one at a time. */
export function SourcesTab({ data, loaded, fold = false }: { data: ResearchDetail; loaded: { data: { sources: Sources } | null; error: string; reload: () => void }; fold?: boolean }) {
  const marked = linesRecorded(data)
  if (loaded.error) return <><ErrorNote>{loaded.error}</ErrorNote><button type="button" className="btn" onClick={loaded.reload}>Retry loading sources</button></>
  const alone = data.sources.length === 1 && !fold
  return <div className="sources">
    <p className="sk-quiet">{data.sources.length === 1 ? 'The file as it was' : 'The files as they were'} when the work started.{marked && ' The lines read are marked in the margin.'}</p>
    {data.sources.map((source) => {
      const name = source.id + ' ' + (source.path === 'pasted-text.md' ? 'The text you pasted' : source.path)
      const line = readText(data, source)
      const saved = loaded.data?.sources.find((item) => item.id === source.id)
      const text = saved ? <SourceLines content={saved.content} highlight={marked ? data.manuscript_ranges[source.id] || [] : undefined} /> : <Loading />
      return alone ? <section key={source.id}><p className="sources-name"><strong>{name}</strong> <span className="muted">{line}</span></p>{text}</section>
        : <Collapse key={source.id} summary={<>{name} <span className="muted">· {line}</span></>}>{text}</Collapse>
    })}
  </div>
}
