// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What the Assistant did for a reply in the desktop app, one line each (ModelSteps): its thoughts, its readings of the
// linked folder, its commands and edits, and any other step. The app keeps its own record of commands and edits, and draws
// it in place of the line here (square-command-trace, in desktop/src-tauri/src/command_card.js), with its buttons and where
// it stands now. The line here stays in a browser, and for work that record no longer holds.
import { createElement, memo } from 'react'
import type { ToolCall, TranscriptItem } from '../api'
import type { PartName } from '../components/common'
import { CommitCard } from '../components/CommitCard'
import { Markdown, SourcePassage, sourceLink } from '../components/Markdown'
import { Timer } from '../components/ModelMark'
import { Square, type Variant } from '../components/Square'
import { WorkLine } from '../components/WorkLine'
import { duration, printed } from '../format'
import { commandEnd, failure, field, neverStarted, receiptOf, repositoryStep, savedFile, stepFound, thoughtText, toolLine, toolStep } from './shared'

type Fields = Record<string, unknown>
type Work = { chat: string; turn?: string; line?: string; name: string; args: Fields; job: Fields; why: string }

const DESKTOP_TOOLS = ['run_shell', 'github_read', 'propose_changes', 'propose_commit', 'inspect_repository']
export const isDesktopWork = (call: ToolCall) => DESKTOP_TOOLS.includes(call.function?.name)

/** Work that only looked or ran can fold with its neighbours. A check and an edit keep a line of their own. */
export const canFold = (call: ToolCall) => !['propose_changes', 'propose_commit'].includes(call.function.name) && receiptOf(call.function.arguments).check !== true

/** Thoughts with nothing to show between them: their text opens under one line. The one under way counts the time
 * (`since`: when the reply began). */
export function ThoughtLine({ line, texts, since, word = 'Thinking' }: { line?: PartName; texts: string[]; since?: number; word?: string }) {
  const live = since !== undefined
  return <WorkLine name={line} className={'thinking' + (live ? ' thinking-live' : '')} mark={null} purpose={live ? word : 'Thought'}
    measure={live && <Timer since={since} />}>
    {texts.length > 0 && thoughtText(texts)}
  </WorkLine>
}

/** What goes on now, until its own line takes its place: a reading of the folder in the words that line will have. */
export function NowLine({ text, reading }: { text: string; reading?: Fields }) {
  const [words, about] = reading ? repositoryStep(reading) : [text, '']
  return <WorkLine mark={<Square variant="running" />} purpose={words} text={about} />
}

/** A step outside the folder, in the words of any conversation. */
export const StepLine = memo(({ line, call, result, note }: { line?: string; call: ToolCall; result?: TranscriptItem; note?: string }) => {
  const [words, end] = toolStep(call, result?.content), found = stepFound(call, result?.content)
  // A program can fail. Anything else that failed did not take place.
  const failed = end === 'Failed' && call.function.name === 'execute_python'
  return <WorkLine name={line} purpose={words} mark={<Square variant={failed ? 'error' : end ? 'spent' : savedFile(result?.content) ? 'complete' : 'read'} />}
    state={failed ? <span className="work-line-failed">{end}</span> : end === 'Failed' ? 'Not done' : end || note}>
    {found && (found.markdown ? <Markdown>{found.markdown}</Markdown> : <pre className="plain">{found.output}</pre>)}
  </WorkLine>
})

export const DesktopLine = memo(({ chat, turn, line, call, result }: { chat: string; turn?: string; line?: string; call: ToolCall; result?: TranscriptItem }) => {
  const receipt = receiptOf(result?.content)
  const work: Work = { chat, turn, line, name: call.function.name, args: receiptOf(call.function.arguments), job: receiptOf(receipt.output), why: failure(receipt) }
  if (work.name === 'inspect_repository') return <Reading {...work} />
  if (work.name === 'propose_changes') return <Edit {...work} />
  if (work.name === 'propose_commit') return <CommitCard id={field(work.job.id)} folder={field(work.job.folder)} message={field(work.args.message)} error={work.why} />
  return <Command {...work} call={call} refused={!!receipt.error || !work.job.status && !!work.why} />
})

/** A reading of the folder. The passage it read opens under it. */
function Reading({ chat, line, args, job, why }: Work) {
  const read = job.status === 'observed', [words, about] = repositoryStep(args, !read)
  if (!read) return <WorkLine name={line} outcome="unread" mark={<Square variant="spent" />} purpose={words} text={about} state="Not done">
    <p>{why || 'No result was recorded.'}</p>
  </WorkLine>
  const passage = job.operation === 'read' && sourceLink(field(job.citation)), place = field(job.location) || about
  return <WorkLine name={line} outcome="read" mark={<Square variant="read" />} purpose={words} text={passage ? <span className="work-line-passage">{place}</span> : place}>
    {passage && <SourcePassage chat={chat} token={passage} />}
  </WorkLine>
}

/** How an edit ended, as saved with the reply. */
const EDITS: Record<string, [Variant, string]> = {
  applied: ['complete', 'Applied'], partial: ['partial', 'Applied in part'], proposed: ['ready', 'Proposed'], declined: ['spent', 'Skipped'],
  unchanged: ['spent', 'Not applied'], needs_recovery: ['error', 'Needs recovery'],
}

/** What an edit is for, and its files, a moved one under its new name. */
function editOf(args: Fields) {
  const operations = Array.isArray(args.operations) ? args.operations.map(receiptOf) : []
  return { purpose: field(args.description) || 'Edit', files: [...new Set(operations.map((operation) => field(operation.to) || field(operation.path)))] }
}
const editEnd = (job: Fields): [Variant, string] => EDITS[job.partial_selection ? 'partial' : field(job.status)] || ['uncertain', 'Not confirmed']

/** The edits that reached the files, as saved with the replies, the latest first. */
export function savedEdits(transcript: TranscriptItem[]) {
  const calls = new Map(transcript.flatMap((item) => item.tool_calls || []).map((call) => [call.id, call]))
  return transcript.flatMap((item) => {
    const call = item.role === 'tool' && item.tool_name === 'propose_changes' && item.tool_call_id && calls.get(item.tool_call_id)
    const job = receiptOf(receiptOf(item.content).output)
    if (!call || !['applied', 'partial', 'needs_recovery'].includes(field(job.status))) return []
    const [variant, state] = editEnd(job)
    return [{ id: call.id!, change: field(job.id), ...editOf(receiptOf(call.function.arguments)), variant, state }]
  }).reverse()
}

function Edit({ chat, turn, line: name, args, job, why }: Work) {
  const { purpose, files } = editOf(args), line = { name, purpose, text: files.join(', ') }
  if (why) return <WorkLine {...line} mark={<Square variant="spent" />} state="Not done">
    <p>Square stopped this edit before it reached your files. The Assistant was told: {why}</p>
  </WorkLine>
  const [variant, state] = editEnd(job)
  return createElement('square-command-trace', { chat, turn, change: field(job.id) }, <WorkLine {...line} mark={<Square variant={variant} />} state={state}>
    {job.status === 'proposed' && <p>The reply ended with this edit as a proposal. It could be applied until you quit, or changed the folder or the command permissions. After that, ask for it again.</p>}
  </WorkLine>)
}

const ENDS: Record<string, Variant> = { finished: 'complete', failed: 'error', blocked: 'error', denied: 'spent', cancelled: 'spent' }

/** A command, or a reading of GitHub, which runs as one. One that simply ran says only its time. */
function Command({ chat, turn, line, name, args, job, why, call, refused }: Work & { call: ToolCall; refused: boolean }) {
  const command = name === 'run_shell' ? field(args.command) : '', [first, ...more] = command.split('\n')
  const reason = name === 'run_shell' ? field(args.reason).trim() : toolLine(call)
  const check = job.check === true, finished = job.status === 'finished'
  // This fallback only has the saved receipt. The native card can check the files again.
  const past = check && finished && !refused
  const earlier = job.coverage === 'earlier_version'
  const word = refused ? 'Not done' : !past ? commandEnd(job) : earlier ? 'Passed on older files' : 'Passed earlier'
  // One that never started has no time, nor has a check saved while it was running.
  const ms = typeof job.elapsed_ms === 'number' ? job.elapsed_ms
    : typeof job.started_at_ms === 'number' && typeof job.ended_at_ms === 'number' ? job.ended_at_ms - job.started_at_ms : undefined
  const output = printed(name === 'github_read' ? github(job) : field(job.output)).trimEnd() || (refused ? why : field(job.message))
  const notes = [
    field(job.workdir) && `In ${job.workdir}.`,
    typeof job.exit_code === 'number' && job.exit_code !== 0 && `Exit code ${job.exit_code}.`,
    (job.automatic === true || job.status === 'blocked') && field(job.policy_reason),
    check && earlier && 'The files had already changed when this result was recorded.',
    check && job.coverage === 'partial' && 'Only some inputs were tracked.',
    check && !refused && 'The reply keeps only the check result. The current files are unverified.',
    job.truncated === true && 'Only the end of what it printed is kept.',
    job.status === 'unknown' && 'Look at what it did before you ask for it again.',
  ].filter(Boolean)
  const outcome = refused ? 'refused' : neverStarted(job) ? 'not_run' : field(job.status)
  return createElement('square-command-trace', { chat, turn, call: call.id || '', job: field(job.job_id), outcome },
    <WorkLine name={line} mark={<Square variant={refused ? 'spent' : past ? 'uncertain' : ENDS[field(job.status)] || 'uncertain'} />} purpose={reason} text={first + (more.length ? ' …' : '')}
      state={<span className={finished && !check ? 'sr-only' : ['failed', 'blocked'].includes(field(job.status)) ? 'work-line-failed' : undefined}>{word}</span>}
      measure={ms !== undefined && (ms < 500 ? '<1 s' : duration(ms / 1000))}>
      <div className="work-line-sheet">
        {command && <pre><bdo dir="ltr">{command}</bdo></pre>}
        {output && <pre dir="ltr" tabIndex={0} aria-label="What it printed">{output}</pre>}
      </div>
      {notes.length > 0 && <p>{notes.join(' ')}</p>}
    </WorkLine>)
}

/** What a reading of GitHub returned: how much of it, then its rows as GitHub gives them. */
function github(job: Fields) {
  const filter = field(job.state_filter) !== 'all' ? field(job.state_filter) : ''
  const scope = job.complete && typeof job.total === 'number' ? job.total + (filter ? ' matching' : ' total')
    : job.complete === false && typeof job.returned_count === 'number' ? job.returned_count + ' returned · Partial results' : ''
  const counts = Object.entries(receiptOf(job.state_counts))
    .filter(([, count]) => typeof count === 'number' && (count > 0 || (job.complete && !filter)))
    .map(([state, count]) => count + ' ' + state.toLowerCase())
  return typeof job.complete !== 'boolean' ? field(job.output) : [
    [scope, filter && 'Filtered to ' + filter].filter(Boolean).join(' · '), counts.join(' · '), field(job.message), JSON.stringify(job.items ?? job.item, null, 2),
  ].filter(Boolean).join('\n')
}
