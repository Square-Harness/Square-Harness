// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { api, ApiError, type Chat, type LiveTurn, type OfficeOutput, type RouteMode, type TranscriptItem, type TurnButton } from '../api'
import { capacityFull, chatWork, taskById } from '../concurrency'
import { assistantResumable, routeActivity } from '../assistant'
import { cardWith, Collapse, CopyButton, ErrorNote, focusWhenShown, Loading, ModelWaitNote, newTurnMessage, Toggle, WorkProgressNote, useLoad } from '../components/common'
import { ScrollThumb } from '../components/ScrollThumb'
import { CloseIcon, EnterIcon, FileIcon, MenuIcon, PauseIcon, PlayIcon, StopIcon } from '../components/Icons'
import { EFFORTS, effortLimits, isLevel, type EffortKind } from '../effort'
import { Glyph, type Cover } from '../components/Glyph'
import { ModeMessage } from '../components/ModeMessage'
import { ModelMark, ThinkingLine } from '../components/ModelMark'
import { PaneFigure } from '../components/Figures'
import { ProjectSelector } from '../components/Projects'
import { ReasoningMenu } from '../components/ReasoningMenu'
import { ImageGallery, isImagePath, PinnedImages } from '../components/ImageAttachments'
import { callName, callPayload, typedCall, validCall, type ModeCall } from '../modeCalls'
import { ProjectHero, ProjectLists, SkillShowcase, StartHero } from './StartPage'
import { clampPanel, NOTEBOOK_BESIDE } from '../components/PanelResize'
import { workPreferences } from '../panels'
import { chatNow, keptChat } from '../chatAhead'
import { adoptChat, BELOW_OUT, ghostOut, glide, HERO_OUT, reducedMotion, rememberField, RISE, RISE_TIME, takeField, takeRise } from '../pageMotion'
import { Inline, Markdown, MathMacrosProvider, StreamingMarkdown } from '../components/Markdown'
import { proofLook, researchLook, Square, type Variant } from '../components/Square'
import { useDropTarget } from '../drop'
import { recentMessages, rememberMessage, useRecall } from '../recall'
import { loadDraft, saveDraft } from '../drafts'
import { artifactsOf, displayOf, placedArtifacts, type Artifact } from '../artifacts'
import { RunChart } from '../components/Chart'
import { literalUnderscores } from '../mathtext'
import { ago, displayPath, elapsed } from '../format'
import { MODES } from '../modes'
import { FIXED_EFFORT } from '../review'
import { WorkspaceSwitch } from '../components/Shell'
import { NotebookButton, WorkPanel } from '../components/WorkPanel'
import { FilePanel } from './FileView'
import { OfficeOutputCards } from '../components/OfficeFiles'
import { ConversationPlan, InvestigationReport, WorkingAnswer } from '../components/InvestigationReading'
import { go, goStart, href, openFile, parse, useRoute, viewHref } from '../router'
import { literatureReviewLink, literatureReviewState } from '../outputs'
import { currentThinking, getState, refreshLists, setProjectFilter, useApp, useNow, useTick } from '../store'
import { BusyNote, QUIET_TOOLS, Thinking, toolLine } from './shared'

import { activeAgent, deriveAgents, groupsOf, skillName, type AgentLane } from '../agents'
import { AgentGroup, FirstReading, ReviewOffer, SlidesAnswer, WaitingForResults } from '../components/AgentGroup'
import { DocumentActions, JobDownloads } from '../components/JobDownloads'
import { RevisionActions } from '../components/Changes'
import { AttachMenu } from '../components/FileExplorer'

type ChatMode = 'critic' | 'explore' | 'free'

/** Carry an unsent draft to the new conversation that replaces a deleted one, or a message that failed after its view
 * was left (with the error) to the next view of the same conversation or start page. */
let carriedDraft: { destination: string | null; draft: string; attachments: string[]; staged: Map<string, string>; error?: string } | null = null

/** A message whose view was left before the server answered: a view of the same conversation (or a start page) opened
 * meanwhile hears how it ended, so that it neither offers the sent text again nor loses a failed message. */
type Settled = { chat: string | null; sent: string; error?: string; attachments?: string[]; staged?: Map<string, string> }
const SETTLED = 'square-message-settled'
/** What remains of a draft once `sent` has gone: the text typed while it was being sent. */
const unsent = (now: string, sent: string) => (now.startsWith(sent) ? now.slice(sent.length).trimStart() : now)

const INTRO: Record<ChatMode, { title: string; text: string; examples: string[] }> = {
  free: {
    title: 'What are you working on?',
    text: 'Discuss a question, share a proof or attach your notes. The main agent chooses the appropriate skills and brings their results back into the conversation.',
    examples: [],
  },
  critic: {
    title: 'Continue this conversation',
    text: 'This conversation started in the former Critique mode.',
    examples: [],
  },
  explore: {
    title: 'Explore a question',
    text: 'Ask about approaches, reformulations or connections. The model labels heuristic steps and conjectures, so you can tell them from arguments.',
    examples: [
      'Which compactness arguments show that a bounded sequence in $H^1(0,1)$ has a subsequence converging in $L^2(0,1)$?',
      'How could one approach an observability inequality for the heat equation on a bounded domain?',
    ],
  },
}

// How a card names what the model started. Explore and saved Critique are both answers here;
// a literature check also answers here, with its evidence.
type Kind = 'answer' | 'check' | 'prove' | 'literature' | 'referee' | 'detailed_review' | 'typo_check' | 'quick_review' | 'explain' | 'writeup' | 'summarize'
  | 'document' | 'revise' | 'tikz' | 'python_lab' | 'sanity_check' | 'web_research'
// `cover` names the mark (components/Glyph.tsx) and its colour class.
const KINDS: Record<Kind, { noun: string; label: string; cover: Cover }> = {
  answer: { noun: 'an answer', label: 'Answer', cover: 'free' },
  check: { noun: 'a literature check', label: 'Literature Check', cover: 'check' },
  web_research: { noun: 'a web search', label: 'Web research', cover: 'web_research' },
  prove: { noun: 'a proof', label: 'Proof', cover: 'prove' },
  literature: { noun: 'a literature review', label: 'Literature Review', cover: 'literature' },
  referee: { noun: 'a review', label: 'Review', cover: 'referee' },
  detailed_review: { noun: 'a review', label: 'Review', cover: 'referee' },
  typo_check: { noun: 'a typo check', label: 'Typo', cover: 'typo' },
  quick_review: { noun: 'a proof check', label: 'Proof Check', cover: 'proof_check' },
  explain: { noun: 'an explanation', label: 'Explanation', cover: 'explain' },
  writeup: { noun: 'a write-up', label: 'Write-Up', cover: 'writeup' },
  summarize: { noun: 'a summary', label: 'Summary', cover: 'writeup' },
  document: { noun: 'a document', label: 'Document', cover: 'document' },
  revise: { noun: 'a revision', label: 'Revision', cover: 'revise' },
  tikz: { noun: 'a TikZ figure', label: 'TikZ figure', cover: 'tikz' },
  python_lab: { noun: 'a Python Lab run', label: 'Python Lab', cover: 'python_lab' },
  sanity_check: { noun: 'a numerical sanity check', label: 'Numerical Sanity Check', cover: 'sanity_check' },
}
const kindOf = (mode: RouteMode | 'critic' | 'free'): Kind => (mode === 'critic' || mode === 'explore' || mode === 'free' || mode === 'investigate' ? 'answer' : mode)
const effortKind = (mode: RouteMode): EffortKind | null =>
  mode === 'prove' ? 'proof' : mode === 'writeup' || mode === 'summarize' ? 'writeup' : mode === 'literature' ? 'literature' : ['referee', 'detailed_review', 'typo_check', 'quick_review', 'explain'].includes(mode) ? 'research' : null
// Quick reviews and explanations are pages of the Review notebook; summaries are write-ups.
// Python Lab and sanity checks answer in the conversation: they have no notebook page.
type Paged = Exclude<RouteMode, 'investigate' | 'check' | 'python_lab' | 'sanity_check' | 'document' | 'revise' | 'tikz' | 'web_research'>
const paged = (mode: RouteMode | 'critic' | 'free'): mode is Paged =>
  mode !== 'critic' && mode !== 'free' && mode !== 'investigate' && mode !== 'check' && mode !== 'python_lab' && mode !== 'sanity_check'
  && mode !== 'document' && mode !== 'revise' && mode !== 'tikz' && mode !== 'web_research'
const pageOf = (mode: Paged) => (mode === 'quick_review' || mode === 'explain' || mode === 'detailed_review' || mode === 'typo_check' ? 'referee' : mode === 'summarize' ? 'writeup' : mode)
const effortLabel = (effort?: string) => EFFORTS.find((item) => item.id === (isLevel(effort) ? effort : 'high'))!.label

export function ChatView({ mode, id, actions, onMenu }: { mode: ChatMode; id: string | null; actions?: ReactNode; onMenu?: () => void }) {
  const app = useApp()
  const route = useRoute()
  const { viewer: viewing, panel } = route
  const tick = useTick(id)
  const personalizationTick = useTick('personalization')
  // Reloaded when a turn ends too: its last save may have arrived before the turn was marked done.
  const [ended, setEnded] = useState(0)
  const { data: loaded, error } = useLoad(() => (id ? chatNow(id) : Promise.resolve(null)), [id], [tick, ended, personalizationTick].join('/'))
  // A conversation opened before (or read ahead) is drawn at once from its last copy; the request made at the same
  // time replaces it with what changed since (chatAhead.ts).
  const [kept0] = useState(() => (id ? keptChat(id) : null))
  const data = loaded ?? kept0
  // The running turn's own working time, kept across a pause and a resume (the task restarts its clock on Resume).
  // Read from the server's answer only: a kept copy may be older.
  const dataRead = useMemo(() => Date.now(), [loaded])
  const turnSeconds = loaded?.assistant_status === 'running' ? loaded.assistant_budget?.seconds.used : undefined
  // The hidden conversation of a request run in parallel is no conversation of its own: its address (a link of an
  // older page, say) opens the conversation it served.
  useEffect(() => {
    if (data?.id === id && data?.side_of) window.location.replace(href('free', data.side_of))
  }, [data?.id, data?.side_of, id])
  const agentLanes = useMemo(() => data && data.id === id ? deriveAgents(data, app.proofs || [], app.research || [], app.snapshot.queue) : [],
    [data, id, app.proofs, app.research, app.snapshot.queue])
  const work = chatWork(app.snapshot, id)
  const task = work.active?.task
  // The conversation's own Assistant turn is at work (not only a request run in parallel or a job from a card).
  const ownRunning = work.all.some((entry) => entry.task.kind === 'chat' && entry.task.target === id)
  // While a request run in parallel alone is at work: its own turn's working time, pauses left out, as read.
  const sideSeconds = task && task.kind === 'chat' && task.target !== id
    ? loaded?.agents?.find((agent) => agent.side_chat === task.target)?.side_seconds : undefined
  const ours = !!task
  // The background (Figures.tsx) works with this conversation when Thinking animations are on: as many as its agents
  // at work, 1 for the assistant alone, nothing while the turn pauses or is paused.
  const atWork = task && task.state !== 'pausing' ? Math.max(1, agentLanes.filter(activeAgent).length) : 0
  const current = work.active?.live?.chat === id ? work.active.live : null
  // Keep a finished turn on screen until the saved transcript replaces it.
  const [lingering, setLingering] = useState<LiveTurn | null>(null)
  const previous = useRef<LiveTurn | null>(null)
  useEffect(() => {
    if (!current && previous.current) { setLingering(previous.current); setEnded((n) => n + 1) }
    previous.current = current
  }, [current])
  useEffect(() => { setLingering(null) }, [data])
  const live = current || lingering
  const routing = work.routing
  const [kept] = useState(() => carriedDraft?.destination === id ? carriedDraft : null)
  useEffect(() => { if (kept === carriedDraft) carriedDraft = null }, [kept])
  // An unsent message is kept for this conversation while the tab stays open (drafts.ts).
  const [draft, setDraft] = useState(() => kept?.draft || loadDraft(id))
  useEffect(() => { saveDraft(id, draft) }, [id, draft])
  const [selectedCall, setSelectedCall] = useState<ModeCall | null>(() => mode === 'free' ? typedCall(draft, true) : null)
  const [attachments, setAttachments] = useState<string[]>(kept?.attachments || [])
  // Proposed names are display labels. Draft bytes can only be read or discarded by upload ID.
  const staged = useRef(new Map(kept?.staged))
  const inFlight = useRef(new Set<string>())
  const departed = useRef(false)
  const discardStaged = (paths: Iterable<string> = staged.current.keys()) => {
    const ids: string[] = []
    for (const path of paths) {
      const upload = staged.current.get(path)
      if (upload && !inFlight.current.has(upload)) {
        staged.current.delete(path)
        ids.push(upload)
      }
    }
    api.discardUploads(ids)
  }
  const detach = (path: string) => {
    setAttachments((items) => items.filter((item) => item !== path))
    discardStaged([path])
  }
  const leaving = useRef<number | undefined>(undefined)
  useEffect(() => {
    departed.current = false
    window.clearTimeout(leaving.current)  // a development double mount is not a departure
    const closing = () => { departed.current = true; discardStaged() }
    const pageHide = (event: PageTransitionEvent) => { if (!event.persisted) closing() }
    const renew = () => api.renewUploads([...staged.current.values()])
    const visible = () => { if (document.visibilityState === 'visible') renew() }
    const timer = window.setInterval(renew, 3600_000)
    window.addEventListener('pagehide', pageHide)
    document.addEventListener('visibilitychange', visible)
    return () => {
      window.removeEventListener('pagehide', pageHide)
      document.removeEventListener('visibilitychange', visible)
      window.clearInterval(timer)
      departed.current = true  // at once: a message still being sent must not move a view that is gone
      leaving.current = window.setTimeout(closing, 0)
    }
  }, [])
  const [deletedNotice, setDeletedNotice] = useState(kept?.destination === null && !kept.error)
  const defaultProject = app.projects?.some((project) => project.id === app.projectFilter) ? app.projectFilter : null
  const [newProject, setNewProject] = useState<string | null>(defaultProject)
  const [projectOverride, setProjectOverride] = useState<string | null | undefined>(undefined)
  const [projectSaving, setProjectSaving] = useState(false)
  useEffect(() => { setProjectOverride(undefined) }, [data?.project_id])
  const savedProject = data ? data.project_id || null : app.chats?.find((chat) => chat.id === id)?.project_id || null
  const currentProject = id ? (projectOverride !== undefined ? projectOverride : savedProject) : newProject
  useEffect(() => { if (!id && !createdChat.current) setNewProject(defaultProject) }, [defaultProject, id])
  const [sendError, setSendError] = useState(kept?.error || '')
  // A refusal because this conversation is busy (another tab sent first) clears once its turn ends.
  const [busyError, setBusyError] = useState(false)
  const [sending, setSending] = useState(false)
  const createdChat = useRef<string | null>(null)
  useEffect(() => {
    const deleted = (event: Event) => {
      // The conversation a failed first message created is gone: the next message makes a new one.
      if ((event as CustomEvent<string>).detail === createdChat.current) createdChat.current = null
      if ((event as CustomEvent<string>).detail !== id) return
      carriedDraft = { destination: null, draft, attachments, staged: new Map(staged.current) }
      staged.current.clear()  // they travel with the unsent message
      saveDraft(id, '')
      setProjectFilter(currentProject || 'all')
    }
    window.addEventListener('square-chat-deleted', deleted)
    return () => window.removeEventListener('square-chat-deleted', deleted)
  })
  useEffect(() => {
    const settled = (event: Event) => {
      const detail = (event as CustomEvent<Settled>).detail
      if (detail.chat !== id) return
      event.preventDefault()
      if (!detail.error) { setDraft((now) => unsent(now, detail.sent)); return }
      setDraft((now) => now.trim() ? now : detail.sent)
      for (const [path, upload] of detail.staged || []) staged.current.set(path, upload)
      setAttachments((items) => [...new Set([...items, ...detail.attachments || []])])
      setSendError(detail.error)
    }
    window.addEventListener(SETTLED, settled)
    return () => window.removeEventListener(SETTLED, settled)
  }, [id])
  useEffect(() => {
    const prepare = (event: Event) => {
      // Only a start page becomes the project's page; a conversation keeps its draft for when it is opened again.
      if (id) return
      if (sending) { event.preventDefault(); setSendError('Wait for the message to be sent before changing projects.'); return }
      if ((draft.trim() || attachments.length) && !window.confirm('Start a new conversation in this project? Your unsent message and attachments will be cleared.')) {
        event.preventDefault(); return
      }
      discardStaged()
      setDraft(''); setAttachments([]); setSelectedCall(null); setSendError(''); createdChat.current = null
    }
    window.addEventListener('square-new-project-chat', prepare)
    return () => window.removeEventListener('square-new-project-chat', prepare)
  }, [id, draft, attachments, sending])
  const [resuming, setResuming] = useState(false)
  const [think, setThink] = useState<boolean>(app.status?.defaults.think ?? true)
  const scroller = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLFormElement>(null)
  const column = useRef<HTMLDivElement>(null)
  // The parts this view draws itself and moves when a view arrives or leaves: the conversation's sheet, the field with
  // its buttons, the chips. The parts other components draw (the text box, the start page's) are found by their class.
  const sheet = useRef<HTMLDivElement>(null)
  const fieldBox = useRef<HTMLDivElement>(null)
  const sideButtons = useRef<HTMLDivElement>(null)
  const chipsRow = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  // When the conversation was last drawn anew, and when the reader last scrolled by hand (wheel, touch, key, pointer).
  const settling = useRef(0)
  const lastMove = useRef(0)
  const moved = () => { lastMove.current = performance.now() }
  // The first message: this view becomes the conversation (same message box), the start page gives way, the message
  // is the first bubble until the saved transcript has it, and the title fades in when it arrives.
  const [firstMessage, setFirstMessage] = useState('')
  // The field's bottom edge: the bottom of the conversation's message box stays put while the field shrinks.
  const departure = useRef<{ field: number; width: number; focused: boolean } | null>(null)
  const depart = (chatId: string, content: string) => {
    const chat = column.current
    const field = composer.current?.querySelector('.composer-field > :first-child')
    if (chat && field && !reducedMotion()) {
      const rect = field.getBoundingClientRect()
      departure.current = { field: rect.bottom, width: rect.width, focused: !!composer.current?.contains(document.activeElement) }
      ghostOut([[chat.querySelector('.start-hero'), HERO_OUT], [chat.querySelector('.start-below'), BELOW_OUT]])
    }
    adoptChat(chatId)
    setFirstMessage(content)
    // The drop target keeps its project, so an upload that finishes now still joins this message box.
    setProjectOverride(newProject)
    setSending(false)
    go(mode, chatId, undefined, undefined, parse(window.location.hash).viewer)
  }
  const wasStart = useRef(!id)
  const arrived = useRef(false)
  const fadeWhenShown = useRef(false)
  useLayoutEffect(() => {
    const before = wasStart.current
    wasStart.current = !id
    const first = !arrived.current
    arrived.current = true
    const form = composer.current
    if (!form) return
    const field = fieldBox.current
    const text = form.querySelector('.composer-field > :first-child')
    if (id && first) {
      // A conversation opened from the list, from another conversation or from a project's page: it fades in, and
      // the message box glides from where the last view left it (from a start page, the first message's movement).
      const from = takeField()
      // From another conversation (pageMotion): the messages rise in when they arrive.
      if (takeRise()) fadeWhenShown.current = true
      if (reducedMotion()) return
      const thread = scroller.current
      // Nothing to glide: the conversation fades in when its messages arrive (below), not while the pane is empty.
      if (!from || !field || !text) { fadeWhenShown.current = true; return }
      const now = text.getBoundingClientRect()
      if (!from.start && Math.abs(from.bottom - now.bottom) < 4 && Math.abs(from.width - now.width) < 4) { fadeWhenShown.current = true; return }
      if (!from.start) {
        // Between two conversations whose message boxes sit differently (a notebook open in one, Pause and Stop
        // beside one): the box still moves to its new place, but within the rise, not in the start page's long glide.
        glide(field, [{ transform: `translateY(${from.bottom - now.bottom}px)` }, { transform: 'none' }], { duration: RISE_TIME })
        glide(text, [{ marginRight: `${now.width - from.width}px` }, { marginRight: '0px' }], { duration: RISE_TIME })
        fadeWhenShown.current = true
        return
      }
      glide(field, [{ transform: `translateY(${from.bottom - now.bottom}px)` }, { transform: 'none' }])
      glide(text, [{ marginRight: `${now.width - from.width}px` }, { marginRight: '0px' }])
      if (from.start) glide(form.querySelector('textarea'), [{ minHeight: '92px' }, { minHeight: '72px' }])
      glide(sideButtons.current, [{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: 40 })
      glide(chipsRow.current, [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { duration: 260, delay: 60 })
      glide(thread, [{ opacity: 0, transform: 'translateY(60px)' }, { opacity: 1, transform: 'none' }])
      return
    }
    if (before && id) {
      // Leaving the start page: the field glides down to the bottom; the chips and Send find their new places.
      const leave = departure.current
      departure.current = null
      if (!leave || !field || !text) return
      const now = text.getBoundingClientRect()
      glide(field, [{ transform: `translateY(${leave.field - now.bottom}px)` }, { transform: 'none' }])
      glide(text, [{ marginRight: `${now.width - leave.width}px` }, { marginRight: '0px' }])
      glide(form.querySelector('textarea'), [{ minHeight: '92px' }, { minHeight: '72px' }])
      glide(sideButtons.current, [{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: 40 })
      glide(chipsRow.current, [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { duration: 260, delay: 60 })
      glide(scroller.current, [{ opacity: 0, transform: 'translateY(160px)' }, { opacity: 1, transform: 'none' }])
      if (leave.focused) form.querySelector('textarea')?.focus({ preventScroll: true })
      return
    }
    if (!id && before) {
      // A new start page in place of a conversation: the same movement, backwards.
      const from = takeField()
      if (!from || !field || !text || reducedMotion()) return
      const now = text.getBoundingClientRect()
      glide(field, [{ transform: `translateY(${from.top - now.top}px)` }, { transform: 'none' }])
      glide(text, [{ marginRight: `${now.width - from.width}px` }, { marginRight: '0px' }])
      glide(form.querySelector('textarea'), [{ minHeight: '72px' }, { minHeight: '92px' }])
      glide(chipsRow.current, [{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: 60 })
      glide(column.current?.querySelector('.start-hero'), [{ opacity: 0, transform: 'translateY(-28px)' }, { opacity: 1, transform: 'none' }])
      glide(column.current?.querySelector('.start-below'), [{ opacity: 0, transform: 'translateY(40px)' }, { opacity: 1, transform: 'none' }])
    }
  }, [id])
  // The conversation's messages are drawn: they rise into place.
  const drawn = !!id && data?.id === id
  useLayoutEffect(() => {
    if (!drawn || !fadeWhenShown.current) return
    fadeWhenShown.current = false
    if (!reducedMotion()) glide(sheet.current, RISE, { duration: RISE_TIME })
  }, [drawn])
  // A long conversation is drawn from its end: the last turns first (what the reader sees, at the bottom), the
  // earlier ones right after that first paint, without a jump (the column is held at the bottom meanwhile).
  const transcriptItems = data?.transcript
  const tail = useMemo(() => tailStart(transcriptItems || []), [transcriptItems])
  const [whole, setWhole] = useState(false)
  useEffect(() => {
    if (whole || !tail) return
    let timer = 0
    const frame = requestAnimationFrame(() => { timer = window.setTimeout(() => startTransition(() => setWhole(true)), 0) })
    return () => { cancelAnimationFrame(frame); window.clearTimeout(timer) }
  }, [whole, tail])
  const from = whole ? 0 : tail
  // A view that is replaced remembers where its field is, for the view that follows. A start page that is replaced
  // (a conversation opened from the list) gives way as it does for a first message.
  const shownId = useRef(id)
  shownId.current = id
  useLayoutEffect(() => () => {
    const start = !shownId.current
    // Not when the session has expired: the sign-in page replaces the app at once.
    if (start && !reducedMotion() && getState().auth === 'ok') {
      ghostOut([[column.current?.querySelector('.start-hero'), HERO_OUT], [column.current?.querySelector('.start-below'), BELOW_OUT]])
    }
    rememberField(composer.current?.querySelector('.composer-field > :first-child'), start)
  }, [])

  // The sidebar follows the open conversation: a project view that does not contain it returns to all conversations.
  useEffect(() => {
    if (!id || !data || data.id !== id) return
    const filter = getState().projectFilter
    if (filter !== 'all' && filter !== (data.project_id || 'all')) setProjectFilter(data.project_id || 'all')
  }, [id, data?.id, data?.project_id])
  // A new or newly opened conversation is ready for typing (not on touch screens, where it would open the keyboard).
  useEffect(() => {
    if (!window.matchMedia?.('(pointer: fine)').matches) return
    const active = document.activeElement
    if (active && active !== document.body && !active.closest('.sidebar, .composer')) return
    composer.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus({ preventScroll: true })
  }, [id])
  const sawBusy = useRef(false)
  useEffect(() => {
    if (!busyError) { sawBusy.current = false; return }
    if (work.blocked) sawBusy.current = true
    else if (sawBusy.current) { setSendError(''); setBusyError(false) }
  }, [work.blocked, busyError])

  // A project's file list attaches a file to the next message.
  useEffect(() => {
    const attach = (event: Event) => {
      const paths = (event as CustomEvent<string[]>).detail
      if (Array.isArray(paths)) setAttachments((items) => [...new Set([...items, ...paths])])
    }
    window.addEventListener('square-attach-paths', attach)
    return () => window.removeEventListener('square-attach-paths', attach)
  }, [])

  const uploading = useDropTarget('Attached to your next message', (paths, uploads) => {
    for (const upload of uploads) if (upload.upload_id) staged.current.set(upload.path, upload.upload_id)
    setAttachments((items) => [...new Set([...items, ...paths])])
  }, currentProject, true)
  useEffect(() => { if (data) setThink(data.settings.think) }, [data?.id])

  // Follow new output while the reader is at the bottom; never yank them back up.
  const liveSize = live ? live.steps.reduce((n, step) => n + (step.type === 'call' ? step.text.length + step.thinking.length : 1), 0) : 0
  useLayoutEffect(() => {
    const element = scroller.current
    if (element && pinned.current) element.scrollTop = element.scrollHeight
  }, [data, liveSize, routing, from])
  useLayoutEffect(() => { settling.current = performance.now() }, [id, drawn, from])
  // And while what is already there settles: a long message put on the page section by section from its end
  // (Markdown) grows upwards, and the reader at the bottom must stay there.
  useEffect(() => {
    const element = scroller.current, inner = sheet.current
    if (!element || !inner || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => { if (pinned.current) element.scrollTop = element.scrollHeight })
    observer.observe(inner)
    return () => observer.disconnect()
  }, [id])

  const free = mode === 'free'
  // A new conversation is the start page until its first message is sent; in a project, the project's page.
  const start = !id
  const startProject = start ? app.projects?.find((item) => item.id === currentProject) : undefined
  // A project's page named by the address waits for the list of projects; a project not in it (another folder, a
  // deleted project) leaves the plain start page and a sentence.
  const missingProject = start && !!route.project && !!app.projects && !app.projects.some((item) => item.id === route.project)
  const awaitingProject = start && !!route.project && !missingProject && currentProject !== route.project
  const hasImages = attachments.some(isImagePath)
  const paused = free && assistantResumable(data)
  // A request run in parallel whose turn is paused: Resume and Stop under the message box reach it too.
  const pausedBeside = free && agentLanes.some((lane) => lane.side_status === 'paused')
  const resumable = paused || pausedBeside
  const pausedInvestigation = paused && !!data?.investigation?.current
  // The conversation's own turn (an investigation too) is paused while other work of the conversation runs (a request
  // run in parallel resumed from its card, or still going after the turn paused by itself).
  const pausedBesideWork = paused && work.all.length > 0 && !ownRunning
  // While this conversation's own turn runs, a new Assistant message waits in the queue and starts after it.
  const thinking = currentThinking(app)
  // Several requests can be scheduled, one after the other.
  const canQueue = free && !!id && (!!work.active || work.routing)
  const queuedText = work.queued?.title || ''
  const send = async (text?: string, button?: TurnButton) => {
    // While work runs, a typed message goes to the Assistant at once (below); one with a file or a skill waits its turn.
    if (text === undefined && askable && typedQuestion) return ask()
    // While the work is pausing, a message keeps its text: nothing is scheduled behind a pause by mistake.
    if (text === undefined && free && task?.state === 'pausing') { setSendError('The work is pausing: send your message in a moment.'); return }
    const model = app.selectedModel?.id
    let raw = text ?? draft
    let imageOnlyCall: ModeCall | null = null
    if (hasImages) {
      const selected = validCall(raw, selectedCall) ? selectedCall : typedCall(raw, true)
      const body = selected ? (raw.slice(0, selected.start) + raw.slice(selected.end)).trim() : raw.trim()
      if (!body) {
        imageOnlyCall = selected
        raw = (raw.trimEnd() ? raw.trimEnd() + '\n\n' : '') + 'Please examine the attached images.'
      }
    }
    // A message that is only a mode name ("@writeup") is that call, picked from the menu or not.
    const call = validCall(raw, selectedCall) ? selectedCall : imageOnlyCall || (raw.trim().match(/^@[a-z_]+$/) ? typedCall(raw, true) : null)
    const modeCall = free && text === undefined ? callPayload(raw, call) : undefined
    const typed = modeCall ? raw : raw.trim()
    // The skill goes to the server under its engine name (@quick_review for @proof_check), which every version of the
    // server accepts at that place; it is taken out of the message there. What was typed is what is remembered.
    const content = modeCall && call && raw.slice(call.start + 1, call.end) !== call.mode
      ? raw.slice(0, call.start) + '@' + call.mode + raw.slice(call.end) : typed
    // A new message while the Assistant is paused sets that turn aside (the server says so in the conversation).
    const queue = canQueue
    if (!content.trim() || pausedInvestigation || sending || resuming || projectSaving || uploading || (work.blocked && !queue) || (hasImages && !app.status?.image_support)) return
    const submitted = new Set(attachments)
    const sent = draft
    const uploads = attachments.flatMap(path => {
      const upload = staged.current.get(path)
      return upload ? [upload] : []
    })
    inFlight.current = new Set(uploads)
    setSending(true)
    setSendError('')
    setBusyError(false)
    try {
      let chatId = id || createdChat.current
      if (!chatId) { chatId = (await api.createChat(mode, think, newProject, model)).id; createdChat.current = chatId }
      const message = { content, files: attachments, upload_ids: uploads, reasoning_effort: thinking ?? undefined, model, button }
      if (free) await api.route(chatId, message, modeCall, queue)
      else await api.send(chatId, message)
      if (text === undefined) rememberMessage(typed)
      // Text typed while the message was being sent stays. At once: a first message's view leaves the start page
      // before the draft effect runs, and takes that text to its conversation.
      saveDraft(id, !id && !departed.current ? '' : unsent(loadDraft(id), sent))
      setDraft((now) => unsent(now, sent))
      setSelectedCall(null)
      for (const path of submitted) staged.current.delete(path)
      setAttachments(items => items.filter(path => !submitted.has(path)))
      pinned.current = true
      // A view left meanwhile stays left: the start page opened since stays a start page.
      if (departed.current) window.dispatchEvent(new CustomEvent<Settled>(SETTLED, { detail: { chat: id, sent }, cancelable: true }))
      else if (!id) depart(chatId, typed)
    } catch (reason) {
      const message = (reason as Error).message
      if (departed.current) {
        // The view was left meanwhile: the message, its attachments and the error go to the next view of this
        // conversation (of a new one, for a first message); a view already open takes them at once.
        const carried = new Map([...submitted].flatMap((path): [string, string][] => {
          const upload = staged.current.get(path)
          return upload ? [[path, upload]] : []
        }))
        for (const path of carried.keys()) staged.current.delete(path)
        const detail: Settled = { chat: id, sent, error: message, attachments: [...submitted], staged: carried }
        if (window.dispatchEvent(new CustomEvent<Settled>(SETTLED, { detail, cancelable: true })))
          carriedDraft = { destination: id, draft: loadDraft(id) || sent, attachments: [...submitted], staged: carried, error: message }
      }
      setSendError(message)
      setBusyError(reason instanceof ApiError && reason.status === 409)
    } finally {
      inFlight.current.clear()
      if (departed.current) discardStaged()
      setSending(false)
    }
  }
  const submit = (event: FormEvent) => { event.preventDefault(); send() }
  // While work runs in this conversation (the Assistant's turn, or a job the user started), every typed message goes
  // to the Assistant at once (mathagent/gui/aside.py): it answers beside the work, which goes on, and proposes what is
  // new work, to run in parallel or when the work ends. One at a time; plain text: a message with a file or a skill
  // call waits for the work to end instead, as a scheduled request.
  const answering = !!data?.transcript.some((item) => item.role === 'aside' && item.pending)
  const askable = free && !!id && !!task && task.state !== 'pausing'
  const typedQuestion = !!draft.trim() && !attachments.length && !validCall(draft, selectedCall)
  const [asking, setAsking] = useState(false)
  const ask = async () => {
    if (!id || !askable || asking || !typedQuestion) return
    if (answering) { setSendError('Your previous message is still being answered.'); return }
    const sent = draft
    setAsking(true)
    setSendError('')
    try {
      await api.aside(id, sent.trim())
      rememberMessage(sent.trim())
      saveDraft(id, unsent(loadDraft(id), sent))
      setDraft((now) => unsent(now, sent))
      pinned.current = true
    } catch (reason) { setSendError((reason as Error).message) } finally { setAsking(false) }
  }
  // Start the Proof offered under a reply that says the problem is open: false when the server refused it.
  const startOffer = async (index: number) => {
    if (!id) return false
    setSendError('')
    try {
      await api.startProofOffer(id, index, { model: app.selectedModel?.id, reasoning_effort: thinking ?? undefined })
      pinned.current = true
      return true
    } catch (reason) { setSendError((reason as Error).message); return false }
  }
  // The answer given with a button under a reply that proposed new work: false when the server refused it.
  const choose = async (proposal: string, choice: 'parallel' | 'later') => {
    if (!id) return false
    setSendError('')
    try { await api.decideProposal(id, proposal, choice); pinned.current = true; return true }
    catch (reason) { setSendError((reason as Error).message); return false }
  }
  // A typed question that got no answer comes back to an empty message box, to be asked again: once, in whichever view
  // shows the conversation first (the server records it: `given_back`), after a reload or in another tab too.
  // It is claimed only while the box is empty: a box holding text keeps it, and the question waits for the next update.
  // Text typed while the claim was on its way is kept too, the question after it.
  const givingBack = useRef(new Set<string>())
  const draftNow = useRef(draft)
  draftNow.current = draft
  useEffect(() => {
    if (!id || data?.id !== id) return
    for (const item of data.transcript) {
      if (item.role !== 'aside' || item.given_back !== false || !item.question || !item.aside_id || givingBack.current.has(item.aside_id)) continue
      if (draftNow.current.trim()) break
      const question = item.question
      givingBack.current.add(item.aside_id)
      api.giveBackAside(id, item.aside_id).then(({ given }) => { if (given) setDraft((now) => now.trim() ? now + '\n\n' + question : question) }).catch(() => givingBack.current.delete(item.aside_id!))
      break  // one at a time: the next waits until this one has left the box
    }
  }, [id, data])
  const changeProject = async (project: string | null) => {
    if (sending || resuming || projectSaving || work.blocked) return
    const chatId = id || createdChat.current
    if (chatId) {
      setProjectSaving(true); setSendError('')
      try {
        await api.chatProject(chatId, project)
        if (id) setProjectOverride(project)
        refreshLists()
      } catch (reason) { setSendError((reason as Error).message); return }
      finally { setProjectSaving(false) }
    }
    // On a start page the project chosen is the page's own: the address says so (App opens it in the list).
    if (!id) { setNewProject(project); goStart(project, true) }
    else setProjectFilter(project || 'all')
  }
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (boxKeys(event)) return
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send() }
  }
  const changeThink = (value: boolean) => {
    setThink(value)
    if (id) api.chatSettings(id, { think: value }).catch((reason: Error) => setSendError(reason.message))
  }
  const resume = async () => {
    if (!id || resuming) return
    setResuming(true)
    setSendError('')
    try { await api.resumeAssistant(id) } catch (reason) { setSendError((reason as Error).message) } finally { setResuming(false) }
  }
  // Resume the conversation's own turn only, leaving the paused requests run in parallel as they are.
  const resumeOwn = async () => {
    if (!id || resuming) return
    setResuming(true)
    setSendError('')
    try { await api.resumeAssistant(id, true) } catch (reason) { setSendError((reason as Error).message) } finally { setResuming(false) }
  }
  const stopInvestigation = async () => {
    if (!id || resuming) return
    setResuming(true)
    setSendError('')
    try { await api.stopInvestigation(id, data?.investigation?.id) } catch (reason) { setSendError((reason as Error).message) } finally { setResuming(false) }
  }
  // Pause acts on every task at work in this conversation (the Assistant's turn, the requests run in parallel, the jobs
  // started from its cards), not on the leading one alone; one still waiting for a free slot has done nothing to
  // keep, and is cancelled (its card can start it again). The first refusal is reported; the others still take effect.
  const everyTask = async (act: (task: string) => Promise<unknown>) => {
    const waiting = app.snapshot.queue.filter((item) => !item.followup && item.state === 'queued' && (item.target === id || item.origin_chat === id))
    const results = await Promise.allSettled([...work.all.filter((entry) => entry.task.state !== 'pausing').map((entry) => act(entry.task.id)),
      ...waiting.map((item) => api.cancelQueued(item.id))])
    const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failed) throw failed.reason
  }
  // Stop for good, all the work of the conversation (the server stops what runs and closes what is paused: its turn
  // and the requests run in parallel). A running turn pauses and is then closed; saved work is kept.
  const stop = async () => {
    if (!id || resuming) return
    setSendError('')
    if (!task) setResuming(true)
    try { await api.stopAssistant(id) } catch (reason) { setSendError((reason as Error).message) } finally { setResuming(false) }
  }
  const transcript = data?.transcript || []
  // While paused, the last pause notice is said once, in the line under the conversation, with its time.
  const pauseNotice = paused && !ownRunning ? transcript.map((item) => item.role === 'notice' && item.content.startsWith(PAUSE_NOTICE)).lastIndexOf(true) : -1
  const pausedAt = pauseNotice >= 0 ? clock(transcript[pauseNotice].time || '') : ''
  // ↑ in an empty message box recalls what was sent: this conversation's messages, or this tab's in a new one.
  const sentHere = useMemo(() => sentMessages(data?.transcript || []), [data?.transcript])
  const recall = useRecall(sentHere.length ? sentHere : recentMessages(), draft, (text) => {
    setDraft(text)
    setSelectedCall(free ? typedCall(text, true) : null)
  })
  // Esc in the message box closes a menu only; pausing is a click on Pause.
  const boxKeys = (event: KeyboardEvent<HTMLTextAreaElement>) => recall(event)
  const lastTask = app.snapshot.task
  const taskError = lastTask?.target === id && lastTask.state === 'error' ? lastTask.error : ''
  const last = transcript.at(-1)
  const errorInChat = taskError && (last?.role === 'notice' && last.content.includes(taskError) ||
    transcript.some(item => item.role === 'route' && item.task === lastTask?.id && item.error === taskError))
  // Another conversation's work can be queued; this conversation has one active turn.
  const blocked = work.blocked
  // Only Assistant turns (the conversation's own, or a request run in parallel) are closed by Stop; a job started from
  // a card pauses and resumes from its own page.
  const stoppable = free && work.all.some((entry) => entry.task.kind === 'chat')
  // Nothing running, paused or queued: no Send button, only the Enter key at the end of the field.
  const keyed = !ours && !(resumable && (pausedInvestigation || (!draft.trim() && !hasImages))) && !(work.queued && !work.active && !work.queued.followup)
  const ready = !((blocked && !canQueue) || sending || resuming || projectSaving || !!uploading || (!draft.trim() && !hasImages) || (hasImages && !app.status?.image_support))

  const title = (data?.id === id && data?.title) || app.chats?.find((chat) => chat.id === id)?.title || ''
  // The chips: above the field in a conversation; below it on the start page, with Send at the end of the line.
  const chips = <div key="chips" className="composer-top" ref={chipsRow}>
    <WorkspaceSwitch />
    <ProjectSelector value={currentProject} onChange={(project) => { void changeProject(project) }} disabled={sending || resuming || projectSaving || work.blocked || (!!id && !data)} />
    <AttachMenu label="Attach files" disabled={sending || projectSaving || (work.blocked && !canQueue)}
      attached={attachments} onAttach={(paths) => setAttachments((items) => [...new Set([...items, ...paths])])}
      startFolder={app.projects?.find((item) => item.id === currentProject)?.folder} projectId={currentProject} />
    {!free && <Toggle label="Thinking" checked={think} onChange={changeThink} />}
    <span className="composer-top-space" />
    {thinking && <ReasoningMenu level={thinking} allowed={app.selectedModel?.reasoning_efforts} />}
    {start && <button type="submit" className="btn btn-primary composer-send composer-send-start"
      disabled={blocked || sending || projectSaving || !!uploading || (!draft.trim() && !hasImages) || (hasImages && !app.status?.image_support)}>
      {uploading ? 'Uploading…' : 'Send'}</button>}
  </div>
  // The children of the column keep their keys on both pages: the message box is one element before and after the
  // first message.
  return (
    <MathMacrosProvider definitions={data?.math_macros}>
    <div className="chat-workspace">
    <div className={'chat' + (start ? ' chat-start' : '')} ref={column}>
      {/* The start page scrolls as a whole column: its thin bar is the column's, not the inner sheet's. */}
      {start && <ScrollThumb key="start-thumb" />}
      <PaneFigure key="figure" chat={id} work={atWork} />
      <header key="title" className="chat-titlebar">
        {onMenu && <button type="button" className="icon-btn chat-menu" aria-label="Open navigation" onClick={onMenu}><MenuIcon /></button>}
        {!start && <h1 className={'chat-title' + (firstMessage ? ' chat-title-arrive' : '')} title={title}>{title && <Inline mathProse limit={200}>{title}</Inline>}</h1>}
        {!start && <StatusPill started={ours || routing ? task?.started ?? null : undefined} worked={turnSeconds ?? sideSeconds} read={dataRead}
          paused={resumable && !ours} queued={!!work.queued && !ours && !routing} />}
        <span className="chat-titlebar-space" />
        <div className="chat-actions">
          {actions}
          {data && !panel && !viewing && !route.result && <NotebookButton chat={data} />}
        </div>
      </header>
      <div key="scroll" className="chat-scroll sheet paper" ref={scroller}
        onWheel={moved} onTouchMove={moved} onPointerDown={moved} onKeyDown={moved}
        onScroll={(event) => {
          // While a conversation just drawn settles, only the reader's own scrolling takes them away from its end:
          // the browser moving the view as content arrives above (Firefox does) must not.
          const el = event.currentTarget, near = el.scrollHeight - el.scrollTop - el.clientHeight < 80, now = performance.now()
          if (near || now - settling.current > 1500 || now - lastMove.current < 400) pinned.current = near
        }}>
        <ScrollThumb key="thumb" />
        {start ? startProject ? <ProjectHero key={startProject.id} project={startProject} /> : awaitingProject ? null : <StartHero /> : <div className={'sheet-inner chat-inner' + (from ? ' chat-inner-tail' : '')} ref={sheet}>
          {error && <ErrorNote>{error}</ErrorNote>}
          {!data && !error && !firstMessage && <Loading />}
          {firstMessage && !transcript.some((item) => item.role === 'user') && !live?.user &&
            <div className="turn"><UserMessage item={{ role: 'user', content: firstMessage, time: '' }} /></div>}
          {data && !transcript.length && !live && !routing && !firstMessage && <Intro mode={mode} onPick={(text) => { setDraft(text); setSelectedCall(null) }} />}
          {id && <Transcript items={transcript} from={from} mode={mode} chatId={id} lanes={agentLanes} plan={data?.investigation}
            waiting={data?.waiting_for_results} hiddenPause={pauseNotice} running={ownRunning} office={data?.office_outputs}
            onAnswer={free && !ours && !routing && !sending && !work.blocked ? (text, button) => send(text, button) : undefined}
            onOffer={free && !ours && !routing && !sending && !work.blocked ? startOffer : undefined}
            schedule={free && !sending && !routing ? { now: !work.blocked, setsAside: paused && !pausedInvestigation, choose } : undefined} />}
          {routing && !live && (
            <div className="entry message message-model">
              <ModelMark thinking />
              <ThinkingLine word="Reading your request" since={task?.started} />
            </div>
          )}
          {live && <LiveTurnView live={live} mode={mode} investigating={!!data?.investigation?.current} agentsWorking={agentLanes.some((lane) => activeAgent(lane) && !lane.parallel)} waitingForOutput={!!task?.waiting_model_calls}
            running={current === live} started={task?.started} />}
          {free && data?.assistant_progress && !agentLanes.some((lane) => activeAgent(lane) && !lane.parallel) && <div className="entry">
            <span className="in-margin" />
            <WorkProgressNote progress={data.assistant_progress} status={data.assistant_status || ''} running={ours} />
          </div>}
          {paused && !ours && (
            <div className="entry message message-model">
              <ModelMark title={pausedInvestigation ? 'Investigation' : undefined} />
              <div>
                {/* One line: when it paused (the notice in the transcript is not repeated above) and what can be done. */}
                <p className="notice">{pausedAt ? `Paused at ${pausedAt}. ` : ''}{pausedInvestigation
                  ? (pausedAt ? 'Resume the plan or finish with a report on the evidence collected so far.' : 'The investigation is paused. Resume the plan or finish with a report on the evidence collected so far.')
                  : (pausedAt ? 'Resume its saved work, stop it for good, or send a new message to set this turn aside.' : 'The assistant is paused. Resume its saved work, stop it for good, or send a new message to set this turn aside.')}</p>
                {pausedInvestigation && <button type="button" className="btn btn-quiet btn-small" disabled={resuming || work.blocked}
                  onClick={stopInvestigation}>Stop and report</button>}
              </div>
            </div>
          )}
          {pausedBesideWork && (
            <div className="entry message message-model">
              <ModelMark />
              <div>
                {/* The Assistant's own turn is paused while a request run in parallel is at work: the buttons under the
                    message box act on that work, so the turn has its own Resume here, which resumes that turn only. */}
                <p className="notice">{pausedInvestigation
                  ? `The investigation ${pausedAt ? 'paused at ' + pausedAt : 'is paused'}; the request run in parallel goes on.`
                  : `The assistant's own turn ${pausedAt ? 'paused at ' + pausedAt : 'is paused'}; the request run in parallel goes on.`}</p>
                <button type="button" className="btn btn-quiet btn-small" disabled={resuming} onClick={resumeOwn}>
                  {pausedInvestigation ? 'Resume the investigation' : 'Resume the assistant\'s turn'}</button>
              </div>
            </div>
          )}
        </div>}
      </div>
      <form key="composer" className="composer" ref={composer} onSubmit={submit}>
        {missingProject && <p className="warning-note composer-notice" role="status">The project this address names is not in this workspace.</p>}
        {deletedNotice && !id && <p className="warning-note composer-notice" role="status">
          The conversation you had open was deleted{draft.trim() || attachments.length ? '. Your unsent message is kept here, in a new conversation.' : '.'}
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => setDeletedNotice(false)}><CloseIcon size={13} /></button>
        </p>}
        <div className="composer-box">
        {!start && chips}
        {attachments.some((path) => !isImagePath(path)) && <div key="attached" className="composer-attached" role="group" aria-label="Attached to your next message">
          {attachments.filter((path) => !isImagePath(path)).map((path) => (
            <AttachedChip key={path} path={path} size={14} upload={staged.current.get(path)}>
              <button type="button" className="chip-remove" disabled={sending} aria-label={`Remove ${displayPath(path)}`}
                onClick={() => detach(path)}><CloseIcon size={13} /></button>
            </AttachedChip>
          ))}
        </div>}
        <PinnedImages key="pinned" paths={attachments} pending={staged.current} onRemove={sending ? undefined : detach} />
        {hasImages && app.status?.image_support === false && <p key="images" className="error-note">This model cannot read images. Remove the images or use a vision-capable model.</p>}
        {/* While work runs, Enter still queues a message, but nothing is drawn for it: the field ends at Pause and Stop. */}
        <div key="field" className={'composer-field' + (!start && keyed ? ' composer-field-keyed' : '')} ref={fieldBox}>
          {free ? <ModeMessage value={draft} onChange={setDraft} call={selectedCall} onCall={setSelectedCall}
            placeholder={start ? startProject ? 'Start a conversation in this project. It reads the notes and files below.' : 'Describe what you want to do, or drag and drop files here.'
              : askable ? 'Write to the assistant: it answers now, and the work goes on.' : undefined}
            onSend={() => { send() }} onKey={boxKeys} disabled={pausedInvestigation || (blocked && !canQueue) || sending || resuming || projectSaving} /> : <textarea value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={keys}
            rows={Math.min(8, Math.max(2, draft.split('\n').length))}
            placeholder={mode === 'critic' ? 'Continue the conversation…' : 'Ask about an approach, a reformulation or a connection…'}
            aria-label="Message" />}
          {!start && keyed && <button type="submit" className={'composer-enter' + (ready ? ' composer-enter-ready' : '')} disabled={!ready}
            aria-label={uploading ? 'Uploading…' : 'Send (Enter)'} title={uploading ? 'Uploading…' : 'Send (Enter)'}>
            <EnterIcon size={18} /></button>}
          {!start && !keyed && <div className="composer-actions" ref={sideButtons}>
          {ours ? <div className="composer-actions-pair">
            <button type="button" className="btn composer-send" disabled={task?.state === 'pausing'} onClick={() => everyTask((entry) => api.pause(entry)).catch((reason: Error) => setSendError(reason.message))}
              aria-label={free ? 'Pause' : 'Stop'} title={free ? 'Pause at the next checkpoint: the work is saved and can be resumed' : undefined}>
              {task?.state === 'pausing' ? <PlayIcon size={16} /> : <PauseIcon size={16} />} <span>{task?.state === 'pausing' ? (task.killed ? 'Stopping…' : 'Pausing…') : free ? 'Pause' : 'Stop'}</span>
            </button>
            {stoppable && <StopButton disabled={work.all.every((entry) => entry.task.killed)} investigation={!!data?.investigation?.current} onClick={stop} />}
          </div> : resumable && (pausedInvestigation || (!draft.trim() && !hasImages)) ? <>
            <button type="button" className="btn btn-primary composer-send" disabled={work.blocked || resuming || sending || !!uploading} onClick={resume}>
              <PlayIcon size={16} /> {resuming ? 'Resuming…' : 'Resume'}
            </button>
            <StopButton disabled={work.blocked || resuming || sending} investigation={pausedInvestigation} onClick={stop} />
          </> : (
            <button type="button" className="btn composer-send composer-send-tall" onClick={() => api.cancelQueued(work.queued!.id).catch((reason: Error) => setSendError(reason.message))}>
              <CloseIcon size={16} /> Cancel queued turn
            </button>
          )}
          </div>}
        </div>
        {start && chips}
        </div>
        <ModelWaitNote taskId={task?.id} />
        {/* A request kept for when the work ends is a card of the conversation (agents.ts), not a line here. */}
        {work.queued && !work.queued.followup && (work.active || work.routing ? (
          <div className="queued-note" role="status">
            <span><Square variant="ready" size={12} /> Queued:
              {/* The message and its full stop stay together; one that ends its own sentence gets no second one. */}
              <span>{queuedText ? <Inline limit={90}>{queuedText}</Inline> : 'your next message'}{/[.!?…]\s*$/.test(queuedText) ? '' : '.'}</span>
              {' It starts when the current turn finishes.'}</span>
            <button type="button" className="btn btn-quiet btn-small" onClick={() => api.cancelQueued(work.queued!.id).catch((reason: Error) => setSendError(reason.message))}>
              <CloseIcon size={14} /> Cancel
            </button>
          </div>
        ) : <p className="queued-note" role="status">{work.queued.position && work.queued.position > 1 ? `Waiting for a free place: ${work.queued.position - 1} ahead of this one.` : 'Next to start, as soon as a place frees up.'} You can cancel it above.</p>)}
        {!blocked && capacityFull(app.snapshot, app.status) && <BusyNote queue />}
        <ErrorNote>{sendError || (!errorInChat && taskError)}</ErrorNote>
      </form>
      {start && (startProject ? <ProjectLists key={'below' + startProject.id} project={startProject} /> : awaitingProject ? null : <SkillShowcase key="below" paused={!!draft.trim()} />)}
    </div>
    {/* An open file is a tab of the notebook; until the conversation has loaded, the viewer stands alone. */}
    {data ? <WorkPanel key={data.id} chat={data} /> : viewing ? <FilePanel key={viewing.kind + viewing.path} target={viewing} />
      // The notebook's place is kept while the conversation is read, so that nothing changes width when it arrives.
      : id && route.panel && window.matchMedia(NOTEBOOK_BESIDE).matches ? <div className="work-panel work-panel-waiting" aria-hidden="true"
        style={{ width: clampPanel(workPreferences().width ?? 500) }} /> : null}
    </div>
    </MathMacrosProvider>
  )
}

/** Ends the turn for good, beside Pause or Resume. The square is the notebook's end mark. */
function StopButton({ disabled, investigation, onClick }: { disabled: boolean; investigation: boolean; onClick: () => void }) {
  return <button type="button" className="btn btn-delete composer-send" disabled={disabled} onClick={onClick} aria-label="Stop for good"
    title={investigation ? 'Stop the investigation for good and report on the evidence collected so far'
      : 'Stop this turn for good: it cannot be resumed. Jobs it started keep their saved work.'}>
    <StopIcon size={16} /> <span>Stop</span>
  </button>
}

/** The conversation's state in its title bar: how long its work has run, or that it is paused or queued. */
/** The turn's working time, pauses left out, goes on from the moment the conversation was read (`read`). Without it
 * (the work is not an Assistant turn), the time since the task started. */
function StatusPill({ started, worked, read, paused, queued }: { started?: number | null; worked?: number; read: number; paused: boolean; queued: boolean }) {
  const now = useNow()
  const seconds = worked !== undefined ? worked + Math.max(0, now - read) / 1000 : started ? now / 1000 - started : null
  // Each state has its square, so that the chip still says it when a narrow title bar keeps only the mark.
  if (started !== undefined) {
    const text = 'Running' + (seconds !== null ? ', ' + elapsed(seconds) : '')
    return <span className="status-pill" role="status" title={text}><Square variant="running" size={14} /><span className="status-pill-text">{text}</span></span>
  }
  if (paused) return <span className="status-pill status-pill-quiet" role="status" title="Paused"><Square variant="paused" size={14} /><span className="status-pill-text">Paused</span></span>
  if (queued) return <span className="status-pill status-pill-quiet" role="status" title="Queued"><Square variant="ready" size={14} /><span className="status-pill-text">Queued</span></span>
  return null
}

function Intro({ mode, onPick }: { mode: ChatMode; onPick: (text: string) => void }) {
  const intro = INTRO[mode]
  return (
    <div className="entry intro">
      <ModelMark />
      <div>
        <h1 className="page-title">{intro.title}</h1>
        <p className="lede">{intro.text}</p>
        {mode === 'free' && <>
          <p className="muted intro-about">See the <a href={href('about')}>About</a> page for the available skills.</p>
          <p className="muted small intro-feedback">Found an issue or have an idea? <button type="button" className="link-btn" onClick={() => window.dispatchEvent(new Event('square-feedback'))}>Send feedback</button>.</p>
        </>}
        {intro.examples.length > 0 && <div className="examples">
          {intro.examples.map((example) => (
            <button key={example} type="button" className="example" onClick={() => onPick(example)}>
              <Markdown>{example}</Markdown>
            </button>
          ))}
        </div>}
      </div>
    </div>
  )
}

type Step = { item: TranscriptItem; index: number }
type Turn = { start: number; user?: TranscriptItem; steps: Step[] }

function group(items: TranscriptItem[]): Turn[] {
  const turns: Turn[] = []
  items.forEach((item, index) => {
    if (item.role === 'user' || !turns.length) turns.push({ start: index, user: item.role === 'user' ? item : undefined, steps: item.role === 'user' ? [] : [{ item, index }] })
    else turns[turns.length - 1].steps.push({ item, index })
  })
  return turns
}

/** Where a long transcript's first drawing starts: the turn from which its end holds about TAIL_CHARS characters
 * (0, all of it, for a conversation short enough to draw at once). */
const TAIL_CHARS = 6_000
function tailStart(items: TranscriptItem[]) {
  const size = (item: TranscriptItem) => (item.content?.length || 0) + (item.thinking?.length || 0)
  const starts: number[] = []
  items.forEach((item, index) => { if (item.role === 'user' || !index) starts.push(index) })
  const turns = starts.map((start, turn) => items.slice(start, starts[turn + 1] ?? items.length).reduce((sum, item) => sum + size(item), 0))
  if (turns.reduce((sum, chars) => sum + chars, 0) <= TAIL_CHARS * 1.5) return 0
  // The last turn always; earlier ones while they fit in TAIL_CHARS.
  let chars = turns[turns.length - 1], turn = turns.length - 1
  while (turn > 0 && chars + turns[turn - 1] <= TAIL_CHARS) chars += turns[--turn]
  return turn
}

function Transcript({ items, from = 0, mode, chatId, lanes, plan, waiting, hiddenPause, running, office, onAnswer, onOffer, schedule }: {
  items: TranscriptItem[]; from?: number; mode: ChatMode; chatId: string; lanes: AgentLane[]; plan?: Chat['investigation']
  waiting?: Chat['waiting_for_results']; hiddenPause: number; running: boolean; office?: OfficeOutput[]
  /** Sends a message for the user: the answer of a button under the last reply. Absent while a turn runs. */
  onAnswer?: (text: string, button: TurnButton) => Promise<void>
  /** Starts the Proof offered under the last reply (an open problem). Absent while work runs. */
  onOffer?: (index: number) => Promise<boolean>
  /** The buttons under a reply that proposed new work: run it in parallel, or keep it for when the work ends
   * (started `now` when nothing runs any more). */
  schedule?: Schedule
}) {
  const turns = group(items)
  const officeByTurn = new Map<number, OfficeOutput[]>()
  for (const output of office || []) {
    if (output.message_index === undefined) continue
    const outputs = officeByTurn.get(output.message_index)
    if (outputs) outputs.push(output)
    else officeByTurn.set(output.message_index, [output])
  }
  const groups = groupsOf(lanes)
  const byCard = new Map<number, AgentLane[]>()
  const cardTurns = new Map<number, number>()
  turns.forEach((turn, index) => turn.steps.forEach(step => cardTurns.set(step.index, index)))
  const owners = new Map<string, number>()
  for (const lane of lanes) {
    const owner = lane.card_index == null ? undefined : cardTurns.get(lane.card_index)
    if (owner !== undefined) owners.set(lane.turn_id, owner)
  }
  const unstarted = new Map<number, AgentLane[][]>()
  const finalTurn = plan ? turns.findIndex(turn => turn.steps.some(({ item }) => item.investigation_id === plan.id)) : -1
  const planLane = plan && lanes.find(lane => owners.has(lane.turn_id) &&
    plan.tasks.some(task => task.child_id === lane.id || (!!task.job_id && task.job_id === (lane.job_id || lane.answer_id))))
  const planTurn = finalTurn >= 0 ? finalTurn : plan?.current ? (planLane && owners.get(planLane.turn_id)) ?? turns.length - 1 : -1
  for (const batch of groups) {
    const cards = batch.flatMap(lane => lane.card_index == null ? [] : [lane.card_index])
    if (cards.length) {
      for (const index of cards) byCard.set(index, index === Math.min(...cards) ? batch : [])
    } else {
      // An unstarted historical slot may have no transcript position. Always
      // retain it in Agents; only display it inside a turn of known ownership.
      // A request scheduled for when the work ends stands at the end of the conversation until it starts.
      const owner = owners.get(batch[0].turn_id) ?? (batch.some(lane => activeAgent(lane) || lane.status === 'scheduled') ? turns.length - 1 : undefined)
      if (owner !== undefined) {
        const inReport = plan && turns[owner].steps.some(({ item }) => item.investigation_id === plan.id) &&
          batch.every(lane => !activeAgent(lane) && plan.tasks.some(task => task.child_id === lane.id))
        if (inReport) continue
        const previous = unstarted.get(owner)
        if (previous) previous.push(batch)
        else unstarted.set(owner, [batch])
      }
    }
  }
  return (
    <>
      {turns.map((turn, index) => index < from ? null : (
        <div key={index} className="turn">
          {turn.user && <UserMessage item={turn.user} call={turn.steps.find(({ item }) => item.role === 'route' && !!item.reason?.startsWith(EXPLICIT_CALL))?.item} />}
          {plan && index === planTurn && <ConversationPlan key={plan.id} plan={plan} finished={finalTurn >= 0} />}
          <ModelSteps steps={turn.steps} mode={mode} chatId={chatId} groups={byCard}
            hiddenPause={hiddenPause} running={running && index === turns.length - 1} office={officeByTurn.get(turn.start)}
            onAnswer={index === turns.length - 1 ? onAnswer : undefined} onOffer={index === turns.length - 1 ? onOffer : undefined}
            schedule={schedule} />
          {unstarted.get(index)?.map(batch => <AgentGroup key={batch[0].id} lanes={batch} chatId={chatId} />)}
          {index === turns.length - 1 && <WaitingForResults tasks={waiting} />}
          {plan && index === planTurn && finalTurn < 0 && <WorkingAnswer plan={plan} chatId={chatId} />}
        </div>
      ))}
    </>
  )
}

// The route card the harness saves for a skill the person picked with @ (mode_calls.py).
const EXPLICIT_CALL = 'User explicitly selected @'

/** The messages sent in a conversation, oldest first, as they were typed: a skill picked with @ leads its message again. */
function sentMessages(transcript: TranscriptItem[]) {
  const sent: string[] = []
  transcript.forEach((item, index) => {
    // A message sent while work ran (an aside) was typed in the same box: it is recalled like the others.
    if (item.role === 'aside') { if (item.question?.trim() && sent.at(-1) !== item.question) sent.push(item.question); return }
    if (item.role !== 'user' || !item.content.trim()) return
    let call: TranscriptItem | undefined
    for (let next = index + 1; next < transcript.length && transcript[next].role !== 'user' && !call; next++) {
      if (transcript[next].role === 'route' && transcript[next].reason?.startsWith(EXPLICIT_CALL)) call = transcript[next]
    }
    const text = call?.mode && call.mode !== 'clarify' ? `@${callName(call.mode)} ${item.content}` : item.content
    if (sent.at(-1) !== text) sent.push(text)
  })
  return sent
}

function UserMessage({ item, call }: { item: TranscriptItem; call?: TranscriptItem }) {
  const files = (item.files || []).filter(path => !item.images?.length || !isImagePath(path))
  const attached = files.filter(path => item.attached_files?.includes(path))
  const available = files.filter(path => !item.attached_files?.includes(path))
  const picked = call?.mode && call.mode !== 'clarify' ? call.mode : null
  const cover = picked && picked !== 'critic' && picked !== 'free' ? KINDS[kindOf(picked)].cover : null
  return (
    <section className={'message message-user' + (item.discarded ? ' message-discarded' : '')} aria-label="Your message"
      title={item.time ? 'Sent ' + ago(item.time) : undefined} tabIndex={-1}>
      {item.content && <CopyButton className="message-user-copy" label="Copy" title="Copy your message" text={item.content} />}
      <div className="message-body bubble">
        {picked && <p className="message-call" title="You selected this skill for the message">
          {cover && <span className={`route-cover mode-${cover}`} aria-hidden="true"><Glyph mode={cover} /></span>}
          <strong>@{callName(picked)}</strong>{call?.effort && effortKind(picked as RouteMode) ? <span> · {effortLabel(call.effort)} effort</span> : null}
        </p>}
        <Markdown quiet>{literalUnderscores(item.content)}</Markdown>
        {attached.length > 0 && (
          <div className="attachments" role="group" aria-label="Attached to this message">{attached.map(path =>
            <AttachedChip key={path} path={path} />
          )}</div>
        )}
        {available.length > 0 && (
          <p className="message-sources"><span>{item.attached_files ? 'Available for this reply' : available.length === 1 ? 'Source' : 'Sources'}</span>
            {' · '}{available.map(displayPath).join(', ')}</p>
        )}
        {!!item.images?.length && <ImageGallery images={item.images} />}
      </div>
    </section>
  )
}

/** `now`: nothing runs, so the answer starts the request as the next turn; `setsAside`: that turn sets the conversation's
 * paused turn aside. */
type Schedule = { now: boolean; setsAside: boolean; choose: (proposal: string, choice: 'parallel' | 'later') => Promise<boolean> }

/** A message sent while work was running, and the reply the Assistant gave beside it
 * (mathagent/gui/aside.py). It stands where it was asked and is no part of the turn's answer. */
function AsideExchange({ item, schedule, chatId }: { item: TranscriptItem; schedule?: Schedule; chatId: string }) {
  const status = item.preset === 'status'
  const [chosen, setChosen] = useState(false)
  // A question waits with no time limit (behind long model calls on a single local GPU, say): Cancel ends it, and its
  // text comes back to the message box, as for any question that got no answer.
  const [cancelling, setCancelling] = useState(false)
  const [cancelError, setCancelError] = useState('')
  const cancel = () => {
    if (!item.aside_id) return
    setCancelling(true)
    setCancelError('')
    api.cancelAside(chatId, item.aside_id).catch((reason: Error) => { setCancelError(reason.message); setCancelling(false) })
  }
  // Every proposal not answered yet keeps its buttons, whatever was written since; each acts on its own proposal.
  const plan = item.schedule?.status === 'proposed' && item.schedule.id && item.schedule.skill ? item.schedule : null
  const choose = (choice: 'parallel' | 'later') => {
    setChosen(true)
    // Keyboard focus follows to what replaces the buttons: the request's card, or the turn it starts.
    const id = plan!.id!, find = choice === 'later' && schedule!.now ? newTurnMessage() : cardWith('proposal', id)
    void schedule!.choose(id, choice).then((done) => { if (done) focusWhenShown(find); else setChosen(false) })
  }
  const since = item.time ? new Date(item.time).getTime() / 1000 : NaN
  return (
    <>
      <section className={'message message-user message-aside' + (item.discarded ? ' message-discarded' : '')}
        aria-label="Your question during the run" title={item.time ? 'Asked ' + ago(item.time) : undefined}>
        <div className="message-body bubble">
          {status ? <p className="aside-preset">What’s going on?</p> : <Markdown quiet>{literalUnderscores(item.question || '')}</Markdown>}
        </div>
      </section>
      <div className="entry message message-model message-aside">
        <ModelMark thinking={!!item.pending} />
        <div className="message-body">
          {item.pending ? <>
              <ThinkingLine word={item.waiting_model ? 'Waiting for the model, behind the work in progress' : 'Answering while the work goes on'} since={Number.isNaN(since) ? undefined : since} />
              <div className="aside-schedule">
                <button type="button" className="btn btn-quiet btn-small" disabled={cancelling || !item.aside_id} onClick={cancel}
                  title="Stop waiting for this answer: your message comes back to the message box">Cancel</button>
              </div>
              {cancelError && <p className="error-note">{cancelError}</p>}
            </>
            : item.discarded ? <p className="notice">No answer{item.error ? `: ${item.error}` : '.'}</p>
            : <div className="step">
              <p className="aside-label">Answered during the run</p>
              <Markdown className="interim">{item.content}</Markdown>
              {plan && schedule && <div className="aside-schedule" role="group" aria-label={skillName(plan.skill!) + ': ' + plan.request}>
                {plan.parallel && !schedule.now && <button type="button" className="btn btn-small" disabled={chosen}
                  title="It starts now, as a job of its own beside the work in progress, and sees nothing of that work"
                  onClick={() => choose('parallel')}>Run in parallel</button>}
                <button type="button" className="btn btn-small" disabled={chosen}
                  title={!schedule.now ? 'It starts when the running work ends, and is given its results'
                    : schedule.setsAside ? 'It starts now, as a new turn: the assistant\'s paused turn will be set aside and cannot be resumed after this'
                    : plan.request}
                  onClick={() => choose('later')}>{schedule.now ? 'Start it now' : 'Schedule it for later'}</button>
                {/* Run in parallel starts a Proof as if called with @prove, at high effort: what that may use. */}
                {plan.parallel && !schedule.now && plan.cost && <p className="proof-offer-cost">{plan.cost}</p>}
              </div>}
              <div className="message-actions"><CopyButton label="Copy" title="Copy this answer as Markdown, with its LaTeX source" text={item.content} /></div>
              {item.cut && <span className="message-time">The answer reached its length limit.</span>}
            </div>}
        </div>
      </div>
    </>
  )
}

const OPEN_PROBLEM_CARD = 'Not started: this is a famous open problem.'
const legacyProofOffer = (item: TranscriptItem) => item.role === 'route' && item.status === 'proposed' && item.mode === 'prove'
  && !item.orchestrated && (item.reason || '').startsWith(OPEN_PROBLEM_CARD)

/** The Proof of a famous open problem, offered under the reply that says so: one button. It starts an Assistant turn
 * with Proof selected; the server takes the offer once. */
function ProofOffer({ onStart }: { onStart: () => Promise<boolean> }) {
  const [sending, setSending] = useState(false)
  // Keyboard focus then moves to the turn the button starts.
  const start = () => {
    setSending(true)
    const turn = newTurnMessage()
    void onStart().then((done) => { if (done) focusWhenShown(turn); else setSending(false) })
  }
  return <div className="aside-schedule" role="group" aria-label="Proof of an open problem">
    <button type="button" className="btn btn-small" disabled={sending} onClick={start}>Start the proof</button>
  </div>
}

/** The end of a request run in parallel, in a turn of its own: that it stopped or did not finish, with why, then that
 * turn's reply whenever there is one (a Proof out of budget still has the Assistant's summary). */
function ParallelResult({ item }: { item: TranscriptItem }) {
  const name = skillName(item.skill || '')
  const reply = item.content.trim() ? item.content : ''
  return (
    <div className="entry message message-model message-aside">
      <ModelMark />
      <div className="message-body">
        {(item.outcome !== 'finished' || !reply) && <p className="notice">{item.outcome === 'stopped' ? `The parallel ${name} was stopped before it finished.`
          : item.outcome === 'finished' ? `The parallel ${name} finished, with no reply.`
          : `The parallel ${name} did not finish${item.error ? ': ' + item.error : '.'}`}</p>}
        {reply && <div className="step">
          <p className="parallel-result-label">Result of the parallel {name}</p>
          <Markdown className="answer" mathProse>{reply}</Markdown>
          <div className="message-actions"><CopyButton label="Copy" title="Copy this answer as Markdown, with its LaTeX source" text={reply} /></div>
        </div>}
      </div>
    </div>
  )
}

const PAUSE_NOTICE = 'Assistant paused.'
const clock = (time: string) => { const date = new Date(time); return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) }

function ModelSteps({ steps, mode, chatId, groups, hiddenPause, running, office, onAnswer, onOffer, schedule }: {
  steps: Step[]; mode: ChatMode; chatId: string; groups: Map<number, AgentLane[]>; hiddenPause: number; running: boolean; office?: OfficeOutput[]
  onAnswer?: (text: string, button: TurnButton) => Promise<void>; onOffer?: (index: number) => Promise<boolean>; schedule?: Schedule
}) {
  // The last reply of a turn whose reading designed a talk, with no slides written yet, asks whether to write them.
  const routes = steps.filter(({ item }) => item.role === 'route').map(({ item }) => item)
  const designed = routes.some(item => item.talk_design && item.status === 'done') && !routes.some(item => item.mode === 'writeup')
  const lastReply = steps.filter(({ item }) => item.role === 'assistant' && !item.tool_calls?.length && !!item.content && !item.discarded).at(-1)?.index
  const out: ReactElement[] = []
  let blocks: ReactElement[] = []
  const placed = placedArtifacts(steps.map(({ item }) => item.role === 'assistant' ? item.content || '' : '').join('\n'))
  const officeCard = office?.length ? <OfficeOutputCards key="office" outputs={office} /> : null
  const officeIndex = officeCard ? steps.filter(({ item }) => item.role === 'assistant' && !item.tool_calls?.length && !item.discarded).at(-1)?.index : undefined
  // An Assistant conversation answers with one voice, whichever engine mode wrote it, except
  // a literature check, which keeps its citation mark; older critique and exploration chats
  // keep their own mark.
  let mark: ChatMode | 'check' | 'investigate' = mode
  const flush = (key: number) => {
    if (!blocks.length) return
    out.push(
      <div key={'answer' + key} className="entry message message-model">
        <ModelMark title={mark === 'investigate' ? 'Investigation' : mark === 'check' ? 'Literature Check' : mark === 'free' ? undefined : MODES[mark].label} />
        <div className="message-body">{blocks}</div>
      </div>,
    )
    blocks = []
  }
  const markFor = (item: TranscriptItem): ChatMode | 'check' | 'investigate' =>
    item.investigation_id ? 'investigate' : item.mode === 'check' ? 'check' : item.mode === 'free' ? 'free' : mode
  for (let i = 0; i < steps.length; i++) {
    const { item, index } = steps[i]
    if (item.role === 'route') {
      flush(index)
      // A job the user started (in parallel, or from its card) is drawn as the assistant's own workers are, once the
      // server lists it among the agents; a card not started yet keeps its own look, with Start.
      const batch = mode === 'free' && (item.orchestrated || item.parallel || item.agent_status) ? groups.get(index) : undefined
      // An earlier version's card offering the Proof of an open problem: offered the new way, in the last turn only.
      if (legacyProofOffer(item)) { if (onOffer) out.push(<ProofOffer key={'offer' + index} onStart={() => onOffer(index)} />) }
      else if (!batch) out.push(<RouteCard key={'route' + index} chatId={chatId} chatMode={mode} index={index} item={item} />)
      else if (batch.length) out.push(<AgentGroup key={batch[0].id} lanes={batch} chatId={chatId} />)
    } else if (item.role === 'assistant') {
      if (markFor(item) !== mark) { flush(index); mark = markFor(item) }
      const calls = item.tool_calls || []
      const results: TranscriptItem[] = []
      while (i + 1 < steps.length && steps[i + 1].item.role === 'tool' && results.length < calls.length) results.push(steps[++i].item)
      const final = !calls.length
      blocks.push(
        <div key={index} className="step">
          <Thinking text={item.thinking || ''} />
          {calls.map((call, n) => groups.size > 0 && call.function?.name === 'delegate' ? null :
            QUIET_TOOLS.has(call.function?.name || '') ? <p key={n} className="tool-step tool-line">{toolLine(call)}</p> : (
            <Collapse key={n} className="tool-step" summary={<span className="tool-line">{toolLine(call)}</span>}>
              <pre className="plain">{results[n]?.content ?? 'No result was recorded.'}</pre>
            </Collapse>
          ))}
          {item.content && (item.investigation_id ? <InvestigationReport content={item.content} chatId={chatId} synthesis={item.synthesis} covered={item.synthesis_steps} />
            : <Markdown className={final ? 'answer' : 'interim'} fromEnd>{item.content}</Markdown>)}
          {index === officeIndex && officeCard}
          {final && item.content && steps.filter(step => step.item.role === 'route' && step.item.mode === 'writeup' && step.item.job_id)
            .map(step => <ReviewOffer key={step.item.job_id} job={step.item.job_id!} />)}
          {designed && onAnswer && index === lastReply && <SlidesAnswer onYes={(label) => onAnswer(label, 'write_slides')} />}
          {item.proof_offer?.status === 'proposed' && onOffer && <ProofOffer onStart={() => onOffer(index)} />}
          {final && item.content && <div className="message-actions">
            <CopyButton label="Copy" title="Copy this answer as Markdown, with its LaTeX source" text={item.content} />
          </div>}
          {final && item.stats?.done_reason === 'length' && (
            <span className="message-time">The answer reached its length limit.</span>
          )}
        </div>,
      )
    } else if (item.role === 'aside' && item.parallel_result) {
      flush(index)
      out.push(<ParallelResult key={'aside' + index} item={item} />)
    } else if (item.role === 'aside') {
      flush(index)
      out.push(<AsideExchange key={'aside' + index} item={item} schedule={schedule} chatId={chatId} />)
    } else if (item.role === 'review') {
      blocks.push(
        <div key={index} className="review-note">
          <p className="review-label">Fresh-context review</p>
          <p className="muted small">A separate model context audited the previous answer. The review is a model judgment.</p>
          <Thinking text={item.thinking || ''} />
          <Markdown>{item.content}</Markdown>
        </div>,
      )
    } else if (item.role === 'notice') {
      // Older saved turns repeat a paused worker's card as a discarded message.
      if (item.discarded && steps.some(({ item: card }) => card.role === 'route' && card.orchestrated &&
          card.status === 'stopped' && card.error && item.content === 'Not added to the conversation: ' + card.error)) continue
      if (item.content.startsWith(PAUSE_NOTICE)) {
        // While paused, the line under the conversation says it once, with this time; afterwards this is history.
        if (index === hiddenPause) continue
        // Once the turn went on (later steps, or it runs again now), the pause is past: say it was resumed.
        // A later pause means this one was resumed in between. What happened beside the paused turn (messages answered
        // during the run, requests run in parallel and their results) is no step of it.
        const resumed = running || steps.slice(i + 1).some(({ item: next }) => next.role === 'notice' ? next.content.startsWith(PAUSE_NOTICE)
          : next.role !== 'aside' && !(next.role === 'route' && next.parallel))
        blocks.push(<p key={index} className="notice notice-history">Paused{item.time && clock(item.time) ? ` at ${clock(item.time)}` : ''}{resumed ? ', then resumed' : ''}.</p>)
        continue
      }
      blocks.push(<p key={index} className={'notice' + (item.discarded ? ' notice-discarded' : '')}>{item.content}</p>)
    } else if (item.role === 'tool') {
      blocks.push(<Collapse key={index} className="tool-step" summary={<span className="tool-line">{item.tool_name || 'tool'} result</span>}><pre className="plain">{item.content}</pre></Collapse>)
    } else if (item.role === 'experiment') {
      blocks.push(<ExperimentFigures key={index} item={item} placed={placed} />)
    }
  }
  if (officeCard && officeIndex === undefined) blocks.push(officeCard)
  flush(-1)
  return <>{out}</>
}

/** What the model started for a message, at which effort, with a way to cancel it. */
function RouteCard({ chatId, chatMode, index, item }: { chatId: string; chatMode: ChatMode; index: number; item: TranscriptItem }) {
  const app = useApp()
  const [error, setError] = useState('')
  const [acting, setActing] = useState(false)
  useEffect(() => { setError(item.error || '') }, [item.error])
  if (item.status === 'dismissed') {
    return <div className="entry route-dismissed"><span className="in-margin" /><span className="muted small">Suggestion dismissed.</span></div>
  }
  if (item.mode === 'clarify' || !item.mode) {
    return (
      <div className="entry route route-clarify">
        <ModelMark />
        <div className="route-card">
          <p className="route-title">One detail first</p>
          <Markdown className="route-question">{item.question || ''}</Markdown>
          <p className="muted small">Answer in the message box; the work starts as soon as the request is clear.</p>
        </div>
      </div>
    )
  }
  const mode = item.mode
  const kind = kindOf(mode)
  const info = mode === 'critic'
    ? { noun: 'a critique', label: 'Critique', cover: 'critic' as const }
    : item.orchestrated && mode === 'explore'
      ? { noun: 'an exploration', label: 'Exploration', cover: 'explore' as const }
      : KINDS[kind]
  const effort = kind === 'answer' || FIXED_EFFORT[mode as RouteMode] ? '' : `${effortLabel(item.effort)} effort`
  const act = async (action: () => Promise<unknown>) => {
    setActing(true)
    setError('')
    try { await action() } catch (reason) { setError((reason as Error).message) } finally { setActing(false) }
  }
  // Suggestions saved before jobs started on their own, and jobs that failed or were
  // cancelled before running, can be started (again) as the model chose them.
  const start = (activeMode: RouteMode) => act(() => {
    const effort = effortKind(activeMode)
    const limits = effort && app.status ? effortLimits(effort, app.status.defaults, !!FIXED_EFFORT[activeMode]) : undefined
    return api.startRoute(chatId, index, { model: app.selectedModel?.id, mode: activeMode, request: item.request || '', files: item.files || [], limits: limits as Record<string, number> | undefined })
  })

  const task = taskById(app.snapshot, item.task)?.task
  const { queued, running } = routeActivity(item, app.snapshot)
  const research = item.job_id ? app.research?.find(job => job.id === item.job_id) : undefined
  const review = mode === 'literature' ? literatureReviewState(research, item.outputs) : null
  const outputs = review?.outputs || research?.outputs || item.outputs
  const link = !item.job_id || !paged(mode) ? null : review
    ? literatureReviewLink(chatMode, chatId, item.job_id, review.readable)
    : { url: href(pageOf(mode), item.job_id, null, chatId), label: 'Open the ' + info.label.toLowerCase() }
  let status = ''
  let variant: Variant = 'ready'
  if (item.job_id && mode === 'prove') {
    const job = app.proofs?.find((proof) => proof.id === item.job_id)
    if (job) ({ variant, label: status } = proofLook(job.status, job.running && (!item.orchestrated || running)))
  } else if (research) {
    ({ variant, label: status } = researchLook(research.status, research.running && (!item.orchestrated || running), research.kind))
  }
  let headline: string
  if (mode === 'critic' && item.status !== 'done' && !queued && !running) { headline = 'Critique retired'; status = ''; variant = 'spent' }
  else if (item.status === 'proposed') { headline = `${info.label} suggested`; status = 'Not started'; variant = 'ready' }
  else if (item.status === 'failed') { headline = item.orchestrated ? `${info.label} did not finish` : `Could not start ${info.noun}`; variant = 'error' }
  else if (item.status === 'cancelled') { headline = `${info.label} cancelled`; status = 'Removed from the queue'; variant = 'spent' }
  else if (queued) { headline = `${info.label} queued`; status = 'Starts when a chat slot opens'; variant = 'ready' }
  else if (running && task?.state === 'pausing') { headline = `Stopping ${info.noun}`; status = 'At the next checkpoint'; variant = 'running' }
  else if (running) { headline = kind === 'answer' && !item.orchestrated ? 'Answering here' : kind === 'check' && !item.orchestrated ? 'Checking references' : `${item.job_id || item.orchestrated ? 'Running' : 'Starting'} ${info.noun}`; status = ''; variant = 'running' }
  else if (item.status === 'stopped') { headline = kind === 'answer' && !item.orchestrated ? 'The answer was stopped' : `${info.label} stopped`; status = status || 'Paused'; variant = 'paused' }
  else if (item.orchestrated && item.status === 'done') { headline = `${info.label} returned`; if (!item.job_id) { status = ''; variant = 'ready' } }
  else if (item.orchestrated) { headline = `${info.label} awaiting resume`; status = 'Paused'; variant = 'paused' }
  else if (kind === 'answer') { headline = 'Answered below'; status = ''; variant = 'complete' }
  else if (kind === 'check') { headline = 'References checked below'; status = ''; variant = 'complete' }
  else { headline = info.label }
  return (
    <><div className={'entry route route-' + (item.status || 'proposed')}>
      <span className={`in-margin speaker speaker-model mode-${info.cover}`} title={info.label}><Glyph mode={info.cover} /></span>
      <div className="route-card route-auto">
        <div className="route-line">
          <Square variant={variant} size={14} />
          <p className="route-title">{headline}</p>
          {effort && <span className="route-effort">{effort}</span>}
          {status && <span className="route-status">{status}</span>}
        </div>
        <div className="route-actions">
          {(queued || running) && (
            <button type="button" className="btn btn-small" disabled={acting || task?.state === 'pausing'}
              title={queued ? 'Take it out of the queue' : item.orchestrated ? 'Pause the assistant and its current task; their work is saved' : 'Stop at the next checkpoint; the job is kept and can be resumed from its page'}
              onClick={() => act(() => queued ? api.cancelQueued(item.task!) : item.orchestrated ? api.pause(item.task!) : api.cancelRoute(chatId, index))}>
              {item.orchestrated && running ? <PauseIcon size={14} /> : <CloseIcon size={14} />} {item.orchestrated && running ? 'Pause assistant' : 'Cancel'}
            </button>
          )}
          {item.outputs?.revision ? <RevisionActions outputs={item.outputs} />
            : item.outputs?.document ? <DocumentActions outputs={item.outputs} />
            : item.job_id && outputs && <JobDownloads job={item.job_id} outputs={outputs} lead={!queued && !running}
              partial={item.status === 'stopped' || !!research?.has_preliminary || research?.status === 'partial'} />}
          {link && <a className="btn btn-small btn-quiet" href={link.url}>{link.label}</a>}
          {mode !== 'critic' && mode !== 'free' && !item.orchestrated && ['proposed', 'failed', 'cancelled'].includes(item.status || '') && (
            <button type="button" className="btn btn-small" disabled={acting} onClick={() => start(mode)}>
              {item.status === 'proposed' ? 'Start' : 'Start again'}
            </button>
          )}
          <Collapse className="route-details" summary={(kind === 'answer' || kind === 'check') && !item.orchestrated ? 'Question as the model sees it' : `Request given to the ${info.label.toLowerCase()}`}>
            <div className="route-summary"><Inline mathProse limit={1200}>{item.request || ''}</Inline></div>
            {item.files && item.files.length > 0 && (
              <div className="attachments">{item.files.map((path) => <AttachedChip key={path} path={path} />)}</div>
            )}
            {item.missing && item.missing.length > 0 && <p className="muted small">Not found in this folder: {item.missing.join(', ')}.</p>}
            {item.reason && <p className="muted small">Why: {item.reason}</p>}
          </Collapse>
        </div>
        {item.answer_id && <SavedWorkerAnswer key={item.answer_id} chat={chatId} id={item.answer_id} />}
        {item.outcome && item.outcome !== error && !(item.status === 'stopped' && error && item.outcome.includes(error)) &&
          <p className="muted small">{item.outcome}</p>}
        <ErrorNote>{error}</ErrorNote>
      </div>
    </div>
    {research?.has_preliminary && item.job_id && <FirstReading key={item.job_id} job={item.job_id} />}</>
  )
}

function SavedWorkerAnswer({ chat, id }: { chat: string; id: string }) {
  const [result, setResult] = useState<{ answer: string; status: string } | null>(null)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const toggle = async () => {
    if (open || result) { setOpen(!open); return }
    setLoading(true)
    setError('')
    try { setResult(await api.savedChatAnswer(chat, id)); setOpen(true) }
    catch (reason) { setError((reason as Error).message) }
    finally { setLoading(false) }
  }
  return <div>
    <button type="button" className="btn btn-small btn-quiet" aria-expanded={open} disabled={loading} onClick={toggle}>
      {loading ? 'Loading…' : open ? 'Hide worker answer' : 'Read worker answer'}
    </button>
    {open && result && (result.answer ? <Markdown>{result.answer}</Markdown> :
      <p className="muted small">This worker saved no answer. Its final status was {result.status}.</p>)}
    <ErrorNote>{error}</ErrorNote>
  </div>
}

/** The files of one sandbox run, shown where the run happened, each by its MIME type. */
function ExperimentFigures({ item, placed }: { item: TranscriptItem; placed?: Set<string> }) {
  // A file the answer places in its own text is shown there, once.
  const artifacts = artifactsOf(item).filter(artifact => !placed?.has(artifact.url))
  if (!artifacts.length) return null
  const files = <div className="experiment">
    {artifacts.map((artifact) => <ArtifactView key={artifact.artifact_id} artifact={artifact} purpose={item.purpose} />)}
  </div>
  // Once the answer shows the figures it rests on, what else the runs saved (drafts, earlier attempts) is kept folded.
  return placed?.size ? <details className="work-fold experiment-rest">
    <summary>{artifacts.length === 1 ? 'Another file' : artifacts.length + ' other files'} from a run</summary>{files}
  </details> : files
}

export function ArtifactView({ artifact, purpose }: { artifact: Artifact; purpose?: string }) {
  const display = displayOf(artifact.mime_type, artifact.filename)
  if (display === 'chart') return <RunChart url={artifact.url} caption={purpose} />
  const caption = (
    <figcaption>
      {purpose ? `${purpose} · ` : ''}
      <a href={artifact.url} target="_blank" rel="noopener noreferrer">{artifact.filename}</a>
    </figcaption>
  )
  if (display === 'image') {
    return (
      <figure className="experiment-figure">
        <a href={artifact.url} target="_blank" rel="noopener noreferrer" title="Open at full size">
          <img src={artifact.url} alt={`${artifact.filename} from a sandbox run`}
            width={artifact.width ?? undefined} height={artifact.height ?? undefined} />
        </a>
        {caption}
      </figure>
    )
  }
  if (display === 'page') {
    // Untrusted HTML: its own scripts only, in an opaque origin (no allow-same-origin).
    return (
      <figure className="experiment-figure experiment-page">
        <iframe src={artifact.url} sandbox="allow-scripts" title={artifact.filename} referrerPolicy="no-referrer" />
        {caption}
      </figure>
    )
  }
  return (
    <p className="experiment-file">
      <FileIcon size={14} /> <a href={artifact.url} target="_blank" rel="noopener noreferrer">{artifact.filename}</a>
      <span className="muted small"> · {display === 'document' ? 'PDF' : artifact.mime_type}
        {artifact.bytes ? ` · ${Math.max(1, Math.round(artifact.bytes / 1024))} KB` : ''}</span>
    </p>
  )
}

/** The turn being written. While the assistant itself thinks (before its answer starts, and between its steps), its
 * logo is alive and a line says so with the time since the turn began; skills at work keep their own square. */
function LiveTurnView({ live, mode, investigating, agentsWorking, waitingForOutput, running, started }: {
  live: LiveTurn; mode: ChatMode; investigating: boolean; agentsWorking: boolean; waitingForOutput: boolean; running: boolean; started?: number | null
}) {
  const glyph = investigating ? 'investigate' : live.mode ?? mode
  const steps = agentsWorking ? live.steps.filter(step => !('progress' in step && step.progress)) : live.steps
  if (agentsWorking && !steps.length && !live.user && live.kind !== 'review') return null
  const last = steps.at(-1)
  const writing = last?.type === 'call' && !!last.text
  const thinking = running && !agentsWorking && !writing
  // The thinking line stands alone when nothing else says what is happening (no visible thoughts streaming).
  const quiet = thinking && !(last?.type === 'call' && last.thinking)
  return (
    <div className="turn turn-live">
      {live.kind === 'message' && live.user && <UserMessage item={{ role: 'user', content: live.user, time: '' }} />}
      <div className="entry message message-model">
        <ModelMark thinking={thinking} title={glyph === 'investigate' ? 'Investigation' : glyph === 'check' ? 'Literature Check' : undefined} />
        <div className="message-body">
          {live.kind === 'review' && <p className="review-label">Fresh-context review in progress</p>}
          {steps.map((step, index) => step.type === 'call' ? (!step.thinking && !step.text ? null :
            <div key={index} className="step">
              <Thinking text={step.thinking} live={!step.text} />
              {step.text && <StreamingMarkdown text={step.text} className="answer" />}
            </div>
          ) : step.type === 'tool' ? (
            // The agents block above already shows each delegated task with its own state.
            step.text.startsWith('Delegating a mathematical task') ? null :
            <p key={index} className="tool-line tool-live">{step.text}</p>
          ) : step.type === 'result' ? (
            <p key={index} className="tool-result-live">{step.text}</p>
          ) : step.type === 'experiment' ? (
            <ExperimentFigures key={index} item={step.item} />
          ) : (
            <p key={index} className="notice">{step.text}</p>
          ))}
          {quiet && <ThinkingLine word={waitingForOutput && !steps.length ? 'Waiting for the model' : 'Thinking'} since={started} />}
        </div>
      </div>
    </div>
  )
}

/** An attached file (path relative to the open folder): a double click opens it in the viewer, beside the conversation. */
function AttachedChip({ path, size = 13, upload, children }: { path: string; size?: number; upload?: string; children?: ReactNode }) {
  const { status } = useApp()
  const route = useRoute()
  const fromRoot = (status?.workspace_path ? status.workspace_path + '/' : '') + path
  const preview = upload ? api.pendingUploadUrl(upload) : viewHref(route, fromRoot)
  const downloadDraft = !!upload && /\.(docx|xlsx)$/i.test(path)
  const label = downloadDraft ? 'Download draft attachment' : 'View'
  return (
    <span className={'chip chip-viewable' + (children ? '' : ' chip-static')} title={`${path} (double-click to ${downloadDraft ? 'download' : 'view'})`}
      onDoubleClick={() => {
        if (downloadDraft) {
          const anchor = document.createElement('a')
          anchor.href = preview
          anchor.download = displayPath(path)
          anchor.click()
        } else if (upload) window.open(preview, '_blank', 'noopener,noreferrer')
        else openFile(fromRoot)
      }}>
      <FileIcon size={size} /><span>{displayPath(path)}</span>
      <a className="sr-only" href={preview} download={downloadDraft ? displayPath(path) : undefined}
        target={upload && !downloadDraft ? '_blank' : undefined} rel={upload && !downloadDraft ? 'noopener noreferrer' : undefined}>{label} {displayPath(path)}</a>
      {children}
    </span>
  )
}
