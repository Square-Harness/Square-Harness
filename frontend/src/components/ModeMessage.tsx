// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentPropsWithoutRef, type KeyboardEvent, type RefObject } from 'react'
import { MODE_CALLS, callName, coverOf, modeOptions, modeQuery, typedCall, updateCall, validCall, type ModeCall, type ModeQuery } from '../modeCalls'
import type { RouteMode } from '../api'
import { CloseIcon } from './Icons'
import { Glyph } from './Glyph'
import './ModeMessage.css'

// A phone's message box is narrow: its placeholder is shorter.
const PHONE = '(max-width: 760px)'
const onPhone = () => typeof window !== 'undefined' && !!window.matchMedia?.(PHONE).matches
function usePhone() {
  return useSyncExternalStore((change) => {
    const query = window.matchMedia?.(PHONE)
    query?.addEventListener('change', change)
    return () => query?.removeEventListener('change', change)
  }, onPhone)
}

/** Both message boxes grow with wrapped lines. Older desktop WebKit needs to measure the text itself. */
export function MessageField({ input, ...props }: ComponentPropsWithoutRef<'textarea'> & { input?: RefObject<HTMLTextAreaElement | null> }) {
  const local = useRef<HTMLTextAreaElement>(null)
  const ref = input || local
  useLayoutEffect(() => {
    const field = ref.current
    if (!field || CSS.supports('field-sizing: content')) return
    const fit = () => {
      field.style.height = ''
      if (!field.value) return
      // Measure with the full width, without the scrollbar a shorter field may need.
      field.style.overflowY = 'hidden'
      field.style.height = field.scrollHeight + field.offsetHeight - field.clientHeight + 'px'
      field.style.overflowY = ''
    }
    fit()
    if (!field.value) return
    let width = field.clientWidth, frame = 0
    const watch = new ResizeObserver(() => {
      if (field.clientWidth === width) return
      width = field.clientWidth
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(fit)
    })
    watch.observe(field)
    document.fonts.addEventListener('loadingdone', fit)
    return () => {
      watch.disconnect()
      cancelAnimationFrame(frame)
      document.fonts.removeEventListener('loadingdone', fit)
    }
  }, [ref, props.value])
  return <textarea {...props} ref={ref} rows={2} />
}

export function ModeMessage({ value, onChange, call, onCall, onSend, onKey, disabled, placeholder, exclude }: {
  value: string; onChange: (value: string) => void
  /** The field's hint on a wide screen (the start page and a project page have their own). */
  placeholder?: string
  /** Skills this conversation does not offer (a notes conversation's writers). */
  exclude?: RouteMode[]
  call: ModeCall | null; onCall: (call: ModeCall | null) => void
  onSend: () => void; disabled: boolean
  /** Keys the skill menu did not take (message recall); returns true when it handled the key. */
  onKey?: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  const phone = usePhone()
  const selectedCaret = useRef<number | null>(null)
  const listId = useId()
  const [query, setQuery] = useState<ModeQuery | null>(null)
  const queryRef = useRef<ModeQuery | null>(null)
  const dismissed = useRef<{ text: string; start: number } | null>(null)
  const declined = useRef<ModeCall | null>(null)  // a typed call the user cleared stays plain text
  const [active, setActive] = useState(0)
  // Hovering or focusing the selected mode opens its menu; a click keeps it open (touch screens).
  const [pinned, setPinned] = useState(false)
  const chip = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!pinned) return
    const close = (event: MouseEvent) => { if (!chip.current?.contains(event.target as Node)) setPinned(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [pinned])
  const options = query ? modeOptions(query.query, exclude) : []
  const open = !disabled && options.length > 0
  useLayoutEffect(() => {
    const caret = selectedCaret.current
    if (caret === null) return
    selectedCaret.current = null
    input.current?.focus()
    input.current?.setSelectionRange(caret, caret)
  }, [value, call])
  // The list opens above the field when it fits there, else below it (the start page's field is near the top of the
  // window); either way it stays inside the window, shortened if it must be.
  const wrap = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ below: boolean; height: number } | null>(null)
  useLayoutEffect(() => {
    if (!open) { setPlace(null); return }
    const field = wrap.current?.querySelector('textarea')?.getBoundingClientRect()
    if (!field) return
    const MARGIN = 12, GAP = 10, TITLE = 64, WANTED = Math.min(340, window.innerHeight * 0.45)
    const above = field.top - GAP - MARGIN - TITLE, below = window.innerHeight - field.bottom - GAP - MARGIN - TITLE
    const down = above < WANTED && below > above
    setPlace({ below: down, height: Math.max(96, Math.min(WANTED, down ? below : above)) })
  }, [open, options.length])
  // The highlighted option is kept in view by scrolling the list alone, never the page around it.
  useLayoutEffect(() => {
    if (!open) return
    const list = document.getElementById(listId), option = document.getElementById(`${listId}-${active}`)
    if (!list || !option) return
    const box = list.getBoundingClientRect(), item = option.getBoundingClientRect()
    if (item.top < box.top + 5) list.scrollTop -= box.top + 5 - item.top
    else if (item.bottom > box.bottom - 5) list.scrollTop += item.bottom - box.bottom + 5
  }, [active, open, listId, place])
  const refresh = (text: string, start: number, end: number) => {
    const next = modeQuery(text, start, end)
    const shown = next && !(validCall(text, call) && next.start === call.start)
      && !(dismissed.current?.text === text && dismissed.current.start === next.start) ? next : null
    const previous = queryRef.current
    if (shown?.start === previous?.start && shown?.end === previous?.end && shown?.query === previous?.query) return
    queryRef.current = shown
    setQuery(shown)
    setActive(0)
  }
  const select = (index: number) => {
    if (!query || !options[index]) return
    const mode = options[index].mode
    const token = '@' + callName(mode)
    const suffix = value.slice(query.end)
    const space = suffix.length === 0 ? ' ' : ''
    const next = value.slice(0, query.start) + token + space + suffix
    selectedCaret.current = query.start + token.length + space.length
    onChange(next)
    onCall({ mode, start: query.start, end: query.start + token.length })
    setQuery(null)
    queryRef.current = null
  }
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    if (open && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        setActive((index) => (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); select(active); return }
      if (event.key === 'Escape') {
        event.preventDefault()
        dismissed.current = { text: value, start: query!.start }
        queryRef.current = null
        setQuery(null)
        return
      }
    }
    if (onKey?.(event)) return
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); onSend() }
  }
  return (
    <div className="mode-message" ref={wrap}>
      {validCall(value, call) && (() => {
        const info = MODE_CALLS.find((item) => item.mode === call.mode)
        return <div className={'selected-mode-wrap' + (pinned ? ' selected-mode-open' : '')} ref={chip}>
          <div className="selected-mode-menu" role="group" aria-label={`@${callName(call.mode)} options`}>
            <p className="selected-mode-title"><strong>@{callName(call.mode)}</strong>{info && info.label.toLowerCase() !== callName(call.mode) && <span> · {info.label}</span>}</p>
            {info && <p className="selected-mode-about">{info.summary}</p>}

          </div>
          <div className="selected-mode" role="status" tabIndex={0} onClick={() => setPinned((on) => !on)}
            onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setPinned((on) => !on) } else if (event.key === 'Escape') setPinned(false) }}
            aria-haspopup="true" aria-expanded={pinned}>
            <span className={`route-cover mode-${coverOf(call.mode)}`}><Glyph mode={coverOf(call.mode)} /></span>
            <strong>@{callName(call.mode)}</strong><span>Selected for this message</span>
            <button type="button" className="chip-remove" aria-label="Clear selected skill" onClick={(event) => { event.stopPropagation(); declined.current = call; onCall(null); setPinned(false); setQuery(null); input.current?.focus() }}><CloseIcon size={13} /></button>
          </div>
        </div>
      })()}
      {open && <div className={'mode-picker' + (place?.below ? ' mode-picker-below' : '')} style={place ? { visibility: 'visible' } : { visibility: 'hidden' }}>
        <div className="mode-picker-title">Skills {!phone && <span>↑ ↓ to browse · Enter or Tab to select · Esc to dismiss</span>}</div>
        <div id={listId} role="listbox" aria-label="Choose a skill" style={place ? { maxHeight: place.height } : undefined}>
          {options.map((item, index) => <div key={item.mode} id={`${listId}-${index}`} role="option"
            aria-selected={index === active} className={'mode-option' + (index === active ? ' mode-option-active' : '')}
            onMouseEnter={() => setActive(index)} onMouseDown={(event) => event.preventDefault()} onClick={() => select(index)}>
            <span className={`route-cover mode-${coverOf(item.mode)}`}><Glyph mode={coverOf(item.mode)} /></span>
            <span><strong>@{callName(item.mode)}</strong><span className="mode-option-summary">{item.summary}</span></span>
          </div>)}
        </div>
      </div>}
      <MessageField input={input} value={value} onChange={(event) => {
        const next = event.target.value
        // A mode typed out in full counts as picked, unless the user cleared that very call.
        const typed = typedCall(next)
        const declinedHere = typed && declined.current?.mode === typed.mode && declined.current.start === typed.start
        onCall(updateCall(value, next, call) ?? (typed && !declinedHere ? typed : null))
        onChange(next)
        refresh(next, event.target.selectionStart, event.target.selectionEnd)
      }} onSelect={(event) => refresh(value, event.currentTarget.selectionStart, event.currentTarget.selectionEnd)}
        onBlur={() => { queryRef.current = null; setQuery(null) }} onKeyDown={keys}
        placeholder={phone ? 'Message, or @ for a skill' : placeholder || 'Describe what you want to do. Type @ for a skill, or drag and drop files here.'} aria-label="Message"
        role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined} />
    </div>
  )
}
