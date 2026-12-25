// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The start page: a new conversation before its first message. A headline, the message box (ChatView's
// own, between them and the rest), then what it can do, shown by task and example. The message box is never part of this file, so
// that it stays the same element when the first message turns the page into a conversation.
import { useEffect, useMemo, useState } from 'react'
import type { Project } from '../api'
import { Glyph } from '../components/Glyph'
import { ProjectIcon } from '../components/Icons'
import { Inline, MathMacrosProvider } from '../components/Markdown'
import { openProject, ProjectEditor, ProjectFiles } from '../components/Projects'
import { PersonalizationSettings } from '../components/Personalization'
import { rowState } from '../components/Shell'
import { Square } from '../components/Square'
import { day } from '../format'
import { reducedMotion } from '../pageMotion'
import { href } from '../router'
import { refreshLists, useApp, useNow } from '../store'
import { WHATS_NEW, type NewsAction } from '../whatsNew'
import { TASKS, type Task } from '../whatItCanDo'
import { DoneBy } from './AboutView'
import './StartPage.css'

export function StartHero() {
  const { chats } = useApp()
  return <div className="start-hero">
    <h1 className="start-title">What are you working on?</h1>
    {/* Said until there is a first conversation. */}
    {chats?.length === 0 && <p className="start-lede">Ask a question, or attach a paper, a proof or notes. The Assistant answers, or starts a worker for a proof, a
      review, a calculation or a write-up, and brings back its result.</p>}
  </div>
}

/** What the harness can do, shown rather than offered: the tasks people bring (whatItCanDo.ts), and an example
 * request of the one lit. A task, or its example, clicked puts the example in the message box (`onTry`), to be changed
 * before it is sent: the assistant chooses how to do it. The examples follow one
 * another slowly, each pass over the tasks with the next example of each; they stop while a message is being written,
 * and while the pointer is on the tasks, where the task pointed at (or focused from the keyboard) shows its example
 * and, under it, the workers that do it. The full list is the Tips page. */
const EXAMPLE_TIME = 4800

export function TaskShowcase({ paused, onTry }: { paused: boolean; onTry: (example: string) => void }) {
  const [index, setIndex] = useState(0)
  const [pointed, setPointed] = useState<string | null>(null)
  // The examples follow one another by themselves, and a task pointed at shows its own for as long as it is pointed
  // at. Only that holds them: the pointer resting anywhere else over the list (between two tasks, as it often is
  // while one watches) does not, and they start again from the task that was pointed at.
  useEffect(() => {
    if (paused || pointed || reducedMotion()) return
    const timer = window.setInterval(() => { if (!document.hidden) setIndex((value) => value + 1) }, EXAMPLE_TIME)
    return () => window.clearInterval(timer)
  }, [paused, pointed])
  const round = Math.floor(index / TASKS.length)
  const example = (task: Task) => task.examples[round % task.examples.length]
  const shown = TASKS.find((task) => task.id === pointed) ?? TASKS[index % TASKS.length]
  return <section className="start-skills start-below" aria-labelledby="start-skills-title">
    <div className="start-label"><h2 id="start-skills-title">For example</h2><a className="start-all" href={href('about')}>More tips</a></div>
    <div key={shown.id + round} className="showcase-example">
      <button type="button" className="showcase-ask" title="Put it in the message box" onClick={() => onTry(example(shown))}>“{example(shown)}”</button>
      {/* The lit task says which one it is; only a task pointed at says, under its example, who does it. */}
      {pointed && <p className="showcase-calls"><DoneBy by={shown.by} /></p>}
    </div>
    {/* A finger lifted leaves the tasks at once: a tapped task keeps its example until another tap elsewhere. */}
    <ul className="showcase-skills" aria-label="What you can ask for"
      onPointerLeave={(event) => { if (event.pointerType !== 'touch') setPointed(null) }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setPointed(null) }}>
      {/* Focused from the keyboard, a task's name and its example are read out. */}
      {TASKS.map((task, position) => <li key={task.id}><button type="button" className={'showcase-skill' + (task === shown ? ' showcase-skill-on' : '')}
        aria-label={`${task.name}. Put its example in the message box: “${example(task)}”`} onClick={() => { setIndex(round * TASKS.length + position); onTry(example(task)) }}
        onPointerEnter={() => setPointed(task.id)} onFocus={() => setPointed(task.id)}
        onPointerLeave={(event) => { if (event.pointerType !== 'touch') { setIndex(round * TASKS.length + position); setPointed(null) } }}>
        <span className={'agent-cover mode-' + task.cover} aria-hidden="true"><Glyph mode={task.cover} /></span><span>{task.name}</span>
      </button></li>)}
    </ul>
    <WhatsNew />
  </section>
}

/** What is new since this browser's last visit (whatsNew.ts), under the tasks; it gives way with them. A visit is a
 * tab: the version a tab last showed is kept (localStorage), and a new tab shows what came after it, for as long as
 * that tab stays open (sessionStorage), reloads included. A first visit shows what is new in this version. */
const SEEN = 'square-news-seen'
const SINCE = 'square-news-since'
function lastVisit(version: string): string | null {
  try {
    let since = sessionStorage.getItem(SINCE)
    if (since === null) {
      since = localStorage.getItem(SEEN) || ''
      sessionStorage.setItem(SINCE, since)
    }
    localStorage.setItem(SEEN, version)
    return since || null
  } catch { return null }  // storage refused: every visit is a first one
}
const newer = (a: string, b: string) => {
  const left = a.split('.').map(Number), right = b.split('.').map(Number)
  for (let part = 0; part < Math.max(left.length, right.length); part++) {
    if ((left[part] || 0) !== (right[part] || 0)) return (left[part] || 0) > (right[part] || 0)
  }
  return false
}

function WhatsNew() {
  const version = useApp().status?.version
  const [opened, setOpened] = useState<NewsAction | null>(null)
  const since = useMemo(() => version ? lastVisit(version) : null, [version])
  if (!version) return null
  // Every version after the last visit, newest first, up to this one; at most three items, as for one version.
  const versions = since ? Object.keys(WHATS_NEW).filter((key) => newer(key, since) && !newer(key, version)).sort((a, b) => newer(a, b) ? -1 : 1)
    : [version]
  const items = versions.flatMap((key) => WHATS_NEW[key] || []).slice(0, 3)
  const title = !items.length ? `Version ${version}` : since ? 'New since your last visit' : `New in version ${version}`
  return <div className="start-news">
    <div className="start-label"><h2>{title}</h2>{since && items.length > 0 && <span>Version {version}</span>}</div>
    {items.length > 0 && <ul className="start-news-list">{items.map((item) => <li key={item.title}>
      <strong>{item.title}</strong>
      <span>{item.text}</span>
      {item.action && <button type="button" className="link-btn" onClick={() => setOpened(item.action!.opens)}>{item.action.label}</button>}
    </li>)}</ul>}
    {opened === 'personalization' && <PersonalizationSettings onClose={() => setOpened(null)} />}
    {opened === 'new-project' && <ProjectEditor project={null} onClose={() => setOpened(null)}
      onSaved={(project) => { refreshLists(); setOpened(null); openProject(project.id) }} />}
  </div>
}

/** The first lines of a project's notes, as prose: headings and list marks are dropped. */
function notesLead(notes: string) {
  const lines = notes.split('\n').map((line) => line.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/, '').trim())
  return lines.filter(Boolean).join(' ').slice(0, 400)
}

/** A project's page is the start page of a new conversation in it: its name, the start of its notes with a way to
 * edit them, then (below the message box) its conversations and its files. */
export function ProjectHero({ project }: { project: Project }) {
  const [editing, setEditing] = useState(false)
  const lead = notesLead(project.notes)
  return <div className="start-hero project-hero">
    <h1 className="start-title project-title"><ProjectIcon size={30} /><span>{project.name}</span></h1>
    {lead ? <p className="start-lede project-lede"><Inline mathProse limit={400}>{lead}</Inline></p>
      : <p className="start-lede project-lede">No notes yet. The notes hold the goal, the notation and what is known; every new conversation here reads them.</p>}
    <button type="button" className="link-btn project-notes-link" onClick={() => setEditing(true)}>{lead ? 'Edit the notes' : 'Write the notes'}</button>
    {editing && <ProjectEditor project={project} onClose={() => setEditing(false)} onSaved={() => { refreshLists(); setEditing(false) }} />}
  </div>
}

const SHOWN = 20

export function ProjectLists({ project }: { project: Project }) {
  const app = useApp()
  const now = useNow()
  const [all, setAll] = useState(false)
  const chats = (app.chats || []).filter((chat) => chat.project_id === project.id)
  const shown = all ? chats : chats.slice(0, SHOWN)
  return <div className="project-lists start-below">
    <section className="project-list" aria-labelledby="project-chats-title">
      <div className="start-label"><h2 id="project-chats-title">Conversations</h2><span>{chats.length}</span></div>
      {!chats.length && <p className="project-list-empty">No conversations yet. The first message sent from here starts one.</p>}
      {shown.length > 0 && <ul className="project-rows">{shown.map((chat) => {
        const state = rowState(chat, app, now)
        return <li key={chat.id}>
          <MathMacrosProvider definitions={chat.math_macros}>
          <a className="project-chat" href={href(chat.kind, chat.id)}>
            <span className="project-row-text">
              <strong><Inline unlinked mathProse limit={110}>{chat.title}</Inline></strong>
              <span className="project-row-status">{state ? <><Square variant={state.variant} size={12} /><span>{state.text}</span></>
                : <span>{chat.preview ? <Inline unlinked mathProse limit={90}>{chat.preview}</Inline> : 'No answer yet'}</span>}</span>
            </span>
            <time className="project-row-time" dateTime={chat.updated_at}>{day(chat.updated_at, now)}</time>
          </a>
          </MathMacrosProvider>
        </li>
      })}</ul>}
      {chats.length > SHOWN && <button type="button" className="link-btn project-show-all" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? 'Show the latest twenty' : `Show all ${chats.length}`}</button>}
    </section>
    <ProjectFiles project={project} />
  </div>
}
