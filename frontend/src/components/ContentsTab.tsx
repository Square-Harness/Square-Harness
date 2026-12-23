// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect } from 'react'
import type { Chat } from '../api'
import { findLane, skillName, stamp, workerNumber, type AgentLane } from '../agents'
import { ago, displayPath, elapsed, plural } from '../format'
import { openFile, openResult, openWorkPanel, pageKey, type WorkSelection } from '../router'
import { useApp, useNow } from '../store'
import { laneStatus, LaneAttempts, LaneMark, openLane, SkillCover, SkillStats, useLanes, WaitingForResults, workSeconds } from './AgentGroup'
import { ChevronIcon, FileIcon } from './Icons'
import { Inline, MathMacrosProvider } from './Markdown'
import { isDocument, OutputsTab, useChatOutputs, type SavedIndex } from './OutputsTab'
import type { WorkOutput } from '../outputs'
import './workTabs.css'

/** The notebook's table of contents: the agents (working first), the files the reader gave, the files produced.
 * One result still opens inside it, from a row or an older link. */
export function ContentsTab({ chat, selection, index }: { chat: Chat; selection: WorkSelection; index?: SavedIndex }) {
  if (selection.tab === 'agents' && selection.selected) return <WorkerLink chat={chat} id={selection.selected} />
  if (selection.tab === 'outputs' && selection.selected) return <OutputsTab chat={chat} selected={selection.selected} onSelect={(id) => openWorkPanel(id ? 'outputs' : 'contents', id)}
    header={<ResultStats chat={chat} output={selection.selected} />} />
  return <div className="work-tab-content contents">
    <MathMacrosProvider definitions={chat.math_macros}>
      <AgentList chat={chat} />
      <GivenFiles chat={chat} />
      <ProducedFiles chat={chat} index={index} />
    </MathMacrosProvider>
  </div>
}

/** An older link to a worker, from when its activity was read inside Contents: its page opens in its place. */
function WorkerLink({ chat, id }: { chat: Chat; id: string }) {
  const page = findLane(useLanes(chat), id)?.page
  const key = page && pageKey(page)
  useEffect(() => { if (key) openWorkPanel('page', key, true) }, [key])
  return key ? null : <p className="empty-note">This task is unavailable.</p>
}

/** A skill without a page of its own opens on its result: the figures of the worker that produced it lead. */
function ResultStats({ chat, output }: { chat: Chat; output: string }) {
  const lanes = useLanes(chat)
  const lane = lanes.find((item) => item.result.outputId === output || item.answer_id === output)
  return lane && lane.page.mode === 'worker' ? <SkillStats lane={lane} /> : null
}

function Section({ title, aside, children }: { title: string; aside?: string; children: React.ReactNode }) {
  return <section className="contents-section" aria-label={title}>
    <div className="contents-head"><h3>{title}</h3>{aside && <span>{aside}</span>}</div>
    {children}
  </section>
}

function AgentList({ chat }: { chat: Chat }) {
  const app = useApp()
  const now = useNow()
  const lanes = useLanes(chat)
  const order = (lane: AgentLane) => lane.status === 'running' ? 0 : lane.status === 'waiting' ? 1 : lane.status === 'scheduled' ? 2 : 3
  const sorted = [...lanes].sort((a, b) => order(a) - order(b)
    || (stamp(b.ended_at || b.started_at) || 0) - (stamp(a.ended_at || a.started_at) || 0))
  const working = lanes.filter((lane) => lane.status === 'running').length
  const waiting = lanes.filter((lane) => lane.status === 'waiting').length
  const scheduled = lanes.filter((lane) => lane.status === 'scheduled').length
  const ended = lanes.filter((lane) => !['running', 'waiting', 'scheduled'].includes(lane.status))
  const endedAs = (state: AgentLane['state'], word: string) => { const n = ended.filter((lane) => lane.state === state).length; return n ? n + ' ' + word : '' }
  const counts = [working ? working + ' working' : '', waiting ? waiting + ' waiting' : '', scheduled ? scheduled + ' scheduled' : '',
    endedAs('paused', 'paused'), endedAs('done', 'finished'), endedAs('stopped', 'stopped'), endedAs('failed', 'stopped by an error')].filter(Boolean).join(', ')
  return <Section title="Agents" aside={counts || undefined}>
    {!lanes.length && !chat.waiting_for_results?.length && <p className="contents-empty">No agent has worked in this conversation yet. When the assistant delegates a proof, a search or an experiment, it is listed here.</p>}
    {sorted.length > 0 && <ul className="contents-list">{sorted.map((lane) => {
      const seconds = workSeconds(lane, now, [...(app.proofs || []), ...(app.research || [])])
      // Two workers of the same skill are told apart by their number, as in the notebook's tabs, and by their question.
      const number = workerNumber(chat.agents || [], lane)
      return <li key={lane.id}>
        <button type="button" className="contents-row" data-task={lane.id} onClick={() => openLane(lane)}>
          <SkillCover mode={lane.mode} />
          <span className="contents-text">
            <span className="contents-name">{skillName(lane.mode)}{number > 0 && ' ' + number}{number > 0 && lane.objective
              ? <>: <Inline unlinked mathProse limit={90}>{lane.objective}</Inline></> : null}</span>
            <span className="contents-status"><LaneMark lane={lane} /><span>{laneStatus(lane)}</span><LaneAttempts lane={lane} /></span>
          </span>
          {Number.isFinite(seconds) && <time className="contents-time">{elapsed(seconds)}</time>}
          <ChevronIcon size={15} />
        </button>
      </li>
    })}</ul>}
    <WaitingForResults tasks={chat.waiting_for_results} />
  </Section>
}

/** The files attached to the reader's messages, in the order they were given. */
function GivenFiles({ chat }: { chat: Chat }) {
  const { status } = useApp()
  const paths = [...new Set(chat.transcript.flatMap((item) => item.role === 'user' ? item.files || [] : []))]
  const root = status?.workspace_path ? status.workspace_path + '/' : ''
  return <Section title="Files you gave" aside={paths.length ? plural(paths.length, 'file') : 'none'}>
    {!paths.length && <p className="contents-empty">Nothing attached yet. Attach files from the message box<span className="phone-hidden">, or drop them on it</span>.</p>}
    {paths.length > 0 && <ul className="contents-list">{paths.map((path) => {
      const shown = displayPath(path)
      const folder = shown.includes('/') ? shown.slice(0, shown.lastIndexOf('/')) : ''
      return <li key={path} className="contents-file">
        <span className="contents-file-icon" aria-hidden="true"><FileIcon size={16} /></span>
        <span className="contents-text"><span className="contents-name">{shown.split('/').pop()}</span>
          {folder && <span className="contents-status">{folder}</span>}</span>
        <button type="button" className="link-btn contents-link" onClick={() => openFile(root + path)}>Open</button>
      </li>
    })}</ul>}
  </Section>
}

/** What the agents produced: each document or download with what made it, to open beside the conversation or save. */
function ProducedFiles({ chat, index }: { chat: Chat; index?: SavedIndex }) {
  const workspace = useApp().status?.workspace_path
  const folder = workspace ? workspace + '/' : ''
  const { outputs, loaded, error } = useChatOutputs(chat, null, index)
  const open = (output: WorkOutput) => {
    if (output.kind === 'document' && output.path) openFile(folder + output.path)
    else if (isDocument(output)) openResult(output.id)
    else openWorkPanel('outputs', output.id)
  }
  return <Section title="Files produced" aside={outputs.length ? plural(outputs.length, 'document') : loaded ? 'none' : undefined}>
    {!outputs.length && <p className="contents-empty">{error || (loaded ? 'Answers, proofs, reviews, documents and figures the agents produce are listed here.' : 'Loading…')}</p>}
    {outputs.length > 0 && <ul className="contents-list">{outputs.map((output) => {
      // Two files of the same name (two proofs' review.md) are told apart by the request that made each and its time.
      const name = output.fileName || output.name
      const twin = outputs.some((other) => other !== output && (other.fileName || other.name) === name)
      return <li key={output.id} className="contents-file">
      <span className="contents-file-icon" aria-hidden="true"><FileIcon size={16} /></span>
      <span className="contents-text">
        <span className="contents-name">{name}</span>
        <span className="contents-status"><span className="contents-status-text">{[output.producer, output.fileName && output.name !== output.fileName ? output.name : ''].filter(Boolean).join(', ')}
          {twin && output.objective && <>, for “<Inline mathProse limit={60}>{output.objective}</Inline>”</>}
          {twin && output.time && <>{', saved ' + ago(output.time)}</>}</span></span>
      </span>
      <button type="button" className="link-btn contents-link" onClick={() => open(output)}>Open</button>
      {output.download && <a className="contents-link" href={output.download} download>Download</a>}
    </li>})}</ul>}
  </Section>
}
