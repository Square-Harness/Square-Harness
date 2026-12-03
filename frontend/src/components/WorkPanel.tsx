// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { agentLabels, skillName } from '../agents'
import type { Chat } from '../api'
import { rememberWorkPanel, workPreferences } from '../panels'
import { closeWorkPanel, openWorkPanel, useRoute, WORK_TABS, type WorkTab } from '../router'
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
    {running > 0 && <span className="dot" aria-hidden="true" />}
  </button>
}

export function WorkPanel({ chat }: { chat: Chat }) {
  const route = useRoute()
  const selection = route.panel
  const investigation = chat.investigation?.phase === 'clarification' ? null : chat.investigation
  // The fixed tabs: Contents (which also shows one worker or one result), Findings, and an investigation's Plan.
  const tabs: FixedTab[] = investigation ? ['contents', 'record', 'plan'] : ['contents', 'record']
  const requested = selection?.tab === 'agents' || selection?.tab === 'outputs' ? 'contents' : selection?.tab
  const tab: FixedTab = requested && (tabs as string[]).includes(requested) ? requested as FixedTab : 'contents'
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
  const keys = (event: KeyboardEvent, index: number) => {
    const target = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft'
      ? (index + tabs.length - 1) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1
    if (target < 0) return
    event.preventDefault()
    choose(tabs[target])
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
          role="tab" tabIndex={key === tab ? 0 : -1} aria-selected={key === tab} aria-controls="work-panel-content"
          onKeyDown={(event) => keys(event, i)} onClick={() => choose(key)}>{LABELS[key]}
          {key === 'contents' && !!running && <span className="dot" aria-hidden="true" />}
          {key === 'record' && !!index.data?.entries.length && <span className="work-tab-count">{index.data.entries.length}</span>}</button>)}
      </div>
      <div role="tabpanel" id="work-panel-content" aria-labelledby={'work-tab-' + tab} tabIndex={0} className="work-panel-scroll" key={tab}>
        {tab === 'contents' && <ContentsTab chat={chat} selection={selection} index={index} />}
        {tab === 'record' && <RecordTab chat={chat} index={index} onOutput={(id) => openWorkPanel('outputs', id)} />}
        {tab === 'plan' && <PlanTab chat={chat} />}
      </div>
    </aside>
  </>
}
