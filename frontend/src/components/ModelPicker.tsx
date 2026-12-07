// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { ModelChoice } from '../api'
import { selectModel } from '../store'
import aws from '../model-logos/aws.svg'
import deepseek from '../model-logos/deepseek.svg'
import kimi from '../model-logos/kimi.svg'
import mistral from '../model-logos/mistral.svg'
import { ChevronIcon, CheckIcon } from './Icons'
import { useChoiceMenu } from './useChoiceMenu'

const logos: Record<string, string> = { amazon: aws, 'deepseek-ai': deepseek, deepseek, moonshotai: kimi, mistralai: mistral }

function Mark({ model }: { model: ModelChoice }) {
  const logo = logos[model.id.split('/')[0]]
  return <span className="model-mark" aria-hidden="true">{logo ? <img src={logo} alt="" /> : model.name.charAt(0)}</span>
}

export function ModelPicker({ choices, selected }: { choices: ModelChoice[]; selected: ModelChoice }) {
  const picker = useChoiceMenu()
  return (
    <div className="model-picker" {...picker.container}>
      <button type="button" className="model-trigger" {...picker.trigger} aria-label={`Choose model, ${selected.name}`}>
        <Mark model={selected} />
        <span className="model-name">{selected.name}</span>
        <span className="model-chevron"><ChevronIcon size={14} /></span>
      </button>
      {picker.open && <div className="model-options" {...picker.menu} aria-label="Model for new work">
        <p className="model-menu-label">Model for new work</p>
        <p className="model-menu-privacy">Every model is served by providers with zero data retention.</p>
        {choices.map(choice => <button key={choice.id} type="button" role="menuitemradio" aria-checked={choice.id === selected.id}
          className="model-option" tabIndex={-1} onClick={() => { selectModel(choice.id); picker.close() }}>
          <Mark model={choice} />
          <span className="model-option-text">
            <span className="model-name">{choice.name}</span>
            {choice.origin && <span className="model-meta">{choice.origin}</span>}
            {choice.note && <span className={'model-note' + (choice.caution ? ' model-note-caution' : '')}>{choice.note}</span>}
          </span>
          {choice.id === selected.id && <CheckIcon size={16} />}
        </button>)}
      </div>}
    </div>
  )
}
