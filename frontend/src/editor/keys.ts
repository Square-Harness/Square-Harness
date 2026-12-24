// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The keys of the file editor: the one list that CodeMirrorEditor.tsx loads and that shortcuts.ts keeps for the editor.
// It comes with CodeMirror, so shortcuts.ts never imports it: this module tells it, once loaded.

import { closeBracketsKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, historyKeymap } from '@codemirror/commands'
import type { KeyBinding } from '@codemirror/view'
import { keepForEditor } from '../shortcuts'
import { searchKeys } from './search'

const unbound = new Set(['Mod-Enter'])  // saves and compiles (FileView)

export const editorKeys: readonly KeyBinding[] = [
  ...searchKeys, ...closeBracketsKeymap, ...historyKeymap,
  // Escape that leaves one caret does not also close the file, as it does on a narrow screen.
  ...defaultKeymap.filter((binding) => !unbound.has(binding.key ?? '')).map((binding) => binding.key === 'Escape' ? { ...binding, stopPropagation: true } : binding),
]

// As CodeMirror reads them: the name for this system before the common one, and `shift` for the same keys with Shift.
const system = /Mac/.test(navigator.platform) ? 'mac' : /Win/.test(navigator.platform) ? 'win' : /Linux|X11/.test(navigator.platform) ? 'linux' : 'key'
keepForEditor(editorKeys.flatMap((binding) => {
  const keys = binding[system] ?? binding.key
  return !keys ? [] : [...(binding.run ? [keys] : []), ...(binding.shift ? ['Shift-' + keys] : [])]
}))
