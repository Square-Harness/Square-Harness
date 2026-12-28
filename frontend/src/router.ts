// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { agree } from './agree'
import { setRise } from './pageMotion'
import { useKeptStore } from './keptTabs'
import { madeToLink, rememberWorkPanel, workPreferences } from './panels'
import { hasFolder, placeNow } from './folder'

export type Mode = 'free' | 'prove' | 'critic' | 'explore' | 'literature' | 'referee' | 'writeup' | 'style'
export const MODE_ORDER: Mode[] = ['free', 'prove', 'critic', 'explore', 'literature', 'referee', 'writeup', 'style']
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

/** The notebook's tabs. Contents lists agents and files; 'agents' and 'outputs' (the earlier Agents and Results
 * tabs) still open from links and show one worker's activity or one result inside Contents. */
export const WORK_TABS = ['contents', 'agents', 'outputs', 'record', 'plan', 'page'] as const
/** 'files': the files of the linked folder over the whole notebook (FolderPanel). Desktop app only. */
/** 'review': what the Assistant changed in the linked folder and is left to review (Review.tsx). Desktop app only. */
export type WorkTab = typeof WORK_TABS[number] | 'files' | 'review'
export type WorkSelection = { tab: WorkTab; selected: string | null }
/** The key of a file of the linked folder: the folder's revision, then the file's path there. */
export const linkedKey = (folder: string, path: string) => `folder:${folder}:${path}`
/** The name of a file, for a path or for the key of a file of the linked folder. */
const fileName = (path: string) => path.replace(/^folder:[^:]*:/, '').split('/').pop()
/** A file open as a notebook tab: a workspace file, a file of the linked folder or a cited document (the viewer), or a
 * document an agent produced (a result). The tab in front is the one the address names (file=, folder=, document=, result=). */
export const fileTabKey = (route: Pick<Route, 'viewer' | 'result'>) =>
  route.viewer?.kind === 'folder' ? linkedKey(route.viewer.folder!, route.viewer.path)
    : route.viewer ? route.viewer.kind + ':' + route.viewer.path : route.result ? 'result:' + route.result : null
/** `target`: the place the tab showed when it was last in front (its lines, its PDF place), so that coming back to it
 * changes nothing in it. */
export function openFileTab(key: string, target?: ViewerTarget) {
  const at = key.indexOf(':'), kind = key.slice(0, at), path = key.slice(at + 1)
  if (kind === 'result') openResult(path)
  else if (kind === 'folder') openViewer(target && fileTabKey({ viewer: target }) === key ? target
    : { kind, folder: path.slice(0, path.indexOf(':')), path: path.slice(path.indexOf(':') + 1) })
  else if (kind === 'file' || kind === 'document') openViewer(target?.kind === kind && target.path === path ? target : { kind, path })
}

/** A worker's page held as a closable notebook tab ('page', selected "<mode>:<job id>", or "worker:<worker id>" for a
 * worker whose record is the conversation's own). */
export const PAGE_MODES = ['prove', 'literature', 'referee', 'writeup'] as const
export type PageMode = typeof PAGE_MODES[number]
export type NotebookPage = { mode: PageMode | 'worker'; id: string }
export const pageKey = (page: NotebookPage) => page.mode + ':' + page.id
export function parsePage(value: string | null | undefined): NotebookPage | null {
  const [mode, id] = (value || '').split(':')
  if (mode === 'worker') return id ? { mode, id } : null
  return (PAGE_MODES as readonly string[]).includes(mode) && UUID.test(id || '') ? { mode: mode as PageMode, id } : null
}
export type LineRange = { start: number; end: number }
export type DocumentPassage = { id: string; lines: LineRange }
/** A place in a PDF: a SyncTeX box (page, then PDF points from the page's top left: the point's height and the box
 * [left, top, width, height]), or an estimate as a fraction of the whole document. */
export type PdfPlace = { page: number; y: number; box?: [number, number, number, number] } | { fraction: number }
/** 'file' is a file of the workspace, never of the linked folder ('folder': `folder` is the revision it was opened from). */
export type ViewerTarget = { kind: 'file' | 'document' | 'folder'; path: string; folder?: string; lines?: LineRange; citation?: DocumentPassage; place?: PdfPlace; pdfSha?: string }
/** `project`: a project's page, the start page of a new conversation in that project (#/free?project=<id>). */
export type Route = { mode: Mode | 'about' | 'file'; id: string | null; tab: string | null; from: string | null; panel?: WorkSelection; viewer?: ViewerTarget; result?: string; project?: string }

const CHAT_MODES = ['free', 'critic', 'explore']
const DOCUMENT_ID = /^doc-[a-f0-9]{24}$/

/** The chat whose attachments can establish a citation's working source. */
export function citationChat(route: Route) {
  return CHAT_MODES.includes(route.mode) ? route.id : route.from
}

/** The Assistant conversation open beside the viewer, where a passage quoted from a file goes (FileQuote.tsx): its id,
 * '' for a new one not created yet, null when the viewer is beside no Assistant conversation. */
export function assistantChat(route: Route) {
  return route.mode === 'free' ? route.id ?? '' : null
}

function readLines(value: string | null): LineRange | undefined {
  const match = /^(\d+)(?:-(\d+))?$/.exec(value || '')
  if (!match) return
  const start = Number(match[1]), end = Number(match[2] || match[1])
  if (Number.isSafeInteger(start) && start > 0 && Number.isSafeInteger(end) && end >= start) return { start, end }
}

function lineParam({ start, end }: LineRange) { return start === end ? String(start) : start + '-' + end }

function readPlace(value: string | null): PdfPlace | undefined {
  if (!value) return
  if (value.startsWith('f')) {
    const fraction = Number(value.slice(1))
    return Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? { fraction } : undefined
  }
  const parts = value.split(':').map(Number)
  if (parts.some((part) => !Number.isFinite(part)) || !Number.isSafeInteger(parts[0]) || parts[0] < 1) return
  return parts.length === 6 ? { page: parts[0], y: parts[1], box: [parts[2], parts[3], parts[4], parts[5]] }
    : parts.length === 2 ? { page: parts[0], y: parts[1] } : undefined
}

function placeParam(place: PdfPlace) {
  const round = (value: number) => String(Math.round(value * 10) / 10)
  return 'fraction' in place ? 'f' + place.fraction.toFixed(4) : [place.page, place.y, ...(place.box || [])].map(round).join(':')
}

/** `linked`: a conversation of the desktop app, whose linked folder can be read. Elsewhere that address names nothing. */
function readViewer(params: URLSearchParams, fileKey: string, linked = false): ViewerTarget | undefined {
  const document = params.get('document')
  const inFolder = params.get('folder'), folder = params.get('root')
  const file = params.get(fileKey)
  const target: ViewerTarget | undefined = document && DOCUMENT_ID.test(document)
    ? { kind: 'document', path: document } : linked && inFolder && folder && !folder.includes(':')
    ? { kind: 'folder', ...placeNow(folder, inFolder) } : file ? { kind: 'file', path: file } : undefined
  if (!target) return
  const range = readLines(params.get('lines'))
  if (range) target.lines = range
  const place = target.kind !== 'document' ? readPlace(params.get('at')) : undefined
  if (place) target.place = place
  const digest = params.get('pdfSha')
  if (target.kind !== 'document' && digest && /^[a-f0-9]{64}$/.test(digest)) target.pdfSha = digest
  if (target.kind === 'file' && target.lines) {
    const [id, range] = (params.get('cite') || '').split(':')
    const lines = readLines(range)
    if (DOCUMENT_ID.test(id) && lines) target.citation = { id, lines }
  }
  return target
}

function setViewer(params: URLSearchParams, target: ViewerTarget, fileKey: string) {
  params.set(target.kind === 'file' ? fileKey : target.kind, target.path)
  if (target.kind === 'folder') params.set('root', target.folder!)
  if (target.lines) params.set('lines', lineParam(target.lines))
  if (target.kind === 'file' && target.citation) params.set('cite', target.citation.id + ':' + lineParam(target.citation.lines))
  if (target.kind !== 'document' && target.place) params.set('at', placeParam(target.place))
  if (target.kind !== 'document' && target.pdfSha) params.set('pdfSha', target.pdfSha)
}

export function citationTarget(passage: DocumentPassage, source?: LineRange & { path: string }): ViewerTarget {
  return source ? { kind: 'file', path: source.path, lines: { start: source.start, end: source.end }, citation: passage }
    : { kind: 'document', path: passage.id, lines: passage.lines }
}

export function parse(hash: string): Route {
  const [path, search = ''] = hash.replace(/^#\/?/, '').split('?')
  const [first, second, third] = path.split('/')
  if (first === 'about') return { mode: 'about', id: null, tab: null, from: null }
  if (first === 'file') {
    const params = new URLSearchParams(search)
    const origin = params.get('from')
    return { mode: 'file', id: null, tab: null, from: origin && UUID.test(origin) ? origin : null, viewer: readViewer(params, 'path') }
  }
  const requestedMode = (MODE_ORDER as string[]).includes(first) ? (first as Mode) : 'free'
  const id = second && UUID.test(second) ? second : null
  // Other notebooks open from conversations, cards and links; the Style page is opened directly.
  const mode = id || ['prove', 'literature', 'referee', 'writeup', 'style'].includes(requestedMode) ? requestedMode : 'free'
  const params = new URLSearchParams(search)
  const origin = params.get('from')
  const from = id && origin && UUID.test(origin) ? origin : null
  const panelTab: WorkTab | undefined = (['files', 'review'] as const).find((item) => item === params.get('panel') && mode === 'free' && hasFolder())
    ?? WORK_TABS.find((item) => item === params.get('panel'))
  const selected = params.get('selected')
  const panel = id && CHAT_MODES.includes(mode) && panelTab
    ? { tab: panelTab, selected: selected && selected.length <= 400 ? selected : null } : undefined
  const viewer = readViewer(params, 'file', mode === 'free' && !!id && hasFolder())
  const result = id && CHAT_MODES.includes(mode) && (!viewer || viewer.lines) ? params.get('result') || undefined : undefined
  const asked = params.get('project')
  const project = mode === 'free' && !id && asked && UUID.test(asked) ? asked : undefined
  return { mode, id, tab: id && third ? third : null, from, ...(panel && { panel }), ...(viewer && { viewer }), ...(result && { result }), ...(project && { project }) }
}

function subscribe(callback: () => void) {
  window.addEventListener('hashchange', callback)
  return () => window.removeEventListener('hashchange', callback)
}

/** What each conversation's notebook showed last: opened again, it comes back to it. */
type Shown = Pick<Route, 'panel' | 'viewer' | 'result'>
const lastShown = new Map<string, Shown>()
const noteShown = () => {
  const { id, panel, viewer, result } = parse(window.location.hash)
  if (id && (panel || viewer || result)) lastShown.set(id, { panel, viewer, result })
}
if (typeof window !== 'undefined') noteShown()

// From one conversation to another the address changes at once; the new conversation rises in when it is drawn
// (pageMotion). This listener runs before the views' own (it is registered first, and in the capture phase).
let shownHash = typeof window === 'undefined' ? '' : window.location.hash
if (typeof window !== 'undefined') window.addEventListener('hashchange', () => {
  const before = parse(shownHash)
  const after = parse(window.location.hash)
  shownHash = window.location.hash
  const conversation = (route: Route) => CHAT_MODES.includes(route.mode) && !!route.id
  if (before.id && before.id !== after.id) madeToLink.delete(before.id)
  // A conversation opened while the notebook is kept open arrives with the notebook in its address. The notebook
  // used to be reopened only once the conversation had loaded (WorkPanel's effect): the conversation was drawn at
  // the full width of the window first, then squeezed beside it ("it goes super wide", Louis, 2026-12-05).
  if (conversation(after) && !after.panel && !after.viewer && (!conversation(before) || before.id !== after.id)) {
    const kept = workPreferences()
    if (kept.open && !madeToLink.has(after.id!) && window.matchMedia('(min-width: 640px)').matches) {
      const tab = !kept.tab || kept.tab === 'plan' ? 'contents' : kept.tab
      const last: Shown = !after.result && lastShown.get(after.id!) || { panel: { tab, selected: null }, result: after.result }
      window.history.replaceState(null, '', href(after.mode, after.id, after.tab, after.from, last.panel, last.viewer, last.result))
      shownHash = window.location.hash
    }
  }
  noteShown()
  if (conversation(before) && conversation(after) && before.id !== after.id) setRise(true)
}, true)

export function useRoute(): Route {
  const hash = useKeptStore(subscribe, () => window.location.hash)
  return parse(hash)
}

/** One value read from the address (a string or null): the component renders again only when that value changes,
 * not on every change of the address. A notebook tab kept hidden then stays still while other tabs are chosen. */
export function useRouteValue<T extends string | null | undefined>(read: (route: Route) => T): T {
  return useKeptStore(subscribe, () => read(parse(window.location.hash)))
}

export function href(mode: Route['mode'], id?: string | null, tab?: string | null, from?: string | null, panel?: WorkSelection,
  viewer?: ViewerTarget, result?: string, project?: string) {
  const path = '#/' + [mode, id, id ? tab : null].filter(Boolean).join('/')
  const params = new URLSearchParams()
  if (mode === 'free' && !id && project) params.set('project', project)
  if (id && from && UUID.test(from)) params.set('from', from)
  if (id && panel && CHAT_MODES.includes(mode)) {
    params.set('panel', panel.tab)
    if (panel.selected) params.set('selected', panel.selected)
  }
  if (viewer) setViewer(params, viewer, 'file')
  if (id && result && CHAT_MODES.includes(mode)) params.set('result', result)
  return path + (params.size ? '?' + params.toString() : '')
}

/** Open the notebook. Asked for by the reader, it replaces an open file viewer (which asks first about unsaved
 * changes); opened automatically (parallel work starting), it waits behind the viewer. */
export function openWorkPanel(tab: WorkTab, selected: string | null = null, automatic = false) {
  const route = parse(window.location.hash)
  if (!route.id || !CHAT_MODES.includes(route.mode)) return
  if (!automatic && route.viewer && !leaveViewer(() => openWorkPanel(tab, selected))) return
  if (!automatic) rememberWorkPanel(tab === 'files' || tab === 'review' ? { open: true } : { open: true, tab })
  const url = automatic ? href(route.mode, route.id, route.tab, route.from, { tab, selected }, route.viewer, route.result)
    : href(route.mode, route.id, route.tab, route.from, { tab, selected })
  if (automatic) {
    window.history.replaceState(null, '', url)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  } else {
    window.location.hash = url
  }
}

/** Open the notebook again where it was closed in this conversation; on `tab` when it was not open yet. */
export function reopenWorkPanel(tab: WorkTab) {
  const route = parse(window.location.hash), last = route.id && lastShown.get(route.id)
  if (!last) { openWorkPanel(tab); return }
  rememberWorkPanel({ open: true })
  window.location.hash = href(route.mode, route.id, route.tab, route.from, last.panel, last.viewer, last.result)
}

/** Open a skill's page as a notebook tab beside the current conversation. */
export function openNotebookPage(page: NotebookPage) {
  openWorkPanel('page', pageKey(page))
}

/** A project's page (the start page of a new conversation in it), or the plain start page. */
export const projectHref = (project: string | null | undefined) => href('free', null, null, null, undefined, undefined, undefined, project || undefined)

/** Go to a project's page or to the plain start page; `replace` (a project chosen on the page itself) adds no step to
 * the history. */
export function goStart(project: string | null, replace = false) {
  const url = projectHref(project)
  if (url === window.location.hash) return
  if (replace) {
    window.history.replaceState(null, '', url)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  } else window.location.hash = url
}

export function go(mode: Mode, id?: string | null, tab?: string | null, from?: string | null, viewer?: ViewerTarget) {
  const current = parse(window.location.hash)
  const origin = from === undefined && current.mode === mode && current.id === id ? current.from : from
  window.location.hash = href(mode, id, tab, origin, undefined, viewer)
}

/** Older chats and About share the conversation sidebar. */
export function notebook(mode: Route['mode']): Mode {
  return mode === 'critic' || mode === 'explore' || mode === 'about' || mode === 'file' ? 'free' : mode
}

/** Citations keep the current conversation or job visible beside the source, and so does whatever replaces a viewer
 * already open beside a job (the switch between a LaTeX source and its PDF). */
export function viewerHref(route: Route, target: ViewerTarget) {
  if (CHAT_MODES.includes(route.mode) || (route.id && (target.lines || target.place || target.kind === 'document' || route.viewer))) {
    return href(route.mode, route.id, route.tab, route.from, route.panel, target, target.lines || target.place ? route.result : undefined, route.project)
  }
  const params = new URLSearchParams()
  if (route.mode === 'file' && route.from) params.set('from', route.from)
  setViewer(params, target, 'path')
  return '#/file?' + params.toString()
}

export function viewHref(route: Route, path: string) {
  return viewerHref(route, { kind: 'file', path })
}

export const REVEAL_LINES = 'square-reveal-lines'
/** What a file has to say once it is opened (unsaved changes left out of the PDF, a compile that failed, a place that is
 * only estimated, another file than the one a reply was about), by path: shown once there.
 * `pdf`: the build the note is about, to open as it is: the switch would compile the newer source first. */
export type OpeningNote = { text: string; pdf?: string }
/** undefined: the note a viewer still shows no longer holds. */
export const openingNotes = new Map<string, OpeningNote | undefined>()
export const OPENING_NOTE = 'square-opening-note'
/** An open file, by its path, is to be read again. */
export const READ_AGAIN = 'square-read-again'

/** Open a file or document in the viewer. `keep` (the switch between a LaTeX source and its PDF) replaces the viewer
 * without asking about unsaved changes: they stay as a draft that the source shows again when it is reopened. `note`:
 * what the file says once it is open. `reread`: a file open already is read again, since another program can have changed
 * it: the lines named are those of the file on the disk. */
export function openViewer(target: ViewerTarget, { replace = false, keep = false, note = '', reread = false } = {}) {
  const route = parse(window.location.hash)
  const url = viewerHref(route, target)
  const say = () => {
    if (!note) return
    openingNotes.set(target.path, { text: note })
    window.dispatchEvent(new Event(OPENING_NOTE))
  }
  if (reread) window.dispatchEvent(new CustomEvent(READ_AGAIN, { detail: target.path }))
  if (url === window.location.hash) {
    say()
    if (target.lines) window.dispatchEvent(new Event(REVEAL_LINES))
    return
  }
  if (!keep && route.viewer && fileTabKey(route) !== fileTabKey({ viewer: target }) && !leaveViewer(() => openViewer(target, { replace, keep, note }))) return
  say()
  if (replace) {
    window.history.replaceState(null, '', url)
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  } else window.location.hash = url
}

export function openFile(path: string) {
  openViewer({ kind: 'file', path })
}

/** Open a document an agent produced (a result of the notebook's Results) in the viewer, in the notebook's place.
 * False outside a conversation, where there is no such viewer. */
export function openResult(result: string) {
  const route = parse(window.location.hash)
  if (!route.id || !CHAT_MODES.includes(route.mode)) return false
  if ((route.result === result && !route.viewer) || (route.viewer && !leaveViewer(() => openResult(result)))) return true
  window.location.hash = href(route.mode, route.id, route.tab, route.from, route.panel, undefined, result)
  return true
}

/** The address of a result in the viewer beside its conversation (for links). */
export function resultHref(mode: Mode, chat: string, result: string) {
  return href(mode, chat, null, null, undefined, undefined, result)
}

/** Close the viewer panel (a file or a result): the notebook, if it was open, comes back. */
export function closeFile() {
  const route = parse(window.location.hash)
  if (!route.viewer && !route.result) return
  if (route.viewer && !leaveViewer(closeFile)) return
  window.location.hash = href(route.mode, route.id, route.tab, route.from, route.panel, undefined, route.viewer ? route.result : undefined, route.project)
}

// Unsaved changes in the viewer, by file: whatever would lose them asks first. In the notebook each file keeps its own
// tab, mounted while the conversation is open, so going to another tab loses nothing and asks nothing
// (setViewerKept); leaving the conversation or closing the file's tab still asks.
const unsaved = new Map<string, () => void>()
let viewerKept = false

/** The viewer reports the unsaved changes of a file, a path or the key of a file of the linked folder (`discard` forgets them once the reader agrees to leave), or null. */
export function setUnsavedFile(path: string, discard: (() => void) | null) {
  if (discard) unsaved.set(path, discard)
  else unsaved.delete(path)
}

/** The notebook holds the viewers in tabs that stay mounted: changing tab keeps their unsaved changes. */
export function setViewerKept(value: boolean) { viewerKept = value }

/** A file was deleted: its unsaved changes in the viewer go with it, without asking. */
export function dropUnsavedFile(path: string) {
  unsaved.get(path)?.()
  unsaved.delete(path)
}

/** Tabs that close are not what the notebook comes back to: in `chat`, or in every conversation. */
export function forgetShown(keys: string[], chat?: string) {
  for (const [id, last] of lastShown) {
    const front = fileTabKey(last) ?? (last.panel?.tab === 'page' ? last.panel.selected : null)
    if ((!chat || id === chat) && front && keys.includes(front)) lastShown.delete(id)
  }
}

/** What some notebook tabs showed was deleted (a file, a proof): the tabs close, in front or not (WorkPanel). */
export const TABS_GONE = 'square-notebook-tabs-gone'
export function closeGoneTabs(keys: string[]) {
  forgetShown(keys)
  window.dispatchEvent(new CustomEvent(TABS_GONE, { detail: keys }))
}

/** A file or a folder of the linked folder was renamed: its tabs follow, in front or not (WorkPanel). */
export const TABS_MOVED = 'square-notebook-tabs-moved'
export type TabsMoved = { folder: string; from: string; to: string }
export function moveTabs(detail: TabsMoved) {
  window.dispatchEvent(new CustomEvent(TABS_MOVED, { detail }))
}

/** Files were deleted: their unsaved changes go without asking, and their notebook tabs close. */
export function filesDeleted(paths: string[]) {
  for (const path of paths) dropUnsavedFile(path)
  closeGoneTabs(paths.map((path) => 'file:' + path))
}

/** True when the viewer may be replaced: nothing is unsaved (in `path`, or in any file). Else false, and the reader is asked:
 * `again` does what was refused, once the text is saved or they agreed to lose it. */
export function leaveFile(path: string | undefined, again: () => void) {
  const files = path === undefined ? [...unsaved.keys()] : unsaved.has(path) ? [path] : []
  if (!files.length) return true
  agree({ text: `Leave ${files.map(fileName).join(', ')} without saving your changes?`, yes: 'Don’t save', unsaved: files }, () => {
    for (const file of files) dropUnsavedFile(file)
    again()
  })
  return false
}

/** Leaving the viewer for another view of the same conversation: nothing is lost while the notebook keeps it. */
function leaveViewer(again: () => void) {
  return viewerKept || leaveFile(undefined, again)
}
