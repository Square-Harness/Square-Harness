// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useState } from 'react'
import { applyTheme, INKS, readInk, readTheme, resolvedTheme, type Ink, type Theme } from '../store'
import { Modal, Tabs, Toggle } from './common'
import { applyBackdrop, backgroundOf, EDGE_CHOICES, FigureMark, isFigure, PaperPreview, readBackdrop, StillMark, UNDER_CHOICES, type Backdrop, type BackgroundChoice, type EdgeChoice, type Place, type Thinking, type UnderChoice } from './Figures'
import { SlidersIcon } from './Icons'
import { Shortcuts } from './Shortcuts'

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

/** How the interface looks, and its keyboard shortcuts. Nothing here needs a Save button: each choice applies and is
 * remembered in this browser when made. What every answer follows (instructions, LaTeX macros, notes) is under Memory. */
export function PersonalizationSettings({ onClose }: { onClose: () => void }) {
  const [look, setLook] = useState<Look>(() => ({ theme: readTheme(), ink: readInk(), ...readBackdrop() }))
  const [tab, setTab] = useState('appearance')
  const chooseLook = (next: Look) => {
    setLook(next)
    applyTheme(next.theme, next.ink)
    applyBackdrop({ place: next.place, edge: next.edge, under: next.under, thinking: next.thinking })
  }
  return (
    <Modal title="Personalization" icon={<SlidersIcon />} onClose={onClose}>
      <Tabs tabs={[{ id: 'appearance', label: 'Appearance' }, { id: 'shortcuts', label: 'Shortcuts' }]} active={tab} onChange={setTab} />
      {tab === 'shortcuts' ? <Shortcuts /> : <Appearance look={look} onChoose={chooseLook} />}
      <div className="modal-actions">
        {tab === 'appearance' && <span className="action-start field-hint">Your instructions and LaTeX macros are under Memory.</span>}
        <button type="button" className="btn btn-primary" onClick={onClose}>Done</button>
      </div>
    </Modal>
  )
}
