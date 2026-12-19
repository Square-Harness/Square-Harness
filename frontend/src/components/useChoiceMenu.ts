// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react'

/** One checked choice, with keyboard navigation and focus returned to the trigger. */
export function useChoiceMenu() {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  const close = () => {
    if (box.current?.contains(document.activeElement)) trigger.current?.focus()
    setOpen(false)
  }
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    const initial = box.current?.querySelector<HTMLInputElement>('input[type=search]')
      ?? box.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
      ?? box.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')
    initial?.focus()
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  return {
    open, close,
    container: { ref: box, onBlur: (event: FocusEvent) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) } },
    trigger: {
      ref: trigger, 'aria-haspopup': 'menu' as const, 'aria-expanded': open, 'aria-controls': open ? id : undefined,
      onClick: () => setOpen(value => !value),
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true) }
      },
    },
    menu: { id, role: 'menu', onKeyDown: (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); close(); return }
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
      const at = items.indexOf(document.activeElement as HTMLButtonElement)
      let next: number
      switch (event.key) {
        case 'Home': next = 0; break
        case 'End': next = items.length - 1; break
        case 'ArrowDown': next = (at + 1) % items.length; break
        case 'ArrowUp': next = (at + items.length - 1) % items.length; break
        default: return
      }
      event.preventDefault()
      items[next]?.focus()
    } },
  }
}
