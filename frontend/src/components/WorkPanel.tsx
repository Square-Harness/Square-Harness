// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { Square } from './Square'
import { agentLabels, findLane, heldBack, workerNumber } from '../agents'
import type { Chat, ReviewVariant } from '../api'
import { aloneWidth, CHANGES_WIDTH, FILES_MIN, filesShown, filesWidth, FOCUS_PAGE, madeToLink, MAX_NOTEBOOK_TABS, notebookPages, pageSection, rememberFilesShown, rememberNotebookPages, rememberWorkPanel, setNotebookExpanded, setPageSection, SHOW_CONVERSATION, SHOW_FILES, useNotebookExpanded, workPreferences } from '../panels'
import { closeFile, fileTabKey, forgetShown, href, leaveFile, linkedKey, openFileTab, openNotebookPage, openViewer, openWorkPanel, pageKey, parse, parsePage, reopenWorkPanel, setViewerKept, TABS_GONE, TABS_MOVED, useRoute, WORK_TABS, type NotebookPage, type TabsMoved, type ViewerTarget, type WorkTab } from '../router'
import { KeptTab, setFrontTab } from '../keptTabs'
import { Beside, type Pair, type SideBySide } from './SideBySide'
import { chatOutputs, type OutputKind } from '../outputs'
import { hasResultPlace } from '../resultPlaces'
import { cameFrom, hasDraft, mayClose, movedPath, useUnsavedFiles } from '../fileDrafts'
import { FilePanel, InNotebookTab, writeupPath } from '../views/FileView'
import { ResultPanel } from './ResultPanel'
import { FileIcon, FolderIcon } from './Icons'
import { useApp } from '../store'
import { ProofView } from '../views/ProofView'
import { ResearchView } from '../views/ResearchView'
import { WriteupView } from '../views/WriteupView'
import { openLane, useLanes, WorkerPage } from './AgentGroup'
import { SkillCover } from './SkillCover'
import { api } from '../api'
import { useTick } from '../store'
import { modalOpen, useLoad } from './common'
import { BackForward } from './BackForward'
import { ContentsTab } from './ContentsTab'
import { FilesMenu, FolderPanel, type FilesAsked } from './FolderPanel'
import { isCommit, isGitDiff, parseCommit, parseGitDiff } from '../git'
import { FOLDER_RELINKED, hasFolder, placeNow, type Relinked } from '../folder'
import { actionOf, keysShown, useShortcuts } from '../shortcuts'
import { savedEdits } from '../views/DesktopWork'
import { ScrollThumb } from './ScrollThumb'
import { LinkedFile, ReviewPanel } from './Review'
import { useReviewWatch } from '../toReview'
import { PlanTab } from './PlanTab'
import { viewOf, type ViewId } from './SkillTab'
import { RecordTab } from './RecordTab'
import { CloseIcon, ExpandIcon, NotebookIcon, RestoreIcon } from './Icons'
import { chooseNarrow, clampPanel, PANEL_MIN, PanelGrip, useFilesColumn, useFittedNotebook, useGiveWay, useListFolds, useNotebookBeside, useNotebookRoom, usePanelWidth, usePublishedWidth } from './PanelResize'
import './WorkPanel.css'
import { workerName } from '../modeCalls'
import { VARIANT_WORKERS } from '../review'

const DEFAULT_WIDTH = 500
/** Two presses closer than this, in ms, are one gesture: what systems take for a double click. */
const PRESSED_TWICE = 500
type FixedTab = 'contents' | 'record' | 'plan' | 'review'
const LABELS: Record<FixedTab, string> = { contents: 'Contents', record: 'Findings', plan: 'Investigation', review: 'To review' }
/** Below this width, two open pages or more have a line of their own under the fixed tabs. */
const ONE_LINE = 760
/** Below it, two fixed tabs and the buttons fill the first line (as on a phone, WorkPanel.css): the other tabs go under. */
const TWO_TABS = 480

/** Where the reader left each open tab of a notebook, and the state of the work it showed: when the notebook is closed
 * and opened again, its tabs come back there. A tab that is closed forgets its place. */
const places = new Map<string, { top: number; state?: string }>()

/** One tab. `place` names what it shows; `state`, how its work stands, once the server has said so (`fresh`), else as
 * it was when the conversation was last read. `file`: a file, which scrolls inside itself; `asked`: it opens at the
 * lines or the place asked for. */
function TabPane({ place, state, fresh, file, asked, children, ...rest }: { place: string; state?: string; fresh: boolean; file: boolean; asked: boolean } & HTMLAttributes<HTMLDivElement>) {
  const box = useRef<HTMLDivElement>(null)
  const now = useRef(state)
  now.current = state
  const opensAsked = useRef(asked)
  const moved = useRef(false)
  useLayoutEffect(() => {
    const pane = box.current
    if (!pane) return
    const scroller = () => !file ? pane
      // The innermost that scrolls: a diff leaves it to the page around the editor.
      : Array.from(pane.querySelectorAll<HTMLElement>('.file-view, .code-editor, .cm-scroller, .pdf-view-pages')).reverse()
        .find((item) => /auto|scroll/.test(getComputedStyle(item).overflowY))
    const left = (event: Event) => {
      const at = scroller()
      if (at && event.target === at) places.set(place, { top: at.scrollTop, state: now.current })
    }
    const hear = () => pane.addEventListener('scroll', left, { passive: true, capture: true })
    const listen = () => { pieces.disconnect(); hear() }
    const byHand = () => { moved.current = true; listen() }
    const saved = places.get(place)
    // Work that has ended since shows something else: its page then opens at its top.
    if (fresh && saved && saved.state !== now.current && !moved.current) {
      places.delete(place)
      const at = scroller()
      if (at) at.scrollTop = 0
    }
    const wanted = opensAsked.current || moved.current ? 0 : places.get(place)?.top || 0
    pane.toggleAttribute('data-placed', wanted > 0)  // a diff then does not go to its first change (Review.tsx)
    // What the tab shows arrives in pieces: put back at each one, until the place is reached or the reader moves. A file
    // read again can turn into a diff, which scrolls in another element: it is put back there too.
    let reached: HTMLElement | undefined
    const back = () => {
      const at = scroller()
      if (!at || at === reached) return
      at.scrollTop = wanted
      if (at.scrollTop >= wanted - 1) { reached = at; if (file) hear(); else listen() }
    }
    const pieces = new MutationObserver(back)
    const moves = ['wheel', 'touchstart', 'pointerdown', 'keydown']
    for (const move of moves) pane.addEventListener(move, byHand, { passive: true })
    if (wanted) {
      pieces.observe(pane, { childList: true, subtree: true })
      back()
    } else listen()
    return () => {
      pieces.disconnect()
      pane.removeEventListener('scroll', left, true)
      for (const move of moves) pane.removeEventListener(move, byHand)
    }
  }, [place, file, fresh])
  // Work that ends, pauses or goes on while its page is read leaves the reader where they are, also the next time.
  useLayoutEffect(() => { const saved = places.get(place); if (saved && fresh) saved.state = state }, [place, state, fresh])
  return <div ref={box} {...rest}>{children}</div>
}

/** The tab a notebook not opened yet in this conversation opens on: what is happening there, else the tab last read. */
function defaultTab(chat: Chat, active: boolean): WorkTab {
  const investigation = chat.investigation?.phase === 'clarification' ? null : chat.investigation
  const tabs: WorkTab[] = WORK_TABS.filter((tab) => tab !== 'plan' || !!investigation)
  const last = workPreferences().tab
  return active ? 'contents' : last && tabs.includes(last) ? last
    : investigation ? 'plan' : (chat.agents || []).length || savedEdits(chat.transcript).length ? 'contents' : 'record'
}

/** The title bar's way into a closed notebook. It opens beside the conversation, never expanded over it. */
export function NotebookButton({ chat }: { chat: Chat }) {
  const active = (chat.agents || []).filter((agent) => agent.status === 'running' || agent.status === 'waiting')
  const running = active.filter((agent) => agent.status === 'running').length
  return <button type="button" className="chat-action notebook-open" data-work-trigger aria-expanded={false}
    aria-label={'Open the notebook' + (running ? ': ' + running + ' working' : '')} title="Open the notebook: contents, findings and skill pages"
    onClick={() => { setNotebookExpanded(false); reopenWorkPanel(defaultTab(chat, active.length > 0)) }}>
    <NotebookIcon size={16} /><span className="chat-action-label">Notebook</span>
    {(chat.agents || []).length > 0 && <span className="notebook-count" aria-hidden="true">{(chat.agents || []).length}</span>}
    {running > 0 && <Square variant="running" size={14} />}
  </button>
}

/** A notebook tab's name and icon: the skill's name ("Proof"), with its number when the conversation has several of them,
 * never the text the model wrote for the worker (its tooltip has it). */
function usePageInfo(page: NotebookPage, chat: Chat) {
  const { research } = useApp()
  const agents = chat.agents || []
  const worker = agents.find((agent) => (page.mode === 'worker' ? agent.id : agent.job_id) === page.id)
  const variant: string | null | undefined = research?.find((job) => job.id === page.id)?.variant
  const mode = page.mode === 'worker' ? worker?.mode || 'free'
    : page.mode === 'referee' ? VARIANT_WORKERS[variant as ReviewVariant] || 'referee'
    : variant === 'summary' ? 'summarize' : page.mode
  const number = worker ? workerNumber(agents, worker) : 0
  const name = workerName(mode) + (number ? ' ' + number : '')
  // The first line of what it was asked: the rest can hold a whole proof.
  const asked = worker?.objective?.trim().split('\n', 1)[0]
  return { mode, name, title: asked ? `${name}: ${asked}` : name }
}

function PageTab({ chat, page, front, onClose, onKey }: { chat: Chat; page: NotebookPage; front: boolean; onClose: () => void; onKey: (event: KeyboardEvent) => void }) {
  const info = usePageInfo(page, chat)
  const key = pageKey(page)
  // The whole tab opens the page (its skill mark and its padding too), except the close cross.
  return <div className={'work-page-tab' + (front ? ' work-page-tab-on' : '')}
    onClick={(event) => { if (!(event.target as Element).closest('.work-page-close')) openNotebookPage(page) }}>
    <SkillCover mode={info.mode} size="small" />
    <button type="button" role="tab" id={'work-tab-' + key} aria-selected={front} tabIndex={front ? 0 : -1} aria-controls="work-panel-content"
      className="work-page-name" title={info.title} onKeyDown={onKey}>{info.name}</button>
    <button type="button" className="work-page-close" aria-label={`Close the ${info.name} tab`} title={`Close the ${info.name} tab`} onClick={onClose}>
      <CloseIcon size={13} /></button>
  </div>
}

/** A file's name in its tab, split so that a long name shortens before its last letters ("A very long ti…ised.pdf"):
 * two versions of a file often differ there only. A short name is left whole. */
function FileName({ name }: { name: string }) {
  const dot = name.lastIndexOf('.')
  const cut = Math.max(0, (dot <= 0 || name.length - dot > 6 ? name.length : dot) - 4)
  if (cut < 6) return <>{name}</>
  return <><span className="work-page-stem">{name.slice(0, cut)}</span><span className="work-page-ext">{name.slice(cut)}</span></>
}

/** What the unsaved text of a tab's file is kept under (fileDrafts.ts); the changes of a file share it. `folder`: the
 * workspace. */
function draftKey(tabKey: string, chat: Chat, folder?: string) {
  const revision = tabKey.startsWith('result:changes:') && tabKey.slice('result:changes:'.length)
  if (!revision) return tabKey.startsWith('file:') ? tabKey.slice(5) : tabKey
  const file = chat.transcript.find((item) => item.role === 'route' && item.outputs?.revision === revision)?.outputs?.document
  return file ? (folder ? folder + '/' : '') + file : tabKey
}

const FILE_SORTS: Partial<Record<OutputKind, string>> = { pdf: 'PDF', tex: '.tex', body: 'body .tex', bib: '.bib' }

/** A file's tab: a document icon, the file's name and its ×. */
function FileTab({ chat, tabKey, front, beside, onOpen, onClose, onKey }: { chat: Chat; tabKey: string; front: boolean; beside: boolean; onOpen: () => void; onClose: () => void; onKey: (event: KeyboardEvent) => void }) {
  const { proofs, research, status } = useApp()
  const at = tabKey.indexOf(':'), kind = tabKey.slice(0, at), path = tabKey.slice(at + 1)
  const linked = kind === 'folder' ? path.slice(path.indexOf(':') + 1) : ''
  const output = useMemo(() => {
    if (kind !== 'result') return
    return chatOutputs(chat, proofs || [], research || []).find((item) => item.id === path || item.aliases.includes(path))
  }, [kind, path, chat, proofs, research])
  const name = useMemo(() => {
    if (linked) return linked.split('/').pop() || linked
    if (kind === 'file') return path.split('/').pop() || path
    if (kind === 'document') return 'Cited document'
    if (path.startsWith('changes:')) return 'Changes'
    if (isGitDiff(path)) return parseGitDiff(path).path.split('/').pop()!
    if (isCommit(path)) return parseCommit(path).commit.slice(0, 7)
    if (!output) return 'Document'
    // A document a job made is named by its work: its file name, made from the title, says neither which nor what.
    const sort = FILE_SORTS[output.kind]
    if (!sort) return output.fileName || output.name
    const agents = chat.agents || [], worker = agents.find((agent) => agent.job_id === output.job)
    const number = worker ? workerNumber(agents, worker) : 0
    return `${output.producer}${number ? ' ' + number : ''} · ${sort}`
  }, [kind, path, linked, chat, output])
  const closeKeys = useShortcuts().closeTab, closeHint = front && closeKeys ? ` (${keysShown(closeKeys)})` : ''  // in the desktop app only
  // A write-up not yet in the folder keeps its text under its job, and closing its tab keeps it.
  const own = output && writeupPath(output.job, output.fileName || 'writeup.tex')
  const unsaved = useUnsavedFiles().some((key) => key === draftKey(tabKey, chat, status?.workspace_path) || key === own)
  return <div className={'work-page-tab' + (front ? ' work-page-tab-on' : beside ? ' work-page-tab-beside' : '')}
    onClick={(event) => { if (!(event.target as Element).closest('.work-page-close')) onOpen() }}>
    {unsaved ? <span className="work-file-mark work-file-unsaved" role="img" aria-label="Unsaved changes" title="Unsaved changes">●</span> : <span className="work-file-mark" aria-hidden="true">{linked ? <FolderIcon size={15} /> : <FileIcon size={15} />}</span>}
    <button type="button" role="tab" id={'work-tab-' + tabKey} aria-selected={front} tabIndex={front ? 0 : -1} aria-controls={beside ? 'work-panel-beside' : 'work-panel-content'} aria-description={beside ? 'Shown beside the source' : undefined}
      className="work-page-name" title={linked ? linked + ' · linked folder' : kind === 'file' ? path : name} onKeyDown={onKey}><FileName name={name} /></button>
    <button type="button" className="work-page-close" aria-label={`Close the ${name} tab`} title={`Close the ${name} tab${closeHint}`} onClick={onClose}>
      <CloseIcon size={13} /></button>
  </div>
}

/** A kept tab's content, rendered again only in front and only when what it shows changed (`deps`): going to the back
 * it keeps what it last showed, and coming back with nothing changed it is only painted again. `name`: the tab's key; a
 * tab whose file goes by another path is told at once, in front or not. */
function Kept({ name, active, deps, children }: { name?: string; active: boolean; deps: unknown[]; children: ReactNode }) {
  const kept = useRef<{ name?: string; deps: unknown[]; children: ReactNode } | null>(null)
  if (!kept.current || kept.current.name !== name || active && deps.some((value, i) => value !== kept.current!.deps[i])) kept.current = { name, deps, children }
  return kept.current.children
}

/** A skill's page in a notebook tab, laid out as every skill's (SkillTab). Its view (Result, Details…) is kept while the
 * tab stays open. */
function SkillPage({ page }: { page: NotebookPage }) {
  const key = pageKey(page)
  const [section, setSection] = useState(() => pageSection(key))
  const embedded = useMemo(() => ({ onTab: (next: string | null) => { setPageSection(key, next); setSection(next) } }), [key])
  return page.mode === 'prove' ? <ProofView id={page.id} tab={section} embedded={embedded} />
    : page.mode === 'writeup' ? <WriteupView id={page.id} tab={section} embedded={embedded} />
    : <ResearchView id={page.id} tab={section} embedded={embedded} />
}

/** `fresh`: the server has answered, `chat` is not an earlier copy of the conversation. */
export function WorkPanel({ chat, fresh }: { chat: Chat; fresh: boolean }) {
  const route = useRoute()
  const workspace = useApp().status?.workspace_path
  // During a conversation switch the new address can arrive before its chat. Do not fetch or remember its tabs here.
  const selection = route.id === chat.id ? route.panel : undefined
  const investigation = chat.investigation?.phase === 'clarification' ? null : chat.investigation
  // The fixed tabs: Contents (which also shows one result), Findings, and the Investigation.
  const tabs: FixedTab[] = investigation ? ['contents', 'record', 'plan'] : ['contents', 'record']
  // In the desktop app, what is left to review in the linked folder: a tab while something is, or while it is in front.
  const explorable = hasFolder() && chat.mode === 'free' && !chat.notes
  const toReview = useReviewWatch(explorable && route.id === chat.id ? chat.id : null)
  if (explorable && (toReview || selection?.tab === 'review')) tabs.push('review')
  const requested = selection?.tab === 'agents' || selection?.tab === 'outputs' ? 'contents' : selection?.tab
  const tab: FixedTab = requested && (tabs as string[]).includes(requested) ? requested as FixedTab : 'contents'
  // Skill pages and files open as closable tabs after the fixed ones, like a browser's. A file's tab is in front
  // when the address names the file (file=, folder=, document=, result=), as the viewer's links always have.
  const fileKey = route.id === chat.id ? fileTabKey(route) : null
  const open = !!selection || !!fileKey
  // Open from its first drawing (it came with the conversation): no arrival movement. Closed once, it arrives as usual.
  const steady = useRef(open)
  if (!open) steady.current = false
  // A link can name the worker of a job, which has a page of its own: that page is the tab.
  const lanes = useLanes(chat)
  const pageOf = (page: NotebookPage | null) => page?.mode === 'worker' ? findLane(lanes, page.id)?.page || page : page
  const keyOf = (key: string) => { const page = pageOf(parsePage(key)); return page ? pageKey(page) : key }
  const named = !fileKey && selection?.tab === 'page' ? parsePage(selection.selected) : null
  const front = pageOf(named)
  // A file's tab shows what the address named when it was last in front (its lines, its PDF place); coming back to
  // it asks for the same, so nothing in it moves.
  const targets = useRef(new Map<string, ViewerTarget | string>())
  // Read once: a PDF named by the address can since have been brought elsewhere from its source, beside it.
  const address = useRef(''), addressed = JSON.stringify(route.viewer ?? route.result)
  if (fileKey && (address.current !== addressed || !targets.current.has(fileKey))) targets.current.set(fileKey, route.viewer ?? route.result!)
  address.current = addressed
  // A source and its PDF side by side, whichever of the two the address names: the source counts as the one in front.
  const [pairs, setPairs] = useState<Pair[]>([])
  const refused = useRef(new Set<string>())
  /** Whether two files fit, and what the notebook's width holds besides them (its frame, the folder's files). */
  const [space, setSpace] = useState({ room: false, around: 0 })
  const lastPair = useRef<Pair | null>(null)
  const here = !fileKey || !space.room ? [] : pairs.filter(({ source, pdf }) => (source === fileKey || pdf === fileKey) && targets.current.has(source) && targets.current.has(pdf))
  const pair = here.find(({ source }) => source === lastPair.current?.source) ?? here[0]
  useEffect(() => { if (pair) lastPair.current = pair }, [pair])
  const besideKey = pair?.pdf ?? null
  const frontKey = pair?.source ?? fileKey ?? (front ? pageKey(front) : null)
  // The page a file covers, which comes back when the file closes.
  const under = fileKey && selection?.tab === 'page' && selection.selected ? keyOf(selection.selected) : null
  const alias = named && pageKey(named) !== frontKey ? pageKey(named) : null
  useEffect(() => { if (alias && frontKey) openWorkPanel('page', frontKey, true) }, [alias, frontKey])
  // Work whose job began, or whose card got an id, goes on in the tab it was opened in, in front or not: the list names
  // that job's page from then on.
  const [saved, setPages] = useState(() => notebookPages(chat.id))
  const pages = [...new Set(saved.map(keyOf))]
  // When each tab last left the front (a tab restored after a reload and not shown since: never).
  const leftFront = useRef(new Map<string, number>())
  const lastFront = useRef<string | null>(null)
  useEffect(() => {
    if (lastFront.current) leftFront.current.set(lastFront.current, Date.now())
    lastFront.current = frontKey
  }, [frontKey])
  useEffect(() => {
    let next = !frontKey || pages.includes(frontKey) ? pages : [...pages, frontKey]
    if (next.join() === saved.join()) return
    // Past the limit, the tabs longest out of the front close; never the one in front, never a file with unsaved
    // changes (the limit gives way rather than lose text or ask).
    const spare = next.filter((key) => key !== frontKey && key !== besideKey && !hasDraft(draftKey(key, chat, workspace)))
      .sort((a, b) => (leftFront.current.get(a) ?? 0) - (leftFront.current.get(b) ?? 0))
    const gone = new Set(spare.slice(0, Math.max(0, next.length - MAX_NOTEBOOK_TABS)))
    if (gone.size) {
      next = next.filter((key) => !gone.has(key))
      setKept((items) => items.filter((key) => !gone.has(keyOf(key))))
      part(gone)
      for (const key of gone) { targets.current.delete(key); leftFront.current.delete(key) }
    }
    setPages(next)
    rememberNotebookPages(chat.id, next)
  }, [frontKey, pages.join(), saved, chat.id])
  /** Closed files are no longer side by side with any other. */
  const part = (gone: Set<string>) => setPairs((now) => now.some(({ source, pdf }) => gone.has(source) || gone.has(pdf)) ? now.filter(({ source, pdf }) => !gone.has(source) && !gone.has(pdf)) : now)
  const shownPages = frontKey && !pages.includes(frontKey) ? [...pages, frontKey] : pages
  // Every tab, a file's too, stays mounted once it has been in front, behind the one in front: coming back to it is a
  // repaint, with its scroll, its data, its PDF pages and an editor's unsaved text, caret and scroll as they were.
  // React's Activity hid tabs with display: none, which threw their layout away and ran their effects again on the
  // way back (every request again, a PDF opened again); a tab kept here is only made invisible, and the hooks in it
  // hold still until it comes back (keptTabs.ts).
  const allFiles = !frontKey && selection?.tab === 'files'
  const shown = frontKey || (allFiles ? 'files' : tab)
  const [mounted, setKept] = useState<string[]>([])
  const kept = [...new Set(mounted.map(keyOf))]
  useEffect(() => {
    const missing = [shown, besideKey].filter((key) => key !== null && !kept.includes(key)) as string[]
    if (missing.length) setKept([...kept, ...missing])
  })
  useEffect(() => { if (!open) setKept([]) }, [open])  // reopened, the notebook mounts only the tab it shows
  useLayoutEffect(() => { setFrontTab(open ? shown : null, open ? besideKey : null) }, [open, shown, besideKey])
  useLayoutEffect(() => { setViewerKept(open); return () => setViewerKept(false) }, [open])
  // What React knows each tab by. It stays when the file goes by another path (`carry`): its editor is not made again, and
  // no key typed meanwhile is lost.
  const ids = useRef({ last: 0, of: new Map<string, number>() })
  const idOf = (key: string) => {
    const { of } = ids.current
    if (!of.has(key)) of.set(key, ++ids.current.last)
    return of.get(key)
  }
  const live = [...new Set([...kept, shown, ...(besideKey ? [besideKey] : [])])]
    // To review stays drawn behind the others: there may be unsaved text in it.
    .filter((key) => (tabs as string[]).includes(key) || key === 'review' && toReview !== null || shownPages.includes(key) && (!!parsePage(key) || targets.current.has(key)))
  // The files of the linked folder (FolderPanel), in the desktop app: beside the tab in front, over the whole notebook
  // (panel=files), or as a menu, under the open file's name or where there is no room beside it.
  const [tree, setTree] = useState(() => explorable && filesShown(chat.id))
  const [menu, setMenu] = useState<{ left: number; top: number } | null>(null)
  const [filesAsked, askFiles] = useState<FilesAsked | null>(null)
  const row = useRef<HTMLDivElement>(null)
  // Beside the conversation, the notebook always keeps room for the column: it narrows with the notebook, and never goes
  // away by itself. On a phone the notebook covers the page, and the files are a menu.
  const wide = useNotebookBeside(), column = useFilesColumn()
  const [filesAt, setFilesAt] = useState(filesWidth)
  const filesForm = allFiles ? 'full' : tree && column ? 'column' : menu ? 'menu' : null
  const showTree = (value: boolean) => { setTree(value); rememberFilesShown(chat.id, value) }
  const showFiles = (what: FilesAsked['what'] = null, text?: string) => {
    askFiles({ what, text })
    if (open && filesForm) return
    showTree(true)
    if (!open) setNotebookExpanded(false)
    if (!open || !shownPages.length) openWorkPanel('files')
    else if (!column) setMenu({ left: 0, top: 0 })
  }
  /** A folder has just been linked here. A page or a file in front stays there, with the list beside it if there is room. */
  const showLinked = () => {
    if (open && filesForm) return
    askFiles({ what: null })
    showTree(true)
    if (open && frontKey) return
    if (!open) setNotebookExpanded(false)
    if (!open || !column || !shownPages.length) openWorkPanel('files')
  }
  const hideFiles = () => {
    setMenu(null)
    askFiles((now) => now ?? { what: null })  // stays mounted: shown again, it is as it was left
    if (filesForm === 'menu') return
    showTree(false)
    if (allFiles) openWorkPanel(defaultTab(chat, false))
  }
  const closeMenu = (focus: boolean) => {
    setMenu(null)
    if (!focus) return
    const from = pane.current?.querySelector<HTMLElement>('.work-panel-body > :not(.work-panel-kept) [data-files-menu]')
    ;(from ?? pane.current?.querySelector<HTMLElement>('.work-files-toggle'))?.focus()
  }
  useEffect(() => { if (tree && column) setMenu(null) }, [tree, column])
  useEffect(() => setMenu(null), [shown])  // the menu belongs to the tab it was opened over
  const nameMenu = useMemo<FilesMenu | null>(() => !explorable || filesForm === 'column' ? null : {
    open: filesForm === 'menu',
    toggle: (button) => setMenu((now) => {
      if (now || !row.current) return null
      const from = row.current.getBoundingClientRect(), at = button.getBoundingClientRect()
      askFiles({ what: null })
      return { left: at.left - from.left, top: at.bottom - from.top + 4 }
    }),
  }, [explorable, filesForm])
  useEffect(() => {
    if (!explorable) return
    const keys = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || modalOpen() || route.id !== chat.id) return
      const action = actionOf(event)
      if (action !== 'openFile' && action !== 'searchFiles' && action !== 'toggleFiles') return
      event.preventDefault()
      if (action === 'toggleFiles') {
        if (event.repeat) return
        if (!open || !filesForm) { showFiles(); return }
        const inside = !!document.activeElement?.closest('.explorer-panel')
        hideFiles()
        if (inside) requestAnimationFrame(() => document.getElementById('work-panel-content')?.focus({ preventScroll: true }))
        return
      }
      // What is selected in the open file is what to search for.
      const selection = document.getSelection(), from = selection?.anchorNode?.parentElement?.closest('.cm-content')
      const text = action === 'searchFiles' && from ? selection!.toString() : ''
      showFiles(action === 'openFile' ? 'names' : 'text', text && !/[\n\r]/.test(text) ? text : undefined)
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  })
  useEffect(() => {
    if (!explorable) return
    const show = (event: Event) => { if (route.id !== chat.id) return; if ((event as CustomEvent).detail === 'linked') showLinked(); else showFiles() }
    window.addEventListener(SHOW_FILES, show)
    return () => window.removeEventListener(SHOW_FILES, show)
  })
  const { openFile: fileKeys, toggleFiles: toggleKeys } = useShortcuts()
  const openFile = (key: string) => { const target = targets.current.get(key); openFileTab(key, typeof target === 'object' ? target : undefined) }
  const openTab = (key: string) => { const page = parsePage(key); if (page) openNotebookPage(page); else openFile(key) }
  /** Alone in its tab, a PDF is the one on the disk, where the reader left it, not the build it was brought here for. */
  const alone = (pdf: string) => {
    const target = targets.current.get(pdf)
    if (typeof target === 'object') targets.current.set(pdf, { kind: target.kind, path: target.path })
  }
  const closePage = (key: string, byKeys = false) => {
    // A file with unsaved edits asks first, in front or not; nothing is lost silently.
    if (/^(file|folder|result):/.test(key) && !mayClose(draftKey(key, chat, workspace), () => closePage(key, byKeys))) return
    const next = pages.filter((item) => item !== key)
    setPages(next)
    rememberNotebookPages(chat.id, next)
    setKept(kept.filter((item) => item !== key))
    targets.current.delete(key)
    part(new Set([key]))
    places.delete(chat.id + ' ' + key)
    forgetShown([key], chat.id)
    // The keyboard was on the cross that goes with the tab: it moves to the tab then in front. It stays in the message box
    // when ⌘W closes the tab from there.
    toTab.current = !byKeys || !!pane.current?.contains(document.activeElement)
    if (key === frontKey || key === besideKey) leaveFront(next, false, key)
    else if (key === under) openWorkPanel('contents', null, true)
  }
  // The app's menu closes the window with the same keys, when nothing here takes them. Held down, or pressed again at once,
  // they stop at the tab: the app does not close by surprise after its last file.
  const closed = useRef({ held: false, at: -Infinity })
  useEffect(() => {
    const press = (event: globalThis.KeyboardEvent) => {
      const letGo = () => { closed.current.held = false }
      if (event.type !== 'keydown') { if (event.type === 'blur' || !event.metaKey && !event.ctrlKey) letGo(); return }
      if (event.key === 'Meta' || event.key === 'Control') letGo()  // pressed anew
      if (event.defaultPrevented || actionOf(event) !== 'closeTab') return
      if (!event.repeat && open && frontKey && route.id === chat.id && !modalOpen()) {
        event.preventDefault()
        // Of a source and its PDF, the one the reader is in.
        closePage(besideKey && document.activeElement?.closest('#work-panel-beside') ? besideKey : frontKey, true)
        closed.current = { held: true, at: performance.now() }
      } else if (event.repeat || closed.current.held || performance.now() - closed.current.at < PRESSED_TWICE) event.preventDefault()
    }
    const kinds = ['keydown', 'keyup', 'blur'] as const
    kinds.forEach((kind) => window.addEventListener(kind, press as (event: Event) => void))
    return () => kinds.forEach((kind) => window.removeEventListener(kind, press as (event: Event) => void))
  })
  /** The tab in front closed, or the one beside it (`closed`); these stay. `gone`: its file was deleted, perhaps from the
   * explorer, which stays too. */
  const leaveFront = (next: string[], gone: boolean, closed: string) => {
    const other = closed === besideKey ? frontKey : besideKey
    if (other && next.includes(other)) {
      if (other === besideKey) alone(other)
      if (fileKey !== other) openFile(other)
      return
    }
    // In the app, the notebook does not close while it has other tabs: the next Cmd+W would then close the window.
    const others = hasFolder() && !selection && next.length > 0
    if (others || tree && (gone || !next.length || selection?.tab === 'files')) {
      // Beside the folder's files, the tab last in front comes back; with none left, the files take the whole notebook.
      const last = [...next].sort((a, b) => (leftFront.current.get(b) ?? 0) - (leftFront.current.get(a) ?? 0))[0]
      if (last) openTab(last)
      else openWorkPanel('files')
    }
    else if (frontKey === fileKey) closeFile()  // back to the tab that was in front before the file
    else openWorkPanel('contents')
  }
  // A deleted file's or proof's tab closes with it, in front or not, even with the notebook closed (a file's changes
  // went with it).
  useEffect(() => {
    const deleted = (event: Event) => {
      const gone = new Set((event as CustomEvent<string[]>).detail)
      if (!shownPages.some((key) => gone.has(key))) return
      const next = pages.filter((key) => !gone.has(key))
      setPages(next)
      rememberNotebookPages(chat.id, next)
      setKept(kept.filter((key) => !gone.has(key)))
      part(gone)
      for (const key of gone) targets.current.delete(key)
      if (under && gone.has(under)) openWorkPanel('contents', null, true)
      const closed = [frontKey, besideKey].find((key) => key && gone.has(key))
      if (closed) leaveFront(next, true, closed)
    }
    // A file or folder of the linked folder was renamed, or that folder was linked again: the tabs keep their place and
    // show the same text.
    const moved = (event: Event) => {
      const { folder, from, to } = (event as CustomEvent<TabsMoved>).detail, prefix = linkedKey(folder, '')
      carry((key) => {
        const path = key.startsWith(prefix) ? movedPath(key.slice(prefix.length), from, to) : undefined
        return path === undefined ? key : linkedKey(folder, path)
      })
    }
    const relinked = (event: Event) => {
      const { from } = (event as CustomEvent<Relinked>).detail, prefix = linkedKey(from, '')
      carry((key) => {
        if (!key.startsWith(prefix)) return key
        const now = placeNow(from, key.slice(prefix.length))
        return linkedKey(now.folder, now.path)
      })
    }
    const carry = (follow: (key: string) => string) => {
      if (!shownPages.some((key) => follow(key) !== key)) return
      const next = [...new Set(shownPages.map(follow))], target = fileKey ? targets.current.get(fileKey) : undefined
      targets.current = new Map([...targets.current].map(([key, value]) => {
        const now = follow(key), at = now.indexOf(':') + 1, colon = now.indexOf(':', at)
        return [now, typeof value === 'object' && now !== key ? { ...value, folder: now.slice(at, colon), path: now.slice(colon + 1) } : value]
      }))
      leftFront.current = new Map([...leftFront.current].map(([key, value]) => [follow(key), value]))
      for (const [key, id] of [...ids.current.of]) {
        if (follow(key) === key) continue
        ids.current.of.delete(key)
        if (cameFrom(follow(key), key)) ids.current.of.set(follow(key), id)
      }
      // The address and the tabs change in one drawing: neither is ever seen with the old name of the other.
      flushSync(() => {
        setPages(next)
        rememberNotebookPages(chat.id, next)
        setKept((items) => [...new Set(items.map(follow))])
        if (fileKey && follow(fileKey) !== fileKey && typeof target === 'object') openViewer(targets.current.get(follow(fileKey)) as ViewerTarget, { replace: true, keep: true })
      })
    }
    window.addEventListener(TABS_GONE, deleted)
    window.addEventListener(TABS_MOVED, moved)
    window.addEventListener(FOLDER_RELINKED, relinked)
    return () => { window.removeEventListener(FOLDER_RELINKED, relinked); window.removeEventListener(TABS_GONE, deleted); window.removeEventListener(TABS_MOVED, moved) }
  })
  const bring = useEffectEvent((source: ViewerTarget, target: ViewerTarget) => {
    const key = fileTabKey({ viewer: source })!, pdf = fileTabKey({ viewer: target })!
    refused.current.delete(key)
    if (!targets.current.has(key)) targets.current.set(key, source)
    // As the address would give it back: named there later, it is the same place, and the PDF does not move.
    targets.current.set(pdf, parse(href(route.mode, chat.id, null, null, undefined, target)).viewer!)
    if (!pages.includes(pdf)) {
      const next = pages.includes(key) ? pages.flatMap((item) => item === key ? [key, pdf] : [item]) : [...pages, key, pdf]
      setPages(next)
      rememberNotebookPages(chat.id, next)
    }
    setPairs((now) => [{ source: key, pdf }, ...now.filter((item) => item.source !== key)])
  })
  const separate = useEffectEvent(({ source, pdf }: Pair) => {
    for (const item of pairs) if (item.pdf === pdf) refused.current.add(item.source)
    alone(pdf)
    setPairs(pairs.filter((item) => item.pdf !== pdf))
    if (fileKey === pdf) openFile(source)
  })
  const sideBySide = useMemo<SideBySide>(() => ({ room: space.room, pairs, open: (source, pdf) => bring(source, pdf),
    close: (pair) => separate(pair), closed: (source) => refused.current.has(source),
    reopen: (source) => { refused.current.delete(source) } }), [space.room, pairs])
  const expanded = useNotebookExpanded()
  const closeNotebook = () => {
    if ((route.viewer || selection?.tab === 'review' || route.result?.startsWith('changes:')) && !leaveFile(undefined, closeNotebook)) return
    rememberWorkPanel({ open: false })
    // Reopened later, the notebook comes back beside the conversation, never over it by surprise.
    if (expanded) setNotebookExpanded(false)
    window.location.hash = href(route.mode, route.id, route.tab, route.from)
  }
  const tick = useTick(chat.id)
  // Contents and Findings read the same saved index: it is loaded once, while the notebook is open.
  const index = useLoad(() => open ? api.index({ chat: chat.id }) : Promise.resolve(null), [chat.id, chat.project_id, open], tick)
  // Beside the conversation from a tablet's width: below the widest windows the conversation list folds to its spine
  // meanwhile (App), and the notebook takes what the conversation can spare.
  // Set when the notebook closes for the conversation to be used: the focus then stays where that puts it.
  const yields = useRef(false)
  const uncover = useEffectEvent((event: Event) => {
    if ((event as CustomEvent<string>).detail !== chat.id) return
    if (wide) { if (expanded) setNotebookExpanded(false); return }
    yields.current = open
    closeNotebook()
  })
  useEffect(() => {
    const heard = (event: Event) => uncover(event)
    window.addEventListener(SHOW_CONVERSATION, heard)
    return () => window.removeEventListener(SHOW_CONVERSATION, heard)
  }, [])
  const folds = useListFolds()
  const [notebookWidth, setNotebookWidth] = usePanelWidth(() => workPreferences().width ?? DEFAULT_WIDTH)
  // One width for every tab, a file's too: changing tab never moves the conversation beside it.
  const [dragging, setDragging] = useState(false)
  // With nothing open, the files take the notebook alone, narrower: the conversation list keeps its place.
  const [graph, setGraph] = useState(false), onlyFiles = filesForm === 'full' && !graph, [aloneAt, setAloneAt] = usePanelWidth(aloneWidth)
  const beside = tree && column && filesForm !== 'full' ? filesAt : 0
  const chosenWidth = useFittedNotebook(onlyFiles ? aloneAt : beside ? clampPanel(notebookWidth + beside) : notebookWidth)
  const pane = useRef<HTMLElement>(null)
  const files = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = files.current
    if (!box) return
    const measure = () => {
      const width = box.clientWidth, room = width >= 2 * PANEL_MIN, around = (pane.current?.offsetWidth ?? width) - width
      setSpace((now) => now.room === room && now.around === around ? now : { room, around })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    return () => observer.disconnect()
  }, [open, explorable])
  const focusBeside = () => {
    const box = document.getElementById('work-panel-beside')
    ;(box?.querySelector<HTMLElement>('.pdf-view-pages') ?? box)?.focus({ preventScroll: true })
  }
  useNotebookRoom(open ? chosenWidth : 0)
  const [width, takeWidth] = useGiveWay(pane, { width: chosenWidth, floor: besideKey ? 2 * PANEL_MIN + space.around : PANEL_MIN + beside, active: open && wide && !expanded, shown })
  // Pressed without being moved, the edge of a notebook that gives way changes nothing.
  const resized = (value: number) => value !== width || width === chosenWidth
  // The files and the open file share the notebook: what one gains the other loses, and the notebook stays as it is.
  const shared = expanded ? row.current?.clientWidth ?? width : width
  const filesMax = Math.max(FILES_MIN, shared - PANEL_MIN), filesNow = Math.min(filesAt, filesMax)
  const resizeFiles = (value: number, keep = false) => {
    setFilesAt(value)
    const rest = !folds && !expanded ? clampPanel(chosenWidth - value) : undefined
    if (rest !== undefined) setNotebookWidth(rest)
    if (keep) rememberWorkPanel({ files: value, ...(rest !== undefined && { width: rest }) })
  }
  /** The changes of the folder need more room than its names, unless the reader has set the width. */
  const widen = () => { if (workPreferences().files === undefined) setFilesAt((now) => Math.max(now, CHANGES_WIDTH)) }
  const tablist = useRef<HTMLDivElement>(null)
  const initialized = useRef(false)
  const autoTurn = useRef('')
  const activeLanes = (chat.agents || []).filter((agent) => agent.status === 'running' || agent.status === 'waiting')
  const currentTurn = activeLanes.length >= 2 ? activeLanes[0].turn_id : ''
  const running = activeLanes.filter(lane => lane.status === 'running').length
  const [announcement, announce] = useState('')
  const previous = useRef<Map<string, string> | null>(null)
  useEffect(() => {
    const lanes = chat.agents || []
    const before = previous.current
    previous.current = new Map(lanes.map(lane => [lane.id, lane.status]))
    if (!before) return
    const changes = lanes.filter(lane => before.get(lane.id) !== lane.status)
    if (changes.length) announce(changes.map(lane => workerName(lane.mode) + ': ' + (heldBack(lane) ? 'not saved' : agentLabels[lane.status].toLowerCase()) + '.').join(' '))
  }, [chat.agents])
  useEffect(() => {
    const first = !initialized.current
    initialized.current = true
    if (open || route.id !== chat.id) return
    const pref = workPreferences()
    const firstParallel = wide && currentTurn && autoTurn.current !== currentTurn && pref.open === undefined
    if (firstParallel) autoTurn.current = currentTurn
    if (wide && first && pref.open && !madeToLink.has(chat.id) || firstParallel) {
      const tab = firstParallel ? 'contents' : pref.tab || 'contents'
      openWorkPanel(tab === 'plan' && !chat.investigation ? 'contents' : tab, null, true)
    }
  }, [open, route.id, chat.id, chat.investigation, currentTurn, wide])
  usePublishedWidth(pane, open ? width : 0)
  const returnFocus = useRef<HTMLElement | null>(null)
  // The page the reader asked for (its card, a row of Contents): once in front it takes the keyboard. What they opened
  // it from takes it back when the notebook closes.
  const [asked, setAsked] = useState<{ key: string } | null>(null)
  useEffect(() => {
    const heard = (event: Event) => {
      const from = document.activeElement as HTMLElement | null
      if (from && !pane.current?.contains(from)) returnFocus.current = from
      setAsked({ key: (event as CustomEvent<string>).detail })
    }
    window.addEventListener(FOCUS_PAGE, heard)
    return () => window.removeEventListener(FOCUS_PAGE, heard)
  }, [])
  useEffect(() => {
    if (!open || !asked || shown !== keyOf(asked.key)) return
    setAsked(null)
    pane.current?.querySelector<HTMLElement>('#work-panel-content')?.focus({ preventScroll: true })
  }, [open, asked, shown])
  // A closed tab leaves the keyboard on the tab then in front.
  const toTab = useRef(false)
  useEffect(() => {
    if (!toTab.current) return
    toTab.current = false
    tablist.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus()
  }, [shown, pages])
  // Open as the page loads (a reload, a link), the notebook over the conversation takes the focus on itself, not on its
  // tab: focusing the tab drew a focus ring nobody asked for. Tab then goes to its first control.
  const openOnLoad = useRef(open)
  useEffect(() => {
    if (!open) return
    // The page asked for has the keyboard already, and what it was asked from is known.
    if (!pane.current?.contains(document.activeElement)) returnFocus.current = document.activeElement as HTMLElement | null
    const loaded = openOnLoad.current
    openOnLoad.current = false
    if (loaded) { if (!wide) pane.current?.focus({ preventScroll: true }) }
    else if (!wide && !pane.current?.contains(document.activeElement)) tablist.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus()
    const release = () => {
      if (yields.current) { yields.current = false; return }
      const old = returnFocus.current
      if (old?.isConnected && old !== document.body) old.focus()
      else document.querySelector<HTMLElement>('[data-work-trigger]')?.focus()
    }
    return release
  }, [open, wide])
  // Contents and Findings stay put; the open pages and files after them scroll (without a scrollbar). The tab in front
  // is always in view: opening or choosing a tab scrolls the strip to it. Tabs out of view leave a sign at that edge,
  // beside the strip: both signs take their place at once (`more`), and the tab in front is brought into what is left.
  const strip = useRef<HTMLDivElement>(null)
  const [hidden, setHidden] = useState({ before: false, after: false })
  const more = hidden.before || hidden.after
  const measureStrip = () => {
    const box = strip.current
    if (!box) return
    const before = box.scrollLeft > 2, after = box.scrollLeft + box.clientWidth < box.scrollWidth - 2
    setHidden((now) => now.before === before && now.after === after ? now : { before, after })
  }
  useEffect(() => {
    const box = strip.current
    const tab = box?.querySelector<HTMLElement>('.work-page-tab-on')
    if (box && tab) {
      const bounds = box.getBoundingClientRect(), place = tab.getBoundingClientRect()
      if (place.left < bounds.left) box.scrollLeft -= bounds.left - place.left + 12
      else if (place.right > bounds.right) box.scrollLeft += place.right - bounds.right + 12
    }
    measureStrip()
  }, [open, frontKey, shownPages.length, width, expanded, more])
  useEffect(() => {
    const box = strip.current
    if (!box || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measureStrip)
    observer.observe(box)
    return () => observer.disconnect()
  }, [open, shownPages.length > 0])
  const slide = (direction: number) => strip.current?.scrollBy({ left: direction * strip.current.clientWidth * 0.7, behavior: 'smooth' })
  useEffect(() => {
    if (!open) return
    const keys = (event: globalThis.KeyboardEvent) => {
      const el = pane.current
      if (!el || modalOpen()) return
      const at = document.activeElement
      if (event.key === 'Escape' && !event.defaultPrevented && (!wide || el.contains(at))) {
        // Over the conversation it closes a file first, then the notebook. Beside it, an expanded notebook first takes
        // its size back. A text being written keeps its Escape.
        if (wide && at instanceof HTMLElement && (at.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(at.tagName))) return
        event.preventDefault()
        if (fileKey && !wide) closeFile()
        else if (expanded) setNotebookExpanded(false)
        else closeNotebook()
        return
      }
      if (wide || event.key !== 'Tab') return
      const controls = Array.from(el.querySelectorAll<HTMLElement>('button:not([disabled]),a[href],input:not([disabled]),select,[tabindex="0"]'))
        // Not those of the tabs kept behind the one in front: they cannot take the focus.
        .filter((item) => item.tabIndex >= 0 && item.getClientRects().length && !item.closest('.work-panel-kept'))
      const first = controls[0], last = controls.at(-1)
      if (event.shiftKey && (document.activeElement === first || !el.contains(document.activeElement))) {
        event.preventDefault(); last?.focus()
      } else if (!event.shiftKey && (document.activeElement === last || !el.contains(document.activeElement))) {
        event.preventDefault(); first?.focus()
      }
    }
    document.addEventListener('keydown', keys)
    return () => document.removeEventListener('keydown', keys)
  })
  // Closed, the notebook leaves only its announcements; the title bar's Notebook button opens it.
  if (!open) return <span aria-live="polite" className="sr-only">{announcement}</span>
  // The Investigation's view is in the address (a link can name it); its tab comes back on the view last read.
  const planKey = 'plan:' + chat.id
  const showPlan = (view: ViewId) => { setPageSection(planKey, view); openWorkPanel('plan', view) }
  const choose = (key: FixedTab) => openWorkPanel(key, key === 'plan' ? pageSection(planKey) : null)
  // Arrow keys move across every tab, fixed and open pages alike.
  const all = [...tabs.map((key) => () => choose(key)), ...shownPages.map((key) => () => { if (key !== besideKey) openTab(key) })]
  const keys = (event: KeyboardEvent, index: number) => {
    const target = event.key === 'ArrowRight' ? (index + 1) % all.length : event.key === 'ArrowLeft'
      ? (index + all.length - 1) % all.length : event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : -1
    if (target < 0) return
    event.preventDefault()
    all[target]()
    tablist.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[target]?.focus()
  }
  const body = <Beside.Provider value={sideBySide}><div ref={files} className="work-panel-body" style={{ '--panel-min': PANEL_MIN + 'px' } as CSSProperties}>
    {live.map((key) => {
      const page = parsePage(key), aside = key === besideKey, active = key === shown || aside, target = page ? undefined : targets.current.get(key)
      const asked = typeof target === 'string' ? hasResultPlace(target) || hasResultPlace(target + ':pdf') : !!(target?.lines || target?.place)
      return <TabPane key={idOf(key)} place={chat.id + ' ' + key} state={page ? findLane(lanes, page.id)?.state : undefined} fresh={fresh} file={target !== undefined} asked={asked} role="tabpanel" id={aside ? 'work-panel-beside' : active ? 'work-panel-content' : undefined} aria-labelledby={'work-tab-' + key}
        tabIndex={active ? 0 : -1} className={'work-panel-scroll' + (page || key === 'plan' ? ' work-panel-page' : target || key === 'review' ? ' work-panel-file' : '')
          // Those of a pair keep their half behind another tab too: nothing in them is laid out again.
          + (space.room && pairs.some(({ source }) => source === key) ? ' work-panel-left' : space.room && pairs.some(({ pdf }) => pdf === key) ? ' work-panel-right' : '')
          + (active ? '' : ' work-panel-kept')}>
        {target === undefined && key !== 'review' && <ScrollThumb />}
        <KeptTab.Provider value={key}>
          {page?.mode === 'worker' ? <Kept active={active} deps={[chat]}><WorkerPage chat={chat} id={page.id} /></Kept>
            : page ? <Kept active={active} deps={[key]}><SkillPage page={page} /></Kept>
            : target !== undefined ? <Kept name={key} active={active} deps={[chat, typeof target === 'string' ? target : JSON.stringify(target)]}>
              <InNotebookTab.Provider value={true}>
                {typeof target === 'string' ? <ResultPanel chat={chat} id={target} />
                  : target.kind === 'folder' ? <LinkedFile chat={chat.id} target={target} /> : <FilePanel target={target} />}
              </InNotebookTab.Provider></Kept>
            : key === 'contents' ? <Kept active={active} deps={[chat, index.data, index.error, selection?.tab, selection?.selected]}>
              <ContentsTab chat={chat} selection={active && selection || { tab: 'contents', selected: null }} index={index} /></Kept>
            : key === 'record' ? <Kept active={active} deps={[chat, index.data, index.error]}>
              <RecordTab chat={chat} index={index} onOutput={(id) => { const lane = findLane(lanes, id); if (lane) openLane(lane); else openWorkPanel('outputs', id) }} /></Kept>
            : key === 'review' ? <Kept active={active} deps={[chat.id]}><InNotebookTab.Provider value={true}><ReviewPanel chat={chat.id} /></InNotebookTab.Provider></Kept>
            : <Kept active={active} deps={[chat, selection?.selected]}><PlanTab chat={chat} view={viewOf(selection?.selected ?? null, {})} onView={showPlan} /></Kept>}
        </KeptTab.Provider>
      </TabPane>
    })}
  </div></Beside.Provider>
  return <>
    {!wide && !expanded && <div className="work-panel-scrim" onClick={closeNotebook} aria-hidden="true" />}
    {/* Expanded, the notebook covers the conversation, which stays mounted (and keeps its width) underneath. */}
    {wide && expanded && <div className="work-panel-space" style={{ width }} aria-hidden="true" />}
    <aside className={'work-panel' + (steady.current ? ' work-panel-steady' : '') + (dragging ? ' file-panel-dragging' : '') + (expanded ? ' work-panel-expanded' : '')} ref={pane} tabIndex={-1} role={wide ? 'complementary' : 'dialog'} aria-modal={!wide || undefined}
      aria-labelledby="work-panel-title" style={{ '--work-panel-width': width + 'px' } as CSSProperties}>
      {wide && !expanded && <PanelGrip label="Notebook width" width={folds || beside || width !== chosenWidth ? width : notebookWidth} onWidth={(value) => { if (resized(value)) { if (folds) chooseNarrow(); takeWidth(); if (onlyFiles) setAloneAt(clampPanel(value)); else setNotebookWidth(clampPanel(value - beside)) } }}
        onCommit={(value) => { if (resized(value)) rememberWorkPanel(onlyFiles ? { alone: clampPanel(value) } : { width: clampPanel(value - beside) }) }} onDragging={setDragging} />}
      {/* One bar: the notebook's tabs on its title row, then its two buttons. The name stays for assistive technology. */}
      <header className={'work-panel-head work-panel-bar' + ((shownPages.length > 1 || shownPages.length && tabs.length > 2) && !(wide && expanded) && width < ONE_LINE ? ' work-panel-bar-two' : '')
        + (wide && !expanded && width < TWO_TABS && tabs.length + shownPages.length > 2 ? ' work-panel-bar-narrow' : '')}>
        {/* Over the conversation, the way back to it comes first, in words: the tabs' own crosses only close pages. */}
        {!wide && <button type="button" className="btn btn-quiet work-panel-back" onClick={closeNotebook}><span aria-hidden="true">‹</span> Conversation</button>}
        <h2 id="work-panel-title" className="sr-only">Notebook</h2>
        <span aria-live="polite" className="sr-only">{announcement}</span>
        {explorable && <button type="button" className="icon-btn work-files-toggle" aria-pressed={!!filesForm} aria-label="Files of the linked folder" aria-description={toReview ? toReview + ' to review' : undefined}
          title={(filesForm ? 'Hide' : 'Show') + ' the files of the linked folder' + (toggleKeys && ` (${keysShown(toggleKeys)})`) + (fileKeys && `. ${keysShown(fileKeys)} opens one by name.`)}
          onClick={() => filesForm ? hideFiles() : showFiles()}><FolderIcon size={17} />{!!toReview && !filesForm && <i className="explorer-to-review" aria-hidden="true" />}</button>}
        {explorable && <BackForward chat={chat.id} />}
        <div ref={tablist} role="tablist" aria-label="Notebook sections and open pages" className="work-panel-tabs">
          {tabs.map((key, i) => <button type="button" key={key} id={'work-tab-' + key} className="work-tab-fixed"
            role="tab" tabIndex={key === shown || allFiles && !i ? 0 : -1} aria-selected={key === shown} aria-controls="work-panel-content"
            onKeyDown={(event) => keys(event, i)} onClick={() => choose(key)}>{LABELS[key]}
            {key === 'contents' && !!running && <Square variant="running" size={14} />}
            {key === 'review' && !!toReview && <span className="work-tab-count">{toReview}</span>}
            {key === 'record' && !!index.data?.entries.length && <span className="work-tab-count">{index.data.entries.length}</span>}</button>)}
          {shownPages.length > 0 && <span className="work-tab-sep" aria-hidden="true" />}
          {shownPages.length > 0 && <div className={'work-page-strip' + (hidden.before ? ' work-page-more-before' : '') + (hidden.after ? ' work-page-more-after' : '')}>
            {more && <button type="button" className={'work-page-more' + (hidden.before ? '' : ' work-page-more-none')} tabIndex={-1} aria-hidden="true" title="Tabs to the left" onClick={() => slide(-1)}>‹</button>}
            <div ref={strip} className="work-page-tabs" onScroll={measureStrip}
              onWheel={(event) => { if (!event.deltaX && event.deltaY) event.currentTarget.scrollLeft += event.deltaY }}>
              {shownPages.map((key, i) => {
                const page = parsePage(key)
                return page ? <PageTab key={key} chat={chat} page={page} front={key === frontKey} onClose={() => closePage(key)} onKey={(event) => keys(event, tabs.length + i)} />
                  : <FileTab key={'file ' + idOf(key)} chat={chat} tabKey={key} front={key === frontKey} beside={key === besideKey} onOpen={() => key === besideKey ? focusBeside() : openFile(key)} onClose={() => closePage(key)} onKey={(event) => keys(event, tabs.length + i)} />
              })}
            </div>
            {more && <button type="button" className={'work-page-more' + (hidden.after ? '' : ' work-page-more-none')} tabIndex={-1} aria-hidden="true" title="More tabs to the right" onClick={() => slide(1)}>›</button>}
          </div>}
        </div>
        {wide && <><button type="button" className="icon-btn work-panel-expand" aria-pressed={expanded}
          aria-label={expanded ? "Restore the notebook's size" : 'Expand the notebook'} title={expanded ? "Restore the notebook's size" : 'Expand the notebook'}
          onClick={() => setNotebookExpanded(!expanded)}>{expanded ? <RestoreIcon size={18} /> : <ExpandIcon size={18} />}</button>
        <button type="button" className="icon-btn" aria-label="Close the notebook" title="Close the notebook" onClick={closeNotebook}><CloseIcon size={18} /></button></>}
      </header>
      {explorable ? <div ref={row} className={'work-panel-row work-files-' + (filesForm ?? 'none')} style={{ '--files-width': filesNow + 'px' } as CSSProperties}>
        {(filesForm || filesAsked) && <FolderPanel chat={chat.id} form={filesForm} asked={filesAsked} at={menu} front={fileKey ? route.viewer : undefined} onClose={closeMenu} onChanges={widen} onGraph={setGraph} />}
        {filesForm === 'column' && <div className="explorer-edge"><PanelGrip label="Width of the files" width={filesNow} right={{ min: FILES_MIN, max: filesMax }}
          onWidth={(value) => resizeFiles(value)} onCommit={(value) => resizeFiles(value, true)} onDragging={setDragging}
          onFold={(value) => { resizeFiles(value, true); showTree(false) }} /></div>}
        <FilesMenu.Provider value={nameMenu}>{body}</FilesMenu.Provider>
      </div> : body}
    </aside>
  </>
}
