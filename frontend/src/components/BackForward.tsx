// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { travel, useTrail } from '../places'
import { keysShown, useShortcuts } from '../shortcuts'
import { BackIcon, ChevronIcon } from './Icons'
import './BackForward.css'

/** ← and →, left of the notebook's tabs, in the desktop app: where the reader was in the files, and forward again. */
export function BackForward({ chat }: { chat: string }) {
  const { back, forward } = useTrail(chat), keys = useShortcuts()
  const title = (does: string, combo: string) => does + (combo && ` (${keysShown(combo)})`)
  // aria-disabled: the button keeps the keyboard when the last place is reached.
  return <span className="work-places">
    <button type="button" className="icon-btn" aria-label="Back" aria-disabled={!back} title={title('Back to where you were', keys.back)}
      onClick={() => travel(chat, -1)}><BackIcon size={16} /></button>
    <button type="button" className="icon-btn" aria-label="Forward" aria-disabled={!forward} title={title('Forward', keys.forward)}
      onClick={() => travel(chat, 1)}><ChevronIcon size={16} /></button>
  </span>
}
