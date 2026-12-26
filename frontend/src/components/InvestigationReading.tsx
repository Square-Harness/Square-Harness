// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, apiFetch, type Chat, type RouteMode } from '../api'
import { answerProse, readInvestigationReport, type Finding, type ReportStep } from '../investigationText'
import { coverOf, workerName } from '../modeCalls'
import { taskReference } from '../outputs'
import { focusPage } from '../panels'
import { href, openWorkPanel, pageKey } from '../router'
import { useApp } from '../store'
import { taskNotice } from '../workNotice'
import { Glyph } from './Glyph'
import { Markdown } from './Markdown'
import { ScrollThumb } from './ScrollThumb'
import { Square } from './Square'
import './InvestigationReading.css'

function ModeMark({ mode }: { mode: RouteMode }) {
  const cover = coverOf(mode)
  return <span className={'investigation-mode-mark route-cover mode-' + cover} aria-hidden="true"><Glyph mode={cover} /></span>
}

type Plan = NonNullable<Chat['investigation']>
type PlanStep = Pick<Plan['tasks'][number], 'id' | 'mode' | 'objective' | 'after' | 'claim'> & { status?: string }

/** `over`: the investigation has ended, and no step waits for Resume any more. */
export function PlanSteps({ tasks, over, renderAfter }: { tasks: PlanStep[]; over: boolean; renderAfter?: (taskId: string) => ReactNode }) {
  const roots = tasks.filter(task => !task.after.length)
  return <ol className="investigation-steps">{tasks.map(task => <li key={task.id}>
    <ModeMark mode={task.mode as RouteMode} />
    <div><header><strong>{workerName(task.mode)}</strong>
      {task.status && <span>{stepState(task.status, over)}</span>}</header>
      <Markdown mathProse>{task.objective}</Markdown>
      {(task.after.length > 0 || roots.length > 1 || (task.claim && task.claim !== 'target')) && <p className="investigation-timing">{
        [task.after.length ? 'After ' + task.after.map(id => taskReference(tasks, id)).join(' and ') : roots.length > 1 ? (task.status && ['complete', 'skipped', 'failed'].includes(task.status) ? '' : 'Runs in parallel') : '',
         task.claim && task.claim !== 'target' ? 'Proof of a related statement' : ''].filter(Boolean).join(' · ')}</p>}
      {renderAfter?.(task.id)}
    </div>
  </li>)}</ol>
}

export function ConversationPlan({ plan, finished }: { plan: Plan; finished: boolean }) {
  const [choice, setChoice] = useState<boolean | null>(null)
  const open = choice ?? (!finished && !plan.tasks.some(task => task.status === 'complete'))
  if (plan.phase === 'clarification' || (!plan.statement && !plan.tasks.length && finished)) return null
  return <div className="entry message message-model investigation-plan-entry">
    <span className="in-margin speaker speaker-model mode-investigate" title="Investigation"><Glyph mode="investigate" /></span>
    <div className="message-body investigation-reading investigation-plan">
      <button type="button" className="investigation-plan-toggle" aria-expanded={open} onClick={() => setChoice(!open)}>
        <span className="investigation-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
        <strong>Research plan</strong>
        {plan.tasks.length > 0 && <small>{plan.tasks.length} {plan.tasks.length === 1 ? 'step' : 'steps'}</small>}
      </button>
      {open && <div className="investigation-plan-body">
        {plan.statement ? <ProposedStatement statement={plan.statement} />
          : <p role="status">Preparing the research plan…</p>}
        {plan.reading && <Markdown mathProse className="investigation-approach">{plan.reading}</Markdown>}
        {!!plan.tasks.length && <PlanSteps tasks={plan.tasks} over={finished} />}
        <button type="button" className="investigation-plan-link" onClick={() => openWorkPanel('plan', 'plan')}>View in notebook <span aria-hidden="true">→</span></button>
      </div>}
    </div>
  </div>
}

const evidenceLabel: Record<string, string> = {
  'passages read': 'Passages read', 'abstract only': 'Abstract only', 'record only': 'Bibliographic record only',
  'model-reviewed proof': 'A second reader found no gap in the proof', 'model-reviewed refutation': 'A second reader found no gap in the refutation',
  'lead (model-written)': 'Exploratory finding', 'ran': 'Experiment run',
}

const stateLabel: Record<string, string> = { complete: 'Finished', skipped: 'Skipped', failed: 'Interrupted', pending: 'Waiting', running: 'In progress', interrupted: 'Paused', stopped: 'Stopped' }
const stepState = (state: string, over: boolean) => stateLabel[over && state === 'interrupted' ? 'stopped' : state] || state

// The complete worker answer stays in source order. The reader scrolls long results
// and renders them progressively, without guessing which passages are conclusive.
function ResultExcerpt({ chatId, step }: { chatId: string; step: Pick<ReportStep, 'mode' | 'job'> & { excerpt?: string } }) {
  const region = useRef<HTMLDivElement>(null)
  const [text, setText] = useState<string | null>(null)
  useEffect(() => {
    const node = region.current
    if (!node || !step.job || !['explore', 'literature'].includes(step.mode)) return
    setText(null)
    const controller = new AbortController()
    const read = async () => {
      const literature = step.mode === 'literature'
      try {
        const url = literature ? api.researchReviewDownloadUrl(step.job) : '/api/chats/' + chatId + '/answers/' + step.job
        const response = await apiFetch(url, { signal: controller.signal })
        if (!response.ok) throw new Error('The native result is unavailable.')
        const body = literature ? await response.text() : (await response.json()).answer
        if (!controller.signal.aborted) setText(typeof body === 'string' && body.trim() ? body : '')
      } catch { if (!controller.signal.aborted) setText('') }
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); void read() }
    }, { rootMargin: '180px' })
    observer.observe(node)
    return () => { observer.disconnect(); controller.abort() }
  }, [chatId, step.mode, step.job])
  return <div ref={region} className="investigation-excerpt">
    {text && <div className="investigation-result" tabIndex={0}>
      <ScrollThumb />
      <Markdown mathProse>{text}</Markdown>
    </div>}
    {text === '' && (step.excerpt
      ? <details className="investigation-sources"><summary>Original unavailable · partial saved excerpt</summary>
          <Markdown mathProse>{step.excerpt}</Markdown></details>
      : <p className="muted small">The original result is unavailable.</p>)}
  </div>
}

export function humanReason(text: string) {
  if (text === 'No model-declared variant was registered for this slot.') return 'No separate statement was selected for this proof.'
  if (text === 'A prerequisite failed or was skipped.') return 'An earlier step this depended on was interrupted or skipped.'
  return text.replace(/^Model decision: /, '').replace(/^Model requested early stop: /, '')
}

function linkedResult(chat: string, job: string) {
  return href('free', chat, null, null, { tab: 'outputs', selected: job })
}

/** The page of the worker that did a step, by the job or the answer it saved (WorkerPage). */
function workerLink(chat: string, job: string) {
  const page = pageKey({ mode: 'worker', id: job })
  return { href: href('free', chat, null, null, { tab: 'page', selected: page }), onClick: () => focusPage(page) }
}

type ReadingStep = { id: string; mode: string; job?: string | null }

function ProposedStatement({ statement }: { statement: string }) {
  return <section className="investigation-first-reading"><h3>Statement proposed by the model</h3>
    <Markdown mathProse className="investigation-report-statement">{statement}</Markdown></section>
}

function VariantStatement({ title, statement, note }: { title: string; statement: string; note?: string }) {
  return <section className="investigation-first-reading"><h3>{title}</h3>
    <Markdown mathProse className="investigation-report-statement">{statement}</Markdown>
    {note && <Markdown mathProse className="investigation-step-note">{note}</Markdown>}</section>
}

// A target Proof whose statement was corrected before dispatch examined the correction, not the proposal.
function proposalExamined(tasks: { mode: string; claim?: string }[]) {
  return tasks.some(task => task.mode === 'prove' && task.claim === 'target')
}

function Conclusion({ reviewed, missing, subject, progress }: { reviewed: Finding[]; missing: boolean; subject: string; progress: string }) {
  if (!reviewed.length && !missing) return null
  const labels = new Set(reviewed.map(e => e.label))
  return <div className="investigation-conclusion">
    <Square variant={missing || labels.size > 1 ? 'uncertain' : reviewed[0]?.label === 'model-reviewed refutation' ? 'refuted' : 'reviewed'} size={18} />
    <div><strong>{[...labels].map(label => evidenceLabel[label] || label).join(' · ') || `No checked proof or refutation of the ${subject}`}</strong>
      <p>{missing ? progress : `It checked the ${subject}. The second reader is the same model: this is not a formal proof.`}</p></div>
  </div>
}

function reviewLine(reviews: string[], subject: string) {
  return reviews.length > 1 ? `The saved proof reviews disagree on the ${subject}.`
    : reviews[0] === 'model-reviewed refutation' ? `A Proof refutes the ${subject}, and a second reader found no gap in it.`
    : reviews[0] === 'model-reviewed proof' ? `A Proof proves the ${subject}, and a second reader found no gap in it.`
    : `No proof or refutation of the ${subject} that a second reader accepted yet.`
}

function FindingLinks({ steps, chat, covered }: { steps: ReadingStep[]; chat: string; covered?: string[] }) {
  const results = steps.filter(step => step.job)
  if (!results.length) return null
  return <nav className="investigation-readings" aria-label="Read supporting work">
    {results.map(step => <a key={step.id} {...workerLink(chat, step.job!)}>
      <ModeMark mode={step.mode as RouteMode} /><span>{taskReference(steps, step.id)}</span>
      {covered && !covered.includes(step.id) && <small>New</small>}
      <span aria-hidden="true" className="reading-arrow">→</span>
    </a>)}
  </nav>
}

export function WorkingAnswer({ plan, chatId }: { plan: Plan; chatId: string }) {
  const complete = plan.tasks.filter(task => task.status === 'complete')
  const reviews = plan.target_reviews
  const corrections = plan.corrections || []
  const showProposal = !corrections.length || proposalExamined(plan.tasks)
  const hasProof = plan.tasks.some(task => task.mode === 'prove')
  const reviewStatus = showProposal && reviews && (reviews.length || hasProof) ? reviewLine(reviews, 'proposed statement') : ''
  const text = answerProse(plan.synthesis, !!reviewStatus || !showProposal || !hasProof,
    [...corrections.filter(c => c.review), ...(plan.related || [])])
  if (!text && !complete.length) return null
  const covered = plan.synthesis_steps || []
  const names = plan.tasks.filter(task => covered.includes(task.id)).map(task => taskReference(plan.tasks, task.id))
  const waiting = complete.some(task => !covered.includes(task.id))
  const first = !text && complete.find(task => task.job_id && ['explore', 'literature'].includes(task.mode))
  return <div className="entry message message-model investigation-draft-entry">
    <span className="in-margin speaker speaker-model mode-investigate" title="Investigation"><Glyph mode="investigate" /></span>
    <article className="message-body investigation-reading investigation-report" aria-label="Working answer">
      <div className="investigation-answer-head"><h2>Working answer</h2>
        <small role="status"><Square variant={plan.can_stop ? 'paused' : 'running'} size={13} />{plan.can_stop ? 'Paused' : 'In progress'}</small></div>
      {showProposal && plan.statement && <ProposedStatement statement={plan.statement} />}
      {corrections.map(c => <VariantStatement key={c.id} title="Corrected statement" statement={c.statement}
        note={reviewLine(c.review ? [c.review] : [], 'corrected statement')} />)}
      {text && <Markdown className="investigation-synthesis" mathProse>{text}</Markdown>}
      {first && <section className="investigation-first-reading"><h3>From the {workerName(first.mode).toLowerCase()}</h3>
        <ResultExcerpt chatId={chatId} step={{ mode: first.mode as RouteMode, job: first.job_id! }} /></section>}
      <p className="investigation-coverage" aria-live="polite">{[
        names.length && text ? 'Based on ' + names.join(', ') + '.' : '',
        reviewStatus,
        plan.can_stop ? '' : !text ? 'The first findings are ready to read while the investigation brings them together.'
          : waiting ? 'Another finding is ready to read below.' : '',
      ].filter(Boolean).join(' ')}</p>
      {plan.related?.map(c => <VariantStatement key={c.id} title={'Related statement ' + c.id.slice(1)} statement={c.statement}
        note={reviewLine([c.review], 'related statement')} />)}
      <FindingLinks steps={plan.tasks.map(task => ({ ...task, job: task.status === 'complete' ? task.job_id || task.child_id : null }))}
        chat={chatId} covered={text ? covered : undefined} />
    </article>
  </div>
}

function Sources({ evidence, more }: { evidence: Finding[]; more?: string }) {
  return <details className="investigation-sources"><summary>{evidence.length} {evidence.length === 1 ? 'source' : 'sources'} listed</summary>
    <ul>{evidence.map((e, i) => <li key={i}><span>{e.summary || 'Source details unavailable'}</span>
      <small>{evidenceLabel[e.label] || e.label}</small></li>)}</ul>
    {more && <p className="muted small">{more.replace('native record', 'full review')}</p>}
  </details>
}

function EvidenceStep({ step, chat, tasks, anchor, corrected }: { step: ReportStep; chat: string; tasks: ReportStep[]; anchor: string; corrected: string[] }) {
  const { research } = useApp()
  const partialReview = step.mode === 'literature' && research?.some(item => item.id === step.job && item.status === 'partial')
  const experiments = step.evidence.filter(e => e.kind === 'E')
  const main = step.evidence.find(e => !['L', 'E'].includes(e.kind))
  const sources = step.evidence.filter(e => e.kind === 'L' || (e.kind === 'C' && e !== main))
  const scope = main?.qualifiers.filter(q => q !== 'worded by a model brief')
    .map(q => q === 'relative to pinned context' ? 'under the supplied assumptions' : q)
  return <li className="investigation-finding" id={anchor} tabIndex={-1}>
    <ModeMark mode={step.mode} />
    <div><header><strong>{workerName(step.mode)}</strong><span>{partialReview ? 'Partial review' : stepState(step.state, true)}</span>
      {step.job && <a className="investigation-result-link" {...workerLink(chat, step.job)}>{step.mode === 'prove' ? 'Read proof attempt' :
        step.mode === 'literature' ? 'Read literature review' : step.mode === 'explore' ? 'Read exploration' : 'Read result'} <span aria-hidden="true">→</span></a>}</header>
      {step.claim && step.claim !== 'target' && <small className="investigation-timing">{corrected.includes(step.claim) ? 'Corrected statement'
        : 'Related statement' + (step.claim === 'variant' ? '' : ' ' + step.claim.slice(1))}</small>}

      {main && <p className="investigation-evidence-label">{[evidenceLabel[main.label] || main.label, ...(scope || [])].join(' · ')}</p>}
      {step.job && ['explore', 'literature'].includes(step.mode) && <ResultExcerpt chatId={chat} step={step} />}
      {step.mode !== 'explore' && step.mode !== 'literature' && main?.summary && <Markdown mathProse>{main.summary}</Markdown>}
      {step.notes.filter(n => !/^\d+ further entries in the native record\.$/.test(n)).map((note, i) =>
        step.state === 'skipped' ? <details key={i} className="investigation-sources"><summary>Reason recorded at the time</summary>
          <Markdown>{taskNotice(humanReason(note), tasks)}</Markdown></details> :
          <Markdown key={i} className="investigation-step-note">{taskNotice(humanReason(note), tasks)}</Markdown>)}
      {sources.length > 0 && <Sources evidence={sources} more={step.notes.find(n => /^\d+ further entries in the native record\.$/.test(n))} />}
      {experiments.length > 0 && <details className="investigation-sources"><summary>{experiments.length} numerical {experiments.length === 1 ? 'experiment' : 'experiments'}</summary>
        <ul>{experiments.map((e, i) => <li key={i}><a href={linkedResult(chat, e.job)}>Experiment {i + 1}</a>
          <span>{e.summary || evidenceLabel[e.label] || e.label}</span></li>)}</ul></details>}
      {!step.job && !step.notes.length && !step.evidence.length && <p className="muted small">No finding was recorded for this step.</p>}
    </div>
  </li>
}

export function InvestigationReport({ content, chatId, synthesis, covered }: { content: string; chatId: string; synthesis?: string; covered?: string[] }) {
  const reportKey = useId()
  const report = useMemo(() => readInvestigationReport(content), [content])
  if (!report) return <Markdown className="answer">{content}</Markdown>
  const { reviewed, missingReview, statement, reason, corrected, related } = report
  const finished = report.work.filter(step => step.state === 'complete').length
  const skipped = report.work.filter(step => step.state === 'skipped').length
  const progress = [(finished === 1 ? '1 step finished' : finished + ' steps finished'), skipped ? skipped + ' skipped' : ''].filter(Boolean).join(' · ')
  const activeSteps = report.work.filter(step => step.job)
  const reviewedVariants = [...corrected, ...related].filter(c => c.reviewed.length)
  const narrative = answerProse(synthesis || report.synthesis, !!reviewed.length || missingReview, reviewedVariants)
  const allReviewed = [...reviewed, ...reviewedVariants.flatMap(c => c.reviewed)]
  const partial = !!covered && report.work.some(step => !covered.includes(step.id) &&
    (step.state === 'complete' || allReviewed.some(entry => entry.job === step.job)))
  const correctedIds = corrected.map(c => c.id)
  const evidence = <ul className="investigation-steps">{report.work.map(step => <EvidenceStep key={step.id} step={step} chat={chatId}
    tasks={report.work} anchor={reportKey + step.id} corrected={correctedIds} />)}</ul>
  const corrections = corrected.map(c => <div key={c.id}>
    <VariantStatement title="Corrected statement" statement={c.statement} note={c.note} />
    <Conclusion reviewed={c.reviewed} missing={c.missingReview} subject="corrected statement" progress={progress} /></div>)
  const onlyCorrected = corrected.length > 0 && !proposalExamined(report.work)
  // The question as it was asked is not printed a second time as the statement proposed for it.
  const asAsked = !!statement && [report.original, report.selected].some(text => text?.trim() === statement.trim())
  const trust = <Conclusion reviewed={reviewed} missing={missingReview && report.work.some(step => step.mode === 'prove')}
    subject={asAsked ? 'question as you asked it' : 'proposed statement'} progress={progress} />
  return <article className="investigation-reading investigation-report" aria-label="Investigation report">
    <h2>{narrative ? 'Research answer' : 'Investigation report'}</h2>
    {/* What was asked for comes first: what was checked of it, the answer, then the statement it is about. */}
    {narrative && !onlyCorrected && trust}
    {narrative && <>
      {partial && <p className="investigation-coverage">This answer covers part of the investigation. The other findings are available below.</p>}
      <Markdown className="investigation-synthesis" mathProse>{narrative}</Markdown>
      <FindingLinks steps={report.work} chat={chatId} />
    </>}
    {report.selected && report.selected !== report.original && <section className="investigation-first-reading"><h3>Selected question</h3>
      <Markdown mathProse>{report.selected}</Markdown></section>}
    {onlyCorrected ? <>
      {corrections}
      {statement && <details className="investigation-sources"><summary>Statement first proposed by the model</summary>
        <Markdown mathProse className="investigation-report-statement">{statement}</Markdown></details>}
    </> : <>
      {statement && !asAsked && <ProposedStatement statement={statement} />}
      {!narrative && trust}
      {corrections}
    </>}
    {!narrative && activeSteps.length > 1 && <nav className="investigation-jumps" aria-label="Jump to a finding">
      {activeSteps.map(step => <button key={step.id} type="button" onClick={() => {
        const finding = document.getElementById(reportKey + step.id)
        finding?.focus({ preventScroll: true }); finding?.scrollIntoView({ block: 'start' })
      }}>{taskReference(report.work, step.id)} <span aria-hidden="true">↓</span></button>)}
    </nav>}
    {reason && !/^The (?:approved )?research plan finished\.$/.test(reason) && <Markdown>{taskNotice(humanReason(reason), report.work)}</Markdown>}
    {related.map(c => <div key={c.id}>
      <VariantStatement title={'Related statement ' + c.id.slice(1)} statement={c.statement} note={c.note} />
      <Conclusion reviewed={c.reviewed} missing={c.missingReview} subject="related statement" progress={progress} /></div>)}
    {report.variants && <section><h3 className="investigation-subhead">Related statements</h3><Markdown mathProse>{report.variants}</Markdown></section>}
    {report.work.length > 0 && (narrative ? <details className="investigation-sources"><summary>Evidence and scope</summary>{evidence}</details>
      : <section><h3 className="investigation-subhead">Findings</h3>{evidence}</section>)}
    {report.original && <details className="investigation-sources"><summary>Original request</summary><Markdown mathProse>{report.original}</Markdown></details>}
  </article>
}
