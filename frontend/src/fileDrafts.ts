// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The unsaved text of the files open in the viewer (views/FileView.tsx), or left there without a decision: reopening the
// file brings it back while the file on disk is unchanged. Those of the linked folder go by the key of their tab: its
// folder, then its path. The mark of an unsaved file, a message held before it is sent, and a file renamed or sent to the
// trash read them here.

import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ViewedFile } from './api'
import { FOLDER_SAVED, linkedRevision, saveFolderFiles, tellDrafts, type FolderSaved } from './folder'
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
export class OpenFile {
  state: Open = { file: null, text: '', error: '', saving: false, saved: '' }
  /** The save under way, and the text to save next. */
  writing: Promise<boolean> | null = null
  requested = ''
  #viewers = 0
  #listeners = new Set<() => void>()
  constructor(readonly path: string) { opened.set(path, this) }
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
  /** Unsaved changes: kept for a reopening, announced to whatever would replace the viewer. */
  #announce() {
    const { file, text } = this.state
    if (!this.#viewers || !file || file.path !== this.path) return
    const dirty = file.text !== undefined && text !== file.text
    if (file.sha256) { if (dirty) drafts.set(this.path, { base: file, text }); else drafts.delete(this.path) }
    setUnsavedFile(this.path, dirty ? this.#discard : null)
  }
  #discard = () => {
    drafts.delete(this.path)
    this.put({ text: this.state.file?.text ?? '' })
  }
}
const opened = new Map<string, OpenFile>()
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
/** The reader closes a viewer of this file: asks before its unsaved text is lost, not while another viewer shows it. */
export const mayClose = (path: string) => !!opened.get(path)?.shared || leaveFile(path)

/** A file of the linked folder open in a viewer: its text on screen, and what becomes of a save of it, '' once it is
 * written or why it is not. */
type LinkedView = { text: () => string; follow: (write: Promise<FolderSaved>, sent: string) => Promise<string> }
const views = new Map<string, LinkedView>()
export function showLinked(key: string, view: LinkedView) {
  views.set(key, view)
  return () => { if (views.get(key) === view) views.delete(key) }
}
/** The text of a file of the linked folder: on screen, or left unsaved. */
const textOf = (key: string) => views.get(key)?.text() ?? drafts.get(key)?.text

// Only the desktop bridge needs the paths of open and parked drafts. Never
// include editor contents or virtual document tabs in a folder write check.
if (globalThis.customElements?.get('square-commands')) {
  Object.defineProperty(window, 'squareUnsavedPaths', {
    value: () => [...drafts.keys()].filter(path => !path.startsWith('writeup:')),
  })
  // What a click on Save, or its shortcut, writes: asked for by the bridge (command_bridge.js) as it sees the gesture.
  Object.defineProperty(window, 'squareFolderText', { value: textOf })
}
// Switching to a PDF parks the source draft. It still needs protection if the tab closes on the PDF.
window.addEventListener('beforeunload', (event) => { if (drafts.size) event.preventDefault() })
/** A file was deleted: the unsaved edits kept for it go with it. */
export function dropDraft(path: string) { drafts.delete(path) }
/** Whether the file has unsaved edits, in a viewer or kept for its reopening. */
export const hasDraft = (path: string) => drafts.has(path)
export const useUnsavedFiles = () => useSyncExternalStore(subscribe, unsavedKeys)

/** Those of the folder linked to this conversation now. A file of the workspace, of another conversation or of a folder
 * linked before is not among them. */
export function useUnsavedHere(chat: string | null) {
  const revision = chat && linkedRevision(chat)
  return useUnsavedFiles().filter((key) => revision && key.startsWith(linkedKey(revision, '')))
}
export const linkedPath = (key: string) => key.replace(/^folder:[^:]*:/, '')

export type NotSaved = { key: string; why: string }
/** What the button "Save and send" carries: these files, and the version each text replaces (command_bridge.js). */
export const savesOf = (files: string[]) => JSON.stringify(files.map((key) => [key, drafts.get(key)?.base.sha256]))
/** Save these files, those of the button clicked. Call it at once, in the event. Gives those that were not saved. */
export function saveUnsaved(files: string[]): Promise<NotSaved[]> {
  const sent = files.map((key) => textOf(key) ?? '')
  let writes: Promise<FolderSaved>[]
  try { writes = saveFolderFiles() } catch (reason) {
    return Promise.resolve(files.map((key) => ({ key, why: (reason as Error).message })))
  }
  return Promise.all(files.map(async (key, i) => {
    const view = views.get(key)
    return { key, why: await (view ? view.follow(writes[i], sent[i]) : followParked(key, writes[i])) }
  })).then((done) => done.filter(({ why }) => why))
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

const within = (path: string, item: string) => path === item || path.startsWith(item + '/')
/** The unsaved texts of an item of the linked folder, a file or all those of a folder, as they are now. */
export const textsIn = (folder: string, item: string) =>
  new Map(keys.filter((key) => key.startsWith(linkedKey(folder, '')) && within(linkedPath(key), item)).map((key) => [key, textOf(key)]))
/** Where a file is once `from` is renamed `to`; undefined when it does not move. */
export const movedPath = (path: string, from: string, to: string) => within(path, from) ? to + path.slice(from.length) : undefined

/** An item was renamed: the unsaved texts follow it. */
export function moveDrafts(folder: string, from: string, to: string) {
  for (const [key, text] of textsIn(folder, from)) {
    const { base } = drafts.get(key)!, path = movedPath(linkedPath(key), from, to)!, moved = linkedKey(folder, path)
    drafts.set(moved, { base: { ...base, path: moved, name: path.split('/').pop()! }, text: text! })
    drafts.delete(key)
  }
}
/** An item went to the trash with these unsaved texts, which the question named. One typed in since then stays. */
export function dropTrashed(named: string[], before: Map<string, string | undefined>) {
  for (const key of named) {
    if (before.has(key) && textOf(key) !== before.get(key)) continue
    dropUnsavedFile(key)
    drafts.delete(key)
  }
}
