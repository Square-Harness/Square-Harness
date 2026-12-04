// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The start page: a new conversation before its first message. A headline and its lede, the message box (ChatView's
// own, between them and the rest), then what it can do, shown by example. The message box is never part of this file, so
// that it stays the same element when the first message turns the page into a conversation.
import { useEffect, useState } from 'react'
import type { Project, RouteMode } from '../api'
import { SkillCover } from '../components/AgentGroup'
import { ProjectIcon } from '../components/Icons'
import { Inline, MathMacrosProvider } from '../components/Markdown'
import { ProjectEditor, ProjectFiles } from '../components/Projects'
import { rowState } from '../components/Shell'
import { Square } from '../components/Square'
import { ago } from '../format'
import { LISTED_CALLS } from '../modeCalls'
import { reducedMotion } from '../pageMotion'
import { href } from '../router'
import { refreshLists, useApp, useNow } from '../store'
import './StartPage.css'

/** The skills shown, in the order of the approved design. A skill that becomes hidden (not callable) leaves the list. */
const TILES: RouteMode[] = ['prove', 'quick_review', 'referee', 'typo_check', 'literature', 'check',
  'explain', 'writeup', 'revise', 'tikz', 'investigate', 'python_lab']

export function StartHero() {
  return <div className="start-hero">
    <h1 className="start-title">What are you working on?</h1>
    <p className="start-lede">Ask a question, share a proof or attach your notes. The assistant picks the skills and brings their results back here.</p>
  </div>
}

/** What the harness can do, shown rather than offered: an example request, and the skills the assistant would call
 * for it, lit among all of them. Nothing here is a control: the assistant chooses the skills. The examples follow
 * one another slowly, and stop while a message is being written. */
const EXAMPLES: { ask: string; calls: RouteMode[] }[] = [
  { ask: 'Prove that a bounded sequence in a Hilbert space has a weakly convergent subsequence.', calls: ['prove'] },
  { ask: 'Check the proof of Lemma 2 in my notes.', calls: ['quick_review'] },
  { ask: 'Where is this inequality stated in the literature?', calls: ['check'] },
  { ask: 'Review the manuscript I attached, its statements and its proofs.', calls: ['referee', 'typo_check'] },
  { ask: 'What is known about the narrow escape problem in dimension three?', calls: ['literature'] },
  { ask: 'Explain Section 3 of this paper to me.', calls: ['explain'] },
  { ask: 'Write this conversation up as a LaTeX note.', calls: ['writeup'] },
  { ask: 'Draw the domain, with a small window on its boundary.', calls: ['tikz'] },
  { ask: 'Test this conjecture numerically before I try to prove it.', calls: ['python_lab'] },
  { ask: 'Change the notation in my file and list every change.', calls: ['revise'] },
  { ask: 'Make a plan for this problem and follow several lines of attack.', calls: ['investigate'] },
]
const EXAMPLE_TIME = 4800

export function SkillShowcase({ paused }: { paused: boolean }) {
  const [index, setIndex] = useState(0)
  useEffect(() => {
    if (paused || reducedMotion()) return
    const timer = window.setInterval(() => { if (!document.hidden) setIndex((value) => (value + 1) % EXAMPLES.length) }, EXAMPLE_TIME)
    return () => window.clearInterval(timer)
  }, [paused])
  const skills = TILES.flatMap((mode) => LISTED_CALLS.filter((call) => call.mode === mode))
  // An example whose skills are all hidden in this installation is skipped.
  const usable = EXAMPLES.filter((example) => example.calls.some((mode) => skills.some((call) => call.mode === mode)))
  const example = usable[index % Math.max(usable.length, 1)]
  const called = example ? skills.filter((call) => example.calls.includes(call.mode)) : []
  return <section className="start-skills start-below" aria-labelledby="start-skills-title">
    <div className="start-label"><h2 id="start-skills-title">For example</h2></div>
    {example && <div key={example.ask} className="showcase-example">
      <p className="showcase-ask">“{example.ask}”</p>
      <p className="showcase-calls">The assistant would call {called.map((call) => call.label).join(' and ')}.</p>
    </div>}
    <ul className="showcase-skills" aria-label="The assistant's skills">
      {skills.map((call) => <li key={call.mode} className={'showcase-skill' + (called.includes(call) ? ' showcase-skill-on' : '')} title={call.summary}>
        <SkillCover mode={call.mode} /><span>{call.label}</span>
      </li>)}
    </ul>
  </section>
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
              <strong><Inline mathProse limit={110}>{chat.title}</Inline></strong>
              <span className="project-row-status">{state ? <><Square variant={state.variant} size={12} /><span>{state.text}</span></>
                : <span>{chat.preview ? <Inline mathProse limit={90}>{chat.preview}</Inline> : 'No answer yet'}</span>}</span>
            </span>
            <time className="project-row-time" dateTime={chat.updated_at}>{ago(chat.updated_at)}</time>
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
