// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The steps of a worker's work, as its notebook page and its card in the conversation show them. Each family of
// workers derives them from its own record: steps/proof.ts, steps/research.ts (reviews and literature),
// steps/writeup.ts, steps/lane.ts (workers without a job of their own).
import type { ReactNode } from 'react'
import type { Variant } from './components/Square'

/** `next`: not started. `skipped`: it was not needed, or was not run. `gap`: done, with a gap: one it found, or work it
 * did not finish. */
export type Step = { title: ReactNode; line?: ReactNode; kind: 'done' | 'now' | 'next' | 'skipped' | 'failed'; gap?: boolean }

export type RunState = 'working' | 'paused' | 'stopped' | 'failed' | 'done'

/** Where a worker's work stands. `now`: one sentence on the step under way, with its full stop. `free`: the worker
 * chooses its steps as it goes, so their number says nothing about what is left and the card draws no squares. */
export type WorkerSteps = { steps: Step[]; now: string; free?: boolean }

/** The state in a word, beside its square. */
export const STATE_WORDS: Record<RunState, string> = {
  working: 'Working', paused: 'Paused', stopped: 'Stopped', failed: 'Stopped by an error', done: 'Done',
}

/** The square of work that is not done. Done, each worker has its own. */
export const STATE_SQUARES: Record<Exclude<RunState, 'done'>, Variant> = { working: 'running', paused: 'paused', stopped: 'spent', failed: 'error' }

/** Steps in their three lists, each list only when it has a step. */
export function stepGroups(steps: Step[], state: RunState, waiting = false): { label: string; rows: Step[] }[] {
  const ended = state === 'stopped' || state === 'failed'
  return [
    { label: 'Done', rows: steps.filter((step) => step.kind === 'done' || step.kind === 'skipped') },
    { label: waiting ? 'Next' : state === 'paused' ? 'Paused here' : ended ? 'Stopped here' : 'Now', rows: steps.filter((step) => step.kind === 'now' || step.kind === 'failed') },
    { label: ended ? 'Not done' : 'Still to do', rows: steps.filter((step) => step.kind === 'next') },
  ].filter((group) => group.rows.length)
}

/** A sentence as a label or a line: without its full stop. */
export const lineOf = (sentence: string) => sentence.endsWith('.') ? sentence.slice(0, -1) : sentence

/** The title of the step the work stands at, for "Paused at …". */
export const stepAt = (steps: Step[]) => {
  const title = steps.find((step) => step.kind === 'now' || step.kind === 'failed')?.title
  return typeof title === 'string' ? title : undefined
}

/** The page's sentence for work whose turn has not come. `begun`: it had done a part of it before. */
export const waitingTo = (begun: boolean) => `Waiting to ${begun ? 'continue' : 'start'}.`

/** The page's sentence while work ends its step: to be paused, or stopped for good. */
export const haltingAt = (stopping: boolean) => (stopping ? 'Stopping' : 'Pausing') + ' at the next checkpoint.'

/** The page's sentence for paused work: `at` is the title of the step it stopped at, `reason` its run's (a pause nobody
 * asked for says so). */
export const pausedAt = (at?: string, reason?: string | null) => (reason === 'interrupted' ? `Paused when the interface stopped${at ? `, at “${at}”` : ''}`
  : `Paused${at ? ` at “${at}”` : ''}`) + '. Resume continues from the last saved point.'

/** Work the Assistant ended itself, because something it met made another way better: nobody has to start it again. */
export const REPLACED = 'Stopped: the Assistant chose another way to do this.'

/** The page's sentence for stopped work. `saved`: it had saved something the page still shows. `reason`: its run's. */
export const stoppedAt = (at: string | undefined, saved: boolean, reason?: string | null) =>
  `${reason === 'retired' ? REPLACED : `Stopped${at ? ` at “${at}”` : ''}.`} ${saved ? 'What it had saved is kept below.' : 'It had saved nothing to show yet.'}`

/** Fixed steps in order, from where the work stands: those before `at` are done, `at` is under way, the others are to
 * come. `at` past the last one: all done. */
export function stepsAt(titles: { title: string; doing?: string; line?: string; done?: string; gap?: boolean; skipped?: boolean }[], at: number): Step[] {
  return titles.map(({ title, doing, line, done, gap, skipped }, i) => i < at ? { title, line: done, kind: skipped ? 'skipped' : 'done', ...(gap ? { gap } : {}) }
    : i === at ? { title, line: doing, kind: 'now' } : { title, line, kind: 'next' })
}

/** A job stopped or failed with its conversation keeps the record of a pause: its run says how it ended. */
export const endedWith = (recorded: RunState, run?: { state: string } | null): RunState =>
  recorded === 'paused' && (run?.state === 'stopped' || run?.state === 'failed') ? run.state : recorded
