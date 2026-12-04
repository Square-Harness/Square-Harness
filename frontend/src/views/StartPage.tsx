// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The start page: a new conversation before its first message. A headline and its lede, the message box (ChatView's
// own, between them and the rest), then the skills as square tiles. The message box is never part of this file, so
// that it stays the same element when the first message turns the page into a conversation.
import type { RouteMode } from '../api'
import { SkillCover } from '../components/AgentGroup'
import { LISTED_CALLS } from '../modeCalls'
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
  return <section className="start-skills" aria-labelledby="start-skills-title">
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
