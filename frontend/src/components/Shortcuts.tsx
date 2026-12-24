// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useState } from 'react'
import { ACTION_IDS, actionName, assign, isChanged, keysShown, loadEditorKeys, MAC, reset, useShortcuts, type ActionId } from '../shortcuts'

/** The keyboard shortcuts (shortcuts.ts), changed in place: a click on one, then the new keys. */
export function Shortcuts() {
  const keys = useShortcuts()
  const [listening, setListening] = useState<ActionId | null>(null)
  const [message, setMessage] = useState('')
  // Without them (the server was stopped), the keys said in shortcuts.ts are still refused.
  useEffect(() => { loadEditorKeys().catch(() => {}) }, [])
  useEffect(() => {
    if (!listening) return
    // Before anything else on the page: the keys pressed are the answer, not a shortcut.
    const press = (event: KeyboardEvent) => {
      if (event.key === 'Tab') { setListening(null); return }  // the keyboard can leave
      event.preventDefault(); event.stopImmediatePropagation()
      if (event.repeat) return
      if (event.key === 'Escape') { setListening(null); setMessage(''); return }
      const answer = assign(listening, event)
      if (!answer) return
      setMessage(answer.message)
      if (answer.done) setListening(null)
    }
    window.addEventListener('keydown', press, true)
    return () => window.removeEventListener('keydown', press, true)
  }, [listening])
  const desktop = !!globalThis.customElements?.get('square-commands')
  return <div className="shortcuts">
    {ACTION_IDS.map((id) => <div key={id} className="shortcut">
      <span>{actionName(id)}</span>
      {isChanged(id) && <button type="button" className="link-btn" aria-label={`Reset: ${actionName(id)}`} onClick={(event) => {
        event.currentTarget.parentElement?.querySelector<HTMLElement>('.shortcut-keys')?.focus()  // Reset goes away
        setMessage(reset(id))
      }}>Reset</button>}
      <button type="button" className={'shortcut-keys' + (listening === id ? ' shortcut-keys-on' : '')} title="Click, then press the new keys"
        aria-label={`${actionName(id)}: ${listening === id ? 'press the new keys' : keys[id] ? keysShown(keys[id]) : 'no shortcut'}`}
        onBlur={() => setListening(null)}
        onClick={(event) => { event.currentTarget.focus(); setMessage(''); setListening(listening === id ? null : id) }}>
        {listening === id ? 'Press the keys…' : keys[id] ? keysShown(keys[id]) : 'None'}</button>
    </div>)}
    <p className="shortcuts-message" role="status">{message || (listening ? 'Escape cancels.' : 'Click a shortcut, then press the new keys.')}</p>
    <p className="field-hint">{desktop ? 'Your system keeps some keys for itself: if nothing happens here when you press them, choose others.'
      : `Your browser keeps some keys for itself, such as ${MAC ? '⌘T and ⌘N' : 'Ctrl+T and Ctrl+N'}: they open a tab or a window and cannot be used here. If a shortcut does something else in your browser, choose another.`}</p>
  </div>
}
