// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useState } from 'react'
import type { ModelChoice } from '../api'
import { currentThinking, selectModel, useApp } from '../store'
import aws from '../model-logos/aws.svg'
import deepseek from '../model-logos/deepseek.svg'
import kimi from '../model-logos/kimi.svg'
import mistral from '../model-logos/mistral.svg'
import { ChevronIcon, CheckIcon } from './Icons'
import { levelLabel, ReasoningLevels } from './ReasoningMenu'
import { useChoiceMenu } from './useChoiceMenu'

const logos: Record<string, string> = { amazon: aws, 'deepseek-ai': deepseek, deepseek, moonshotai: kimi, mistralai: mistral }

function Mark({ model }: { model: ModelChoice }) {
  const logo = logos[model.id.split('/')[0]]
  return <span className="model-mark" aria-hidden="true">{logo ? <img src={logo} alt="" /> : model.name.charAt(0)}</span>
}

/** The model for new work and, at the foot of the same menu, how long it reasons. The button names the level only when
 * it is not the usual one (High). */
export function ModelPicker({ choices, selected, profile }: { choices: ModelChoice[]; selected: ModelChoice; profile?: string }) {
  const picker = useChoiceMenu()
  const thinking = currentThinking(useApp())
  const [query, setQuery] = useState('')
  useEffect(() => { if (!picker.open) setQuery('') }, [picker.open])
  const direct = profile === 'mistral'
  const matches = direct && query ? choices.filter(choice => choice.id.toLowerCase().includes(query.trim().toLowerCase())) : choices
  return (
    <div className="model-picker" {...picker.container}>
      <button type="button" className="model-trigger" {...picker.trigger} aria-label={`Choose model, ${selected.name}` + (thinking ? `. Reasoning: ${levelLabel(thinking)}` : '')}>
        <Mark model={selected} />
        <span className="model-name">{selected.name}{thinking && thinking !== 'high' && <span className="model-level">Reasoning: {levelLabel(thinking)}</span>}</span>
        <span className="model-chevron"><ChevronIcon size={14} /></span>
      </button>
      {picker.open && <div className="model-options">
        {direct && <input type="search" className="text-input model-search" aria-label="Filter models" placeholder="Filter models"
          value={query} onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); picker.close() }
            if (event.key === 'ArrowDown' || event.key === 'Enter') {
              event.preventDefault()
              picker.container.ref.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')?.focus()
            }
          }} />}
        <div {...picker.menu} aria-label="Model for new work">
          <div className="model-list">
            <p className="model-menu-label">{direct ? 'Served through Mistral AI'
              : profile === 'compatible' ? selected.provider_label || 'OpenAI-compatible' : 'Model for new work'}</p>
            {profile === 'compatible' && <p className="model-menu-privacy">Change model in desktop setup.
              {selected.required_tool_choice === false && ' Required tool calls are unavailable.'}
              {selected.named_tool_choice === false && ' Named tool calls are unavailable.'}</p>}
            {profile === 'openrouter' && <p className="model-menu-privacy">Every model is served by providers with zero data retention.</p>}
            {!matches.length && <p className="model-menu-label">No matching models</p>}
            {matches.map(choice => <button key={choice.id} type="button" role="menuitemradio" aria-checked={choice.id === selected.id}
              className="model-option" tabIndex={-1} onClick={() => { selectModel(choice.id); picker.close() }}>
              <Mark model={choice} />
              <span className="model-option-text">
                <span className="model-name">{choice.name}</span>
                {choice.origin && <span className="model-meta">{choice.origin}</span>}
                {choice.note && <span className={'model-note' + (choice.caution ? ' model-note-caution' : '')}>{choice.note}</span>}
              </span>
              {choice.id === selected.id && <CheckIcon size={16} />}
            </button>)}
          </div>
          {thinking && <ReasoningLevels menu level={thinking} allowed={selected.reasoning_efforts} />}
        </div>
      </div>}
    </div>
  )
}
