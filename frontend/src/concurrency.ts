// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { Activity, Concurrency, FinishedStep, LiveStep, TaskEntry, TaskSnapshot, TaskSummary, TranscriptItem } from './api.ts'

export const taskRunning = (task: TaskSummary | null | undefined) =>
  !!task && ['starting', 'running', 'pausing'].includes(task.state)

type TaskSource = Pick<TaskSnapshot, 'task'> & Partial<Pick<TaskSnapshot, 'tasks' | 'activity' | 'live'>>

/** New snapshots are authoritative, including an explicitly empty active list. */
export function activeTasks(snapshot: TaskSource): TaskEntry[] {
  if (snapshot.tasks !== undefined) return snapshot.tasks.filter((entry) => taskRunning(entry.task))
  return taskRunning(snapshot.task)
    ? [{ task: snapshot.task!, activity: snapshot.activity || [], live: snapshot.live || null }]
    : []
}

export const taskById = (snapshot: TaskSource, id: string | null | undefined) =>
  activeTasks(snapshot).find((entry) => entry.task.id === id)

export const taskForJob = (snapshot: TaskSource, kind: TaskSummary['kind'], id: string | null) =>
  activeTasks(snapshot).find((entry) => entry.task.kind === kind && entry.task.target === id)

/** The Assistant's own reply in its conversation (the step being written): a 'chat' Task of that conversation that
 * carries no run. A run's carrier, and a card or an investigation that streams into the conversation, carry a run. */
export const assistantStep = (snapshot: TaskSource, chat: string | null) =>
  chat ? activeTasks(snapshot).find((entry) => entry.task.kind === 'chat' && entry.task.target === chat && !entry.task.run) : undefined

export function commandActivity(live?: TaskEntry['live']) {
  const phase = live?.steps.at(-1)
  if (phase?.type !== 'notice' || !phase.progress) return
  if (phase.command_phase === 'pending') return { variant: 'ready' as const, text: 'Review command' }
  if (phase.command_phase === 'reading') return { variant: 'ready' as const, text: 'Review folder access' }
  if (phase.command_phase === 'changes') return { variant: 'ready' as const, text: 'Review edits' }
  if (phase.command_phase === 'running') return { variant: 'running' as const, text: 'Running command' }
}

export function chatWork(snapshot: TaskSnapshot, id: string | null) {
  if (!id) return { active: undefined, queued: undefined, routing: false, blocked: false }
  const active = activeTasks(snapshot).find((entry) => entry.task.target === id || entry.task.origin_chat === id || entry.live?.chat === id)
  const queued = snapshot.queue.find((task) => task.target === id || task.origin_chat === id)
  const routing = !!id && snapshot.routing.includes(id)
  return { active, queued, routing, blocked: !!active || !!queued || routing }
}

export const concurrencyLimits = (snapshot: TaskSnapshot, status?: { concurrency?: Concurrency } | null): Concurrency =>
  snapshot.concurrency || status?.concurrency || { chats: 10, requests: 200, active: activeTasks(snapshot).length }

export const capacityFull = (snapshot: TaskSnapshot, status?: { concurrency?: Concurrency } | null) =>
  activeTasks(snapshot).length >= concurrencyLimits(snapshot, status).chats || snapshot.queue.length > 0

/** Queued work also belongs to the folder it was submitted in. */
export const workspaceBusy = (snapshot: TaskSnapshot) =>
  activeTasks(snapshot).length > 0 || snapshot.queue.length > 0 || snapshot.routing.length > 0

function updateEntry(snapshot: TaskSnapshot, id: string, seq: number, update: (entry: TaskEntry) => TaskEntry): TaskSnapshot {
  const tasks = activeTasks(snapshot).map((entry) => entry.task.id === id ? update(entry) : entry)
  const legacy = tasks.find((entry) => entry.task.id === snapshot.task?.id)
  return { ...snapshot, tasks, seq: Math.max(seq, snapshot.seq), ...(legacy ? { task: legacy.task, activity: legacy.activity, live: legacy.live } : {}) }
}

export function reduceTask(snapshot: TaskSnapshot, task: TaskSummary, seq: number): TaskSnapshot {
  const tasks = activeTasks(snapshot).filter((entry) => entry.task.id !== task.id)
  const previous = taskById(snapshot, task.id)
  if (taskRunning(task)) tasks.push({ task, activity: previous?.activity || [], live: previous?.live || null })
  // Keep legacy consumers pointed at the same task until it leaves; new tasks never
  // replace another task's buffers. Terminal summaries remain available separately.
  const legacy = tasks.find((entry) => entry.task.id === snapshot.task?.id) || tasks[0]
  return {
    ...snapshot, tasks, seq: Math.max(seq, snapshot.seq),
    task: legacy?.task || task,
    activity: legacy?.activity || previous?.activity || [],
    live: legacy?.live || null,
  }
}

export function reduceActivity(snapshot: TaskSnapshot, task: string, activity: Activity, seq: number): TaskSnapshot {
  return updateEntry(snapshot, task, seq, (entry) => ({ ...entry, activity: [...entry.activity.slice(-199), activity] }))
}

export type ChatEvent = {
  seq: number; task: string; chat: string; kind: 'start' | 'delta' | 'end' | 'discard' | 'tool' | 'result' | 'notice' | 'experiment' | 'progress' | 'done'
  thinking?: string; text?: string; item?: TranscriptItem; done?: FinishedStep
  command_phase?: 'pending' | 'running' | 'changes' | null; reading?: Record<string, unknown>
}

export function reduceChat(snapshot: TaskSnapshot, event: ChatEvent): TaskSnapshot {
  return updateEntry(snapshot, event.task, event.seq, (entry) => {
    if (!entry.live || entry.live.chat !== event.chat) return entry
    // The current phase is replaced, cleared explicitly, or superseded by model output.
    const steps: LiveStep[] = event.kind === 'start' || event.kind === 'progress' || event.kind === 'done'
      ? entry.live.steps.filter((step) => !('progress' in step && step.progress)) : [...entry.live.steps]
    if (event.kind === 'start') steps.push({ type: 'call', thinking: '', text: '' })
    else if (event.kind === 'progress' && event.text) steps.push({ type: 'notice', text: event.text, progress: true,
      ...(event.command_phase && { command_phase: event.command_phase }), ...(event.reading && { reading: event.reading }) })
    else if (event.kind === 'delta' || event.kind === 'discard' || event.kind === 'done') {
      // Output belongs to the current model call, even when a notice (a provider wait) was shown after it started.
      let index = steps.length - 1
      while (index >= 0 && steps[index].type !== 'call') index -= 1
      const call = steps[index]
      if (call?.type === 'call') {
        if (event.kind === 'discard') steps.splice(index, 1)
        else if (event.done) steps[index] = { ...call, done: [...(call.done || []), event.done] }
        else steps[index] = { ...call, thinking: call.thinking + (event.thinking || ''), text: call.text + (event.text || '') }
      }
    } else if (event.kind === 'tool' || event.kind === 'result' || event.kind === 'notice') steps.push({ type: event.kind, text: event.text || '' })
    else if (event.kind === 'experiment' && event.item?.role === 'experiment') steps.push({ type: 'experiment', item: event.item })
    return { ...entry, live: { ...entry.live, steps } }
  })
}
