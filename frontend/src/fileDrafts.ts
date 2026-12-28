// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The unsaved text of the files open in the viewer (views/FileView.tsx), or left there without a decision: reopening the
// file brings it back while the file on disk is unchanged. Those of the linked folder go by the key of their tab: its
// folder, then its path. The mark of an unsaved file, a message held before it is sent, and a file renamed or sent to the
// trash read them here.

import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { api, REFRESH_CITATIONS, type ViewedFile } from './api'
import { FOLDER_RELINKED, FOLDER_SAVED, keepBoth, linkedRevision, placeNow, repositoryOf, saveFolderFiles, tellDrafts, type FolderCompile, type FolderSaved, type Relinked } from './folder'
import { useKeptStore } from './keptTabs'
import { dropUnsavedFile, leaveFile, linkedKey, setUnsavedFile } from './router'

type Draft = { base: ViewedFile; text: string }
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
let keys: string[] = []
/** The files with unsaved changes, by path or by key, in the order they were first changed. */
const unsavedKeys = () => keys

class Drafts extends Map<string, Draft> {
  set(path: string, draft: Draft) {
    const known = this.has(path)
    super.set(path, draft)
    if (!known) this.#changed(path)
    return this
  }
  delete(path: string) {
    const known = super.delete(path)
    if (known) this.#changed(path)
    return known
  }
  #changed(path: string) {
    keys = [...this.keys()]
    if (path.startsWith('folder:')) tellDrafts()
    listeners.forEach((listener) => listener())
  }
}
export const drafts = new Drafts()

/** An open file: as it was last read or saved, the text on screen, and what its last save says. */
type Open = { file: ViewedFile | null; text: string; error: string; saving: boolean; saved: string }
/** A file open in one viewer or several (its own tab, the tab of its changes): they show and save the same text. */
let count = 0
export class OpenFile {
  state: Open = { file: null, text: '', error: '', saving: false, saved: '' }
  /** The save under way, and the text to save next. */
  writing: Promise<boolean> | null = null
  requested = ''
  #viewers = 0
  #listeners = new Set<() => void>()
  /** Tells its editor from those of other files, whatever path it goes by. */
  readonly id = ++count
  /** The path it went by before the last one. */
  from = ''
  constructor(public path: string) { opened.set(path, this) }
  read = () => this.state
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener) } }
  get shared() { return this.#viewers > 1 }
  put(change: Partial<Open>) {
    this.state = { ...this.state, ...change }
    this.#announce()
    this.#listeners.forEach((listener) => listener())
  }
  /** A viewer shows the file; gives what to call when it no longer does. The unsaved text outlives the last one. */
  show = () => {
    this.#viewers++
    opened.set(this.path, this)
    this.#announce()
    return () => {
      if (--this.#viewers) return
      setUnsavedFile(this.path, null)
      if (opened.get(this.path) === this) opened.delete(this.path)
    }
  }
  /** The file goes by another path: its viewers go on with it, and with what is being typed. */
  move(path: string) {
    const { file } = this.state, from = this.path
    this.from = from; this.path = path
    opened.delete(from); opened.set(path, this)
    this.put({ file: file && { ...file, path, name: linkedPath(path).split('/').pop()! } })
    drafts.delete(from); setUnsavedFile(from, null)
  }
  /** Unsaved changes: kept for a reopening, announced to whatever would replace the viewer. */
  #announce() {
    const { file, text } = this.state
    if (!this.#viewers || !file || file.path !== this.path) return
    const dirty = file.text !== undefined && text !== file.text
    if (file.sha256) { if (dirty) drafts.set(this.path, { base: file, text }); else drafts.delete(this.path) }
    setUnsavedFile(this.path, dirty ? this.#discard : null)
  }
  /** `file` is what a save of this file just wrote. The viewers may be gone meanwhile (another conversation): the text kept
   * for its reopening then starts from it, or is no longer unsaved. */
  wrote(file: ViewedFile, saved = this.state.saved) {
    this.put({ file, saved })
    const left = drafts.get(this.path)
    if (this.#viewers || !left || (opened.get(this.path) ?? this) !== this) return
    if (left.text === file.text) drafts.delete(this.path)
    else if (left.text === this.state.text) drafts.set(this.path, { base: file, text: left.text })
  }
  /** Save `content` in the workspace, over the version on screen, or over `known`: the one on the disk, which the reader
   * was shown and chose to replace. If another save arrives during a write, its text is saved next, over the version the
   * first one wrote. Typing alone never adds a save to the queue. */
  save(content: string, known = this.state.file): Promise<boolean> | boolean {
    if (!known?.sha256) return false
    if (this.writing) {
      this.requested = content
      return this.writing
    }
    if (content === known.text) return true
    this.requested = content
    this.put({ saving: true, error: '' })
    const write = async (file: ViewedFile) => {
      try {
        let text: string
        do {
          text = this.requested
          const result = await api.saveFile(this.path, text, file.sha256!)
          file = { ...file, text, sha256: result.sha256, size: result.size, updated_at: new Date().toISOString() }
          this.wrote(file)
          window.dispatchEvent(new Event(REFRESH_CITATIONS))
        } while (text !== this.requested)
        this.put({ saved: 'Saved' })
        return true
      } catch (reason) {
        this.put({ error: (reason as Error).message })
        return false
      } finally {
        this.writing = null
        this.requested = ''
        this.put({ saving: false })
      }
    }
    this.writing = write(known)
    return this.writing
  }
  #discard = () => {
    drafts.delete(this.path)
    this.put({ text: this.state.file?.text ?? '' })
  }
}
const opened = new Map<string, OpenFile>()
/** Whether the viewers of `from` now show the same file under `path` (OpenFile.move), and stay as they are. */
export const cameFrom = (path: string, from: string) => path !== from && opened.get(path)?.from === from
const openFile = (path: string) => opened.get(path) ?? new OpenFile(path)

/** The file a viewer shows: `path` first, then whatever `show` gives it. A viewer in a tab behind another reads it again
 * when it comes back in front. */
export function useOpenFile(path: string) {
  const [shown, setShown] = useState(() => openFile(path))
  const now = useRef(shown)  // before React has drawn it
  useLayoutEffect(shown.show, [shown])
  const state = useKeptStore(shown.subscribe, shown.read)
  /** Another version of the file, and the text on screen. */
  const show = useCallback((file: ViewedFile, text: string) => {
    if (file.path !== now.current.path) { now.current = openFile(file.path); setShown(now.current) }
    now.current.put({ file, text })
  }, [])
  const put = useCallback((change: Partial<Open>) => now.current.put(change), [])
  return { ...state, open: shown, now, show, put }
}
/** Square wrote in this file at the reader's click (Undo, Redo): the viewers that have it open show it, unless there is
 * unsaved text in it. */
export async function showWritten(path: string, read: () => Promise<ViewedFile>) {
  const open = opened.get(path), clean = () => !!open?.state.file && open.state.text === open.state.file.text
  if (!clean()) return
  const file = await read()
  if (file.text !== undefined && clean() && !open!.state.saving) open!.put({ file, text: file.text })
}
/** The reader closes a viewer of this file: asks before its unsaved text is lost, not while another viewer shows it. */
export const mayClose = (path: string, again: () => void) => !!opened.get(path)?.shared || leaveFile(path, again)

/** A file of the linked folder open in a viewer: its text on screen, and what becomes of a save of it, '' once it is
 * written or why it is not. */
type LinkedView = { text: () => string; follow: (write: Promise<FolderSaved>, sent: string) => Promise<string> }
const views = new Map<string, LinkedView[]>()
/** Two viewers can have the same file (its own tab, To review): the last one that came in front answers, for the text of
 * one behind is that of when it left. Call again when it comes back in front. */
export function showLinked(key: string, view: LinkedView) {
  const others = () => (views.get(key) ?? []).filter((item) => item !== view)
  views.set(key, [...others(), view])
  return () => { const rest = others(); if (rest.length) views.set(key, rest); else views.delete(key) }
}
const viewOf = (key: string) => views.get(key)?.at(-1)
/** The text of a file of the linked folder: on screen, or left unsaved. */
const textOf = (key: string) => viewOf(key)?.text() ?? drafts.get(key)?.text

// Only the desktop bridge needs the paths of open and parked drafts. Never
// include editor contents or virtual document tabs in a folder write check.
if (globalThis.customElements?.get('square-commands')) {
  Object.defineProperty(window, 'squareUnsavedPaths', {
    value: () => [...drafts.keys()].filter(path => !path.startsWith('writeup:')),
  })
  // What a click on Save, or its shortcut, writes: asked for by the bridge (command_bridge.js) as it sees the gesture.
  Object.defineProperty(window, 'squareFolderText', { value: textOf })
  // The user chose to save before leaving: the version each text replaces, then the saves, those the bridge took (`names`)
  // and those of the workspace; or, for an edit that waits, these files `only`.
  Object.defineProperty(window, 'squareFolderBase', { value: (key: string) => drafts.get(key)?.base.sha256 })
  Object.defineProperty(window, 'squareSaveUnsaved', {
    value: (names: string[], only = false) => saveUnsaved(only ? names : [...names, ...keys.filter(inWorkspace)])
      .then((failed) => failed.map(({ key, why }) => ({ name: linkedPath(key), why }))),
  })
}
// Switching to a PDF parks the source draft. It still needs protection if the tab closes on the PDF.
window.addEventListener('beforeunload', (event) => { if (drafts.size) event.preventDefault() })
/** A file was deleted: the unsaved edits kept for it go with it. */
export function dropDraft(path: string) { drafts.delete(path) }
/** Whether the file has unsaved edits, in a viewer or kept for its reopening. */
export const hasDraft = (path: string) => drafts.has(path)
export const useUnsavedFiles = () => useSyncExternalStore(subscribe, unsavedKeys)

export const isLinked = (key: string) => key.startsWith('folder:')
/** A write-up kept with its job is no file of the workspace yet. */
const inWorkspace = (key: string) => !isLinked(key) && !key.startsWith('writeup:')
/** Whether saveUnsaved can write it: a write-up is saved by its own viewer. */
export const savable = (key: string) => isLinked(key) || inWorkspace(key)
/** Those the Assistant can read for this conversation (null: a new one; undefined: none is wanted): the files of the
 * workspace, and of the folder linked to it now. A file of another conversation's folder, of one linked before, or of
 * a repository that is not linked, is not among them. */
export function useUnsavedHere(chat: string | null | undefined) {
  const revision = chat && linkedRevision(chat), files = useUnsavedFiles()
  return chat === undefined ? [] : files.filter((key) => inWorkspace(key) || revision && key.startsWith(linkedKey(revision, '')) && !repositoryOf(revision, linkedPath(key)))
}
const TEX = /\.(?:tex|ltx|latex|bib|bbl|sty|cls|def)$/i
/** The unsaved LaTeX and BibTeX texts of the workspace, or of the files that `mine` names, by path. */
export const texDrafts = (mine: (key: string) => boolean = inWorkspace): Record<string, string> =>
  Object.fromEntries([...drafts].filter(([key]) => TEX.test(key) && mine(key)).map(([key, { text }]) => [linkedPath(key), text]))
export const linkedPath = (key: string) => key.replace(/^folder:[^:]*:/, '')

export type NotSaved = { key: string; why: string }
/** What the button "Save and send" carries: these files, and the version each text replaces (command_bridge.js). */
export const savesOf = (files: string[]) => !files.some(isLinked) ? undefined : JSON.stringify(files.filter(isLinked).map((key) => [key, drafts.get(key)?.base.sha256]))
/** Save these files, those of the button clicked. Call it at once, in the event. Gives those that were not saved. */
export function saveUnsaved(files: string[]): Promise<NotSaved[]> {
  const linked = files.filter(isLinked), sent = linked.map((key) => textOf(key) ?? '')
  let writes: Promise<FolderSaved>[] = [], refused = ''
  try { if (linked.length) writes = saveFolderFiles() } catch (reason) { refused = (reason as Error).message }
  return Promise.all([...linked.map(async (key, i) => {
    const view = viewOf(key)
    return { key, why: refused || await (view ? view.follow(writes[i], sent[i]) : followParked(key, writes[i])) }
  }), ...files.filter((key) => !isLinked(key)).map(async (key) => ({ key, why: await saveOwn(key) }))])
    .then((done) => done.filter(({ why }) => why))
}
/** The saves of a Compile in the linked folder. Call it at once, in the event. Gives those that were not saved. */
export function followCompile({ files }: FolderCompile): Promise<NotSaved[]> {
  return Promise.all(Array.from(files, async ({ key, own, done }) => {
    const view = viewOf(key), sent = textOf(key) ?? ''
    if (!own && !await done.catch(() => true)) return { key, why: '' }  // not part of the document
    const write = done as Promise<FolderSaved>
    return { key, why: await (view ? view.follow(write, sent) : followParked(key, write)) }
  })).then((done) => done.filter(({ why }) => why))
}
const parked = new Map<string, Promise<string>>()
/** A file of the workspace, open or left unsaved. A text no viewer shows is written once at a time: a second save of the
 * version it replaces would be refused. */
async function saveOwn(path: string) {
  const open = opened.get(path)
  if (open) return await open.save(open.state.text) ? '' : open.state.error || 'The file was not saved.'
  const write = parked.get(path) ?? saveParked(path).finally(() => parked.delete(path))
  parked.set(path, write)
  return write
}
async function saveParked(path: string) {
  const draft = drafts.get(path)
  if (!draft) return ''
  try {
    const got = await api.saveFile(path, draft.text, draft.base.sha256!), now = drafts.get(path)
    if (now?.text === draft.text) drafts.delete(path)
    else if (now) drafts.set(path, { base: { ...now.base, text: draft.text, sha256: got.sha256, size: got.size }, text: now.text })
    window.dispatchEvent(new Event(REFRESH_CITATIONS))
    return ''
  } catch (reason) {
    return (reason as Error).message
  }
}
/** A text no viewer shows. Without an answer it stays: opened again, it is compared with the disk. */
async function followParked(key: string, write: Promise<FolderSaved>) {
  try {
    const got = await write
    if ('refused' in got) return got.note
    const now = drafts.get(key)
    if (now?.text === got.text) drafts.delete(key)
    else if (now) drafts.set(key, { base: { ...now.base, text: got.text, sha256: got.sha256, size: got.size, updated_at: got.modified_at }, text: now.text })
    window.dispatchEvent(new Event(FOLDER_SAVED))
    return ''
  } catch (reason) {
    return reason instanceof TypeError ? 'Square could not tell whether your text was saved.' : (reason as Error).message
  }
}

/** Before a LaTeX file of the workspace is compiled: save the unsaved texts of the files it is made of, and no others.
 * Gives the files of the document, and those that were not saved. `part`: it can be compiled in another document, `main`
 * when the reader has just chosen it; `mains` are then those they choose from, when Square cannot tell. */
export async function saveDocument(path: string, part = false, main?: string): Promise<{ files: string[]; failed: NotSaved[]; main?: string; mains?: string[] }> {
  const found = part ? await api.texMains(path, texDrafts(), main) : null
  if (found && !found.main) return { files: [], failed: [], mains: found.mains }
  const files = found ? found.document : (await api.texNames(path, texDrafts())).document
  return { files, ...(found?.main && { main: found.main }), failed: await saveUnsaved(files.filter((file) => file !== path && drafts.has(file))) }
}

const within = (path: string, item: string) => path === item || path.startsWith(item + '/')
/** The unsaved texts of an item of the linked folder, a file or all those of a folder, as they are now. */
export const textsIn = (folder: string, item: string) =>
  new Map(keys.filter((key) => key.startsWith(linkedKey(folder, '')) && within(linkedPath(key), item)).map((key) => [key, textOf(key)]))
/** Where a file is once `from` is renamed `to`; undefined when it does not move. */
export const movedPath = (path: string, from: string, to: string) => within(path, from) ? to + path.slice(from.length) : undefined

/** The files open or with unsaved text whose key starts this way. */
const known = (prefix: string) => [...new Set([...keys, ...opened.keys()])].filter((key) => key.startsWith(prefix))
const carry = (key: string, moved: string) => {
  const open = opened.get(key)
  if (open && !opened.has(moved) && !drafts.has(moved)) { open.move(moved); return }
  if (!drafts.has(key)) return
  const { base } = drafts.get(key)!, text = textOf(key)!
  drafts.set(moved, { base: { ...base, path: moved, name: linkedPath(moved).split('/').pop()! }, text })
  drafts.delete(key)
}
/** A folder was linked again: the unsaved texts follow it, to be compared with the disk when they are shown. A file that
 * has one there already keeps both, each in its own tab. */
window.addEventListener(FOLDER_RELINKED, (event) => {
  const { from } = (event as CustomEvent<Relinked>).detail
  for (const key of known(linkedKey(from, ''))) {
    const place = placeNow(from, linkedPath(key)), moved = linkedKey(place.folder, place.path)
    if (moved === key) continue
    if (!drafts.has(moved) && !opened.has(moved)) carry(key, moved)
    else if (drafts.has(key)) keepBoth(key)
  }
})
/** An item was renamed: the unsaved texts follow it. */
export function moveDrafts(folder: string, from: string, to: string) {
  for (const key of known(linkedKey(folder, '')).filter((key) => within(linkedPath(key), from))) carry(key, linkedKey(folder, movedPath(linkedPath(key), from, to)!))
}
/** An item went to the trash with these unsaved texts, which the question named. One typed in since then stays. */
export function dropTrashed(named: string[], before: Map<string, string | undefined>) {
  for (const key of named) {
    if (before.has(key) && textOf(key) !== before.get(key)) continue
    dropUnsavedFile(key)
    drafts.delete(key)
  }
}
