// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Reading the folder linked to the conversation on screen, and saving in it what the user typed. In the desktop app only:
// `squareFolder` and `squareFolderSave` are put in the page by desktop/src-tauri/src/command_bridge.js, and
// desktop/runtime/square_folder.py answers. On the web there is no such folder: hasFolder() is false and every call is
// refused here, before any request.

import type { DiffRow, FileCompile, ForwardSync, InverseSync, TexMains, TexNames } from './api'
import type { GitCommit, GitRef } from './gitGraph'

/** Why something stays closed. `note` says it in a sentence. */
export interface FolderRefusal { path: string; refused: string; note: string }
/** The folder an answer comes from. Give it back as `folder` and the answer is refused once another one is linked.
 * `folder_name` is for display. `earlier`: the other revisions this same folder had in this conversation. */
export interface Answer { folder: string; folder_name: string; earlier?: string[]; around?: Around[] }
/** An earlier folder of this conversation, around the one linked now (`outer`) or inside it. `path`: from the outer one to
 * the inner one. */
type Around = { folder: string; outer: boolean; path: string }
/** `generated`: build output or dependencies, or in them. Shown and read, never changed here. */
/** `unlinked`: another repository. Shown, read and changed by the user here; the Assistant has no access to it. */
export interface FolderEntry { path: string; kind: 'tree' | 'file'; ignored: boolean; generated?: boolean; unlinked?: boolean }
/** What the disk looked like just before a folder was listed: its names, then the state of its files (folderStamp). */
export type Stamp = [names: string, contents: string]
/** `omitted` holds `ignore_rules` when Git's rules could not be read: `ignored` is then false everywhere. */
export type FolderListing = Answer & { entries: FolderEntry[]; omitted: string[]; stamp?: Stamp } & Partial<FolderRefusal>
/** `text` is the file as decoded, with its own line breaks, as for a file of the workspace. `fixed` says why it cannot be
 * edited here, '' when it can. */
export interface FolderText {
  path: string; name: string; kind: 'text' | 'markdown'; size: number
  modified_at: string; text: string; encoding: string; line_breaks: 'lf' | 'crlf' | 'cr' | 'mixed' | null; sha256: string; fixed: string
  /** Whether the Assistant may read this file: only then can a passage of it be quoted. */
  quotable?: boolean
}
/** What a LaTeX source or a PDF says of the other one, as for a file of the workspace (api.ts, ViewedFile). */
export type TexFacts = { pair?: string; existing_pdf?: string; compilable?: boolean; chapter?: boolean; main?: string; outdated?: string }
/** An image or a PDF: its bytes come with readFolderBytes. */
export interface FolderMedia { path: string; name: string; kind: 'image' | 'pdf'; size: number; modified_at: string }
/** `repository`: the one inside the linked folder that holds the file, which is not linked; '' for the linked folder. */
export type FolderFile = Answer & { repository?: string } & (FolderText & TexFacts | FolderMedia & TexFacts | FolderRefusal)
export type FolderBytes = Answer & ({ path: string; blob: Blob; sha256: string } | FolderRefusal)
export type FolderState = 'modified' | 'new' | 'deleted' | 'ignored' | 'conflicted'
export interface FolderChanges extends Answer {
  /** `ready`: compared with the last commit. Otherwise `note` says why there is nothing to compare with. */
  git: 'ready' | 'no_commit' | 'none' | 'unsupported' | 'unavailable'
  note: string
  /** An ignored folder is one entry, ending with '/'. */
  files: { path: string; state: FolderState }[]
  omitted: string[]
  /** What the repository looked like just before. */
  stamp?: string
}
/** What a save wrote (`text`, with \n line breaks), or why nothing was: the file is no longer the one shown. */
export type FolderSaved = Answer & { path: string; text: string } & ({ sha256: string; size: number; modified_at: string } | FolderRefusal)
export type FolderDiff = Answer & ({ path: string; sha256: string; rows: DiffRow[]; truncated: boolean } | FolderRefusal)
export interface FolderName { path: string }
/** `line` from 1. `column` (from 0) and `length` in UTF-16 units, as the editor counts them. */
export interface FolderMatch {
  path: string; line: number; column: number; length: number
  before: string; match: string; after: string
  /** The line is longer than what `before` and `after` show. */
  clipped: boolean
}
export interface FolderPage<T> extends Answer {
  items: T[]
  /** Files and folders that could not be read, each with its reason. */
  skipped: FolderRefusal[]
  /** Kinds of things left out so far: binary, ignored, excluded, unreadable. */
  omitted: string[]
  /** The next page, or null at the end. */
  next: (() => Promise<FolderPage<T> | undefined>) | null
}

type Bridge = (question: Record<string, unknown>) => Promise<any>
const bridge = (): Bridge | undefined => globalThis.customElements?.get('square-commands')
  && (globalThis as { squareFolder?: Bridge }).squareFolder

export const hasFolder = () => !!bridge()
/** The folder linked to each conversation, as the last answer there said (the bridge refuses one that comes after the
 * conversation was left). */
const revisions = new Map<string, string | undefined>()
export const linkedRevision = (chat: string) => revisions.get(chat)
/** An answer said that another folder is linked to the conversation, or none any more. */
export const FOLDER_LINKED = 'square-folder-linked'
function linkedTo(chat: string, revision?: string, earlier: string[] = [], around: Around[] = []) {
  const same = earlier.map((folder) => ({ folder, outer: false, path: '' }))
  for (const { folder: from, outer, path } of [...same, ...around]) {
    if (linkedAgain.get(from)?.to === revision) continue
    linkedAgain.set(from, { to: revision!, outer, path })
    window.dispatchEvent(new CustomEvent<Relinked>(FOLDER_RELINKED, { detail: { from } }))
  }
  const known = revisions.has(chat), before = revisions.get(chat)
  if (known && before === revision) return
  revisions.set(chat, revision)
  if (known) window.dispatchEvent(new Event(FOLDER_LINKED))
}

/** Each link of a folder gives it another revision. When the app says that a conversation is linked to the same folder
 * again, what was kept under the revision it had goes on under the new one: the unsaved texts, then the tabs, then the
 * addresses still in the history. So does a file of a repository inside that folder when the repository is linked, and a
 * file of the repository when the folder around it is: each then has another path (placeNow). */
export const FOLDER_RELINKED = 'square-folder-relinked'
export type Relinked = { from: string }
const linkedAgain = new Map<string, { to: string; outer: boolean; path: string }>()
/** Files that stay under the earlier revision, by key: each has two unsaved texts, and only the reader can choose. */
const twoTexts = new Set<string>()
export const keepBoth = (key: string) => { twoTexts.add(key) }
/** The revision and the path a file goes by now. */
export function placeNow(folder: string, path: string): { folder: string; path: string } {
  const now = twoTexts.has(`folder:${folder}:${path}`) ? undefined : linkedAgain.get(folder)
  if (!now || now.outer && !path.startsWith(now.path + '/')) return { folder, path }
  return { folder: now.to, path: now.outer ? path.slice(now.path.length + 1) : now.path ? now.path + '/' + path : path }
}
const chatShown = () => /^#\/?free\/([^/?]+)/.exec(globalThis.location?.hash ?? '')?.[1]

/** By key, the repository that holds an open file of the linked folder and is not linked, as its last reading said. */
const repositories = new Map<string, string>()
const HELD = 'square-folder-held'
function heldBy(key: string, repository = '') {
  if ((repositories.get(key) ?? '') === repository) return
  if (repository) repositories.set(key, repository); else repositories.delete(key)
  window.dispatchEvent(new Event(HELD))
}
/** Whether the Assistant has no access to a file of a linked folder, by its key: it is in a repository inside the folder,
 * or in a folder this conversation has left. '' when it has, or when nothing is known yet. */
export const unlinkedFile = (folder: string, path: string): 'repository' | 'left' | '' => {
  const chat = chatShown()
  return chat && revisions.has(chat) && revisions.get(chat) !== folder ? 'left' : repositories.has(`folder:${folder}:${path}`) ? 'repository' : ''
}
export const repositoryOf = (folder: string, path: string) => repositories.get(`folder:${folder}:${path}`)
export const watchLinks = (tell: () => void) => {
  const events = [HELD, FOLDER_LINKED, 'hashchange']
  events.forEach((name) => window.addEventListener(name, tell))
  return () => events.forEach((name) => window.removeEventListener(name, tell))
}
/** Ask the bridge something about the linked folder (also git.ts). */
export async function ask(question: Record<string, unknown>) {
  const call = bridge()
  if (!call) throw new Error('Linked folders are available in the desktop app only.')
  const chat = chatShown()
  try {
    const answer = await call(question)
    if (chat) linkedTo(chat, answer.folder, answer.earlier, answer.around)
    return answer
  } catch (reason) {
    if (chat && (reason as { unlinked?: boolean }).unlinked) linkedTo(chat)
    throw reason
  }
}

export const listFolder = (directory = '', folder?: string): Promise<FolderListing> =>
  ask({ verb: 'browse', directory, folder })
export async function readFolderFile(path: string, folder?: string): Promise<FolderFile> {
  const file: FolderFile = await ask({ verb: 'read', path, folder })
  heldBy(`folder:${file.folder}:${path}`, file.repository)
  return file
}
export const folderChanges = (folder?: string): Promise<FolderChanges> => ask({ verb: 'compare', folder })
/** Whether these folders, or what Git knows, changed since they were read: metadata only, nothing is opened. */
export const folderStamp = (directories: string[], folder?: string): Promise<Answer & { levels: Stamp[]; git: string }> =>
  ask({ verb: 'stamp', text: directories.join('\0'), folder })
/** The commits of every branch, tag and remote, newest first, a page at a time (square_git_view.py). `moved`: a branch
 * moved, or another reading took the place of this one; start again without a cursor. The other states but `ready` say
 * why there is nothing, in `note`. */
export type FolderGraph = Answer & ({ state: 'moved' } | { state: 'ready' | 'no_commit' | 'none' | 'unsupported' | 'unavailable'
  note: string; commits: GitCommit[]; next_cursor: string | null
  /** What the branches were read from, to compare with folderRefs. */
  refs: string } & Partial<GraphFacts>)
/** Given with the first page. `head`: null for a branch without a commit. `upstream`: the last state fetched. */
export interface GraphFacts { head: string | null; branch: string; detached: boolean; shallow: boolean
  upstream: { name: string; gone: boolean; ahead: number; behind: number } | null }
export const folderGraph = (cursor?: string, folder?: string): Promise<FolderGraph> => ask({ verb: 'graph', cursor, folder })
export const folderRefs = (folder?: string): Promise<Answer & { refs: string }> => ask({ verb: 'graph', text: 'refs', folder })
/** Nobody reads the graph any more: the app stops Git. A new reading does the same. */
export const leaveGraph = () => { if (hasFolder()) ask({ verb: 'graph', text: 'close' }).catch(() => { /* unlinked: already stopped */ }) }
/** One commit. The files are compared with its first parent. `hidden`: how many stay closed in Square. */
export interface FolderCommit extends Answer { id: string; parents: string[]; author: string; email: string; time: number | null
  committer: string; committer_email: string; committed: number | null; refs: GitRef[]; message: string
  files: { path: string; state: 'added' | 'modified' | 'deleted'; kind: 'file' | 'link' | 'submodule' }[]; hidden: number; note: string }
export const folderCommit = (id: string, folder?: string): Promise<FolderCommit> => ask({ verb: 'commit', text: id, folder })
export const folderCommitFile = (id: string, path: string, folder?: string): Promise<Answer & ({ path: string; rows: DiffRow[]; truncated: boolean } | FolderRefusal)> =>
  ask({ verb: 'commit', text: id, path, folder })
/** The file on the disk beside `text`, as the changes from the first to the second. */
export const folderDiff = (path: string, text: string, folder?: string): Promise<FolderDiff> => ask({ verb: 'differ', path, text, folder })
/** What \ref and \cite can name in a LaTeX file of this folder. `unsaved`: the texts typed there, by path. Nothing is read once
 * the conversation has left the folder. */
export async function folderTexNames(path: string, folder: string, unsaved: Record<string, string>): Promise<TexNames> {
  const check = () => { if (unlinkedFile(folder, path) === 'left') throw new Error('The folder of this file is no longer linked to this conversation.') }
  check()
  const names: TexNames | FolderRefusal = await ask({ verb: 'tex_names', path, folder, text: JSON.stringify(unsaved) }).catch((reason) => { check(); throw reason })
  if ('refused' in names) throw new Error(names.note)
  return names
}
/** The passages of a message about to be sent, looked for on the disk: a receipt for each, or why there is none. */
export type FoundPassage = { file: string } & ({ receipt: string } | { note: string })
export async function findPassages(folder: string, passages: { file: string; start: [number, number]; end: [number, number]; text: string; version?: string }[]): Promise<FoundPassage[]> {
  return (await ask({ verb: 'quote', folder, text: JSON.stringify(passages) })).quotes
}
/** The folder linked now, asked again: what the earlier revisions became is then known too (placeNow). Null for none. */
export const folderNow = (): Promise<string | null> => ask({ verb: 'drafts' })
  .then((answer: Answer) => answer.folder, (reason) => { if ((reason as { unlinked?: boolean }).unlinked) return null; throw reason })
/** The documents a LaTeX file of this folder can be compiled in. */
export const folderTexMains = (path: string, folder: string): Promise<TexMains> => ask({ verb: 'tex_mains', path, folder, text: '{}' })
/** From a line of a source to its place in the PDF, and back. Nothing is compiled: an older PDF is shown as it is, and says so. */
export const folderForward = (path: string, folder: string, line: number, unsaved: boolean): Promise<ForwardSync> =>
  ask({ verb: 'tex_forward', path, folder, text: JSON.stringify({ line, unsaved }) })
export const folderInverse = (path: string, folder: string, page: number, x: number, y: number, fraction: number): Promise<InverseSync> =>
  ask({ verb: 'tex_inverse', path, folder, text: JSON.stringify({ page, x, y, fraction }) })
/** What one Compile does: the save of each unsaved text it took (null: not part of the document), then the PDF. */
export type FolderCompile = { files: ArrayLike<{ key: string; own: boolean; done: Promise<FolderSaved | null> }>
  compiled: Promise<Answer & FileCompile & { document?: Record<string, true> } | { stopped: true }> }
/** Save and compile the source of the gesture under way: a click on a button, or a shortcut typed in the text, that carry
 * `data-square-compile`. Call it at once, in the event. */
export function compileFolderFile(): FolderCompile {
  const compile = hasFolder() && (globalThis as { squareFolderCompile?: () => FolderCompile }).squareFolderCompile
  if (!compile) throw new Error('Linked folders are available in the desktop app only.')
  return compile()
}
/** A PDF of the linked folder was built here. */
export const FOLDER_BUILT = 'square-folder-built'
/** A file of the linked folder was saved here. */
export const FOLDER_SAVED = 'square-folder-saved'
/** Tell the app which files have unsaved changes (squareUnsavedPaths), so that the Assistant does not write over them. */
export const tellDrafts = () => { if (hasFolder()) ask({ verb: 'drafts' }).catch(() => { /* told again with the next request */ }) }
/** Save the file of the gesture under way: a click on a button, or a shortcut typed in the text, that carry
 * `data-square-save`. The bridge took the file and its text when it saw the gesture. Call it at once, in the event. */
export function saveFolderFile(): Promise<FolderSaved> {
  const save = hasFolder() && (globalThis as { squareFolderSave?: () => Promise<FolderSaved> }).squareFolderSave
  return save ? save() : Promise.reject(new Error('Linked folders are available in the desktop app only.'))
}
/** The same for every file of one click ("Save and send"), in the order of the button's `data-square-saves`. */
export function saveFolderFiles(): Promise<FolderSaved>[] {
  const save = hasFolder() && (globalThis as { squareFolderSaveAll?: () => ArrayLike<Promise<FolderSaved>> }).squareFolderSaveAll
  if (!save) throw new Error('Linked folders are available in the desktop app only.')
  return Array.from(save())
}
/** What was done to one file or folder. `to`: its new path. `moved`: whether it went to the trash, `drafts` being the
 * unsaved texts the question named. */
export type FolderDone = Answer & { path: string; kind: 'file' | 'tree'; to?: string; moved?: boolean; drafts?: string[] }
/** Create, rename, move, show in the file manager or send to the trash what the gesture under way named: a click on a
 * button with `data-square-act`, then Enter in the field with `data-square-name` for a name; or a row let go on a folder
 * (`data-square-drag`, `data-square-drop`). Call it at once, in the event. */
export function folderAct(): Promise<FolderDone> {
  const act = hasFolder() && (globalThis as { squareFolderAct?: () => Promise<FolderDone> }).squareFolderAct
  return act ? act() : Promise.reject(new Error('Linked folders are available in the desktop app only.'))
}
export async function readFolderBytes(path: string, folder?: string): Promise<FolderBytes> {
  const { data, type, ...answer } = await ask({ verb: 'raw', path, folder })
  if (answer.refused) return answer
  const text = atob(data), bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i)
  return { path: answer.path, sha256: answer.sha256, folder: answer.folder, folder_name: answer.folder_name, blob: new Blob([bytes], { type }) }
}

/** The search for a word under way (searchWord), and how many there were. */
let words: Promise<void> | null = null
let wordSearches = 0
/** Every place that holds this text, exactly, page after page, apart from the search boxes: theirs wait, then go on. */
export async function* searchWord(text: string, folder: string, signal: AbortSignal): AsyncGenerator<{ items: FolderMatch[]; skipped: FolderRefusal[]; omitted: string[] }> {
  while (words) await words
  if (signal.aborted) return
  let done!: () => void
  words = new Promise((resolve) => { done = () => { words = null; resolve() } })
  wordSearches++
  try {
    for (let cursor: string | undefined, first = true; first || cursor; first = false) {
      const next = () => ask({ verb: 'search', text, match_case: true, folder, cursor })
      // A permission changed meanwhile refuses one answer.
      const got = await (first ? next().catch(next) : next())
      if (signal.aborted) return
      yield got
      cursor = got.next_cursor ?? undefined
    }
  } finally { done() }
}

/** One search box. A newer question, or stop(), drops whatever the last one still answers: its promise then gives
 * undefined, error or not, and there is nothing to show. */
function folderQuery<T>(verb: 'find' | 'search') {
  let latest = 0
  let given = new Set<string>(), since = 0  // what this search has given, and the word searches before it began
  async function page(mine: number, question: Record<string, unknown>): Promise<FolderPage<T> | undefined> {
    const skipped: FolderRefusal[] = []
    try {
      for (let cursor = question.cursor; ;) {
        if (verb === 'search') while (words) await words
        if (mine !== latest) return
        // A word was searched meanwhile, and the app keeps one search at a time: start again, without what was given.
        if (verb === 'search' && since !== wordSearches) { cursor = undefined; since = wordSearches }
        const got = await ask({ ...question, verb, cursor }).catch((reason) => {
          if (verb === 'search' && since !== wordSearches && mine === latest) return null
          throw reason
        })
        if (mine !== latest) return
        if (!got) continue
        if (verb === 'search') {
          const fresh = (item: object) => { const id = JSON.stringify(item); return !given.has(id) && !!given.add(id) }
          got.items = got.items.filter(fresh); got.skipped = got.skipped.filter(fresh)
        }
        skipped.push(...got.skipped)
        cursor = got.next_cursor ?? undefined
        // Each answer covers a short stretch of work: go on until there is something to show.
        if (cursor && !got.items.length) continue
        const following = { ...question, folder: got.folder, cursor }
        return { items: got.items, skipped, omitted: got.omitted, folder: got.folder, folder_name: got.folder_name,
          next: cursor ? () => mine === latest ? page(mine, following) : Promise.resolve(undefined) : null }
      }
    } catch (error) {
      if (mine === latest) throw error
    }
  }
  return {
    ask: (text: string, { matchCase = false, folder }: { matchCase?: boolean; folder?: string } = {}) =>
      { given = new Set(); since = wordSearches; return page(++latest, { text, match_case: matchCase, folder }) },
    stop: () => { latest++ },
  }
}
/** Files by name, those whose own name holds the text first. An empty text gives them all. */
export const folderNames = () => folderQuery<FolderName>('find')
/** Text in the files, literally, in the order of the paths. */
export const folderText = () => folderQuery<FolderMatch>('search')
