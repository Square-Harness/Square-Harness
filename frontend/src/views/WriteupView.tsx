// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api, type ResearchDetail, type WriteupPlan } from '../api'
import { SkillStats, useLiveSeconds } from '../components/AgentGroup'
import { Collapse, ErrorNote, WorkProgressNote, useLoad } from '../components/common'
import { SkillTab, viewOf, type Progress, type SkillViews, type ViewId, WorkerAbout } from '../components/SkillTab'
import { Inline, Markdown } from '../components/Markdown'
import { researchLook, researchResumable, Square, type Variant } from '../components/Square'
import { ago } from '../format'
import { colouredLines } from '../highlight'
import '../components/CodeEditor.css'
import { go, useRouteValue, type PdfPlace } from '../router'
import { ESTIMATED_PLACE, placeOf } from '../resultPlaces'
import { activeTasks, taskForJob } from '../concurrency'
import { useApp, useTick } from '../store'
import { Files, Request } from './ProofView'
import { PdfView, type PdfPoint } from '../components/PdfView'
import { flaggedCitations, Passage, SourcesTab } from './ResearchView'
import { ActivityLog, ArtifactViewer, BusyNote, JobErrors, JobFrame, JobLoading, jobSentence, PauseStop, Prompt, ResumeButton, ROLES, RunningFor, StreamBody, Thinking, useChatHint, useJobControl, useLiveStream, type Embedded } from './shared'

const STEPS = ['style', 'outline', 'draft', 'compile', 'review', 'export']
const CONVERSION_STEPS = ['convert_markdown', 'compile', 'export']
const STEP_NAMES: Record<string, string> = {
  style: 'Style', outline: 'Outline', draft: 'Writing', review: 'Review', compile: 'Compile', repair: 'Repair', export: 'Export', done: 'Done',
  convert_markdown: 'Convert Markdown',
}

// The sections of the earlier page, as the views that now hold them (old links keep working).
const LEGACY: Record<string, ViewId> = { document: 'result', outline: 'steps', checks: 'checks', compile: 'checks', review: 'checks', sources: 'sources', files: 'details' }

export function WriteupView({ id, tab, embedded }: { id: string; tab: string | null; embedded?: Embedded }) {
  const tick = useTick(id)
  // The conversation the page is shown in, as a notebook tab: it need not name itself.
  const shownIn = useRouteValue((route) => embedded ? route.id : null)
  const hint = useChatHint(shownIn)
  const { data, error } = useLoad(() => api.research(id, hint), [id, tick, hint])
  const sources = useLoad(() => api.researchSources(id), [id, tick])
  const [artifact, setArtifact] = useState<string | null>(null)
  const [cite, setCite] = useState<string | null>(null)
  const [deciding, setDeciding] = useState(false)
  const seconds = useLiveSeconds(data)
  const control = useJobControl('research', id, data)
  const { task, ours, owner, busy, queued, act } = control
  const onView = (next: ViewId) => { const value = next === 'result' ? null : next; if (embedded) embedded.onTab(value); else go('writeup', id, value) }
  const openCite = (ref: string) => { setCite(ref); onView('checks') }
  if (!data) return <JobLoading error={error} />
  const issues = [...new Set([...data.citation_issues, ...data.warnings])]
  const look = researchLook(data.status, data.running)
  // Running or paused: Result keeps what it does and where it stands open; folded once the work has ended.
  const unfinished = data.running || look.variant === 'paused'
  // A write-up a conversation owns resumes with its conversation (Resume all), or continues once its run has ended.
  const resumable = control.resumable(data.progress?.resumable ?? researchResumable(data.status))
  const stoppedReview = data.review_pending && !data.running && !ours && !queued
  const sentence = stoppedReview ? 'The review stopped. Your original write-up is still available.'
    : jobSentence(control, data.review_pending ? 'Reviewing the write-up' : 'Working', resumable && look.variant === 'paused', look.label)
  const skipReview = () => {
    setDeciding(true)
    act(api.writeupReview(data.id, 'skip').finally(() => setDeciding(false)))
  }
  // Waiting for material, the decision is in the head: write anyway, or stop; what is missing is said below it.
  const waiting = !ours && !data.running && data.status === 'needs_input'
  const needs = (data.needs || []).filter((need) => need.blocking)
  const decide = (choice: 'waive' | 'stop') => { setDeciding(true); act(api.writeupNeeds(data.id, choice).finally(() => setDeciding(false))) }
  const action = ours ? <PauseStop control={control} />
    : waiting ? <><button type="button" className="btn btn-primary" disabled={deciding} onClick={() => decide('waive')}>Write anyway</button>
        <button type="button" className="btn" disabled={deciding} onClick={() => decide('stop')}>Stop</button></>
    : resumable ? <ResumeButton queued={queued} busy={busy} onResume={() => control.resume(() => api.resumeResearch(data.id, true))} alone={!!shownIn && !control.run}
        what="write-up" label={control.resumeLabel} conversation={control.run?.chat_title} />
    : data.compile?.pdf ? <a className="btn" href={api.researchPdfDownloadUrl(data.id)} download>Download PDF</a>
    : data.outputs?.source ? <a className="btn" href={api.researchSourceUrl(data.id)} download={data.outputs.source}>Download all (.zip)</a> : null
  // Every file action once in the tab, by the names the conversation's card uses: Download PDF in the head, the PDF
  // and its .tex in Result, the other downloads beside them. While it runs here, the head holds Pause and Stop.
  const headFile = !action || ours || waiting || resumable ? null : data.compile?.pdf ? 'pdf' : 'zip'
  const rounds = data.review_round || 0
  const checks = issues.length + (data.compile?.errors.length || 0)
  const worker = String(data.variant) === 'summary' ? 'summarize' : 'writeup'
  const views: SkillViews = {
    result: { content: <>
      {unfinished && <WorkerAbout mode={worker} working progress={phaseProgress(data)}
        live={data.running && data.live && <LiveWriteup id={data.id} role={data.live.role} file={data.live.file} request={data.calls.find((call) => call.stream === data.live!.file)?.request} ours={ours} owner={data.owner_task} />} />}
      <WriteupResult data={data} onCite={openCite} headFile={headFile} />
      {!unfinished && <WorkerAbout mode={worker} working={false} progress={phaseProgress(data)} />}
    </> },
    steps: { content: <><Workflow data={data} />{data.outline && <OutlineTab data={data} />}</> },
    checks: { count: checks || undefined, content: <>
      <div className="ledger-tab"><Aside data={data} issues={issues} cite={cite} onCite={setCite} sources={sources.data?.sources || null} /></div>
      <section><h3 className="section-title">Compile</h3><CompileTab data={data} onArtifact={setArtifact} /></section>
      {data.review && <Collapse summary="Model review"><Markdown>{data.review}</Markdown></Collapse>}
    </> },
    sources: data.sources.length ? { count: data.sources.length, content: sources.error
      ? <><ErrorNote>{sources.error}</ErrorNote><button type="button" className="btn" onClick={sources.reload}>Retry loading sources</button></>
      : <SourcesTab data={data} sources={sources.data?.sources || null} /> } : null,
    details: { content: <WriteupDetails data={data} onArtifact={setArtifact} /> },
  }
  return (
    <JobFrame embedded={embedded}
      after={artifact && <ArtifactViewer job="research" id={id} name={artifact} onClose={() => setArtifact(null)} />}>
      <SkillTab variant={ours ? 'running' : look.variant} sentence={sentence}
        action={stoppedReview ? <>{action}<button type="button" className="btn" disabled={deciding} onClick={skipReview}>Skip review</button></> : action}
        progress={data.budget.rounds.limit ? { label: 'Review round', used: rounds, limit: data.budget.rounds.limit, running: data.running } : undefined}
        seconds={seconds} views={views} view={viewOf(tab, LEGACY)} onView={onView}
        notes={<>
          {waiting && <>
            <ul className="issue-list">{needs.map((need, index) => <li key={index}>{need.type}{need.concerns.length > 0 && ` (${need.concerns.join(', ')})`}: <Inline>{need.what}</Inline></li>)}</ul>
            <p className="muted small">Provide it in the conversation and ask again, or write it anyway: what is missing becomes points to check.</p>
          </>}
          {data.running && <WorkProgressNote progress={data.progress} status={data.status} running={data.running} taskId={task?.id} />}
          {data.running && <RunningFor owner={owner} shownIn={shownIn} title={control.run?.chat_title} />}
          {!ours && busy && resumable && !queued && <BusyNote queue />}
          <JobErrors action={control.actionError} refresh={error} />
        </>} />
    </JobFrame>
  )
}

/** Result: the PDF when there is one, its LaTeX source one click away, each at the place of the other (Cmd+click or
 * Ctrl+click a page or a line); while it is written, the source as it comes.
 * Where it was saved and the downloads the head does not offer follow the switch. */
function WriteupResult({ data, onCite, headFile }: { data: ResearchDetail; onCite: (ref: string) => void; headFile: 'pdf' | 'zip' | null }) {
  const pdf = !!data.compile?.pdf && (!data.running || data.review_pending)
  const [view, setView] = useState<'pdf' | 'tex'>('pdf')
  const showing = pdf && view === 'pdf' ? 'pdf' : 'tex'
  const saved = data.outputs?.tex
  // Cmd+click (Ctrl+click) in the PDF: the .tex at that line (an estimate for a PDF compiled without a SyncTeX map).
  const [target, setTarget] = useState<SourceTarget | null>(null)
  // The other way, Cmd+click (Ctrl+click) on a line of the .tex: the PDF at that line (an estimate without a map).
  const [place, setPlace] = useState<PdfPlace>()
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const toPdf = async (line: number) => {
    setError('')
    try {
      const found = await api.researchForward(data.id, line)
      setPlace(placeOf(found)); setNote(found.approximate ? ESTIMATED_PLACE : '')
      setView('pdf')
    } catch (reason) {
      setError((reason as Error).message)
    }
  }
  const toSource = async (point: PdfPoint) => {
    setError('')
    try {
      const found = await api.researchInverse(data.id, point.page, point.x, point.y, point.fraction)
      setTarget({ ...found, key: Date.now() })
      setNote('')
      setView('tex')
    } catch (reason) {
      setError((reason as Error).message)
    }
  }
  return <>
    {(pdf || saved || data.outputs?.source) && <div className="outputs">
      {pdf && data.document && <span className="segmented writeup-switch" role="group" aria-label="Show">
        <button type="button" aria-pressed={showing === 'pdf'} onClick={() => setView('pdf')}>View the PDF</button>
        <button type="button" aria-pressed={showing === 'tex'} onClick={() => setView('tex')}>.tex</button>
      </span>}
      {headFile !== 'pdf' && pdf && <a className="btn btn-small" href={api.researchPdfDownloadUrl(data.id)} download>Download PDF</a>}
      {headFile !== 'zip' && data.outputs?.source && <a className="btn btn-small" href={api.researchSourceUrl(data.id)} download={data.outputs.source}
        title="The PDF, the LaTeX and the code, figures and template files it needs, to compile it yourself">Download all (.zip)</a>}
      {data.outputs?.body && <a className="btn btn-small btn-quiet" href={api.researchBodyUrl(data.id)} download={data.outputs.body} title="The text alone, without preamble, title or bibliography: paste it into your paper or \input it. Definitions it needs are listed at its top.">Body .tex</a>}
    </div>}
    <ErrorNote>{error}</ErrorNote>
    {showing === 'pdf' && note && <p className="warning-note" role="status">{note}</p>}
    {data.deliver === 'folder' && data.outputs?.download && <p className="warning-note" role="status">Could not save to your folder. Download the files here.</p>}
    {data.unverified_figures && <p className="warning-note" role="status">
      The source ZIP omits figures whose use could not be verified.
      {pdf && ' You can still download the original PDF here. New shared copies omit it.'}
    </p>}
    {showing === 'pdf' ? <div className="writeup-pdf"><PdfView url={api.researchPdfUrl(data.id)} name={typeof data.outputs?.pdf === 'string' ? data.outputs.pdf : 'The PDF'} version={data.updated_at}
        place={place} onSource={data.document ? (point) => void toSource(point) : undefined} /></div>
      : <DocumentTab data={data} onCite={onCite} target={target} onLine={pdf ? (line) => void toPdf(line) : undefined} />}
    {saved && <p className="muted small">Saved as <code>{saved}</code>{typeof data.outputs?.pdf === 'string' && <>, <code>{data.outputs.pdf}</code></>}{data.outputs?.body && <> and the body alone, <code>{data.outputs.body}</code>,</>} in your folder.</p>}
  </>
}

/** The workflow's phases, each with its state and its name. */
function phases(data: ResearchDetail) {
  const phase = data.phase === 'repair' || data.phase === 'assemble' ? 'compile'
    : data.phase === 'check' || data.phase === 'revise' || data.phase === 'select' ? 'review' : data.phase
  const steps = data.conversion_source ? CONVERSION_STEPS : STEPS
  const current = steps.indexOf(phase)
  return steps.map((step, index) => {
    const variant: Variant = index < current || data.phase === 'done' ? 'complete' : index === current ? (data.running ? 'running' : 'paused') : 'ready'
    return { step, variant, name: step === 'compile' && data.phase === 'repair' ? 'Repair' : STEP_NAMES[step] }
  })
}

/** The workflow's phases, each with its square. */
function Workflow({ data }: { data: ResearchDetail }) {
  return <ol className="phases phases-wide" aria-label="Workflow">
    {phases(data).map(({ step, variant, name }) => <li key={step} className={'phase phase-' + variant}><Square variant={variant} size={10} />{name}</li>)}
  </ol>
}

/** Result's list of the phases, the one under way marked: where the write-up stands. */
function phaseProgress(data: ResearchDetail): Progress {
  return { label: 'Its stages', stages: phases(data).map(({ variant, name }) => ({ variant, title: name, line: variant === 'running' ? 'Now' : undefined })) }
}

/** Details: what it cost, the style and template, what was asked, and every file of the run. */
function WriteupDetails({ data, onArtifact }: { data: ResearchDetail; onArtifact: (name: string) => void }) {
  const [files, setFiles] = useState(false)
  return <>
    <div className="sk-figures"><SkillStats job={data.id} mode="writeup" bare /></div>
    <dl className="sk-kv">
      <dt>Kind</dt><dd>{String(data.variant) === 'summary' ? 'Summary' : 'Write-Up'}</dd>
      {data.style && <><dt>Style</dt><dd>{data.style.label}</dd></>}
      {data.sources.length > 0 && <><dt>Files given</dt><dd>{data.sources.map((source) => source.path).join(', ')}</dd></>}
      <dt>Started</dt><dd>{ago(data.created_at)}</dd>
      {data.stop_reason && !data.running && <><dt>Stopped</dt><dd>{data.stop_reason}</dd></>}
    </dl>
    <Request goal={data.goal} label="The request" more="Show all of it" />
    {data.artifacts.length > 0 && <div className="sk-acts">
      <button type="button" className="btn" aria-expanded={files} onClick={() => setFiles(!files)}>All files of this run ({data.artifacts.length})</button></div>}
    {files && <Files names={data.artifacts} onOpen={onArtifact} />}
  </>
}

/** A line of the document to show (from a click in its PDF): `key` tells one click from the next on the same line. */
type SourceTarget = { line: number; approximate: boolean; key: number }

function DocumentTab({ data, onCite, target, onLine }: { data: ResearchDetail; onCite: (ref: string) => void; target?: SourceTarget | null
  onLine?: (line: number) => void }) {
  const flagged = flaggedCitations(data)
  const errorLines = new Set((data.compile?.errors || []).filter((e) => e.file === 'document.tex' && e.line).map((e) => e.line as number))
  return (
    <div className="document">
      {data.document ? (
        <>
          <p className="caveat">{data.conversion_source ? 'Converted from the saved Markdown source.' : data.document.includes('% src:')
            ? <>Model draft. Each <code>% src</code> mark opens the note lines a paragraph came from; red ones cite lines that were never read. TODO comments are left for you.</>
            : <>Model draft: read it before using it. <code>% TODO</code> comments mark points for you to settle.</>}</p>
          {target?.approximate && <p className="warning-note" role="status">This source line is an estimate. This PDF was
            compiled without a SyncTeX map.</p>}
          <TexSource text={data.document} onCite={onCite} flagged={flagged} errorLines={errorLines} target={target} onLine={onLine} />
        </>
      ) : data.sections?.some((s) => s.complete) ? (
        <>
          <p className="caveat">Sections written so far. The full document appears once all sections are done.</p>
          {data.sections.filter((s) => s.complete).map((section, index) => (
            <div key={index}><h3 className="section-title">{section.title}</h3><TexSource text={section.latex} onCite={onCite} flagged={flagged} errorLines={new Set()} /></div>
          ))}
        </>
      ) : (
        <p className="empty-note">Nothing written yet.{data.running ? (data.phase === 'style' ? ' Choosing the style first.'
          : data.parts && data.parts.length > 1 ? ` Writing part ${data.parts.filter((p) => p.complete).length + 1} of ${data.parts.length}.` : ' The document is being written.') : ''}</p>
      )}
    </div>
  )
}

function LiveWriteup({ id, role, file, request, ours, owner }: { id: string; role: string; file: string; request?: string; ours: boolean; owner?: ResearchDetail['owner_task'] }) {
  const stream = useLiveStream('research', id, file)
  const app = useApp()
  return (
    <div className="live" id="live">
      <p className="live-head"><Square variant="running" size={14} /> {ROLES[role === 'plan' ? 'outline' : role]?.active || role}</p>
      {ours && <ActivityLog items={taskForJob(app.snapshot, 'research', id)?.activity || activeTasks(app.snapshot).find((entry) => entry.task.id === owner?.id)?.activity || []} />}
      <Prompt job="research" id={id} name={request} />
      {role === 'plan' ? <StreamBody stream={stream} role="outline" live />
        : role === 'fidelity' ? <StreamBody stream={stream} role="fidelity" live />
        : <>
          <Thinking text={stream.thinking} live={!stream.text} />
          <pre className="source tex live-tex">{stream.text || (stream.thinking ? 'Thinking before writing…' : 'Waiting for the first tokens…')}</pre>
        </>}
    </div>
  )
}

// A comment that leaves a point for the author to settle: its line is marked.
const TODO = /(?<!\\)%\s*TODO/

export function TexSource({ text, onCite, flagged, errorLines, target, onLine }: {
  text: string; onCite: (ref: string) => void; flagged: Set<string>; errorLines: Set<number>
  /** A line to show, in the middle of the view and marked (a click in the PDF). */
  target?: SourceTarget | null
  /** Cmd+click (Ctrl+click) on a line: the switch to the PDF at that line. */
  onLine?: (line: number) => void
}) {
  const lines = useMemo(() => text.split('\n'), [text])
  // Coloured as the editor colours LaTeX (highlight.ts), the document as a whole so that a token spanning lines keeps
  // its colour; a provenance mark is drawn as its links instead.
  const coloured = useMemo(() => colouredLines(text, 'latex'), [text])
  const box = useRef<HTMLPreElement>(null)
  useLayoutEffect(() => {
    if (target) box.current?.children[target.line - 1]?.scrollIntoView({ block: 'center' })
  }, [target])
  return (
    <pre ref={box} className="source tex">
      {lines.map((line, index) => {
        const provenance = line.match(/^(\s*)%\s*src:\s*(.*)$/)
        const refs = provenance ? [...provenance[2].matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]) : []
        return (
          <div key={index} className={'source-line' + (errorLines.has(index + 1) ? ' source-error' : '') + (provenance ? ' source-provenance' : '')
            + (target?.line === index + 1 ? ' source-target' : '') + (TODO.test(line) ? ' source-todo' : '')}
            onClick={onLine && ((event) => { if (event.metaKey || event.ctrlKey) onLine(index + 1) })}>
            <span className="source-number">{index + 1}</span>
            {provenance ? (
              <span className="source-text">
                {provenance[1]}<span className="tok-comment">% from </span>
                {refs.length ? refs.map((ref) => (
                  <button key={ref} type="button" className={'cite' + (flagged.has(ref) ? ' cite-flagged' : '')} onClick={() => onCite(ref)}>{ref}</button>
                )) : <span className="tok-comment">{provenance[2]}</span>}
              </span>
            ) : <span className="source-text" dangerouslySetInnerHTML={{ __html: coloured[index] || ' ' }} />}
          </div>
        )
      })}
    </pre>
  )
}

function CompileTab({ data, onArtifact }: { data: ResearchDetail; onArtifact: (name: string) => void }) {
  const result = data.compile
  if (!result && data.conversion_source && data.gates?.length) return <p className="empty-note">{data.gates[0].message}</p>
  if (!result) return <p className="empty-note">Not compiled yet. Compilation follows the sections.</p>
  if (!result.available) return <p className="empty-note">The Write-Up server could not find latexmk to build the PDF.</p>
  return (
    <div className="compile">
      <p className={result.ok ? 'valid-note' : 'objection small'}>
        {result.ok ? 'The document compiled without errors.' : `The document did not compile: ${result.errors.length} error${result.errors.length === 1 ? '' : 's'}.`}
        {data.phase === 'done' && !result.ok && data.outputs?.source && ' The source ZIP contains the files used for this build.'}
      </p>
      {result.errors.length > 0 && (
        <ul className="issue-list">
          {result.errors.map((item, index) => (
            <li key={index}>{item.file ? `${item.file}${item.line ? ':' + item.line : ''} ` : ''}{item.message}</li>
          ))}
        </ul>
      )}
      <p className="muted small">Compiled with latexmk in a temporary folder, without shell escape and with TeX file access limited to that folder.</p>
      {result.log && <button type="button" className="link-btn" onClick={() => onArtifact(result.log!)}>Open the full LaTeX log</button>}
    </div>
  )
}

function OutlineTab({ data }: { data: ResearchDetail }) {
  if (!data.outline) return <p className="empty-note">No outline yet.</p>
  if ('kind' in data.outline) return <PlanTab plan={data.outline} />
  return (
    <div className="outline">
      <h3 className="section-title">{data.outline.title}</h3>
      <ol className="outline-list">
        {(data.sections || []).map((section, index) => (
          <li key={index}>
            <strong>{section.title}</strong>{section.truncated && <span className="objection-label"> cut short by the output limit</span>}
            <p className="muted small">{section.goal} From {section.sources.join(', ') || 'no lines'}.</p>
          </li>
        ))}
      </ol>
    </div>
  )
}

function PlanTab({ plan }: { plan: WriteupPlan }) {
  const language = plan.language.charAt(0).toUpperCase() + plan.language.slice(1)
  return (
    <div className="outline">
      <h3 className="section-title">{plan.title}</h3>
      <p className="muted small">{plan.kind.replace('_', ' ')}, {plan.scope === 'part' ? 'a part to paste into a paper' : 'a whole document'}, in {language}.</p>
      {plan.requirements.length > 0 && <>
        <p className="detail-label">Asked for</p>
        <ul className="muted small">{plan.requirements.map((item, index) => <li key={index}>R{index + 1}: {item}</li>)}</ul>
      </>}
      <p className="detail-label">Sections</p>
      <ol className="outline-list">
        {plan.sections.map((section, index) => (
          <li key={index}>
            <strong>{section.heading}</strong>
            <p className="muted small">{section.source === 'composed' ? 'Composed' : 'From the material'}{section.covers.length > 0 && ` (${section.covers.join(', ')})`}{section.parts.length > 0 && `; required parts ${section.parts.join(', ')}`}. {section.purpose}</p>
          </li>
        ))}
      </ol>
      {plan.problems.length > 0 && <>
        <p className="detail-label">Problems in the material</p>
        <ul className="muted small">{plan.problems.map((problem, index) => <li key={index}>{problem.inventory_id}: <Inline>{problem.what}</Inline></li>)}</ul>
      </>}
      {plan.needs.length > 0 && <>
        <p className="detail-label">Missing from the material</p>
        <ul className="muted small">{plan.needs.map((need, index) => (
          <li key={index}>{need.blocking && <span className="objection-label">Needed: </span>}{need.type}{need.concerns.length > 0 && ` (${need.concerns.join(', ')})`}: <Inline>{need.what}</Inline></li>
        ))}</ul>
      </>}
      {plan.notation.length > 0 && <>
        <p className="detail-label">Notation</p>
        <ul className="muted small">{plan.notation.map((item, index) => <li key={index}>{item.object}: {item.symbol}{item.also_written && ` (also written ${item.also_written})`}</li>)}</ul>
      </>}
    </div>
  )
}

type Sources = { id: string; path: string; sha256: string; content: string }[]

/** Ready or draft (the controller's gate), the review rounds, or the material a write-up waits for. */
function Readiness({ data }: { data: ResearchDetail }) {
  const [error, setError] = useState('')
  const [acting, setActing] = useState(false)
  const review = (action: 'run' | 'skip') => {
    setActing(true)
    setError('')
    api.writeupReview(data.id, action).catch((reason: Error) => setError(reason.message)).finally(() => setActing(false))
  }
  const unreviewed = data.review_pending || data.review_offer === 'offered' || data.review_offer === 'declined'
  const needs = (data.needs || []).filter((need) => need.blocking)
  if (data.status === 'needs_input') {
    return (
      <section className="aside-section">
        <h3 className="aside-title">Waiting for material</h3>
        <p className="small">Nothing was written: the material lacks what the document needs.</p>
        <ul className="issue-list">{needs.map((need, index) => <li key={index}>{need.type}{need.concerns.length > 0 && ` (${need.concerns.join(', ')})`}: <Inline>{need.what}</Inline></li>)}</ul>
        <p className="muted small">Write it anyway or stop, at the top of the page.</p>
      </section>
    )
  }
  if (!data.readiness) return null
  const reviews = data.reviews || []
  const candidates = data.candidates || []
  const kept = candidates.findIndex((candidate) => candidate.selected)
  return (
    <section className="aside-section">
      <h3 className="aside-title">{data.readiness === 'ready' ? (unreviewed ? 'Written, not reviewed' : 'Ready') : 'Draft'}</h3>
      <p className="small">{data.readiness === 'ready' ? (unreviewed ? 'It compiles. Its mathematical content was not reviewed.' : 'Every check passed. Read it before using it.') : 'Not ready to go into a paper:'}</p>
      {(data.gates || []).length > 0 && <ul className="issue-list">{(data.gates || []).map((gate, index) => <li key={index}><Inline>{gate.message}</Inline></li>)}</ul>}
      {reviews.length > 0 && <p className="muted small">Review: {reviews.length} check{reviews.length === 1 ? '' : 's'}, {data.review_round || 0} revision round{data.review_round === 1 ? '' : 's'}{kept >= 0 && candidates.length > 1 ? `; version ${kept + 1} of ${candidates.length} kept` : ''}.</p>}
      {data.review_offer === 'offered' && !data.running && <>
        <p className="small">Run a verification of its mathematical content?</p>
        <div className="job-actions">
          <button type="button" className="btn btn-small btn-primary" disabled={acting} onClick={() => review('run')}>Yes</button>
          <button type="button" className="btn btn-small" disabled={acting} onClick={() => review('skip')}>No</button>
        </div>
        {error && <ErrorNote>{error}</ErrorNote>}
      </>}
    </section>
  )
}

function Aside({ data, issues, cite, onCite, sources }: { data: ResearchDetail; issues: string[]; cite: string | null; onCite: (ref: string | null) => void; sources: Sources | null }) {
  const todo = (data.document?.match(/%\s*TODO/g) || []).length
  const templates = data.sources.filter((s) => s.id.startsWith('T'))
  return (
    <div className="ledger">
      {cite && <Passage refText={cite} data={data} sources={sources} onClose={() => onCite(null)} />}
      <Readiness data={data} />
      <section className="aside-section">
        <h3 className="aside-title">Checks</h3>
        <p className="small">{todo ? `${todo} TODO comment${todo === 1 ? '' : 's'} left for you to settle.` : data.document ? 'No TODO comments.' : 'Checks run once the document is assembled.'}</p>
        {issues.length > 0 && <ul className="issue-list">{issues.map((issue) => <li key={issue}><Inline>{issue}</Inline></li>)}</ul>}
      </section>
      <section className="aside-section">
        <h3 className="aside-title">Style</h3>
        <p className="small">{data.style ? <>Your saved style <strong>{data.style.label}</strong>.</>
          : data.style_checked ? <>No saved style fits: the usual style of the field. <a href="#/style">Learn your style</a>.</>
          : 'Chosen before writing.'}</p>
      </section>
      <section className="aside-section">
        <h3 className="aside-title">Template</h3>
        {templates.length ? (
          <>
            <p className="small">{templates.map((t) => t.path.split('/').pop()).join(', ')}</p>
            {data.macros && data.macros.length > 0 && <p className="macro-list">{data.macros.map((m) => <code key={m}>\{m}</code>)}</p>}
            {data.theorems && data.theorems.length > 0 && <p className="muted small">Environments: {data.theorems.join(', ')}</p>}
          </>
        ) : <p className="muted small">No template: standard amsart with amsmath and amsthm.</p>}
      </section>
    </div>
  )
}
