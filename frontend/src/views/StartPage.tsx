// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The start page: a new conversation before its first message. A headline, the message box (ChatView's
// own, between them and the rest), then what it can do, shown by example. The message box is never part of this file, so
// that it stays the same element when the first message turns the page into a conversation.
import { useEffect, useState } from 'react'
import type { Project, RouteMode } from '../api'
import { SkillCover } from '../components/AgentGroup'
import { ProjectIcon } from '../components/Icons'
import { Inline, MathMacrosProvider } from '../components/Markdown'
import { openProject, ProjectEditor, ProjectFiles } from '../components/Projects'
import { PersonalizationSettings } from '../components/Personalization'
import { rowState } from '../components/Shell'
import { Square } from '../components/Square'
import { ago } from '../format'
import { callName, LISTED_CALLS } from '../modeCalls'
import { reducedMotion } from '../pageMotion'
import { href } from '../router'
import { refreshLists, useApp, useNow } from '../store'
import { WHATS_NEW, type NewsAction } from '../whatsNew'
import './StartPage.css'

/** The skills shown, in the order of the approved design. A skill that becomes hidden (not callable) leaves the list. */
const TILES: RouteMode[] = ['prove', 'quick_review', 'referee', 'typo_check', 'literature', 'check',
  'explain', 'writeup', 'revise', 'tikz', 'investigate', 'python_lab']

export function StartHero() {
  return <div className="start-hero">
    <h1 className="start-title">What are you working on?</h1>
  </div>
}

/** What the harness can do, shown rather than offered: an example request, and the skill the assistant would call
 * for it, lit among all of them. Nothing here is a control: the assistant chooses the skills. The examples follow
 * one another slowly; they stop while a message is being written, and while the pointer is on the skills, where
 * the skill pointed at (or focused from the keyboard) shows its own example and, under it, what it does. */
const EXAMPLES: Partial<Record<RouteMode, string>> = {
  prove: 'Prove that a bounded sequence in a Hilbert space has a weakly convergent subsequence.',
  quick_review: 'Check the proof of Lemma 2 in my notes.',
  referee: 'Review the manuscript I attached, its statements and its proofs.',
  typo_check: 'Find the typos and misprints in my draft before I send it.',
  literature: 'What is known about the narrow escape problem in dimension three?',
  check: 'Where is this inequality stated in the literature?',
  explain: 'Explain Section 3 of this paper to me.',
  writeup: 'Write this conversation up as a LaTeX note.',
  revise: 'Change the notation in my file and list every change.',
  tikz: 'Draw the domain, with a small window on its boundary.',
  investigate: 'Make a plan for this problem and follow several lines of attack.',
  python_lab: 'Test this conjecture numerically before I try to prove it.',
}
const EXAMPLE_TIME = 4800

export function SkillShowcase({ paused }: { paused: boolean }) {
  const [index, setIndex] = useState(0)
  const [pointed, setPointed] = useState<RouteMode | null>(null)
  // The examples follow one another by themselves, and a skill pointed at shows its own for as long as it is pointed
  // at. Only that holds them: the pointer resting anywhere else over the list (between two skills, as it often is
  // while one watches) does not, and they start again from the skill that was pointed at.
  useEffect(() => {
    if (paused || pointed || reducedMotion()) return
    const timer = window.setInterval(() => { if (!document.hidden) setIndex((value) => value + 1) }, EXAMPLE_TIME)
    return () => window.clearInterval(timer)
  }, [paused, pointed])
  // The skills of this installation that have an example, in the order of the approved design.
  const skills = TILES.flatMap((mode) => LISTED_CALLS.filter((call) => call.mode === mode && EXAMPLES[mode]))
  const shown = skills.find((call) => call.mode === pointed) ?? skills[index % Math.max(skills.length, 1)]
  return <section className="start-skills start-below" aria-labelledby="start-skills-title">
    <div className="start-label"><h2 id="start-skills-title">For example</h2></div>
    {shown && <div key={shown.mode} className="showcase-example">
      <p className="showcase-ask">“{EXAMPLES[shown.mode]}”</p>
      {/* The lit skill says which one it is; only a skill pointed at says, under its example, what it does. */}
      {pointed && <p className="showcase-calls"><strong>{shown.label}</strong> <code>@{callName(shown.mode)}</code>. {shown.summary}</p>}
    </div>}
    {/* A finger lifted leaves the skills at once: a tapped skill keeps its example until another tap elsewhere. */}
    <ul className="showcase-skills" aria-label="The assistant's skills"
      onPointerLeave={(event) => { if (event.pointerType !== 'touch') setPointed(null) }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setPointed(null) }}>
      {/* Focused from the keyboard, a skill's name, what it does and its example are read out. */}
      {skills.map((call) => <li key={call.mode} tabIndex={0} className={'showcase-skill' + (call === shown ? ' showcase-skill-on' : '')}
        aria-label={`${call.label}. ${call.summary} For example: “${EXAMPLES[call.mode]}”`}
        onPointerEnter={() => setPointed(call.mode)} onFocus={() => setPointed(call.mode)}
        onPointerLeave={(event) => { if (event.pointerType !== 'touch') { setIndex(skills.indexOf(call)); setPointed(null) } }}>
        <SkillCover mode={call.mode} /><span>{call.label}</span>
      </li>)}
    </ul>
    <WhatsNew />
  </section>
}

/** This version's number and what is new in it (whatsNew.ts), under the skills; it gives way with them. */
function WhatsNew() {
  const version = useApp().status?.version
  const [opened, setOpened] = useState<NewsAction | null>(null)
  if (!version) return null
  const items = (WHATS_NEW[version] || []).slice(0, 3)
  return <div className="start-news">
    <div className="start-label"><h2>{items.length ? `New in version ${version}` : `Version ${version}`}</h2></div>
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
              <strong><Inline unlinked typed={chat.title_source === 'manual'} mathProse limit={110}>{chat.title}</Inline></strong>
              <span className="project-row-status">{state ? <><Square variant={state.variant} size={12} /><span>{state.text}</span></>
                : <span>{chat.preview ? <Inline unlinked mathProse limit={90}>{chat.preview}</Inline> : 'No answer yet'}</span>}</span>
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
