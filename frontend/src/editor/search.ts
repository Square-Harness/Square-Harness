// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Find and replace in the open file (CodeMirrorEditor.tsx): CodeMirror's search under a bar of our own. What is typed
// is searched as it is: `\n` is the start of `\nabla`, not a line break. The key that opens it is in shortcuts.ts, which
// is told the keys below (keys.ts), so that no shortcut takes them.

import { closeSearchPanel, findNext, findPrevious, getSearchQuery, replaceAll, replaceNext, search, SearchQuery, selectNextOccurrence, selectSelectionMatches, setSearchQuery } from '@codemirror/search'
import type { Text } from '@codemirror/state'
import { type EditorView, type KeyBinding, type Panel, runScopeHandlers, type ViewUpdate } from '@codemirror/view'

const scope = 'editor search-panel'
export const searchKeys: KeyBinding[] = [
  { key: 'F3', run: findNext, shift: findPrevious, scope, preventDefault: true },
  { key: 'Mod-g', run: findNext, shift: findPrevious, scope, preventDefault: true },
  { key: 'Escape', run: closeSearchPanel, scope, stopPropagation: true },  // on a narrow screen, Escape also closes the file
  { key: 'Mod-Shift-l', run: selectSelectionMatches },
  { key: 'Mod-d', run: selectNextOccurrence, preventDefault: true },
]

type Match = { from: number; to: number }

function bar(view: EditorView): Panel {
  const field = (label: string) => {
    const input = document.createElement('input')
    Object.assign(input, { type: 'text', placeholder: label, spellcheck: false, autocomplete: 'off' })
    input.setAttribute('aria-label', label)
    input.addEventListener('input', commit)
    return input
  }
  const button = (text: string, label: string, run: () => void) => {
    const element = document.createElement('button')
    Object.assign(element, { type: 'button', textContent: text, title: label })
    if (text !== label) element.setAttribute('aria-label', label)
    // The keyboard stays in the field: Safari gives a clicked button no focus, and Escape or Enter would then go nowhere.
    element.addEventListener('mousedown', (event) => event.preventDefault())
    element.addEventListener('click', run)
    return element
  }
  const toggle = (text: string, label: string) => {
    const element = button(text, label, () => { element.setAttribute('aria-pressed', String(!on(element))); commit() })
    element.className = 'file-search-toggle'
    return element
  }
  const on = (element: HTMLElement) => element.getAttribute('aria-pressed') === 'true'

  const find = field('Find'), replace = field('Replace')
  find.setAttribute('main-field', 'true')  // what openSearchPanel focuses
  const exact = toggle('Aa', 'Match case'), word = toggle('W', 'Whole word')
  const count = document.createElement('span')
  count.setAttribute('role', 'status')
  const dom = document.createElement('div')
  dom.className = 'file-search'
  dom.setAttribute('role', 'search')
  const group = (...children: HTMLElement[]) => { const row = document.createElement('div'); row.append(...children); return row }
  dom.append(
    group(find, exact, word, count, button('↑', 'Previous match', () => findPrevious(view)), button('↓', 'Next match', () => findNext(view))),
    group(...view.state.readOnly ? [] : [replace, button('Replace', 'Replace', () => replaceNext(view)), button('Replace all', 'Replace all', () => replaceAll(view))],
      button('×', 'Close', () => closeSearchPanel(view))))

  let origin = view.state.selection.main.from  // where typing in Find searches from
  let typing = false
  let known: { doc: Text; query: SearchQuery; matches: Match[] } | null = null
  /** All the matches, kept until the text or the search changes. */
  function matches(): Match[] {
    const { state } = view, query = getSearchQuery(state)
    if (known?.doc !== state.doc || !known.query.eq(query)) {
      const found: Match[] = []
      if (query.valid) for (const cursor = query.getCursor(state), end = { done: false }; !end.done;) {
        const next = cursor.next()
        if (next.done) end.done = true; else found.push({ from: next.value.from, to: next.value.to })
      }
      known = { doc: state.doc, query, matches: found }
    }
    return known.matches
  }
  function commit() {
    const query = new SearchQuery({ search: find.value, replace: replace.value, caseSensitive: on(exact), wholeWord: on(word), literal: true })
    const before = getSearchQuery(view.state)
    if (query.eq(before)) return
    view.dispatch({ effects: setSearchQuery.of(query) })
    if (query.search === before.search && query.caseSensitive === before.caseSensitive && query.wholeWord === before.wholeWord) return
    const all = matches(), match = all.find(({ from }) => from >= origin) ?? all[0]
    typing = true
    if (match) view.dispatch({ selection: { anchor: match.from, head: match.to }, scrollIntoView: true, userEvent: 'select.search' })
    typing = false
  }
  function show() {
    const query = getSearchQuery(view.state), all = matches(), { from, to } = view.state.selection.main
    if (find.value !== query.search) find.value = query.search
    if (replace.value !== query.replace) replace.value = query.replace
    exact.setAttribute('aria-pressed', String(query.caseSensitive))
    word.setAttribute('aria-pressed', String(query.wholeWord))
    const at = all.findIndex((match) => match.from === from && match.to === to)
    count.textContent = !query.search ? '' : !all.length ? 'No results' : at < 0 ? `${all.length} found` : `${at + 1} of ${all.length}`
  }
  dom.addEventListener('keydown', (event) => {
    if (runScopeHandlers(view, event, 'search-panel')) { event.preventDefault(); return }
    if (event.key !== 'Enter' || event.isComposing) return
    if (event.target === find) { event.preventDefault(); if (event.shiftKey) findPrevious(view); else findNext(view) }
    else if (event.target === replace && !event.metaKey && !event.ctrlKey) { event.preventDefault(); replaceNext(view) }
  })
  show()
  return {
    dom, top: true,
    mount: () => find.select(),
    update: (update: ViewUpdate) => {
      if (update.selectionSet && !typing) origin = update.state.selection.main.from
      show()
    },
  }
}

export const fileSearch = search({ top: true, literal: true, createPanel: bar })
