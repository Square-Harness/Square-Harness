// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useRef, useState, type FormEvent } from 'react'
import { api, type Personalization } from '../api'
import { href } from '../router'
import { applyTheme, INKS, readInk, readTheme, resolvedTheme, type Ink, type Theme } from '../store'
import { ErrorNote, Loading, Modal, Toggle, useLoad } from './common'
import { Glyph } from './Glyph'
import { applyBackdrop, backgroundOf, EDGE_CHOICES, FigureMark, isFigure, PaperPreview, readBackdrop, StillMark, UNDER_CHOICES, type Backdrop, type BackgroundChoice, type EdgeChoice, type Place, type Thinking, type UnderChoice } from './Figures'
import { SlidersIcon } from './Icons'

// Each card shows the side pane, the page and a message in that theme's colours.
const THEMES: { id: Exclude<Theme, 'system'>; name: string; text: string }[] = [
  { id: 'blue', name: 'Blue', text: 'Dark navy.' },
  { id: 'black', name: 'Black', text: 'Dark greys, no blue.' },
  { id: 'white', name: 'White', text: 'Cool white.' },
  { id: 'paper', name: 'Paper', text: 'Neutral white.' },
]

// The backgrounds (Figures.tsx): off the edge the square or Archimedes; under the text a static theorem (Square: one
// per conversation); in either place the squared paper of the first interface, or nothing.
const BACKGROUND_INFO: Record<BackgroundChoice, { name: string; title: string }> = {
  square: { name: 'Square', title: 'A square, only its edge drawn' },
  odd: { name: 'Odd numbers', title: '1 + 3 + 5 + … = n²' },
  quarters: { name: 'Quarters', title: '¼ + 1⁄16 + 1⁄64 + … = ⅓' },
  disc: { name: 'Archimedes', title: 'The disc takes π/4 of the square' },
  paper: { name: 'Squared paper', title: 'A school notebook: small squares and a red margin' },
  none: { name: 'None', title: 'Nothing behind the text' },
}
const PLACES: { id: Place; name: string }[] = [{ id: 'edge', name: 'Off the edge' }, { id: 'under', name: 'Under the text' }]
const THINKING: { id: Thinking; name: string }[] = [{ id: 'on', name: 'Yes' }, { id: 'off', name: 'Not while thinking' }, { id: 'none', name: 'No' }]
const RUN = ' Between the start page and a conversation, polygons run once through the disc, from the triangle to the circle.'
/** What a background is, in the place it is shown. */
function backgroundHint(place: Place, background: BackgroundChoice, thinking: Thinking) {
  if (background === 'paper') return 'A school notebook’s small squares and red margin, the interface’s first look. It does not move.'
  if (background === 'none') return 'Nothing is drawn behind the text.'
  if (place === 'edge') return (background === 'disc' ? 'A faint square with the disc in it' : 'A faint square, only its edge drawn')
    + ', large on the start page, then in the right margin of a conversation, clear of the text.'
  return (background === 'square' ? 'A small theorem in its square, a different one for each conversation (Pythagoras on the start page),'
    : 'A small theorem in its square,') + ' faint and centred behind the text. It never moves with the work.'
    + (background === 'disc' && thinking !== 'none' ? RUN : '')
}
/** The choices of Thinking animations for a figure off the edge: Not while thinking only for Archimedes, the one figure
 * that moves between pages; for the square it would be the same as No, which is then shown as chosen. */
const thinkingChoices = (background: BackgroundChoice) => background === 'disc' ? THINKING : THINKING.filter((item) => item.id !== 'off')
const shownThinking = (background: BackgroundChoice, thinking: Thinking): Thinking => background !== 'disc' && thinking === 'off' ? 'none' : thinking
/** What each choice of Thinking animations does to the figure shown off the edge. */
function thinkingHint(background: BackgroundChoice, thinking: Thinking) {
  const run = background === 'disc' ? RUN : ''
  if (thinking === 'none') return 'Nothing moves inside the figure: between the start page and a conversation it only glides to its place.'
  if (thinking === 'off') return 'The default. The figure stays at rest while the work runs.' + run
  return `While the assistant or one of its agents thinks, ${background === 'disc' ? 'a polygon closes in on the circle: a triangle for the assistant alone, one side more for each other agent at work' : 'the square turns slowly, and each agent at work after the first adds a turned copy that peels off it'}. The figure comes back to rest when the work stops.` + run
}

type Look = { theme: Theme; ink: Ink } & Backdrop

/** Theme, ink and background: applied and remembered in this browser as soon as they are chosen. */
function Appearance({ look, onChoose }: { look: Look; onChoose: (look: Look) => void }) {
  const { theme, ink, place, thinking } = look
  const background = backgroundOf(look)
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
          : 'Off: the theme chosen below stays. Black is the default. On, the theme is Blue when the system is dark and Paper when it is light.'}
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
      <div className="figure-choices figure-choices-two">
        {PLACES.map((item) => <label key={item.id} className={'figure-choice' + (place === item.id ? ' figure-choice-on' : '')}>
          <input type="radio" name="background-place" className="sr-only" value={item.id} checked={place === item.id} onChange={() => onChoose({ ...look, place: item.id })} />
          <span>{item.name}</span>
        </label>)}
      </div>
      <div className="figure-choices figure-choices-below">
        {(place === 'edge' ? EDGE_CHOICES : UNDER_CHOICES).map((item: BackgroundChoice) => <label key={item} className={'figure-choice' + (background === item ? ' figure-choice-on' : '')} title={BACKGROUND_INFO[item].title}>
          <input type="radio" name="background" className="sr-only" value={item} checked={background === item}
            onChange={() => onChoose(place === 'edge' ? { ...look, edge: item as EdgeChoice } : { ...look, under: item as UnderChoice })} />
          <span className={'figure-choice-mark' + (item === 'none' ? ' figure-choice-none' : '')} aria-hidden="true">
            {item === 'paper' ? <PaperPreview /> : item === 'none' ? null
              : place === 'edge' ? <FigureMark name={item as 'square' | 'disc'} /> : <StillMark choice={item as 'square' | 'odd' | 'quarters' | 'disc'} />}</span>
          <span>{BACKGROUND_INFO[item].name}</span>
        </label>)}
      </div>
      <p className="field-hint">{backgroundHint(place, background, thinking)}</p>
    </fieldset>
    {place === 'edge' && isFigure(background) && <fieldset className="appearance-group">
      <legend className="field-label">Thinking animations</legend>
      <div className={'figure-choices ' + (background === 'disc' ? 'figure-choices-three' : 'figure-choices-two')}>
        {thinkingChoices(background).map((item) => <label key={item.id} className={'figure-choice' + (shownThinking(background, thinking) === item.id ? ' figure-choice-on' : '')}>
          <input type="radio" name="background-thinking" className="sr-only" value={item.id} checked={shownThinking(background, thinking) === item.id} onChange={() => onChoose({ ...look, thinking: item.id })} />
          <span>{item.name}</span>
        </label>)}
      </div>
      <p className="field-hint">{thinkingHint(background, shownThinking(background, thinking))}</p>
    </fieldset>}
  </div>
}

export function PersonalizationSettings({ onClose }: { onClose: () => void }) {
  const { data, error } = useLoad(api.personalization, [])
  const [draft, setDraft] = useState<Personalization | null>(null)
  // What the server last confirmed: the loaded value, then each saved one (its revision is needed for the next save).
  const [kept, setKept] = useState<Personalization | null>(null)
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [saveError, setSaveError] = useState('')
  const base = kept || data
  const value = draft || base
  const changed = !!draft && !!base && (draft.instructions !== base.instructions || draft.macros !== base.macros)
  // Nothing here needs a Save button. Theme, ink and background apply and are remembered when chosen; the instructions
  // and the macros are saved when a field is left and when the dialog closes (its cross, Esc, a click outside, Done).
  const [look, setLook] = useState<Look>(() => ({ theme: readTheme(), ink: readInk(), ...readBackdrop() }))
  const chooseLook = (next: Look) => {
    setLook(next)
    applyTheme(next.theme, next.ink)
    applyBackdrop({ place: next.place, edge: next.edge, under: next.under, thinking: next.thinking })
  }
  // What is saved and what is typed, read at the moment of saving (a field's blur and the dialog's close can come in
  // the same click, before React has drawn the first save's result).
  const busy = useRef<Promise<boolean> | null>(null)
  const savedNow = useRef<Personalization | null>(null)
  const typedNow = useRef<Personalization | null>(null)
  if (!savedNow.current && data) savedNow.current = data
  function persist(): Promise<boolean> {
    if (busy.current) return busy.current.then((ok) => ok ? persist() : false)
    const typed = typedNow.current, last = savedNow.current
    if (!typed || !last || (typed.instructions === last.instructions && typed.macros === last.macros)) return Promise.resolve(true)
    setState('saving')
    setSaveError('')
    busy.current = api.savePersonalization({ ...typed, revision: last.revision }).then((saved) => {
      savedNow.current = saved
      setKept(saved)
      if (typedNow.current === typed) { typedNow.current = null; setDraft(null) }  // nothing typed meanwhile
      setState('saved')
      return true
    }, (reason) => {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
      setState('idle')
      return false
    }).finally(() => { busy.current = null })
    return busy.current
  }
  // Leaving saves first; if the save fails the dialog stays open with the text and the reason.
  const leave = () => { void persist().then((ok) => { if (ok) onClose() }) }
  const edit = (change: Partial<Personalization>) => {
    if (!value) return
    const next = { ...value, ...change }
    typedNow.current = next
    setDraft(next)
    setState('idle')
  }
  return (
    <Modal title="Personalization" icon={<SlidersIcon />} wide onClose={leave}>
      <ErrorNote>{error || saveError}</ErrorNote>
      <form className="personal-columns" onSubmit={(event: FormEvent) => { event.preventDefault(); leave() }}>
        {/* Left: how the interface looks. Right: what every answer follows. */}
        <Appearance look={look} onChoose={chooseLook} />
        <div className="personal-answers">
          <h3 className="appearance-title">Instructions</h3>
          <p className="field-hint personal-lede">Every new chat message follows these, in all your folders. They add to the request and to any project notes.</p>
          {!value && !error && <Loading />}
          {value && <>
            <label className="field">
              <span className="field-label">Standing instructions</span>
              <span className="field-hint">How you like answers: language, level of detail, conventions, what to avoid.</span>
              <textarea rows={8} maxLength={4000} value={value.instructions} onBlur={() => { void persist() }}
                placeholder={'For example: answer in French; state every hypothesis; prefer short proofs with the key idea first.'}
                onChange={(event) => edit({ instructions: event.target.value })} />
            </label>
            <label className="field">
              <span className="field-label">LaTeX macros</span>
              <span className="field-hint">Declarations such as <code>{String.raw`\newcommand{\RR}{\mathbb{R}}`}</code>, one per line. The model may use them and the chat displays them.</span>
              <textarea className="mono-input" rows={8} maxLength={4000} spellCheck={false} value={value.macros} onBlur={() => { void persist() }}
                placeholder={String.raw`\newcommand{\RR}{\mathbb{R}}` + '\n' + String.raw`\DeclareMathOperator{\supp}{supp}`}
                onChange={(event) => edit({ macros: event.target.value })} />
            </label>
            <div className="field personal-style">
              <a className="btn" href={href('style')} onClick={(event) => {
                // The page changes only once the text is saved.
                event.preventDefault()
                void persist().then((ok) => { if (ok) { onClose(); window.location.hash = href('style') } })
              }}>
                <span className="history-mark mode-style" aria-hidden="true"><Glyph mode="style" /></span> Learn my writing style
              </a>
              <span className="field-hint">Your own articles teach write-ups how you write.</span>
            </div>
          </>}
        </div>
        <div className="modal-actions">
          <span className="action-start field-hint" role="status">{state === 'saving' ? 'Saving…' : changed ? 'Saved when you leave a field or close.' : state === 'saved' ? 'Saved.' : 'Changes save themselves.'}</span>
          <button type="submit" className="btn btn-primary">Done</button>
        </div>
      </form>
    </Modal>
  )
}
