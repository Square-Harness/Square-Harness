// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What the Assistant changed in the linked folder and the user has not decided on, as desktop/runtime/square_review_state.py
// computes it. In the desktop app only, like the rest of the linked folder (folder.ts). Nothing here decides what a click
// does: its button carries the request (`requestOf`), command_bridge.js signs it on a real click, and the runtime refuses a
// file that is no longer as it was shown.

import { useEffect } from 'react'
import { ask, FOLDER_LINKED, FOLDER_SAVED, hasFolder, linkedRevision, type Answer } from './folder'
import type { Block, Compared, Fold } from './editor/DiffEditor'
import { hasDraft } from './fileDrafts'
import { useKeptStore } from './keptTabs'
import { linkedKey, openViewer, openWorkPanel, parse } from './router'
import { useTick } from './store'

/** Lines of the reference and of the file, separated by LF alone. */
export type ReviewChange = { id: number; before: [number, number]; after: [number, number] }
export interface ReviewRow {
  id: string; digest: string; path: string; was: string | null; kind: 'created' | 'deleted' | 'moved' | 'modified'; missing: boolean
  changes: ReviewChange[]; additions: number; deletions: number; can_keep: boolean; can_undo: boolean; reason: string; generated?: boolean
  /** A command changed it, or another application while the command ran. */
  command: boolean
}
export type Undone = { id: string; path: string; created: number }
export interface ReviewList extends Answer {
  files: ReviewRow[]
  /** What Redo can bring back, latest first. */
  undone: Undone[]
  problems: { id: string; reason: string; recovery_path?: string }[]
  /** What commands changed, latest first. `note`: what this list may lack. */
  commands: { id: string; files: string[]; note: string }[]
}
/** A row with its two texts as they are on the disk. `sha256`: of the file. */
export type ReviewFile = Answer & ReviewRow & { before: string | null; after: string | null; sha256: string | null }
export type ReviewOutcome = { id: string; done: boolean; operation?: string; path?: string; warning?: string; reason?: string }

type State = { chat: string | null; list: ReviewList | null; error: string }
let state: State = { chat: null, list: null, error: '' }, request = 0
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
function put(next: State) {
  if (next.chat === state.chat && next.error === state.error && JSON.stringify(next.list) === JSON.stringify(state.list)) return
  state = next
  listeners.forEach((listener) => listener())
}

const twice = <T,>(get: () => Promise<T>) => get().catch(get)  // a permission changed meanwhile refuses one answer
export async function refreshReview(chat: string) {
  const mine = ++request
  try {
    const list: ReviewList = await twice(() => ask({ verb: 'review_list' }))
    if (mine === request) put({ chat, list, error: '' })
  } catch (reason) {
    const { message, unlinked } = reason as Error & { unlinked?: boolean }
    if (mine === request) put(unlinked ? { chat, list: null, error: '' } : { chat, list: state.chat === chat ? state.list : null, error: message })
  }
}
export const readReview = (id: string, folder: string): Promise<ReviewFile> => twice(() => ask({ verb: 'review_read', id, folder }))

const NOTHING: State = { chat: null, list: null, error: '' }
export const useReview = (chat: string | null) => {
  const now = useKeptStore(subscribe, () => state)
  return chat && now.chat === chat ? now : NOTHING
}
/** Keeps the list up to date for the conversation shown. Gives how many files are left to review, null when there is
 * nothing to say at all. */
export function useReviewWatch(chat: string | null): number | null {
  const { list } = useReview(chat), moves = useTick(chat)
  useEffect(() => { if (chat) void refreshReview(chat) }, [chat, moves])
  useEffect(() => {
    if (!chat) return
    const again = () => { if (document.visibilityState === 'visible') void refreshReview(chat) }
    const events = ['focus', 'square-command-changed', FOLDER_SAVED, FOLDER_LINKED]
    events.forEach((name) => window.addEventListener(name, again))
    document.addEventListener('visibilitychange', again)
    // The Assistant may be at work: as often as an open file is compared with the disk (FileView.tsx).
    let timer = 0, alive = true
    const later = (wait: number) => { timer = window.setTimeout(async () => {
      const start = performance.now()
      if (document.visibilityState === 'visible') await refreshReview(chat)
      if (alive) later(Math.max(3000, 20 * (performance.now() - start)))
    }, wait) }
    later(3000)
    return () => { alive = false; window.clearTimeout(timer); events.forEach((name) => window.removeEventListener(name, again)); document.removeEventListener('visibilitychange', again) }
  }, [chat])
  return list && (list.files.length || list.undone.length || list.problems.length) ? list.files.length : null
}

/** Whether the changes left can be shown in the file itself: it is there, and is a text. */
export const inFile = (row: ReviewRow) => row.kind !== 'deleted' && !row.missing && !row.reason
/** The file whose first change is to be shown, by its key; its tab does it once it can (Review.tsx). */
let first = ''
export const FIRST_CHANGE = 'square-first-change'
export const firstAsked = (key: string) => first === key
export const firstShown = () => { first = '' }
/** The row To review is asked to show (Review.tsx). */
let wanted = ''
export const REVIEW_ASKED = 'square-review-asked'
/** Kept until that row is shown: To review behind another tab still has the list from before. */
export const rowAsked = () => state.list?.files.some(({ id }) => id === wanted) ? wanted : (wanted = '')
export const rowShown = () => { wanted = '' }
/** From a line of the conversation (command_card.js): show these files, those left to review first. Several left to review
 * open To review, on the first of them; one opens itself, at its first change. */
export function showFilesInEditor(chat: string, paths: string[]): boolean {
  const list = state.chat === chat ? state.list : null
  const left = list?.files.filter((item) => paths.some((path) => item.path === path || item.was === path)) ?? []
  if (left.length < 2) return !!paths.length && showInEditor(chat, left[0]?.path ?? paths[0])
  wanted = left[0].id
  openWorkPanel('review')
  window.dispatchEvent(new Event(REVIEW_ASKED))
  return true
}
/** Show a file in the editor, at the first change left to review in it. False when it cannot be shown. */
export function showInEditor(chat: string, path: string): boolean {
  const list = state.chat === chat ? state.list : null, folder = list?.folder ?? linkedRevision(chat)
  if (parse(window.location.hash).id !== chat || !folder) return false
  const row = list?.files.find((item) => item.path === path || item.was === path)
  if (row && !inFile(row)) { wanted = row.id; openWorkPanel('review'); window.dispatchEvent(new Event(REVIEW_ASKED)); return true }
  const key = linkedKey(folder, row?.path ?? path)
  first = row && !hasDraft(key) ? key : ''
  openViewer({ kind: 'folder', folder, path: row?.path ?? path })
  window.dispatchEvent(new Event(FIRST_CHANGE))
  return true
}

/** What a button asks for once clicked. Keep and Undo: files as they were shown, whole or only some of their changes.
 * Redo: undos, latest first. */
export const requestOf = (verb: 'keep' | 'undo', folder: string, files: { id: string; digest: string }[], changes: number[] | null = null) =>
  ({ 'data-square-review': JSON.stringify({ verb: 'review_' + verb, folder, items: files.map(({ id, digest }) => ({ id, digest, changes })) }) })
export const redoOf = (folder: string, operations: string[]) =>
  ({ 'data-square-review': JSON.stringify({ verb: 'review_redo', folder, operations }) })
/** Do what the button just clicked carries. Call it at once, in the event. */
export function reviewAct(): Promise<Answer & { done: ReviewOutcome[] }> {
  const act = hasFolder() && (globalThis as { squareReviewAct?: () => Promise<Answer & { done: ReviewOutcome[] }> }).squareReviewAct
  // The lines of the conversation show the same files (command_card.js).
  return act ? act().finally(() => window.dispatchEvent(new Event('square-command-changed'))) : Promise.reject(new Error('Linked folders are available in the desktop app only.'))
}

/** Unchanged lines left around a change when the others are folded: those of the other diffs (CONTEXT in revisions.py). */
const CONTEXT = 3
/** A text as the editor holds it, and the line where each LF line starts there: a \r alone starts one too. */
function held(raw: string) {
  const text = raw.replace(/^\uFEFF/, ''), at = [0]
  for (const line of text.split('\n').slice(0, -1)) at.push(at.at(-1)! + line.replace(/\r$/, '').split('\r').length)
  const lines = text.replace(/\r\n?/g, '\n'), count = lines.split('\n').length
  if (text && !text.endsWith('\n')) at.push(count)
  return { text: lines, at, count }
}
/** The two versions and their changes, in the lines of the editor and in the same order. `whole`: no line is folded. */
export function comparedOf({ before, after, changes }: Pick<ReviewFile, 'before' | 'after' | 'changes'>, whole = false): Compared {
  const a = held(before ?? ''), b = held(after ?? '')
  const blocks: Block[] = changes.map((change) => ({ a: { from: a.at[change.before[0]], to: a.at[change.before[1]] }, b: { from: b.at[change.after[0]], to: b.at[change.after[1]] } }))
  const folds: Fold[] = []
  if (!whole) blocks.forEach((_, i) => { if (!i) fold({ a: 0, b: 0 }, blocks[0], 0) ; fold({ a: blocks[i].a.to, b: blocks[i].b.to }, blocks[i + 1], CONTEXT) })
  function fold(from: { a: number; b: number }, next: Block | undefined, head: number) {
    const tail = next ? CONTEXT : 0, count = Math.min((next ? next.a.from : a.count) - from.a, (next ? next.b.from : b.count) - from.b)
    if (count > head + tail + 1) folds.push({ a: from.a + head, b: from.b + head, count: count - head - tail })
  }
  return { before: a.text, now: b.text, blocks, folds }
}
