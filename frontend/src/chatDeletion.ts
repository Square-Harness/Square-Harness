// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { activeTasks } from './concurrency.ts'
import type { TaskSnapshot, TaskSummary } from './api.ts'

const BUSY = new Set(['queued', 'starting', 'running', 'pausing'])

function belongsToChat(task: TaskSummary | null, id: string) {
  return !!task && (task.target === id || task.origin_chat === id)
}

/** A legacy delegated job can still be using its originating conversation. A request scheduled for when its work ends
 * is no work in progress (see chatScheduled). */
export function chatDeleteBlocked(snapshot: TaskSnapshot, id: string): boolean {
  if (snapshot.routing.includes(id)) return true
  if (activeTasks(snapshot).some((entry) => belongsToChat(entry.task, id) || entry.live?.chat === id)) return true
  if (snapshot.task?.state === 'queued' && !snapshot.task.followup && belongsToChat(snapshot.task, id)) return true
  return snapshot.queue.some((task) => !task.followup && BUSY.has(task.state) && belongsToChat(task, id))
}

/** Whether the conversation has a request scheduled for when its work ends: it is cancelled on its card before the
 * conversation can be deleted (the server refuses otherwise). */
export const chatScheduled = (snapshot: TaskSnapshot, id: string) =>
  snapshot.queue.some((task) => !!task.followup && task.target === id)

/** Deletion also retires a finished turn that the task panel still remembers. */
export function withoutDeletedChat(snapshot: TaskSnapshot, id: string): TaskSnapshot {
  const removeTask = belongsToChat(snapshot.task, id) && !BUSY.has(snapshot.task!.state)
  return {
    ...snapshot,
    ...(snapshot.tasks ? { tasks: snapshot.tasks.filter((entry) => !belongsToChat(entry.task, id) && entry.live?.chat !== id) } : {}),
    task: removeTask ? null : snapshot.task,
    live: snapshot.live?.chat === id ? null : snapshot.live,
    activity: removeTask ? [] : snapshot.activity,
    approvals: removeTask ? snapshot.approvals.filter((approval) => approval.task !== snapshot.task!.id) : snapshot.approvals,
    queue: snapshot.queue.filter((task) => !belongsToChat(task, id)),
    routing: snapshot.routing.filter((chat) => chat !== id),
  }
}

/** Where the page goes when the open conversation is deleted: a new one, in its project if it had one. */
export function deletedChatDestination(hash: string, id: string, project?: string | null): string | null {
  const [, mode, selected] = hash.split('?')[0].split('/')
  return ['free', 'critic', 'explore'].includes(mode) && selected === id ? '#/free' + (project ? '?project=' + project : '') : null
}
