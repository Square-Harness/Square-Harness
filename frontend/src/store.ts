// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Application state fed by one Server-Sent Events connection.
import { useKeptStore } from './keptTabs'
import { forgetChat as forgetKeptChat } from './chatAhead'
import {
  api, ApiError, onUnauthorized, resumeRequests,
  type ModelChoice, type ChatListItem, type ProofListItem, type ResearchListItem, type ThinkingLevel,
  type Status, type StreamChunk, type TaskSnapshot, type TaskSummary, type Approval, type Activity, type TranscriptItem, type Project,
  type ConversationState, type RunAction,
} from './api'
import { activeTasks, reduceActivity, reduceChat, reduceTask, taskById } from './concurrency'
import { announceEnd } from './attention'
import { iconWorking, paintIcon } from './tabIcon'
import { chatDeleteBlocked, deletedChatDestination, withoutDeletedChat } from './chatDeletion'

export type Connection = 'connecting' | 'open' | 'reconnecting'

export type AppState = {
  auth: 'checking' | 'ok' | 'needed' | 'expired'
  status: Status | null
  selectedModel?: ModelChoice
  pendingThinking?: ThinkingLevel
  connection: Connection
  snapshot: TaskSnapshot
  proofs: ProofListItem[] | null
  research: ResearchListItem[] | null
  chats: ChatListItem[] | null
  projects: Project[] | null
  projectFilter: string
  listError?: string
  ticks: Record<string, number>
  /** Bumped when the connection comes back: every open view reloads, including one that never loaded. */
  resync: number
  /** The folder another tab opened, shown once after this tab followed it. */
  folderNotice?: string
  /** Assistant conversations' page states (turn, open runs, controls, version), newest version kept. */
  conversationStates: Record<string, ConversationState>
  /** What each worker's model is doing now, by worker id, since the page listens. */
  stages: Record<string, 'thinking' | 'writing' | null>
}

type ServerEvent =
  | { type: 'hello'; seq: number; instance: string; build?: string; resync: boolean }
  | { type: 'task'; seq: number; task: TaskSummary }
  | ({ type: 'activity'; seq: number; task: string; job: string; id: string | null } & Activity)
  | { type: 'approval'; seq: number; state: 'pending' | 'approved' | 'denied'; approval: Approval | { id: string; task: string } }
  | { type: 'chat'; seq: number; chat: string; task: string; kind: 'start' | 'delta' | 'end' | 'discard' | 'tool' | 'result' | 'notice' | 'experiment' | 'progress'; thinking?: string; text?: string; item?: TranscriptItem }
  | { type: 'stage'; seq: number; child: string; stage: 'thinking' | 'writing' | null }
  | { type: 'chat_saved'; seq: number; chat: string }
  | { type: 'chat_deleted'; seq: number; chat: string }
  | { type: 'job'; seq: number; job: 'proof' | 'research'; id: string; status: string; phase: string | null }
  | ({ type: 'stream'; seq: number; job: 'proof' | 'research'; id: string; role: string } & StreamChunk)
  | { type: 'queue'; seq: number; queue: TaskSummary[] }
  | { type: 'routing'; seq: number; chat: string; state: 'running' | 'done' }
  | { type: 'workspace'; seq: number; path: string }
  | { type: 'files'; seq: number; path: string }
  | { type: 'projects'; seq: number }
  | { type: 'personalization'; seq: number }
  | { type: 'memory'; seq: number }
  | { type: 'thinking'; seq: number; level: string }
  | { type: 'runs'; seq: number; chat: string; state: ConversationState }

const FOLDER_NOTICE = 'square-folder-notice'
const OWN_SWITCH = 'square-own-folder-switch'
const EMPTY: TaskSnapshot = { seq: 0, task: null, activity: [], live: null, approvals: [], queue: [], routing: [], tasks: [] }

let state: AppState = {
  auth: 'checking', status: null, connection: 'connecting', snapshot: EMPTY,
  proofs: null, research: null, chats: null, projects: null, projectFilter: 'all', ticks: {}, resync: 0,
  folderNotice: takeFolderNotice(), conversationStates: {}, stages: {},
}
/** Whether the server has said what is at work (until then nothing seems to be). */
export const workKnown = (app: AppState) => app.snapshot !== EMPTY
const listeners = new Set<() => void>()
// The tab's logo walks while any work runs, an answer in a conversation included.
listeners.add(() => iconWorking(activeTasks(state.snapshot).length > 0))

function set(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useApp(): AppState {
  return useKeptStore(subscribe, () => state)
}

export function getState() {
  return state
}

/** Sidebar grouping only; never switches the server's workspace or running jobs. */
export function setProjectFilter(projectFilter: string) {
  set({ projectFilter })
}

/** The current time, refreshed every second: for how long running work has run. */
let clockNow = Date.now()
const clockListeners = new Set<() => void>()
let clockTimer: number | undefined
function subscribeClock(listener: () => void) {
  clockListeners.add(listener)
  if (clockTimer === undefined) clockTimer = window.setInterval(() => { clockNow = Date.now(); clockListeners.forEach((l) => l()) }, 1000)
  return () => {
    clockListeners.delete(listener)
    if (!clockListeners.size) { window.clearInterval(clockTimer); clockTimer = undefined }
  }
}
export function useNow(): number {
  return useKeptStore(subscribeClock, () => clockNow)
}

/** Changes whenever the server reports a change to this job or chat, or the connection returns. */
export function useTick(id: string | null | undefined): number {
  return useKeptStore(subscribe, () => (id ? state.ticks[id] || 0 : 0) + state.resync * 1_000_000)
}

function bump(id: string | null | undefined) {
  if (!id) return
  set((s) => ({ ticks: { ...s.ticks, [id]: (s.ticks[id] || 0) + 1 } }))
}

/** Keep a conversation's page state unless an equal or newer version is already known (an event, an action's
 * answer, a 409's body or a chat fetch all bring one). */
export function applyConversationState(value: ConversationState | null | undefined) {
  if (!value || !value.chat) return
  const known = state.conversationStates[value.chat]
  if (known && known.version > value.version) return
  set((s) => ({ conversationStates: { ...s.conversationStates, [value.chat]: value } }))
}

/** A conversation action's refusal: apply the state its 409 carries, then rethrow for the caller's error note. */
export function applyRefusal(reason: unknown): never {
  if (reason instanceof ApiError && reason.data && typeof reason.data.state === 'object') {
    applyConversationState(reason.data.state as ConversationState)
  }
  throw reason
}

/** Several rows of Parallel work can belong to one chat. Fetch its controls once before enabling them. */
const loadingControls = new Map<string, Promise<void>>()
export function refreshConversationState(chat: string) {
  const pending = loadingControls.get(chat)
  if (pending) return pending
  const request = api.conversationState(chat).then(applyConversationState).finally(() => loadingControls.delete(chat))
  loadingControls.set(chat, request)
  return request
}

/** Pause all, Resume all or Stop all of a conversation (Pause, Resume and Stop beside its message box), with the
 * version this tab shows. */
export async function conversationAction(chat: string, action: 'pause' | 'resume' | 'stop', version: number | undefined) {
  // A read after a click may already describe the next reply. Never upgrade or omit the displayed version.
  if (version === undefined) throw new Error('The conversation controls are still loading.')
  try {
    const result = await (action === 'pause' ? api.pauseAll(chat, version) : action === 'resume' ? api.resumeAll(chat, version)
      : api.stopAll(chat, version))
    applyConversationState(result.state)
    return result
  } catch (reason) {
    return applyRefusal(reason)
  }
}

/** A run card's button with the run's version. A refusal (409) applies the state it carries and reloads the
 * conversation, so the card shows the run as it is now; the error is rethrown for the card's error line. */
export async function runAction(chat: string, run: string, action: RunAction, version: number,
  options: { model?: string; reasoning_effort?: string } = {}) {
  try {
    const result = await api.runAction(chat, run, action, version, options)
    applyConversationState(result.state)
    bump(chat)
    return result
  } catch (reason) {
    bump(chat)
    return applyRefusal(reason)
  }
}

// -- live model output ------------------------------------------------------

type StreamListener = (chunk: StreamChunk & { role: string }) => void
const streamListeners = new Map<string, Set<StreamListener>>()

export function onStream(job: string, id: string, file: string, listener: StreamListener) {
  const key = `${job}:${id}:${file}`
  if (!streamListeners.has(key)) streamListeners.set(key, new Set())
  streamListeners.get(key)!.add(listener)
  return () => {
    streamListeners.get(key)?.delete(listener)
  }
}

// -- lists ---------------------------------------------------------------------

let listTimer: number | undefined
let listGeneration = 0
let loadingLists = false
let pendingLists: 'all' | 'chats' | null = null
const pendingChatTicks = new Set<string>()
const deletedChats = new Set<string>()
function resetChatDeletionCache() {
  deletedChats.clear()
  ++listGeneration
}
/** A running job's working time goes on from the moment its list arrived. */
const dated = <T extends { received?: number }>(jobs: T[]) => { const now = Date.now(); return jobs.map((job) => ({ ...job, received: now })) }

export function refreshLists(delay = 0, scope: 'all' | 'chats' = 'all') {
  if (pendingLists !== 'all') pendingLists = scope
  if (listTimer !== undefined || loadingLists) return
  listTimer = window.setTimeout(async () => {
    listTimer = undefined
    loadingLists = true
    const all = pendingLists === 'all'
    pendingLists = null
    const generation = listGeneration
    try {
      const results = await Promise.allSettled([all ? api.proofs() : null, all ? api.researches() : null,
        api.chats(), all ? api.projects() : null] as const)
      if (generation !== listGeneration) return
      const [proofs, research, chats, projects] = results
      const errors = results.flatMap(result => result.status === 'rejected' ? [String(result.reason?.message || 'Could not load saved work.')] : [])
      set({
        ...(proofs.status === 'fulfilled' && proofs.value ? { proofs: dated(proofs.value.jobs) } : {}),
        ...(research.status === 'fulfilled' && research.value ? { research: dated(research.value.jobs) } : {}),
        ...(chats.status === 'fulfilled' ? { chats: chats.value.chats.filter(chat => !deletedChats.has(chat.id)) } : {}),
        ...(projects.status === 'fulfilled' && projects.value ? { projects: projects.value.projects } : {}),
        listError: errors.join(' '),
      })
    } finally {
      loadingLists = false
      if (pendingLists) refreshLists(200, pendingLists)
    }
  }, delay)
}

function forgetChat(id: string, seq?: number) {
  deletedChats.add(id)
  forgetKeptChat(id)
  const project = state.chats?.find((chat) => chat.id === id)?.project_id
  // The open composer keeps its unsent message before the view leaves the deleted conversation.
  window.dispatchEvent(new CustomEvent('square-chat-deleted', { detail: id }))
  set((s) => {
    const ticks = { ...s.ticks }
    delete ticks[id]
    return {
      chats: s.chats?.filter((chat) => chat.id !== id) ?? null,
      ticks,
      snapshot: { ...withoutDeletedChat(s.snapshot, id), seq: Math.max(s.snapshot.seq, seq || 0) },
    }
  })
  const destination = deletedChatDestination(window.location.hash, id, project)
  if (destination) window.location.hash = destination
  refreshLists()
}

export async function deleteConversation(id: string) {
  if (chatDeleteBlocked(state.snapshot, id)) {
    throw new Error('Pause this conversation or cancel its queued work before deleting it.')
  }
  const result = await api.deleteChat(id)
  forgetChat(result.deleted)
}

// Folder changes invalidate every loaded chat, job, pending HTTP request and live stream.
// A tab that did not open the folder itself says so after reloading.
function takeFolderNotice(): string | undefined {
  try {
    const notice = sessionStorage.getItem(FOLDER_NOTICE) || undefined
    sessionStorage.removeItem(FOLDER_NOTICE)
    return notice
  } catch { return undefined }
}
/** Called by the tab that opens another folder, so that only the other tabs show a notice. */
export function markOwnFolderSwitch() {
  try { sessionStorage.setItem(OWN_SWITCH, '1') } catch { /* private mode */ }
}
export function dismissFolderNotice() { set({ folderNotice: undefined }) }
let leaving = false
function leaveWorkspace(path?: string) {
  // The folder event and a status check can both arrive before the reload: act once.
  if (leaving) return
  leaving = true
  try {
    if (sessionStorage.getItem(OWN_SWITCH)) sessionStorage.removeItem(OWN_SWITCH)
    else sessionStorage.setItem(FOLDER_NOTICE, path || 'another folder')
  } catch { /* private mode: reload without a notice */ }
  const notebook = window.location.hash.split('?')[0].split('/').slice(0, 2).join('/') || '#/free'
  window.history.replaceState(null, '', notebook)
  window.location.reload()
}

// Each tab has its own model: its choice is kept for the tab (sessionStorage, so a reload keeps it) and never
// follows another tab's; the last choice made anywhere (localStorage) is only where a new tab starts.
const MODEL_KEY = 'square-preferred-model'
let preferredModel: string | null = null
let modelScope = ''
// A launcher-selected starting model takes precedence over any choice from an earlier process.
function modelStorage(status: Status) {
  const profile = status.defaults.api_profile
  return profile === 'mistral' || profile === 'compatible' ? MODEL_KEY + ':' + status.instance : MODEL_KEY
}

function modelState(status: Status) {
  const scope = modelStorage(status)
  if (scope !== modelScope) {
    modelScope = scope
    preferredModel = null
    try {
      preferredModel = sessionStorage.getItem(scope) ?? (scope === MODEL_KEY ? localStorage.getItem(scope) : null)
    } catch { /* private browsing */ }
  }
  const choices = status.model_choices
  const selectedModel = choices?.find(choice => choice.id === preferredModel)
    ?? choices?.find(choice => choice.id === status.model) ?? choices?.[0]
  // The forms start from the limits of the selected model, which the server computes for each choice.
  return { selectedModel, status: selectedModel ? { ...status, image_support: selectedModel.image_support,
    defaults: { ...status.defaults, ...selectedModel.defaults } } : status }
}

export function selectModel(id: string) {
  if (!state.status?.model_choices?.some(choice => choice.id === id)) return
  preferredModel = id
  try {
    sessionStorage.setItem(modelScope, id)
    if (modelScope === MODEL_KEY) localStorage.setItem(modelScope, id)
  } catch { /* still applies in this tab */ }
  set(modelState(state.status))
}

export function currentThinking(app: AppState) {
  const level = app.pendingThinking ?? app.status?.thinking
  const allowed = app.selectedModel?.reasoning_efforts
  if (!level || !allowed?.length || allowed.includes(level)) return level
  return level === 'max' && allowed.includes('high') ? 'high' : allowed[0]
}

let statusGeneration = 0
export async function saveThinking(level: ThinkingLevel) {
  set({ pendingThinking: level })
  try {
    const result = await api.setThinking(level)
    set((s) => ({ status: s.status && { ...s.status, thinking: result.thinking } }))
    await refreshStatus()
  } finally {
    set({ pendingThinking: undefined })
  }
}

export async function refreshStatus() {
  const generation = ++statusGeneration
  try {
    const status = await api.status()
    if (generation !== statusGeneration) return
    if (state.status && state.status.workspace !== status.workspace) {
      leaveWorkspace(status.workspace)
      return
    }
    set(modelState(status))
  } catch {
    /* connection state already tells the user */
  }
}

// -- task snapshot and events ------------------------------------------------

let buffered: ServerEvent[] | null = null

async function refreshSnapshot() {
  if (buffered) return
  buffered = []
  try {
    const snapshot = await api.task()
    const pending = buffered || []
    buffered = null
    set({ snapshot: [...deletedChats].reduce(withoutDeletedChat, snapshot) })
    pending.filter((event) => event.seq > snapshot.seq).forEach(handle)
  } catch {
    const pending = buffered || []
    buffered = null
    pending.forEach(handle)
    if (state.auth === 'ok') window.setTimeout(refreshSnapshot, 1000)
  }
}

let instance = ''
// The bundle this page runs (assets/index-<hash>.js); empty in development.
const ownBuild = typeof document === 'undefined' ? ''
  : (document.querySelector('script[src*="/assets/index-"]') as HTMLScriptElement | null)?.src.split('/').pop() || ''

function handle(event: ServerEvent) {
  // A task event (such as a new job's ID) may be newer than the snapshot being fetched.
  if (buffered && ['chat', 'chat_deleted', 'activity', 'approval', 'task', 'queue', 'routing'].includes(event.type)) {
    buffered.push(event)
    return
  }
  switch (event.type) {
    case 'hello':
      // A server started with another interface bundle: load it, or new features stay invisible.
      if (event.build && ownBuild && event.build !== ownBuild) { window.location.reload(); return }
      if (event.resync || (instance && instance !== event.instance)) {
        if (instance && instance !== event.instance) resetChatDeletionCache()
        set({ stages: {} })  // some may have been missed: each conversation read again says them
        refreshAll()
      }
      instance = event.instance
      break
    case 'task': {
      const fresh = !taskById(state.snapshot, event.task.id)
      set((s) => ({ snapshot: reduceTask(s.snapshot, event.task, event.seq) }))
      if (fresh && ['starting', 'running'].includes(event.task.state)) refreshSnapshot()
      if (['done', 'paused', 'error'].includes(event.task.state)) {
        announceEnd(event.task)
        refreshLists(150)
        bump(event.task.target)
        if (event.task.state === 'error') refreshStatus()
      } else if (event.task.target) {
        bump(event.task.target)
        refreshLists(300)
      }
      break
    }
    case 'activity':
      set((s) => ({ snapshot: reduceActivity(s.snapshot, event.task, {
        tool: event.tool, document_step: event.document_step,
        kind: event.kind, text: event.text, time: event.time, child_id: event.child_id, card_index: event.card_index,
        turn_id: event.turn_id, batch_id: event.batch_id, job: event.job, id: event.id,
      }, event.seq) }))
      break
    case 'stage':
      set((s) => ({ stages: { ...s.stages, [event.child]: event.stage } }))
      break
    case 'approval':
      set((s) => ({
        snapshot: {
          ...s.snapshot,
          approvals: event.state === 'pending'
            ? [...s.snapshot.approvals.filter((a) => a.id !== event.approval.id), event.approval as Approval]
            : s.snapshot.approvals.filter((a) => a.id !== event.approval.id),
        },
      }))
      break
    case 'chat':
      set((s) => ({ snapshot: reduceChat(s.snapshot, event) }))
      break
    case 'chat_saved':
      refreshLists(450, 'chats')
      if (!pendingChatTicks.has(event.chat)) {
        pendingChatTicks.add(event.chat)
        window.setTimeout(() => {
          pendingChatTicks.delete(event.chat)
          if (!deletedChats.has(event.chat)) bump(event.chat)
        }, 250)
      }
      break
    case 'personalization':
      refreshLists(100)
      bump('personalization')
      break
    case 'memory':
      bump('memory')
      break
    case 'chat_deleted':
      forgetChat(event.chat, event.seq)
      break
    case 'job':
      refreshLists(400)
      bump(event.id)
      break
    case 'stream':
      streamListeners.get(`${event.job}:${event.id}:${event.file}`)?.forEach((listener) => listener(event))
      break
    case 'queue':
      set((s) => ({ snapshot: { ...s.snapshot, seq: Math.max(s.snapshot.seq, event.seq), queue: event.queue } }))
      break
    case 'routing':
      set((s) => ({
        snapshot: {
          ...s.snapshot,
          routing: event.state === 'running' ? [...new Set([...s.snapshot.routing, event.chat])] : s.snapshot.routing.filter((c) => c !== event.chat),
        },
      }))
      bump(event.chat)
      break
    case 'workspace':
      leaveWorkspace(event.path)
      break
    case 'files':
      bump('files')
      break
    case 'thinking':
      refreshStatus()
      break
    case 'projects':
      refreshLists(50)
      bump('projects')
      break
    case 'runs':
      applyConversationState(event.state)
      break
  }
}

// -- connection ------------------------------------------------------------------

let source: EventSource | null = null
let retry: number | undefined

function connect() {
  if (state.auth !== 'ok') return
  source?.close()
  window.clearTimeout(retry)
  const stream = new EventSource('/api/events')
  source = stream
  stream.onopen = () => {
    if (source !== stream) return
    // A view whose request failed while the harness was away loads again.
    const returning = state.connection === 'reconnecting'
    set({ connection: 'open' })
    if (returning) refreshAll()
  }
  stream.onmessage = (message) => {
    if (source !== stream) return
    try {
      handle(JSON.parse(message.data))
    } catch (error) {
      console.warn('Ignored malformed event', error)
    }
  }
  stream.onerror = () => {
    if (source !== stream) return
    set({ connection: 'reconnecting' })
    if (stream.readyState === EventSource.CLOSED) {
      // The browser gave up (server stopped, token refused, or a sign-in redirect it cannot follow):
      // the status request tells which, and an expired hosted session shows its prompt from there.
      retry = window.setTimeout(async () => {
        try {
          await api.status()
          if (source !== stream) return
          connect()
          refreshAll()
        } catch (error) {
          if (source !== stream || (error instanceof ApiError && error.status === 401)) return
          retry = window.setTimeout(() => connect(), 3000)
        }
      }, 2000)
    }
  }
}

export function refreshAll() {
  refreshStatus()
  refreshLists()
  refreshSnapshot()
  set((s) => ({ resync: s.resync + 1 }))
}

// Called only after a fresh account check confirmed the original identity.
export function resumeSession() {
  if (state.auth !== 'expired') return
  resumeRequests()
  set({ auth: 'ok', connection: 'connecting' })
  connect()
  refreshAll()
}

let unauthorizedListener: (() => void) | null = null
export async function start() {
  unauthorizedListener?.()
  unauthorizedListener = onUnauthorized((auth) => {
    window.clearTimeout(retry)
    source?.close()
    source = null
    set({ auth })
  })
  try {
    const status = await api.status()
    if (state.auth === 'expired') return
    if (state.status && state.status.workspace !== status.workspace) {
      leaveWorkspace(status.workspace)
      return
    }
    set({ ...modelState(status), auth: 'ok' })
    connect()
    refreshLists()
    refreshSnapshot()
  } catch (error) {
    if (state.auth === 'expired') return
    if (error instanceof ApiError && error.status === 401) set({ auth: 'needed' })
    else {
      set({ auth: 'ok', connection: 'reconnecting' })
      retry = window.setTimeout(start, 3000)
    }
  }
}

export async function login(token: string) {
  await api.login(token)
  await start()
}

// -- theme ---------------------------------------------------------------------------

/** Blue (dark navy), Black (dark greys), White (cool white) and Paper (neutral white); "system" follows the system's
 * light or dark setting: Blue when it is dark, Paper when it is light. Remembered per browser, as the ink is; a browser
 * where no theme was ever chosen opens in Black (public/theme.js does the same before the first paint). */
export type Theme = 'system' | 'blue' | 'black' | 'white' | 'paper'
export const INKS = [
  { id: 'blue-black', name: 'Blue-black', light: '#22306e', dark: '#a3b1ee' },
  { id: 'indigo', name: 'Indigo', light: '#2f3eb5', dark: '#97a4ff' },
  { id: 'petrol', name: 'Petrol', light: '#0e6170', dark: '#6cc7d8' },
  { id: 'forest', name: 'Forest', light: '#1f6b45', dark: '#6fcf9d' },
  { id: 'plum', name: 'Plum', light: '#5c4a82', dark: '#b6a9d9' },
  { id: 'burgundy', name: 'Burgundy', light: '#8a2433', dark: '#f191a0' },
  { id: 'sepia', name: 'Sepia', light: '#6a4a34', dark: '#d0b39a' },
  { id: 'graphite', name: 'Graphite', light: '#26272c', dark: '#e6e8f2' },
] as const
export type Ink = typeof INKS[number]['id']
const DARK = '(prefers-color-scheme: dark)'

export function readTheme(): Theme {
  try {
    const value = localStorage.getItem('square-theme')
    // Earlier versions saved 'light' (today's White) and 'dark' (Blue).
    return value === 'light' ? 'white' : value === 'dark' ? 'blue'
      : value === 'system' || value === 'blue' || value === 'black' || value === 'white' || value === 'paper' ? value : 'black'
  } catch {
    return 'black'
  }
}

export function readInk(): Ink {
  try {
    const value = localStorage.getItem('square-ink')
    // Violet and Rust were replaced (2026-12-04): too vivid, and too close to another product's orange.
    const kept = value === 'violet' ? 'plum' : value === 'rust' ? 'sepia' : value
    return INKS.find((ink) => ink.id === kept)?.id || 'blue-black'
  } catch {
    return 'blue-black'
  }
}

/** The theme shown: a choice, or the system's setting. */
export const resolvedTheme = (theme: Theme): Exclude<Theme, 'system'> =>
  theme !== 'system' ? theme : window.matchMedia?.(DARK).matches ? 'blue' : 'paper'

let followSystem: (() => void) | null = null
/** The browser's own bar (theme-color) takes the side pane's colour of the theme shown, not the system's. */
function paintBar() {
  const style = getComputedStyle(document.documentElement)
  const color = style.getPropertyValue('--paper-2').trim()
  // As the page opens, the style sheets may not have arrived yet.
  if (!color && document.readyState !== 'complete') window.addEventListener('load', paintBar, { once: true })
  if (color) document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.setAttribute('content', color))
  paintIcon(style.getPropertyValue('--brand').trim(), style.getPropertyValue('--on-brand').trim())
}

/** Another tab of this browser changed the theme or the ink: this one follows, as it does for the background, without
 * writing them back (the two changes may arrive one at a time). */
function followOtherTabs(event: StorageEvent) {
  if (event.key === 'square-theme' || event.key === 'square-ink') applyTheme(readTheme(), readInk(), false)
}

export function applyTheme(theme: Theme, ink: Ink = readInk(), save = true) {
  window.removeEventListener('storage', followOtherTabs)
  window.addEventListener('storage', followOtherTabs)
  const root = document.documentElement
  root.dataset.theme = resolvedTheme(theme)
  if (ink === 'blue-black') delete root.dataset.ink
  else root.dataset.ink = ink
  paintBar()
  const query = window.matchMedia?.(DARK)
  if (followSystem) query?.removeEventListener('change', followSystem)
  followSystem = null
  if (theme === 'system' && query) {
    followSystem = () => { root.dataset.theme = resolvedTheme('system'); paintBar() }
    query.addEventListener('change', followSystem)
  }
  if (save) try {
    localStorage.setItem('square-theme', theme)
    localStorage.setItem('square-ink', ink)
  } catch {
    /* private mode: the choice lasts for this page */
  }
}
