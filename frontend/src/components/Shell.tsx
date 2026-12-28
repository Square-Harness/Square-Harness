// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { readAhead } from '../chatAhead'
import { useEffect, useEffectEvent, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { api, ApiError, type Account, type ChatListItem, type TaskSummary, type TesterAllowance } from '../api'
import { activeTasks, assistantStep, chatWork, commandActivity, concurrencyLimits } from '../concurrency'
import { chatDeleteBlocked } from '../chatDeletion'
import { ago, count, day, elapsed, findFolded, plural } from '../format'
import { MODES } from '../modes'
import { setPanelHidden } from '../panels'
import { href, notebook, projectHref, type Mode, type Route } from '../router'
import { conversationAction, currentThinking, deleteConversation, refreshConversationState, refreshLists, refreshStatus, runAction, useApp, useNow, type AppState } from '../store'
import { BrandMark, JobModel } from './ModelMark'
import { ModelPicker } from './ModelPicker'
import { ReasoningLevels } from './ReasoningMenu'
import { openProject, ProjectNav } from './Projects'
import { ErrorNote, Meter, Modal } from './common'
import { MemorySettings } from './Memory'
import { PersonalizationSettings } from './Personalization'
import { FolderBrowser } from './FolderBrowser'
import { Inline, MathMacrosProvider } from './Markdown'
import { Glyph } from './Glyph'
import { ChevronIcon, CloseIcon, FileIcon, FolderIcon, InfoIcon, MenuIcon, MoreIcon, NotesIcon, PanelLeftIcon, PauseIcon, PencilIcon, PhoneIcon, PlusIcon, ProjectIcon, SearchIcon, SlidersIcon, StackIcon, StopIcon, TrashIcon } from './Icons'
import { clearDrafts } from '../drafts'
import { ScrollThumb } from './ScrollThumb'
import { CountSquares, proofLook, researchLook, reviewStatusLook, Square } from './Square'
import { VARIANT_NAMES, VERDICTS } from '../review'
import { runWords } from '../agents'
import { workerName } from '../modeCalls'

export { BrandMark }

/** Resolve a task destination for active and queued work. */
export function taskMode(task: TaskSummary | null, app: AppState): Mode | null {
  if (!task) return null
  if (task.kind === 'proof') return 'prove'
  if (task.kind === 'research') {
    const job = app.research?.find((item) => item.id === task.target)
    return job ? job.kind : /^(Review|Proof Check|Typo Check)\b/.test(task.label) ? 'referee' : task.label.startsWith('Writing Style') ? 'style' : /^(Write-Up|Summary)/.test(task.label) ? 'writeup' : 'literature'
  }
  const chat = app.chats?.find((item) => item.id === task.target)
  return chat ? chat.kind : null
}

export function taskHref(task: TaskSummary, app: AppState) {
  const mode = taskMode(task, app) || (task.kind === 'proof' ? 'prove' : 'free')
  return href(mode, task.target)
}

function ReviewTally({ reviews }: { reviews: Partial<Record<string, number>> }) {
  const order = ['no_issue_found', 'issues_found', 'uncertain', 'review_unavailable']
  const shown = order.filter((status) => reviews[status])
  if (!shown.length) return null
  return (
    <span className="tally">
      {shown.map((status) => (
        <span key={status} className="tally-item" title={`${reviews[status]} ${reviewStatusLook(status).label.toLowerCase()}`}>
          <Square variant={reviewStatusLook(status).variant} size={11} />{reviews[status]}
        </span>
      ))}
    </span>
  )
}

/** Hiding or showing the list removes the button that was pressed: the focus goes to the one that replaces it. */
function focusSoon(selector: string) {
  requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector<HTMLElement>(selector)?.focus()))
}

function HistoryMark({ mode }: { mode: Mode }) {
  if (mode === 'free') return <BrandMark size={30} />
  return <span className={`history-mark mode-${mode}`} aria-hidden="true"><Glyph mode={mode} /></span>
}

export function Sidebar({ route, account, reveal }: { route: Route; account: Account | null; reveal: () => void }) {
  const app = useApp()
  const info = MODES[notebook(route.mode)]
  const [query, setQuery] = useState('')
  const chats = info.kind === 'chat' || info.kind === 'free'
  // A job opened from its conversation ("Back to conversation") is that conversation's work: new work starts
  // there, so the standalone "New proof", "New review"… button is not offered beside it.
  const ofConversation = !!route.id && !!route.from && ['proof', 'research', 'writeup'].includes(info.kind)
  // From the search, the arrows go through the conversations and back, and Enter opens the first one found. An open
  // project lists all of its own above those.
  const walk = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const field = event.currentTarget.querySelector<HTMLInputElement>('.side-search-input')
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('.side-item')].filter((row) => !query.trim() || !row.closest('.side-projects'))
    const at = rows.indexOf(document.activeElement as HTMLElement), searching = !!field && document.activeElement === field
    if (!searching && at < 0) return
    const next = event.key === 'ArrowDown' ? rows[at + 1] : event.key === 'ArrowUp' && at >= 0 ? rows[at - 1] || field : event.key === 'Escape' && at >= 0 && query ? field : null
    if (next) { event.preventDefault(); event.stopPropagation(); next.focus() }
    // Only once the list shows what is typed: before that, its first conversation is another search's.
    else if (event.key === 'Enter' && searching && query.trim() && event.currentTarget.querySelector<HTMLElement>('.side-conversations')?.dataset.found === query.trim()) { event.preventDefault(); rows[0]?.click() }
  }
  return (
    <aside className="sidebar" aria-label={info.historyLabel} onKeyDown={walk}>
      <div className="sidebar-inner">
        <header className="side-head">
          <div className="side-title-row">
            <h1 className="side-title"><HistoryMark mode={info.mode} /><span>{info.historyLabel}</span></h1>
            <button type="button" className="icon-btn side-hide" title="Hide this list" aria-label="Hide this list"
              onClick={() => { setPanelHidden('sidebar', true); focusSoon('.side-spine') }}>
              <PanelLeftIcon />
            </button>
          </div>
          {/* With a project open, a new conversation starts in it (its page). */}
          {!ofConversation && <a className="btn btn-block side-new" href={info.kind === 'free' && app.projects?.some((project) => project.id === app.projectFilter)
            ? projectHref(app.projectFilter) : href(info.mode)}><PlusIcon size={16} /> {info.newLabel}</a>}
          {chats && <ChatSearch value={query} onChange={setQuery} reveal={reveal} />}
        </header>
        <div className="side-list">
          <ScrollThumb />
          <ErrorNote>{app.listError}</ErrorNote>
          {/* Projects come first; the open one holds its conversations, the list below keeps the others. */}
          {info.kind === 'free' && <ProjectNav nest={(project) =>
            <ChatRows route={route} app={app} chats={(app.chats || []).filter((chat) => chat.project_id === project.id)} nested />} />}
          {chats ? <ChatSideList route={route} app={app} query={query} /> : <SideList route={route} app={app} />}
        </div>
        <WorkspacePanel about={route.mode === 'about'} account={account} />
      </div>
    </aside>
  )
}

/** What is left of the list once it slides away: the notebook's spine, to pull it back. */
export function SideSpine({ route, onOpen }: { route: Route; onOpen?: () => void }) {
  const app = useApp()
  const info = MODES[notebook(route.mode)]
  const running = activeTasks(app.snapshot).length > 0
  return (
    <button type="button" className="spine side-spine" onClick={() => { if (onOpen) { onOpen(); return } setPanelHidden('sidebar', false); focusSoon('.side-hide') }}
      title={`Show the ${info.historyLabel} list`} aria-label={`Show the ${info.historyLabel} list`}>
      <ChevronIcon size={16} />
      <HistoryMark mode={info.mode} />
      <span className="spine-text">{info.historyLabel}</span>
      {running && <Square variant="running" size={12} label="The model is working" />}
    </button>
  )
}

function SideList({ route, app }: { route: Route; app: AppState }) {
  const info = MODES[notebook(route.mode)]
  if (info.kind === 'proof') {
    if (!app.proofs) return <p className="side-empty muted">Loading…</p>
    if (!app.proofs.length) return <p className="side-empty muted">{info.empty}</p>
    return (
      <>
        {app.proofs.map((job) => {
          const look = proofLook(job.status, job.running, job.version)
          return (
            <a key={job.id} href={href('prove', job.id)} className={'side-item' + (route.id === job.id ? ' side-item-active' : '')}>
              <Square variant={look.variant} label={look.label} />
              <span className="side-body">
                <span className="side-name"><Inline unlinked mathProse limit={110}>{job.title}</Inline></span>
                <span className="side-meta">
                  {job.version === 2
                    ? <><span>Attempt {job.rounds.used} of {job.rounds.limit}</span><CountSquares used={job.rounds.used} limit={job.rounds.limit} running={job.running} /></>
                    : <span title="Made by the v0.4 engine; readable, not resumable">v0.4 job</span>}
                  <ReviewTally reviews={job.reviews} />
                  <span className="side-time">{ago(job.updated_at)}</span>
                </span>
              </span>
            </a>
          )
        })}
      </>
    )
  }
  if (!app.research) return <p className="side-empty muted">Loading…</p>
  const jobs = app.research.filter((job) => job.kind === info.mode)
  if (!jobs.length) return <p className="side-empty muted">{info.empty}</p>
  return (
    <>
      {jobs.map((job) => {
        const look = researchLook(job.status, job.running, job.kind)
        return (
          <a key={job.id} href={href(info.mode, job.id)} className={'side-item' + (route.id === job.id ? ' side-item-active' : '')}>
            <Square variant={look.variant} label={look.label} />
            <span className="side-body">
              <span className="side-name"><Inline unlinked limit={110}>{job.title}</Inline></span>
              <span className="side-meta">
                {job.variant && <span className="side-variant">{VARIANT_NAMES[job.variant]}</span>}
                <span>{job.verdict ? VERDICTS[job.verdict]?.label || look.label : look.label}</span>
                <span className="side-time">{ago(job.updated_at)}</span>
              </span>
            </span>
          </a>
        )
      })}
    </>
  )
}

/** Text with the part a search matched marked; plain text only (titles with mathematics stay typeset). */
/** A title without LaTeX: its match can be highlighted (one with LaTeX is typeset whole). */
const plainTitle = (title: string) => !/[$\\]/.test(title)

function Highlighted({ text, query }: { text: string; query: string }) {
  const found = findFolded(text, query)
  if (!found) return <>{text}</>
  return <>{text.slice(0, found[0])}<mark className="search-mark">{text.slice(found[0], found[1])}</mark>{text.slice(found[1])}</>
}

/** Search the saved conversations by title and messages; the server answers with an excerpt per match. */
function useChatSearch(query: string, revision: unknown) {
  const [result, setResult] = useState<{ query: string; chats: ChatListItem[]; truncated: boolean } | null>(null)
  const [error, setError] = useState('')
  const latest = useRef(0)
  const wanted = query.trim()
  useEffect(() => {
    if (!wanted) { setResult(null); setError(''); return }
    const ticket = ++latest.current
    const timer = window.setTimeout(() => {
      api.chats(wanted).then((value) => {
        if (ticket === latest.current) { setResult({ query: wanted, chats: value.chats, truncated: !!value.truncated }); setError('') }
      }, (reason: Error) => { if (ticket === latest.current) setError(reason.message) })
    }, 250)
    return () => window.clearTimeout(timer)
  }, [wanted, revision])
  return { result: wanted ? result : null, searching: !!wanted && result?.query !== wanted && !error, error: wanted ? error : '' }
}

/** `reveal`: brings the list back when it is folded or off the screen. */
function ChatSearch({ value, onChange, reveal }: { value: string; onChange: (value: string) => void; reveal: () => void }) {
  const input = useRef<HTMLInputElement>(null)
  const show = useEffectEvent(reveal)
  useEffect(() => {
    // Ctrl+K or Cmd+K focuses the search, as in most applications.
    const key = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k'
          && ![...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].some((dialog) => !dialog.contains(input.current))) {
        event.preventDefault()
        const field = input.current
        const seen = !!field && getComputedStyle(field).visibility === 'visible' && [...field.getClientRects()].some((box) => box.right > 0)
        if (!seen) { show(); focusSoon('.side-search-input') }
        field?.focus()
        field?.select()
      }
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [])
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
  return (
    <div className="side-search" role="search">
      <SearchIcon size={15} />
      <input ref={input} type="search" className="side-search-input" value={value} maxLength={200}
        placeholder="Search conversations" aria-label="Search conversations by title or message"
        aria-keyshortcuts={mac ? 'Meta+K' : 'Control+K'} title={`Search titles and messages (${mac ? '⌘K' : 'Ctrl+K'})`}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Escape' && value) { event.preventDefault(); event.stopPropagation(); onChange('') } }} />
      {value ? <button type="button" className="icon-btn side-search-clear" aria-label="Clear the search" title="Clear the search"
        onClick={() => { onChange(''); input.current?.focus() }}><CloseIcon size={14} /></button>
        : <kbd className="side-search-key" aria-hidden="true">{mac ? '⌘K' : 'Ctrl K'}</kbd>}
    </div>
  )
}

function ChatSideList({ route, app, query }: { route: Route; app: AppState; query: string }) {
  const search = useChatSearch(query, app.chats?.map((chat) => chat.id + chat.updated_at).join(' '))
  // Every conversation lives here, including critiques and explorations from earlier versions.
  if (!app.chats) return <p className="side-empty muted">Loading…</p>
  const project = app.projects?.find((item) => item.id === app.projectFilter)
  const searching = !!query.trim()
  // A conversation in a project is listed only under that project (Projects, above). A project that is no longer
  // listed leaves its conversations here; while the projects load, a conversation with a project waits for them.
  const projectOf = (id?: string | null) => id ? (app.projects ? app.projects.find((item) => item.id === id) ?? null : true) : null
  // Search results keep the live list's rows (status, deletions) and add the server's excerpt; a search stays within
  // the open project.
  const live = new Map(app.chats.map((chat) => [chat.id, chat]))
  const hits = searching ? (search.result?.chats || []).flatMap((hit) => live.has(hit.id) ? [{ ...live.get(hit.id)!, match: hit.match }] : []) : []
  const chats = searching ? hits.filter((chat) => project ? chat.project_id === project.id : !projectOf(chat.project_id))
    : app.chats.filter((chat) => !projectOf(chat.project_id))
  // Outside a project, a search also shows the projects whose conversations or name match, with the titles of their
  // matching conversations; opening the project keeps the search, within it.
  const matched = new Map<string, typeof hits>()
  if (searching && search.result && !project) {
    for (const chat of hits) {
      const owner = projectOf(chat.project_id)
      if (owner && owner !== true) matched.set(owner.id, [...(matched.get(owner.id) || []), chat])
    }
    for (const item of app.projects || []) if (!matched.has(item.id) && findFolded(item.name, query)) matched.set(item.id, [])
  }
  const projects = (app.projects || []).filter((item) => matched.has(item.id))
  const inProjects = app.chats.some((chat) => projectOf(chat.project_id))
  const label = searching ? (project ? 'Matches in this project' : 'Matching conversations') : 'Conversations'
  return <>
    {projects.length > 0 && <section className="side-section side-project-matches" aria-label="Matching projects">
      <div className="side-label"><span>Matching projects</span></div>
      {projects.map((item) => <div key={item.id} className="project-block project-match">
        <div className="project-row">
          <button type="button" className="project-open" title={`Open ${item.name}`} onClick={() => openProject(item.id)}>
            <ProjectIcon size={16} />
            <span className="project-name">{plainTitle(item.name) ? <Highlighted text={item.name} query={query} /> : item.name}</span>
          </button>
        </div>
        {matched.get(item.id)!.length
          ? <ChatRows route={route} app={app} chats={matched.get(item.id)!} query={query} nested titles />
          : <p className="side-empty side-quiet side-nest">Its name matches.</p>}
      </div>)}
    </section>}
    <section className="side-section side-conversations" aria-label={label} data-found={searching ? search.result?.query : undefined}>
      {!(searching && search.result && projects.length && !chats.length) && <div className="side-label"><span>{label}</span></div>}
      {searching && <ErrorNote>{search.error}</ErrorNote>}
      {searching && search.searching && !search.result && <p className="side-empty muted" role="status">Searching…</p>}
      {searching && search.result && !chats.length && !projects.length && <p className="side-empty muted" role="status">
        No conversation{project ? ' in this project' : ''} mentions “{query.trim()}”.{project ? ' Close the project to search everywhere.' : ' Search looks in titles and messages.'}
      </p>}
      {searching && search.result?.truncated && <p className="side-empty muted small">Only the most recent conversations were searched. Use more specific words to search further.</p>}
      {!searching && !chats.length && <p className="side-empty muted">{inProjects ? 'Every conversation is in a project.' : MODES.free.empty}</p>}
      <ChatRows route={route} app={app} chats={chats} query={searching ? query : ''} />
    </section>
  </>
}

/** The state a conversation row reports with a square: its work running or queued. A conversation at rest shows the
 * start of its last answer, without a square. */
export function rowState(chat: ChatListItem, app: AppState, now: number) {
  const work = chatWork(app.snapshot, chat.id)
  if (chat.kind === 'free') return assistantRowState(chat, app, now, work)
  const running = (chat.agent_statuses || []).filter((agent) => agent.status === 'running')
  // An Assistant conversation's running time is its page state's (since its work began, Q13 of the stage-2
  // specification); another conversation's is its turn's.
  const since = app.conversationStates[chat.id]?.busy_since
  const started = since ? Date.parse(since) / 1000 : work.active?.task.started
  const working = running.length > 1 ? `${running.length} agents running` : running.length ? `${workerName(running[0].mode)} running`
    : work.active ? 'Answering' : ''
  if (working) return { variant: 'running' as const, text: working + (started ? ', ' + elapsed(now / 1000 - started) : '') }
  if (work.queued) return { variant: 'ready' as const, text: 'Queued' }
  return null
}

/** An Assistant conversation's row (7.5 of the stage-3 specification): "Answering" only while a reply is being
 * written; otherwise what its runs do, from its page state when this tab has one, else from the chat list's `work`. */
function assistantRowState(chat: ChatListItem, app: AppState, now: number, work: ReturnType<typeof chatWork>) {
  const state = app.conversationStates[chat.id]
  const since = (stamp?: string | null) => stamp ? ', ' + elapsed(now / 1000 - Date.parse(stamp) / 1000) : ''
  // Without its page state, the reply's own Task says so (not a job's, whatever runs beside it).
  const step = assistantStep(app.snapshot, chat.id)
  const command = commandActivity(step?.live)
  if (command) return command
  const stepLive = state ? !!state.step?.live : !!step
  if (stepLive) return { variant: 'running' as const, text: 'Answering' + (state?.step?.started_at ? since(state.step.started_at)
    : step ? ', ' + elapsed(now / 1000 - step.task.started) : '') }
  const running = state ? state.runs.filter((run) => run.state === 'running' || run.state === 'pausing').map((run) => run.skill)
    : chat.work?.running || []
  if (running.length) return { variant: 'running' as const, text: (running.length > 1 ? `${running.length} jobs running`
    : `${workerName(running[0])} running`) + since(state?.busy_since) }
  const count = (kind: 'paused' | 'scheduled' | 'waiting') => state ? state.runs.filter((run) => run.state === kind).length : chat.work?.[kind] || 0
  if (chat.asks) return { variant: 'ready' as const, text: 'Waiting for you' }
  if (count('waiting')) return { variant: 'ready' as const, text: 'Waiting for a slot' }
  if (count('paused') || chat.ended === 'paused') return { variant: 'paused' as const, text: 'Paused' }
  if (count('scheduled')) return { variant: 'waiting' as const, text: 'Scheduled' }
  if (work.queued) return { variant: 'ready' as const, text: 'Queued' }
  if (chat.ended === 'failed') return { variant: 'error' as const, text: 'Stopped by an error' }
  return null
}

/** Conversation rows: the title, then one line: the state with a square when there is one to report, else the start of
 * the last answer; and the day, unless work goes on. `titles`:
 * the title alone (the matching conversations of a project a search found). */
function ChatRows({ route, app, chats, query = '', nested = false, titles = false }: {
  route: Route; app: AppState; chats: (ChatListItem & { match?: string })[]; query?: string; nested?: boolean; titles?: boolean
}) {
  const [selected, setSelected] = useState<ChatListItem | null>(null)
  const [actions, setActions] = useState<ChatListItem | null>(null)
  const now = useNow()
  const opener = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (selected && app.chats && !app.chats.some((chat) => chat.id === selected.id)) setSelected(null)
  }, [app.chats, selected])
  if (nested && !chats.length) return <p className="side-empty side-quiet side-nest">No conversations yet. Start one from the project's page.</p>
  return (
    <div className={nested ? 'side-nest' : undefined}>
      {chats.map((chat) => {
        const state = rowState(chat, app, now)
        return (
          <MathMacrosProvider key={chat.id} definitions={chat.math_macros}>
          <div className={'side-chat-row' + (route.id === chat.id ? ' side-item-active' : '')}>
            <a href={href(chat.kind, chat.id)} className="side-item" aria-current={route.id === chat.id ? 'page' : undefined}
              onPointerEnter={() => { if (route.id !== chat.id) readAhead(chat.id) }} onPointerDown={() => { if (route.id !== chat.id) readAhead(chat.id) }}
              onFocus={() => { if (route.id !== chat.id) readAhead(chat.id) }}
              onClick={(event) => {
                // The row answers at once: it takes the open look and the conversation on screen dims, painted in
                // this frame; the address changes right after that paint. Drawing a conversation full of
                // mathematics takes about a tenth of a second, and a click with no answer meanwhile would feel stuck.
                if (route.id === chat.id || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
                event.preventDefault()
                const target = event.currentTarget.getAttribute('href') || href(chat.kind, chat.id)
                const marks: [Element | null | undefined, string][] = [
                  ...[...document.querySelectorAll('.side-chat-row.side-item-active')].map((row): [Element, string] => [row, 'side-item-leaving']),
                  [event.currentTarget.closest('.side-chat-row'), 'side-item-opening'],
                  [document.querySelector('.chat:not(.chat-start)'), 'chat-leaving'],
                ]
                marks.forEach(([element, name]) => element?.classList.add(name))
                // Drawing the new address, React writes the class of both rows again and removes the conversation
                // left, so these marks go with it. A node it kept as it was gives its mark back once that is drawn.
                const unmark = () => window.setTimeout(() => marks.forEach(([element, name]) => element?.classList.remove(name)), 0)
                requestAnimationFrame(() => window.setTimeout(() => {
                  if (window.location.hash === target) unmark(); else window.addEventListener('hashchange', unmark, { once: true })
                  window.location.hash = target
                }, 0))
              }}>
              <span className="side-body">
                <span className="side-name">{chat.notes && <span className="side-notes-mark" title={(/\.md$/i.test(chat.notes) ? 'The conversation of the notes ' : 'The conversation of the file ') + chat.notes}><FileIcon size={14} /></span>}
                  {query && plainTitle(chat.title) ? <Highlighted text={chat.title} query={query} /> : <Inline unlinked mathProse limit={110}>{chat.title}</Inline>}</span>
                {!titles && query && chat.match ? <span className="side-match"><Highlighted text={chat.match} query={query} /></span> : null}
                {!titles && <span className="side-meta">
                  {state ? <><Square variant={state.variant} size={12} /><span className="side-status">{state.text}</span></>
                    : <>
                      {chat.kind !== 'free' && <span className="side-kind" title="A conversation from an earlier version">{MODES[chat.kind].label}</span>}
                      {!(query && chat.match) && <span className="side-preview">{/^\s*(?:##\s*)?Investigation report\b/i.test(chat.preview || '') ? 'Investigation report' : chat.preview ? <Inline unlinked mathProse limit={80}>{chat.preview}</Inline> : 'No answer yet'}</span>}
                    </>}
                  {state?.variant !== 'running' && <time className="side-time" dateTime={chat.updated_at} title={new Date(chat.updated_at).toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' })}>{day(chat.updated_at, now)}</time>}
                </span>}
              </span>
            </a>
            <button type="button" className="icon-btn row-more" aria-label={`Conversation options: ${chat.title}`} title="Rename, move or delete"
              onClick={(event) => { opener.current = event.currentTarget; setActions(chat) }}>
              <MoreIcon size={17} />
            </button>
          </div>
          </MathMacrosProvider>
        )
      })}
      {actions && <ChatActionsDialog key={actions.id} chat={actions} app={app} onClose={() => setActions(null)} onDelete={() => { setSelected(actions); setActions(null) }} />}
      {selected && <DeleteChatDialog key={selected.id} chat={selected} app={app} opener={opener.current} onClose={() => setSelected(null)} />}
    </div>
  )
}

function ChatActionsDialog({ chat, app, onClose, onDelete }: { chat: ChatListItem; app: AppState; onClose: () => void; onDelete: () => void }) {
  const [title, setTitle] = useState(chat.title)
  const [project, setProject] = useState(chat.project_id || '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const blocked = chatDeleteBlocked(app.snapshot, chat.id)
  async function save() {
    if (!title.trim() || saving) return
    setSaving(true); setError('')
    try {
      if (title.trim() !== chat.title) await api.chatTitle(chat.id, title.trim())
      if (project !== (chat.project_id || '')) await api.chatProject(chat.id, project || null)
      refreshLists(); onClose()
    } catch (reason) { setError((reason as Error).message); setSaving(false); refreshLists() }
  }
  return <Modal title="Conversation options" icon={<PencilIcon />} onClose={saving ? undefined : onClose}>
    <form onSubmit={(event) => { event.preventDefault(); void save() }}>
      <label className="field"><span className="field-label">Title</span><input className="text-input" maxLength={120} value={title} onChange={(event) => setTitle(event.target.value)} /></label>
      <label className="field"><span className="field-label">Project</span><select value={project} disabled={blocked || saving} onChange={(event) => setProject(event.target.value)}>
        <option value="">No project</option>{app.projects?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
        <span className="field-hint">{blocked ? 'Wait for current work to finish before moving or deleting this conversation. You can still rename it.' : 'New turns use the notes of the project the conversation is in. Resuming paused work keeps its saved context.'}</span>
      </label>
      <ErrorNote>{error}</ErrorNote>
      <div className="modal-actions">
        <button type="button" className="btn btn-quiet btn-delete action-start" disabled={blocked || saving} onClick={onDelete}><TrashIcon size={15} /> Delete…</button>
        <button type="button" className="btn" disabled={saving} onClick={onClose}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={saving || !title.trim()}>{saving ? 'Saving…' : 'Save changes'}</button>
      </div>
    </form>
  </Modal>
}

function DeleteChatDialog({ chat, app, opener, onClose }: { chat: ChatListItem; app: AppState; opener: HTMLButtonElement | null; onClose: () => void }) {
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const body = useRef<HTMLDivElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const blocked = chatDeleteBlocked(app.snapshot, chat.id)
  useEffect(() => {
    if (deleting) body.current?.closest<HTMLElement>('[role="dialog"]')?.focus()
  }, [deleting])
  useEffect(() => {
    const dialog = body.current?.closest<HTMLElement>('[role="dialog"]')
    if (!dialog) return
    dialog.tabIndex = -1
    cancel.current?.focus()
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return
      const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      const first = buttons[0]
      const last = buttons[buttons.length - 1]
      if (!first) { event.preventDefault(); dialog.focus() }
      else if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault(); last.focus()
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === dialog)) {
        event.preventDefault(); first.focus()
      }
    }
    dialog.addEventListener('keydown', trap)
    return () => { dialog.removeEventListener('keydown', trap); if (opener?.isConnected) opener.focus() }
  }, [opener])
  async function remove() {
    if (blocked || deleting) return
    setDeleting(true)
    setError('')
    try { await deleteConversation(chat.id); onClose() }
    catch (reason) { setError((reason as Error).message); setDeleting(false) }
  }
  return (
    <Modal title="Delete conversation?" icon={<TrashIcon />} tone="danger" onClose={deleting ? undefined : onClose}>
      <div ref={body}>
        <p className="delete-chat-title"><strong><Inline>{chat.title}</Inline></strong></p>
        <p>The conversation and its messages will be permanently deleted. Saved proofs, reports and files will remain.</p>
        {blocked && <p className="muted">Pause this conversation or cancel its queued work before deleting it.</p>}
        <ErrorNote>{error}</ErrorNote>
        <div className="modal-actions">
          <button ref={cancel} type="button" className="btn" disabled={deleting} onClick={onClose}>Cancel</button>
          <button type="button" className="btn btn-delete" disabled={blocked || deleting} onClick={remove}>
            <TrashIcon size={16} /> {deleting ? 'Deleting…' : 'Delete conversation'}
          </button>
        </div>
      </div>
    </Modal>
  )
}

/** The workspace the agent works in (it has access to its files), shown above the text window; click to select another. */
export function WorkspaceSwitch() {
  const { status } = useApp()
  const [browsing, setBrowsing] = useState(false)
  if (!status) return null
  const folder = status.workspace.split('/').filter(Boolean).pop() || status.workspace
  return (
    <div className="workspace-switch">
      <button type="button" className="workspace-open" title={status.workspace + ': the active workspace, whose files the agent can access (click to select another)'} onClick={() => setBrowsing(true)}>
        <FolderIcon size={15} /><span>{folder}</span>
      </button>
      {browsing && <FolderBrowser onClose={() => setBrowsing(false)} />}
    </div>
  )
}

function PilotAllowance({ allowance, detailed = false }: { allowance: TesterAllowance; detailed?: boolean }) {
  const outputUnit = 1000 * Number(allowance.output_per_million)
  if (!Number.isFinite(outputUnit) || outputUnit <= 0) return null
  const hint = `Spending across all conversations, converted to output-equivalent tokens at the reference rate of $${allowance.output_per_million} per million. Charges depend on the model and provider. New calls stop once the allowance is spent.`
  const money = (nanos: number) => '$' + (nanos / 1e9).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
  return (
    <div className={detailed ? 'account-allowance' : undefined} title={hint}>
      {detailed && <div className="account-budget-title"><strong>Pilot allowance (USD)</strong><span>{money(allowance.limit_nanos)}</span></div>}
      <Meter label={detailed ? 'Output-equivalent tokens' : 'Pilot allowance'}
        used={allowance.charged_nanos / outputUnit / 1e6}
        limit={allowance.limit_nanos / outputUnit / 1e6} unit="M" decimals={3} title={hint} />
      {detailed && <dl className="account-usage">
        <div><dt>Used</dt><dd>{money(allowance.charged_nanos)}</dd></div>
        <div><dt>Remaining</dt><dd>{money(Math.max(0, allowance.limit_nanos - allowance.charged_nanos))}</dd></div>
      </dl>}
      <p className="muted small">Output-equivalent tokens: {count(allowance.charged_nanos / outputUnit)} used.</p>
      {detailed && <>
        <p className="muted small">{count(allowance.input_tokens)} input · {count(allowance.output_tokens)} output tokens, including thinking.</p>
        <p className="muted small">Each call is charged when it ends. New calls stop once the allowance is spent; calls already running finish.</p>
      </>}
    </div>
  )
}

function AccountMenu({ account, allowance }: { account: Account; allowance?: TesterAllowance | null }) {
  const menu = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (menu.current && !menu.current.contains(event.target as Node)) menu.current.open = false
    }
    // A restored document must reauthenticate before showing any saved history.
    const hide = () => { document.documentElement.style.visibility = 'hidden' }
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) { hide(); window.location.reload() }
    }
    document.addEventListener('pointerdown', dismiss)
    window.addEventListener('pagehide', hide)
    window.addEventListener('pageshow', restore)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('pageshow', restore)
      document.documentElement.style.visibility = ''
    }
  }, [])
  return (
    <details className="account-menu" ref={menu} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus() }
    }}>
      <summary className="account-button" title={account.email} aria-label={`Account for ${account.email}`}>
        <span className="account-avatar" aria-hidden="true">{account.email.slice(0, 1).toUpperCase()}</span>
        <span className="account-email">{account.email}</span>
        <span className="account-more" aria-hidden="true"><MoreIcon size={17} /></span>
      </summary>
      <div className="account-popover">
        <div className="account-heading"><span className="muted small">Signed in</span><strong>{account.email}</strong></div>
        {allowance ? <PilotAllowance allowance={allowance} detailed />
          : <p className="muted small">This account has no tester spending limit.</p>}
        <button type="button" className="btn btn-block" onClick={() => {
          document.documentElement.style.visibility = 'hidden'
          clearDrafts()
          window.location.replace('/cdn-cgi/access/logout')
        }}>Sign out</button>
      </div>
    </details>
  )
}

export function useHostedAccount(signedIn: boolean, instance?: string) {
  const [account, setAccount] = useState<Account | null>(null)
  const accountEmail = useRef<string | null>(null)
  useEffect(() => {
    if (!signedIn) return
    let current = true
    const load = () => { void api.account().then((value) => {
      if (!current) return
      if (accountEmail.current && (!value || accountEmail.current !== value.email)) {
        document.documentElement.style.visibility = 'hidden'
        clearDrafts()
        window.location.replace('/')
        return
      }
      accountEmail.current = value?.email || null
      setAccount(value)
    }).catch((error: unknown) => {
      if (current && accountEmail.current && error instanceof ApiError && [401, 403].includes(error.status)) {
        document.documentElement.style.visibility = 'hidden'
        clearDrafts()
        window.location.replace('/')
      }
    }) }
    const focus = () => { if (accountEmail.current) load() }
    load()
    window.addEventListener('focus', focus)
    return () => { current = false; window.removeEventListener('focus', focus) }
  }, [signedIn, instance])
  // Keep the last verified identity while the workspace is locked.
  return account
}

function WorkspacePanel({ about, account }: { about: boolean; account: Account | null }) {
  const app = useApp()
  const { status } = app
  const limits = concurrencyLimits(app.snapshot, status)
  const [parallel, setParallel] = useState(false)
  const [pairing, setPairing] = useState(false)
  const [personalization, setPersonalization] = useState(false)
  const [memory, setMemory] = useState(false)
  const hasAllowance = Boolean(status?.tester_allowance)
  useEffect(() => {
    if (!hasAllowance || app.auth !== 'ok') return
    const timer = window.setInterval(() => { void refreshStatus() }, 5000)
    return () => window.clearInterval(timer)
  }, [hasAllowance, app.auth])
  if (!status) return null
  const allowance = status.tester_allowance
  const thinking = currentThinking(app)
  const reachable = status.ollama.reachable
  const installed = status.ollama.models.includes(app.selectedModel?.id ?? status.model)
  const ollama = status.backend === 'ollama'
  // The saved status says nothing while the harness itself cannot be reached.
  const offline = app.connection === 'reconnecting'
  const ready = reachable && installed && !offline
  const modelNote = offline ? 'Harness not reachable' : !reachable ? (ollama ? 'Ollama is not reachable' : 'The model server is not reachable')
    : !installed ? (ollama ? 'Model is not installed' : 'Model is not served') : 'Model ready'
  const modelHint = offline ? 'Check that square-harness --gui is still running; this page reconnects by itself.'
    : status.defaults.api_profile === 'mistral' ? 'Check your Mistral connection and refresh the list of models.'
    : status.defaults.api_profile === 'compatible' ? 'Check the endpoint and test this model in desktop setup.'
    : !reachable ? (ollama ? 'Start ollama serve, then reload.' : 'Start the model server, then reload.')
    : ollama ? `Run ollama pull ${status.model}.` : `Serve ${status.model}, or restart with --model.`
  // A conversation that is only answering (no specialist yet) holds no place.
  const active = activeTasks(app.snapshot).filter((entry) => entry.task.slot !== false).length
  const queued = app.snapshot.queue.length
  return (
    <footer className="workspace">
      <div className="model-card">
        {app.selectedModel && status.model_choices ? <ModelPicker choices={status.model_choices} selected={app.selectedModel} profile={status.defaults.api_profile} /> : <>
          <span className={'model-dot' + (ready ? ' model-ok' : ' model-bad')} aria-hidden="true" />
          <span className="model-text" title={`${status.model} at ${status.host}: ${modelNote}`}>
            <span className="model-name">{!reachable && status.model_default ? 'No model connected' : status.model.split('/').pop()}</span>
            <span className={'model-state' + (ready ? '' : ' model-state-bad')}>{modelNote}</span>
          </span>
        </>}
        {status.lan && (
          <button type="button" className="icon-btn" title="Connect a phone" aria-label="Connect a phone" onClick={() => setPairing(true)}>
            <PhoneIcon size={16} />
          </button>
        )}
      </div>
      {/* A server without a list of models has no model menu to set the reasoning in. */}
      {thinking && !app.selectedModel && <ReasoningLevels level={thinking} />}
      {!ready && <p className="workspace-warning">{modelHint}</p>}
      <nav className="side-menu" aria-label="Settings and information">
        <button type="button" className="side-menu-item" title={`See running and queued work. ${active} of ${limits.chats} slots in use${queued ? `, ${queued} queued` : ''}.`} onClick={() => setParallel(true)}>
          <StackIcon size={16} />
          <span className="side-menu-label">Parallel work</span>
          <span className="side-menu-value">{active}/{limits.chats}{queued > 0 && ` +${queued}`}</span>
        </button>
        <button type="button" className="side-menu-item" title={'How the interface looks: theme, ink and background' + (globalThis.customElements?.get('square-dictation-settings') ? '; dictation' : '')} onClick={() => setPersonalization(true)}>
          <SlidersIcon size={16} />
          <span className="side-menu-label">Personalization</span>
        </button>
        <button type="button" className="side-menu-item" title="Your instructions and LaTeX macros, and what the Assistant has noted about you and your projects" onClick={() => setMemory(true)}>
          <NotesIcon size={16} />
          <span className="side-menu-label">Memory</span>
        </button>
        <a className="side-menu-item" href={href('about')} aria-current={about ? 'page' : undefined} title="Tips: what you can ask, with examples to try, and the workers you can call">
          <InfoIcon size={16} />
          <span className="side-menu-label">Tips</span>
        </a>
      </nav>
      {account ? <AccountMenu account={account} allowance={allowance} />
        : allowance && <PilotAllowance allowance={allowance} />}
      {parallel && <ParallelWork onClose={() => setParallel(false)} />}
      {personalization && <PersonalizationSettings onClose={() => setPersonalization(false)} />}
      {memory && <MemorySettings onClose={() => setMemory(false)} />}
      {pairing && (
        <Modal title="Connect a phone" icon={<PhoneIcon />} onClose={() => setPairing(false)}>
          <p>On a phone connected to the same network, open one of these addresses. It contains this workspace's access token, so share it only with your own devices.</p>
          {(status.pair_urls || []).map((url) => <p key={url}><code className="pair-url">{url}</code></p>)}
          <p className="muted">After the first visit the phone stays paired. On iPhone, use Share, then Add to Home Screen; on Android, use the browser menu's Install or Add to Home screen.</p>
        </Modal>
      )}
    </footer>
  )
}

function WorkRow({ task, app, queued, onOpen }: { task: TaskSummary; app: AppState; queued: boolean; onOpen: () => void }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const pausing = task.state === 'pausing'
  // Work of an Assistant conversation (its turn, or a job its run carries) is paused and stopped with the whole
  // conversation: Pause all, Stop all.
  const owner = task.run?.[0] ?? (task.assistant_step ? task.target : null)
  const state = owner ? app.conversationStates[owner] : undefined
  const runId = task.run?.[1]
  const run = runId && state?.runs.find((item) => item.id === runId)
  // A task snapshot and the conversation's state can arrive in either order. The controls must belong to this row.
  const current = task.run ? !!run && ['running', 'waiting', 'pausing'].includes(run.state) : state?.step?.task === task.id
  const cancelVersion = run && run.state === 'waiting' && run.run_actions?.includes('cancel') ? run.version : undefined
  useEffect(() => {
    if (owner) refreshConversationState(owner).catch((reason: Error) => setError(reason.message))
  }, [owner, app.resync])
  const label = queued ? 'Cancel queued work' : pausing ? 'Pausing…' : owner ? 'Pause all' : 'Pause'
  async function act() {
    setPending(true)
    setError('')
    try {
      if (queued && task.run) {
        if (cancelVersion === undefined) throw new Error('This job is no longer waiting.')
        await runAction(task.run[0], task.run[1], 'cancel', cancelVersion)
      } else if (queued) await api.cancelQueued(task.id)
      else if (owner) await conversationAction(owner, 'pause', state?.version)
      else await api.pause(task.id)
    } catch (reason) {
      setError((reason as Error).message)
      setPending(false)
    }
  }
  const stop = () => {
    setError('')
    ;(owner ? conversationAction(owner, 'stop', state?.version) : api.kill(task.id)).catch((reason: Error) => setError(reason.message))
  }
  const mode = taskMode(task, app)
  // Named as the sidebar and the notebook name them: a conversation's turn by the conversation's title (not by the
  // message it answers), a skill by its name and its task, with the conversation it works for.
  const chatTitle = (id?: string | null) => id ? app.chats?.find((chat) => chat.id === id)?.title : undefined
  const conversation = task.kind === 'chat' ? chatTitle(task.target) : undefined
  const origin = task.kind !== 'chat' ? chatTitle(task.origin_chat) : undefined
  const title = conversation || task.title
  // The skills at work in this conversation, as its notebook lists them.
  const working = task.kind === 'chat' ? runningSkills(app, task.target) : []
  return (
    <li className="work-row">
      {mode ? <span className={`route-cover mode-${mode}`} aria-hidden="true"><Glyph mode={mode} /></span> : <Square variant={queued ? 'ready' : 'running'} size={16} />}
      <div className="work-name">
        <span className="work-kind">{!queued && <Square variant="running" size={11} />}{task.kind === 'chat' ? 'Assistant' : task.label}<JobModel model={task.model} />{queued && ' · queued'}</span>
        {task.target
          ? <a href={taskHref(task, app)} onClick={onOpen}><Inline unlinked mathProse limit={90}>{title}</Inline></a>
          : <span><Inline mathProse limit={90}>{title}</Inline></span>}
        {origin && <span className="work-origin">For the Assistant in <a href={href('free', task.origin_chat)} onClick={onOpen}><Inline unlinked mathProse limit={60}>{origin}</Inline></a></span>}
        {!queued && working.length > 0 && <span className="work-origin">Working: {working.join(', ')}</span>}
        <ErrorNote>{error}</ErrorNote>
      </div>
      <button type="button" className="btn btn-small" disabled={pending || pausing ||
        (queued ? !!task.run && cancelVersion === undefined : !!owner && (!current || !state?.controls.pause_all))}
        title={owner && !queued ? 'Pauses every job of this conversation' : undefined}
        aria-label={`${label}: ${task.label} ${task.title}`} onClick={() => void act()}>
        {!queued && <PauseIcon size={15} />} {queued ? 'Cancel' : pausing && task.killed ? 'Stopping…' : label}
      </button>
      {!queued && (task.kind === 'chat' || owner) && <button type="button" className="btn btn-small btn-delete" disabled={!!task.killed || (!!owner && (!current || !state?.controls.stop_all))}
        title={owner ? 'Stop everything in this conversation for good. Jobs keep their saved work.'
          : 'Stop this turn for good: it cannot be resumed. Jobs it started keep their saved work.'}
        aria-label={`${owner ? 'Stop all' : 'Stop for good'}: ${task.label} ${task.title}`} onClick={stop}>
        <StopIcon size={15} /> {owner ? 'Stop all' : 'Stop'}
      </button>}
    </li>
  )
}

/** The skills working in a conversation, by name, as its notebook's Contents counts them. */
function runningSkills(app: AppState, chat: string | null) {
  return (app.chats?.find((item) => item.id === chat)?.agent_statuses || []).filter((agent) => agent.status === 'running').map((agent) => workerName(agent.mode))
}

function ParallelWork({ onClose }: { onClose: () => void }) {
  const app = useApp()
  const limits = concurrencyLimits(app.snapshot, app.status)
  const active = activeTasks(app.snapshot)
  const queue = app.snapshot.queue
  // Counted as the notebook counts: conversations at work, and the skills working (those of a conversation once,
  // whether they run inside its turn or as their own job).
  const conversations = active.filter(({ task }) => task.kind === 'chat').map(({ task }) => task.target)
  const skills = conversations.reduce((sum, chat) => sum + runningSkills(app, chat).length, 0)
    + active.filter(({ task }) => task.kind !== 'chat' && !conversations.includes(task.origin_chat ?? null)).length
  // Every Assistant conversation with open runs, with its runs in a few words (7.7).
  const openWork = (app.chats || []).filter((chat) => chat.kind === 'free').map((chat) => {
    const state = app.conversationStates[chat.id]
    const runs = state ? state.runs.filter((run) => run.state !== 'proposed').map((run) => `${workerName(run.skill)} ${runWords(run, state.runs)}`)
      : chat.work ? [...chat.work.running.map((skill) => `${workerName(skill)} running`),
        ...(chat.work.waiting ? [plural(chat.work.waiting, 'run') + ' waiting'] : []),
        ...(chat.work.paused ? [plural(chat.work.paused, 'run') + ' paused'] : []),
        ...(chat.work.scheduled ? [plural(chat.work.scheduled, 'run') + ' scheduled'] : [])] : []
    return { chat, runs }
  }).filter(({ runs }) => runs.length)
  return (
    <Modal title="Parallel work" icon={<StackIcon />} onClose={onClose}>
      <p className="modal-lede">Jobs and conversations using workers share {limits.chats} slots. When all slots are in use, additional work waits in the queue. Conversations and their workers can make up to {limits.requests} model requests at once.</p>
      <section aria-labelledby="parallel-active">
        {/* Counted as the notebook counts: conversations (their Assistant turns) apart from the skills working. */}
        <h3 className="work-heading" id="parallel-active">Running now <span className="aside-count">{[
          plural(conversations.length, 'conversation'), plural(skills, 'skill') + ' working'].filter((part) => !part.startsWith('0 ')).join(', ') || '0'}</span></h3>
        {active.length > 0 ? <ul className="work-list" role="list">
          {active.map(({ task }) => <WorkRow key={task.id} task={task} app={app} queued={false} onOpen={onClose} />)}
        </ul> : <p className="work-empty">Nothing is running.</p>}
      </section>
      {openWork.length > 0 && <section aria-labelledby="parallel-conversations">
        <h3 className="work-heading" id="parallel-conversations">Conversations with work <span className="aside-count">{openWork.length}</span></h3>
        <ul className="work-list" role="list">
          {openWork.map(({ chat, runs }) => <li key={chat.id} className="work-row">
            <span className="route-cover mode-free" aria-hidden="true"><Glyph mode="free" /></span>
            <div className="work-name">
              <a href={href('free', chat.id)} onClick={onClose}><Inline unlinked mathProse limit={90}>{chat.title}</Inline></a>
              <span className="work-origin">{runs.join(' · ')}</span>
            </div>
          </li>)}
        </ul>
      </section>}
      {queue.length > 0 && <section aria-labelledby="parallel-queue">
        <h3 className="work-heading" id="parallel-queue">Waiting in the queue <span className="aside-count">{queue.length}</span></h3>
        <ul className="work-list" role="list">
          {queue.map((task) => <WorkRow key={task.id} task={task} app={app} queued onOpen={onClose} />)}
        </ul>
      </section>}
      <div className="modal-actions">
        <button type="button" className="btn btn-primary" onClick={onClose}>Close</button>
      </div>
    </Modal>
  )
}

export function TopBar({ route, onMenu }: { route: Route; onMenu: () => void }) {
  const app = useApp()
  const info = MODES[notebook(route.mode)]
  const running = activeTasks(app.snapshot).length > 0
  return (
    <header className="topbar">
      <button type="button" className="icon-btn" aria-label="Open navigation" onClick={onMenu}><MenuIcon /></button>
      <span className="topbar-title"><HistoryMark mode={info.mode} /><span>{info.historyLabel}</span></span>
      {running && <Square variant="running" size={16} label="The model is working" />}
    </header>
  )
}
