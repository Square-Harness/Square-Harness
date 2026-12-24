// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useLayoutEffect, useRef, useState } from 'react'
import { useChoiceMenu } from './useChoiceMenu'
import type { ThinkingLevel } from '../api'
import { saveThinking, useApp } from '../store'
import { BulbIcon, CheckIcon, ChevronIcon } from './Icons'
import { ErrorNote } from './common'

const LEVELS: { id: ThinkingLevel; label: string; hint: string }[] = [
  { id: 'low', label: 'Low', hint: 'Faster, fewer tokens' },
  { id: 'high', label: 'High', hint: 'Careful reasoning (default)' },
  { id: 'max', label: 'Max', hint: 'Most thorough, slowest' },
]

/** The composer's "Reasoning: High" setting, at the top right corner of the message box: the model's reasoning effort for new work. */
export function ReasoningMenu({ level, allowed }: { level: ThinkingLevel | 'none'; allowed?: (ThinkingLevel | 'none')[] }) {
  const picker = useChoiceMenu()
  const { pendingThinking } = useApp()
  const [error, setError] = useState('')
  const list = useRef<HTMLDivElement>(null)
  // It opens to the left of the button's right edge, unless the row has wrapped and puts the button at its start.
  useLayoutEffect(() => {
    const menu = list.current, row = menu?.closest('.composer-top')
    if (menu && row && menu.getBoundingClientRect().left < row.getBoundingClientRect().left) Object.assign(menu.style, { left: '0', right: 'auto', minWidth: '0', width: `min(300px, ${row.clientWidth}px)` })
  }, [picker.open])
  const label = LEVELS.find((item) => item.id === level)?.label ?? 'Off'
  const choose = async (next: ThinkingLevel) => {
    if (pendingThinking) return
    setError('')
    try {
      if (next !== level) await saveThinking(next)
      picker.close()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change the reasoning level.')
    }
  }
  return (
    <div className="attach-menu reasoning-menu" {...picker.container}>
      <button type="button" {...picker.trigger} className="btn btn-quiet btn-small reasoning-button"
        aria-label={`Reasoning: ${label}`} title="Reasoning: how long the model reasons before answering">
        <BulbIcon size={14} /><span className="reasoning-label">Reasoning:</span><strong>{label}</strong><span className="attach-chevron"><ChevronIcon size={13} /></span>
      </button>
      {picker.open && <div ref={list} className="attach-menu-list reasoning-menu-list" {...picker.menu} aria-label="Reasoning">
        <p className="reasoning-menu-title">How long the model reasons before answering</p>
        {LEVELS.filter(item => !allowed || allowed.includes(item.id)).map((item) => (
          <button key={item.id} type="button" role="menuitemradio" tabIndex={-1} aria-checked={level === item.id} className="attach-menu-item"
            aria-disabled={!!pendingThinking} onClick={() => { void choose(item.id) }}>
            <span><strong>{item.label}</strong><span className="attach-menu-hint">{item.hint}</span></span>
            <span className="reasoning-check" aria-hidden="true">{level === item.id && <CheckIcon size={15} />}</span>
          </button>
        ))}
        {error && <ErrorNote>{error}</ErrorNote>}
      </div>}
    </div>
  )
}
