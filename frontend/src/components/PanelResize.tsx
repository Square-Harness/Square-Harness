// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { EASE, reducedMotion } from '../pageMotion'

/** The side panels beside a conversation (the notebook, the file viewer) sit beside it from this width; below, they
 * cover the page. */
export const WIDE = '(min-width: 1200px)'
export const PANEL_MIN = 304
// A panel may cover up to 75% of the window; the conversation column narrows to make room.
const MAX_SHARE = 0.75
export const panelMax = () => Math.max(PANEL_MIN, Math.round(window.innerWidth * MAX_SHARE))
export const clampPanel = (value: number) => Math.max(PANEL_MIN, Math.min(panelMax(), Math.round(value)))

/** The notebook stands beside a conversation as a column from this width (a phone's covers the screen):
 * the one limit of a phone's layout, here, in router.ts and in the style sheets, below half the screen of a laptop. Below WIDE
 * the conversation list folds to its spine while the notebook is open, and the notebook narrows so that the
 * conversation keeps CONVERSATION_MIN pixels where it can (never below half the room for the notebook), until the reader
 * drags its edge: then PANEL_MIN for each. */
export const NOTEBOOK_BESIDE = '(min-width: 640px)'
export const FOLDS_LIST = '(min-width: 640px) and (max-width: 1199px)'
export const CONVERSATION_MIN = 480
const SPINE = 30
/** The conversation list (shell.css, .sidebar). */
const LIST = 264

function useMedia(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const list = window.matchMedia(query)
    const changed = () => setMatches(list.matches)
    changed()
    list.addEventListener('change', changed)
    return () => list.removeEventListener('change', changed)
  }, [query])
  return matches
}

export function useWide() {
  return useMedia(WIDE)
}

export function useNotebookBeside() {
  return useMedia(NOTEBOOK_BESIDE)
}

/** The files are a column of the notebook from this width; below, beside the conversation, they are a menu over it:
 * a column would leave the open file too narrow to read. */
export function useFilesColumn() {
  return useMedia('(min-width: 761px)')
}

/** Whether the conversation list folds to its spine for the notebook (between a phone's width and WIDE). */
export function useListFolds() {
  return useMedia(FOLDS_LIST)
}

/** The reader dragged the notebook's edge in a window narrower than WIDE: the width is theirs, until the page is reloaded. */
let fitted = true
export const chooseNarrow = () => { fitted = false }

/** The notebook's width in a window narrower than WIDE: what the conversation beside it can spare. */
export function useFittedNotebook(width: number) {
  const folds = useListFolds()
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    if (!folds) return
    const resize = () => setWindowWidth(window.innerWidth)
    resize()
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [folds])
  const room = windowWidth - SPINE
  return folds ? Math.max(PANEL_MIN, Math.min(width, fitted ? Math.max(room - CONVERSATION_MIN, Math.floor(room / 2)) : room - PANEL_MIN)) : width
}

// In a wide window the list folds too while it leaves the conversation less than CONVERSATION_MIN. Counted with the width
// the reader gave the notebook, not the one it has while it gives way (useGiveWay): a click never moves the list.
let notebook = 0
const watchers = new Set<() => void>()
function watch(listener: () => void) {
  watchers.add(listener)
  window.addEventListener('resize', listener)
  return () => { watchers.delete(listener); window.removeEventListener('resize', listener) }
}
/** Tells the page the width the reader gave the notebook of a conversation, 0 when it is closed. */
export function useNotebookRoom(width: number) {
  useLayoutEffect(() => {
    const tell = (value: number) => { notebook = value; watchers.forEach((listener) => listener()) }
    tell(width)
    return () => tell(0)
  }, [width])
}
/** Whether the list, if it were shown, would leave the conversation too narrow beside the open notebook. */
export const useListCrowds = () => useSyncExternalStore(watch, () => notebook > 0 && window.innerWidth - LIST - notebook < CONVERSATION_MIN)

/** A click is one only once a second press has not made it a double-click, which selects a word: nothing moves before. */
const DOUBLE_CLICK = 300
/** The time (ms) the notebook takes to give way. */
const SLIDE = 180
const ACTS = 'a, button, input, textarea, select, label, summary, [role="button"], [contenteditable="true"], .composer'

/** The notebook gives way to the conversation: a click on what is said there narrows it, until the conversation has the
 * width of its column (never below `floor`), and a click in the notebook gives it its width back, as does another tab
 * (`shown`). With room enough nothing moves; nor for a selection, or a click on something that acts. `width` is the one the
 * reader chose, and is kept. Gives the width to draw, and what to call when the reader sets another. */
export function useGiveWay(pane: RefObject<HTMLElement | null>, { width, floor, active, shown }: { width: number; floor: number; active: boolean; shown: string }) {
  /** What the conversation and the notebook share, and the conversation's column; null: the notebook has its width. */
  const [room, setRoom] = useState<{ all: number; column: number } | null>(null)
  const given = room && active ? Math.min(width, Math.max(floor, room.all - room.column)) : width
  const clicked = useRef<{ element: Element; top: number; end: boolean; from: number } | null>(null)
  useEffect(() => { setRoom(null) }, [shown, active])
  useEffect(() => {
    const beside = pane.current?.parentElement
    if (!active || !beside) return
    let timer = 0
    const stop = () => window.clearTimeout(timer)
    const click = (event: MouseEvent) => {
      stop()
      const target = event.target instanceof Element ? event.target : null
      const conversation = target?.closest('.chat'), inside = !!target && !!pane.current?.contains(target)
      if (!target || !conversation && !inside || conversation && (event.defaultPrevented || target.closest(ACTS))) return
      if (inside && target.closest('.work-panel-grip')) return
      timer = window.setTimeout(() => {
        if (!window.getSelection()?.isCollapsed) return
        const column = conversation?.querySelector('.chat-inner')
        const box = target.closest('.chat-scroll')
        clicked.current = { element: target, top: target.getBoundingClientRect().top, from: pane.current?.offsetWidth ?? 0,
          end: !!box && box.scrollHeight - box.scrollTop - box.clientHeight < 80 }
        setRoom(conversation ? { all: beside.clientWidth, column: column && parseFloat(getComputedStyle(column).maxWidth) || CONVERSATION_MIN } : null)
      }, DOUBLE_CLICK)
    }
    beside.addEventListener('click', click)
    document.addEventListener('pointerdown', stop, true)
    return () => { stop(); beside.removeEventListener('click', click); document.removeEventListener('pointerdown', stop, true) }
  }, [active, pane])
  // The window, or the list, changes what they share.
  const giving = !!room
  useEffect(() => {
    const beside = pane.current?.parentElement
    if (!giving || !beside) return
    const observer = new ResizeObserver(() => setRoom((now) => now && now.all !== beside.clientWidth ? { ...now, all: beside.clientWidth } : now))
    observer.observe(beside)
    return () => observer.disconnect()
  }, [giving, pane])
  // The passage clicked stays where it is while the conversation wraps again.
  useLayoutEffect(() => {
    const at = clicked.current, panel = pane.current
    clicked.current = null
    if (!at || !panel || at.from === given) return
    // At its end, the conversation stays there by itself (ChatView).
    const box = at.element.closest<HTMLElement>('.chat-scroll'), scroller = box && !at.end ? box : null
    // The browser's own way to keep the view would move it a second time.
    if (scroller) scroller.style.overflowAnchor = 'none'
    if (!reducedMotion()) panel.animate([{ width: at.from + 'px' }, { width: given + 'px' }], { duration: SLIDE, easing: EASE })
    const start = performance.now()
    let frame = requestAnimationFrame(function follow(now) {
      if (scroller && at.element.isConnected) scroller.scrollTop += at.element.getBoundingClientRect().top - at.top
      if (now - start < SLIDE + 50) frame = requestAnimationFrame(follow); else stop()  // and what is measured again after it
    })
    const stop = () => {
      cancelAnimationFrame(frame)
      if (scroller) scroller.style.overflowAnchor = ''
      window.removeEventListener('wheel', stop); window.removeEventListener('pointerdown', stop)
    }
    // The reader scrolls or presses: the view is theirs again.
    window.addEventListener('wheel', stop, { passive: true })
    window.addEventListener('pointerdown', stop)
    return stop
  }, [room, pane])
  return [given, () => setRoom(null)] as const
}

/** A panel's width, from the stored preference. A narrower window lowers it; the preference is kept for later. */
export function usePanelWidth(preferred: () => number) {
  const [width, setWidth] = useState(() => clampPanel(preferred()))
  const latest = useRef(preferred)
  latest.current = preferred
  useEffect(() => {
    const fit = () => setWidth((current) => clampPanel(Math.max(current, latest.current())))
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [])
  return [width, setWidth] as const
}

/** Gives the page the panel's width (the Feedback button keeps clear of it). */
export function usePublishedWidth(pane: RefObject<HTMLElement | null>, width: number) {
  useLayoutEffect(() => {
    const main = pane.current?.closest('main')
    if (!main) return
    main.style.setProperty('--work-panel-width', width + 'px')
    return () => { main.style.removeProperty('--work-panel-width') }
  }, [pane, width])
}

/** The panel's left edge: drag it, or focus it and use the arrow keys (Home and End for the narrowest and widest).
 * `right`: the right edge instead, of a column whose width stays between these two. */
export function PanelGrip({ label, width, onWidth, onCommit, onDragging, right, onFold }: {
  label: string; width: number; onWidth: (value: number) => void; onCommit: (value: number) => void
  right?: { min: number; max: number }
  /** Dragged under half its narrowest, the column folds: `width` is the one it had before the drag. */
  onFold?: (width: number) => void
  /** While dragging, frames (a PDF) must not swallow the pointer. */
  onDragging?: (dragging: boolean) => void
}) {
  const drag = useRef<{ x: number; width: number } | null>(null)
  const min = right?.min ?? PANEL_MIN, max = right?.max ?? panelMax(), way = right ? -1 : 1
  const clamp = (value: number) => Math.max(min, Math.min(max, Math.round(value)))
  const dragged = (x: number) => clamp(drag.current!.width + way * (drag.current!.x - x))
  const end = () => { drag.current = null; onDragging?.(false) }
  return <div role="separator" aria-label={label} aria-orientation="vertical" tabIndex={0}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} className="work-panel-grip"
    onPointerDown={(e) => { if (e.button !== 0) return; drag.current = { x: e.clientX, width }; e.currentTarget.setPointerCapture(e.pointerId); onDragging?.(true) }}
    onPointerMove={(e) => {
      if (!drag.current) return
      const from = drag.current.width
      if (onFold && from + way * (drag.current.x - e.clientX) < min / 2) { end(); onFold(from) } else onWidth(dragged(e.clientX))
    }}
    onPointerUp={(e) => { if (drag.current) { const value = dragged(e.clientX); onWidth(value); onCommit(value) } end() }}
    onPointerCancel={end}
    onKeyDown={(e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
      e.preventDefault()
      const value = e.key === 'Home' ? min : e.key === 'End' ? max : clamp(width + way * (e.key === 'ArrowLeft' ? 1 : -1) * (e.shiftKey ? 64 : 16))
      onWidth(value); onCommit(value)
    }} />
}
