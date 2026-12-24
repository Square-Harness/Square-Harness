// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Where the reader was in the files of a conversation, for ← and → (components/BackForward.tsx) and for the jump to a
// definition (editor/Follow.tsx). Desktop app only: on the web nothing here listens. A place is left when another file
// comes in front, when the same one is opened at other lines, or by a jump; it follows its text while its editor is open.

import { useSyncExternalStore } from 'react'
import { api, ApiError } from './api'
import { modalOpen } from './components/common'
import { cameFrom, hasDraft, movedPath } from './fileDrafts'
import { FOLDER_RELINKED, hasFolder, linkedRevision, placeNow, readFolderFile, type Relinked } from './folder'
import { fileTabKey, linkedKey, openViewer, parse, TABS_GONE, TABS_MOVED, type TabsMoved, type ViewerTarget } from './router'
import { actionOf } from './shortcuts'

/** A passage of a line (`line` from 1), with the line's text, to find it again in a text that may have changed. */
export type Spot = { line: number; column: number; length: number; text: string }
export function spotOf(text: string, from: number, length = 0): Spot {
  const start = text.lastIndexOf('\n', from - 1) + 1, end = text.indexOf('\n', from)
  return { line: text.slice(0, start).split('\n').length, column: from - start, length, text: text.slice(start, end < 0 ? undefined : end) }
}
/** Where that passage is in this text: on its line, else on the nearest line that reads the same, else at its old number. */
export function offsetOf(text: string, spot: Spot): number {
  const lines = text.split('\n'), at = spot.line - 1
  let line = Math.min(at, lines.length - 1)
  for (let away = 0; away < lines.length + at; away++) {
    const same = [at - away, at + away].find((n) => lines[n] === spot.text)
    if (same !== undefined) { line = same; break }
  }
  return lines.slice(0, line).reduce((sum, { length }) => sum + length + 1, 0) + Math.min(spot.column, lines[line].length)
}

/** The editor of an open file, by the key of its tab. */
export type Port = {
  /** Where the reader is. */
  here: () => number
  text: () => string
  show: (at: number, length: number) => void
}
const ports = new Map<string, Port>()

/** `at`: in the text of its open editor. `spot`: while there is none. Neither: a file with no editor (an image, a PDF). */
type Entry = { key: string; target: ViewerTarget; at: number | null; spot: Spot | null }
type Trail = { past: Entry[]; next: Entry[] }
const trails = new Map<string, Trail>()
const trailOf = (chat: string) => {
  let trail = trails.get(chat)
  if (!trail) trails.set(chat, trail = { past: [], next: [] })
  return trail
}
const everywhere = () => [...trails.values()].flatMap(({ past, next }) => [...past, ...next])

const listeners = new Set<() => void>()
let version = 0
const changed = () => { version++; listeners.forEach((listener) => listener()) }
const follow = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
/** Whether there is a place to go back to, and one to go forward to. */
export function useTrail(chat: string) {
  useSyncExternalStore(follow, () => version)
  const trail = trails.get(chat)
  return { back: !!trail?.past.length, forward: !!trail?.next.length }
}

/** The file in front, as the address names it. `chat`: '' on the viewer's own page. */
type Front = { chat: string; key: string; target: ViewerTarget }
function inFront(): Front | null {
  const { id, viewer } = parse(window.location.hash)
  return viewer && viewer.kind !== 'document' ? { chat: id ?? '', key: fileTabKey({ viewer })!, target: viewer } : null
}
const linesOf = ({ lines }: ViewerTarget) => lines ? lines.start + '-' + lines.end : ''
let front: Front | null = null
/** What to show in the next file that comes in front. */
let wanted: { key: string; at: number | null; spot: Spot | null } | null = null
/** Where the reader was in the last editor that went away: a tab closes before the address changes. */
let last: { key: string; spot: Spot } | null = null

function entryOf({ key, target }: Front): Entry {
  const port = ports.get(key)
  return { key, target, at: port ? port.here() : null, spot: port ? null : wanted?.key === key ? wanted.spot : last?.key === key ? last.spot : null }
}
const lineOf = ({ key, at, spot }: Entry) => {
  const port = ports.get(key)
  return port && at !== null ? spotOf(port.text(), at).line : spot?.line
}
/** Put a place on a pile, unless it is the line on its top. */
function put(pile: Entry[], entry: Entry) {
  const top = pile.at(-1)
  if (top?.key === entry.key && lineOf(top) === lineOf(entry)) pile.pop()
  pile.push(entry)
}
function leave(place: Front) {
  const trail = trailOf(place.chat)
  put(trail.past, entryOf(place))
  trail.next = []
  changed()
}

/** Show a file at a place. The address says what is in front: changed here first, it is not one more departure. */
function open(chat: string, { key, target, at, spot }: Entry) {
  const before = front
  // A text is shown at the place asked for, not at the lines it was opened at.
  const to: ViewerTarget = at === null && !spot ? target : { kind: target.kind, path: target.path, ...(target.folder && { folder: target.folder }) }
  front = { chat, key, target: to }
  wanted = { key, at, spot }
  openViewer(to)
  if (inFront()?.key !== key) { front = before; wanted = null; return false }  // the reader kept the file in front
  if (before?.key === key) arrive(key)
  return true
}
/** The editor of this file is in front: it shows the place asked for, once. */
export function arrive(key: string) {
  const port = ports.get(key)
  if (!port || wanted?.key !== key) return
  const { at, spot } = wanted
  wanted = null
  if (spot) port.show(offsetOf(port.text(), spot), spot.length); else if (at !== null) port.show(at, 0)
}

/** Go to a passage of a file (without `spot`: where its tab is), and remember where the reader was. */
export function jump(target: ViewerTarget, spot: Spot | null) {
  if (!front) return
  const from = front, entry = entryOf(from)
  if (!open(from.chat, { key: fileTabKey({ viewer: target })!, target, at: null, spot })) return
  const trail = trailOf(from.chat)
  put(trail.past, entry)
  trail.next = []
  changed()
}

/** The file is no longer there, or its folder is no longer the one linked. Any other failure is for the viewer to say. */
async function gone(chat: string, entry: Entry) {
  const { key, target } = entry
  if (target.kind === 'folder') {
    // Refused, perhaps because another folder is linked: asked without a folder, the answer says which one is.
    const found = await readFolderFile(target.path, target.folder).catch(() => readFolderFile(target.path).then(() => null, () => null))
    // The answer can also say that this folder was linked again: the entry then has its new revision.
    return linkedRevision(chat) !== entry.target.folder || !!found && 'refused' in found && found.refused === 'missing' && !hasDraft(key)
  }
  return !hasDraft(target.path) && api.viewFile(target.path).then(() => false, (reason) => reason instanceof ApiError && reason.status === 404)
}
let steps = Promise.resolve()
/** Back (-1) or forward (1). One step at a time: a second press waits for the first. */
export function travel(chat: string, way: -1 | 1) {
  steps = steps.then(async () => {
    const trail = trailOf(chat), from = way < 0 ? trail.past : trail.next, here = () => parse(window.location.hash).id === chat
    while (from.length && here()) {
      const entry = from.at(-1)!, lost = await gone(chat, entry)
      if (from.at(-1) !== entry || !here()) return  // the reader went elsewhere meanwhile
      from.pop()
      const now = front && entryOf(front)
      const already = now && now.key === entry.key && lineOf(now) === lineOf(entry)
      if (lost || already) { changed(); continue }
      if (open(chat, entry)) { if (now) put(way < 0 ? trail.next : trail.past, now) }
      else from.push(entry)
      changed()
      return
    }
  }).catch(() => { /* the next press tries again */ })
}

/** An editor opens for this file: the places kept for it are found in its text. Gives what to call when it closes. */
export function openPort(key: string, port: Port) {
  ports.set(key, port)
  for (const entry of everywhere()) if (entry.key === key && entry.spot) { entry.at = offsetOf(port.text(), entry.spot); entry.spot = null }
  return () => {
    if (ports.get(key) !== port) return
    last = { key, spot: spotOf(port.text(), port.here()) }
    keep(key)
    ports.delete(key)
  }
}
function keep(key: string) {
  const text = ports.get(key)?.text()
  if (text !== undefined) for (const entry of everywhere()) if (entry.key === key && entry.at !== null) { entry.spot = spotOf(text, entry.at); entry.at = null }
}
/** The text of an open file changed. */
export function textMoved(key: string, map: (at: number) => number) {
  for (const entry of everywhere()) if (entry.key === key && entry.at !== null) entry.at = map(entry.at)
}

if (typeof window !== 'undefined' && hasFolder()) {
  front = inFront()
  // Before the page draws the new address: the editor of the file left is still there.
  window.addEventListener('hashchange', () => {
    const before = front, now = inFront()
    front = now
    if (wanted && wanted.key !== now?.key) wanted = null
    if (!before || before.key === now?.key && linesOf(before.target) === linesOf(now.target)) return
    if ((parse(window.location.hash).id ?? '') === before.chat) leave(before)
  }, true)
  window.addEventListener(TABS_GONE, (event) => {
    const keys = new Set((event as CustomEvent<string[]>).detail)
    for (const trail of trails.values()) for (const way of ['past', 'next'] as const) trail[way] = trail[way].filter(({ key }) => !keys.has(key))
    if (front && keys.has(front.key)) front = null
    changed()
  })
  window.addEventListener(TABS_MOVED, (event) => {
    const { folder, from, to } = (event as CustomEvent<TabsMoved>).detail
    const renamed = <T extends { key: string; target: ViewerTarget }>(item: T) => {
      const path = item.target.kind === 'folder' && item.target.folder === folder ? movedPath(item.target.path, from, to) : undefined
      if (path === undefined) return
      keep(item.key)
      item.target = { ...item.target, path }
      item.key = linkedKey(folder, path)
    }
    everywhere().forEach(renamed)
    if (front) renamed(front)
  })
  // The same folder, linked again: its files go on under its new revision, as their tabs do.
  window.addEventListener(FOLDER_RELINKED, (event) => {
    const { from } = (event as CustomEvent<Relinked>).detail
    const moved = <T extends { key: string; target: ViewerTarget }>(item: T) => {
      if (item.target.kind !== 'folder' || item.target.folder !== from) return
      const now = placeNow(from, item.target.path)
      if (now.folder === from) return
      keep(item.key)
      item.target = { ...item.target, ...now }
      item.key = linkedKey(now.folder, now.path)
    }
    everywhere().forEach(moved)
    if (!front) return
    const { key } = front, port = ports.get(key), spot = port ? spotOf(port.text(), port.here()) : null
    moved(front)
    // Unless its editor stays, it opens again under the new key.
    if (front.key !== key && spot && !cameFrom(front.key, key)) wanted = { key: front.key, at: null, spot }
  })
  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || modalOpen()) return
    const action = actionOf(event), { mode, id } = parse(window.location.hash)
    if (action !== 'back' && action !== 'forward' || mode !== 'free' || !id) return
    event.preventDefault()
    travel(id, action === 'back' ? -1 : 1)
  })
}
