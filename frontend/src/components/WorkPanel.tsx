// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { Activity, memo, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { Square } from './Square'
import { agentLabels, deriveAgents, skillName } from '../agents'
import type { Chat } from '../api'
import { filePanelWidth, notebookPages, pageSection, rememberFilePanelWidth, rememberNotebookPages, rememberWorkPanel, setNotebookExpanded, setPageSection, useNotebookExpanded, workPreferences } from '../panels'
import { closeFile, fileTabKey, href, leaveFile, openFileTab, openNotebookPage, openWorkPanel, pageKey, parsePage, useRoute, WORK_TABS, type NotebookPage, type WorkTab } from '../router'
import { chatOutputs } from '../outputs'
import { FilePanel, InNotebookTab } from '../views/FileView'
import { ResultPanel } from './ResultPanel'
import { FileIcon } from './Icons'
import { researchModeName } from '../outputs'
import { useApp } from '../store'
import { ProofView } from '../views/ProofView'
import { ResearchView } from '../views/ResearchView'
import { WriteupView } from '../views/WriteupView'
import { SkillCover, SkillStats } from './AgentGroup'
import { api } from '../api'
import { useTick } from '../store'
import { useLoad } from './common'
import { ContentsTab } from './ContentsTab'
import { PlanTab } from './PlanTab'
import { RecordTab } from './RecordTab'
import { CloseIcon, ExpandIcon, NotebookIcon, RestoreIcon } from './Icons'
import { PanelGrip, usePanelWidth, usePublishedWidth, useWide } from './PanelResize'
import './WorkPanel.css'

const DEFAULT_WIDTH = 500
type FixedTab = 'contents' | 'record' | 'plan'
const LABELS: Record<FixedTab, string> = { contents: 'Contents', record: 'Findings', plan: 'Plan' }

/** The tab the notebook opens on: the one last read, else what is happening in the conversation. */
function defaultTab(chat: Chat, active: boolean): WorkTab {
  const investigation = chat.investigation?.phase === 'clarification' ? null : chat.investigation
  const tabs = WORK_TABS.filter((tab) => tab !== 'plan' || !!investigation)
  const last = workPreferences().tab
  return active ? 'contents' : last && tabs.includes(last) ? last
    : investigation ? 'plan' : (chat.agents || []).length ? 'contents' : 'record'
}

/** The title bar's way into a closed notebook. It opens beside the conversation, never expanded over it. */
export function NotebookButton({ chat }: { chat: Chat }) {
  const active = (chat.agents || []).filter((agent) => agent.status === 'running' || agent.status === 'waiting')
  const running = active.filter((agent) => agent.status === 'running').length
  return <button type="button" className="chat-action notebook-open" data-work-trigger aria-expanded={false}
    aria-label={'Open the notebook' + (running ? ': ' + running + ' working' : '')} title="Open the notebook: contents, findings and skill pages"
    onClick={() => { setNotebookExpanded(false); openWorkPanel(defaultTab(chat, active.length > 0)) }}>
    <NotebookIcon size={16} /><span className="chat-action-label">Notebook</span>
    {(chat.agents || []).length > 0 && <span className="notebook-count" aria-hidden="true">{(chat.agents || []).length}</span>}
    {running > 0 && <Square variant="running" size={14} />}
  </button>
}

// A review job's kind of review, as the conversation's skill names it.
const REVIEW_MODES: Record<string, string> = { quick: 'quick_review', explain: 'explain', typos: 'typo_check' }

/** A notebook tab's name and icon: the skill's name ("Proof"), never the text the model wrote for the worker. */
function usePageInfo(page: NotebookPage) {
  const { research } = useApp()
  const variant = page.mode === 'referee' ? research?.find((job) => job.id === page.id)?.variant : null
  const mode = page.mode === 'referee' ? (variant && REVIEW_MODES[variant]) || 'referee' : page.mode
  return { mode, name: page.mode === 'literature' ? 'Literature review' : researchModeName(mode) }
}

function PageTab({ page, front, onClose, onKey }: { page: NotebookPage; front: boolean; onClose: () => void; onKey: (event: KeyboardEvent) => void }) {
  const info = usePageInfo(page)
  const key = pageKey(page)
  return <div className={'work-page-tab' + (front ? ' work-page-tab-on' : '')}>
    <SkillCover mode={info.mode} size="small" />
    <button type="button" role="tab" id={'work-tab-' + key} aria-selected={front} tabIndex={front ? 0 : -1} aria-controls="work-panel-content"
      className="work-page-name" title={info.name} onKeyDown={onKey} onClick={() => openNotebookPage(page)}>{info.name}</button>
    <button type="button" className="work-page-close" aria-label={`Close the ${info.name} tab`} title={`Close the ${info.name} tab`} onClick={onClose}>
      <CloseIcon size={13} /></button>
  </div>
}

/** A file's name in its tab, split so that a long name shortens before its extension ("A very long tit….pdf"). */
function FileName({ name }: { name: string }) {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || name.length - dot > 6) return <>{name}</>
  return <><span className="work-page-stem">{name.slice(0, dot)}</span><span className="work-page-ext">{name.slice(dot)}</span></>
}

/** A file's tab: a document icon, the file's name and its ×. */
function FileTab({ chat, tabKey, front, onClose, onKey }: { chat: Chat; tabKey: string; front: boolean; onClose: () => void; onKey: (event: KeyboardEvent) => void }) {
  const { proofs, research } = useApp()
  const at = tabKey.indexOf(':'), kind = tabKey.slice(0, at), path = tabKey.slice(at + 1)
  const name = useMemo(() => {
    if (kind === 'file') return path.split('/').pop() || path
    if (kind === 'document') return 'Cited document'
    if (path.startsWith('changes:')) return 'Changes'
    const output = chatOutputs(chat, proofs || [], research || []).find((item) => item.id === path || item.aliases.includes(path))
    return output?.fileName || output?.name || 'Document'
  }, [kind, path, chat, proofs, research])
  return <div className={'work-page-tab' + (front ? ' work-page-tab-on' : '')}>
    <span className="work-file-mark" aria-hidden="true"><FileIcon size={15} /></span>
    <button type="button" role="tab" id={'work-tab-' + tabKey} aria-selected={front} tabIndex={front ? 0 : -1} aria-controls="work-panel-content"
      className="work-page-name" title={kind === 'file' ? path : name} onKeyDown={onKey} onClick={() => openFileTab(tabKey)}><FileName name={name} /></button>
    <button type="button" className="work-page-close" aria-label={`Close the ${name} tab`} title={`Close the ${name} tab`} onClick={onClose}>
      <CloseIcon size={13} /></button>
  </div>
}

/** A kept tab's content: rendered only while it is in front. Going to the back it keeps what it last showed, instead
 * of rendering once more with the props of a moment it is no longer seen. */
const Kept = memo(function Kept({ children }: { active: boolean; children: ReactNode }) { return <>{children}</> },
  (_, next) => !next.active)

/** A skill's page in a notebook tab: its figures first, then its work. Its own sections switch in place and are kept
 * while the tab stays open. */
function SkillPage({ page, chat }: { page: NotebookPage; chat: Chat }) {
  const key = pageKey(page)
  const { proofs, research } = useApp()
  const [section, setSection] = useState(() => pageSection(key))
  const embedded = useMemo(() => ({ onTab: (next: string | null) => { setPageSection(key, next); setSection(next) } }), [key])
  const lane = useMemo(() => deriveAgents(chat, proofs || [], research || []).find((item) => item.job_id === page.id), [chat, proofs, research, page.id])
  return <>
    <div className="skill-stats-wrap"><SkillStats lane={lane} job={page.id} mode={page.mode} /></div>
    {page.mode === 'prove' ? <ProofView id={page.id} tab={section} embedded={embedded} />
      : page.mode === 'writeup' ? <WriteupView id={page.id} tab={section} embedded={embedded} />
      : <ResearchView id={page.id} tab={section} embedded={embedded} />}
  </>
}

export function WorkPanel({ chat }: { chat: Chat }) {
  const route = useRoute()
  const selection = route.panel
  const investigation = chat.investigation?.phase === 'clarification' ? null : chat.investigation
  // The fixed tabs: Contents (which also shows one worker or one result), Findings, and an investigation's Plan.
  const tabs: FixedTab[] = investigation ? ['contents', 'record', 'plan'] : ['contents', 'record']
  const requested = selection?.tab === 'agents' || selection?.tab === 'outputs' ? 'contents' : selection?.tab
  const tab: FixedTab = requested && (tabs as string[]).includes(requested) ? requested as FixedTab : 'contents'
  // Skill pages and files open as closable tabs after the fixed ones, like a browser's. A file's tab is in front
  // when the address names the file (file=, document=, result=), as the viewer's links always have.
  const fileKey = fileTabKey(route)
  const open = !!selection || !!fileKey
  const front = !fileKey && selection?.tab === 'page' ? parsePage(selection.selected) : null
  const frontKey = fileKey || (front ? pageKey(front) : null)
  const [pages, setPages] = useState(() => notebookPages(chat.id))
  useEffect(() => {
    if (!frontKey || pages.includes(frontKey)) return
    const next = [...pages, frontKey]
    setPages(next)
    rememberNotebookPages(chat.id, next)
  }, [frontKey, pages, chat.id])
  const shownPages = frontKey && !pages.includes(frontKey) ? [...pages, frontKey] : pages
  // Every tab but a file's is kept, hidden (React's Activity), once it has been in front: coming back to it is
  // immediate, with its scroll position and its loaded data, instead of a new mount (Findings alone can take a fifth
  // of a second to render). Hidden, its effects are off and its updates wait until the browser is idle, so it never
  // slows the tab in front. A file's tab still mounts when it comes to front, as the viewer always has.
  const shown = fileKey ? null : frontKey || tab
  const [kept, setKept] = useState<string[]>([])
  useEffect(() => { if (shown && !kept.includes(shown)) setKept([...kept, shown]) }, [shown, kept])
  useEffect(() => { if (!open) setKept([]) }, [open])  // reopened, the notebook mounts only the tab it shows
  const live = [...kept, ...(shown && !kept.includes(shown) ? [shown] : [])]
    .filter((key) => (tabs as string[]).includes(key) || shownPages.includes(key))
  const closePage = (key: string) => {
    // A file with unsaved edits asks first, as the viewer always has; nothing is lost silently.
    if (key === fileKey && route.viewer && !leaveFile()) return
    const next = pages.filter((item) => item !== key)
    setPages(next)
    rememberNotebookPages(chat.id, next)
    if (key === fileKey) closeFile()  // back to the tab that was in front before the file
    else if (key === frontKey) openWorkPanel('contents')
  }
  const expanded = useNotebookExpanded()
  const closeNotebook = () => {
    if (route.viewer && !leaveFile()) return
    rememberWorkPanel({ open: false })
    // Reopened later, the notebook comes back beside the conversation, never over it by surprise.
    if (expanded) setNotebookExpanded(false)
    window.location.hash = href(route.mode, route.id, route.tab, route.from)
  }
  const tick = useTick(chat.id)
  // Contents and Findings read the same saved index: it is loaded once, while the notebook is open.
  const index = useLoad(() => open ? api.index({ chat: chat.id }) : Promise.resolve(null), [chat.id, chat.project_id, open], tick)
  const wide = useWide()
  const [notebookWidth, setNotebookWidth] = usePanelWidth(() => workPreferences().width ?? DEFAULT_WIDTH)
  // A file in front keeps the viewer's own remembered width (up to 75% of the window); other tabs the notebook's.
  const [fileWidth, setFileWidth] = usePanelWidth(() => filePanelWidth() ?? Math.round(window.innerWidth * 0.45))
  const [dragging, setDragging] = useState(false)
  const width = fileKey ? fileWidth : notebookWidth
  const pane = useRef<HTMLElement>(null)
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
    if (changes.length) announce(changes.map(lane => skillName(lane.mode) + ': ' + agentLabels[lane.status].toLowerCase() + '.').join(' '))
  }, [chat.agents])
  useEffect(() => {
    const first = !initialized.current
    initialized.current = true
    if (open || route.id !== chat.id) return
    const pref = workPreferences()
    const firstParallel = wide && currentTurn && autoTurn.current !== currentTurn && pref.open === undefined
    if (firstParallel) autoTurn.current = currentTurn
    if (wide && first && pref.open || firstParallel) {
      const tab = firstParallel ? 'contents' : pref.tab || 'contents'
      openWorkPanel(tab === 'plan' && !chat.investigation ? 'contents' : tab, null, true)
    }
  }, [open, route.id, chat.id, chat.investigation, currentTurn, wide])
  usePublishedWidth(pane, open ? width : 0)
  const returnFocus = useRef<HTMLElement | null>(null)
  // Open as the page loads (a reload, a link), the notebook over the conversation takes the focus on itself, not on its
  // tab: focusing the tab drew a focus ring nobody asked for. Tab then goes to its first control.
  const openOnLoad = useRef(open)
  useEffect(() => {
    if (!open) return
    returnFocus.current = document.activeElement as HTMLElement | null
    const loaded = openOnLoad.current
    openOnLoad.current = false
    const inspector = selection?.tab === 'agents' && selection.selected ? pane.current?.querySelector<HTMLElement>('.agent-back') : null
    if (loaded) { if (!wide) pane.current?.focus({ preventScroll: true }) }
    else if (inspector) inspector.focus()
    else if (!wide) tablist.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus()
    const release = () => {
      const old = returnFocus.current
      if (old?.isConnected && old !== document.body) old.focus()
      else document.querySelector<HTMLElement>('[data-work-trigger]')?.focus()
    }
    return release
  }, [open, wide])
  // The tab in front is always in view: when the open tabs overflow the strip (it scrolls, without a scrollbar),
  // opening or choosing a tab scrolls the strip to it.
  useEffect(() => {
    const strip = tablist.current
    const tab = strip?.querySelector<HTMLElement>('.work-page-tab-on')
    if (!strip || !tab) return
    const bounds = strip.getBoundingClientRect(), box = tab.getBoundingClientRect()
    if (box.left < bounds.left) strip.scrollLeft -= bounds.left - box.left + 12
    else if (box.right > bounds.right) strip.scrollLeft += box.right - bounds.right + 12
  }, [open, frontKey, shownPages.length, width, expanded])
  useEffect(() => {
    if (!open) return
    const keys = (event: globalThis.KeyboardEvent) => {
      const el = pane.current
      if (!el || document.querySelector('.modal-scrim')) return
      if (event.key === 'Escape' && (!wide || el.contains(document.activeElement))) {
        // A file keeps the viewer's Escape: on a narrow screen it closes the file, beside a conversation nothing.
        if (fileKey) { if (!wide) { event.preventDefault(); closeFile() } return }
        event.preventDefault(); closeNotebook(); return
      }
      if (wide || event.key !== 'Tab') return
      const controls = Array.from(el.querySelectorAll<HTMLElement>('button:not([disabled]),a[href],input:not([disabled]),select,[tabindex="0"]'))
        .filter((item) => item.tabIndex >= 0 && item.getClientRects().length)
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
  const choose = (key: FixedTab) => openWorkPanel(key)
  // Arrow keys move across every tab, fixed and open pages alike.
  const all = [...tabs.map((key) => () => choose(key)), ...shownPages.map((key) => () => { const page = parsePage(key); if (page) openNotebookPage(page); else openFileTab(key) })]
  const keys = (event: KeyboardEvent, index: number) => {
    const target = event.key === 'ArrowRight' ? (index + 1) % all.length : event.key === 'ArrowLeft'
      ? (index + all.length - 1) % all.length : event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : -1
    if (target < 0) return
    event.preventDefault()
    all[target]()
    tablist.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[target]?.focus()
  }
  return <>
    {!wide && !expanded && <div className="work-panel-scrim" onClick={closeNotebook} aria-hidden="true" />}
    {/* Expanded, the notebook covers the conversation, which stays mounted (and keeps its width) underneath. */}
    {wide && expanded && <div className="work-panel-space" style={{ width }} aria-hidden="true" />}
    <aside className={'work-panel' + (fileKey ? ' file-panel' : '') + (dragging ? ' file-panel-dragging' : '') + (expanded ? ' work-panel-expanded' : '')} ref={pane} tabIndex={-1} role={wide ? 'complementary' : 'dialog'} aria-modal={!wide || undefined}
      aria-labelledby="work-panel-title" style={{ '--work-panel-width': width + 'px' } as CSSProperties}>
      {wide && !expanded && (fileKey
        ? <PanelGrip key="file" label="File viewer width" width={fileWidth} onWidth={setFileWidth} onCommit={rememberFilePanelWidth} onDragging={setDragging} />
        : <PanelGrip key="notebook" label="Notebook width" width={notebookWidth} onWidth={setNotebookWidth} onCommit={(value) => rememberWorkPanel({ width: value })} />)}
      <header className="work-panel-head">
        <h2 id="work-panel-title">Notebook</h2>
        <span aria-live="polite" className="sr-only">{announcement}</span>
        <button type="button" className="icon-btn work-panel-expand" aria-pressed={expanded}
          aria-label={expanded ? "Restore the notebook's size" : 'Expand the notebook'} title={expanded ? "Restore the notebook's size" : 'Expand the notebook'}
          onClick={() => setNotebookExpanded(!expanded)}>{expanded ? <RestoreIcon size={18} /> : <ExpandIcon size={18} />}</button>
        <button type="button" className="icon-btn" aria-label="Close the notebook" title="Close the notebook" onClick={closeNotebook}><CloseIcon size={18} /></button>
      </header>
      <div ref={tablist} role="tablist" aria-label="Notebook sections and open pages" className="work-panel-tabs"
        onWheel={(event) => { if (!event.deltaX && event.deltaY) event.currentTarget.scrollLeft += event.deltaY }}>
        {tabs.map((key, i) => <button type="button" key={key} id={'work-tab-' + key} className="work-tab-fixed"
          role="tab" tabIndex={!frontKey && key === tab ? 0 : -1} aria-selected={!frontKey && key === tab} aria-controls="work-panel-content"
          onKeyDown={(event) => keys(event, i)} onClick={() => choose(key)}>{LABELS[key]}
          {key === 'contents' && !!running && <Square variant="running" size={14} />}
          {key === 'record' && !!index.data?.entries.length && <span className="work-tab-count">{index.data.entries.length}</span>}</button>)}
        {shownPages.length > 0 && <span className="work-tab-sep" aria-hidden="true" />}
        {shownPages.length > 0 && <div className="work-page-tabs">{shownPages.map((key, i) => {
          const page = parsePage(key)
          return page ? <PageTab key={key} page={page} front={key === frontKey} onClose={() => closePage(key)} onKey={(event) => keys(event, tabs.length + i)} />
            : <FileTab key={key} chat={chat} tabKey={key} front={key === frontKey} onClose={() => closePage(key)} onKey={(event) => keys(event, tabs.length + i)} />
        })}</div>}
      </div>
      {fileKey && <div role="tabpanel" id="work-panel-content" aria-labelledby={'work-tab-' + fileKey} tabIndex={0}
        className="work-panel-scroll work-panel-file" key={fileKey}>
        <InNotebookTab.Provider value={true}>
          {route.viewer ? <FilePanel key={fileKey} target={route.viewer} /> : <ResultPanel key={fileKey} chat={chat} id={route.result!} />}
        </InNotebookTab.Provider>
      </div>}
      {live.map((key) => {
        const page = parsePage(key), active = key === shown
        return <Activity key={key} mode={active ? 'visible' : 'hidden'}>
          <div role="tabpanel" id={active ? 'work-panel-content' : undefined} hidden={!active} aria-labelledby={'work-tab-' + key}
            tabIndex={0} className={'work-panel-scroll' + (page ? ' work-panel-page' : '')}>
            <Kept active={active}>
              {page ? <SkillPage page={page} chat={chat} />
                : key === 'contents' ? <ContentsTab chat={chat} selection={active && selection || { tab: 'contents', selected: null }} index={index} />
                : key === 'record' ? <RecordTab chat={chat} index={index} onOutput={(id) => openWorkPanel('outputs', id)} />
                : <PlanTab chat={chat} />}
            </Kept>
          </div>
        </Activity>
      })}
    </aside>
  </>
}
