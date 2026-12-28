// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The keyboard shortcuts the user can change (Personalization, Shortcuts): the one list of them, read by whatever
// answers to the keyboard and by whatever names a shortcut on the page. A new one is a line of ACTIONS, added with the
// code that answers to it (`actionOf(event) === 'id'`): the list shows nothing that does not work.
//
// A combination is written 'Ctrl+Alt+Shift+Meta+K': those of the four held, in this order, then the key.

import { useSyncExternalStore } from 'react'
import { base } from 'w3c-keyname'
import { hasFolder } from './folder'

export const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)

/** Each action: its name, its original keys (Mod is Cmd on a Mac, Ctrl elsewhere), and 'desktop' when only the desktop
 * app has it: on the web it is not listed, and its keys keep what the browser does with them. */
const ACTIONS = {
  find: ['Find in this file', 'Mod+F'],
  save: ['Save (and compile a LaTeX file)', 'Mod+S'],
  search: ['Search conversations', 'Mod+K'],
  openFile: ['Open a file of the linked folder', 'Mod+P', 'desktop'],
  searchFiles: ['Search in all files of the linked folder', 'Shift+Mod+F', 'desktop'],
  toggleFiles: ['Show or hide the files of the linked folder', 'Mod+B', 'desktop'],
  closeTab: ['Close the notebook tab in front', 'Mod+W', 'desktop'],
  definition: ['Go to definition', 'F12', 'desktop'],
  back: ['Go back to where you were', 'Ctrl+-', 'desktop'],
  forward: ['Go forward', 'Ctrl+=', 'desktop'],
} as const
export type ActionId = keyof typeof ACTIONS
const desktopOnly = (id: ActionId) => ACTIONS[id].length > 2
export const ACTION_IDS = (Object.keys(ACTIONS) as ActionId[]).filter((id) => !desktopOnly(id) || hasFolder())
export const actionName = (id: ActionId) => ACTIONS[id][0]

const HELD = ['Ctrl', 'Alt', 'Shift', 'Meta']
/** The keys held and the key pressed. The key may itself be '+'. */
function parts(combo: string) {
  const at = combo.lastIndexOf('+', combo.length - 2)
  return at > 0 ? { held: combo.slice(0, at).split('+'), key: combo.slice(at + 1) } : { held: [], key: combo }
}
function here(combo: string) {
  const { held, key } = parts(combo), own = held.map((name) => name === 'Mod' ? MAC ? 'Meta' : 'Ctrl' : name)
  return [...HELD.filter((name) => own.includes(name)), key].join('+')
}
const SIGNS: Record<string, string> = MAC ? { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' } : { Meta: 'Win' }
/** A combination as the page writes it: ⇧⌘F on a Mac, Ctrl+Shift+F elsewhere. */
export function keysShown(combo: string, join = MAC ? '' : '+') {
  const { held, key } = parts(combo)
  return [...held.map((name) => SIGNS[name] ?? name), key].join(join)
}

const original = (id: ActionId) => here(ACTIONS[id][1])

const saying = (list: string[][]) => new Map(list.flatMap(([does, ...combos]) => combos.map((combo) => [here(combo), does] as const)))

/** What the text fields and the system already do with some keys. */
const SYSTEM = saying([
  ['copies text', 'Mod+C'], ['cuts text', 'Mod+X'], ['pastes text', 'Mod+V', 'Shift+Mod+V'], ['selects everything', 'Mod+A'],
  ['undoes the last change', 'Mod+Z'], ['redoes the last change', 'Shift+Mod+Z', ...(MAC ? [] : ['Mod+Y'])],
  ...(MAC ? [
    ['moves the cursor', ...['B', 'F', 'P', 'N', 'E'].flatMap((key) => ['Ctrl+' + key, 'Shift+Ctrl+' + key]), 'Ctrl+A', 'Ctrl+V'],
    ['edits text', 'Ctrl+D', 'Ctrl+H', 'Ctrl+K', 'Ctrl+O', 'Ctrl+T', 'Ctrl+W', 'Ctrl+Alt+H'],
    ['closes, hides or quits', 'Mod+W', 'Mod+H', 'Mod+M', 'Mod+Q'],
  ] : []),
])
/** What the editor does with its keys, said in words. Which keys it has is not decided here: `editorHas`. */
const IN_EDITOR = saying([
  ['goes back to an earlier selection in the editor', 'Mod+U'],
  ['goes forward to a later selection in the editor', MAC ? 'Shift+Mod+U' : 'Alt+U'],
  ['selects the next occurrence in the editor', 'Mod+D'], ['selects every occurrence in the editor', 'Shift+Mod+L'],
  ['goes to the next match in the editor', 'Mod+G', 'F3'], ['goes to the previous match in the editor', 'Shift+Mod+G', 'Shift+F3'],
  ['selects more around the cursor in the editor', 'Mod+I'], ['changes the indentation in the editor', 'Mod+[', 'Mod+]', 'Alt+Mod+\\'],
  ['deletes the line in the editor', 'Shift+Mod+K'], ['goes to the matching bracket in the editor', 'Shift+Mod+\\'],
  ['comments the line in the editor', 'Mod+/'], ['comments the selection in the editor', 'Shift+' + (MAC ? 'Ctrl' : 'Alt') + '+A'],
  ['selects the line in the editor', MAC ? 'Ctrl+L' : 'Alt+L'], ...(MAC ? [] : [['changes what Tab does in the editor', 'Mod+M']]),
])
/** The editor's own keys, from the lists it loads (editor/keys.ts): it answers before any shortcut of this list. Until
 * they are loaded, those said above. */
let editorHas: ReadonlySet<string> = new Set(IN_EDITOR.keys())
/** Loads them, with the editor: before a shortcut is chosen, not with the page. */
export const loadEditorKeys = () => import('./editor/keys')
const HELD_AS: Record<string, string> = { cmd: 'Meta', meta: 'Meta', m: 'Meta', control: 'Ctrl', ctrl: 'Ctrl', c: 'Ctrl', alt: 'Alt', a: 'Alt', shift: 'Shift', s: 'Shift', mod: 'Mod' }
/** Told by editor/keys.ts, as CodeMirror writes keys: 'Shift-Mod-k'. */
export function keepForEditor(keys: string[]) {
  editorHas = new Set(keys.map((name) => {
    const [first] = name.split(' ')  // keys pressed one after the other: the first is enough
    const at = first.lastIndexOf('-', first.length - 2), key = first.slice(at + 1)
    const held = at > 0 ? first.slice(0, at).split('-').map((one) => HELD_AS[one.toLowerCase()] ?? one) : []
    // A capital letter is the one Shift makes: 'Alt-A' is Alt+Shift+A, and leaves Alt+A free.
    if (key.length === 1 && key !== key.toLowerCase()) held.push('Shift')
    return here([...held, key.length > 1 ? key : key.toUpperCase()].join('+'))
  }))
  update(inUse())  // a shortcut kept from before may be one of them
}

const isFunctionKey = (key: string) => key[0] === 'F' && Number(key.slice(1)) > 0
/** Why this combination cannot be a shortcut, whatever the action; '' when it can. */
function refusal(combo: string): string {
  const { held, key } = parts(combo)
  if (key.length > 1 && !isFunctionKey(key)) return `${keysShown(combo)} cannot be a shortcut: this key moves in the text, edits it or has a role of its own.`
  if (key.length === 1 && !held.some((name) => name !== 'Shift')) return `${keysShown(combo)} types text. Add ${MAC ? '⌘ or ⌃' : 'Ctrl or Alt'}, or use a function key.`
  // Option on a Mac, AltGr (seen as Ctrl+Alt) on Windows.
  if (key.length === 1 && held.includes('Alt') && !held.includes('Meta') && held.includes('Ctrl') !== MAC)
    return `${keysShown(combo)} types a character on some keyboards. ${MAC ? 'Add ⌘ or ⌃.' : 'Use Ctrl or Alt alone.'}`
  const taken = editorHas.has(combo), does = SYSTEM.get(combo) ?? (taken ? IN_EDITOR.get(combo) : undefined)
  return does ? `${keysShown(combo)} already ${does}.` : taken ? `${keysShown(combo)} is already used by the editor.` : ''
}

/** The combinations a key press can stand for, the one to show first. The character counts before the place of the key:
 * on an AZERTY keyboard Cmd+A is the key marked A. The key's usual name comes second, for what the character does not
 * tell: a digit that needs Shift, a letter of another alphabet, a character made by Option, an accent key. */
function combosOf(event: KeyboardEvent): string[] {
  // A character being composed (an accent, Japanese), or typed with AltGr, is text.
  if (event.isComposing || event.keyCode === 229 || !MAC && event.getModifierState('AltGraph')) return []
  const { key, code, shiftKey, altKey } = event
  let keys: (string | undefined)[]
  if (key.length > 1 && key !== 'Dead' && key !== 'Unidentified') keys = [key]
  else {
    const char = key.length === 1 ? key : undefined, digit = code.startsWith('Digit') ? code.slice('Digit'.length) : undefined
    const usual = digit ?? base[event.keyCode]
    const made = MAC && altKey  // by Option
    if (char && char.toUpperCase() !== char.toLowerCase() && char < '\x7f' && !made) keys = [char]
    else keys = shiftKey || made || digit && !Object.values(base).includes(char ?? '') ? [usual, char] : [char, usual]
  }
  const held = HELD.filter((name) => event[(name.toLowerCase() + 'Key') as 'ctrlKey'])
  return [...new Set(keys.filter((name) => name !== undefined).map((name) => [...held, name === ' ' ? 'Space' : name.length > 1 ? name : name.toUpperCase()].join('+')))]
}

const KEY = 'square-shortcuts'
type Shortcuts = Record<ActionId, string>
/** What the browser keeps: the changed shortcuts only. Those of an action this version does not know stay there. */
let changed: Record<string, unknown> = {}
let now: Shortcuts = read()
const listeners = new Set<() => void>()

function read(): Shortcuts {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) || '{}')
    changed = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  } catch {
    changed = {}  // storage refused or damaged: the original shortcuts
  }
  return inUse()
}

/** The shortcut of each action. A changed one counts if it could be chosen today and no other has it. An original one
 * that the user gave to another action is left out ('') rather than doing two things. */
function inUse(): Shortcuts {
  const taken = new Map<ActionId, string>(), all = () => [...taken.values()]
  for (const id of ACTION_IDS) {
    const combo = changed[id]
    if (typeof combo === 'string' && combo && here(combo) === combo && !refusal(combo) && !all().includes(combo)) taken.set(id, combo)
  }
  for (const id of ACTION_IDS) if (!taken.has(id)) taken.set(id, all().includes(original(id)) ? '' : original(id))
  return Object.fromEntries(taken) as Shortcuts
}

function update(next: Shortcuts) {
  now = next
  listeners.forEach((listener) => listener())
}
// Another tab of this browser changed them.
if (typeof window !== 'undefined') window.addEventListener('storage', (event) => { if (event.key === KEY || event.key === null) update(read()) })

/** The shortcuts in use, followed as they change. */
export const useShortcuts = () => useSyncExternalStore(follow, () => now)
function follow(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The action of a key press, if any. */
export function actionOf(event: KeyboardEvent): ActionId | undefined {
  const combos = combosOf(event)
  for (const combo of combos) {
    const id = ACTION_IDS.find((id) => now[id] === combo)
    if (id) return id
  }
  // On a Mac, Ctrl also stands for Cmd in a shortcut left as it was, unless Ctrl has a use of its own there.
  const withCtrl = (id: ActionId) => now[id].replace('Meta', 'Ctrl')
  return MAC ? ACTION_IDS.find((id) => now[id] === original(id) && now[id].startsWith('Meta+') && combos.includes(withCtrl(id))
    && !(desktopOnly(id) && SYSTEM.has(withCtrl(id)))) : undefined  // Ctrl+P moves the cursor up, in the message too
}

export const isChanged = (id: ActionId) => now[id] !== original(id) && now[id] !== ''

/** Keep `combo` for the action, or its original keys (null). What to say of it. */
function keep(id: ActionId, combo: string | null): string {
  changed = { ...changed }
  if (combo === null) delete changed[id]; else changed[id] = combo
  update(inUse())
  try {
    localStorage.setItem(KEY, JSON.stringify(changed))
    return 'Saved.'
  } catch {
    return 'Changed until this page closes: the browser does not let Square remember it.'
  }
}

const usedFor = (combo: string, id: ActionId) => `${keysShown(combo)} is already used for “${actionName(id)}”.`

/** Give the keys pressed to the action. Null while only Cmd, Shift… are down. */
export function assign(id: ActionId, event: KeyboardEvent): { done: boolean; message: string } | null {
  if (['Control', 'Alt', 'AltGraph', 'Shift', 'Meta', 'CapsLock', 'Fn'].includes(event.key)) return null
  const combos = combosOf(event), other = ACTION_IDS.find((other) => other !== id && combos.includes(now[other]))
  if (!combos.length) return { done: false, message: 'These keys type text. Choose others.' }
  if (other) return { done: false, message: usedFor(now[other], other) }
  if (combos.includes(original(id))) return { done: true, message: keep(id, null) }
  const refused = combos.map(refusal).find(Boolean)
  return refused ? { done: false, message: refused } : { done: true, message: keep(id, combos[0]) }
}

export function reset(id: ActionId): string {
  const other = ACTION_IDS.find((other) => other !== id && now[other] === original(id))
  return other ? usedFor(original(id), other) : keep(id, null)
}
