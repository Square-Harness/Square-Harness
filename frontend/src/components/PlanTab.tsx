// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useMemo, useState } from 'react'
import { type AgentLane } from '../agents'
import { openLane, useLanes } from './AgentGroup'
import { api, type Chat } from '../api'
import { chatWork, taskById } from '../concurrency'
import { count, duration, plural } from '../format'
import { answerProse } from '../investigationText'
import { humanReason, InvestigationReport, PlanSteps } from './InvestigationReading'
import { workerName } from '../modeCalls'
import { taskReference } from '../outputs'
import { taskNotice } from '../workNotice'
import { openWorkPanel } from '../router'
import { conversationAction, useApp, useNow } from '../store'
import { guideOf } from '../workerGuide'
import { lineOf, pausedAt, STATE_WORDS, stoppedAt, type RunState, type Step } from '../workerSteps'
import { CopyButton, ErrorNote, UsageMeters } from './common'
import { PauseIcon, PlayIcon, StopIcon } from './Icons'
import { pauseAllTitle, stopAllTitle } from './JobActions'
import { Inline, Markdown, MathMacrosProvider } from './Markdown'
import { HowItWorks, SkillTab, WorkerResult, type SkillViews, type ViewId } from './SkillTab'
import type { Variant } from './Square'

type Plan = NonNullable<Chat['investigation']>
type Task = Plan['tasks'][number]

const ENDS: Partial<Record<string, RunState>> = { done: 'done', stopped: 'stopped', declined: 'stopped', clarification: 'stopped', failed: 'failed', refused: 'failed' }
const stateOf = (plan: Plan): RunState => ENDS[plan.phase] || (!plan.current ? 'stopped' : plan.can_stop ? 'paused' : 'working')

const settled = (task: Task) => ['complete', 'failed', 'skipped'].includes(task.status)
const named = (mode: string, a = 'a') => (mode === 'explore' ? a + 'n ' : a + ' ') + workerName(mode)

/** The square of an ended investigation: what the saved proof reviews of its statement say, when there is one. */
function endSquare(plan: Plan): Variant {
  const reviews = new Set(plan.target_reviews?.length ? plan.target_reviews : plan.corrections?.flatMap((item) => item.review || []))
  if (!reviews.size) return 'complete'
  return reviews.size > 1 ? 'uncertain' : reviews.has('model-reviewed refutation') ? 'refuted' : 'reviewed'
}

/** One task of the plan as a step: its worker, its objective, and what the plan or its worker's record says of it. */
function taskStep(task: Task, tasks: Task[], state: RunState, lane?: AgentLane): Step {
  const title = <>{workerName(task.mode)}: <Inline mathProse>{task.objective}</Inline></>
  const cut = state === 'stopped' || state === 'failed'
  const because = (word: string) => task.reason ? <>{word}: <Inline>{taskNotice(humanReason(task.reason), tasks)}</Inline></> : word
  // Paused or ended, a task still marked as running is not running any more.
  switch (task.status === 'running' && state !== 'working' ? 'interrupted' : task.status) {
    case 'complete': return { title, line: lane && lineOf(lane.steps.now), kind: 'done', gap: lane?.result.variant === 'gap' }
    case 'running': return { title, line: lane?.step, kind: 'now' }
    // The user can stop one worker and let the others go on: that is no error.
    case 'failed': return lane?.state === 'stopped' ? { title, line: lane.step, kind: 'skipped' }
      // While the others go on, a task that broke is over, not under way.
      : { title, line: because('Stopped by an error'), kind: cut || state === 'done' ? 'failed' : 'skipped' }
    case 'skipped': return { title, line: because('Skipped'), kind: cut ? 'next' : 'skipped' }
    case 'interrupted': return { title, line: cut || state === 'done' ? 'Interrupted' : 'Paused', kind: state === 'working' ? 'next' : state === 'done' ? 'skipped' : 'now' }
    default: return { title, line: task.after.length ? 'After ' + task.after.map((id) => taskReference(tasks, id)).join(' and ') : undefined, kind: 'next' }
  }
}

/** The steps of an investigation: its plan, one step for each task, its report. `at`: the name of the step it stands at. */
function planSteps(plan: Plan, state: RunState, reported: boolean, lanes: AgentLane[]): { steps: Step[]; at?: string } {
  const { tasks } = plan
  const report: Step = { title: 'Report', kind: reported ? 'done' : tasks.length && tasks.every(settled) ? 'now' : 'next',
    line: reported && tasks.length && state === 'stopped' ? 'On the evidence collected before the stop' : undefined }
  if (!tasks.length) return { at: 'Plan the work', steps: [{ title: 'Plan the work', kind: state === 'failed' ? 'failed' : 'now' }, report] }
  const under = tasks.find((task) => task.status === 'running' || task.status === 'interrupted')
  return { at: under ? taskReference(tasks, under.id) : report.kind === 'now' ? 'Report' : undefined, steps: [
    { title: 'Plan the work', kind: 'done', line: tasks.length === 1 ? `One step: ${named(tasks[0].mode)}`
      : `${count(tasks.length)} steps: ${tasks.map((task) => workerName(task.mode)).join(', ')}` },
    ...tasks.map((task) => taskStep(task, tasks, state, lanes.find((lane) => lane.id === task.child_id))), report] }
}

/** The sentence under the state: the tasks under way, or how the investigation ended. */
function sentence(plan: Plan, state: RunState, at: string | undefined, reported: boolean) {
  const { tasks } = plan
  if (state === 'paused') return pausedAt(at)
  if (state === 'stopped') return stoppedAt(at, reported)
  if (state === 'done') return reported ? 'The report is ready.' : 'The work is finished.'
  if (state === 'failed') return (plan.phase === 'refused' ? 'It could not turn the question into a plan. State the question more precisely and ask again.' : 'An error ended the work.')
    + (reported ? ' The report below says what it has.' : '')
  if (!tasks.length) return 'Planning the work.'
  const running = tasks.filter((task) => task.status === 'running')
  if (running.length === 1) return <>{named(running[0].mode, 'A')} is running: <Inline mathProse>{running[0].objective}</Inline></>
  if (running.length) return `${count(running.length)} steps are running: ${running.map((task) => taskReference(tasks, task.id)).join(', ')}.`
  return tasks.every(settled) ? 'Writing the report.' : 'Starting the next step.'
}

/** Pause and Stop (or Resume and Stop): an investigation is the conversation's own work, so they are its controls. */
function PlanControls({ chat, state, onError }: { chat: Chat; state: RunState; onError: (message: string) => void }) {
  const conversation = useApp().conversationStates[chat.id] ?? chat.conversation_state
  if (!conversation) return null
  const { controls, version } = conversation
  const act = (action: 'pause' | 'resume' | 'stop') => { onError(''); conversationAction(chat.id, action, version).catch((reason: Error) => onError(reason.message)) }
  return <>
    {state === 'paused' ? controls.resume_all && <button type="button" className="btn btn-primary" title="Resumes every paused job of this conversation"
      onClick={() => act('resume')}><PlayIcon size={16} /> Resume all</button>
      : <button type="button" className="btn" disabled={!controls.pause_all} title={pauseAllTitle('this conversation')}
        onClick={() => act('pause')}><PauseIcon size={16} /> Pause all</button>}
    <button type="button" className="btn btn-delete" disabled={!controls.stop_all} onClick={() => act('stop')}
      title={stopAllTitle('this conversation') + ' The investigation reports on the evidence collected so far.'}><StopIcon size={16} /> Stop all</button>
  </>
}

/** The Investigation tab: the page of every worker (SkillTab), for the conversation's own plan of work. `view` and
 * `onView`: its view, kept in the address. */
export function PlanTab({ chat, view, onView }: { chat: Chat; view: ViewId; onView: (view: ViewId) => void }) {
  const investigation = chat.investigation
  const { status, snapshot, conversationStates } = useApp()
  const work = chatWork(snapshot, chat.id)
  const lanes = useLanes(chat)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  // The saved working time goes on from the moment it was read, until the next one is saved.
  const now = useNow()
  const spent = investigation?.usage?.seconds.used
  const read = useMemo(() => Date.now(), [spent])
  if (!investigation) return <p className="empty-note">No investigation has been registered for this conversation.</p>
  const ceiling = investigation.ceiling || {}
  const activeRun = investigation.current && investigation.approved && investigation.phase === 'running'
  const stoppingAllowed = investigation.current && (investigation.can_stop || (!!work.active && activeRun))
  async function stop() {
    if (!investigation || !stoppingAllowed || pending) return
    setPending(true)
    setError('')
    try {
      if (work.active && activeRun) {
        const taskId = work.active.task.id
        await conversationAction(chat.id, 'pause', conversationStates[chat.id]?.version ?? chat.conversation_state?.version)
        const deadline = Date.now() + 90_000
        while (taskById(await api.task(), taskId)) {
          if (Date.now() >= deadline) throw new Error('The workers are still pausing. Try again when their checkpoints are saved.')
          await new Promise(resolve => setTimeout(resolve, 900))
        }
      }
      await api.stopInvestigation(chat.id, investigation.id)
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setPending(false)
    }
  }
  const state = stateOf(investigation)
  const open = state === 'working' || state === 'paused'
  const tasks = investigation.tasks
  const finished = tasks.filter(task => task.status === 'complete').length
  const report = chat.transcript.filter(item => item.investigation_id === investigation.id && item.content).at(-1)
  const { steps, at } = planSteps(investigation, state, !!report, lanes)
  const answer = open && answerProse(investigation.synthesis, false)
  const workers = tasks.flatMap(task => lanes.find(lane => lane.id === task.child_id) || [])
  const models = [...new Set(workers.flatMap(lane => lane.model || []))].map(id => status?.model_choices?.find(choice => choice.id === id)?.name || id)
  const usage = investigation.usage
  // The message that asked for it: the first of its chain, which its report names, or its run while it goes on.
  const chain = report?.chain ?? (conversationStates[chat.id] ?? chat.conversation_state)?.runs.find(run => run.kind === 'investigation')?.for
  const request = chain && chat.transcript.find(item => item.role === 'user' && item.chain === chain)?.content
  const events = workers.flatMap(lane => [{ time: lane.started_at, text: 'started' }, { time: lane.ended_at, text: 'ended' }]
    .flatMap(({ time, text }) => time ? [{ time, text: `${taskReference(tasks, tasks.find(task => task.child_id === lane.id)!.id)} ${text}` }] : []))
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
  const views: SkillViews = {
    result: { content: <WorkerResult state={state} steps={steps}
      saved={answer ? { label: investigation.target_reviews?.length ? 'Settled so far' : 'Working answer', content: <Markdown mathProse>{answer}</Markdown> } : null}>
      {report && !open && <InvestigationReport content={report.content} chatId={chat.id} synthesis={report.synthesis} covered={report.synthesis_steps} />}
    </WorkerResult> },
    plan: { count: tasks.length, content: <section className="work-tab-content work-plan">
      <div className="work-section-head"><h3>Statement proposed by the model</h3></div>
      {investigation.statement ? <div className="work-question"><Markdown mathProse>{investigation.statement}</Markdown></div> :
        <p className="muted">{open ? 'Preparing the statement…' : 'No statement was saved.'}</p>}
      {tasks.length > 0 && <>
        <div className="work-section-head work-step-head"><h3>Planned work</h3>
          <small>{finished ? finished + ' of ' + tasks.length + ' finished' : plural(tasks.length, 'step')}</small></div>
        <PlanSteps tasks={tasks} over={!open} renderAfter={id => {
          const task = tasks.find(item => item.id === id)
          if (!task) return null
          const lane = lanes.find(item => item.id === task.child_id)
          return <>
            {task.reason && task.status !== 'complete' && <Markdown className="work-step-note">{taskNotice(humanReason(task.reason), tasks)}</Markdown>}
            {lane && <button type="button" className="work-text-link" onClick={() => openLane(lane)}>Open its page <span aria-hidden="true">→</span></button>}
          </>
        }} />
      </>}
      {report && <button type="button" className="btn btn-small" onClick={() => openWorkPanel('outputs', investigation.id)}>
        Read investigation report <span aria-hidden="true">→</span>
      </button>}
      {stoppingAllowed && <button type="button" className="btn work-stop" disabled={pending} onClick={stop}>{pending ? 'Preparing the report…' : 'Stop and report'}</button>}
    </section> },
    details: { content: <>
      {(request || models.length > 0 || usage) && <dl className="sk-kv">
        {request && <><dt>Request</dt><dd><Inline>{request}</Inline></dd></>}
        {models.length > 0 && <><dt>{models.length > 1 ? 'Models' : 'Model'}</dt><dd>{models.join(', ')}</dd></>}
        {!!usage?.tokens.used && <><dt>Tokens written</dt><dd>{count(usage.tokens.used)}</dd></>}
        {!!usage?.input_tokens?.used && <><dt>Tokens read</dt><dd>{count(usage.input_tokens.used)}</dd></>}
      </dl>}
      {(Object.keys(ceiling).length > 0 || usage) && <div className="work-tab-content"><details className="work-fold work-resources">
        <summary>Time and usage</summary>
        {Object.keys(ceiling).length > 0 && <div className="work-plan-limits"><h4>Planned limits</h4>
          <dl>{ceiling.seconds != null && <><dt>Active time</dt><dd>{duration(ceiling.seconds)}</dd></>}
            {ceiling.requests != null && <><dt>Source requests</dt><dd>{count(ceiling.requests)}</dd></>}
            {ceiling.tokens != null && <><dt>Output tokens</dt><dd>{count(ceiling.tokens)}</dd></>}
            {ceiling.input_tokens != null && <><dt>Input tokens</dt><dd>{count(ceiling.input_tokens)}</dd></>}
          </dl></div>}
        {usage && <div className="work-plan-meters"><h4>Used so far</h4><UsageMeters budget={usage} /></div>}
      </details></div>}
      {events.length > 0 && <div className="sk-group"><p className="sk-label"><span>What happened, and when</span></p>
        <ol className="sk-log">{events.map(({ time, text }) => <li key={time + text}>
          <time dateTime={time}>{new Date(time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</time><span>{text}</span></li>)}</ol></div>}
      <HowItWorks mode="investigate" />
    </> },
  }
  return <MathMacrosProvider definitions={chat.math_macros}><div className="notebook-page">
    <SkillTab mode="investigate" word={STATE_WORDS[state]}
      variant={state === 'done' ? endSquare(investigation) : state === 'working' ? 'running' : state === 'paused' ? 'paused' : state === 'failed' ? 'error' : 'spent'}
      seconds={spent === undefined ? undefined : spent + (state === 'working' ? Math.max(0, now - read) / 1000 : 0)}
      action={open ? <PlanControls chat={chat} state={state} onError={setError} />
        : report && <CopyButton label="Copy" title="Copy the report as Markdown, with its LaTeX source" text={report.content} />}
      now={sentence(investigation, state, at, !!report)} limit={report && !open ? guideOf('investigate')?.limit : undefined}
      notes={<ErrorNote>{error}</ErrorNote>} views={views} view={view} onView={onView} />
  </div></MathMacrosProvider>
}
