// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useState, type FormEvent } from 'react'
import { api, type Personalization } from '../api'
import { href } from '../router'
import { applyTheme, INKS, readInk, readTheme, resolvedTheme, type Ink, type Theme } from '../store'
import { ErrorNote, Loading, Modal, Toggle, useLoad } from './common'
import { Glyph } from './Glyph'
import { applyBackground, FIGURE_INFO, FIGURES, PaperPreview, readBackground, SquareFigure, type BackgroundChoice, type FigureName } from './Figures'
import { SlidersIcon } from './Icons'

// Each card shows the side pane, the page and a message in that theme's colours.
const THEMES: { id: Exclude<Theme, 'system'>; name: string; text: string }[] = [
  { id: 'blue', name: 'Blue', text: 'Dark navy.' },
  { id: 'black', name: 'Black', text: 'Dark greys, no blue.' },
  { id: 'white', name: 'White', text: 'Cool white, today\u2019s light theme.' },
  { id: 'paper', name: 'Paper', text: 'Neutral white.' },
]

type Look = { theme: Theme; ink: Ink; background: BackgroundChoice }

/** Theme, ink and background: applied and remembered in this browser as soon as they are chosen. */
function Appearance({ look, onChoose }: { look: Look; onChoose: (look: Look) => void }) {
  const { theme, ink, background } = look
  const shown = resolvedTheme(theme)
  const following = theme === 'system'
  const choose = (theme: Theme, ink: Ink) => onChoose({ ...look, theme, ink })
  // Following the system, no theme is chosen: the one the system gives is marked as such (dashed), not as a choice.
  // Choosing one stops following the system; that is how Black or White are had.
  const shownName = THEMES.find((item) => item.id === shown)?.name
  return <div className="appearance">
    <h3 className="appearance-title">Appearance</h3>
    <fieldset className="appearance-group">
      <legend className="field-label">Theme</legend>
      <Toggle label="Follow the system" checked={following}
        hint={following ? `On: ${shownName} now, because the system is ${shown === 'blue' ? 'dark' : 'light'} (Blue when it is dark, Paper when it is light). Choosing a theme below turns this off.`
          : 'Off: the theme chosen below stays. On, the theme is Blue when the system is dark and Paper when it is light.'}
        onChange={(on) => choose(on ? 'system' : shown, ink)} />
      <div className="theme-cards">
        {THEMES.map((item) => <label key={item.id} className={'theme-card' + (theme === item.id ? ' theme-card-on' : following && shown === item.id ? ' theme-card-system' : '')}>
          <span className={'theme-swatch theme-swatch-' + item.id} aria-hidden="true"><span /><span><span /></span></span>
          <span className="theme-name"><input type="radio" name="theme" value={item.id} checked={theme === item.id}
            onChange={() => choose(item.id, ink)} />{item.name}</span>
          <span className="theme-text">{following && shown === item.id ? <span className="theme-from-system">From the system, now</span> : item.text}</span>
        </label>)}
      </div>
    </fieldset>
    <fieldset className="appearance-group">
      <legend className="field-label">Ink</legend>
      <div className="ink-swatches">
        {INKS.map((item) => <label key={item.id} className={'ink-swatch' + (ink === item.id ? ' ink-swatch-on' : '')}>
          <span className="ink-chip" aria-hidden="true" style={{ background: shown === 'blue' || shown === 'black' ? item.dark : item.light }} />
          <input type="radio" name="ink" className="sr-only" value={item.id} checked={ink === item.id} onChange={() => choose(theme, item.id)} />
          <span>{item.name}</span>
        </label>)}
      </div>
      <p className="field-hint">Blue-black is the default. The ink colours buttons, links, your messages and the Square Harness logo. Skill icons keep their own colours.</p>
    </fieldset>
    <fieldset className="appearance-group">
      <legend className="field-label">Background</legend>
      <div className="figure-choices">
        {(['none', 'auto', ...FIGURES, 'paper'] as BackgroundChoice[]).map((item) => {
          const info = item === 'none' || item === 'auto' || item === 'paper' ? null : FIGURE_INFO[item]
          return <label key={item} className={'figure-choice' + (background === item ? ' figure-choice-on' : '')}
            title={info ? `${info.caption} (${info.field})` : item === 'paper' ? 'A school notebook: small squares and a red margin' : undefined}>
            <input type="radio" name="background" className="sr-only" value={item} checked={background === item} onChange={() => onChoose({ ...look, background: item })} />
            <span className="figure-choice-mark" aria-hidden="true">{info ? <SquareFigure name={item as FigureName} />
              : item === 'auto' ? <SquareFigure name="pyth" /> : item === 'paper' ? <PaperPreview /> : null}</span>
            <span>{info ? info.name : item === 'none' ? 'None' : item === 'paper' ? 'Squared paper' : 'A different one for each conversation'}</span>
          </label>
        })}
      </div>
      <p className="field-hint">A small theorem that fits in a square, drawn faintly behind the conversation. Each conversation can keep its own among the six; the start page shows Pythagoras. Squared paper draws a school notebook's small squares and red margin instead.</p>
    </fieldset>
  </div>
}

export function PersonalizationSettings({ onClose }: { onClose: () => void }) {
  const { data, error } = useLoad(api.personalization, [])
  const [draft, setDraft] = useState<Personalization | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const value = draft || data
  // Theme, ink and background save themselves when chosen. Cancel, × and Esc put back the ones the dialog opened with.
  const [opened] = useState<Look>(() => ({ theme: readTheme(), ink: readInk(), background: readBackground() }))
  const [look, setLook] = useState<Look>(opened)
  const lookChanged = look.theme !== opened.theme || look.ink !== opened.ink || look.background !== opened.background
  const chooseLook = (next: Look) => { setLook(next); applyTheme(next.theme, next.ink); applyBackground(next.background) }
  const cancel = () => { if (lookChanged) { applyTheme(opened.theme, opened.ink); applyBackground(opened.background) } onClose() }
  async function save(event: FormEvent) {
    event.preventDefault()
    if (!value || saving) return
    if (!draft) { onClose(); return }  // only the theme, the ink or the background changed, and those are already saved
    setSaving(true)
    setSaveError('')
    try {
      await api.savePersonalization(value)
      onClose()
    } catch (reason) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
      setSaving(false)
    }
  }
  return (
    <Modal title="Personalization" icon={<SlidersIcon />} onClose={saving ? undefined : cancel}>
      {/* What changes the answers first (instructions, macros, writing style), then how the interface looks. */}
      <p className="modal-lede">Preferences that every new chat message follows, in all your folders. They add to the request and to any project notes.</p>
      <ErrorNote>{error || saveError}</ErrorNote>
      {!value && !error && <Loading />}
      {!value && <Appearance look={look} onChoose={chooseLook} />}
      {value && (
        <form onSubmit={save}>
          <label className="field">
            <span className="field-label">Standing instructions</span>
            <span className="field-hint">How you like answers: language, level of detail, conventions, what to avoid.</span>
            <textarea rows={6} maxLength={4000} disabled={saving} value={value.instructions}
              placeholder={'For example: answer in French; state every hypothesis; prefer short proofs with the key idea first.'}
              onChange={(event) => setDraft({ ...value, instructions: event.target.value })} />
          </label>
          <label className="field">
            <span className="field-label">LaTeX macros</span>
            <span className="field-hint">Declarations such as <code>{String.raw`\newcommand{\RR}{\mathbb{R}}`}</code>, one per line. The model may use them and the chat displays them.</span>
            <textarea className="mono-input" rows={6} maxLength={4000} disabled={saving} spellCheck={false} value={value.macros}
              placeholder={String.raw`\newcommand{\RR}{\mathbb{R}}` + '\n' + String.raw`\DeclareMathOperator{\supp}{supp}`}
              onChange={(event) => setDraft({ ...value, macros: event.target.value })} />
          </label>
          <div className="field personal-style">
            <a className="btn" href={href('style')} onClick={(event) => {
              if (saving || (draft && !window.confirm('Leave without saving your preferences?'))) { event.preventDefault(); return }
              onClose()
            }}>
              <span className="history-mark mode-style" aria-hidden="true"><Glyph mode="style" /></span> Learn my writing style
            </a>
            <span className="field-hint">Your own articles teach write-ups how you write.</span>
          </div>
          <Appearance look={look} onChoose={chooseLook} />
          <div className="modal-actions">
            <button type="button" className="btn" disabled={saving} onClick={cancel}>Cancel</button>
            <button type="submit" className="btn btn-primary" disabled={saving || (!draft && !lookChanged)}>{saving ? 'Saving…' : 'Save preferences'}</button>
          </div>
        </form>
      )}
    </Modal>
  )
}
