// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The conflicts of a merge in a file of the linked folder: above each one, the buttons that keep a side or both. They only
// edit the text, as typing does: Cmd+Z takes a choice back, and Save writes it. Beside the editor of a file
// (FileEditor.tsx), in the desktop app only, and only while Git says that the file is in conflict: the same marks in
// another text are just text. A rebase stays in the terminal: there Git swaps the two sides. The same buttons settle what
// a merge of the unsaved text with the disk leaves (merge.ts).

import { isolateHistory } from '@codemirror/commands'
import { StateEffect, StateField, type EditorState, type Extension, type Text } from '@codemirror/state'
import { Decoration, EditorView, showPanel, WidgetType, type DecorationSet } from '@codemirror/view'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useUnsavedFiles } from '../fileDrafts'
import { placeNow } from '../folder'
import { plural } from '../format'
import { busyKey, carried, itemsOf, useGit, type GitRequest } from '../git'
import { useInFront } from '../keptTabs'
import type { EditorHandle } from './handle'
import { merged } from './merge'
import './Conflicts.css'

/** The lines, from 1, of Git's marks: `<<<<<<< mine`, `||||||| base` when the settings ask for it, `=======`, `>>>>>>> theirs`.
 * `sure`: false when a line of the text reads as one of them, so that where a side ends is a guess. */
type Conflict = { start: number; base: number | null; middle: number; end: number; mine: string; theirs: string; sure: boolean }

function conflictsIn(doc: Text): Conflict[] {
  const found: Conflict[] = []
  let start = 0, base: number | null = null, middle = 0, mine = '', sure = true, number = 0
  for (const line of doc.iterLines()) {
    number++
    const mark = line.length >= 7 && /^(?:<{7}|\|{7}|>{7})(?= |$)|^={7}$/.exec(line)?.[0][0]
    if (!mark) continue
    if (mark === '<') { sure = !start; start = number; mine = line.slice(8); base = null; middle = 0 }
    else if (!start) continue
    else if (mark === '|') { if (base !== null || middle) sure = false; else base = number }
    else if (mark === '=') { if (middle) sure = false; else middle = number }
    else { if (middle) found.push({ start, base, middle, end: number, mine, theirs: line.slice(8), sure }); start = 0; sure = true }
  }
  return found
}

type Side = 'mine' | 'theirs' | 'both'
/** Take out the marks and what is not kept: the lines that stay are not written again. */
function keep(view: EditorView, { start, base, middle, end }: Conflict, side: Side) {
  const { doc } = view.state, cuts: [number, number][] = []
  const cut = (first: number, last: number) => { cuts.push([first, last]) }
  if (side === 'theirs') cut(start, middle)
  else { cut(start, start); cut(base ?? middle, middle) }
  if (side === 'mine') cut(middle + 1, end)
  else cut(end, end)
  const merged = cuts.reduce<[number, number][]>((all, [first, last]) => {
    const before = all.at(-1)
    if (first > last) return all
    if (before && before[1] + 1 === first) before[1] = last
    else all.push([first, last])
    return all
  }, [])
  view.dispatch({
    changes: merged.map(([first, last]) => last < doc.lines ? { from: doc.line(first).from, to: doc.line(last + 1).from }
      : { from: Math.max(0, doc.line(first).from - 1), to: doc.length }),
    selection: { anchor: doc.line(start).from }, annotations: isolateHistory.of('full'), userEvent: 'input.conflict',
  })
  view.focus()
}

const LABELS: [Side, string][] = [['mine', 'Keep mine'], ['theirs', 'Keep theirs'], ['both', 'Keep both']]
class Choice extends WidgetType {
  constructor(readonly conflict: Conflict) { super() }
  eq({ conflict }: Choice) { return conflict.mine === this.conflict.mine && conflict.theirs === this.conflict.theirs && conflict.sure === this.conflict.sure }
  toDOM(view: EditorView) {
    const row = document.createElement('div'), { mine, theirs, sure } = this.conflict
    row.className = 'conflict-choice'
    row.setAttribute('role', 'group')
    row.setAttribute('aria-label', 'Conflict')
    if (!sure) row.textContent = 'A line of the text looks like a mark of Git. Edit this conflict by hand.'
    else for (const [side, label] of LABELS) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = label
      button.title = side === 'mine' ? mine : side === 'theirs' ? theirs : 'Mine first, then theirs'
      button.onclick = () => {
        // Where it is now: the text above may have changed since it was drawn.
        const at = view.state.doc.lineAt(view.posAtDOM(row)).number, now = view.state.field(field).found.find(({ start }) => start === at)
        if (now?.sure && !view.state.readOnly) keep(view, now, side)
      }
      row.append(button)
    }
    return row
  }
  ignoreEvent() { return true }
}

type Seen = { on: boolean; found: Conflict[]; drawn: DecorationSet }
const turn = StateEffect.define<boolean>()
const MARK = Decoration.line({ class: 'conflict-mark' }), MINE = Decoration.line({ class: 'conflict-mine' }), THEIRS = Decoration.line({ class: 'conflict-theirs' }), BASE = Decoration.line({ class: 'conflict-base' })
function drawn({ doc, readOnly }: EditorState, found: Conflict[]) {
  return Decoration.set(found.flatMap((conflict) => {
    const { start, base, middle, end } = conflict, lines = []
    if (!readOnly) lines.push(Decoration.widget({ widget: new Choice(conflict), block: true, side: -1 }).range(doc.line(start).from))
    for (let line = start; line <= end; line++) lines.push((line === start || line === base || line === middle || line === end ? MARK : line > middle ? THEIRS : base !== null && line > base ? BASE : MINE).range(doc.line(line).from))
    return lines
  }), true)
}
const field = StateField.define<Seen>({
  create: (state) => ({ on: false, found: conflictsIn(state.doc), drawn: Decoration.none }),
  update(seen, transaction) {
    const { state } = transaction
    let on = seen.on, again = false
    for (const effect of transaction.effects) if (effect.is(turn)) on = effect.value
    if (transaction.docChanged) {
      again = seen.found.length > 0  // a text without any is not read again at each key
      if (!again) transaction.changes.iterChanges((_a, _b, _c, _d, text) => { again ||= text.length >= 7 && text.toString().includes('<<<<<<<') })
    }
    if (!again && on === seen.on && state.readOnly === transaction.startState.readOnly) return seen
    const found = again ? conflictsIn(state.doc) : seen.found
    return { on, found, drawn: on ? drawn(state, found) : Decoration.none }
  },
  provide: (from) => EditorView.decorations.from(from, ({ drawn }) => drawn),
})

export default function Conflicts({ file, handle, readOnly }: { file: string; handle: RefObject<EditorHandle | null>; readOnly: boolean }) {
  const linked = /^folder:([^:]*):(.*)$/s.exec(file), { folder, path } = linked ? placeNow(linked[1], linked[2]) : { folder: undefined, path: '' }
  const view = useRef<EditorView | null>(null), inFront = useInFront()
  const [left, setLeft] = useState(0), [had, setHad] = useState(false), [bar] = useState(() => { const box = document.createElement('div'); box.className = 'conflict-bar'; return box })
  // Git is only asked about a file that has such marks, and until its conflict is marked as resolved.
  const { repository, shown } = useGit(folder, inFront && had)
  const status = shown?.status, row = status?.state === 'ready' && status.repo?.operation !== 'rebase' ? status.conflicts.find((item) => item.path === path) : undefined
  const unsaved = useUnsavedFiles().includes(file), here = !row && merged.has(file)
  const on = (!!row || here) && (had || left > 0)
  useEffect(() => { if (here && !left && had && !unsaved) { merged.delete(file); setHad(false) } }, [here, left, had, unsaved])
  useLayoutEffect(() => {
    if (!linked) return
    const scroller = handle.current?.scroller(), editor = scroller && EditorView.findFromDOM(scroller)
    if (!editor) return
    view.current = editor
    const tell = () => { const count = editor.state.field(field).found.length; setLeft(count); if (count) setHad(true) }
    const extensions: Extension = [field, panel(bar), EditorView.updateListener.of((update) => { if (update.docChanged) tell() })]
    editor.dispatch({ effects: StateEffect.appendConfig.of(extensions) })
    tell()
    return () => { view.current = null }
  }, [])
  useEffect(() => { view.current?.dispatch({ effects: turn.of(on) }) }, [on])
  if (!on || !folder) return null
  const next = () => {
    const editor = view.current
    if (!editor) return
    const { found } = editor.state.field(field), at = editor.state.doc.lineAt(editor.state.selection.main.head).number
    const to = found.find(({ start }) => start > at) ?? found[0]
    if (!to) return
    const from = editor.state.doc.line(to.start).from
    handle.current?.select(from, from)
    handle.current?.reveal(from, from)
  }
  const request = row && { verb: 'git_stage' as const, folder, items: itemsOf([row]) } satisfies GitRequest
  const still = !row || unsaved || row.marks || !row.can_stage || !!shown?.error || !!shown?.committing || !!shown?.busy.has(busyKey('changes', path))
  return createPortal(left ? <>
    <span role="status">{plural(left, 'conflict')} left in this file.</span>{!readOnly && <button type="button" className="btn btn-small" onClick={next}>Next conflict</button>}</> : <>
    <span role="status">No conflict is left in this file.{!row ? ' Save it to finish.' : unsaved || row.marks ? ' Save it, then mark it as resolved.' : ''}</span>
    {row && <button type="button" className="btn btn-small" disabled={still} data-square-git={still ? undefined : carried(request!)} onClick={() => void repository!.act(request!)}>Mark as resolved</button>}</>, bar)
}

/** The line above the text: there while the buttons are. */
const panel = (dom: HTMLElement) => {
  const shown = () => ({ dom, top: true })
  return showPanel.compute([field], (state) => state.field(field).on ? shown : null)
}
