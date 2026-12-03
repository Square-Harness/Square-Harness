// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useMemo, useState, type ReactNode } from 'react'
import { api, type ResearchDetail, type WriteupPlan } from '../api'
import { ErrorNote, Loading, Tabs, UsageMeters, WorkProgressNote, useLoad } from '../components/common'
import { PauseIcon, PlayIcon } from '../components/Icons'
import { StopTurn } from '../components/JobActions'
import { Inline, Markdown } from '../components/Markdown'
import { researchLook, researchResumable, Square, type Variant } from '../components/Square'
import { ago } from '../format'
import { isPanelHidden } from '../panels'
import { go, href, useRouteValue } from '../router'
import { activeTasks, capacityFull, taskForJob } from '../concurrency'
import { useApp, useTick } from '../store'
import { Files } from './ProofView'
import { flaggedCitations, Passage, SourcesTab } from './ResearchView'
import { ActivityLog, ArtifactViewer, BusyNote, JobAside, JobFrame, ROLES, StreamBody, Thinking, useJobClass, useLiveStream, type Embedded } from './shared'

const STEPS = ['style', 'outline', 'draft', 'compile', 'review', 'export']
const CONVERSION_STEPS = ['convert_markdown', 'compile', 'export']
const STEP_NAMES: Record<string, string> = {
  style: 'Style', outline: 'Outline', draft: 'Writing', review: 'Review', compile: 'Compile', repair: 'Repair', export: 'Export', done: 'Done',
  convert_markdown: 'Convert Markdown',
}

export function WriteupView({ id, tab, embedded }: { id: string; tab: string | null; embedded?: Embedded }) {
  const tick = useTick(id)
  const app = useApp()
  const from = useRouteValue((route) => route.from)
  const { data, error } = useLoad(() => api.research(id), [id, tick])
  const sources = useLoad(() => api.researchSources(id), [id, tick])
  const [artifact, setArtifact] = useState<string | null>(null)
  const [cite, setCite] = useState<string | null>(null)
  const active = tab || 'document'
  const jobClass = useJobClass()
  const task = taskForJob(app.snapshot, 'research', id)?.task || data?.owner_task || (data?.running && from ? activeTasks(app.snapshot).find((entry) => entry.task.kind === 'chat' && entry.task.target === from)?.task : undefined)
  const ours = !!data?.running && !!task && ['starting', 'running', 'pausing'].includes(task.state)
  const goTab = (next: string | null) => embedded ? embedded.onTab(next) : go('writeup', id, next)
  const openCite = (ref: string) => {
    setCite(ref)
    if (embedded || isPanelHidden('aside') || window.matchMedia('(max-width: 1179px)').matches) goTab('checks')
  }
  if (!data) {
    return <div className="sheet paper"><div className="sheet-inner">{error ? <ErrorNote>{error}</ErrorNote> : <Loading />}</div></div>
  }
  const issues = [...new Set([...data.citation_issues, ...data.warnings])]
  const aside = <Aside data={data} issues={issues} cite={cite} onCite={setCite} sources={sources.data?.sources || null} />
  return (
    <JobFrame embedded={embedded} jobClass={jobClass} aside={<JobAside label="Checks">{aside}</JobAside>}
      after={artifact && <ArtifactViewer job="research" id={id} name={artifact} onClose={() => setArtifact(null)} />}>
          <Header data={data} ours={ours} pausing={task?.state === 'pausing'} />
          <Tabs active={active} onChange={(next) => goTab(next === 'document' ? null : next)} tabs={[
            { id: 'document', label: 'Document' },
            { id: 'checks', label: 'Checks', badge: issues.length || undefined, narrowOnly: !embedded },
            { id: 'compile', label: 'Compile', badge: data.compile?.errors.length || undefined },
            { id: 'review', label: 'Model review', hidden: !data.review },
            { id: 'outline', label: 'Outline', hidden: !data.outline },
            { id: 'sources', label: 'Sources', badge: data.sources.length || undefined },
            { id: 'files', label: 'Files', badge: data.artifacts.length || undefined },
          ]} />
          {active === 'document' && <DocumentTab data={data} ours={ours} onCite={openCite} />}
          {active === 'checks' && <div className="ledger-tab">{aside}</div>}
          {active === 'compile' && <CompileTab data={data} onArtifact={setArtifact} />}
          {active === 'review' && <Markdown>{data.review}</Markdown>}
          {active === 'outline' && <OutlineTab data={data} />}
          {active === 'sources' && <>{sources.error ? <><ErrorNote>{sources.error}</ErrorNote><button type="button" className="btn" onClick={sources.reload}>Retry loading sources</button></> : <SourcesTab data={data} sources={sources.data?.sources || null} />}</>}
          {active === 'files' && <Files names={data.artifacts} onOpen={setArtifact} />}
    </JobFrame>
  )
}

function Header({ data, ours, pausing }: { data: ResearchDetail; ours: boolean; pausing: boolean }) {
  const app = useApp()
  const look = researchLook(data.status, data.running)
  const [error, setError] = useState('')
  const busy = capacityFull(app.snapshot, app.status)
  const from = useRouteValue((route) => route.from)
  const ownTask = taskForJob(app.snapshot, 'research', data.id)?.task || data.owner_task || (data.running && from ? activeTasks(app.snapshot).find((entry) => entry.task.kind === 'chat' && entry.task.target === from)?.task : undefined)
  const queued = app.snapshot.queue.some((item) => item.target === data.id)
  const resumable = data.progress?.resumable ?? researchResumable(data.status)
  const act = (action: Promise<unknown>) => { setError(''); action.catch((reason: Error) => setError(reason.message)) }
  const phase = data.phase === 'repair' || data.phase === 'assemble' ? 'compile'
    : data.phase === 'check' || data.phase === 'revise' || data.phase === 'select' ? 'review' : data.phase
  const steps = data.conversion_source ? CONVERSION_STEPS : STEPS
  const current = steps.indexOf(phase)
  return (
    <header className="job-head">
      <div className="job-status">
        <Square variant={look.variant} size={18} label={look.label} />
        <span className="job-status-label">{look.label}</span>
        <span className="job-stop">{String(data.variant) === 'summary' ? 'Summary' : 'Write-Up'}</span>
      </div>
      <div className="job-goal"><Markdown>{data.goal}</Markdown></div>
      <ol className="phases phases-wide" aria-label="Workflow">
        {steps.map((step, index) => {
          const variant: Variant = index < current || data.phase === 'done' ? 'complete' : index === current ? (data.running ? 'running' : 'paused') : 'ready'
          return <li key={step} className={'phase phase-' + variant}><Square variant={variant} size={10} />{step === 'compile' && data.phase === 'repair' ? 'Repair' : STEP_NAMES[step]}</li>
        })}
      </ol>
      <WorkProgressNote progress={data.progress} status={data.status} running={data.running} taskId={ownTask?.id} />
      <details className="job-settings-note">
        <summary>Run details</summary>
        <div className="job-facts">
          {data.sources.map((source) => <span key={source.id} className="fact-file">{source.path}</span>)}
          <span>{String(data.settings.model)}</span>
          <span>Started {ago(data.created_at)}</span>
        </div>
      </details>
      {(data.outputs?.tex || data.outputs?.download || data.outputs?.source || data.compile?.pdf) && (
        <div className="outputs">
          {data.outputs?.tex && <span className="output-file">Saved as <code>{data.outputs.tex}</code>{typeof data.outputs.pdf === 'string' && <>, <code>{data.outputs.pdf}</code></>}{data.outputs.body && <> and the body alone, <code>{data.outputs.body}</code>,</>} in your folder</span>}
          {data.compile?.pdf && <a className="btn btn-small btn-primary" href={api.researchPdfDownloadUrl(data.id)} download>Download PDF</a>}
          {data.outputs?.source && <a className={'btn btn-small' + (data.compile?.pdf ? '' : ' btn-primary')} href={api.researchSourceUrl(data.id)} download={data.outputs.source}>Sources (.zip)</a>}
          {data.outputs?.download && <a className={'btn btn-small' + (data.compile?.pdf || data.outputs.source ? '' : ' btn-primary')} href={api.researchTexUrl(data.id)} download={data.outputs.download} title="Only the main LaTeX file. Images and template files must be beside it to compile; use Sources (.zip) for the complete bundle.">Main .tex only</a>}
          {data.outputs?.download && data.outputs.body && <a className="btn btn-small" href={api.researchBodyUrl(data.id)} download={data.outputs.body} title="The text alone, without preamble, title or bibliography: paste it into your paper or \input it. Definitions it needs are listed at its top.">Body .tex</a>}
          {data.compile?.pdf && <a className="btn btn-small btn-quiet" href={api.researchPdfUrl(data.id)} target="_blank" rel="noopener">Open the PDF</a>}
        </div>
      )}
      <div className="job-actions">
        {ours ? (
          <button type="button" className="btn" disabled={pausing} onClick={() => act(api.pause(ownTask!.id))}>{pausing ? <PlayIcon size={16} /> : <PauseIcon size={16} />} {pausing ? 'Pausing…' : 'Pause'}</button>
        ) : resumable ? (
          <button type="button" className="btn btn-primary" disabled={queued} onClick={() => act(api.resumeResearch(data.id, true))}>
            <PlayIcon size={16} /> {queued ? 'Waiting in the queue' : busy ? 'Queue resume' : 'Resume saved work'}
          </button>
        ) : null}
        {ours && <StopTurn task={ownTask} onError={setError} />}
        {data.running && (ownTask?.kind === 'chat' || from) && <span className="muted">Running for the Assistant in <a href={href('free', ownTask?.kind === 'chat' ? ownTask.target : from)}><Inline mathProse limit={80}>{app.chats?.find((chat) => chat.id === (ownTask?.target || from))?.title || 'the conversation'}</Inline></a>.</span>}
      </div>
      {!ours && busy && resumable && !queued && <BusyNote queue />}
      <ErrorNote>{error}</ErrorNote>
    </header>
  )
}

function DocumentTab({ data, ours, onCite }: { data: ResearchDetail; ours: boolean; onCite: (ref: string) => void }) {
  const flagged = flaggedCitations(data)
  const errorLines = new Set((data.compile?.errors || []).filter((e) => e.file === 'document.tex' && e.line).map((e) => e.line as number))
  return (
    <div className="document">
      {data.running && data.live && <LiveWriteup id={data.id} role={data.live.role} file={data.live.file} ours={ours} owner={data.owner_task} />}
      {data.document ? (
        <>
          <p className="caveat">{data.conversion_source ? 'Converted from the saved Markdown source.' : data.document.includes('% src:')
            ? <>Model draft. Each <code>% src</code> mark opens the note lines a paragraph came from; red ones cite lines that were never read. TODO comments are left for you.</>
            : <>Model draft: read it before using it. <code>% TODO</code> comments mark points for you to settle.</>}</p>
          <TexSource text={data.document} onCite={onCite} flagged={flagged} errorLines={errorLines} />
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

function LiveWriteup({ id, role, file, ours, owner }: { id: string; role: string; file: string; ours: boolean; owner?: ResearchDetail['owner_task'] }) {
  const stream = useLiveStream('research', id, file)
  const app = useApp()
  return (
    <div className="live" id="live">
      <p className="live-head"><Square variant="running" size={14} /> {ROLES[role === 'plan' ? 'outline' : role]?.active || role}</p>
      {ours && <ActivityLog items={taskForJob(app.snapshot, 'research', id)?.activity || activeTasks(app.snapshot).find((entry) => entry.task.id === owner?.id)?.activity || []} />}
      {role === 'plan' ? <StreamBody stream={stream} role="outline" live />
        : role === 'fidelity' ? <StreamBody stream={stream} role="fidelity" live />
        : <>
          <Thinking text={stream.thinking} live={!stream.text} />
          <pre className="source tex live-tex">{stream.text || (stream.thinking ? 'Thinking before writing…' : 'Waiting for the first tokens…')}</pre>
        </>}
    </div>
  )
}

// A light LaTeX highlighter: commands, comments, TODOs and the provenance marks.
function highlight(line: string): ReactNode[] {
  const parts: ReactNode[] = []
  const comment = line.search(/(?<!\\)%/)
  const code = comment >= 0 ? line.slice(0, comment) : line
  code.split(/(\\[A-Za-z@]+)/).forEach((piece, index) => {
    if (!piece) return
    parts.push(piece.startsWith('\\') ? <span key={index} className="tex-command">{piece}</span> : piece)
  })
  if (comment >= 0) {
    const text = line.slice(comment)
    parts.push(<span key="comment" className={/%\s*TODO/.test(text) ? 'tex-todo' : 'tex-comment'}>{text}</span>)
  }
  return parts
}

export function TexSource({ text, onCite, flagged, errorLines }: { text: string; onCite: (ref: string) => void; flagged: Set<string>; errorLines: Set<number> }) {
  const lines = useMemo(() => text.split('\n'), [text])
  return (
    <pre className="source tex">
      {lines.map((line, index) => {
        const provenance = line.match(/^(\s*)%\s*src:\s*(.*)$/)
        const refs = provenance ? [...provenance[2].matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]) : []
        return (
          <div key={index} className={'source-line' + (errorLines.has(index + 1) ? ' source-error' : '') + (provenance ? ' source-provenance' : '')}>
            <span className="source-number">{index + 1}</span>
            <span className="source-text">
              {provenance ? (
                <>
                  {provenance[1]}<span className="tex-comment">% from </span>
                  {refs.length ? refs.map((ref) => (
                    <button key={ref} type="button" className={'cite' + (flagged.has(ref) ? ' cite-flagged' : '')} onClick={() => onCite(ref)}>{ref}</button>
                  )) : <span className="tex-comment">{provenance[2]}</span>}
                </>
              ) : (line ? highlight(line) : ' ')}
            </span>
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
      {result.pdf && <p><a className="btn" href={api.researchPdfUrl(data.id)} target="_blank" rel="noopener">Open the PDF</a></p>}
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
        <ul className="muted small">{plan.problems.map((problem, index) => <li key={index}>{problem.inventory_id}: {problem.what}</li>)}</ul>
      </>}
      {plan.needs.length > 0 && <>
        <p className="detail-label">Missing from the material</p>
        <ul className="muted small">{plan.needs.map((need, index) => (
          <li key={index}>{need.blocking && <span className="objection-label">Needed: </span>}{need.type}{need.concerns.length > 0 && ` (${need.concerns.join(', ')})`}: {need.what}</li>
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
  const decide = (action: 'waive' | 'stop') => {
    setActing(true)
    setError('')
    api.writeupNeeds(data.id, action).catch((reason: Error) => setError(reason.message)).finally(() => setActing(false))
  }
  const review = (action: 'run' | 'skip') => {
    setActing(true)
    setError('')
    api.writeupReview(data.id, action).catch((reason: Error) => setError(reason.message)).finally(() => setActing(false))
  }
  const unreviewed = data.review_offer === 'offered' || data.review_offer === 'declined'
  const needs = (data.needs || []).filter((need) => need.blocking)
  if (data.status === 'needs_input') {
    return (
      <section className="aside-section">
        <h3 className="aside-title">Waiting for material</h3>
        <p className="small">Nothing was written: the material lacks what the document needs.</p>
        <ul className="issue-list">{needs.map((need, index) => <li key={index}>{need.type}{need.concerns.length > 0 && ` (${need.concerns.join(', ')})`}: {need.what}</li>)}</ul>
        <p className="muted small">Provide it in the conversation and ask again, or write it anyway: what is missing becomes points to check.</p>
        <div className="job-actions">
          <button type="button" className="btn btn-small btn-primary" disabled={acting} onClick={() => decide('waive')}>Write anyway</button>
          <button type="button" className="btn btn-small" disabled={acting} onClick={() => decide('stop')}>Stop</button>
        </div>
        {error && <ErrorNote>{error}</ErrorNote>}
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
      {(data.gates || []).length > 0 && <ul className="issue-list">{(data.gates || []).map((gate, index) => <li key={index}>{gate.message}</li>)}</ul>}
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
  const b = data.budget
  const todo = (data.document?.match(/%\s*TODO/g) || []).length
  const templates = data.sources.filter((s) => s.id.startsWith('T'))
  return (
    <div className="ledger">
      {cite && <Passage refText={cite} data={data} sources={sources} onClose={() => onCite(null)} />}
      <Readiness data={data} />
      <section className="aside-section">
        <h3 className="aside-title">Checks</h3>
        <p className="small">{todo ? `${todo} TODO comment${todo === 1 ? '' : 's'} left for you to settle.` : data.document ? 'No TODO comments.' : 'Checks run once the document is assembled.'}</p>
        {issues.length > 0 && <ul className="issue-list">{issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>}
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
      <section className="aside-section">
        <h3 className="aside-title">Usage</h3>
        <UsageMeters budget={b} />
      </section>
    </div>
  )
}
