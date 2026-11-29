// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { api, type ThinkingLevel } from '../api'
import { refreshStatus } from '../store'
import { BulbIcon, CheckIcon, ChevronIcon } from './Icons'
import { ErrorNote } from './common'

const LEVELS: { id: ThinkingLevel; label: string; hint: string }[] = [
  { id: 'low', label: 'Low', hint: 'Faster, fewer tokens' },
  { id: 'high', label: 'High', hint: 'Careful reasoning (default)' },
  { id: 'max', label: 'Max', hint: 'Most thorough, slowest' },
]

/** The composer's "Reasoning: High" setting, at the top right corner of the message box: the model's reasoning effort for new work. */
export function ReasoningMenu({ level }: { level: ThinkingLevel | 'none' }) {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState<ThinkingLevel | null>(null)
  const [error, setError] = useState('')
  const box = useRef<HTMLDivElement>(null)
  const menuId = useId()
  useEffect(() => {
    if (!open) return
    const outside = (event: MouseEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false) }
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', outside)
    document.addEventListener('keydown', escape)
    box.current?.querySelector<HTMLButtonElement>('[aria-checked="true"], [role="menuitemradio"]')?.focus()
    return () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', escape) }
  }, [open])
  const shown = saving ?? level
  const label = LEVELS.find((item) => item.id === shown)?.label ?? 'Off'
  const choose = async (next: ThinkingLevel) => {
    if (next === level) { setOpen(false); return }
    setSaving(next); setError('')
    try {
      await api.setThinking(next)
      await refreshStatus()
      setOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change the reasoning level.')
    } finally { setSaving(null) }
  }
  const arrows = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const items = Array.from(box.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') || [])
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    items[(at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus()
  }
  return (
    <div className="attach-menu reasoning-menu" ref={box}>
      <button type="button" className="btn btn-quiet btn-small reasoning-button" aria-haspopup="menu" aria-expanded={open}
        aria-controls={open ? menuId : undefined} aria-label={`Reasoning: ${label}`} title="Reasoning: how long the model reasons before answering"
        onClick={() => setOpen((on) => !on)}>
        <BulbIcon size={14} /><span className="reasoning-label">Reasoning:</span><strong>{label}</strong><span className="attach-chevron"><ChevronIcon size={13} /></span>
      </button>
      {open && <div className="attach-menu-list reasoning-menu-list" id={menuId} role="menu" aria-label="Reasoning" onKeyDown={arrows}>
        <p className="reasoning-menu-title">How long the model reasons before answering</p>
        {LEVELS.map((item) => (
          <button key={item.id} type="button" role="menuitemradio" aria-checked={shown === item.id} className="attach-menu-item"
            disabled={saving !== null} onClick={() => { void choose(item.id) }}>
            <span><strong>{item.label}</strong><span className="attach-menu-hint">{item.hint}</span></span>
            <span className="reasoning-check" aria-hidden="true">{shown === item.id && <CheckIcon size={15} />}</span>
          </button>
        ))}
        {error && <ErrorNote>{error}</ErrorNote>}
      </div>}
    </div>
  )
}
