// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { createElement, startTransition, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactElement, type ReactNode } from 'react'
import { api, ApiError, isFileQuote, type AskedQuestion, type CardAnswers, type CardRunState, type RunAction, type Chat, type ConversationState, type LiveStep, type LiveTurn, type OfficeOutput, type ReplyQuote, type RouteMode, type TranscriptItem, type TurnButton } from '../api'
import { activeTasks, assistantStep, capacityFull, chatWork, commandActivity, taskById } from '../concurrency'
import { assistantResumable, routeActivity } from '../assistant'
import { Collapse, CopyButton, ErrorNote, Loading, ModelWaitNote, Toggle, WorkProgressNote, useLoad } from '../components/common'
import { ScrollThumb } from '../components/ScrollThumb'
import { CodeCard, presentation } from '../components/CodeEvents'
import { CloseIcon, EnterIcon, FileIcon, MenuIcon, PauseIcon, PlayIcon, StopIcon } from '../components/Icons'
import { EFFORTS, effortLimits, isLevel, type EffortKind } from '../effort'
import { Glyph, type Cover } from '../components/Glyph'
import { ModeMessage } from '../components/ModeMessage'
import { BlockFileChat } from '../components/BlockFile'
import { desktopTurn, QUOTE_SEND, openFileQuote, QuoteChips, QuotedPassages, ReplySelection, type DesktopTurn, type QuoteSend } from '../components/ReplyQuote'
import { adoptNewQuotes, dropNewQuotes, useDraftQuotes } from '../quoteDrafts'
import { ModelMark, ThinkingLine } from '../components/ModelMark'
import { PaneFigure } from '../components/Figures'
import { ProjectSelector } from '../components/Projects'
import { ImageGallery, isImagePath, PinnedImages } from '../components/ImageAttachments'
import { callName, callPayload, coverOf, NOTES_EXCLUDED, typedCall, validCall, type ModeCall, workerName } from '../modeCalls'
import { ProjectHero, ProjectLists, StartHero, TaskShowcase } from './StartPage'
import { agree } from '../agree'
import { giveWay } from '../whatItCanDo'
import { clampPanel, NOTEBOOK_BESIDE, useWide } from '../components/PanelResize'
import { aloneWidth, filesShown, filesWidth, madeToLink, SHOW_FILES, showConversation, workPreferences } from '../panels'
import { ConversationTicks, SendFromPage } from '../components/TickTables'
import { chatNow, keptChat } from '../chatAhead'
import { adoptChat, BELOW_OUT, ghostOut, glide, HERO_OUT, reducedMotion, rememberField, RISE, RISE_TIME, takeField, takeRise } from '../pageMotion'
import { Inline, Markdown, MathMacrosProvider, ReportJobs, StreamingMarkdown } from '../components/Markdown'
import { MemoryNotice } from '../components/Memory'
import { proofLook, researchLook, Square, type Variant } from '../components/Square'
import { WorkLine } from '../components/WorkLine'
import { useDropTarget } from '../drop'
import { recentMessages, rememberMessage, useRecall } from '../recall'
import { ASK_AGAIN, joinDraft, loadDraft, saveDraft, type AskAgain } from '../drafts'
import { hasFolder, repositoryOf, tellDrafts } from '../folder'
import { saveUnsaved, useUnsavedFiles, useUnsavedHere, type NotSaved } from '../fileDrafts'
import { artifactsOf, displayOf, placedArtifacts, type Artifact } from '../artifacts'
import { RunChart } from '../components/Chart'
import { literalUnderscores } from '../mathtext'
import { ago, displayPath, elapsed } from '../format'
import { MODES } from '../modes'
import { FIXED_EFFORT } from '../review'
import { WorkspaceSwitch } from '../components/Shell'
import { FolderBrowser } from '../components/FolderBrowser'
import { NotebookButton, WorkPanel } from '../components/WorkPanel'
import { FilePanel } from './FileView'
import { showFilesInEditor } from '../toReview'
import { OfficeOutputCards } from '../components/OfficeFiles'
import { ConversationPlan, InvestigationReport, WorkingAnswer } from '../components/InvestigationReading'
import { checkedQuotes, ReplyFolder, useUnlinked } from '../linkedFile'
import { fileTabKey, go, goStart, href, openFile, openResult, openViewer, pageKey, parse, useRoute, viewerHref, viewHref } from '../router'
import { literatureReviewLink, literatureReviewState } from '../outputs'
import { applyConversationState, conversationAction, currentThinking, getState, refreshLists, runAction, setProjectFilter, useApp, useNow, useTick, workKnown } from '../store'
import { canFold, DesktopLine, isDesktopWork, NowLine, StepLine, ThoughtLine } from './DesktopWork'
import { BusyNote, isResult, QUIET_TOOLS, savedFile, stepFound, Thinking, toolLine } from './shared'

import { activeAgent, groupsOf, type AgentLane, workerNumber } from '../agents'
import { AgentGroup, FirstReading, LaneLinks, ReviewOffer, SlidesAnswer, useLanes, WaitingForResults } from '../components/AgentGroup'
import { AskedQuestions, GivenAnswers, QuestionCard } from '../components/QuestionCard'
import { DocumentActions, JobDownloads } from '../components/JobDownloads'
import { LaterRevisions, RevisionActions } from '../components/Changes'
import { laterRevisions } from '../revisions'
import { KeepsPlace, useReadingPlace } from '../readingPlace'
import { finishedWell } from '../workProgress'
import { AttachMenu, FilesDialog } from '../components/FileExplorer'
import { UnsavedHold } from '../components/UnsavedHold'
import { LinkButton } from '../components/FolderActions'

type ChatMode = 'critic' | 'explore' | 'free'
/** A turn being written into the conversation (or just ended, until the saved transcript has it): the Task that
 * writes it, whether it is the Assistant's own reply, when it started and whether it waits for the model's output. */
type Streamed = { id: string; live: LiveTurn; own: boolean; started: number; waiting: boolean }

/** Carry an unsent draft to the new conversation that replaces a deleted one, or a message that failed after its view
 * was left (with the error) to the next view of the same conversation or start page. */
let carriedDraft: { destination: string | null; draft: string; attachments: string[]; staged: Map<string, string>; error?: string } | null = null

/** A message whose view was left before the server answered: a view of the same conversation (or a start page) opened
 * meanwhile hears how it ended, so that it neither offers the sent text again nor loses a failed message. */
type Settled = { chat: string | null; sent: string; error?: string; attachments?: string[]; staged?: Map<string, string> }
const SETTLED = 'square-message-settled'
/** A message that waits while files are unsaved: the one of the message box, or `text` with where it came from. */
type Held = { text?: string; button?: TurnButton; reply?: ReplyQuote; turn?: DesktopTurn; settle?: (sent: boolean) => void; failed: NotSaved[]
  /** Not sent after all: what the message box did not hold goes back where the user finds it. */
  back?: () => void }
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
  | 'document' | 'revise' | 'notes' | 'tikz' | 'python_lab' | 'sanity_check' | 'web_research'
// `cover` names the mark (components/Glyph.tsx) and its colour class.
const KINDS: Record<Kind, { noun: string; label: string; cover: Cover }> = {
  answer: { noun: 'an answer', label: 'Answer', cover: 'free' },
  check: { noun: 'a literature check', label: workerName('check'), cover: 'check' },
  web_research: { noun: 'a web search', label: workerName('web_research'), cover: 'web_research' },
  prove: { noun: 'a proof', label: workerName('prove'), cover: 'prove' },
  literature: { noun: 'a literature review', label: workerName('literature'), cover: 'literature' },
  referee: { noun: 'a review', label: workerName('referee'), cover: 'referee' },
  detailed_review: { noun: 'a review', label: workerName('detailed_review'), cover: 'referee' },
  typo_check: { noun: 'a typo check', label: workerName('typo_check'), cover: 'typo' },
  quick_review: { noun: 'a proof check', label: workerName('quick_review'), cover: 'proof_check' },
  explain: { noun: 'an explanation', label: workerName('explain'), cover: 'explain' },
  writeup: { noun: 'a write-up', label: workerName('writeup'), cover: 'writeup' },
  summarize: { noun: 'a summary', label: workerName('summarize'), cover: 'writeup' },
  document: { noun: 'a document', label: workerName('document'), cover: 'document' },
  revise: { noun: 'a revision', label: workerName('revise'), cover: 'revise' },
  notes: { noun: 'a change to the notes', label: workerName('notes'), cover: 'revise' },
  tikz: { noun: 'a TikZ figure', label: workerName('tikz'), cover: 'tikz' },
  python_lab: { noun: 'a Python Lab run', label: workerName('python_lab'), cover: 'python_lab' },
  sanity_check: { noun: 'a numerical check', label: workerName('sanity_check'), cover: 'sanity_check' },
}
const kindOf = (mode: RouteMode | 'critic' | 'free'): Kind => (mode === 'critic' || mode === 'explore' || mode === 'free' || mode === 'investigate' ? 'answer' : mode)
const effortKind = (mode: RouteMode): EffortKind | null =>
  mode === 'prove' ? 'proof' : mode === 'writeup' || mode === 'summarize' ? 'writeup' : mode === 'literature' ? 'literature' : ['referee', 'detailed_review', 'typo_check', 'quick_review', 'explain'].includes(mode) ? 'research' : null
// Quick reviews and explanations are pages of the Review notebook; summaries are write-ups.
// Python Lab and sanity checks answer in the conversation: they have no notebook page.
type Paged = Exclude<RouteMode, 'investigate' | 'check' | 'python_lab' | 'sanity_check' | 'document' | 'revise' | 'notes' | 'tikz' | 'web_research'>
const paged = (mode: RouteMode | 'critic' | 'free'): mode is Paged =>
  mode !== 'critic' && mode !== 'free' && mode !== 'investigate' && mode !== 'check' && mode !== 'python_lab' && mode !== 'sanity_check'
  && mode !== 'document' && mode !== 'revise' && mode !== 'notes' && mode !== 'tikz' && mode !== 'web_research'
const pageOf = (mode: Paged) => (mode === 'quick_review' || mode === 'explain' || mode === 'detailed_review' || mode === 'typo_check' ? 'referee' : mode === 'summarize' ? 'writeup' : mode)
const effortLabel = (effort?: string) => EFFORTS.find((item) => item.id === (isLevel(effort) ? effort : 'high'))!.label
/** A skill's name on a card's line ("Starts after the Proof (running)"). */
const skillLabel = (skill?: string | null) => skill ? workerName(skill) : 'work'
const RUN_BUTTONS: Record<RunAction, { label: string; title: string }> = {
  start: { label: 'Start now', title: 'Start this work now' },
  start_after: { label: 'Start after the current work', title: 'Start it once the work under way has ended' },
  dismiss: { label: 'Dismiss', title: 'Do not start it' },
  run_now: { label: 'Run now', title: 'Start it now, without waiting any longer' },
  cancel: { label: 'Cancel', title: 'Do not start it' },
}
const APPROVAL_BUTTONS = {
  ...RUN_BUTTONS,
  start: { label: 'Approve', title: 'Allow this work once its prerequisites are ready' },
  start_after: { label: 'Approve and wait for other work', title: 'Also wait for independent work to finish' },
}

/** The last passage quoted with a comment: with nothing typed in the message box, it is the message. */
const lastCommented = (quotes: ReplyQuote[]) => quotes.reduce((last, { comment }, at) => comment ? at : last, -1)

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
  // Revise cards whose file was written again later: only the latest change keeps its versions (revisions.prune).
  const later = useMemo(() => laterRevisions(data?.transcript), [data?.transcript])
  const agentLanes = useLanes(data && data.id === id ? data : null)
  const work = chatWork(app.snapshot, id)
  const task = work.active?.task
  const ours = !!task
  // An Assistant conversation's own reply (its step), told apart from its jobs: whatever they do, the reply being
  // written shows what it shows with no job (its moving logo, its thinking line and time, its thoughts and tools).
  const own = mode === 'free' ? assistantStep(app.snapshot, id) : undefined
  // The background (Figures.tsx) works with this conversation when Thinking animations are on: as many as its agents
  // at work, 1 for the assistant alone (its reply counts besides its jobs), nothing while the work pauses or is paused.
  const agentsAtWork = agentLanes.filter(activeAgent).length
  const atWork = mode === 'free' ? (own && own.task.state !== 'pausing' ? 1 : 0) + agentsAtWork || (task && task.state !== 'pausing' ? 1 : 0)
    : task && task.state !== 'pausing' ? Math.max(1, agentsAtWork) : 0
  // The turns written into this conversation now: an Explore turn; in an Assistant conversation its reply and any job
  // that writes here (a Literature Check or Explore card, an investigation).
  const streaming: Streamed[] = (mode === 'free' ? activeTasks(app.snapshot).filter((entry) => entry.live?.chat === id)
    : work.active?.live?.chat === id ? [work.active] : [])
    .map((entry) => ({ id: entry.task.id, live: entry.live!, own: !!own && entry.task.id === own.task.id, started: entry.task.started,
      waiting: !!entry.task.waiting_model_calls }))
  // Keep a finished turn on screen until the saved transcript replaces it, from the very drawing in which it ends: a
  // page that lost it for an instant would lose the reader's place.
  const [lingering, setLingering] = useState<Streamed[]>([])
  const previous = useRef<Streamed[]>([])
  const justEnded = previous.current.filter((turn) => !streaming.some((now) => now.id === turn.id))
  useEffect(() => {
    const ended = justEnded
    previous.current = streaming
    if (!ended.length) return
    setLingering((kept) => [...kept.filter((turn) => !ended.some((gone) => gone.id === turn.id)), ...ended])
    setEnded((n) => n + 1)
  })
  useEffect(() => { setLingering([]) }, [data])
  // A save can arrive before the task ends or before the effect above clears its last frame. Hand off in this
  // render, by task: a later step of the same chain, or another worker, can still be writing.
  const savedStreams = useMemo(() => new Set(data?.transcript.map((item) => item.stream_task)), [data?.transcript])
  // A turn that just ended stays above the ones still written; the reply comes after a job's.
  const lives = [...lingering.filter((turn) => ![...justEnded, ...streaming].some((now) => now.id === turn.id)), ...justEnded].map((turn) => ({ ...turn, running: false }))
    .concat(streaming.map((turn) => ({ ...turn, running: true })))
    .filter((turn) => !savedStreams.has(turn.id)).sort((a, b) => Number(a.own) - Number(b.own))
  // What a reply that is paused, waits for a command or ended without an answer did so far. One being written has its live turn.
  const unsaved = (chain: string) => lives.some(({ live }) => live.chain === chain) ? undefined : data?.unsaved_replies?.[chain] || []
  const routing = work.routing
  const [kept] = useState(() => carriedDraft?.destination === id ? carriedDraft : null)
  useEffect(() => { if (kept === carriedDraft) carriedDraft = null }, [kept])
  // An unsent message is kept for this conversation while the tab stays open (drafts.ts).
  const [draft, setDraft] = useState(() => kept?.draft || loadDraft(id))
  useEffect(() => { saveDraft(id, draft) }, [id, draft])
  const [selectedCall, setSelectedCall] = useState<ModeCall | null>(() => mode === 'free' ? typedCall(draft, true) : null)
  const [attachments, setAttachments] = useState<string[]>(kept?.attachments || [])
  // Passages of replies, and of files in the viewer beside the conversation, quoted in the next message (Reply,
  // components/ReplyQuote.tsx, FileQuote.tsx), shared with the viewer (quoteDrafts.ts); the quote whose chip was
  // clicked, edited in the Reply bubble (an edit ends when its quote leaves the box).
  const { quotes, setQuotes, editing, setEditing } = useDraftQuotes(id ?? null)
  const endEdit = useCallback(() => setEditing(null), [setEditing])
  // A start page left (another conversation opened, or this one created by its first message) drops what was quoted
  // beside it and not sent (quoteDrafts.ts).
  useEffect(() => { if (!id) return dropNewQuotes }, [id])
  /** A chip clicked: its quote is edited, in the conversation or in its file (opened in the viewer for that). */
  const editQuote = (quote: ReplyQuote) => {
    setEditing(quote)
    if (isFileQuote(quote)) openFileQuote(quote)
  }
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
      const clear = () => {
        discardStaged()
        setDraft(''); setAttachments([]); setSelectedCall(null); setSendError(''); createdChat.current = null
      }
      if (!draft.trim() && !attachments.length) { clear(); return }
      event.preventDefault()
      agree({ text: 'Start a new conversation in this project? Your unsent message and attachments will be cleared.', yes: 'Clear and start' },
        () => { clear(); (event as CustomEvent<() => void>).detail() })
    }
    window.addEventListener('square-new-project-chat', prepare)
    return () => window.removeEventListener('square-new-project-chat', prepare)
  }, [id, draft, attachments, sending])
  const [resuming, setResuming] = useState(false)
  // The conversation control being sent (Pause, Resume or Stop beside an Assistant conversation's box).
  const [acting, setActing] = useState<'pause' | 'resume' | 'stop' | null>(null)
  const [think, setThink] = useState<boolean>(app.status?.defaults.think ?? true)
  const scroller = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLFormElement>(null)
  const toMessageBox = () => composer.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus({ preventScroll: true })
  const column = useRef<HTMLDivElement>(null)
  // The parts this view draws itself and moves when a view arrives or leaves: the conversation's sheet, the field with
  // its buttons, the chips. The parts other components draw (the text box, the start page's) are found by their class.
  const sheet = useRef<HTMLDivElement>(null)
  const fieldBox = useRef<HTMLDivElement>(null)
  const sideButtons = useRef<HTMLDivElement>(null)
  const chipsRow = useRef<HTMLDivElement>(null)
  const { left, pinned, settling, moved, clicked, hold: holdPlace, open: openAt, follow, scrolled, inside, pageKeys } = useReadingPlace(id, data?.id === id ? data?.transcript.length ?? 0 : 0, scroller, sheet)
  // The first message: this view becomes the conversation (same message box), the start page gives way, the message
  // is the first bubble until the saved transcript has it, and the title fades in when it arrives.
  const [firstMessage, setFirstMessage] = useState('')
  // The field's bottom edge: the bottom of the conversation's message box stays put while the field shrinks.
  const departure = useRef<{ field: number; width: number; focused: boolean } | null>(null)
  const depart = (chatId: string, content: string) => {
    const chat = column.current
    const field = composer.current?.querySelector('.composer-field > :first-child')
    if (content && chat && field && !reducedMotion()) {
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
  // A long conversation is drawn from its end: the last turns first (what the reader sees), the earlier ones right
  // after that first paint, without a jump (the view is held in place meanwhile).
  const transcriptItems = data?.transcript
  const tail = useMemo(() => tailStart(transcriptItems || []), [transcriptItems])
  const [whole, setWhole] = useState(false)
  useEffect(() => {
    if (whole || !drawn) return
    // All of it is on the page already: it stays, however long the conversation grows.
    if (!tail) { setWhole(true); return }
    let timer = 0
    const frame = requestAnimationFrame(() => { timer = window.setTimeout(() => startTransition(() => setWhole(true)), 0) })
    return () => { cancelAnimationFrame(frame); window.clearTimeout(timer) }
  }, [whole, tail, drawn])
  const from = whole || left && left.turn < tail ? 0 : tail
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

  // The conversation of Markdown notes opens with its notes beside it, once: closed, they stay closed while it is open.
  const wide = useWide()
  const notesShown = useRef(false)
  const notesPath = data?.notes && app.status ? (app.status.workspace_path ? app.status.workspace_path + '/' : '') + data.notes.path : null
  useEffect(() => {
    if (!id || !data || data.id !== id || !notesPath || notesShown.current) return
    notesShown.current = true
    const route = parse(window.location.hash)
    if (wide && !route.viewer && !route.result && !route.panel) openViewer({ kind: 'file', path: notesPath }, { replace: true })
  }, [id, data?.id, notesPath, wide])
  // The sidebar follows the open conversation: it opens the conversation's project (its conversations are listed only
  // there), or returns to all conversations from a project that does not contain it.
  useEffect(() => {
    if (!id || !data || data.id !== id) return
    if (getState().projectFilter !== (data.project_id || 'all')) setProjectFilter(data.project_id || 'all')
  }, [id, data?.id, data?.project_id])
  // A new or newly opened conversation is ready for typing (not on touch screens, where it would open the keyboard).
  useEffect(() => {
    if (!window.matchMedia?.('(pointer: fine)').matches) return
    const active = document.activeElement
    if (active && active !== document.body && !active.closest('.sidebar, .composer')) return
    toMessageBox()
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
  // The chat fetch brings the conversation's page state (its controls and version) along.
  useEffect(() => { if (data?.id === id) applyConversationState(data?.conversation_state) }, [data, id])
  const conversation = id && mode === 'free' ? app.conversationStates[id] || (data?.id === id ? data.conversation_state : undefined) : undefined

  const liveSize = lives.reduce((sum, { live }) => sum + live.steps.reduce((n, step) => n + (step.type === 'call' ? step.text.length + step.thinking.length + (step.done?.length ?? 0) : 1), 0), 0)
  const free = mode === 'free'
  const paused = free && assistantResumable(data)
  // Whether it is at rest: nothing at work, paused or asked in it, and it has an answer. Decided when the conversation is
  // first drawn, then once more when the server has said what is in it and what is at work: the first drawing may be
  // of a copy read before its answer was written.
  const atRest = useRef(false)
  const openedFrom = useRef('')
  const source = !drawn ? '' : loaded && workKnown(app) ? 'server' : 'copy'
  if (source !== openedFrom.current && openedFrom.current !== 'server') {
    openedFrom.current = source
    atRest.current = drawn && !atWork && !paused && !routing && openCard(data.transcript) === undefined
      && !!data.transcript.length && data.transcript.at(-1)!.role !== 'user'
  }
  useLayoutEffect(() => { if (drawn) openAt(atRest.current, data.transcript.length) }, [openedFrom.current])
  // Follow new output while the reader is at the bottom; never yank them back up.
  useLayoutEffect(follow, [data, liveSize, routing, from])
  useLayoutEffect(() => { settling.current = performance.now() }, [id, drawn, from, openedFrom.current])
  // And while what is already there settles: a long message is put on the page section by section (Markdown), what is
  // under the view (the message box, a panel) takes more room or less, and the reader must stay where they are.
  useEffect(() => {
    const el = scroller.current, inner = sheet.current
    if (!el || !inner || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(holdPlace)
    observer.observe(inner)
    observer.observe(el)
    return () => observer.disconnect()
  }, [id])

  // A new conversation is the start page until its first message is sent; in a project, the project's page.
  const start = !id
  const startProject = start ? app.projects?.find((item) => item.id === currentProject) : undefined
  // A project's page named by the address waits for the list of projects; a project not in it (another folder, a
  // deleted project) leaves the plain start page and a sentence.
  const missingProject = start && !!route.project && !!app.projects && !app.projects.some((item) => item.id === route.project)
  const awaitingProject = start && !!route.project && !missingProject && currentProject !== route.project
  const hasImages = attachments.some(isImagePath)
  const pausedInvestigation = paused && !!data?.investigation?.current
  const thinking = currentThinking(app)
  // An Assistant conversation's box is never blocked by work: a message is saved at once and read by the
  // conversation's next step. Another conversation (Explore) waits for its turn to end.
  const workBlocks = !free && work.blocked
  const step = free ? conversation?.step : undefined
  // What the conversation's controls can do now (its page state), and what is being paused or stopped: the reply
  // (its step's Task says whether it was stopped) and the runs.
  const controls = conversation?.controls
  const stepPausing = step?.status === 'pausing'
  const pausingAll = stepPausing && !own?.task.killed || !!conversation?.runs.some((run) => run.state === 'pausing' && !run.stop_requested)
  const stoppingAll = stepPausing && !!own?.task.killed || !!conversation?.runs.some((run) => run.state === 'pausing' && run.stop_requested)
  /** Sends what the user gave on the open card of questions (QuestionCard): it is the whole message. Resolves to an
   * error to show on the card, or to null once the message is saved. `saving`: files saved first, by the same click. */
  const answerCard = async (answers: CardAnswers, saving?: Promise<NotSaved[]>) => {
    if (!id) return 'This conversation is not saved yet.'
    try {
      const settings = { model: app.selectedModel?.id, reasoning_effort: thinking ?? undefined }
      const native = window as Window & {
        squareDesktopAnswer?: (chat: string, answer: object) => Promise<string | undefined>
        squareCodePending?: (answering: boolean) => string
      }
      const waits = native.squareCodePending?.(true)
      if (waits) {
        const missed = await saving
        return missed?.length ? missed : waits
      }
      const receipt = await native.squareDesktopAnswer?.(id, { answers, ...settings }).catch(() => undefined)
      const missed = await saving
      if (missed?.length) return missed
      await api.answer(id, answers, settings, receipt)
      pinned.current = true
      return null
    } catch (reason) {
      return (reason as Error).message
    }
  }
  // The Assistant reads files on disk. While files of the workspace, or of the folder linked to this conversation, have
  // unsaved text, a message waits for the user to save them or to send it as it is (UnsavedHold). Every message goes through `send`. One already
  // queued does not wait again, and Resume or a proposed run sends no message.
  const unsavedHere = useUnsavedHere(free ? id : undefined)
  // The file on screen is in a repository inside the linked folder: the Assistant cannot see it (desktop app).
  const besideFolder = free && route.viewer?.kind === 'folder' ? route.viewer : null
  const unseen = useUnlinked(besideFolder) === 'repository' && besideFolder
  const [linkError, setLinkError] = useState('')
  useEffect(() => { setLinkError('') }, [unseen && unseen.path])
  const [held, setHeld] = useState<Held | null>(null)
  const heldNow = useRef<Held | null>(null)
  const hold = (next: Held | null) => {
    // The choice is in the message box: the notebook gives way when it covers it.
    if (next?.settle && !heldNow.current && id) showConversation(id)
    heldNow.current = next; setHeld(next)
  }
  /** Nothing is sent. */
  const release = () => {
    const now = heldNow.current
    hold(null)
    now?.back?.()
  }
  useLayoutEffect(() => () => release(), [id])
  const anyUnsaved = useUnsavedFiles().some((key) => key.startsWith('folder:'))
  useEffect(() => {
    if (!anyUnsaved || !id || !hasFolder()) return
    // Another folder may be linked now: any answer of the desktop app says which (linkedRevision).
    tellDrafts()
    window.addEventListener('square-command-changed', tellDrafts)
    return () => window.removeEventListener('square-command-changed', tellDrafts)
  }, [anyUnsaved, id])
  /** The user's choice, in their click. */
  const sendHeld = async (save: boolean) => {
    const now = heldNow.current
    if (!now || !sendable) return
    const sent = await send(now.text, now.button, now.reply, save ? unsavedHere : [], now.turn)
    if (sent === null || heldNow.current !== now) return  // still held
    hold(null)
    now.settle?.(sent)
  }
  /** Sends the message box, or `text` for the user (a button's answer; with `reply`, the reply typed under a passage
   * of a reply, sent with that passage). `save`: the user has seen that files are unsaved, and wants these saved first.
   * Null when nothing was sent because one was not. */
  const send = async (text?: string, button?: TurnButton, reply?: ReplyQuote, save?: string[], turn?: DesktopTurn): Promise<boolean | null> => {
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
    // Passages quoted with Reply go with a message typed in the box or under a passage. With nothing typed, the last
    // comment is the message (and is no longer repeated beside its passage).
    const sentQuotes = free && (text === undefined || reply) ? quotes : []
    let quoted = reply ? [...sentQuotes, reply] : sentQuotes, body = content
    if (quoted.length && !body.trim()) {
      const at = lastCommented(quoted)
      if (at >= 0) { body = quoted[at].comment; quoted = quoted.map((quote, index) => index === at ? { ...quote, comment: '' } : quote) }
    }
    // Resolves to whether the message was sent: a button that sends for the user keeps what it holds otherwise.
    if (!body.trim() || sending || resuming || projectSaving || uploading || workBlocks || (hasImages && !app.status?.image_support)) return false
    if (!save && unsavedHere.length) {
      release()
      if (text === undefined) { hold({ failed: [] }); return false }
      return new Promise<boolean>((settle) => hold({ text, button, reply, turn, settle, failed: [], back: () => {
        if (reply) setQuotes((now) => [...now, { ...reply, comment: text }])
        settle(false)
      } }))
    }
    // A message written for the user by a button (text given, no reply) leaves what is typed in the box and its attachments.
    const fromBox = text === undefined
    // Capture only direct composer submissions while the trusted event is still active.
    // The launcher signs one submission before the server can start its first tool call.
    const native = window as Window & {
      squareCodePending?: () => string
      squareCodeSent?: (receipt: string) => void
    }
    const code = free && native.squareCodePending?.()
    const registerTurn = free && !modeCall ? fromBox ? desktopTurn(body) : turn : undefined
    const saving = save?.length ? saveUnsaved(save) : undefined  // in the click too
    const submitted = new Set(fromBox || reply ? attachments : [])
    // A reply typed under a passage takes the box's quotes and attachments with it, but leaves the text typed there.
    const sent = fromBox ? draft : ''
    const uploads = [...submitted].flatMap(path => {
      const upload = staged.current.get(path)
      return upload ? [upload] : []
    })
    inFlight.current = new Set(uploads)
    setSending(true)
    setSendError('')
    setBusyError(false)
    let delivered = false
    try {
      const missed = await saving
      if (missed?.length) {
        if (heldNow.current) hold({ ...heldNow.current, failed: missed })
        return null
      }
      if (code && !registerTurn) throw new Error(code)
      let chatId = id || createdChat.current
      if (!chatId) { chatId = (await api.createChat(mode, think, newProject, model)).id; createdChat.current = chatId }
      // A file quoted (Reply in the viewer) goes with the message too, as an attachment, when it is in the open folder.
      // (The open folder is the interface root when its path is empty.)
      const passages = await checkedQuotes(quoted)
      const folder = app.status?.workspace_path, prefix = folder ? folder + '/' : ''
      const quotedFiles = quoted.flatMap((quote) => isFileQuote(quote) && quote.folder === undefined && folder != null && quote.file.startsWith(prefix)
        ? [quote.file.slice(prefix.length)] : [])
      const message = { content: body, files: [...new Set([...submitted, ...quotedFiles])], upload_ids: uploads, reasoning_effort: thinking ?? undefined, model, button,
        ...(quotedFiles.length ? { quote_only: quotedFiles.filter(path => !submitted.has(path)) } : {}),
        ...(quoted.length ? { quotes: passages } : {}) }
      if (free) {
        // An unavailable launcher falls back to manual review. Send the message only once.
        const submission = registerTurn ? await registerTurn(chatId, message).catch(() => undefined) : undefined
        if (code && (!submission || !('desktop_inspection' in message))) {
          throw new Error('The focus chosen for this message could not be checked. Choose it again from the folder, then send again.')
        }
        await api.route(chatId, message, modeCall, submission)
        if (code && submission) native.squareCodeSent?.(submission)
      } else await api.send(chatId, message)
      if ((text === undefined || reply) && typed.trim()) rememberMessage(typed)
      if (sentQuotes.length) setQuotes((now) => now.filter((quote) => !sentQuotes.includes(quote)))
      // Text typed while the message was being sent stays. At once: a first message's view leaves the start page
      // before the draft effect runs, and takes that text to its conversation.
      saveDraft(id, !id && !departed.current ? '' : unsent(loadDraft(id), sent))
      setDraft((now) => unsent(now, sent))
      // The skill selected in the box belongs to the text typed there: it leaves with that text, and stays with a
      // draft that a button's message left in the box.
      if (fromBox) setSelectedCall(null)
      for (const path of submitted) staged.current.delete(path)
      setAttachments(items => items.filter(path => !submitted.has(path)))
      pinned.current = true
      // A view left meanwhile stays left: the start page opened since stays a start page.
      if (departed.current) window.dispatchEvent(new CustomEvent<Settled>(SETTLED, { detail: { chat: id, sent }, cancelable: true }))
      else if (!id) depart(chatId, typed)
      delivered = true
    } catch (reason) {
      const message = (reason as Error).message
      // A reply typed under a passage is kept, as a quote with its comment, in the message box.
      if (reply) setQuotes((now) => [...now, { ...reply, comment: text || '' }])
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
    return delivered
  }
  const submit = (event: FormEvent) => { event.preventDefault(); send() }
  const [browser, setBrowser] = useState<'files' | 'workspace' | null>(null)
  // A checkout belongs to a real conversation, never to the shared start page.
  // Adopt the new chat without sending, clearing the draft or moving uploads.
  const prepareFolder = async (event: CustomEvent<(chat: string) => void>) => {
    if (id || sending || resuming || projectSaving || uploading || workBlocks || !commands) return
    setSending(true)
    setSendError('')
    try {
      const target = createdChat.current || (await api.createChat(mode, think, newProject, app.selectedModel?.id)).id
      if (departed.current) return
      createdChat.current = target
      adoptNewQuotes(target)
      saveDraft(null, '')
      madeToLink.add(target)
      event.detail(target)
      depart(target, '')
    } catch (reason) { setSendError((reason as Error).message) }
    finally { setSending(false) }
  }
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
  // The replies that have not ended, and the paused one that cannot be resumed, because it has read the linked folder.
  const openChains = data?.conversation_state?.chains
  const again = paused ? openChains?.find((chain) => chain.private) : undefined
  // The message a reply answers can go back in the box, when it is empty, to be sent again: its words, files and passages.
  // The answers to a card of questions go back on the card, which is open again (Transcript), not here.
  // Stop and Resume may finish after another draft was started, sent or cleared.
  // Invalidate the whole restore together on any edit or when leaving the conversation.
  const draftVersion = useRef(0)
  useLayoutEffect(() => () => { draftVersion.current++ }, [id, draft, selectedCall, attachments, quotes, uploading, sending])
  const boxEmpty = !draft.trim() && !attachments.length && !quotes.length && !uploading && !sending
  const messageOf = (chain: string) => !boxEmpty ? -1
    : transcript.findIndex((item) => item.role === 'user' && !item.starts && !item.answers && item.chain === chain)
  const putBack = (chain: string) => {
    const at = messageOf(chain)
    if (at < 0) return
    const item = transcript[at], text = asTyped(transcript, at)
    setDraft(text)
    setSelectedCall(free ? typedCall(text, true) : null)
    setAttachments((item.attached_files || []).filter((path) => !item.quote_only?.includes(path)))
    setQuotes(item.quotes || [])
  }
  // Pause, Resume and Stop beside the message box: Pause all, Resume all and Stop all of the conversation (the reply
  // being written and every job). A refusal brings the current state, and the buttons redraw from it. A first reply
  // that had started nothing, stopped, gives its message back, and so does one that cannot be resumed.
  const control = async (action: 'pause' | 'resume' | 'stop') => {
    if (!id || acting) return
    setActing(action)
    setSendError('')
    const stopped = action === 'stop' && step?.live ? step : undefined
    const version = draftVersion.current
    try {
      const result = await conversationAction(id, action, conversation?.version)
      if (version !== draftVersion.current) return
      if (stopped?.kind === 'first' && stopped.chain && !result.state.chains?.some((chain) => chain.id === stopped.chain && chain.runs.length)) putBack(stopped.chain)
      if (action === 'resume' && again) { putBack(again.id); toMessageBox() }
    } catch (reason) { setSendError((reason as Error).message) } finally { setActing(null) }
  }
  // Start the Proof offered under a reply that says the problem is open (the start of its proposed run): false when
  // the server refused it.
  const startOffer = async (run: string) => {
    if (!id) return false
    setSendError('')
    try {
      await runAction(id, run, 'start', data?.run_states?.[run]?.version ?? 0,
        { model: app.selectedModel?.id, reasoning_effort: thinking ?? undefined })
      pinned.current = true
      return true
    } catch (reason) { setSendError((reason as Error).message); return false }
  }
  const stopInvestigation = async () => {
    if (!id || resuming) return
    setResuming(true)
    setSendError('')
    try { await api.stopInvestigation(id, data?.investigation?.id) } catch (reason) { setSendError((reason as Error).message) } finally { setResuming(false) }
  }
  const transcript = data?.transcript || []
  // The chain of the Assistant's reply being written, and the messages sent meanwhile that wait for theirs.
  const liveChain = conversation?.step?.live ? conversation.step.chain : null
  const waitingChains = conversation?.queued_messages
  const queued = useMemo(() => free ? queuedMessages(transcript, liveChain, waitingChains) : [], [free, transcript, liveChain, waitingChains])
  // While paused, the pause is said once, in the line under the conversation, with its time. That of a reply which has
  // ended since, or was resumed and then cut by an error, stays where it happened.
  const lastWord = paused && !ours ? transcript.map((item) => item.role === 'notice' && !item.memory
    && (!item.chain || !openChains || openChains.some((chain) => chain.id === item.chain))).lastIndexOf(true) : -1
  const pauseNotice = lastWord >= 0 && isPause(transcript[lastWord].content) ? lastWord : -1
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
  // An Explore conversation has one active turn; an Assistant conversation's box is never blocked by work.
  const blocked = workBlocks
  // Beside an Assistant conversation's box, each acting on the reply and every job of the conversation: Pause while
  // something works (Pausing… while it pauses), otherwise Resume when something is paused; under it, Stop whenever
  // there is something to stop. Enter still sends meanwhile. With nothing working, a typed message puts the Enter
  // key in their place, as it did beside a paused conversation before.
  const firstControl = !free || !id ? null : controls?.pause_all || pausingAll || acting === 'pause' ? 'pause'
    : controls?.resume_all || acting === 'resume' ? 'resume' : null
  const stopControl = free && !!id && (!!controls?.stop_all || stoppingAll || acting === 'stop')
  const sideControls = (!!firstControl || stopControl) && (firstControl === 'pause' || !!acting || (!draft.trim() && !hasImages))
  // Nothing running, paused or queued: no Send button, only the Enter key at the end of the field.
  const keyed = free && id ? !sideControls
    : !ours && !(paused && (pausedInvestigation || (!draft.trim() && !hasImages))) && !(work.queued && !work.active && !work.queued.followup)
  // A message can go now (whatever the box holds): a reply typed under a passage is sent at once when it can.
  const sendable = !(blocked || sending || resuming || projectSaving || !!uploading || (hasImages && !app.status?.image_support))
  const ready = sendable && !(!draft.trim() && !hasImages && !quotes.some((quote) => quote.comment))
  // A comment sent at once under a passage of a file in the viewer (FileQuote.tsx): sent with that passage when a
  // message can go, otherwise kept with its passage in the message box.
  const sendFromFile = useEffectEvent((event: Event) => {
    const { chat, quote, text, turn } = (event as CustomEvent<QuoteSend>).detail
    if (chat !== id) return
    if (sendable) void send(text, undefined, quote, undefined, turn)
    else setQuotes((now) => [...now, { ...quote, comment: text }])
  })
  useEffect(() => {
    const heard = (event: Event) => sendFromFile(event)
    window.addEventListener(QUOTE_SEND, heard)
    return () => window.removeEventListener(QUOTE_SEND, heard)
  }, [])
  // Ask again, on the page of a worker that ended without its result: the message it came from, as it was typed.
  const askAgain = useEffectEvent((event: Event) => {
    const { chat, card } = (event as CustomEvent<AskAgain>).detail
    if (chat !== id) return
    // The message of the card's own chain: one sent while the reply was being written can stand between them.
    const { chain } = transcript[card] || {}, typed = (item: TranscriptItem) => item.role === 'user' && !item.starts && !item.answers && !!item.content.trim()
    let at = chain ? transcript.findIndex((item) => typed(item) && item.chain === chain) : -1
    if (at < 0) at = transcript.slice(0, card).map(typed).lastIndexOf(true)
    if (at < 0) return
    const next = joinDraft(draft, asTyped(transcript, at))
    setDraft(next)
    setSelectedCall(free ? typedCall(next, true) : null)
    showConversation(chat)
    composer.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus()
  })
  useEffect(() => {
    const heard = (event: Event) => askAgain(event)
    window.addEventListener(ASK_AGAIN, heard)
    return () => window.removeEventListener(ASK_AGAIN, heard)
  }, [])
  const tryExample = (example: string) => giveWay(draft, () => {
    setDraft(example)
    const field = composer.current?.querySelector<HTMLTextAreaElement>('textarea')
    field?.focus()
    // Its end, once the text is in the field: what follows is what changes it.
    requestAnimationFrame(() => field?.setSelectionRange(example.length, example.length))
  })
  // A worker's page sends to this conversation (the corrections ticked on a typo check's). The same function on every
  // render: a new one would render the page's whole report again.
  const sender = useRef(send)
  useEffect(() => { sender.current = send })
  const sendFromPage = useCallback(async (text: string) => {
    const sent = await sender.current(text)
    if (sent && id) showConversation(id)
    return !!sent
  }, [id])

  const title = (data?.id === id && data?.title) || app.chats?.find((chat) => chat.id === id)?.title || ''
  const commands = free && (start || (data?.id === id && !data?.notes)) && globalThis.customElements?.get('square-commands')
  const desktop = !!(commands && globalThis.customElements?.get('square-command-folder'))
  // The chips: above the field in a conversation; below it on the start page, with Send at the end of the line.
  const chips = <div key="chips" className={desktop ? 'composer-top desktop-tools' : 'composer-top'} ref={chipsRow}>
    {desktop && <button type="button" className="composer-chip" title="Browse files in the Square workspace"
      aria-haspopup="dialog" onClick={() => setBrowser('files')}><FileIcon size={16} /> Files</button>}
    {desktop
      ? createElement('square-command-folder', {
          className: 'workspace-switch', chat: id || '', onnewfolder: prepareFolder,
          onworkspace: () => setBrowser('workspace'), oncompose: toMessageBox,
          onfiles: () => window.dispatchEvent(new Event(SHOW_FILES)),
          // Open in editor, on a line of work: the files it changed.
          oneditor: (event: CustomEvent<string[]>) => { if (id && showFilesInEditor(id, event.detail)) event.preventDefault() },
          onlinked: () => window.dispatchEvent(new CustomEvent(SHOW_FILES, { detail: 'linked' })),
          // The conversations of this one's project: the card proposes the folders they are linked to first.
          onprojectchats: (event: CustomEvent<(chats: string[]) => void>) =>
            event.detail(currentProject ? (app.chats ?? []).filter((chat) => chat.project_id === currentProject).map((chat) => chat.id) : []),
        })
      : <WorkspaceSwitch />}
    {browser === 'files' && <FilesDialog onClose={() => setBrowser(null)} />}
    {browser === 'workspace' && <FolderBrowser onClose={() => setBrowser(null)} />}
    {(!desktop || currentProject || !!app.projects?.length) && <ProjectSelector value={currentProject}
      onChange={(project) => { void changeProject(project) }} disabled={sending || resuming || projectSaving || work.blocked || (!!id && !data)} />}
    <AttachMenu label="Attach files" compact={desktop} disabled={sending || projectSaving || workBlocks}
      attached={attachments} onAttach={(paths) => setAttachments((items) => [...new Set([...items, ...paths])])}
      startFolder={app.projects?.find((item) => item.id === currentProject)?.folder} projectId={currentProject} />
    {!free && <Toggle label="Thinking" checked={think} onChange={changeThink} />}
    <span className="composer-top-space" />
    {commands && createElement('square-command-mode', { key: 'mode', chat: id || '' })}
    {start && <button type="submit" className="btn btn-primary composer-send composer-send-start"
      disabled={blocked || sending || projectSaving || !!uploading || (!draft.trim() && !hasImages) || (hasImages && !app.status?.image_support)}>
      {uploading ? 'Uploading…' : 'Send'}</button>}
  </div>
  // The children of the column keep their keys on both pages: the message box is one element before and after the
  // first message.
  return (
    <MathMacrosProvider definitions={data?.math_macros}>
    <LaterRevisions.Provider value={later}>
    <ConversationTicks transcript={data?.transcript} sendable={sendable}>
    <div className="chat-workspace">
    <div className={'chat' + (start ? ' chat-start' : '')} ref={column}>
      {/* The start page scrolls as a whole column: its thin bar is the column's, not the inner sheet's. */}
      {start && <ScrollThumb key="start-thumb" />}
      <PaneFigure key="figure" chat={id} work={atWork} />
      <ReplySelection key="reply-quote" root={scroller} enabled={free && !!id} sendable={sendable} editing={editing && !isFileQuote(editing) ? editing : null}
        onEdit={(quote, changed) => setQuotes((now) => changed ? now.map((item) => item === quote ? changed : item) : now.filter((item) => item !== quote))}
        onEditEnd={endEdit}
        onQuote={(quote) => {
          setQuotes((now) => [...now, quote])
          toMessageBox()
        }}
        onSend={(quote, text, turn) => { void send(text, undefined, quote, undefined, turn) }} />
      <header key="title" className="chat-titlebar">
        {onMenu && <button type="button" className="icon-btn chat-menu" aria-label="Open navigation" onClick={onMenu}><MenuIcon /></button>}
        {!start && <h1 className={'chat-title' + (firstMessage ? ' chat-title-arrive' : '')} title={title}>{title && <Inline mathProse limit={200}>{title}</Inline>}</h1>}
        {!start && (free ? <StatusPill {...assistantPill(conversation, routing ? own?.task.started ?? null : undefined,
          paused, commandActivity(own?.live))} />
          : <StatusPill started={ours || routing ? task?.started ?? null : undefined} paused={paused && !ours}
            queued={!!work.queued && !ours && !routing} />)}
        <span className="chat-titlebar-space" />
        <div className="chat-actions">
          {actions}
          {data && !panel && !viewing && !route.result && <NotebookButton chat={data} />}
        </div>
      </header>
      <div key="scroll" className="chat-scroll sheet paper" ref={scroller}
        onWheel={moved} onTouchMove={moved} onPointerDown={moved} onPointerMove={(event) => { if (event.buttons) moved() }} onKeyDown={moved}
        onClickCapture={clicked} onScroll={scrolled}>
        <ScrollThumb key="thumb" />
        {start ? startProject ? <ProjectHero key={startProject.id} project={startProject} /> : awaitingProject ? null : <StartHero /> : <KeepsPlace of={scroller}><div className={'sheet-inner chat-inner' + (from ? ' chat-inner-tail' : '')} ref={sheet}>
          {error && <ErrorNote>{error}</ErrorNote>}
          {!data && !error && !firstMessage && <Loading />}
          {firstMessage && !transcript.some((item) => item.role === 'user') && !lives.some(({ live }) => live.user) &&
            <div className="turn"><UserMessage item={{ role: 'user', content: firstMessage, time: '' }} /></div>}
          {data && !transcript.length && !lives.length && !routing && !firstMessage && <Intro mode={mode} onPick={(text) => { setDraft(text); setSelectedCall(null) }} />}
          {id && <Transcript items={transcript} from={from} fromStart={atRest.current} inside={inside} mode={mode} chatId={id} lanes={agentLanes} plan={data?.investigation} runStates={data?.run_states}
            waiting={data?.waiting_for_results} hiddenPause={pauseNotice} running={ours} office={data?.office_outputs}
            onAnswer={free && !sending ? async (text, button) => { await send(text, button) } : undefined}
            onCard={free ? answerCard : undefined}
            onOffer={free && !sending ? startOffer : undefined} liveChain={liveChain} queued={waitingChains} unsaved={unsaved}
            onSend={free && !sending ? async (text) => !!await send(text) : undefined} />}
          {/* While a message is saved, the Assistant reads it (beside what its jobs write here). */}
          {routing && !lives.some((turn) => free ? turn.own : true) && (
            <div className="entry message message-model">
              <ModelMark thinking />
              <ThinkingLine word="Reading your request" since={free ? own?.task.started : task?.started} />
            </div>
          )}
          {/* The Assistant's reply is never hidden by its jobs; a job writing here keeps its own rule (its thinking
            shows only while no agent works). */}
          {lives.map((turn) => <LiveTurnView key={turn.id} live={turn.live} mode={mode} investigating={!turn.own && !!data?.investigation?.current}
            agentsWorking={!turn.own && agentLanes.some(activeAgent)} waitingForOutput={turn.waiting} running={turn.running} started={turn.started} />)}
          {commands && createElement('square-command-trace', { key: 'unclaimed', chat: id })}
          {/* While work runs, and afterwards only what it left unfinished: a count that is complete says nothing more. */}
          {free && data?.assistant_progress && (ours || !finishedWell(data.assistant_progress, data.assistant_status || '')) && !agentLanes.some(activeAgent) && <div className="entry">
            <span className="in-margin" />
            <WorkProgressNote progress={data.assistant_progress} status={data.assistant_status || ''} running={ours} />
          </div>}
          {paused && !ours && (
            <div className="entry message message-model">
              <ModelMark title={pausedInvestigation ? workerName('investigate') : undefined} />
              <div>
                {/* One line: when it paused (the notice in the transcript is not repeated above) and what can be done. */}
                <p className="notice">{pausedAt ? `Paused at ${pausedAt}. ` : ''}{pausedInvestigation
                  ? (pausedAt ? 'Resume the plan or finish with a report on the evidence collected so far.' : 'The investigation is paused. Resume the plan or finish with a report on the evidence collected so far.')
                  : (pausedAt ? '' : 'The assistant is paused. ') + (again ? 'Its permission to read the folder has ended, so it cannot go on from here. '
                      + (messageOf(again.id) < 0 ? 'Stop ends it. Send a new message to continue.' : 'Resume puts your message back in the box, to send again.')
                    : 'Resume continues its saved work and Stop ends it. A new message is answered meanwhile.')}
                  {pauseNotice >= 0 && transcript[pauseNotice].content.startsWith(COMMANDS_PAUSE) && ' A command that was already running goes on: stop it on its own line.'}</p>
                {pausedInvestigation && <button type="button" className="btn btn-quiet btn-small" disabled={resuming || work.blocked}
                  onClick={stopInvestigation}>Stop and report</button>}
              </div>
            </div>
          )}
          {/* A message sent while the Assistant was busy waits here, after everything said so far, until its reply
            starts; it then takes its place after the reply that was being written. */}
          {free && queued.map((item) => <div key={'queued-' + item.chain} className="turn turn-queued">
            <UserMessage item={item} />
            <p className="message-queued-tag">Queued</p>
          </div>)}
        </div></KeepsPlace>}
      </div>
      {/* Only the desktop shell defines this element and handles command decisions. */}
      {commands && createElement('square-commands', { key: 'commands', chat: id || '' })}
      <form key="composer" className="composer" data-quote-message={free ? quotes[lastCommented(quotes)]?.comment : undefined} ref={composer} onSubmit={submit} onKeyDown={pageKeys}>
        {missingProject && <p className="warning-note composer-notice" role="status">The project this address names is not in this workspace.</p>}
        {deletedNotice && !id && <p className="warning-note composer-notice" role="status">
          The conversation you had open was deleted{draft.trim() || attachments.length ? '. Your unsent message is kept here, in a new conversation.' : '.'}
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => setDeletedNotice(false)}><CloseIcon size={13} /></button>
        </p>}
        {unseen && <p className="warning-note composer-notice composer-unlinked" role="status">
          <span><strong>{unseen.path.split('/').pop()}</strong> is not linked: the Assistant’s file tools can’t open it.{linkError && ' ' + linkError}</span>
          <LinkButton folder={unseen.folder!} path={repositoryOf(unseen.folder!, unseen.path)!}
            onFail={(reason) => setLinkError(typeof reason === 'string' ? reason : (reason as Error).message)} /></p>}
        {held && <UnsavedHold submit files={unsavedHere} failed={held.failed} busy={!sendable} onSend={(save) => void sendHeld(save)}
          onCancel={() => { release(); composer.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus({ preventScroll: true }) }} />}
        <div className="composer-box">
        {!start && chips}
        <QuoteChips key="quotes" quotes={quotes} disabled={sending} editing={editing} onEdit={editQuote} onRemove={(at) => setQuotes((now) => now.filter((_, index) => index !== at))} />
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
        {/* While work runs, Enter still sends a message, but nothing is drawn for it: the field ends at Pause and Stop. */}
        <div key="field" className={'composer-field' + (!start && keyed ? ' composer-field-keyed' : '')} ref={fieldBox}>
          {free ? <ModeMessage value={draft} onChange={setDraft} call={selectedCall} onCall={setSelectedCall}
            placeholder={start ? startProject ? 'Start a conversation in this project. It reads the notes and files below.' : 'Describe what you want to do, or drag and drop files here.'
              : free && (conversation?.busy || conversation?.step?.live) ? 'You can still chat with Square Harness while a process is running.' : undefined}
            exclude={data?.notes ? NOTES_EXCLUDED : undefined}
            onSend={() => { send() }} onKey={boxKeys} disabled={blocked || sending || resuming || projectSaving} /> : <textarea value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={keys}
            rows={Math.min(8, Math.max(2, draft.split('\n').length))}
            placeholder={mode === 'critic' ? 'Continue the conversation…' : 'Ask about an approach, a reformulation or a connection…'}
            aria-label="Message" />}
          {!start && keyed && <button type="submit" className={'composer-enter' + (ready ? ' composer-enter-ready' : '')} disabled={!ready}
            aria-label={uploading ? 'Uploading…' : 'Send (Enter)'} title={uploading ? 'Uploading…' : 'Send (Enter)'}>
            <EnterIcon size={18} /></button>}
          {!start && !keyed && <div className="composer-actions" ref={sideButtons}>
          {free ? <div className="composer-actions-pair">
            {firstControl === 'pause' ? <button type="button" className="btn composer-send" disabled={!controls?.pause_all || !!acting || pausingAll}
              onClick={() => { void control('pause') }}
              title="Pause the reply being written and every job of this conversation at their next checkpoint: the work is saved and can be resumed">
              {pausingAll || acting === 'pause' ? <PlayIcon size={16} /> : <PauseIcon size={16} />} <span>{pausingAll || acting === 'pause' ? 'Pausing…' : 'Pause'}</span>
            </button> : firstControl === 'resume' && <button type="button" className="btn btn-primary composer-send" disabled={!controls?.resume_all || !!acting}
              onClick={() => { void control('resume') }} title="Resume the paused reply and every paused job of this conversation">
              <PlayIcon size={16} /> <span>{acting === 'resume' ? 'Resuming…' : 'Resume'}</span>
            </button>}
            {stopControl && <button type="button" className="btn btn-delete composer-send" disabled={!controls?.stop_all || !!acting || stoppingAll}
              onClick={() => { void control('stop') }}
              title={data?.investigation?.current ? 'Stop the reply being written and every job of this conversation for good; the investigation reports on the evidence collected so far'
                : 'Stop the reply being written and every job of this conversation for good, scheduled ones included. Jobs keep their saved work.'}>
              <StopIcon size={16} /> <span>{stoppingAll || acting === 'stop' ? 'Stopping…' : 'Stop'}</span>
            </button>}
          </div> : ours ? <div className="composer-actions-pair">
            <button type="button" className="btn composer-send" disabled={task?.state === 'pausing'} onClick={() => api.pause(task!.id).catch((reason: Error) => setSendError(reason.message))}
              aria-label="Stop">
              {task?.state === 'pausing' ? <PlayIcon size={16} /> : <PauseIcon size={16} />} <span>{task?.state === 'pausing' ? (task.killed ? 'Stopping…' : 'Pausing…') : 'Stop'}</span>
            </button>
          </div> : (
            <button type="button" className="btn composer-send composer-send-tall" onClick={() => api.cancelQueued(work.queued!.id).catch((reason: Error) => setSendError(reason.message))}>
              <CloseIcon size={16} /> Cancel queued turn
            </button>
          )}
          </div>}
        </div>
        {start && chips}
        </div>
        {/* The reply's wait for the model provider, while the Assistant writes; otherwise the conversation's work's. */}
        <ModelWaitNote taskId={own?.task.id ?? task?.id} />
        {!free && work.queued && <p className="queued-note" role="status">{work.queued.position && work.queued.position > 1 ? `Waiting for a free place: ${work.queued.position - 1} ahead of this one.` : 'Next to start, as soon as a place frees up.'} You can cancel it above.</p>}
        {!blocked && capacityFull(app.snapshot, app.status) && <BusyNote queue />}
        <ErrorNote>{sendError || (!errorInChat && taskError)}</ErrorNote>
      </form>
      {start && (startProject ? <ProjectLists key={'below' + startProject.id} project={startProject} /> : awaitingProject ? null : <TaskShowcase key="below" paused={!!draft.trim()} onTry={tryExample} />)}
    </div>
    {/* An open file is a tab of the notebook; until the conversation has loaded, the viewer stands alone. */}
    {data ? <SendFromPage.Provider value={free && !data.notes ? sendFromPage : undefined}><WorkPanel key={data.id} chat={data} fresh={!!loaded} /></SendFromPage.Provider> : viewing ? <FilePanel key={fileTabKey(route)} target={viewing} />
      // The notebook's place is kept while the conversation is read, so that nothing changes width when it arrives.
      : id && route.panel && window.matchMedia(NOTEBOOK_BESIDE).matches ? <div className="work-panel work-panel-waiting" aria-hidden="true"
        style={{ width: hasFolder() && route.panel.tab === 'files' ? clampPanel(aloneWidth()) : clampPanel(clampPanel(workPreferences().width ?? 500) + (filesShown(id) ? filesWidth() : 0)) }} /> : null}
    </div>
    </ConversationTicks>
    </LaterRevisions.Provider>
    </MathMacrosProvider>
  )
}

/** An Assistant conversation's title-bar state (7.5): "Answering" while a reply is being written, "Running" while
 * its runs work, else "Paused", else "Scheduled". `routed`: the start of a message being saved, before any state. */
function assistantPill(state: ConversationState | undefined, routed: number | null | undefined, paused: boolean, command?: ReturnType<typeof commandActivity>) {
  if (command) return { started: null, word: command.text, mark: command.variant, paused: false, queued: false }
  const at = (stamp?: string | null) => stamp ? Date.parse(stamp) / 1000 : null
  if (state?.step?.live) return { started: at(state.step.started_at) ?? routed ?? null, word: 'Answering', paused: false, queued: false }
  if (state?.busy) return { started: at(state.busy_since), word: 'Running', paused: false, queued: false }
  if (routed !== undefined) return { started: routed, word: 'Answering', paused: false, queued: false }
  const runs = state?.runs || []
  return { started: undefined, paused: paused || runs.some((run) => run.state === 'paused'), queued: false,
    scheduled: runs.some((run) => run.state === 'scheduled') }
}

/** The conversation's state in its title bar: how long its work has run, or that it is paused or queued. */
function StatusPill({ started, paused, queued, word = 'Running', mark = 'running', scheduled = false }: { started?: number | null; paused: boolean
  queued: boolean; word?: string; mark?: Variant; scheduled?: boolean }) {
  const now = useNow()
  // Each state has its square, so that the chip still says it when a narrow title bar keeps only the mark.
  if (started !== undefined) {
    const text = word + (started ? ', ' + elapsed(now / 1000 - started) : '')
    return <span className="status-pill" role="status" title={text}><Square variant={mark} size={14} /><span className="status-pill-text">{text}</span></span>
  }
  if (paused) return <span className="status-pill status-pill-quiet" role="status" title="Paused"><Square variant="paused" size={14} /><span className="status-pill-text">Paused</span></span>
  if (queued) return <span className="status-pill status-pill-quiet" role="status" title="Queued"><Square variant="ready" size={14} /><span className="status-pill-text">Queued</span></span>
  if (scheduled) return <span className="status-pill status-pill-quiet" role="status" title="Scheduled"><Square variant="ready" size={14} /><span className="status-pill-text">Scheduled</span></span>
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
          <p className="muted intro-about">See <a href={href('about')}>Tips</a> for examples and the workers.</p>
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

/** Whether a message sent while the Assistant was busy still waits for its turn (`queued`: the chains the server says
 * wait; unknown before its first word). */
const waits = (item: TranscriptItem, liveChain?: string | null, queued?: string[]) =>
  !item.discarded && item.chain !== liveChain && (!queued || queued.includes(item.chain!))

/** The order the transcript is drawn in. A message sent while another reply was being written (`during_step`) is saved
 * at once, before that reply's items: it is drawn where its own answer begins, after the reply that was in progress;
 * until its own reply starts it is not drawn here but at the bottom, marked Queued (queuedMessages). One without a
 * reply of its own (withdrawn, or handed over to a newer message, whose reply answers both) is drawn before the next
 * message. Indices stay those of the transcript (cards and lanes find their items by them). */
function displayOrder(items: TranscriptItem[], liveChain?: string | null, queued?: string[]): Step[] {
  const steps: Step[] = []
  let alone: Step[] = []
  const before = (index: number) => {
    steps.push(...alone.filter((step) => step.index < index))
    alone = alone.filter((step) => step.index > index)
  }
  const pending = new Map<string, Step>()
  items.forEach((item, index) => {
    // The card shows the cancellation. A discarded start never launched a worker.
    if (item.role === 'user' && item.starts && item.discarded) return
    const chain = item.chain
    if (item.role === 'user' && item.during_step && chain) {
      if (items.some((other, at) => at > index && other.chain === chain)) pending.set(chain, { item, index })
      else if (!waits(item, liveChain, queued)) alone.push({ item, index })
      return
    }
    const message = chain ? pending.get(chain) : undefined
    if (message) {
      before(message.index)
      steps.push(message)
      pending.delete(chain!)
    } else if (item.role === 'user') before(index)
    steps.push({ item, index })
  })
  return [...steps, ...alone]
}

/** The messages sent while the Assistant was busy whose own reply has not started (displayOrder leaves them out). */
function queuedMessages(items: TranscriptItem[], liveChain?: string | null, queued?: string[]): TranscriptItem[] {
  // Generated starts already show their status and Cancel on the job card.
  return items.filter((item, index) => item.role === 'user' && !item.starts && item.during_step && !!item.chain
    && waits(item, liveChain, queued) && !items.some((other, at) => at > index && other.chain === item.chain))
}

function group(ordered: Step[]): Turn[] {
  const turns: Turn[] = []
  ordered.forEach(({ item, index }) => {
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

function Transcript({ items, from = 0, fromStart, inside, mode, chatId, lanes, plan, runStates, waiting, hiddenPause, running, office, onAnswer, onCard, onOffer, liveChain, queued, unsaved, onSend }: {
  items: TranscriptItem[]; from?: number; mode: ChatMode; chatId: string; lanes: AgentLane[]; plan?: Chat['investigation']
  /** The conversation opened at the start of its last answer: that answer is put on the page from its start. */
  fromStart?: boolean
  /** Whether the reader is inside the reply whose saved text comes (useReadingPlace). */
  inside?: () => boolean
  /** Sends what the user gave on the open card of questions; resolves to an error to show, or to null. */
  onCard?: (answers: CardAnswers, saving?: Promise<NotSaved[]>) => Promise<string | null | NotSaved[]>
  runStates?: Chat['run_states']
  waiting?: Chat['waiting_for_results']; hiddenPause: number; running: boolean; office?: OfficeOutput[]
  /** Sends a message for the user: the answer of a button under the last reply. Absent while a turn runs. */
  onAnswer?: (text: string, button: TurnButton) => Promise<void>
  /** Starts the Proof offered under a reply (its run); false when refused. Absent while a message is being sent. */
  onOffer?: (run: string) => Promise<boolean>
  /** The chain of the Assistant's reply being written, if any: a message sent during it waits, undrawn, for it. */
  liveChain?: string | null
  /** The chains of the messages whose turn has not come. */
  queued?: string[]
  /** What the reply to a message did so far and has not saved. Undefined while it is being written: its live turn says it. */
  unsaved: (chain: string) => LiveStep[] | undefined
  /** Sends a message for the user from any reply (a typo check's ticked corrections). Absent while a message is being sent. */
  onSend?: (text: string) => Promise<boolean>
}) {
  const turns = group(displayOrder(items, liveChain, queued))
  const open = openCard(items)
  // The last discarded send returns its answers to the open card.
  const returned = open === undefined ? undefined : items.filter((item) => item.role === 'user' && item.discarded && item.answers?.reply === open).at(-1)
  // A write-up's verification offer goes under the last reply of the chain that started it: its result comes back in
  // a later step (a wake-up), often after other messages, so not in the turn of its route item. Route items saved
  // without a chain (before chains) keep the offer under their own turn's reply (ModelSteps).
  const reviewOffers = new Map<number, string[]>()
  {
    const writeups = new Map<string, string[]>()
    const lastReply = new Map<string, number>()
    items.forEach((item, index) => {
      if (!item.chain) return
      if (item.role === 'route' && item.mode === 'writeup' && item.job_id) writeups.set(item.chain, [...(writeups.get(item.chain) || []), item.job_id])
      if (isReply(item) && item.content && !item.discarded) lastReply.set(item.chain, index)
    })
    for (const [chain, jobs] of writeups) {
      const at = lastReply.get(chain)
      if (at !== undefined) reviewOffers.set(at, [...(reviewOffers.get(at) || []), ...jobs])
    }
  }
  const delivered = deliveredFiles(turns)
  const behind = workersBehind(turns, plan ? [] : lanes)
  // Which message a card or reply answers (7.6 of the stage-3 specification): its chain's user item.
  const users = new Map<string, TranscriptItem>()
  for (const item of items) if (item.role === 'user' && item.chain) users.set(item.chain, item)
  const forMessage = (chain: string) => {
    const user = users.get(chain)
    if (!user) return ''
    if (user.starts) return 'For the card you started'
    const words = (user.bare_call ? asTyped(items, items.indexOf(user)) : user.content || '').replace(/\s+/g, ' ').trim()
    return `For your message “${words.length > 80 ? words.slice(0, 80) + '…' : words}”`
  }
  const folderOf = (chain?: string, user?: TranscriptItem) => ((chain && users.get(chain)) || user)?.desktop_folder_revision || ''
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
      const owner = owners.get(batch[0].turn_id) ?? (batch.some(activeAgent) ? turns.length - 1 : undefined)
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
      {turns.map((turn, index) => {
        if (index < from) return null
        const chain = turn.user?.chain, kept = chain ? unsaved(chain) : undefined
        // What a reply that is not saved did comes before how it ended: an answer cut short, an error, a stop.
        const end = !kept?.length ? turn.steps.length
          : turn.steps.map(({ item }) => !item.discarded && (item.role !== 'notice' || !!item.memory || isPause(item.content))).lastIndexOf(true) + 1
        const saved = (steps: Step[], office?: OfficeOutput[]) => <ModelSteps steps={steps} mode={mode} chatId={chatId} groups={byCard} runStates={runStates}
          turnChain={chain} folderOf={mode === 'free' ? (chain) => folderOf(chain, turn.user) : undefined} unsaved={kept && !kept.length} forMessage={mode === 'free' ? forMessage : undefined} reviewOffers={reviewOffers} delivered={delivered} behind={behind}
          hiddenPause={hiddenPause} running={running && index === turns.length - 1} last={index === turns.length - 1} fromStart={fromStart && index === turns.length - 1} atOnce={inside} office={office}
          onAnswer={index === turns.length - 1 ? onAnswer : undefined} onOffer={onOffer} onSend={onSend}
          openCard={open} returned={returned} onCard={onCard} />
        return <div key={index} className="turn" data-turn={index}>
          {turn.user && (turn.user.starts ? <StartLine item={turn.user} />
            : <UserMessage item={turn.user} card={turn.user.answers ? items[turn.user.answers.reply]?.questions : undefined}
                call={turn.steps.find(({ item }) => item.role === 'route' && !!item.reason?.startsWith(EXPLICIT_CALL))?.item} />)}
          {plan && index === planTurn && <ConversationPlan key={plan.id} plan={plan} finished={finalTurn >= 0} />}
          {saved(turn.steps.slice(0, end), officeByTurn.get(turn.start))}
          {chain && !!kept?.length && <UnsavedReply chatId={chatId} chain={chain} folder={folderOf(chain, turn.user)} steps={kept} />}
          {end < turn.steps.length && saved(turn.steps.slice(end))}
          {unstarted.get(index)?.map(batch => <AgentGroup key={batch[0].id} lanes={batch} chatId={chatId} />)}
          {index === turns.length - 1 && <WaitingForResults tasks={waiting} />}
          {plan && index === planTurn && finalTurn < 0 && <WorkingAnswer plan={plan} chatId={chatId} />}
        </div>
      })}
    </>
  )
}

// The route card the harness saves for a skill the person picked with @ (mode_calls.py): the only trace of it on a
// message saved before messages kept it themselves (`required_mode`).
const EXPLICIT_CALL = 'User explicitly selected @'

/** The skill the person picked with @ for a message, under the handle they typed, and its effort. A bare @writeup is
 * saved as the summary it asks for (mode_calls.py, validated_mode_call); a summary has no handle of its own. */
function pickedFor(item: TranscriptItem, card?: TranscriptItem) {
  const mode = item.required_mode || (card?.mode !== 'clarify' && card?.mode)
  if (!mode) return null
  return { mode: mode as RouteMode, handle: callName(mode === 'summarize' ? 'writeup' : mode), effort: item.required_mode ? item.required_effort : card?.effort }
}

/** The message at `index` as it was typed: a skill picked with @ leads it again, and a handle sent alone is that handle. */
function asTyped(transcript: TranscriptItem[], index: number) {
  const item = transcript[index]
  let call: TranscriptItem | undefined
  for (let next = index + 1; next < transcript.length && transcript[next].role !== 'user' && !call; next++) {
    if (transcript[next].role === 'route' && transcript[next].reason?.startsWith(EXPLICIT_CALL)) call = transcript[next]
  }
  const picked = pickedFor(item, call)
  return !picked ? item.content : item.bare_call ? '@' + picked.handle : `@${picked.handle} ${item.content}`
}

/** The messages sent in a conversation, oldest first, as they were typed. */
function sentMessages(transcript: TranscriptItem[]) {
  const sent: string[] = []
  transcript.forEach((item, index) => {
    if (item.role !== 'user' || item.starts || !item.content.trim()) return
    const text = asTyped(transcript, index)
    if (sent.at(-1) !== text) sent.push(text)
  })
  return sent
}

/** Where in its notes a question of a notes conversation was asked: opens the notes at that block. A message saved when
 * passages of any text file could be asked about opens its file at the first of them. */
function NotesPlace({ notes }: { notes: NonNullable<TranscriptItem['notes']> }) {
  const { status } = useApp()
  const route = useRoute()
  const path = (status?.workspace_path ? status.workspace_path + '/' : '') + notes.path
  const first = notes.selections?.[0]
  const lines = first ? { start: first.start[0], end: first.end[0] } : notes.start && notes.end ? { start: notes.start, end: notes.end } : undefined
  const more = (notes.selections?.length || 0) > 1 ? ` and ${notes.selections!.length - 1} more passage${notes.selections!.length > 2 ? 's' : ''}` : ''
  const where = !lines ? (notes.quoted ? ' · a passage since changed' : '')
    : (lines.start === lines.end ? ` · line ${lines.start}` : ` · lines ${lines.start}–${lines.end}`) + more
  // A text file opens at the passage (its lines marked); notes open rendered (lines would open their source).
  const target = { kind: 'file' as const, path, ...(notes.selections && lines ? { lines } : {}) }
  return <p className="message-sources message-notes"><span>Asked in</span>{' '}
    <a href={viewerHref(route, target)} title={notes.selections ? 'Show the file at this passage' : 'Show the notes'}
      onClick={(event) => { if (event.button || event.metaKey || event.ctrlKey || event.shiftKey) return; event.preventDefault(); openViewer(target) }}>
      <FileIcon size={13} /> {notes.path.split('/').pop()}</a>{where}</p>
}

/** A start message (a card's Start now, or scheduled work starting with no message at work): one line, never drawn
 * as the user's words. */
function StartLine({ item }: { item: TranscriptItem }) {
  const name = skillLabel(item.required_mode)
  return <div className="entry route-dismissed start-line" title={item.time ? 'Started ' + ago(item.time) : undefined}>
    <span className="in-margin" />
    <span className="muted small">{item.start_kind === 'scheduled' ? `${name} started, as scheduled` : `You started ${name} from its card`}</span>
  </div>
}

function UserMessage({ item, call, card }: { item: TranscriptItem; call?: TranscriptItem; card?: AskedQuestion[] }) {
  const files = (item.files || []).filter(path => !item.images?.length || !isImagePath(path))
  const attached = files.filter(path => item.attached_files?.includes(path))
  const available = files.filter(path => !item.attached_files?.includes(path))
  const picked = pickedFor(item, call)
  const cover = picked && coverOf(picked.mode)
  return (
    <section className={'message message-user' + (item.discarded ? ' message-discarded' : '')} aria-label="Your message"
      title={item.time ? 'Sent ' + ago(item.time) : undefined}>
      {item.content && !item.bare_call && <CopyButton className="message-user-copy" label="Copy" title="Copy your message" text={item.content} />}
      <div className="message-body bubble">
        {picked && <p className="message-call" title="You selected this skill for the message">
          {cover && <span className={`route-cover mode-${cover}`} aria-hidden="true"><Glyph mode={cover} /></span>}
          <strong>@{picked.handle}</strong>{picked.effort && picked.effort !== 'high' && <span> · {effortLabel(picked.effort)} effort</span>}
        </p>}
        {!!item.quotes?.length && <QuotedPassages quotes={item.quotes} />}
        {item.bare_call ? null : item.answers && card ? <GivenAnswers questions={card} answers={item.answers} />
          : <Markdown quiet>{literalUnderscores(item.content)}</Markdown>}
        {item.notes && <NotesPlace notes={item.notes} />}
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

// The Assistant's own pause, an investigation's, and one that left a desktop command running (hub.py).
const COMMANDS_PAUSE = 'Work paused.'
const isPause = (text: string) => ['Assistant paused.', 'Investigation paused.', COMMANDS_PAUSE].some((start) => text.startsWith(start))
const clock = (time: string) => { const date = new Date(time); return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) }

/** The Proof of a famous open problem, offered under the reply that says so: one button, the start of its proposed
 * run (a start message with Proof selected). */
function ProofOffer({ onStart }: { onStart: () => Promise<boolean> }) {
  const [sending, setSending] = useState(false)
  const start = () => {
    setSending(true)
    void onStart().then((done) => { if (!done) setSending(false) })
  }
  return <div className="proof-offer" role="group" aria-label="Proof of an open problem">
    <button type="button" className="btn btn-small" disabled={sending} onClick={start}>Start the proof</button>
  </div>
}

function uniqueBy<T>(items: T[], key: (item: T) => string | undefined) {
  const index = new Map<string, T | null>()
  for (const item of items) {
    const id = key(item)
    if (id) index.set(id, index.has(id) ? null : item)
  }
  return index
}

/** A reply of the Assistant: a message that calls no tool, or the one that put questions on a card. */
const isReply = (item: TranscriptItem) => item.role === 'assistant' && (!item.tool_calls?.length || !!item.questions)

/** The transcript index of the reply whose card of questions is open (questions.open_card on the server): the last
 * reply with questions, with no message of the user after it. A start message is not the user's words. */
function openCard(items: TranscriptItem[]) {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]
    if (item.discarded) continue
    if (item.role === 'user' && !item.starts) return undefined
    if (item.role === 'assistant' && item.questions) return index
  }
  return undefined
}

// Planned tools may finish after later reads. Match within one batch only. Older saved
// results lack IDs; a name alone is useful only when unique on both sides.
function pairTools(calls: NonNullable<TranscriptItem['tool_calls']>, results: TranscriptItem[], update?: string) {
  const unused = new Set(results)
  const callIds = uniqueBy(calls, call => call.id)
  const resultIds = uniqueBy(results, item => item.tool_call_id)
  const callNames = uniqueBy(calls, call => call.function?.name)
  const resultNames = uniqueBy(results, item => item.tool_name)
  const paired = calls.map(call => {
    const name = call.function?.name
    if (!name || (call.id && !callIds.get(call.id))) return
    let result = call.id ? resultIds.get(call.id) : undefined
    if (result === undefined && callNames.get(name)) {
      const legacy = resultNames.get(name)
      if (legacy && !legacy.tool_call_id) result = legacy
    }
    if (!result) return
    // A background work update reads a delegated receipt. Both sides must carry the same run and unique call ID.
    const receipt = update && result.work_update === update && call.id && result.tool_call_id === call.id
      && name === 'read_result' && result.tool_name === 'delegate'
    if (result.tool_name !== name && !receipt) return
    unused.delete(result)
    return result
  })
  return { paired, unused }
}

/** The name of a part of a reply that opens: the same while the reply is written and once it is saved, so that what the
 * reader opened stays open (`wasOpen`). A step is named by its call, a thought by its place among those of the reply. */
const partName = (chain: string | undefined, part: string | number | undefined) => chain && part ? chain + ':' + part : undefined

/** Thoughts to read as one, and their names. */
type Thoughts = { texts: string[]; names: string[] }
const NO_THOUGHTS: Thoughts = { texts: [], names: [] }
const withThought = ({ texts, names }: Thoughts, text: string, name?: string): Thoughts => ({ texts: [...texts, text], names: name ? [...names, name] : names })

/** The desktop app draws these as cards (CodeEvents.tsx). */
const CARD_TOOLS = new Set(['update_plan', 'present_plan', 'report_code_findings'])

function ModelSteps({ steps, mode, chatId, groups, runStates, hiddenPause, running, last, fromStart, atOnce, office, onAnswer, onOffer, onSend, turnChain, folderOf, unsaved, forMessage, reviewOffers, delivered, behind, openCard, returned, onCard, live }: {
  steps: Step[]; mode: ChatMode; chatId: string; groups: Map<number, AgentLane[]>; runStates?: Chat['run_states']; hiddenPause: number; running: boolean; last: boolean; fromStart?: boolean; atOnce?: () => boolean; office?: OfficeOutput[]
  /** The transcript index of the reply whose card of questions is open, if any, and what sends its answers. */
  openCard?: number; returned?: TranscriptItem; onCard?: (answers: CardAnswers, saving?: Promise<NotSaved[]>) => Promise<string | null | NotSaved[]>
  onAnswer?: (text: string, button: TurnButton) => Promise<void>; onOffer?: (run: string) => Promise<boolean>
  onSend?: (text: string) => Promise<boolean>
  /** The chain of the turn's user message, and the label naming another message a card or reply answers. */
  turnChain?: string; forMessage?: (chain: string) => string
  /** The folder linked when a chain's message was sent (linkedFile.ts): where the links of its replies lead first. */
  folderOf?: (chain?: string) => string
  /** The page has no more steps of the turn's reply than these, and it is not being written. */
  unsaved?: boolean
  /** The write-up jobs whose verification offer goes under the reply at a transcript index (see Transcript). */
  reviewOffers?: Map<number, string[]>
  /** The files offered under the reply at a transcript index (deliveredFiles). */
  delivered?: ReturnType<typeof deliveredFiles>
  behind?: ReturnType<typeof workersBehind>
  /** A reply that is not saved yet (UnsavedReply): what goes on in it, besides its text. */
  live?: Unsaved
}) {
  // The last reply of a turn whose reading designed a talk (or planned a poster), with nothing written yet, asks
  // whether to write it.
  const routes = steps.filter(({ item }) => item.role === 'route').map(({ item }) => item)
  const design = routes.find(item => item.talk_design && item.status === 'done')
  const designed = !!design && !routes.some(item => item.mode === 'writeup')
  const designKind = design?.talk_kind === 'poster' ? 'poster' : 'slides'
  const lastReply = steps.filter(({ item }) => isReply(item) && !!item.content && !item.discarded).at(-1)?.index
  // A fast failure can reopen the card before the browser ever draws it closed. Give the retry its own
  // component and draft, so a late acknowledgement of the first send cannot erase the new answers.
  const cardDraft = chatId + ':' + openCard + (returned?.chain ? ':' + returned.chain : '')
  const desktop = mode === 'free' && globalThis.customElements?.get('square-command-trace')
  // Its steps are lines of work in the desktop app, and wherever a conversation that worked in a folder is opened.
  const lines = desktop || mode === 'free' && steps.some(({ item }) => item.tool_calls?.some(isDesktopWork))
  const progress = new Map<string | undefined, TranscriptItem>()
  if (desktop) for (const { item } of steps) {
    if (item.tool_name === 'update_plan' && presentation(item.code_event)?.kind === 'update_plan')
      progress.set(item.chain, item)
  }
  // The model call under way in such a reply: its words and thoughts are still coming.
  const latest = live && steps.filter(({ item }) => item.role === 'assistant').at(-1)?.item
  const current = latest && !latest.tool_calls?.length ? latest : undefined
  const out: ReactElement[] = []
  let blocks: ReactElement[] = []
  // Neighbouring lines form a run. In it, readings and commands form a group, which the desktop app folds under its
  // count. A folded line stays mounted: a command can still run after its receipt arrives, with a live Stop button.
  let run: ReactElement[] = []
  let group: ReactElement[] = []
  const closeGroup = () => {
    if (desktop && group.length) run.push(createElement('square-command-group', { key: 'group' + group[0].key, chat: chatId }, group))
    else run.push(...group)
    group = []
  }
  const closeRun = () => {
    closeGroup()
    if (run.length) blocks.push(<div key={run[0].key} className="work-run">{run}</div>)
    run = []
  }
  const placed = placedArtifacts(steps.map(({ item }) => item.role === 'assistant' ? item.content || '' : '').join('\n'))
  const officeCard = office?.length ? <OfficeOutputCards key="office" outputs={office} /> : null
  const officeIndex = officeCard ? steps.filter(({ item }) => isReply(item) && !item.discarded).at(-1)?.index : undefined
  // An Assistant conversation answers with one voice, whichever engine mode wrote it, except
  // a literature check, which keeps its citation mark; older critique and exploration chats
  // keep their own mark.
  let mark: ChatMode | 'check' | 'investigate' = mode
  // The wrapper is keyed by its first step, which does not change as later steps arrive: a key taken from the
  // step that closes it remounted every block, and lost a memory notice's open dialog, when a route card came.
  // A reply that is not saved yet has a single one, whose first block can move: the Assistant's list of steps.
  const flush = () => {
    closeRun()
    if (!blocks.length) return
    out.push(
      <div key={'answer' + (live?.chain ?? String(blocks[0].key))} className={'entry message message-model' + (live ? ' message-unsaved' : '')}>
        <ModelMark thinking={!!live?.thinking} title={mark === 'investigate' || mark === 'check' ? workerName(mark) : mark === 'free' ? undefined : MODES[mark].label} />
        <div className="message-body">{blocks}</div>
      </div>,
    )
    blocks = []
  }
  const markFor = (item: TranscriptItem): ChatMode | 'check' | 'investigate' =>
    item.investigation_id ? 'investigate' : item.mode === 'check' ? 'check' : item.mode === 'free' ? 'free' : mode
  let labelled: string | null = null
  // How many thoughts each reply had, and those not drawn yet: with nothing to show between them, they are one.
  const thoughts = new Map<string | undefined, number>()
  let thought: Thoughts = NO_THOUGHTS
  // The line of a thought still to come follows the last step.
  const awaited = !!live?.thinking && !live.now && !current?.thinking
  // The files whose cards stand just above, with nothing drawn since.
  const above = new Set<string>()
  for (let i = 0; i < steps.length; i++) {
    const { item, index } = steps[i]
    if (item.role !== 'assistant') closeRun()
    // A card or reply of another message's chain, placed in this turn by the append-only transcript, says which
    // message it answers (7.6); none when the chains match or either is unknown (older conversations).
    const owner = item.chain
    if (owner && turnChain && owner === turnChain) labelled = null
    else if (owner && turnChain && forMessage && owner !== labelled && (item.role === 'route' || item.role === 'assistant')) {
      const label = forMessage(owner)
      if (label) {
        flush()
        out.push(<p key={'for' + index} className="for-message">{label}</p>)
        labelled = owner
      }
    }
    if (item.role === 'route') {
      flush()
      if (item.outputs?.document) above.add(item.outputs.document)
      const batch = mode === 'free' && item.orchestrated ? groups.get(index) : undefined
      if (!batch) out.push(<RouteCard key={'route' + index} chatId={chatId} chatMode={mode} index={index} item={item}
        run={item.run ? runStates?.[item.run] : undefined} />)
      else if (batch.length) out.push(<AgentGroup key={batch[0].id} lanes={batch} chatId={chatId} />)
    } else if (item.role === 'assistant') {
      if (markFor(item) !== mark) { flush(); mark = markFor(item) }
      const calls = item.tool_calls || []
      const batch: TranscriptItem[] = []
      while (steps[i + 1]?.item.role === 'tool' && steps[i + 1].item.chain === item.chain) batch.push(steps[++i].item)
      const { paired: results, unused } = pairTools(calls, batch, item.work_update)
      // A step that only started work draws nothing (its card says it): no empty Assistant mark under the card.
      // The call that put questions under this reply is drawn as its card, below. One the harness refused (the
      // Assistant corrects it in its next step) draws nothing: its questions were never put to the user.
      // A result coming back draws nothing either: its card says it. Nor does a step that has no line (toolLine).
      const hidden = (call: NonNullable<TranscriptItem['tool_calls']>[number], n: number) => (live || groups.size > 0) && call.function?.name === 'delegate'
        || call.function?.name === 'ask_user' || mode === 'free' && isResult(call, results[n]?.content) || !toolLine(call, results[n]?.content)
      const offered = item.run && runStates?.[item.run]?.offer
      if (!item.thinking && !item.content && !item.questions && calls.length && calls.every(hidden) && !unused.size && !offered) continue
      const final = isReply(item) && !live
      const said = item.content && (() => {
        const kind = final || item === current ? 'answer' : 'interim'
        // The same elements from its first word until the reply is saved: what the reader opened or selected in it stays.
        const replyFolder = folderOf?.(item.chain) ?? null
        if (live?.writing) return <ReplyFolder.Provider value={replyFolder}><StreamingMarkdown text={item.content} className={kind} /></ReplyFolder.Provider>
        const body = item.investigation_id ? <InvestigationReport content={item.content} chatId={chatId} synthesis={item.synthesis} covered={item.synthesis_steps} />
          : <ReportJobs.Provider value={reportedIn(item, behind?.get(index))}><Markdown className={kind} fromEnd={!(fromStart && final)} atOnce={atOnce} ticks={!!item.typo_rows} tickRows={item.typo_rows} onSendTicked={final && !item.discarded ? onSend : undefined}>{item.content}</Markdown></ReportJobs.Provider>
        const drawn = <ReplyFolder.Provider value={replyFolder}>{body}</ReplyFolder.Provider>
        return final && mode === 'free' ? <div className="reply-quotable" data-reply={index}>{drawn}</div> : drawn
      })()
      const length = final && item.stats?.done_reason === 'length'
      const under = !!item.questions || index === officeIndex || !!offered || length
      const eventOf = (n: number) => desktop ? presentation(results[n]?.code_event) : null
      // The list of steps shows once, where it was last brought up to date.
      const movedOn = (call: (typeof calls)[number], n: number) => call.function?.name === 'update_plan' && eventOf(n)?.kind === 'update_plan' && results[n] !== progress.get(item.chain)
      const reported = desktop && presentation(item.code_event)
      const review = reported && reported.kind === 'report_code_findings' && reported.independent ? reported : null
      if (item.thinking) {
        thoughts.set(item.chain, (thoughts.get(item.chain) || 0) + 1)
        thought = withThought(thought, item.thinking, partName(item.chain, thoughts.get(item.chain)))
        const next = steps[i + 1]?.item
        const joins = next ? next.role === 'assistant' && next.chain === item.chain && markFor(next) === mark && (!!next.thinking || awaited && next === current && !next.content) : awaited
        if (joins && !said && !under && !review && !unused.size && calls.every((call, n) => hidden(call, n) || movedOn(call, n))) {
          // The lines around a place the list left stay as they are, with what the reader opened there.
          if (calls.some(movedOn)) closeRun()
          continue
        }
      }
      // What the step thought, said and did: in the block of the step, or each in its place among the lines of work.
      const step: ReactElement[] = []
      const place = (element: ReactElement, kind: 'block' | 'line' | 'fold' = 'block') => {
        if (!lines) step.push(element)
        else if (kind === 'fold') group.push(element)
        else if (kind === 'line') { closeGroup(); run.push(element) }
        else { closeRun(); blocks.push(element) }
      }
      if (item.thinking) {
        if (lines) (group.length ? group : run).push(<ThoughtLine key={'thought' + index} line={thought.names} texts={thought.texts}
          since={item === current ? live?.thinking?.since : undefined} />)
        else step.push(<Thinking key="thinking" name={thought.names} text={thought.texts} />)
        thought = NO_THOUGHTS
      }
      if (lines && said && !final) place(<div key={'said' + index} className="step">{said}</div>)
      if (review) place(<CodeCard key={'review' + index} name={partName(item.chain, 'review')} event={review} />)
      calls.forEach((call, n) => {
        const name = call.function?.name ?? '', result = results[n], key = index + ':' + n, part = partName(item.chain, call.id)
        const event = eventOf(n)
        if (event && event.kind === name) {
          if (event.kind !== 'update_plan') place(<CodeCard key={key} name={part} event={event} />)
          else if (!movedOn(call, n)) place(<CodeCard key={'steps' + item.chain} event={event} live={!!live?.writing} open={!!live} />)
          else closeRun()
          return
        }
        if (hidden(call, n)) return
        if (lines && isDesktopWork(call)) {
          place(<DesktopLine key={key} chat={chatId} turn={item.chain} line={part} call={call} result={result} />, call.function.name === 'propose_commit' ? 'block' : canFold(call) ? 'fold' : 'line')
          return
        }
        // Each step in words; what it found is folded under it only when it reads as text. A card of the desktop app is
        // drawn from its checked record only, never from the call's arguments.
        const note = !desktop && CARD_TOOLS.has(name) ? 'Shown in the desktop app' : ''
        if (lines) {
          place(<StepLine key={key} line={part} call={call} result={result} note={note} />, 'line')
          return
        }
        const line = [toolLine(call, result?.content), note].filter(Boolean).join(' · '), found = stepFound(call, result?.content)
        step.push(found ? <Collapse key={key} name={part} className="tool-step" summary={<span className="tool-line">{line}</span>}>
          {found.markdown ? <Markdown>{found.markdown}</Markdown> : <pre className="plain">{found.output}</pre>}
        </Collapse> : <p key={key} className="tool-step tool-line">{line}</p>)
      })
      ;[...unused].forEach((result, n) => {
        if (QUIET_TOOLS.has(result.tool_name || '')) return
        const words = (result.tool_name || 'Tool') + ' result · Unmatched', body = <pre className="plain">{result.content}</pre>
        place(lines ? <WorkLine key={'unmatched' + index + ':' + n} mark={<Square variant="uncertain" />} purpose={words}>{body}</WorkLine>
          : <Collapse key={'unmatched' + n} className="tool-step" summary={<span className="tool-line">{words}</span>}>{body}</Collapse>, 'line')
      })
      const files = [...(delivered?.get(index)?.values() || [])].filter(outputs => !above.has(outputs.document!))
      above.clear()
      if (lines && !(final && said) && !under) continue
      closeRun()
      blocks.push(
        <div key={index} className="step">
          {step}
          {(final || !lines) && said}
          {item.questions && (index === openCard && onCard && !item.discarded
            ? <QuestionCard key={cardDraft} chat={chatId} draft={cardDraft} reply={index} questions={item.questions} returned={returned?.answers?.items} onSend={onCard} />
            : <AskedQuestions questions={item.questions} />)}
          {index === officeIndex && officeCard}
          {final && item.content && [...new Set([...steps.filter(step => step.item.role === 'route' && step.item.mode === 'writeup'
            && step.item.job_id && !step.item.chain).map(step => step.item.job_id!), ...(reviewOffers?.get(index) || [])])]
            .map(job => <ReviewOffer key={job} job={job} past={!last} />)}
          {files.map(outputs => <div key={outputs.document} className="message-actions delivered-file">
            <span className="muted small">{outputs.document!.split('/').pop()}</span><RevisionActions outputs={outputs} /></div>)}
          {designed && onAnswer && index === lastReply && <SlidesAnswer kind={designKind}
            onYes={(label) => onAnswer(label, designKind === 'poster' ? 'write_poster' : 'write_slides')} />}
          {offered && runStates![item.run!].actions?.includes('start') && onOffer &&
            <ProofOffer onStart={() => onOffer(item.run!)} />}
          {final && item.content && <div className="message-actions">
            <CopyButton label="Copy" title="Copy this answer as Markdown, with its LaTeX source" text={item.content} />
            {behind?.has(index) && <LaneLinks lanes={behind.get(index)!} />}
          </div>}
          {length && <span className="message-time">The answer reached its length limit.</span>}
        </div>,
      )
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
          (card.status === 'stopped' || card.status === 'paused') && card.error && item.content === 'Not added to the conversation: ' + card.error)) continue
      if (isPause(item.content)) {
        // While paused, the line under the conversation says it once, with this time; afterwards this is history.
        if (index === hiddenPause) continue
        // Once the turn went on (later steps, or it runs again now), the pause is past: say it was resumed.
        // A later pause means this one was resumed in between.
        const resumed = running || steps.slice(i + 1).some(({ item: next }) => next.role !== 'notice' || isPause(next.content))
        blocks.push(<p key={index} className="notice notice-history">Paused{item.time && clock(item.time) ? ` at ${clock(item.time)}` : ''}{resumed ? ', then resumed' : ''}.</p>)
        continue
      }
      if (item.memory) {
        blocks.push(<MemoryNotice key={index} text={item.content} change={item.memory} chatId={chatId} />)
        continue
      }
      blocks.push(<p key={index} className={'notice' + (item.discarded ? ' notice-discarded' : '')}>{item.content}</p>)
    } else if (item.role === 'tool') {
      blocks.push(<Collapse key={index} className="tool-step" summary={<span className="tool-line">{item.tool_name || 'tool'} result</span>}><pre className="plain">{item.content}</pre></Collapse>)
    } else if (item.role === 'experiment') {
      blocks.push(<ExperimentFigures key={index} item={item} placed={placed} />)
    }
  }
  if (live) {
    closeGroup()
    if (live.now) run.push(<NowLine key="now" {...live.now} />)
    if (live.thinking && !current?.thinking) run.push(<ThoughtLine key="thinking" line={thought.names} texts={thought.texts} {...live.thinking} />)
  }
  closeRun()
  // The app's own lines: for what still waits or runs, in place while the lines above them grow, and for what a reply
  // that ended without being saved ran and changed, under the notice that says so.
  const native = live ? live.chain : desktop && unsaved && lastReply === undefined && blocks.length ? turnChain : undefined
  if (native) blocks.push(createElement('square-command-trace', { key: 'native', chat: chatId, turn: native }))
  if (officeCard && officeIndex === undefined) blocks.push(officeCard)
  flush()
  // The code blocks of these replies can be saved as files of the conversation's folder (Create file).
  return <BlockFileChat.Provider value={chatId}>{out}</BlockFileChat.Provider>
}

/** The workers whose results a reply gives, by the transcript index of that reply: the message that shows one's result
 * as written, else the first reply to the same message once the result was there (its card can be far above). */
function workersBehind(turns: Turn[], lanes: AgentLane[]) {
  const behind = new Map<number, { lane: AgentLane; name: string }[]>()
  const steps = turns.flatMap((turn) => turn.steps.map((step) => ({ ...step, turn })))
  const replies = steps.filter(({ item }) => isReply(item) && item.content && !item.discarded)
  for (const lane of lanes) {
    if (lane.status !== 'finished' && lane.status !== 'failed') continue
    const card = steps.find(({ item, index }) => lane.card_index == null ? item.role === 'route' && item.child_id === lane.id : index === lane.card_index)
    if (!card) continue
    const back = steps.filter(({ item }) => !!lane.run && item.work_update === lane.run.id).at(-1) || card
    const later = replies.filter((reply) => reply.index > back.index && !reply.item.worker && (card.item.chain ? reply.item.chain === card.item.chain : reply.turn === card.turn))
    const at = (replies.find((reply) => reply.item.worker === lane.id) || later[0])?.index
    if (at === undefined) continue
    const others = (behind.get(at) || []).filter((other) => pageKey(other.lane.page) !== pageKey(lane.page)), number = workerNumber(lanes, lane)
    behind.set(at, [...others, { lane, name: workerName(lane.mode) + (number ? ' ' + number : '') }])
  }
  return behind
}

/** The files written in this conversation, once each (the last version), by the transcript index of the reply that
 * offers them, where the reader is. For a worker's: the last reply to the message it was written for, which often comes
 * after other messages (its card shows it too). One the Assistant saved itself has no card: the first reply after it.
 * When that message has no reply after them (it was handed over to a newer one, or saved before chains), those of
 * their turn count instead. */
function deliveredFiles(turns: Turn[]) {
  const files = new Map<number, Map<string, NonNullable<TranscriptItem['outputs']>>>()
  const replies = turns.flatMap((turn) => turn.steps.filter(({ item }) => isReply(item) && item.content && !item.discarded).map((step) => ({ ...step, turn })))
  for (const turn of turns) for (const { item, index } of turn.steps) {
    const saved = item.role === 'tool' && item.tool_name === 'write_file'
    const outputs = item.role === 'route' ? item.outputs : saved ? savedFile(item.content) : null
    if (!outputs?.document) continue
    const later = replies.filter((reply) => reply.index > index), own = later.filter((reply) => item.chain && reply.item.chain === item.chain)
    const among = own.length ? own : later.filter((reply) => reply.turn === turn)
    const at = (saved ? among[0] : among.at(-1))?.index
    if (at !== undefined) files.set(at, (files.get(at) || new Map()).set(outputs.document, outputs))
  }
  return files
}

/** What the model started for a message, at which effort, with a way to cancel it. */
function RouteCard({ chatId, chatMode, index, item, run }: { chatId: string; chatMode: ChatMode; index: number; item: TranscriptItem; run?: CardRunState }) {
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
    ? { noun: 'a critique', label: workerName('critic'), cover: 'critic' as const }
    : item.orchestrated && mode === 'explore'
      ? { noun: 'an exploration', label: workerName('explore'), cover: 'explore' as const }
      : KINDS[kind]
  // New work always uses High: only an earlier card at another effort says which.
  const effort = kind === 'answer' || FIXED_EFFORT[mode as RouteMode] || !isLevel(item.effort) || item.effort === 'high' ? '' : `${effortLabel(item.effort)} effort`
  const act = async (action: () => Promise<unknown>) => {
    setActing(true)
    setError('')
    try { await action() } catch (reason) { setError((reason as Error).message) } finally { setActing(false) }
  }
  // Suggestions saved before jobs started on their own, and jobs that failed or were
  // cancelled before running, can be started (again) as the model chose them.
  const start = (activeMode: RouteMode) => act(() => {
    const effort = effortKind(activeMode)
    const limits = effort && app.status ? effortLimits(effort, app.status.defaults) : undefined
    return api.startRoute(chatId, index, { model: app.selectedModel?.id, mode: activeMode, request: item.request || '', files: item.files || [], limits: limits as Record<string, number> | undefined })
  })

  const runButton = (action: RunAction) => act(() => runAction(chatId, item.run!, action, run?.version ?? 0,
    action === 'start' || action === 'start_after' || action === 'run_now'
      ? { model: app.selectedModel?.id, reasoning_effort: currentThinking(app) ?? undefined } : {}))

  const task = taskById(app.snapshot, item.task)?.task
  // A card with a run takes its state from the run: it waits (for a slot, or for a file another run writes), works, pauses.
  const activity = routeActivity(item, app.snapshot)
  const queued = run ? run.state === 'waiting' : activity.queued
  const running = run ? run.state === 'running' || run.state === 'pausing' : activity.running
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
  const inputs = run?.after || []
  const waiting = inputs.filter(other => !['finished', 'failed', 'stopped', 'cancelled'].includes(other.state))
  const stopped = inputs.filter(other => other.state === 'stopped' || other.state === 'cancelled')
    .map(other => 'the ' + skillLabel(other.skill))
  const missing = inputs.filter(other => other.missing).map(other => 'the ' + skillLabel(other.skill))
  const names = [...waiting, ...(run?.wait_only || [])].map(other => `the ${skillLabel(other.skill)} (${other.state})`)
  const buttons = run?.state === 'proposed' && (waiting.length || stopped.length) ? APPROVAL_BUTTONS : RUN_BUTTONS
  let headline: string
  if (run?.state === 'proposed') {
    headline = `${info.label} suggested`
    variant = missing.length ? 'paused' : 'ready'
    if (missing.length) status = `Blocked: ${missing.join(' and ')} did not provide the required evidence.`
    else if (stopped.length) status = `On hold even once approved: ${stopped.join(' and ')} stopped.`
    else status = names.length ? `Needs approval. Waits for ${names.join(' and ')}` : 'Not started'
  }
  else if (run?.state === 'scheduled') {
    headline = `${info.label} scheduled`; variant = 'waiting'
    if (run.reason === 'predecessor_stopped') {
      status = `Waiting for you: ${stopped.join(' and ') || 'the work it waited for'}, which it waited for, was stopped.`
      variant = 'paused'
    } else if (run.reason === 'prerequisite_failed') {
      status = `Blocked: ${missing.join(' and ') || 'earlier work'} did not provide the required evidence.`
      variant = 'paused'
    } else if (run.reason === 'proof_not_accepted') {
      // The proof guard: the edit waits for the user's decision, and Run now writes what was found, marked as such.
      status = 'Waiting for you: the proof it waited for was not validated by its review. The file is unchanged.'
      variant = 'paused'
    } else if (run.reason === 'due') status = (run.actions || []).includes('run_now') ? 'Ready to start' : 'Starting…'
    else status = names.length ? `Starts after ${names.join(' and ')}` : 'Starts after the current work'
  }
  else if (run?.state === 'cancelled') {
    // `skipped`: what came before it left nothing for it to do. Nobody cancelled it.
    headline = `${info.label} ${run.reason === 'skipped' ? 'no longer needed' : 'cancelled'}`; variant = 'spent'
    status = run.reason === 'expired' ? 'No longer offered: you moved on.' : run.reason === 'skipped' ? 'Not started' : 'Cancelled'
  }
  else if (mode === 'critic' && item.status !== 'done' && !queued && !running) { headline = 'Critique retired'; status = ''; variant = 'spent' }
  else if (item.status === 'proposed') { headline = `${info.label} suggested`; status = 'Not started'; variant = 'ready' }
  else if (item.status === 'failed') { headline = item.orchestrated ? `${info.label} did not finish` : `Could not start ${info.noun}`; variant = 'error' }
  else if (item.status === 'cancelled') { headline = `${info.label} cancelled`; status = 'Removed from the queue'; variant = 'spent' }
  else if (queued) {
    headline = `${info.label} queued`; variant = 'ready'
    const target = run?.reason === 'file' ? run.target : undefined
    status = target ? `Waits for ${target.holder_skill ? 'the ' + skillLabel(target.holder_skill) : 'another job'} to finish writing ${target.path ? displayPath(target.path) : 'its file'}`
      : 'Starts when a chat slot opens'
  }
  else if (run?.state === 'pausing') { headline = `Pausing ${info.noun}`; status = 'At the next checkpoint'; variant = 'running' }
  else if (run?.state === 'paused') { headline = `${info.label} paused`; status = run.reason === 'interrupted' ? 'Paused when the interface stopped; Resume continues it' : 'Resume continues it'; variant = 'paused' }
  else if (running && task?.state === 'pausing') { headline = `Stopping ${info.noun}`; status = 'At the next checkpoint'; variant = 'running' }
  else if (running) { headline = kind === 'answer' && !item.orchestrated ? 'Answering here' : kind === 'check' && !item.orchestrated ? 'Checking references' : `${item.job_id || item.orchestrated ? 'Running' : 'Starting'} ${info.noun}`; status = ''; variant = 'running' }
  else if (item.status === 'stopped' || item.status === 'paused') { headline = kind === 'answer' && !item.orchestrated ? 'The answer was stopped' : `${info.label} stopped`; status = status || 'Paused'; variant = 'paused' }
  else if (item.orchestrated && item.status === 'done') { headline = `${info.label} returned`; if (!item.job_id) { status = ''; variant = 'ready' } }
  else if (item.orchestrated) { headline = `${info.label} awaiting resume`; status = 'Paused'; variant = 'paused' }
  else if (kind === 'answer') { headline = 'Answered below'; status = ''; variant = 'complete' }
  else if (kind === 'check') { headline = 'References checked below'; status = ''; variant = 'complete' }
  else { headline = info.label }
  return (
    <><div className={'entry route route-' + (item.status || 'proposed')} data-run={item.run}>
      <span className={`in-margin speaker speaker-model mode-${info.cover}`} title={info.label}><Glyph mode={info.cover} /></span>
      <div className="route-card route-auto">
        <div className="route-line">
          <Square variant={variant} size={14} />
          <p className="route-title">{headline}</p>
          {effort && <span className="route-effort">{effort}</span>}
          {status && <span className="route-status">{status}</span>}
        </div>
        <div className="route-actions">
          {run ? (run.actions || []).map(action => (
            <button key={action} type="button" className={'btn btn-small' + (action === 'dismiss' ? ' btn-quiet' : '')}
              disabled={acting} title={buttons[action].title} onClick={() => runButton(action)}>
              {action === 'cancel' && <CloseIcon size={14} />} {buttons[action].label}</button>
          )) : (queued || running) && (
            <button type="button" className="btn btn-small" disabled={acting || task?.state === 'pausing'}
              title={queued ? 'Take it out of the queue' : item.orchestrated ? 'Pause the assistant and its current task; their work is saved' : 'Stop at the next checkpoint; the job is kept and can be resumed from its page'}
              onClick={() => act(() => queued ? api.cancelQueued(item.task!) : item.orchestrated ? api.pause(item.task!) : api.cancelRoute(chatId, index))}>
              {item.orchestrated && running ? <PauseIcon size={14} /> : <CloseIcon size={14} />} {item.orchestrated && running ? 'Pause assistant' : 'Cancel'}
            </button>
          )}
          {item.outputs?.revision ? <RevisionActions outputs={item.outputs} />
            : item.outputs?.document ? <DocumentActions outputs={item.outputs} />
            : item.job_id && outputs && <JobDownloads job={item.job_id} outputs={outputs} lead={!queued && !running}
              partial={item.status === 'stopped' || item.status === 'paused' || !!research?.has_preliminary || research?.status === 'partial'} />}
          {link && <a className="btn btn-small btn-quiet" href={link.url}>{link.label}</a>}
          {mode !== 'critic' && mode !== 'free' && !item.orchestrated && !item.planned && ['proposed', 'failed', 'cancelled'].includes(item.status || '') && (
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
        {item.outcome && item.outcome !== error && !((item.status === 'stopped' || item.status === 'paused') && error && item.outcome.includes(error)) &&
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
  // A PDF opens in the app's viewer beside the conversation (a click with a modifier still opens a browser tab).
  const openPdf = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (display !== 'document' || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (openResult(artifact.artifact_id)) event.preventDefault()
  }
  return (
    <p className="experiment-file">
      <FileIcon size={14} /> <a href={artifact.url} target="_blank" rel="noopener noreferrer" onClick={openPdf}>{artifact.filename}</a>
      <span className="muted small"> · {display === 'document' ? 'PDF' : artifact.mime_type}
        {artifact.bytes ? ` · ${Math.max(1, Math.round(artifact.bytes / 1024))} KB` : ''}</span>
    </p>
  )
}

/** The turn being written. While the assistant itself thinks (before its answer starts, and between its steps), its
 * logo is alive and a line says so with the time since the turn began; skills at work keep their own square.
 * `agentsWorking`: a turn that waits for agents (an investigation's) leaves its thinking to their cards meanwhile; the
 * Assistant's own reply never waits for its jobs and gets false. */
function LiveTurnView({ live, mode, investigating, agentsWorking, waitingForOutput, running, started }: {
  live: LiveTurn; mode: ChatMode; investigating: boolean; agentsWorking: boolean; waitingForOutput: boolean; running: boolean; started: number
}) {
  const glyph = investigating ? 'investigate' : live.mode ?? mode
  const steps = agentsWorking ? live.steps.filter(step => !('progress' in step && step.progress)) : live.steps
  if (agentsWorking && !steps.length && !live.user && live.kind !== 'review') return null
  const last = steps.at(-1)
  const current = last?.type === 'call' && !last.done ? last : null
  const thinking = running && !agentsWorking && !current?.text && !commandActivity(live)
  const word = waitingForOutput && !steps.length ? 'Waiting for the model' : 'Thinking'
  const user = live.kind === 'message' && live.user && <UserMessage item={{ role: 'user', content: live.user, time: '' }} />
  if (mode === 'free' && live.chain && !investigating && globalThis.customElements?.get('square-command-trace')) {
    // The app's own line stands for a command or an edit from the moment it exists.
    const now = last?.type === 'notice' && last.progress && !last.command_phase ? last : undefined
    return <div className="turn turn-live">
      {user}
      <UnsavedReply chatId={live.chat} chain={live.chain} steps={steps} writing thinking={thinking ? { since: started, word } : undefined} now={now} />
    </div>
  }
  // The time shows beside the thoughts while they stream, and on a line of its own when there are none to show.
  const thoughts = thinking && current?.thinking ? current : null
  // The agents block above already shows each delegated task with its own state.
  const shows = (step: LiveStep) => step.type === 'call' ? !!(step.thinking || step.text) : step.type !== 'tool' || !step.text.startsWith('Delegating a mathematical task')
  // Thoughts with nothing to show between them are one, in the place of the last (as in ModelSteps).
  let thought = NO_THOUGHTS, counted = 0
  const read = steps.map((step, index) => {
    if (step.type !== 'call' || !step.thinking) return NO_THOUGHTS
    const all = withThought(thought, step.thinking, partName(live.chain, ++counted)), next = steps.slice(index + 1).find(shows)
    const joins = !step.text && next?.type === 'call' && !!next.thinking
    thought = joins ? all : NO_THOUGHTS
    return joins ? NO_THOUGHTS : all
  })
  return (
    <div className="turn turn-live">
      {user}
      <div className="entry message message-model">
        <ModelMark thinking={thinking} title={glyph === 'investigate' || glyph === 'check' ? workerName(glyph) : undefined} />
        <div className="message-body">
          {live.kind === 'review' && <p className="review-label">Fresh-context review in progress</p>}
          {steps.map((step, index) => !shows(step) ? null : step.type === 'call' ? (!read[index].texts.length && !step.text ? null :
            <div key={index} className="step">
              <Thinking name={read[index].names} text={read[index].texts} live={step === thoughts} since={step === thoughts ? started : undefined} />
              {step.text && <ReplyFolder.Provider value={mode === 'free' ? '' : null}><StreamingMarkdown text={step.text} className="answer" /></ReplyFolder.Provider>}
            </div>
          ) : step.type === 'tool' ? (
            <p key={index} className="tool-line tool-live">{step.text}</p>
          ) : step.type === 'result' ? (
            <p key={index} className="tool-result-live">{step.text}</p>
          ) : step.type === 'experiment' ? (
            <ExperimentFigures key={index} item={step.item} />
          ) : (
            <p key={index} className="notice">{step.text}</p>
          ))}
          {thinking && !thoughts && <ThinkingLine word={word} since={started} />}
        </div>
      </div>
    </div>
  )
}

/** What goes on in a reply that is not saved yet: whether it is being written (until its saved text takes its place), its
 * thinking, since when, and the step under way. */
type Unsaved = { chain: string; writing?: boolean; thinking?: { since: number; word: string }; now?: { text: string; reading?: Record<string, unknown> } }
const NO_CARDS = new Map<number, AgentLane[]>()
const NO_JOBS: string[] = []

/** The job whose report a message shows as it was written. The Assistant's own words speak of the files as they are. */
function reportedIn(item: TranscriptItem, behind?: { lane: AgentLane }[]) {
  const lane = item.worker ? behind?.find(({ lane }) => lane.id === item.worker)?.lane : undefined
  return lane?.job_id ? [lane.job_id] : NO_JOBS
}
/** The text of such a reply was on the page whole while it was written: it is not drawn in pieces when it stops there. */
const whole = () => true

/** A reply of the desktop app that is not saved, in the lines its conversation will keep: it is being written, is paused,
 * waits for a command, or ended without an answer. */
function UnsavedReply({ chatId, folder = '', steps, ...live }: Unsaved & { chatId: string; folder?: string; steps: LiveStep[] }) {
  const { chain } = live
  const items = steps.flatMap((step): TranscriptItem[] => {
    if (step.type === 'experiment') return [step.item]
    if (step.type === 'call') return [{ role: 'assistant', content: step.text, thinking: step.thinking, tool_calls: step.done?.map(({ call }) => call),
      mode: 'free', chain, time: '' }, ...(step.done || []).map(({ result }) => result)]
    return step.type === 'notice' && !step.progress ? [{ role: 'notice', content: step.text, chain, time: '' }] : []
  })
  return <ModelSteps steps={items.map((item, index) => ({ item, index }))} mode="free" chatId={chatId} groups={NO_CARDS} hiddenPause={-1} running last atOnce={whole} live={live} folderOf={() => folder} />
}

/** An attached file (path relative to the open folder): a click opens it in the viewer, beside the conversation; in the
 * message box, where a chip can also be removed (`children`), a double click does. */
function AttachedChip({ path, size = 13, upload, children }: { path: string; size?: number; upload?: string; children?: ReactNode }) {
  const { status } = useApp()
  const route = useRoute()
  const fromRoot = (status?.workspace_path ? status.workspace_path + '/' : '') + path
  const preview = upload ? api.pendingUploadUrl(upload) : viewHref(route, fromRoot)
  const downloadDraft = !!upload && /\.(docx|xlsx)$/i.test(path)
  const label = downloadDraft ? 'Download draft attachment' : 'View'
  if (!children) return <a className="chip chip-viewable chip-static" href={preview} title={'Open ' + path} onClick={(event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    openFile(fromRoot)
  }}><FileIcon size={size} /><span>{displayPath(path)}</span></a>
  return (
    <span className="chip chip-viewable" title={`${path} (double-click to ${downloadDraft ? 'download' : 'view'})`}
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
