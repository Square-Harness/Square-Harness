// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { Activity, Concurrency, LiveStep, TaskEntry, TaskSnapshot, TaskSummary, TranscriptItem } from './api.ts'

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

/** The conversation a turn run in parallel works for (its own conversation is hidden and listed nowhere), or null
 * for any other task. */
export const parallelFor = (task: TaskSummary) =>
  task.kind === 'chat' && !!task.origin_chat && task.origin_chat !== task.target ? task.origin_chat : null

export function chatWork(snapshot: TaskSnapshot, id: string | null) {
  if (!id) return { active: undefined, all: [] as TaskEntry[], queued: undefined, scheduled: [] as TaskSummary[], routing: false, blocked: false }
  // Every task at work in the conversation: its own turn, a turn run in parallel beside it (a hidden conversation's
  // turn: `target` is not this conversation, `origin_chat` is), a job started from one of its cards.
  const mine = activeTasks(snapshot).filter((entry) => entry.task.target === id || entry.task.origin_chat === id || entry.live?.chat === id)
  // The conversation's own Assistant turn leads (its live steps, its Thinking line); else whatever is at work.
  const active = (mine.find((entry) => entry.task.kind === 'chat' && entry.task.target === id) || mine[0]) as TaskEntry | undefined
  // A turn or job waiting for a free slot blocks a new message; a request scheduled for when the work ends does not.
  const queued = snapshot.queue.find((task) => !task.followup && (task.target === id || task.origin_chat === id))
  const scheduled = snapshot.queue.filter((task) => task.followup && task.target === id)
  const routing = !!id && snapshot.routing.includes(id)
  // `all`: Pause reaches every task at work in the conversation.
  return { active, all: mine, queued, scheduled, routing, blocked: !!active || !!queued || routing }
}

export const concurrencyLimits = (snapshot: TaskSnapshot, status?: { concurrency?: Concurrency } | null): Concurrency =>
  snapshot.concurrency || status?.concurrency || { chats: 10, requests: 200, active: activeTasks(snapshot).length }

/** Work waiting for a free place. A request scheduled for when its conversation's work ends waits for no place, and
 * can wait for days: it is not counted. */
export const waitingForPlace = (snapshot: TaskSnapshot) => snapshot.queue.filter((task) => !task.followup)

export const capacityFull = (snapshot: TaskSnapshot, status?: { concurrency?: Concurrency } | null) =>
  activeTasks(snapshot).length >= concurrencyLimits(snapshot, status).chats || waitingForPlace(snapshot).length > 0

/** Queued work also belongs to the folder it was submitted in. A scheduled request is saved in its folder (the server
 * refuses to open another folder while one could not be saved). */
export const workspaceBusy = (snapshot: TaskSnapshot) =>
  activeTasks(snapshot).length > 0 || waitingForPlace(snapshot).length > 0 || snapshot.routing.length > 0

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
  seq: number; task: string; chat: string; kind: 'start' | 'delta' | 'end' | 'discard' | 'tool' | 'result' | 'notice' | 'experiment' | 'progress'
  thinking?: string; text?: string; item?: TranscriptItem
}

export function reduceChat(snapshot: TaskSnapshot, event: ChatEvent): TaskSnapshot {
  return updateEntry(snapshot, event.task, event.seq, (entry) => {
    if (!entry.live || entry.live.chat !== event.chat) return entry
    // The current phase is replaced, cleared explicitly, or superseded by model output.
    const steps: LiveStep[] = event.kind === 'start' || event.kind === 'progress' ? entry.live.steps.filter((step) => !('progress' in step && step.progress)) : [...entry.live.steps]
    if (event.kind === 'start') steps.push({ type: 'call', thinking: '', text: '' })
    else if (event.kind === 'progress' && event.text) steps.push({ type: 'notice', text: event.text, progress: true })
    else if (event.kind === 'delta' || event.kind === 'discard') {
      // Output belongs to the current model call, even when a notice (a provider wait) was shown after it started.
      let index = steps.length - 1
      while (index >= 0 && steps[index].type !== 'call') index -= 1
      const call = steps[index]
      if (call?.type === 'call') {
        if (event.kind === 'discard') steps.splice(index, 1)
        else steps[index] = { ...call, thinking: call.thinking + (event.thinking || ''), text: call.text + (event.text || '') }
      }
    } else if (event.kind === 'tool' || event.kind === 'result' || event.kind === 'notice') steps.push({ type: event.kind, text: event.text || '' })
    else if (event.kind === 'experiment' && event.item?.role === 'experiment') steps.push({ type: 'experiment', item: event.item })
    return { ...entry, live: { ...entry.live, steps } }
  })
}
