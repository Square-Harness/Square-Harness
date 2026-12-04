// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The start page: a new conversation before its first message. A headline and its lede, the message box (ChatView's
// own, between them and the rest), then the skills as square tiles. The message box is never part of this file, so
// that it stays the same element when the first message turns the page into a conversation.
import { useState } from 'react'
import type { Project, RouteMode } from '../api'
import { SkillCover } from '../components/AgentGroup'
import { ProjectIcon } from '../components/Icons'
import { Inline, MathMacrosProvider } from '../components/Markdown'
import { ProjectEditor, ProjectFiles } from '../components/Projects'
import { rowState } from '../components/Shell'
import { Square } from '../components/Square'
import { ago } from '../format'
import { LISTED_CALLS } from '../modeCalls'
import { href } from '../router'
import { refreshLists, useApp, useNow } from '../store'
import './StartPage.css'

/** The tiles, in the order of the approved design. A skill that becomes hidden (not callable) leaves the grid. */
const TILES: RouteMode[] = ['prove', 'quick_review', 'referee', 'typo_check', 'literature', 'check',
  'explain', 'writeup', 'revise', 'tikz', 'investigate', 'python_lab']

export function StartHero() {
  return <div className="start-hero">
    <h1 className="start-title">What are you working on?</h1>
    <p className="start-lede">Ask a question, share a proof or attach your notes. The assistant picks the skills and brings their results back here.</p>
  </div>
}

/** One tile per skill: its icon, its name, its summary as a tooltip. Choosing one starts the message with its call. */
export function SkillTiles({ onPick }: { onPick: (mode: RouteMode) => void }) {
  const tiles = TILES.flatMap((mode) => LISTED_CALLS.filter((call) => call.mode === mode))
  return <section className="start-skills start-below" aria-labelledby="start-skills-title">
    <div className="start-label">
      <h2 id="start-skills-title">Skills</h2>
      <span>Type @ in your message to call one yourself</span>
    </div>
    <div className="skill-tiles">
      {tiles.map((call) => <button key={call.mode} type="button" className="skill-tile" title={call.summary}
        aria-label={`${call.label}: ${call.summary}`} onClick={() => onPick(call.mode)}>
        <SkillCover mode={call.mode} />
        <span className="skill-tile-name">{call.label}</span>
      </button>)}
    </div>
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
