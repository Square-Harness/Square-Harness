// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// In a LaTeX file of the workspace or of the linked folder, the keys of the bibliography after \cite{ and the labels after
// \ref{ (and the commands like them). The document is read once each time such a command is typed, with the unsaved texts of
// the page (`texNamesOf`: by the server, or through the bridge of the app); the list is then searched here at each key. No
// key ever waits for it: until it comes, typing goes on without a list.

import { acceptCompletion, autocompletion, closeCompletion, completionStatus, currentCompletions, moveCompletionSelection, pickedCompletion, startCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { Prec, StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state'
import { EditorView, keymap, showTooltip, type Tooltip } from '@codemirror/view'
import { api, type TexNames } from '../api'
import { drafts, isLinked, linkedPath } from '../fileDrafts'
import { folderTexNames } from '../folder'
import { linkedKey } from '../router'

type Kind = 'cite' | 'ref'
/** The key at the caret, from `from` to `to`, in an argument opened by the brace at `open`; `query`: what is before the caret.
 * `closed`: how far its closing brace is from `to` when nothing is between them, -1 when it is further, null when there is none. */
type Argument = { kind: Kind; open: number; from: number; to: number; query: string; closed: number | null }

/** Where the comment of a line starts, or its end. A % in an address does not start one. */
function commentAt(line: string) {
  const match = /(?:^|[^\\])(?:\\\\)*%/.exec(line.replace(/\\(?:url|href|nolinkurl|path)\s*\{[^{}]*\}/g, (address) => ' '.repeat(address.length)))
  return match ? match.index + match[0].length - 1 : line.length
}
const COMMAND = /(?:^|[^\\])(?:\\\\)*\\([A-Za-z]+)\*?((?:\s*\[[^\][]*\]|\s*\{[^{}]*\})*)\s*$/
/** Commands of this name that take something else than a key. */
const OTHERS = ['citation', 'citestyle', 'setcitestyle', 'defcitealias', 'declarecitecommand', 'href']

function kindOf(before: string): Kind | null {
  const match = COMMAND.exec(before)
  if (!match) return null
  const name = match[1].toLowerCase()
  // Only \cites{a}{b} and \crefrange{a}{b} take keys in several arguments.
  if (OTHERS.includes(name) || match[2].includes('{') && match[2].replace(/\[[^\][]*\]/g, '').includes('{') && !/(?:cites|range)$/.test(name)) return null
  return name.includes('cite') ? 'cite' : /ref(?:range)?$/.test(name) ? 'ref' : null
}

/** Where the key at `pos` ends. Without the closing brace of the argument, what follows is the text of the document. Keys
 * can be on several lines, with comments, and the one being written may not have its comma yet. */
function endOf(state: EditorState, pos: number): Pick<Argument, 'to' | 'closed'> {
  const { doc } = state
  let line = doc.lineAt(pos), rest = line.text.slice(pos - line.from, Math.max(pos - line.from, commentAt(line.text)))
  let comments = rest.length < line.to - pos
  while (!/[{}\\]/.test(rest) && line.number < doc.lines) {
    line = doc.line(line.number + 1)
    if (!line.text.trim()) break
    const own = line.text.slice(0, commentAt(line.text))
    comments ||= own.length < line.length
    rest += '\n' + own
  }
  const keys = /^([^\s,{}%\\]*)((?:[ \t]*\n\s*[^\s,{}%\\]+)?(?:\s*,\s*[^\s,{}%\\]*)*)(\s*)\}/.exec(rest)
  return keys ? { to: pos + keys[1].length, closed: keys[2] || comments ? -1 : keys[3].length } : { to: pos, closed: null }
}

function argumentAt(state: EditorState): Argument | null {
  const { doc, selection: { main, ranges } } = state, pos = main.head
  if (state.readOnly || ranges.length > 1 || !main.empty) return null
  const here = doc.lineAt(pos), at = pos - here.from
  if (commentAt(here.text) < at) return null
  for (let line = here, text = here.text.slice(0, at); ;) {
    const brace = Math.max(text.lastIndexOf('{'), text.lastIndexOf('}'))
    if (brace >= 0) {
      const kind = text[brace] === '{' ? kindOf(text.slice(0, brace)) : null
      if (!kind) return null
      const before = here.text.slice(0, at), start = Math.max(before.lastIndexOf('{'), before.lastIndexOf(',')) + 1
      const from = here.from + start + /^\s*/.exec(before.slice(start))![0].length
      return { kind, open: line.from + brace, from, query: state.sliceDoc(from, pos), ...endOf(state, pos) }
    }
    // An argument holds keys only, and no empty line.
    if (text.includes('\\') || line.number === 1) return null
    line = doc.line(line.number - 1)
    if (!line.text.trim()) return null
    text = line.text.slice(0, commentAt(line.text))
  }
}

const LETTERS: Record<string, string> = { 'ø': 'o', 'ł': 'l', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ı': 'i', 'đ': 'd' }
/** Without accents or capitals, for the search. */
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[øłßæœıđ]/g, (letter) => LETTERS[letter])

/** An entry of the list: `about` is its second line, `words` what is searched. */
type Entry = Completion & { about: string; key: string; words: string }
type Lists = Record<Kind, Entry[]> & { note: Record<Kind, string> }

function listsOf(names: TexNames, path: string): Lists {
  const bibs = new Set(names.citations.map(({ file }) => file)).size, where = (file: string) => file.split('/').pop()!
  const entry = (label: string, displayLabel: string, detail: string, about: string, search: string, i: number): Entry =>
    // `type` is not shown: it keeps two entries that look the same apart.
    ({ label, displayLabel, detail, about, key: fold(label), words: fold(`${label} ${search}`), type: String(i), apply: choose })
  const cite = names.citations.map(({ key, authors, year, title, file, damaged }, i) => {
    const by = [authors.length > 3 ? authors.slice(0, 2).join(', ') + ' et al.' : authors.join(', '), year].filter(Boolean).join(', ')
    return entry(key, by || key, by ? key : '', [title, bibs > 1 && where(file), damaged && 'this entry has an error'].filter(Boolean).join(' · '), `${authors.join(' ')} ${year} ${title}`, i)
  })
  const ref = names.labels.map(({ name, kind, text, file, line }, i) =>
    entry(name, name, kind, [text, `${file === path ? 'line' : where(file) + ', line'} ${line}`].filter(Boolean).join(' · '), `${kind} ${text}`, i))
  const alone = names.mains.length ? '' : 'Square did not find the document this file is part of.'
  const unread = (kinds: string[]) => {
    const lost = names.missing.filter(({ kind }) => kinds.includes(kind)).map(({ name, why }) => `${name} (${why})`)
    return lost.length ? `Not read: ${[...new Set(lost)].join(', ')}.` : ''
  }
  return { cite, ref, note: {
    cite: [alone, names.bibliography === 'folder' && (cite.length ? 'No bibliography is named: these are the .bib files beside it.' : 'No bibliography is named, and no .bib file is beside it.'), unread(['bib', 'tex'])].filter(Boolean).join(' '),
    ref: [alone, !ref.length && 'No \\label yet.', unread(['tex'])].filter(Boolean).join(' '),
  } }
}

/** The entries that hold every word typed: the key itself first, then keys and words that start with it. */
function matching(entries: Entry[], query: string): Entry[] {
  const typed = fold(query).trim(), words = typed.split(/\s+/)
  if (!typed) return entries
  const ranks: Entry[][] = [[], [], [], []]
  for (const entry of entries) {
    if (!words.every((word) => entry.words.includes(word))) continue
    ranks[entry.key === typed ? 0 : entry.key.startsWith(typed) ? 1 : words.every((word) => (' ' + entry.words).includes(' ' + word)) ? 2 : 3].push(entry)
  }
  return ranks.flat()
}

/** Writes the key in place of the one at the caret, then goes past the brace, added when it is missing. */
function choose(view: EditorView, completion: Completion) {
  const at = argumentAt(view.state)
  if (!at) return
  const end = at.from + completion.label.length
  view.dispatch({
    changes: { from: at.from, to: at.to, insert: completion.label + (at.closed === null ? '}' : '') },
    selection: { anchor: end + (at.closed === null ? 1 : at.closed + 1) },
    annotations: pickedCompletion.of(completion), userEvent: 'input.complete', scrollIntoView: true,
  })
}

/** What the list cannot show: what was not read, or why there is no list. Under the list, while the caret is in the argument. */
const setNote = StateEffect.define<string>()
const note = StateField.define<Tooltip | null>({
  create: () => null,
  update: (value, transaction) => {
    const set = transaction.effects.reduce<string | null>((now, effect) => effect.is(setNote) ? effect.value : now, null)
    const at = set || value ? argumentAt(transaction.state) : null
    if (!at || set === '') return null
    if (set === null) return value && value.pos !== at.from ? { ...value, pos: at.from } : value
    return { pos: at.from, create: () => {
      const dom = document.createElement('div')
      dom.className = 'tex-names-note'
      dom.setAttribute('role', 'status')
      dom.textContent = set
      return { dom }
    } }
  },
  provide: (field) => showTooltip.from(field),
})

const TEX = /\.(?:tex|ltx|latex|bib|bbl|sty|cls|def)$/i
/** A list already there is shown after this long (ms) when the new one is not: it is searched from the next key on. */
const SOON = 200

/** Where the names of a document are read. `path`: the file, as `read` names it. */
export type NamesSource = { path: string; read: () => Promise<TexNames> }
/** For a file of the workspace, by its path, or of a linked folder, by its key. Each is read with the unsaved texts of its own
 * place only: the same path can be in both. */
export function texNamesOf(file: string): NamesSource {
  const unsaved = (mine: (key: string) => boolean) =>
    Object.fromEntries([...drafts].filter(([key]) => TEX.test(key) && mine(key)).map(([key, { text }]) => [linkedPath(key), text]))
  if (!isLinked(file)) return { path: file, read: () => api.texNames(file, unsaved((key) => !isLinked(key) && !key.startsWith('writeup:'))) }
  const path = linkedPath(file), folder = file.slice('folder:'.length, -path.length - 1), prefix = linkedKey(folder, '')
  return { path, read: () => folderTexNames(path, folder, unsaved((key) => key.startsWith(prefix))) }
}

/** `place`: where the names are read now. The file of an open editor can get another path. */
export function texComplete(place: () => NamesSource): Extension {
  let lists: Lists | null = null, error = ''
  // The text around the argument the list was asked for: another one is read again.
  let around = '', asking: Promise<void> | null = null

  function ask(state: EditorState, at: Argument, again: boolean) {
    const now = state.sliceDoc(0, at.open) + '\0' + state.sliceDoc(at.to).replace(/^[^{}]*/, '')
    if (now === around && (asking || !again)) return asking  // one that failed is not asked for again at each key
    around = now
    const { path, read } = place()
    const mine: Promise<void> = read().then((names) => { if (asking === mine) { lists = listsOf(names, path); error = '' } },
      (reason: Error) => { if (asking === mine) error = `The list may be out of date: ${reason.message}` })
      .finally(() => { if (asking === mine) asking = null })
    return asking = mine
  }

  const resultAt = (at: Argument): CompletionResult => ({ from: at.from, filter: false, options: lists ? matching(lists[at.kind], at.query) : [],
    update: (_result, _from, _to, { state }) => { const next = argumentAt(state); return next?.kind === at.kind ? resultAt(next) : null } })

  async function source({ state, view }: CompletionContext): Promise<CompletionResult | null> {
    const at = argumentAt(state)
    if (!at || !view) return null
    const asked = ask(state, at, called)
    called = false
    const tell = () => {
      const here = view.dom.isConnected && argumentAt(view.state)
      if (here) view.dispatch({ effects: setNote.of([error, lists?.note[here.kind]].filter(Boolean).join(' ')) })
    }
    if (asked) {
      const late = asked.then(() => { tell(); return true })
      if (lists && !await Promise.race([late, new Promise<false>((done) => setTimeout(() => done(false), SOON))])) {
        void late.then(() => { if (!currentCompletions(view.state).length) begin(view) })
      } else await late
    } else tell()
    return resultAt(at)
  }
  let called = false  // by Ctrl+Space: read again, whatever was read

  /** Opens the list where a key can be typed. Nothing happens anywhere else. */
  function begin(view: EditorView) {
    if (view.dom.isConnected && !view.composing && completionStatus(view.state) === null && argumentAt(view.state)) startCompletion(view)
  }
  return [
    autocompletion({
      override: [source], activateOnTyping: false, defaultKeymap: false, icons: false, tooltipClass: () => 'tex-names',
      addToOptions: [{ position: 90, render: (completion) => {
        const about = document.createElement('span')
        about.className = 'tex-names-about'
        about.textContent = (completion as Entry).about
        return about
      } }],
    }),
    note,
    EditorView.updateListener.of((update) => {
      if (update.docChanged && update.transactions.some((transaction) => transaction.isUserEvent('input.type') || transaction.isUserEvent('delete.backward'))) begin(update.view)
    }),
    // An accent composed in a key: once it is written.
    EditorView.domEventHandlers({ compositionend: (_, view) => { setTimeout(() => begin(view), 20) }, blur: (_, view) => { setTimeout(() => { if (view.dom.isConnected && !view.hasFocus) view.dispatch({ effects: setNote.of('') }) }) } }),
    // Each of these does nothing, and leaves the key to the editor, while no list is shown. Not CodeMirror's own list of
    // keys: on a Mac it takes Option+I and Option+`, which write accents.
    Prec.highest(keymap.of([
      { key: 'Enter', run: acceptCompletion }, { key: 'Tab', run: acceptCompletion },
      { key: 'ArrowDown', run: moveCompletionSelection(true) }, { key: 'ArrowUp', run: moveCompletionSelection(false) },
      { key: 'PageDown', run: moveCompletionSelection(true, 'page') }, { key: 'PageUp', run: moveCompletionSelection(false, 'page') },
      { key: 'Escape', stopPropagation: true, run: (view) => {
        const shown = currentCompletions(view.state).length > 0
        closeCompletion(view)  // one that is still being read too
        if (shown) view.dispatch({ effects: setNote.of('') })
        return shown
      } },
      { key: 'Ctrl-Space', run: (view) => { if (!argumentAt(view.state)) return false; called = true; return startCompletion(view) } },
    ])),
  ]
}
