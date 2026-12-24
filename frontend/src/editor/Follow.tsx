// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Cmd+click, or its shortcut, on a name or on a LaTeX link: goes to what it stands for (lookup.ts). It also tells
// places.ts where the reader is in this editor, for ← and →. Beside the editor of a file (FileEditor.tsx), in the desktop
// app only. Anything the reader does meanwhile stops the search: the page never jumps under their hands.

import { StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { modalOpen } from '../components/common'
import { leftOut } from '../components/FolderPanel'
import { languageOf } from '../highlight'
import { useInFront } from '../keptTabs'
import { arrive, jump, openPort, textMoved } from '../places'
import { linkedKey, type ViewerTarget } from '../router'
import { actionOf } from '../shortcuts'
import { useApp } from '../store'
import { textOf } from './CodeMirrorEditor'
import { latexLink, Source, type FileLink } from './definitions'
import type { EditorHandle, Span } from './handle'
import { firstFile, lookLatex, lookName, type Found, type Here, type Look } from './lookup'
import './Follow.css'

/** What the panel under the name shows. `at`: the name. */
type Shown = { at: Span; word: string; busy: boolean; stopped?: boolean; look: Look | null; says: string }

export default function Follow({ file, name, handle }: { file: string; name: string; handle: RefObject<EditorHandle | null> }) {
  const [shown, setShown] = useState<Shown | null>(null)
  const view = useRef<EditorView | null>(null), panel = useRef<HTMLDivElement>(null), search = useRef<AbortController | null>(null)
  const inFront = useInFront(), workspace = useApp().status?.workspace_path ?? ''
  const linked = /^folder:([^:]*):(.*)$/s.exec(file)
  const target: ViewerTarget = linked ? { kind: 'folder', folder: linked[1], path: linked[2] } : { kind: 'file', path: file }
  const tab = linked ? linkedKey(linked[1], linked[2]) : 'file:' + file

  const tabNow = useRef(tab)

  const close = useEffectEvent(() => { search.current?.abort(); search.current = null; if (shown) setShown(null) })
  useLayoutEffect(() => {
    const scroller = handle.current?.scroller(), editor = scroller && EditorView.findFromDOM(scroller)
    if (!editor) return
    view.current = editor
    editor.dispatch({ effects: StateEffect.appendConfig.of(EditorView.updateListener.of((update) => {
      if (update.docChanged) textMoved(tabNow.current, (at) => update.changes.mapPos(at))
      if (update.docChanged || update.selectionSet) queueMicrotask(close)
    })) })
    // Before the editor's own click, which goes to the PDF.
    const click = (event: MouseEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.button || !editor.contentDOM.contains(event.target as Node)) return
      const { main } = editor.state.selection
      if (main.empty && follow(main.head, event)) event.stopPropagation()
    }
    scroller!.addEventListener('click', click, true)
    return () => { search.current?.abort(); scroller!.removeEventListener('click', click, true); view.current = null }
  }, [])
  // The file can go by another path (renamed, its folder linked again) while its editor stays.
  useLayoutEffect(() => {
    tabNow.current = tab
    const scroller = handle.current?.scroller(), editor = scroller && EditorView.findFromDOM(scroller)
    if (!editor) return
    return openPort(tab, {
      text: () => textOf(editor.state.doc),
      here: () => {
        const { head } = editor.state.selection.main, line = handle.current?.lineInView()
        return line === undefined || editor.state.doc.lineAt(head).number === line ? head : editor.state.doc.line(line).from
      },
      show: (at, length) => {
        handle.current?.select(at, at + length)
        handle.current?.reveal(at, at + length, true)
      },
    })
  }, [tab])
  useEffect(() => { if (inFront) arrive(tab); else close() }, [inFront, tab])

  /** Follow what is at `pos`; false when there is nothing to follow there. `click`: on the name itself, not beside it. */
  const follow = useEffectEvent((pos: number, click?: MouseEvent): boolean => {
    const editor = view.current!, text = textOf(editor.state.doc), language = languageOf(name)
    const says = (says: string) => { close(); if (!click) setShown({ at: { from: pos, to: pos }, word: '', busy: false, look: null, says }); return false }
    const here: Here = { target, text, workspace }
    if (language === 'latex') {
      const link = latexLink(text, pos, target.path)
      if (!link) return says('There is no \\input, \\ref or \\cite here.')
      start(link, 'label' in link ? link.label : 'cite' in link ? link.cite : link.shown, (signal, report) => 'files' in link ? open(here, link, signal) : lookLatex(here, link, pos, signal, report))
      return true
    }
    if (language !== 'python' && language !== 'julia') return says('Definitions are found in Python, Julia and LaTeX files.')
    const source = new Source(text, language), found = source.under(pos, target.path)
    if (!found) return says('There is no name here.')
    if ('shown' in found) {
      start({ from: pos, to: pos }, found.shown, (signal) => open(here, found, signal))
      return true
    }
    if (click && !under(editor, found, click)) return false
    start(found, found.word, async (signal, report) => {
      const look = await lookName(here, source, found, pos, signal, report)
      // The name of a module: its file.
      const module = look.found.some(({ sure }) => sure) || look.self || !found.files.length ? null : await firstFile(here, found.files, signal)
      return module && !signal.aborted ? go(module, null) : look
    })
    return true
  })
  async function open(here: Here, { files, shown }: FileLink, signal: AbortSignal) {
    const target = await firstFile(here, files, signal)
    return signal.aborted ? undefined : target ? go(target, null) : `There is no file “${shown}” in this folder.`
  }
  function go(target: ViewerTarget, spot: Found['spot'] | null) { close(); jump(target, spot) }

  /** Run a search under the name `at`. It goes to the only answer, or shows the others, or says there is none. */
  function start(at: Span, word: string, run: (signal: AbortSignal, report: (look: Look) => void) => Promise<Look | string | void>) {
    close()
    const mine = search.current = new AbortController(), current = () => search.current === mine
    const show = (change: Partial<Shown>) => { if (current()) setShown((now) => ({ at, word, busy: true, look: null, says: '', ...now, ...change })) }
    setShown({ at, word, busy: true, look: null, says: '' })
    run(mine.signal, (look) => show({ look })).then((got) => {
      if (!current()) return
      if (!got) { if (mine.signal.aborted) close(); return }  // stopped before any answer
      if (typeof got === 'string') { show({ busy: false, says: got }); return }
      const stopped = mine.signal.aborted
      if (got.found.length === 1 && got.found[0].sure && !stopped) { go(got.found[0].target, got.found[0].spot); return }
      show({ busy: false, look: got, stopped, says: got.found.length || stopped ? '' : got.self ? 'This is the only definition found in this folder.' : 'No definition found in this folder.' })
    }, (reason: Error) => show({ busy: false, says: reason.message }))
  }

  const press = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (event.defaultPrevented || modalOpen()) return
    if (event.key === 'Escape' && shown) { event.preventDefault(); event.stopPropagation(); close(); view.current?.focus(); return }
    if (actionOf(event) !== 'definition') return
    const field = document.activeElement?.matches('input, textarea, select, [contenteditable="true"]')
    if (field && !view.current?.dom.contains(document.activeElement)) return
    event.preventDefault()
    if (view.current) follow(view.current.state.selection.main.head)
  })
  useEffect(() => {
    if (!inFront) return
    window.addEventListener('keydown', press, true)
    return () => window.removeEventListener('keydown', press, true)
  }, [inFront])
  const active = !!shown
  useEffect(() => {
    if (!active) return
    const outside = (event: Event) => { if (!panel.current?.contains(event.target as Node) && !(event.type === 'focusin' && view.current?.dom.contains(event.target as Node))) close() }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('focusin', outside)
    return () => { window.removeEventListener('pointerdown', outside, true); window.removeEventListener('focusin', outside) }
  }, [active])

  // Under the name, inside the window, and with it as the text scrolls.
  useLayoutEffect(() => {
    const editor = view.current, box = panel.current
    if (!shown || !editor || !box) return
    const place = () => {
      const { length } = editor.state.doc, at = editor.coordsAtPos(Math.min(shown.at.from, length)), text = editor.scrollDOM.getBoundingClientRect()
      const top = Math.max(text.top, Math.min(at?.bottom ?? text.top, text.bottom)) + 4, { offsetWidth: width, offsetHeight: height } = box
      box.style.left = Math.max(8, Math.min(at?.left ?? text.left, window.innerWidth - width - 8)) + 'px'
      box.style.top = (top + height > window.innerHeight - 8 ? Math.max(8, (at?.top ?? top) - height - 4) : top) + 'px'
    }
    place()
    editor.scrollDOM.addEventListener('scroll', place, { passive: true })
    window.addEventListener('resize', place)
    return () => { editor.scrollDOM.removeEventListener('scroll', place); window.removeEventListener('resize', place) }
  }, [shown])
  const rows = () => Array.from(panel.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])
  const listed = !!shown && !shown.busy && !!shown.look?.found.length
  useEffect(() => { if (listed) rows()[0]?.focus() }, [listed])
  const keys = (event: KeyboardEvent) => {
    const all = rows(), now = all.indexOf(document.activeElement as HTMLElement)
    const next = event.key === 'ArrowDown' ? (now + 1) % all.length : event.key === 'ArrowUp' ? (now + all.length - 1) % all.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : -1
    if (next >= 0 && all.length) { event.preventDefault(); all[next].focus() }
  }

  if (!shown) return null
  const { look, word, busy, stopped, says } = shown, found = look?.found ?? [], unread = busy ? [] : look?.unread ?? [], omitted = busy ? '' : leftOut(look?.omitted ?? [])
  return createPortal(<div ref={panel} className={'follow-panel' + (busy && !found.length ? ' follow-panel-waiting' : '')} onKeyDown={keys}>
    <p className="follow-head" role="status">
      {says || (busy ? <>Looking for <b>{word}</b>…</> : <><b>{word}</b>: {found.length} {look?.self ? 'other ' : ''}{found.length === 1 ? 'definition' : 'definitions'}</>)}
      {stopped && ' found before you stopped. The rest of the folder was not searched.'}
      {!busy && !stopped && found.length > 0 && !found[0].sure && ' in this folder, none in the module this one comes from.'}
      {busy && <button type="button" className="link-btn" onClick={() => search.current?.abort()}>Stop</button>}</p>
    {found.length > 0 && <div className="follow-list" role="menu" aria-label={'Definitions of ' + word}>
      {found.map((item) => <button type="button" role="menuitem" key={item.target.path + ':' + item.spot.line + ':' + item.spot.column} onClick={() => go(item.target, item.spot)}>
        <code>{item.spot.text.trim()}</code><small><bdi>{item.target.path}:{item.spot.line}</bdi></small></button>)}</div>}
    {unread.length > 0 && <details className="follow-note"><summary>{unread.length === 1 ? 'One item was not searched' : unread.length + ' items were not searched'}</summary>
      <ul>{unread.map(({ path, note }, i) => <li key={i}><strong>{path}</strong>: {note}</li>)}</ul></details>}
    {omitted && !found.length && <p className="follow-note">Left out: {omitted}.</p>}
  </div>, document.body)
}

/** Whether the pointer is on the name, not past the end of its line. */
function under(view: EditorView, { from, to }: Span, { clientX }: MouseEvent) {
  const start = view.coordsAtPos(from, 1), end = view.coordsAtPos(to, -1)
  return !start || !end || start.top !== end.top || clientX >= start.left - 2 && clientX <= end.right + 2
}
