// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Git in the folder linked to the conversation, as the user sees and changes it (components/GitPanel.tsx, GitDiff.tsx).
// In the desktop app only, like folder.ts. Reading goes through `squareFolder`. Writing takes a real click on a button
// that carries its request in `data-square-git`, or Cmd+Enter in the field of the commit message: the bridge
// (command_bridge.js) takes the request as it sees the gesture, and `squareGitAct` only gives its answer.
// Everything here is kept by folder, the revision of the link: nothing is shared between two folders.

import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { DRAFTS_CLEARED, loadDraftCommit, saveDraftCommit } from './drafts'
import { notebookPages } from './panels'
import { closeGoneTabs, openResult, parse } from './router'
import { ask, FOLDER_RELINKED, FOLDER_SAVED, hasFolder, placeNow, type Relinked } from './folder'

export type GitSide = 'staged' | 'changes'
/** `U`: not followed by Git. `C`: in conflict. */
export type GitLetter = 'M' | 'A' | 'D' | 'R' | 'T' | 'U' | 'C'
/** `digest`: what was shown, checked before anything is written. `reason`: why nothing can be done to it here. */
export interface GitRow {
  path: string; was: string | null; status: GitLetter; kind: 'text' | 'binary' | 'large' | 'link' | 'submodule' | 'repository'
  digest: string; can_stage: boolean; can_unstage: boolean; can_discard: boolean; reason: string | null
  /** The marks of a conflict are still in the text. */
  marks: boolean
  /** Its name is one that files with passwords and keys have. */
  secret: boolean
}
export interface GitRepo {
  branch: string | null; head: string | null; detached: boolean; upstream: string | null; ahead: number; behind: number
  operation: null | 'merge' | 'rebase' | 'cherry-pick' | 'revert'; locked: null | { since: string | number }; message: string | null
}
export interface GitStatus {
  folder: string
  /** `untrusted`: read apart from the repository's own programs, so nothing can be written yet. */
  state: 'ready' | 'untrusted' | 'none' | 'unavailable'; note?: string | null
  /** Untrusted again: its programs or settings are no longer those the user turned on. */
  changed?: boolean
  repo: GitRepo | null; index: string
  /** `outside`: staged, but outside the linked folder. A commit takes them too. */
  staged: GitRow[]; changes: GitRow[]; conflicts: GitRow[]; outside: GitRow[]
  problems: (string | { path?: string | null; note?: string | null })[]
}
export interface GitDiff { folder: string; path: string; side: GitSide; digest: string; before: string | null; after: string | null; note: string | null }

export type GitItem = Pick<GitRow, 'path' | 'digest'>
export type GitRequest = { verb: 'git_trust' | 'git_stop'; folder: string }
  | { verb: 'git_stage' | 'git_unstage' | 'git_discard'; folder: string; items: GitItem[] }
  | { verb: 'git_undo'; folder: string; operations: string[] }
  | { verb: 'git_commit'; folder: string; index: string; all: GitItem[] | null }
export type GitRefusal = { path: string | null; code: string; note: string }
export interface GitReply {
  folder: string; status: GitStatus; done: string[]; refused: GitRefusal[]
  /** Of a discard: what `git_undo` gives back, and the files that went to the trash. */
  operations?: string[]; trashed?: string[]
  output: string | null
  commit: null | { oid: string; subject: string; differs: boolean }
}
/** What the last action has to say. `lost`: no answer came, so only the repository can tell. */
export type GitOutcome = { verb: GitRequest['verb']; lost?: string } & Partial<Pick<GitReply, 'done' | 'operations' | 'trashed' | 'refused' | 'output' | 'commit'>> & { branch?: string | null }

export const itemsOf = (rows: GitRow[]): GitItem[] => rows.map(({ path, digest }) => ({ path, digest }))
/** What a button carries for the bridge. */
export const carried = (request: GitRequest) => JSON.stringify(request)

const readStatus = (folder: string): Promise<GitStatus> => ask({ verb: 'git_status', folder })
export const readGitDiff = (folder: string, path: string, side: GitSide): Promise<GitDiff> => ask({ verb: 'git_diff', folder, path, side })
/** The answer to the gesture under way. Call it at once, in the event. */
function answered(): Promise<GitReply> {
  const act = hasFolder() && (globalThis as { squareGitAct?: () => Promise<GitReply> }).squareGitAct
  return act ? act() : Promise.reject(new Error('Git is available in the desktop app only.'))
}
/** The native part refuses with a sentence. Without any answer, what was asked may have been done. */
const failure = (reason: unknown) => typeof reason === 'string' ? reason : reason instanceof TypeError ? 'Square got no answer.' : (reason as Error).message

type Shown = {
  /** With an `error`, the last state read: the message stays under the reader's hands, and nothing can be written. */
  status: GitStatus | null; error: string; outcome: GitOutcome | null
  /** The paths being staged, unstaged or discarded, by side. */
  busy: ReadonlySet<string>; committing: boolean; stopping: boolean
  /** The message as typed; null while nothing was typed. */
  typed: string | null
}
class Repository {
  shown: Shown
  #listeners = new Set<() => void>()
  /** Answers are numbered: one that began before what is on screen is not shown over it. */
  #turn = 0
  #seen = 0
  #loading: Promise<void> | null = null
  #again = false
  #acting = 0
  constructor(readonly folder: string) {
    this.shown = { status: null, error: '', outcome: null, busy: new Set(), committing: false, stopping: false, typed: loadDraftCommit(folder) }
  }
  read = () => this.shown
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    if (!repositories.has(this.folder)) repositories.set(this.folder, this)
    return () => { this.#listeners.delete(listener); queueMicrotask(() => this.#leave()) }  // another part may show it at once
  }
  /** Shown nowhere: only what cannot be read again is kept. */
  #leave() {
    if (this.#listeners.size || this.#acting || repositories.get(this.folder) !== this) return
    const { typed, outcome } = this.shown
    if (typed === null && !outcome) repositories.delete(this.folder)
    else this.shown = { ...this.shown, status: null, error: '' }
  }
  #put(change: Partial<Shown>) { this.shown = { ...this.shown, ...change }; this.#listeners.forEach((listener) => listener()) }
  #take(status: GitStatus, turn: number) {
    if (turn < this.#seen) return
    this.#seen = turn
    this.#put({ status, error: '' })
  }
  /** Read the state again. A call made during a reading is answered by another one, after it. */
  load(): Promise<void> {
    if (this.#loading) { this.#again = true; return this.#loading }
    const run = async () => {
      do {
        this.#again = false
        const turn = ++this.#turn
        // An answer is refused when a permission or the folder changes while it is prepared: ask twice before saying so.
        try { this.#take(await readStatus(this.folder).catch(() => readStatus(this.folder)), turn) }
        catch (reason) { if (turn >= this.#seen) this.#put({ error: failure(reason) }) }
      } while (this.#again)
    }
    this.#loading = run().finally(() => { this.#loading = null; this.#leave() })
    return this.#loading
  }
  get message() { return this.shown.typed ?? this.shown.status?.repo?.message ?? '' }
  write(text: string | null) {
    // Emptied by the reader, a message Git had prepared does not come back.
    const typed = text === '' && !this.shown.status?.repo?.message ? null : text
    saveDraftCommit(this.folder, typed)
    this.#put({ typed })
  }
  /** Follow the action of the gesture under way. Nothing may come before it in the event. Gives its answer, or null. */
  async act(request: GitRequest): Promise<GitReply | null> {
    const doing = answered(), { verb } = request, sent = this.message, commit = verb === 'git_commit'
    const paths = 'items' in request ? request.items.map(({ path }) => busyKey(verb === 'git_unstage' ? 'staged' : 'changes', path)) : []
    const alone = !this.#acting++
    this.#put({ busy: new Set([...this.shown.busy, ...paths]), ...(commit && { committing: true, outcome: null }), ...(verb === 'git_stop' && { stopping: true }) })
    let reply: GitReply | null = null, outcome: GitOutcome | null = null
    try {
      reply = await doing
      const { done, operations, trashed, refused, output, commit: made, status } = reply
      if (made || refused.length || verb === 'git_discard' && done.length) outcome = { verb, done, operations, trashed, refused, output, commit: made, branch: status.repo?.branch }
      this.#take(status, ++this.#turn)
      // Only the message that was committed goes: another one may have been typed since.
      if (made && this.message === sent) this.write(null)
    } catch (reason) { outcome = { verb, lost: failure(reason) } }
    this.#acting--
    const busy = new Set(this.shown.busy), stopped = verb === 'git_stop'
    paths.forEach((path) => busy.delete(path))
    // What a commit said stays while the reader puts it right, and a discard can still be undone. The commit itself says
    // that it was stopped.
    const last = this.shown.outcome?.verb, keep = !outcome && verb !== 'git_undo' && (stopped || last === 'git_commit' || last === 'git_discard')
    this.#put({ busy, ...(commit && { committing: false, stopping: false }), ...(stopped && outcome && { stopping: false }), ...(!keep && { outcome }) })
    if (!reply || !alone || this.#acting) void this.load()
    if (commit || verb === 'git_discard' || verb === 'git_undo') window.dispatchEvent(new Event(FOLDER_SAVED))  // files, or their marks, changed
    this.#leave()
    return reply
  }
  dismiss = () => this.#put({ outcome: null })
}
export type { Repository }
export const busyKey = (side: GitSide, path: string) => side + ':' + path

const repositories = new Map<string, Repository>()
function repositoryOf(folder: string) {
  const known = repositories.get(folder) ?? new Repository(folder)
  repositories.set(folder, known)
  return known
}
// The same folder was linked again: its message goes on under its new revision, unless one was typed there.
window.addEventListener(FOLDER_RELINKED, (event) => {
  const { from } = (event as CustomEvent<Relinked>).detail, now = placeNow(from, '')
  const typed = repositories.get(from)?.shown.typed ?? loadDraftCommit(from)
  if (now.path || now.folder === from || typed === null) return
  const next = repositoryOf(now.folder)
  if (next.shown.typed !== null) return
  next.write(typed)
  saveDraftCommit(from, null)
  repositories.delete(from)
})
window.addEventListener(DRAFTS_CLEARED, () => repositories.forEach((repository) => repository.write(null)))

const none = () => () => {}
/** The repository of a linked folder while `watched`: read when it is first shown, when the reader comes back to the
 * window, and after a save. GitPanel follows the disk in between. */
export function useGit(folder: string | undefined, watched: boolean) {
  const repository = folder === undefined || !hasFolder() ? null : repositoryOf(folder)
  const read = useCallback(() => repository?.read() ?? null, [repository])
  const shown = useSyncExternalStore(repository?.subscribe ?? none, read)
  useEffect(() => {
    if (!repository || !watched) return
    const back = () => { if (document.visibilityState === 'visible') void repository.load() }
    back()
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', back)
    window.addEventListener(FOLDER_SAVED, back)
    return () => { window.removeEventListener('focus', back); document.removeEventListener('visibilitychange', back); window.removeEventListener(FOLDER_SAVED, back) }
  }, [repository, watched])
  return { repository, shown }
}

/** How many files the list holds: one that is on both sides counts once. */
export const countOf = (status: GitStatus | null | undefined) => !status ? 0
  : new Set([...status.staged, ...status.changes, ...status.conflicts, ...status.outside].map(({ path }) => path)).size

/** The changes of a file, as a tab of the notebook (ResultPanel). */
const DIFF = 'git:'
export const isGitDiff = (result: string | null | undefined): result is string => !!result?.startsWith(DIFF) && hasFolder()
export const gitDiffId = (side: GitSide, folder: string, path: string) => `${DIFF}${side}:${folder}:${path}`
export function parseGitDiff(id: string): { side: GitSide; folder: string; path: string } {
  const [, side, folder] = id.split(':', 3)
  return { side: side === 'staged' ? 'staged' : 'changes', folder, path: id.slice(DIFF.length + side.length + folder.length + 2) }
}
/** A commit, as a tab of the notebook (GitGraph.tsx). */
const COMMIT = 'git-commit:'
export const isCommit = (result: string | null | undefined): result is string => !!result?.startsWith(COMMIT) && hasFolder()
export const commitId = (folder: string, commit: string) => `${COMMIT}${folder}:${commit}`
export function parseCommit(id: string): { folder: string; commit: string } {
  const [, folder, commit] = id.split(':', 3)
  return { folder, commit }
}
/** Show a change or a commit in the notebook, in place of the last one looked at. */
export function openAlone(id: string) {
  const chat = parse(window.location.hash).id, from = window.location.hash
  if (!chat || !openResult(id) || window.location.hash === from) return
  const others = notebookPages(chat).filter((key) => { const old = key.startsWith('result:') ? key.slice('result:'.length) : ''; return old !== id && (isGitDiff(old) || isCommit(old)) })
  // Once the new one is in front.
  if (others.length) window.addEventListener('hashchange', () => requestAnimationFrame(() => closeGoneTabs(others)), { once: true })
}
