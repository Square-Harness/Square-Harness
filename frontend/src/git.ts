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
  /** Its text on screen is not saved. */
  draft?: boolean
  /** In conflict: the sides that have this file. Null when neither can be taken whole here. */
  sides?: { ours: boolean; theirs: boolean } | null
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
  /** Untrusted: the settings and the programs that “Turn on Git” is about. Null when it cannot be turned on: `note` says why. */
  programs?: string | null
  repo: GitRepo | null; index: string
  /** `outside`: staged, but outside the linked folder. A commit takes them too. */
  staged: GitRow[]; changes: GitRow[]; conflicts: GitRow[]; outside: GitRow[]
  /** The commit that the Assistant suggested last. `files`: null for a message alone. `stale`: why it can no longer be made. */
  proposal?: null | { id: string; message: string; files: Pick<GitRow, 'path' | 'digest' | 'status'>[] | null; index: string; stale: string | null }
  problems: (string | { path?: string | null; note?: string | null })[]
}
export interface GitDiff { folder: string; folder_name: string; path: string; side: GitSide; digest: string; before: string | null; after: string | null; note: string | null }

/** Lines counted from 0, the last left out, in the two texts of a diff. */
export type GitChange = { before: [number, number]; after: [number, number] }
/** `change`: that one alone, in a request that names no other file. */
export type GitItem = Pick<GitRow, 'path' | 'digest'> & { change?: GitChange }
/** The bridge adds the message of `git_commit` and `git_amend` and the name of `git_branch`, from the field beside the
 * button. `pushed`: the reader was told that a server has the commit already. */
export type GitRequest = { verb: 'git_stop'; folder: string }
  | { verb: 'git_trust'; folder: string; programs: string }
  | { verb: 'git_switch'; folder: string; branch: string }
  | { verb: 'git_branch'; folder: string; head: string | null }
  | { verb: 'git_amend' | 'git_uncommit'; folder: string; index: string; pushed: boolean }
  | { verb: 'git_stage' | 'git_unstage' | 'git_discard'; folder: string; items: GitItem[] }
  | { verb: 'git_undo'; folder: string; operations: string[] }
  | { verb: 'git_take'; folder: string; side: 'ours' | 'theirs'; items: GitItem[] }
  | { verb: 'git_abort'; folder: string; index: string }
  | { verb: 'git_fetch'; folder: string }
  | { verb: 'git_pull'; folder: string; head: string }
  | { verb: 'git_push'; folder: string; remote: string; to: string; addresses: string[]; seal: string; head: string }
  | { verb: 'git_commit'; folder: string; index: string; all: GitItem[] | null }
export type GitRefusal = { path: string | null; code: string; note: string }
export interface GitReply {
  folder: string; status: GitStatus; done: string[]; refused: GitRefusal[]
  /** Of a discard: what `git_undo` gives back, and the files that went to the trash. */
  operations?: string[]; trashed?: string[]
  /** The end of what the programs of the repository printed; `cut`: only the end. */
  output: string | null; cut?: boolean
  commit: null | { oid: string; subject: string; differs: boolean }
  /** The branch of now, once changed or created. */
  branch?: null | { name: string; created: boolean; note: string | null }
  undone?: null | { oid: string; subject: string; message: string }
  /** A merge given up. `kept`: the name in Git's stash of the files as they were; null when nothing was to be kept. */
  abandoned?: null | { kept: string | null; oid: string | null }
  server?: null | { did: 'fetch' | 'pull' | 'push'; remote: string; name?: string; commits?: number; first?: boolean; note?: string | null }
}
/** Where a push goes, as last seen here. `first`: never seen there. `follow`: the branch follows it afterwards. */
export interface GitServer { remote: string; to: string; name: string; addresses: string[]; /** Of the whole addresses, with what is not shown. */ seal: string; branch: string; head: string; commits: number; behind: number; first: boolean; follow: boolean }
export interface GitBranch { name: string; oid: string; /** The other folder where it is open. */ elsewhere: string | null }
/** `pushed`: the branches of a server that hold it, as last seen here. */
export interface GitLast { oid: string; subject: string; message: string; parents: number; pushed: string[] }
/** Texts of the reader that a discard replaced. `ready`: the file is still as the discard left it. */
export interface GitDiscards { discards: { operation: string; path: string; created: number; ready: boolean }[]; unreadable: number }
/** What the last action has to say. `lost`: no answer came, so only the repository can tell. */
export type GitOutcome = { verb: GitRequest['verb']; lost?: string } & Partial<Pick<GitReply, 'done' | 'operations' | 'trashed' | 'refused' | 'output' | 'cut' | 'commit' | 'undone' | 'abandoned' | 'server'>> & {
  on?: string | null; branch?: GitReply['branch']; /** The message of an undone commit is back in its field. */ restored?: boolean }

export const itemsOf = (rows: GitRow[]): GitItem[] => rows.map(({ path, digest }) => ({ path, digest }))
/** What a button carries for the bridge. */
export const carried = (request: GitRequest) => JSON.stringify(request)

const readStatus = (folder: string): Promise<GitStatus> => ask({ verb: 'git_status', folder })
export const readGitDiff = (folder: string, path: string, side: GitSide): Promise<GitDiff> => ask({ verb: 'git_diff', folder, path, side })
export const readBranches = (folder: string): Promise<{ branches: GitBranch[] }> => ask({ verb: 'branches', folder })
export const readLastCommit = (folder: string): Promise<GitLast> => ask({ verb: 'last_commit', folder })
export const readServer = (folder: string): Promise<GitServer> => ask({ verb: 'server', folder })
const readDiscards = (folder: string): Promise<GitDiscards> => ask({ verb: 'discards', folder })
export const readDiscarded = (folder: string, id: string): Promise<{ path: string; text: string }> => ask({ verb: 'discarded', folder, id })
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
  busy: ReadonlySet<string>; stopping: boolean
  /** What can last under way: a commit, another branch. Nothing else is written meanwhile. */
  committing: boolean; doing: GitRequest['verb'] | null
  discards: GitDiscards | null
  /** The message as typed; null while nothing was typed. */
  typed: string | null
}
const LONG: GitRequest['verb'][] = ['git_commit', 'git_amend', 'git_uncommit', 'git_switch', 'git_branch', 'git_abort', 'git_fetch', 'git_pull', 'git_push']
class Repository {
  /** The message typed to replace this commit, until it is replaced. */
  amending: { oid: string; text: string } | null = null
  shown: Shown
  #listeners = new Set<() => void>()
  /** Answers are numbered: one that began before what is on screen is not shown over it. */
  #turn = 0
  #seen = 0
  #loading: Promise<void> | null = null
  #again = false
  #acting = 0
  constructor(readonly folder: string) {
    this.shown = { status: null, error: '', outcome: null, busy: new Set(), committing: false, doing: null, stopping: false, discards: null, typed: loadDraftCommit(folder) }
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
        // Apart: it comes from Square's journal, and stops nothing here.
        await readDiscards(this.folder).then((discards) => this.#put({ discards }), () => { /* those shown stay */ })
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
  /** Follow the action of the gesture under way. Nothing may come before it in the event. Gives its answer, or null.
   * `apart`: the message was typed in another field than that of Changes. */
  async act(request: GitRequest, apart = false): Promise<GitReply | null> {
    const doing = answered(), { verb } = request, sent = this.message, commit = LONG.includes(verb)
    const paths = 'items' in request ? request.items.map(({ path }) => busyKey(verb === 'git_unstage' ? 'staged' : 'changes', path)) : []
    const alone = !this.#acting++
    this.#put({ busy: new Set([...this.shown.busy, ...paths]), ...(commit && { committing: true, doing: verb, outcome: null }), ...(verb === 'git_stop' && { stopping: true }) })
    let reply: GitReply | null = null, outcome: GitOutcome | null = null
    try {
      reply = await doing
      const { done, operations, trashed, refused, output, cut, commit: made, branch, undone, abandoned, server, status } = reply
      if (made || branch || undone || abandoned || server || refused.length || (verb === 'git_discard' || verb === 'git_take') && done.length) outcome = { verb, done, operations, trashed, refused, output, cut, commit: made, branch, undone, abandoned, server, on: status.repo?.branch }
      this.#take(status, ++this.#turn)
      // Only the message that was committed goes: another one may have been typed since.
      if (made && verb === 'git_commit' && !apart && this.message === sent) this.write(null)
      if (made && verb === 'git_amend') this.amending = null
      if (undone && !this.message.trim()) { this.write(undone.message.trimEnd()); outcome!.restored = true }
    } catch (reason) { outcome = { verb, lost: failure(reason) } }
    this.#acting--
    const busy = new Set(this.shown.busy), stopped = verb === 'git_stop'
    paths.forEach((path) => busy.delete(path))
    // What a commit said stays while the reader puts it right, and a discard can still be undone. The commit itself says
    // that it was stopped.
    const last = this.shown.outcome?.verb, keep = !outcome && verb !== 'git_undo' && (stopped || last === 'git_commit' || last === 'git_amend' || last === 'git_uncommit' || last === 'git_discard' || last === 'git_take' || last === 'git_abort')
    this.#put({ busy, ...(commit && { committing: false, doing: null, stopping: false }), ...(stopped && outcome && { stopping: false }), ...(!keep && { outcome }) })
    if (!reply || !alone || this.#acting) void this.load()
    if (commit || verb === 'git_discard' || verb === 'git_take' || verb === 'git_undo') window.dispatchEvent(new Event(FOLDER_SAVED))  // files, or their marks, changed
    this.#leave()
    return reply
  }
  /** A question that could not even be asked. */
  failed = (verb: GitRequest['verb'], reason: unknown) => this.#put({ outcome: { verb, lost: failure(reason) } })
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
