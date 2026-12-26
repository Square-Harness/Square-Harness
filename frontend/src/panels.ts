// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The side panel the reader can slide away on wide screens: the conversation list on the left. Remembered per
// browser; phones and narrow windows ignore it. Then what the notebook remembers: open, width, tabs.
import { useSyncExternalStore } from 'react'
import { hasFolder } from './folder'
import type { WorkTab } from './router'

export type Panel = 'sidebar'

const KEYS: Record<Panel, string> = { sidebar: 'square-hide-sidebar' }
const listeners = new Set<() => void>()

function read(panel: Panel) {
  try {
    return localStorage.getItem(KEYS[panel]) === '1'
  } catch {
    return false
  }
}

const hidden: Record<Panel, boolean> = { sidebar: read('sidebar') }

export function setPanelHidden(panel: Panel, value: boolean) {
  hidden[panel] = value
  try {
    if (value) localStorage.setItem(KEYS[panel], '1')
    else localStorage.removeItem(KEYS[panel])
  } catch {
    /* private mode: the choice lasts for this page */
  }
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function usePanelHidden(panel: Panel): boolean {
  return useSyncExternalStore(subscribe, () => hidden[panel])
}

/** `files`: the width of the linked folder's files (filesWidth). `alone`: with nothing open beside them (aloneWidth). */
type WorkPreference = { open?: boolean; width?: number; tab?: WorkTab; expanded?: boolean; files?: number; alone?: number }

export function workPreferences(): WorkPreference {
  try {
    const value = JSON.parse(localStorage.getItem('square-work-panel') || '{}')
    return {
      open: typeof value?.open === 'boolean' ? value.open : undefined,
      expanded: value?.expanded === true || undefined,
      width: typeof value?.width === 'number' && Number.isFinite(value.width) ? value.width : undefined,
      files: typeof value?.files === 'number' && Number.isFinite(value.files) ? value.files : undefined,
      alone: typeof value?.alone === 'number' && Number.isFinite(value.alone) ? value.alone : undefined,
      // The earlier Agents and Results tabs are now Contents.
      tab: ['agents', 'outputs', 'contents'].includes(value?.tab) ? 'contents' : ['record', 'plan'].includes(value?.tab) ? value.tab : undefined,
    }
  } catch { return {} }
}

export function rememberWorkPanel(change: WorkPreference) {
  try { localStorage.setItem('square-work-panel', JSON.stringify({ ...workPreferences(), ...change })) }
  catch { /* Navigation and resizing still work without browser storage. */ }
}

/** Whether the notebook is expanded over the conversation (everything but the conversation list). Remembered per
 * browser like its open state; the two remembered widths are not touched. */
let notebookExpanded = workPreferences().expanded === true

export function setNotebookExpanded(value: boolean) {
  notebookExpanded = value
  rememberWorkPanel({ expanded: value })
  listeners.forEach((listener) => listener())
}

export function useNotebookExpanded(): boolean {
  return useSyncExternalStore(subscribe, () => notebookExpanded)
}

/** At most this many closable notebook tabs are open in a conversation (WorkPanel), and as many come back after a
 * reload. */
export const MAX_NOTEBOOK_TABS = 40

/** The skill pages a conversation has open as notebook tabs, in the order they were opened; remembered per
 * browser like the notebook itself. */
export function notebookPages(chat: string): string[] {
  try {
    const value = JSON.parse(localStorage.getItem('square-notebook-pages') || '{}')?.[chat]
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(-MAX_NOTEBOOK_TABS) : []
  } catch { return [] }
}

/** The width of the linked folder's files beside a notebook tab (FolderPanel): the one the reader set, or this one. The
 * notebook grows by as much, so that showing them moves nothing in the open file. */
const FILES_WIDTH = 216
/** The same with its changes shown (GitPanel). */
export const CHANGES_WIDTH = 328
/** Narrower, the names could no longer be read. */
export const FILES_MIN = 120
export const filesWidth = () => Math.max(FILES_MIN, workPreferences().files ?? FILES_WIDTH)
/** The notebook's width while it only shows them: a list of names, which leaves the conversations their place. */
export const aloneWidth = () => workPreferences().alone ?? CHANGES_WIDTH
/** Show them: the linked folder's name was clicked in the desktop card (ChatView to WorkPanel), or, with the detail
 * 'linked', a folder has just been linked there: what is in front then stays in front. */
export const SHOW_FILES = 'square-show-files'
/** The conversations made to link a folder: the notebook waits for the folder to open, though it was open before. */
export const madeToLink = new Set<string>()
const filesOpen = (): string[] => {
  try {
    const value = JSON.parse(localStorage.getItem('square-folder-files') || '[]')
    return Array.isArray(value) ? value : []
  } catch { return [] }
}
/** Whether a conversation shows the files of its linked folder in its notebook. Always false on the web. */
export const filesShown = (chat: string) => hasFolder() && filesOpen().includes(chat)
export function rememberFilesShown(chat: string, shown: boolean) {
  // The conversations most recently changed, as many as for the notebook's pages below.
  const chats = [...filesOpen().filter((item) => item !== chat), ...(shown ? [chat] : [])].slice(-KEPT_CHATS)
  try { localStorage.setItem('square-folder-files', JSON.stringify(chats)) } catch { /* The files still show for this page. */ }
}

const KEPT_CHATS = 40
export function rememberNotebookPages(chat: string, pages: string[]) {
  try {
    const all = JSON.parse(localStorage.getItem('square-notebook-pages') || '{}') || {}
    delete all[chat]
    if (pages.length) all[chat] = pages.slice(-MAX_NOTEBOOK_TABS)
    // Keep the pages of the conversations most recently changed.
    const keys = Object.keys(all)
    for (const key of keys.slice(0, Math.max(0, keys.length - KEPT_CHATS))) delete all[key]
    localStorage.setItem('square-notebook-pages', JSON.stringify(all))
  } catch { /* The tabs still work for this page. */ }
}

/** Said when the reader needs a conversation again (a page put a message in its box, or sent one): its notebook, when it
 * covers it, gives way. */
export const SHOW_CONVERSATION = 'square-show-conversation'
export const showConversation = (chat: string) => { window.dispatchEvent(new CustomEvent<string>(SHOW_CONVERSATION, { detail: chat })) }

/** Said when the reader opens a worker's page from its card, a list or a link (`detail`: the page's tab): the keyboard
 * follows them there, and closing the notebook brings it back to what they opened it from. */
export const FOCUS_PAGE = 'square-focus-page'
export const focusPage = (key: string) => { window.dispatchEvent(new CustomEvent<string>(FOCUS_PAGE, { detail: key })) }

/** The section a notebook tab's page shows (Work, Report, Sources…), kept while the tab stays open. */
const pageSections = new Map<string, string | null>()
export const pageSection = (key: string) => pageSections.get(key) ?? null
export const setPageSection = (key: string, section: string | null) => { pageSections.set(key, section) }

/** The file viewer's width beside a conversation, in pixels, once the reader has set it. */
export function filePanelWidth(): number | undefined {
  try {
    const value = JSON.parse(localStorage.getItem('square-file-panel') || '{}')?.width
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  } catch { return undefined }
}

export function rememberFilePanelWidth(width: number) {
  try { localStorage.setItem('square-file-panel', JSON.stringify({ width })) }
  catch { /* Resizing still works without browser storage. */ }
}
