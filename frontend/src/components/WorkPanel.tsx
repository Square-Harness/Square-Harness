// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { agentLabels, skillName } from '../agents'
import type { Chat } from '../api'
import { notebookPages, pageSection, rememberNotebookPages, rememberWorkPanel, setPageSection, workPreferences } from '../panels'
import { closeWorkPanel, openNotebookPage, openWorkPanel, pageKey, parsePage, useRoute, WORK_TABS, type NotebookPage, type WorkTab } from '../router'
import { researchModeName } from '../outputs'
import { useApp } from '../store'
import { ProofView } from '../views/ProofView'
import { ResearchView } from '../views/ResearchView'
import { WriteupView } from '../views/WriteupView'
import { SkillCover } from './AgentGroup'
import { api } from '../api'
import { useTick } from '../store'
import { useLoad } from './common'
import { ContentsTab } from './ContentsTab'
import { PlanTab } from './PlanTab'
import { RecordTab } from './RecordTab'
import { CloseIcon, NotebookIcon } from './Icons'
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

/** The title bar's way into a closed notebook. */
export function NotebookButton({ chat }: { chat: Chat }) {
  const active = (chat.agents || []).filter((agent) => agent.status === 'running' || agent.status === 'waiting')
  const running = active.filter((agent) => agent.status === 'running').length
  return <button type="button" className="chat-action notebook-open" data-work-trigger aria-expanded={false}
    aria-label={'Open the notebook' + (running ? ': ' + running + ' working' : '')} title="Open the notebook: contents, findings and skill pages"
    onClick={() => openWorkPanel(defaultTab(chat, active.length > 0))}>
    <NotebookIcon size={16} /><span className="chat-action-label">Notebook</span>
    {(chat.agents || []).length > 0 && <span className="notebook-count" aria-hidden="true">{(chat.agents || []).length}</span>}
    {running > 0 && <span className="dot" aria-hidden="true" />}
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

/** A skill's page in a notebook tab: its own sections switch in place and are kept while the tab stays open. */
function SkillPage({ page }: { page: NotebookPage }) {
  const key = pageKey(page)
  const [section, setSection] = useState(() => pageSection(key))
  const embedded = useMemo(() => ({ onTab: (next: string | null) => { setPageSection(key, next); setSection(next) } }), [key])
  if (page.mode === 'prove') return <ProofView id={page.id} tab={section} embedded={embedded} />
  if (page.mode === 'writeup') return <WriteupView id={page.id} tab={section} embedded={embedded} />
  return <ResearchView id={page.id} tab={section} embedded={embedded} />
}

export function WorkPanel({ chat }: { chat: Chat }) {
  const route = useRoute()
  const selection = route.panel
  const investigation = chat.investigation?.phase === 'clarification' ? null : chat.investigation
  // The fixed tabs: Contents (which also shows one worker or one result), Findings, and an investigation's Plan.
  const tabs: FixedTab[] = investigation ? ['contents', 'record', 'plan'] : ['contents', 'record']
  const requested = selection?.tab === 'agents' || selection?.tab === 'outputs' ? 'contents' : selection?.tab
  const tab: FixedTab = requested && (tabs as string[]).includes(requested) ? requested as FixedTab : 'contents'
  // The skill pages open as closable tabs after the fixed ones, like a browser's.
  const front = selection?.tab === 'page' ? parsePage(selection.selected) : null
  const frontKey = front ? pageKey(front) : null
  const [pages, setPages] = useState(() => notebookPages(chat.id))
  useEffect(() => {
    if (!frontKey || pages.includes(frontKey)) return
    const next = [...pages, frontKey]
    setPages(next)
    rememberNotebookPages(chat.id, next)
  }, [frontKey, pages, chat.id])
  const shownPages = frontKey && !pages.includes(frontKey) ? [...pages, frontKey] : pages
  const closePage = (key: string) => {
    const next = pages.filter((item) => item !== key)
    setPages(next)
    rememberNotebookPages(chat.id, next)
    if (key === frontKey) openWorkPanel('contents')
  }
  const tick = useTick(chat.id)
  // Contents and Findings read the same saved index: it is loaded once, while the notebook is open.
  const index = useLoad(() => selection ? api.index({ chat: chat.id }) : Promise.resolve(null), [chat.id, chat.project_id, !!selection], tick)
  const wide = useWide()
  const [width, setWidth] = usePanelWidth(() => workPreferences().width ?? DEFAULT_WIDTH)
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
    if (selection || route.id !== chat.id) return
    const pref = workPreferences()
    const firstParallel = wide && currentTurn && autoTurn.current !== currentTurn && pref.open === undefined
    if (firstParallel) autoTurn.current = currentTurn
    if (wide && first && pref.open || firstParallel) {
      const tab = firstParallel ? 'contents' : pref.tab || 'contents'
      openWorkPanel(tab === 'plan' && !chat.investigation ? 'contents' : tab, null, true)
    }
  }, [selection, route.id, chat.id, chat.investigation, currentTurn, wide])
  usePublishedWidth(pane, selection ? width : 0)
  const returnFocus = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!selection) return
    returnFocus.current = document.activeElement as HTMLElement | null
    const inspector = selection.tab === 'agents' && selection.selected ? pane.current?.querySelector<HTMLElement>('.agent-back') : null
    if (inspector) inspector.focus()
    else if (!wide) tablist.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus()
    const release = () => {
      const old = returnFocus.current
      if (old?.isConnected && old !== document.body) old.focus()
      else document.querySelector<HTMLElement>('[data-work-trigger]')?.focus()
    }
    return release
  }, [!!selection, wide])
  useEffect(() => {
    if (!selection) return
    const keys = (event: globalThis.KeyboardEvent) => {
      const el = pane.current
      if (!el || document.querySelector('.modal-scrim')) return
      if (event.key === 'Escape' && (!wide || el.contains(document.activeElement))) {
        event.preventDefault(); closeWorkPanel(); return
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
  }, [!!selection, wide])
  // Closed, the notebook leaves only its announcements; the title bar's Notebook button opens it.
  if (!selection) return <span aria-live="polite" className="sr-only">{announcement}</span>
  const choose = (key: FixedTab) => openWorkPanel(key)
  // Arrow keys move across every tab, fixed and open pages alike.
  const all = [...tabs.map((key) => () => choose(key)), ...shownPages.map((key) => () => { const page = parsePage(key); if (page) openNotebookPage(page) })]
  const keys = (event: KeyboardEvent, index: number) => {
    const target = event.key === 'ArrowRight' ? (index + 1) % all.length : event.key === 'ArrowLeft'
      ? (index + all.length - 1) % all.length : event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : -1
    if (target < 0) return
    event.preventDefault()
    all[target]()
    tablist.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[target]?.focus()
  }
  return <>
    {!wide && <div className="work-panel-scrim" onClick={closeWorkPanel} aria-hidden="true" />}
    <aside className="work-panel" ref={pane} role={wide ? 'complementary' : 'dialog'} aria-modal={!wide || undefined}
      aria-labelledby="work-panel-title" style={{ '--work-panel-width': width + 'px' } as CSSProperties}>
      {wide && <PanelGrip label="Research panel width" width={width} onWidth={setWidth} onCommit={(value) => rememberWorkPanel({ width: value })} />}
      <header className="work-panel-head">
        <h2 id="work-panel-title">Notebook</h2>
        <span aria-live="polite" className="sr-only">{announcement}</span>
        <button type="button" className="icon-btn" aria-label="Close the notebook" title="Close the notebook" onClick={closeWorkPanel}><CloseIcon size={18} /></button>
      </header>
      <div ref={tablist} role="tablist" aria-label="Notebook sections and open pages" className="work-panel-tabs">
        {tabs.map((key, i) => <button type="button" key={key} id={'work-tab-' + key} className="work-tab-fixed"
          role="tab" tabIndex={!front && key === tab ? 0 : -1} aria-selected={!front && key === tab} aria-controls="work-panel-content"
          onKeyDown={(event) => keys(event, i)} onClick={() => choose(key)}>{LABELS[key]}
          {key === 'contents' && !!running && <span className="dot" aria-hidden="true" />}
          {key === 'record' && !!index.data?.entries.length && <span className="work-tab-count">{index.data.entries.length}</span>}</button>)}
        {shownPages.length > 0 && <span className="work-tab-sep" aria-hidden="true" />}
        {shownPages.length > 0 && <div className="work-page-tabs">{shownPages.map((key, i) => {
          const page = parsePage(key)
          return page && <PageTab key={key} page={page} front={key === frontKey} onClose={() => closePage(key)} onKey={(event) => keys(event, tabs.length + i)} />
        })}</div>}
      </div>
      <div role="tabpanel" id="work-panel-content" aria-labelledby={'work-tab-' + (frontKey || tab)} tabIndex={0}
        className={'work-panel-scroll' + (front ? ' work-panel-page' : '')} key={frontKey || tab}>
        {front ? <SkillPage key={frontKey} page={front} /> : <>
        {tab === 'contents' && <ContentsTab chat={chat} selection={selection} index={index} />}
        {tab === 'record' && <RecordTab chat={chat} index={index} onOutput={(id) => openWorkPanel('outputs', id)} />}
        {tab === 'plan' && <PlanTab chat={chat} />}
        </>}
      </div>
    </aside>
  </>
}
