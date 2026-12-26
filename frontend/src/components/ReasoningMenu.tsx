// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useId, useState, type KeyboardEvent } from 'react'
import type { ThinkingLevel } from '../api'
import { saveThinking, useApp } from '../store'
import { ErrorNote } from './common'

const LEVELS: { id: ThinkingLevel; label: string; hint: string }[] = [
  { id: 'low', label: 'Low', hint: 'Faster, fewer tokens' },
  { id: 'high', label: 'High', hint: 'Careful reasoning (default)' },
  { id: 'max', label: 'Max', hint: 'Most thorough, slowest' },
]
/** A level by name; a model that does not reason is Off. */
export const levelLabel = (level: ThinkingLevel | 'none') => LEVELS.find((item) => item.id === level)?.label ?? 'Off'

/** How long the model reasons before answering, for new work: the levels the model allows, as one line of buttons, and
 * what the chosen one gives. At the foot of the model menu (`menu`, ModelPicker) they are choices of that menu, which its
 * arrow keys and Tab reach; a server without a list of models shows them by themselves (Shell). */
export function ReasoningLevels({ level, allowed, menu }: { level: ThinkingLevel | 'none'; allowed?: (ThinkingLevel | 'none')[]; menu?: boolean }) {
  const { pendingThinking } = useApp()
  const [error, setError] = useState('')
  const title = useId()
  const choose = async (next: ThinkingLevel) => {
    if (pendingThinking || next === level) return
    setError('')
    try {
      await saveThinking(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change the reasoning level.')
    }
  }
  const beside = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const next = event.key === 'ArrowRight' ? document.activeElement?.nextElementSibling : document.activeElement?.previousElementSibling
    if (next instanceof HTMLButtonElement) next.focus()
  }
  return (
    <div className="model-reasoning">
      <p className="model-menu-label" id={title}>Reasoning</p>
      <p className="model-note">How long the model thinks before it answers. For your next messages: work already started keeps its level.</p>
      <span className="segmented" role={menu ? 'group' : 'radiogroup'} aria-labelledby={title} onKeyDown={beside}>
        {LEVELS.filter((item) => !allowed?.length || allowed.includes(item.id)).map((item) => (
          <button key={item.id} type="button" role={menu ? 'menuitemradio' : 'radio'} aria-checked={level === item.id}
            aria-disabled={!!pendingThinking} onClick={() => { void choose(item.id) }}>{item.label}</button>))}
      </span>
      <p className="model-note">{LEVELS.find((item) => item.id === level)?.hint ?? 'Off'}</p>
      {error && <ErrorNote>{error}</ErrorNote>}
    </div>
  )
}
