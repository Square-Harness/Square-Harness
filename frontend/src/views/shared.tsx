// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { activityCaption } from '../workNotice'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { activeTasks, capacityFull, concurrencyLimits, taskForJob } from '../concurrency'
import { api, REVIEW_PIPELINE, type Artifact, type ConversationState, type JobRun, type Live, type ProofDetail, type ResearchDetail, type Review, type TaskSummary, type ToolCall } from '../api'
import { Collapse, ErrorNote, Loading, Modal, type PartName } from '../components/common'
import { FileIcon } from '../components/Icons'
import { pauseAllTitle, StopTurn } from '../components/JobActions'
import { Inline, Markdown, StreamingMarkdown } from '../components/Markdown'
import { Timer } from '../components/ModelMark'
import { taskHref } from '../components/Shell'
import { issueLook, Square } from '../components/Square'
import { bytes, count, firstLine, folderVersion } from '../format'
import { href, useRouteValue } from '../router'
import { applyConversationState, applyRefusal, conversationAction, onStream, useApp } from '../store'
import { aWorker, workerName } from '../modeCalls'
import type { RunState } from '../workerSteps'

/** Explains what happens when every chat slot is occupied. */
export function BusyNote({ queue = false }: { queue?: boolean }) {
  const app = useApp()
  const tasks = activeTasks(app.snapshot)
  if (!tasks.length) return null
  const limits = concurrencyLimits(app.snapshot, app.status)
  return (
    <p className="busy-note">
      {tasks.length} of {limits.chats} chat slots are active.
      {queue ? ' New work joins the queue and starts when a slot opens.' : ' Each conversation has its own token budget.'}
      {' '}<a href={taskHref(tasks[0].task, app)}>Open active work</a>.
    </p>
  )
}

/** A title quoted inside a sentence, without its own final full stop. */
const withoutStop = (title: string) => title.trim().replace(/[.。]+$/, '')

export function queuedMessage(title: string) {
  return `Added to the queue: “${firstLine(withoutStop(title), 80)}”. It starts when a chat slot opens. Open Parallel work in the sidebar to cancel it.`
}

/** A skill page shown as a notebook tab beside its conversation: its own tabs switch in place and it has no Back bar. */
export type Embedded = { onTab: (tab: string | null) => void }

/** The frame of a skill page, one column: the notebook tab's, or the sheet of its own page. */
export function JobFrame({ embedded, children, after }: { embedded?: Embedded; children: ReactNode; after?: ReactNode }) {
  if (embedded) return <div className="notebook-page">{children}{after}</div>
  return <div className="job job-single">
    <div className="job-main sheet paper"><div className="sheet-inner">{children}</div></div>
    {after}
  </div>
}

/** A skill page before its record is read: the reason it could not be, or the wait. */
export function JobLoading({ error }: { error: string }) {
  return <div className="sheet paper"><div className="sheet-inner">{error ? <ErrorNote>{error}</ErrorNote> : <Loading />}</div></div>
}

/** A page's action (resume, pause, a decision): started at once, its refusal shown with the page's notes (JobErrors). */
export function useAct() {
  const [actionError, setActionError] = useState('')
  const act = (action: Promise<unknown>) => { setActionError(''); action.catch((reason: Error) => setActionError(reason.message)) }
  return { act, actionError, setActionError }
}

/** The conversation the page was opened from, sent with the job's GET as a hint to find its run. */
export function useChatHint(shownIn: string | null) {
  const from = useRouteValue((route) => route.from)
  return shownIn || from || null
}

type JobData = { id: string; running: boolean; owner_task?: TaskSummary | null; run?: JobRun | null; conversation_state?: ConversationState | null }

/** Who runs the job of a skill page (a proof, a research job, a write-up) and what the page can do about it. `task`:
 * the job's own task, else the one its record names, else the turn of the conversation the page was opened from.
 * `ours`: that task is at work on the job, so the page offers Pause. `owner`: the conversation the job runs for.
 * A job a conversation owns (`data.run`) follows its conversation: Pause all, Stop all, and Resume (all). */
export function useJobControl(kind: 'proof' | 'research', id: string, data: JobData | null | undefined) {
  const app = useApp()
  const from = useRouteValue((route) => route.from)
  const run = data?.run || null
  useEffect(() => { applyConversationState(data?.conversation_state) }, [data?.conversation_state])
  const conversation = run ? app.conversationStates[run.chat] || data?.conversation_state || null : null
  const task = taskForJob(app.snapshot, kind, id)?.task || data?.owner_task || (data?.running && from ? activeTasks(app.snapshot).find((entry) => entry.task.kind === 'chat' && entry.task.target === from)?.task : undefined)
  const action = useAct()
  const version = conversation?.version ?? run?.version
  if (run) {
    const resumeOptions = { version, chat: run.chat }
    return {
      ...action, task, run, conversation, ours: ['waiting', 'running', 'pausing'].includes(run.state), pausing: run.state === 'pausing', stopping: run.stop_requested,
      owner: run.chat as string | null,
      busy: capacityFull(app.snapshot, app.status),
      /** The run waits: for a free slot, or for its conversation's turn to end. */
      queued: run.state === 'waiting',
      /** A conversation job: Resume when Resume all would resume it or when the ended job can continue. */
      resumable: (_standalone: boolean) => run.actions.resume || run.actions.continue,
      resumeLabel: run.actions.resume ? 'Resume all' : 'Resume',
      pause: () => action.act(conversationAction(run.chat, 'pause', version)),
      stop: () => action.act(conversationAction(run.chat, 'stop', version)),
      resume: (_standalone: () => Promise<unknown>) => action.act((kind === 'proof' ? api.resumeProof(id, true, {}, resumeOptions)
        : api.resumeResearch(id, true, 0, {}, resumeOptions)).then((result) => applyConversationState(result.conversation_state), applyRefusal)),
    }
  }
  const ours = !!data?.running && !!task && ['starting', 'running', 'pausing'].includes(task.state)
  return {
    ...action, task, run, conversation, ours, pausing: task?.state === 'pausing', stopping: !!task?.killed, owner: task?.kind === 'chat' ? task.target : from,
    /** Every chat slot is taken: resuming joins the queue. */
    busy: capacityFull(app.snapshot, app.status),
    /** This job already waits in the queue. */
    queued: app.snapshot.queue.some((item) => item.target === data?.id),
    resumable: (standalone: boolean) => standalone,
    resumeLabel: '',
    pause: () => { if (task) action.act(api.pause(task.id)) },
    stop: () => { if (task) action.act(api.kill(task.id)) },
    resume: (standalone: () => Promise<unknown>) => action.act(standalone()),
  }
}

/** Resume, the head's action for paused work. `alone` (the page is a tab of a conversation's notebook): this Resume
 * continues the job by itself, and the Resume under the message box continues the Assistant's paused turn, with the
 * job; they are named apart. `what` names the job in the tooltip, `name` on the button; `extra` ends the label.
 * `label`: a conversation job's button (Resume all, or Resume when only this job can continue). */
export function ResumeButton({ queued, busy, onResume, alone = false, what = '', name = what, extra = '', label = '', conversation = '' }: {
  queued: boolean; busy: boolean; onResume: () => void; alone?: boolean; what?: string; name?: string; extra?: string
  label?: string; conversation?: string
}) {
  if (label) {
    return <button type="button" className="btn btn-primary" onClick={onResume}
      title={label === 'Resume all' ? `Resumes every paused job of ${conversation || 'its conversation'}` : `Continue this ${what || 'job'} in ${conversation || 'its conversation'}`}>
      {label + extra}</button>
  }
  return <button type="button" className="btn btn-primary" disabled={queued} onClick={onResume}
    title={alone ? `Continue this ${what} by itself. A paused Assistant turn stays paused: the Resume under the message box continues it, with this ${what}.` : undefined}>
    {queued ? 'Waiting in the queue' : (busy ? 'Queue resume' : 'Resume') + (alone ? ' this ' + name : '') + extra}</button>
}

/** Pause: the work stops at its next checkpoint and stays saved. */
export function PauseButton({ task, pausing, act }: { task: TaskSummary; pausing: boolean; act: (action: Promise<unknown>) => void }) {
  return <button type="button" className="btn" disabled={pausing} title="Pauses at the next checkpoint. The work is saved and can be resumed."
    onClick={() => act(api.pause(task.id))}>{pausing ? 'Pausing…' : 'Pause'}</button>
}

/** The actions of a job at work, in the head of its page: Pause, and Stop when an Assistant turn runs the job. A
 * conversation job: Pause all and Stop all of its conversation. */
export function PauseStop({ control }: { control: ReturnType<typeof useJobControl> }) {
  if (control.run) {
    if (!control.ours) return null
    const title = control.run.chat_title || 'its conversation'
    return <>
      <button type="button" className="btn" disabled={control.pausing || control.conversation?.controls.pause_all === false}
        title={pauseAllTitle(title)} onClick={control.pause}>{control.pausing && !control.stopping ? 'Pausing…' : 'Pause all'}</button>
      <StopTurn conversation={title} stopping={!!control.conversation && control.conversation.controls.stop_all === false}
        onStop={control.stop} />
    </>
  }
  if (!control.ours || !control.task) return null
  return <><PauseButton task={control.task} pausing={control.pausing} act={control.act} /><StopTurn task={control.task} onError={control.setActionError} /></>
}

/** Beside Resume, on the page of a paused job: Stop all of its conversation, when it has something to stop. */
export function StopPaused({ control }: { control: ReturnType<typeof useJobControl> }) {
  if (control.run?.state !== 'paused' || !control.conversation?.controls.stop_all) return null
  return <StopTurn conversation={control.run.chat_title} onStop={control.stop} />
}

/** Names the conversation whose Assistant the job runs for, except in that conversation's own notebook (`shownIn`). */
export function RunningFor({ owner, shownIn, title }: { owner: string | null; shownIn: string | null; title?: string }) {
  const chats = useApp().chats
  if (!owner || owner === shownIn) return null
  return <p className="muted small">Running for the Assistant in <a href={href('free', owner)}><Inline unlinked mathProse limit={80}>{title || chats?.find((chat) => chat.id === owner)?.title || 'the conversation'}</Inline></a>.</p>
}

/** Why a job paused by itself. */
export const PauseReason = ({ state, data }: { state: RunState; data: Pick<ProofDetail | ResearchDetail, 'run' | 'stop_reason'> }) =>
  state === 'paused' && data.run?.reason === 'retryable_error' ? <p className="muted small">{data.run.error?.message || data.stop_reason}</p> : null

/** What went wrong on a skill page: an action refused, and a failed refresh, which keeps the page as it was (it may
 * be out of date). */
export function JobErrors({ action, refresh }: { action: string; refresh: string }) {
  return <><ErrorNote>{action}</ErrorNote>{refresh && <ErrorNote>{'Not brought up to date: ' + refresh}</ErrorNote>}</>
}

type RoleInfo = { active: string; name: string; structured?: boolean }

export const ROLES: Record<string, RoleInfo> = {
  solver: { active: 'The solver is writing a complete proof', name: 'Solver' },
  verifier: { active: 'A second reader is checking the whole proof', name: 'Second reader', structured: true },
  // Roles of legacy v0.4 proof jobs, whose saved files stay readable
  checkpoint: { active: 'Turning a truncated attempt into a checkpoint', name: 'Checkpoint' },
  critic: { active: 'A fresh critic is checking the attempt', name: 'Critic', structured: true },
  recorder: { active: 'The recorder is updating the ledger', name: 'Recorder', structured: true },
  auditor: { active: 'The auditor is checking the whole proof', name: 'Auditor', structured: true },
  planner: { active: 'The planner is choosing a different approach', name: 'Planner', structured: true },
  plan: { active: 'Planning the investigation', name: 'Plan' },
  investigate: { active: 'Investigating sources', name: 'Investigation' },
  draft: { active: 'Drafting the report', name: 'Draft' },
  review: { active: 'A fresh reviewer is checking the draft', name: 'Review' },
  fidelity: { active: 'A fresh reviewer is checking the write-up against your notes', name: 'Review' },
  style_check: { active: 'Checking a part of the write-up against its style guidelines', name: 'Style check', structured: true },
  part_check: { active: 'Checking that a required part does what its rule asks', name: 'Required part', structured: true },
  revise_section: { active: 'Revising a section to fix what the review found', name: 'Revision' },
  revise: { active: 'Revising the report', name: 'Revision' },
  outline: { active: 'Planning the sections from your notes', name: 'Outline', structured: true },
  section: { active: 'Writing a section from your notes', name: 'Section' },
  repair: { active: 'Fixing the LaTeX errors in the document', name: 'Repair' },
  writing: { active: 'Writing the document', name: 'Writing' },
  style: { active: 'Choosing the saved style that fits', name: 'Style' },
  notation: { active: 'Checking that the notation is consistent across sections', name: 'Notation', structured: true },
  notation_fix: { active: 'Rewriting a section to the settled notation', name: 'Notation fix' },
  classify: { active: 'Sorting your articles by domain', name: 'Domains', structured: true },
  observe: { active: 'Reading an article for how it is written', name: 'Article style', structured: true },
  condense: { active: 'Merging the articles of one domain into a style', name: 'Domain style', structured: true },
  macros: { active: 'Reading how you use your macros', name: 'Macros', structured: true },
  screen: { active: 'Screening records for the reading list', name: 'Screen', structured: true },
  organise: { active: 'Grouping the reading list by theme', name: 'Organise', structured: true },
  annotate: { active: 'Annotating the reading list', name: 'Annotate', structured: true },
  'pick-source': { active: 'Selecting the requested source', name: 'Source selection', structured: true },
  recall: { active: 'Recalling candidate references', name: 'Recall', structured: true },
  verify: { active: 'Verifying a reference', name: 'Verify', structured: true },
  verdict: { active: 'Assessing the reference evidence', name: 'Verdict', structured: true },
  discover: { active: 'Discovering references', name: 'Discover', structured: true },
  reference_select: { active: 'Selecting relevant references', name: 'Selection', structured: true },
  // The manuscript review variants use structured calls.
  check: { active: 'A fresh verifier is checking one proof', name: 'Check', structured: true },
  citations: { active: 'Comparing the cited results with the literature', name: 'Citations', structured: true },
  consistency: { active: 'Reading the paper for inconsistencies between its parts', name: 'Consistency', structured: true },
  completeness: { active: 'Looking for claims the paper does not establish', name: 'Unproved claims', structured: true },
  defend: { active: 'Defending the paper against an objection', name: 'Defence', structured: true },
  arbiter: { active: 'Judging an objection and its defence', name: 'Judgement', structured: true },
  'repair-check': { active: 'Checking a repair that would make an objection minor', name: 'Repair check', structured: true },
  'typo-check': { active: 'Checking the typo list against the paper', name: 'Typo check', structured: true },
  attack: { active: 'Looking for a counterexample to a main result', name: 'Attack', structured: true },
  'minor-check': { active: 'Checking minor findings against the paper', name: 'Minor findings check', structured: true },
  merge: { active: 'Grouping comments about the same problem', name: 'Merge', structured: true },
  confirm: { active: 'An independent re-check of an alleged issue', name: 'Re-check', structured: true },
  extract: { active: 'Finding the statement and the proof', name: 'Extract', structured: true },
  pick: { active: 'Finding the result the request names', name: 'Pick', structured: true },
  read: { active: 'Reading a part of the paper: what it does, typos and presentation', name: 'Reading', structured: true },
  scope: { active: 'Writing an overview of the paper and locating its proofs', name: 'Overview', structured: true },
  novelty: { active: 'Comparing the contribution with the search results', name: 'Novelty', structured: true },
  presentation: { active: 'Reading for presentation', name: 'Presentation', structured: true },
  write: { active: 'Writing the prose of the report', name: 'Write', structured: true },
}

// Roles of a literature review (pipeline literature-review-v2). Several names are also
// roles of other jobs (scope, check, write…), so a review's calls are looked up here first.
const REVIEW_ROLES: Record<string, RoleInfo> = {
  author: { active: 'Researching and writing the literature review', name: 'Author' },
  researcher: { active: 'Investigating sources and checking the draft', name: 'Independent researcher' },
  survey: { active: 'Researching and drafting the review', name: 'Survey' },
  audit: { active: 'A second reader is checking the draft against the sources', name: 'Independent check' },
  scope: { active: 'Defining the scope of the review', name: 'Scope', structured: true },
  screen: { active: 'Screening records', name: 'Screen', structured: true },
  card: { active: 'Extracting results from source passages', name: 'Source passages', structured: true },
  outline: { active: 'Planning the review', name: 'Outline', structured: true },
  write: { active: 'Writing a section', name: 'Section' },
  intro: { active: 'Writing the introduction', name: 'Introduction' },
  check: { active: 'Checking a section against the evidence', name: 'Check', structured: true },
  verify: { active: 'Comparing sentences with their source passages', name: 'Comparison', structured: true },
  'recover-write': { active: 'Reconstructing missing results from their sources', name: 'Missing results', structured: true },
  'recover-check': { active: 'Verifying the recovered results', name: 'Verification', structured: true },
  editorial: { active: 'Checking scope and repetition across sections', name: 'Final review', structured: true },
  revise: { active: 'Revising a section', name: 'Revision' },
  condense: { active: 'Shortening a section', name: 'Shortened section' },
  condense_revision: { active: 'Shortening a revised section', name: 'Shortened revision' },
}

const REFEREE_ROLES: Record<string, RoleInfo> = {
  lead: { active: 'The lead referee is checking the main results', name: 'Lead referee' },
  'co-referee': { active: 'A co-referee is checking assigned results', name: 'Co-referee' },
  reader: { active: 'A reader is checking a proof line by line', name: 'Proof reader', structured: true },
  judge: { active: 'The judge is checking a reported issue', name: 'Judge' },
  'judge-batch': { active: 'The judge is checking reported issues', name: 'Judge', structured: true },
  verdict: { active: 'Writing the verdict from the judged findings', name: 'Verdict', structured: true },
}

/** How a model call is labelled and shown, for the job's pipeline. */
export const roleInfo = (role: string, pipeline?: string | null): RoleInfo | undefined =>
  (pipeline === REVIEW_PIPELINE ? REVIEW_ROLES[role] : pipeline === 'review-v4' ? REFEREE_ROLES[role] : undefined) || ROLES[role]

export type LiveText = { text: string; thinking: string; tool_calls: ToolCall[]; done: boolean; loaded: boolean }

/** Follow a model stream: load what is saved, then append the watcher's deltas. */
export function useLiveStream(job: 'proof' | 'research', id: string, file: string | null): LiveText {
  const [value, setValue] = useState<LiveText>({ text: '', thinking: '', tool_calls: [], done: false, loaded: false })
  const ref = useRef({ end: 0, loading: false, stale: false })
  useEffect(() => {
    setValue({ text: '', thinking: '', tool_calls: [], done: false, loaded: false })
    if (!file) return
    let alive = true
    let acc: LiveText = { text: '', thinking: '', tool_calls: [], done: false, loaded: false }
    ref.current = { end: 0, loading: false, stale: false }
    const fetchFrom = async (from: number) => {
      if (ref.current.loading) { ref.current.stale = true; return }
      ref.current.loading = true
      try {
        const chunk = job === 'proof' ? await api.proofStream(id, file, from) : await api.researchStream(id, file, from)
        if (!alive) return
        if (chunk.reset || from === 0) acc = { text: '', thinking: '', tool_calls: [], done: false, loaded: true }
        acc = { text: acc.text + chunk.text, thinking: acc.thinking + chunk.thinking,
          tool_calls: [...acc.tool_calls, ...chunk.tool_calls], done: acc.done || chunk.done, loaded: true }
        ref.current.end = chunk.end
        setValue(acc)
      } catch {
        /* the next event or state change retries */
      } finally {
        ref.current.loading = false
        if (alive && ref.current.stale) { ref.current.stale = false; fetchFrom(ref.current.end) }
      }
    }
    fetchFrom(0)
    const off = onStream(job, id, file, (chunk) => {
      if (chunk.end <= ref.current.end) return
      if (chunk.start === ref.current.end && !ref.current.loading) {
        acc = { text: acc.text + chunk.text, thinking: acc.thinking + chunk.thinking,
          tool_calls: [...acc.tool_calls, ...chunk.tool_calls], done: acc.done || chunk.done, loaded: true }
        ref.current.end = chunk.end
        setValue(acc)
      } else {
        fetchFrom(ref.current.end)
      }
    })
    return () => { alive = false; off() }
  }, [job, id, file])
  return value
}

/** A field of saved data when it is text, or an empty text. */
export const field = (value: unknown) => typeof value === 'string' ? value : ''

/** The fields of a tool result saved as JSON (a receipt). A result saved as plain text is the `output` of its receipt. */
export function receiptOf(result?: unknown): Record<string, unknown> {
  let value = result
  if (typeof result === 'string') try { value = JSON.parse(result) } catch { value = result && { output: result } }
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

/** Why a step did not do what its line says, in the harness's own words: an action it refused, or a reading or a
 * program that failed (tools.py, execute). */
export function failure(receipt: Record<string, unknown>): string {
  for (const error of [receipt.error, receiptOf(receipt.output).error]) if (error) {
    const reason = typeof error === 'object' ? (error as Record<string, unknown>).message : error
    return typeof reason === 'string' && reason || 'No reason was recorded.'
  }
  const text = [receipt.source_excerpt, receipt.output].find((value) => typeof value === 'string' && value.startsWith(TOOL_ERROR))
  return typeof text === 'string' ? text.slice(TOOL_ERROR.length) : ''
}
const TOOL_ERROR = 'Tool error: ', PYTHON_DECLINED = 'User denied Python execution.'

/** A computation in the sandbox, and how one ended that gave no full result (numerics/session.py). */
const computation = (receipt: Record<string, unknown>) => (receipt.sandbox_result ?? receipt) as Record<string, unknown>
const COMPUTATION_ENDS: Record<string, string> = {
  error: 'Failed', timeout: 'Stopped at its time limit', memory: 'Stopped at its memory limit', output_limit: 'Stopped: it printed too much',
  syntax_error: 'Failed', budget_exhausted: 'No run left', cancelled: 'Stopped', not_saved: 'Not saved',
}
const NEVER_RAN = new Set(['syntax_error', 'budget_exhausted', 'cancelled', 'refused', 'invalid_arguments', 'sandbox_unavailable', 'invalid_action'])

/** How a command of the desktop app ended, as saved, in the words of the app's own lines (command_card.js, `labels`). */
const COMMAND_ENDS: Record<string, string> = {
  finished: 'Finished', failed: 'Failed', blocked: 'Blocked', denied: 'Denied', cancelled: 'Stopped', unknown: 'Unknown', running: 'Started in the background',
}
/** One cancelled while it waited never ran. */
export const neverStarted = (job: Record<string, unknown>) => job.status === 'cancelled' && job.started_at_ms === null
export const commandEnd = (job: Record<string, unknown>) => neverStarted(job) ? 'Not run' : COMMAND_ENDS[String(job.status)] || 'No final status'

/** What a step did begins with one of these verbs. A step that failed did not take place, so its line keeps the plain verb:
 * "Start the Proof · Failed". */
const DONE = {
  Cancel: 'Cancelled', Check: 'Checked', Compare: 'Compared', List: 'Listed', Look: 'Looked', Note: 'Noted', Open: 'Opened', Pause: 'Paused',
  Prepare: 'Prepared', Propose: 'Proposed', Report: 'Reported', Resume: 'Resumed', Save: 'Saved', Schedule: 'Scheduled', Search: 'Searched',
  Start: 'Started', Stop: 'Stopped', Update: 'Updated',
}
type Verb = keyof typeof DONE
const verbs = (failed: boolean) => (verb: Verb) => failed ? verb : DONE[verb]

/** A tool call in words, and how it ended when it did not do what they say: never a tool's own name or a run's id. No
 * words for a step that another line already reports (a change of a note has its own line with Undo), and for one set
 * aside for the user's newer message: it did not take place, and the Assistant decides again. `result`: the saved tool
 * result, read for the run tools and work updates (their skill is in the receipt, not in the call). */
export function toolStep(call: ToolCall, result?: string): [words: string, end: string] {
  const fn = call.function || { name: '?', arguments: {} }
  const args = receiptOf(fn.arguments), receipt = receiptOf(result)
  if (setAside(result)) return ['', '']
  const failed = receipt.status !== 'paused' && !!failure(receipt)
  const line = stepLine(fn.name, args, receipt, call.id || '', verbs(failed))
  const end = fn.name === 'execute_python' && COMPUTATION_ENDS[String(computation(receipt).status)] || (failed ? 'Failed' : '')
  return [line, line && end]
}
/** The same as one short line. */
export const toolLine = (call: ToolCall, result?: string) => toolStep(call, result).filter(Boolean).join(' · ')

/** The end of the id of a work update: a run's result or pause, or a due start. */
const UPDATE = /_(update|due)_\d+$/
/** A run's result coming back: its card, just above, says it. */
export const isResult = (call: ToolCall, result?: string) => call.function?.name === 'read_result' && UPDATE.exec(call.id || '')?.[1] === 'update'
  && receiptOf(result).status !== 'paused'

/** A step set aside for the user's newer message: it did not take place (orchestrator.py, _skipped_result). */
const setAside = (result?: string) => receiptOf(result).reason === 'new_message'
/** The file a write_file step saved, as a card's outputs. */
export function savedFile(result?: string) {
  const receipt = receiptOf(result)
  const document = receipt.status === 'complete' && (receipt.outputs as Record<string, unknown> | undefined)?.document
  return typeof document === 'string' ? { document } : null
}

/** A reading of the linked folder (desktop app): what it did, or was to do (`failed`), and the path or the words it is about. */
export function repositoryStep(args: Record<string, unknown>, failed = false): [words: string, text: string] {
  const did = verbs(failed)
  const text = (key: string) => field(args[key])
  const directory = text('directory'), { first_line: first, last_line: last } = args
  const lines = first ? `${text('path')}:${first}` + (last === first ? '' : `–${last ?? ''}`) : text('path')
  switch (text('operation')) {
    case 'read': return ['Read', lines]
    case 'list': return directory ? [did('List') + ' the files of', directory] : [did('List') + ' the files of the linked folder', '']
    case 'search': return [did('Search') + ' for', `“${text('text')}”` + (directory ? ' in ' + directory : '')]
    case 'status': return [did('Look') + ' at what changed in the linked folder', '']
    case 'compare': return [`${did('Compare')} ${folderVersion(text('base'))} with ${folderVersion(text('head'))}`, '']
    case 'history': return ['Read the history of', text('path')]
    case 'blame': return ['Read who last changed', lines]
    default: return [did('Look') + ' at the linked folder', '']
  }
}

function stepLine(name: string, args: Record<string, unknown>, receipt: Record<string, unknown>, id: string, did: ReturnType<typeof verbs>): string {
  const worker = (mode: unknown, name = workerName) => field(mode) ? name(field(mode)) : 'work'
  // A work update (a run's result, pause or due start, recorded by the controller) or a run tool of the Assistant.
  const update = UPDATE.exec(id)
  if (name === 'read_result' && update) {
    // What a worker at work reports (report_blocker), or a start: refused, its own notice says so.
    if (receipt.status === 'blocked') return `The ${worker(receipt.skill)} reported a problem`
    if (receipt.status === 'not_started') return ''
    if (update[1] === 'due') return `The scheduled ${worker(receipt.skill)} is due`
    if (receipt.status === 'paused') return `The ${worker(receipt.mode)} paused`
    return `Result of the ${worker(receipt.mode)}`
  }
  const all = field(args.run) === 'all'
  if (name === 'start_run') return `${did('Start')} the ${worker(receipt.mode)}`
  if (name === 'propose_run') return `${did('Propose')} ${worker(args.skill, aWorker)}`
  if (name === 'schedule_run') return `${did('Schedule')} ${field(args.run) ? 'the proposed work' : worker(args.skill, aWorker)}`
  if (name === 'cancel_run') return did('Cancel') + ' planned work'
  if (name === 'pause_run') return did('Pause') + (all ? ' all the work' : ' a worker')
  if (name === 'stop_run') return did('Stop') + (all ? ' all the work' : ' a worker')
  if (name === 'resume_run') return did('Resume') + (all ? ' the paused work' : ' a worker')
  if (name === 'delegate') return `${did('Start')} the ${worker(args.mode)}` + (field(args.effort) && args.effort !== 'high' ? ` · ${field(args.effort)} effort` : '')
  if (name === 'run_shell') return 'Ran a command'
  if (name === 'shell_status') {
    const job = receiptOf(receipt.output)
    return did('Check') + ' a background command' + (job.status === 'running' ? ': still running' : job.status ? ': ' + commandEnd(job).toLowerCase() : '')
  }
  if (name === 'inspect_repository') return repositoryStep(args, !!failure(receipt)).filter(Boolean).join(' ')
  if (name === 'github_read') {
    const labels: Record<string, string> = {
      list_issues: 'List issues', list_prs: 'List pull requests', view_issue: 'View issue', view_pr: 'View pull request',
      list_repos: 'List repositories', search_repos: 'Search repositories', view_repo: 'View repository',
    }
    const action = field(args.action)
    const target = field(args.repo) || field(args.query) || field(args.owner)
    const number = typeof args.number === 'number' ? '#' + args.number : ''
    return ['GitHub', Object.hasOwn(labels, action) && labels[action], target + number].filter(Boolean).join(' · ')
  }
  const text = (key: string) => field(args[key])
  const short = (value: string, n = 80) => value.length > n ? value.slice(0, n - 1) + '…' : value
  switch (name) {
    case 'read_result': return 'Read an earlier result again'
    case 'read_conversation': return 'Read earlier messages of this conversation'
    case 'list_index': return did('Look') + ' through the findings of this project'
    case 'read_index': return 'Read a saved finding'
    case 'read_experiment': return 'Read a saved computation'
    case 'execute_python': return (NEVER_RAN.has(String(computation(receipt).status)) ? 'Tried' : 'Ran') + ' a computation'
      + (text('purpose') ? ': ' + short(text('purpose')) : '')
    case 'run_python': return receipt.output === PYTHON_DECLINED ? 'Did not run Python on this computer: you declined it'
      : 'Ran Python on this computer'
    case 'read_skill_reference': return 'Read how to compute in the sandbox'
    case 'read_guide': return 'Read the Square Harness guide'
    case 'design_talk': return did('Start') + ' the design of the talk'
    case 'start_writeup': return did('Start') + ' the planned write-up'
    case 'change_file_plan': return did('Note') + ' what your message changes for the file'
    case 'propose_changes': return did('Propose') + ' edits' + (text('description') ? ': ' + short(text('description')) : '')
    case 'propose_commit': return did('Propose') + ' a commit'
    case 'update_plan': return did('Update') + ' its list of steps'
    case 'present_plan': return did('Propose') + ' a plan'
    case 'report_code_findings': return did('Report') + ' the findings of a review'
    case 'read_file': return 'Read ' + (text('path') || 'a file')
    case 'write_file': {
      const file = short(text('path')) || 'a file'
      return receipt.status === 'complete' ? 'Saved ' + file : receipt.status === 'denied' ? `Did not save ${file}: you declined it`
        : receipt.status === 'incomplete' ? `Could not check that ${file} was saved` : receipt.error ? did('Save') + ' ' + file
        : 'Prepared ' + file + ' for your approval'
    }
    case 'replace_text': return did('Prepare') + ' a change to ' + (short(text('path')) || 'a file') + ' for your approval'
    case 'file_changes': return did('Compare') + ' ' + (short(text('path')) || 'a file') + ' with the version saved here'
    case 'inspect_office': return 'Read ' + (short(text('path')) || 'an earlier office file')
    case 'create_office': return did('Prepare') + ' ' + (short(text('name')) || 'an office file')
    case 'list_files': return did('List') + ' the files of the folder'
    case 'search_text': return did('Search') + ' the files for “' + short(text('query') || text('pattern'), 60) + '”'
    case 'web_lookup': return did('Look') + ' it up on the web: “' + short(text('request')) + '”'
    case 'memory':
      // A change of a note has its own line, with Undo; reading another project's notes or an earlier conversation
      // too, with a way to open it. A change that was refused has only this one.
      if (text('command') === 'search') return did('Search') + ' the memory for “' + short(text('query'), 60) + '”'
      return text('command') === 'view' ? did('Look') + ' in the memory' : receipt.error ? 'Change a note' : ''
    case 'open_url': return did('Open') + ' ' + short(text('url'))
    case 'read_page': case 'search_page': return 'Read a web page'
    case 'read_references': return 'Read the references of a web page'
    case 'search_web': return did('Search') + ' the web for “' + short(text('query'), 60) + '”'
    case 'search_papers': return 'Search papers for “' + short(text('query')) + '”' + (text('provider') ? ' · ' + text('provider') : '')
    case 'lookup_identifier': return 'Look up ' + short(text('identifier'))
    case 'find_quotes': return 'Find citations to ' + short(text('title') || text('author'))
    case 'read_work': {
      const paper = typeof args.work === 'number' ? 'the paper in record ' + args.work : 'a paper'
      if (text('query')) return 'Find “' + short(text('query')) + '” in ' + paper
      const start = typeof args.start_line === 'number' ? args.start_line : 1
      const range = typeof args.end_line === 'number' ? `lines ${start}–${args.end_line}` : `from line ${start}`
      return `Read ${paper} · ${range}`
    }
    case 'read_manuscript': return 'Read a pinned manuscript'
    case 'read_research_evidence': return 'Revisit ' + text('evidence_id')
    case 'check_reference': return did('Check') + ' a reference'
  }
  // Any other step by what it does, in words.
  const words = name.replaceAll('_', ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** What a step found, when it reads as text: the answer of a web lookup (Markdown), what a program printed, or why the
 * step failed. Other results are the harness's own data; their line says enough. */
export function stepFound(call: ToolCall, result?: string): { markdown?: string; output?: string } | null {
  const receipt = receiptOf(result)
  const name = call.function?.name
  if (name === 'web_lookup' && typeof receipt.answer === 'string' && receipt.answer.trim()) return { markdown: receipt.answer }
  const shown = (...parts: unknown[]) => {
    const output = parts.map((part) => typeof part === 'string' ? part.trimEnd() : '').filter(Boolean).join('\n\n')
    return output ? { output } : null
  }
  if (name === 'execute_python') {
    const run = computation(receipt), error = receiptOf(run.error)
    const why = [error.type, error.message].filter(Boolean).join(': ') || run.message || receipt.error
    return shown(why, run.stdout, run.result === undefined ? '' : JSON.stringify(run.result, null, 2)) || shown(run.stderr)
  }
  const why = failure(receipt)
  if (why) return shown(why)
  if (name === 'shell_status') {
    const job = receiptOf(receipt.output)
    return shown(typeof job.exit_code === 'number' ? 'Exit code ' + job.exit_code : '', job.output || job.message)
  }
  // In a conversation of an earlier version, whether the file was written is only in the text of its result.
  const told = name === 'run_python' || (name === 'write_file' || name === 'replace_text') && !receipt.status
  return told && receipt.output !== PYTHON_DECLINED ? shown(receipt.output) : null
}

/** Bookkeeping steps, whose result is internal data: one that matches no call is not drawn. */
export const QUIET_TOOLS = new Set(['read_result', 'propose_run', 'start_run', 'schedule_run', 'cancel_run', 'pause_run', 'stop_run', 'resume_run', 'read_guide', 'design_talk', 'start_writeup', 'change_file_plan', 'read_conversation', 'list_index', 'read_index', 'read_experiment', 'inspect_office', 'create_office'])

/** The model's thoughts with nothing to show between them, as one text. The last keeps its key when one joins it. */
export const thoughtText = (texts: string[]) => texts.map((text, at) => <Markdown key={texts.length - at} className="thinking-text">{text}</Markdown>)

/** The model's reasoning, folded: its running time (`since`: when the turn began) and its length. */
export function Thinking({ name, text, live, since }: { name?: PartName; text: string | string[]; live?: boolean; since?: number }) {
  const texts = [text].flat()
  if (!texts.some(Boolean)) return null
  return (
    <Collapse name={name} className="thinking" summary={<span>{live ? 'Thinking' : 'Thought'} <span className="muted">{since !== undefined && <><Timer since={since} /> · </>}{count(texts.reduce((length, one) => length + one.length, 0))} characters</span></span>}>
      {thoughtText(texts)}
    </Collapse>
  )
}

/** What the model was sent for a call (its request, as saved with the job): read when the entry is opened. A saved
 * request is the provider's payload; its messages are shown one after the other, each under its role, as plain text. */
type PromptPart = { role: string; text: string }
function promptParts(artifact: Artifact): PromptPart[] {
  let payload: unknown = artifact.json
  if (payload === undefined) { try { payload = JSON.parse(artifact.text) } catch { payload = null } }
  const messages = payload && typeof payload === 'object' ? (payload as { messages?: unknown }).messages : null
  if (!Array.isArray(messages)) return [{ role: '', text: artifact.text }]
  const text = (content: unknown): string => typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((part) => typeof part === 'string' ? part
      : part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text
        : JSON.stringify(part)).join('\n')
      : JSON.stringify(content, null, 2)
  return messages.map((message) => {
    const item = (message || {}) as { role?: unknown; content?: unknown }
    return { role: typeof item.role === 'string' ? item.role : 'message', text: text(item.content) }
  })
}

export function Prompt({ job, id, name }: { job: 'proof' | 'research'; id: string; name?: string }) {
  const [parts, setParts] = useState<PromptPart[] | null>(null)
  const [error, setError] = useState('')
  if (!name) return null
  const load = (open: boolean) => {
    if (!open || parts !== null) return
    const request = job === 'proof' ? api.proofArtifact(id, name) : api.researchArtifact(id, name)
    request.then((artifact) => setParts(promptParts(artifact)), (reason: Error) => setError(reason.message))
  }
  return (
    <details className="collapse thinking" onToggle={(event) => load((event.currentTarget as HTMLDetailsElement).open)}>
      <summary>Prompt <span className="muted">what the model was sent</span></summary>
      <div className="collapse-body">
        {error ? <p className="error-note">{error}</p> : parts === null ? <p className="muted small">Loading…</p>
          : parts.map((part, index) => <div key={index} className="prompt-part">
            {part.role && <p className="detail-label">{part.role}</p>}
            <pre className="json-live prompt-text">{part.text}</pre>
          </div>)}
      </div>
    </details>
  )
}

function prettyJson(text: string): string | null {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return null
  }
}

const VERDICTS: Record<string, string> = {
  no_issue_found: 'No gap found', issues_found: 'Issues found', uncertain: 'Uncertain',
}
const TASK_STATUSES: Record<string, string> = {
  proved: 'The proof is complete', refuted: 'The refutation is complete', incomplete: 'The proof is incomplete', uncertain: 'Whether the proof is complete is uncertain',
}
const DEPENDENCY_PROVENANCE: Record<string, string> = {
  given: 'Supplied fact', proved: 'Proved in the answer', standard: 'Standard result', unverified: 'Unverified',
}
type ReviewDisplayResponse = Omit<NonNullable<Review['response']>, 'verdict'> & {
  verdict?: NonNullable<Review['response']>['verdict']
}

/** A second reader's answer, retaining the shorter display for saved legacy reviews. `whole`: its checks and notes are
 * laid out, not folded: the person opened it to read them. */
export function ReviewBody({ response, whole = false }: { response: ReviewDisplayResponse; whole?: boolean }) {
  const dependencies = Array.isArray(response.critical_dependencies) ? response.critical_dependencies.filter(
    (item) => item && typeof item.claim === 'string' && typeof item.provenance === 'string' && typeof item.check === 'string',
  ) : []
  const notes = Array.isArray(response.notes) ? response.notes.filter((note) => typeof note === 'string') : []
  return (
    <div className="review-body">
      {response.verdict ? (
        <p className="audit-verdict">Verdict: {[VERDICTS[response.verdict] || response.verdict, TASK_STATUSES[response.task_status || '']].filter(Boolean).join('. ')}</p>
      ) : (
        <p className="muted small">Raw model assessment; this is not a validated review.</p>
      )}
      {response.explanation && <Markdown>{response.explanation}</Markdown>}
      {response.issues.map((issue, index) => {
        const look = issueLook(issue.kind)
        return (
          <div key={index} className={issue.kind === 'uncertainty' ? 'missing' : 'objection'}>
            <p className={issue.kind === 'uncertainty' ? 'missing-label' : 'objection-label'}>
              <Square variant={look.variant} size={11} /> {look.label}{issue.location && <>: <Inline limit={200}>{issue.location}</Inline></>}
            </p>
            <Markdown>{issue.evidence}</Markdown>
          </div>
        )
      })}
      {dependencies.length > 0 && <Fold open={whole} summary={`The steps it checked (${dependencies.length})`}>
        <ol className="review-checks">{dependencies.map((dependency, index) => <li key={index}>
          <Markdown>{dependency.claim}</Markdown>
          <p className="detail-label">{DEPENDENCY_PROVENANCE[dependency.provenance] || dependency.provenance}</p>
          <Markdown>{dependency.check}</Markdown>
        </li>)}</ol>
      </Fold>}
      {notes.length > 0 && <Fold open={whole} summary={`Its notes, which block nothing (${notes.length})`}>
        <ul>{notes.map((note, index) => <li key={index}><Markdown>{note}</Markdown></li>)}</ul>
      </Fold>}
    </div>
  )
}

/** A part of a review: folded under its name, or laid out under it. */
const Fold = ({ open, summary, children }: { open: boolean; summary: string; children: ReactNode }) =>
  open ? <section><p className="detail-label">{summary}</p>{children}</section> : <Collapse summary={summary}>{children}</Collapse>

function reviewResponse(value: unknown): ReviewDisplayResponse | null {
  const item = value as ReviewDisplayResponse | null
  if (!item || typeof item !== 'object' || typeof item.explanation !== 'string' || !Array.isArray(item.issues)) return null
  if (item.schema_version === 3) {
    // The model's v3 wire contract has no verdict. Do not infer one in the browser
    // or hide forbidden verdict fields inside an otherwise plausible assessment.
    const fields = ['schema_version', 'explanation', 'issues', 'task_status', 'critical_dependencies', 'notes']
    if (Object.keys(item).length !== fields.length || fields.some((field) => !(field in item))) return null
    return item.task_status
      && Object.prototype.hasOwnProperty.call(TASK_STATUSES, item.task_status) ? item : null
  }
  return typeof item.verdict === 'string' ? item : null
}

/** When a job's current model call began, by this browser's clock: its age when the job's record was read, taken from
 * then. Called where the record is read, since what shows it can be opened later. */
export function useCallStart(live: Live | undefined) {
  return useMemo(() => live ? Date.now() / 1000 - live.seconds : 0, [live])
}

/** The head of the model call under way, in a page's Details: what it is for, and how long it has run (`since`). */
export function LiveHead({ since, children }: { since: number; children: ReactNode }) {
  return <p className="live-head"><Square variant="running" size={14} /> {children}<Timer since={since} /></p>
}

/** Model output as text: prose is typeset; structured roles show their JSON. */
export function StreamBody({ stream, role, live, pipeline }: { stream: LiveText | NonNullable<Artifact['stream']>; role: string; live?: boolean; pipeline?: string | null }) {
  const structured = roleInfo(role, pipeline)?.structured
  const pretty = structured ? prettyJson(stream.text) : null
  const review = role === 'verifier' && pretty ? reviewResponse(JSON.parse(stream.text)) : null
  return (
    <div className="stream-body">
      <Thinking text={stream.thinking} live={live && !stream.text} />
      {structured ? (
        review ? <ReviewBody response={review} /> :
        pretty ? <StructuredView value={JSON.parse(stream.text)} /> :
          stream.text ? <pre className="json-live">{stream.text}{live ? '▍' : ''}</pre> : null
      ) : live ? (
        <StreamingMarkdown text={stream.text} />
      ) : (
        <Markdown>{stream.text}</Markdown>
      )}
      {stream.tool_calls.length > 0 && (
        <ul className="tool-list">
          {stream.tool_calls.map((call, index) => <li key={index} className="tool-line">{toolLine(call)}</li>)}
        </ul>
      )}
      {live && !stream.text && !stream.thinking && <p className="muted small">Waiting for the first tokens.</p>}
    </div>
  )
}

/** Critic, recorder, planner and auditor answers, laid out by field. */
export function StructuredView({ value }: { value: unknown }) {
  if (!value || typeof value !== 'object') return <pre className="code-block">{JSON.stringify(value, null, 2)}</pre>
  const entries = Object.entries(value as Record<string, unknown>).filter(([key]) => !key.startsWith('_'))
  return (
    <dl className="structured">
      {entries.map(([key, item]) => (
        <div key={key} className="structured-row">
          <dt>{key.replace(/_/g, ' ')}</dt>
          <dd>
            {typeof item === 'string' ? (item ? <Markdown>{item}</Markdown> : <span className="muted">empty</span>)
              : typeof item === 'boolean' ? (item ? 'yes' : 'no')
              : Array.isArray(item) && item.every((x) => typeof x === 'string') ? (
                item.length ? <ul>{item.map((x, i) => <li key={i}><Markdown>{x as string}</Markdown></li>)}</ul> : <span className="muted">none</span>
              ) : <pre className="code-block">{JSON.stringify(item, null, 2)}</pre>}
          </dd>
        </div>
      ))}
    </dl>
  )
}

type Message = { role: string; content?: string; tool_calls?: ToolCall[]; tool_name?: string }

function RequestView({ payload }: { payload: Record<string, unknown> }) {
  const messages = (payload.messages as Message[]) || []
  const options = (payload.options as Record<string, unknown>) || {}
  const tools = (payload.tools as { function: { name: string } }[]) || []
  return (
    <div className="request">
      <p className="muted">
        Model {String(payload.model)}; context {String(options.num_ctx ?? '?')}; output limit {String(options.num_predict ?? '?')};
        thinking {payload.think ? 'on' : 'off'}{payload.format ? '; structured answer required' : ''}
        {tools.length ? `; tools: ${tools.map((tool) => tool.function.name).join(', ')}` : ''}.
      </p>
      {messages.map((message, index) => (
        <Collapse key={index} open={index === messages.length - 1}
          summary={<><strong>{message.role}</strong> <span className="muted">{count((message.content || '').length)} characters</span></>}>
          {message.tool_calls?.length ? <ul className="tool-list">{message.tool_calls.map((c, i) => <li key={i} className="tool-line">{toolLine(c)}</li>)}</ul> : null}
          <pre className="plain">{message.content}</pre>
        </Collapse>
      ))}
    </div>
  )
}

export function ArtifactViewer({ job, id, name, pipeline, onClose }: { job: 'proof' | 'research'; id: string; name: string; pipeline?: string | null; onClose: () => void }) {
  const [artifact, setArtifact] = useState<Artifact | null>(null)
  const [error, setError] = useState('')
  const [raw, setRaw] = useState(false)
  useEffect(() => {
    const load = job === 'proof' ? api.proofArtifact(id, name) : api.researchArtifact(id, name)
    load.then(setArtifact, (reason: Error) => setError(reason.message))
  }, [job, id, name])
  const role = name.replace(/^\d+-/, '').replace(/(-request|-stream)?(?:-[a-f0-9]{8})?\.(md|jsonl)$/, '')
  const json = artifact?.json as Record<string, unknown> | undefined
  return (
    <Modal title={name} icon={<FileIcon />} onClose={onClose} wide>
      <ErrorNote>{error}</ErrorNote>
      {!artifact && !error && <Loading />}
      {artifact && (
        <>
          <div className="artifact-bar">
            <span className="muted">{bytes(artifact.size)}; saved in the job's artifacts folder</span>
            <button type="button" className="btn btn-small btn-quiet" onClick={() => setRaw(!raw)}>{raw ? 'Formatted view' : 'Raw file'}</button>
          </div>
          {raw ? <pre className="plain">{artifact.text}</pre>
            : artifact.stream ? <StreamBody stream={artifact.stream} role={role} pipeline={pipeline} />
            : role === 'proof-candidate' ? <Markdown>{artifact.text}</Markdown>
            : json && Array.isArray(json.messages) ? <RequestView payload={json} />
            : json && typeof json.text === 'string' ? <StreamBody stream={{ text: json.text as string, thinking: (json.thinking as string) || '', tool_calls: (json.calls as ToolCall[]) || [], done: true, stats: {} }} role="solver" />
            : json && 'result' in json ? (
              <>
                <p><strong>{String(json.name ?? '')}</strong> <code>{JSON.stringify(json.arguments)}</code></p>
                <pre className="plain">{String(json.result)}</pre>
              </>
            )
            : json ? <pre className="plain">{JSON.stringify(json, null, 2)}</pre>
            : <pre className="plain">{prettyJson(artifact.text) || artifact.text}</pre>}
        </>
      )}
    </Modal>
  )
}

// Lines the phase row and header already show; the log keeps the rest.
const REDUNDANT = /^(Proof [0-9a-f-]{36}:|Research [0-9a-f-]{36}:|Research phase:)/

export function ActivityLog({ items }: { items: { kind: string; text: string }[] }) {
  const shown = items.filter(item => !(item.kind === 'notice' && REDUNDANT.test(item.text)))
    .map(item => ({ ...item, text: activityCaption(item) })).filter(item => item.text).slice(-5)
  if (!shown.length) return null
  return (
    <ul className="activity">
      {shown.map((item, index) => (
        <li key={index} className={item.kind === 'tool' ? 'tool-line' : item.kind === 'result' ? 'tool-result-live' : ''}>
          {firstLine(item.text, 200)}
        </li>
      ))}
    </ul>
  )
}
