// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { compare, linesLabel, merged, ordered, stretchNearest, withPassage, wordAt, type Passage, type Pos } from '../selections'
import { ErrorNote } from './common'
import { Square } from './Square'
import './DocumentAsk.css'

/** The passages selected in a file to ask about them, the one the Ask bubble is under (`focus`, the last one made or
 * changed), and the first end of a passage given by a double-click, waiting for the second (`pending`; `add`, Ctrl was
 * held: the passage joins the others). */
export type SelectionState = { passages: Passage[]; focus?: string; pending: { start: Pos; end: Pos; add: boolean } | null }
export const NO_SELECTION: SelectionState = { passages: [], pending: null }

/** A question asked about passages of a file, shown under them while it is answered (FileView, as the notes' are). */
export type AskedPassages = { id: string; question: string; state: 'sending' | 'working' | 'error'; error?: string; passages: Pick<Passage, 'start' | 'end'>[] }

export const newPassageId = () => Math.random().toString(36).slice(2)

/** How long nothing must happen (no passage made or changed, no scrolling) before a bubble that has left the screen
 * moves under a passage on it. */
export const BUBBLE_IDLE_MS = 2000

export type Box = { left: number; top: number; width: number; height: number }
export type Shape = { rows: Box[]; first: Box; last: Box }

export const rowsOf = (pre: HTMLElement) => pre.children as HTMLCollectionOf<HTMLElement>

/** A line's text nodes, each with the offset of its first character in the line (an empty line holds a zero-width
 * space, which counts for none). */
function textNodes(row: HTMLElement): { node: Text; from: number; length: number }[] {
  const out: { node: Text; from: number; length: number }[] = []
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  let from = 0
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text
    const length = text.data === '\u200b' ? 0 : text.data.length
    if (length) out.push({ node: text, from, length })
    from += length
  }
  return out
}

/** The screen box of character `ch` of a line, from its text nodes (textNodes). */
function charBox(nodes: ReturnType<typeof textNodes>, ch: number): DOMRect | null {
  let low = 0, high = nodes.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (nodes[middle].from <= ch) low = middle
    else high = middle - 1
  }
  const item = nodes[low]
  if (!item || ch < item.from || ch >= item.from + item.length) return null
  const range = document.createRange()
  range.setStart(item.node, ch - item.from)
  range.setEnd(item.node, ch - item.from + 1)
  const rects = range.getClientRects()
  return rects.length ? rects[rects.length - 1] : null
}

/**
 * The place in the file under a point of the screen, from the geometry of the text alone (nothing drawn above it,
 * a handle or the bubble, can change it): the line whose box holds the point (the first or last line beyond the
 * text), then the characters before the point in reading order, found by halving: those on the screen rows above
 * it (a wrapped line has several), and on its row those whose middle is left of it.
 */
export function posFromPoint(pre: HTMLElement, x: number, y: number, lines: string[]): Pos {
  const rows = rowsOf(pre)
  const count = Math.min(rows.length, Math.max(1, lines.length))
  if (!count) return { line: 1, ch: 0 }
  if (y < rows[0].getBoundingClientRect().top) return { line: 1, ch: 0 }
  if (y >= rows[count - 1].getBoundingClientRect().bottom) return { line: count, ch: (lines[count - 1] ?? '').length }
  let low = 0, high = count - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (rows[middle].getBoundingClientRect().top <= y) low = middle
    else high = middle - 1
  }
  const row = rows[low], box = row.getBoundingClientRect(), text = lines[low] ?? ''
  const at = Math.min(Math.max(y, box.top), box.bottom - 0.5)
  // A screen row is a line box (line-height), taller than the characters' own boxes: a character is on the point's
  // row when the point is within half a line box of the character's middle.
  const height = parseFloat(getComputedStyle(pre).lineHeight) || 20
  const nodes = textNodes(row)
  let first = 0, last = Math.min(text.length, nodes.reduce((sum, item) => sum + item.length, 0))
  while (first < last) {
    const middle = (first + last) >> 1
    const char = charBox(nodes, middle)
    const centre = char ? (char.top + char.bottom) / 2 : at
    const before = !!char && (at >= centre + height / 2 || (at >= centre - height / 2 && (char.left + char.right) / 2 < x))
    if (before) first = middle + 1
    else last = middle
  }
  return { line: low + 1, ch: first }
}

/** The text node and offset of a line's character `ch` (an empty line holds a zero-width space). */
function domPoint(row: HTMLElement, ch: number): { node: Node; offset: number } {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  let left = ch, last: Text | null = null
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text
    const length = text.data === '​' ? 0 : text.data.length
    if (left <= length) return { node: text, offset: left }
    left -= length
    last = text
  }
  return last ? { node: last, offset: last.data.length } : { node: row, offset: 0 }
}

/** The screen rows of the characters `from`–`to` of a line, one box per row (a wrapped line has several). */
function segment(row: HTMLElement, from: number, to: number): DOMRect[] {
  const range = document.createRange()
  const a = domPoint(row, from), b = domPoint(row, to)
  range.setStart(a.node, a.offset)
  range.setEnd(b.node, b.offset)
  const rects = Array.from(range.getClientRects()).filter((rect) => rect.height > 0)
  if (!rects.length) {
    const rect = range.getBoundingClientRect()
    if (rect.height > 0) rects.push(rect)
  }
  const out: DOMRect[] = []
  for (const rect of rects) {  // token spans give their own boxes: one box per row, from its leftmost to its rightmost
    const same = out.find((item) => Math.abs(item.top - rect.top) < 3)
    if (same) {
      const left = Math.min(same.left, rect.left), right = Math.max(same.right, rect.right)
      out[out.indexOf(same)] = new DOMRect(left, same.top, right - left, Math.max(same.height, rect.height))
    } else out.push(rect)
  }
  return out.sort((a, b) => a.top - b.top)
}

/** A passage of the numbered copy of the text (`pre`, CodeEditor) as a DOM range: its screen rows, and a highlight. */
export function passageRange(pre: HTMLElement, passage: Pick<Passage, 'start' | 'end'>): Range | null {
  const rows = rowsOf(pre)
  const first = rows[passage.start.line - 1], last = rows[passage.end.line - 1]
  if (!first || !last) return null
  const from = domPoint(first, passage.start.ch), to = domPoint(last, passage.end.ch)
  const range = document.createRange()
  range.setStart(from.node, from.offset)
  range.setEnd(to.node, to.offset)
  return range
}

/** Where a passage is drawn, relative to `origin` (the layer): its rows as a text editor shows a selection (from its
 * first character to the right edge, whole rows between, then to its last character), its first and last rows. */
export function shapeOf(pre: HTMLElement, origin: DOMRect, lines: string[], passage: Pick<Passage, 'start' | 'end'>): Shape | null {
  const rows = rowsOf(pre)
  const { start, end } = passage
  if (!rows[start.line - 1] || !rows[end.line - 1]) return null
  const boxes: Box[] = []
  const add = (left: number, right: number, top: number, bottom: number) =>
    boxes.push({ left: left - origin.left, top: top - origin.top, width: Math.max(4, right - left), height: bottom - top })
  for (const line of [start.line, end.line].filter((line, index) => index === 0 || line !== start.line)) {
    const row = rows[line - 1], box = row.getBoundingClientRect()
    const from = line === start.line ? start.ch : 0
    const to = line === end.line ? end.ch : (lines[line - 1] ?? '').length
    const parts = segment(row, from, to)
    if (!parts.length) add(box.left, box.left, box.top, box.bottom)
    parts.forEach((part, index) => add(index === 0 ? part.left : box.left,
      index === parts.length - 1 && line === end.line ? part.right : box.right, part.top, part.bottom))
    if (line === start.line && end.line > start.line + 1) {
      // The whole lines between: one block.
      const top = rows[start.line].getBoundingClientRect(), bottom = rows[end.line - 2].getBoundingClientRect()
      add(top.left, top.right, top.top, bottom.bottom)
    }
  }
  boxes.sort((a, b) => a.top - b.top)
  return { rows: boxes, first: boxes[0], last: boxes[boxes.length - 1] }
}

/**
 * The passages selected in a text file shown in the editor (CodeEditor's `overlay`), and, while `active`, the
 * gestures that select them:
 * - a drag across the text, or a double-click at each end of the passage (the words clicked are included);
 * - with Ctrl (⌘ on a Mac) held, the new passage joins the others; otherwise it replaces them;
 * - Shift+click stretches the nearest passage to the place clicked (nothing without a passage);
 * - each passage's ends are handles to drag; passages that come to overlap are joined.
 * A drag near the top or bottom of the editor scrolls it; scrolling never changes the passages. `bubble` (the
 * question) is drawn under the passage last made or changed; `asked`, the questions being answered, under theirs.
 */
export function SelectionLayer({ lines, active, value, onChange, bubble, asked = [] }: {
  lines: string[]
  active: boolean
  value: SelectionState
  onChange: (next: SelectionState) => void
  bubble?: ReactNode
  asked?: AskedPassages[]
}) {
  const own = useRef<HTMLDivElement>(null)
  // A drag in progress: a new passage, or one end of a passage (its id, and which end) with its place now.
  const [live, setLive] = useState<{ passage: Passage; add: boolean } | null>(null)
  const [bound, setBound] = useState<{ id: string; which: 'start' | 'end'; pos: Pos } | null>(null)
  const current = useRef({ value, lines, onChange })
  current.current = { value, lines, onChange }

  useEffect(() => {
    const layer = own.current?.parentElement
    const pre = layer?.querySelector<HTMLElement>('pre.code-numbered')
    if (!active || !layer || !pre) return
    const scroller = layer.closest<HTMLElement>('.code-editor')
    type Drag = { pointer: number; x: number; y: number; fromX: number; fromY: number; moved: boolean
      origin?: Pos; add?: boolean; handle?: { id: string; which: 'start' | 'end' }; dx?: number; dy?: number }
    let drag: Drag | null = null
    let frame = 0
    const at = (x: number, y: number) => posFromPoint(pre, x, y, current.current.lines)
    const inBubble = (target: EventTarget | null) => target instanceof Element && !!target.closest('.doc-ask-bubble')
    // A handle grabbed by its knob (above the start, below the end) or beside its bar moves its end as the pointer
    // moves, from where the end was: the offset at the grab is kept.
    const target = (d: Drag) => at(d.x + (d.dx ?? 0), d.y + (d.dy ?? 0))
    const follow = () => {
      if (!drag?.moved) return
      const pos = target(drag)
      if (drag.handle) setBound({ ...drag.handle, pos })
      else if (drag.origin) setLive({ passage: { id: 'live', start: drag.origin, end: pos }, add: !!drag.add })
    }
    // Near the editor's top or bottom edge, a drag scrolls it, faster the further out the pointer is.
    const scrolling = () => {
      cancelAnimationFrame(frame)
      if (!drag?.moved || !scroller) return
      const box = scroller.getBoundingClientRect(), edge = 28
      const speed = drag.y < box.top + edge ? -Math.min(30, Math.ceil((box.top + edge - drag.y) / 3))
        : drag.y > box.bottom - edge ? Math.min(30, Math.ceil((drag.y - box.bottom + edge) / 3)) : 0
      if (!speed) return
      frame = requestAnimationFrame(() => { scroller.scrollTop += speed; follow(); scrolling() })
    }
    const down = (event: PointerEvent) => {
      if (event.button !== 0 || !event.isPrimary || inBubble(event.target)) return
      const handle = event.target instanceof Element ? event.target.closest<HTMLElement>('.doc-ask-handle') : null
      if (handle) {
        event.preventDefault()
        const bar = handle.getBoundingClientRect()  // the height of the end's row, centred on the end
        drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, fromX: event.clientX, fromY: event.clientY, moved: true,
          handle: { id: handle.dataset.id || '', which: handle.dataset.which === 'start' ? 'start' : 'end' },
          dx: bar.left + bar.width / 2 - event.clientX, dy: bar.top + bar.height / 2 - event.clientY }
        layer.setPointerCapture(event.pointerId)
        layer.classList.add('doc-ask-dragging')
        return
      }
      const pos = at(event.clientX, event.clientY)
      const { value, lines, onChange } = current.current
      if (event.shiftKey) {
        const stretched = stretchNearest(lines, value.passages, pos)
        if (stretched.id) onChange({ ...value, passages: stretched.passages, focus: stretched.id })
        return
      }
      drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, fromX: event.clientX, fromY: event.clientY, moved: false,
        origin: pos, add: event.ctrlKey || event.metaKey }
    }
    const move = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointer) return
      drag.x = event.clientX
      drag.y = event.clientY
      if (!drag.moved) {
        if (Math.hypot(drag.x - drag.fromX, drag.y - drag.fromY) < 6) return
        drag.moved = true  // a drag, not a click: it follows the pointer outside the text too
        layer.setPointerCapture(event.pointerId)
        layer.classList.add('doc-ask-dragging')
        const { value, onChange } = current.current
        if (value.pending) onChange({ ...value, pending: null })
      }
      follow()
      scrolling()
    }
    const up = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointer) return
      const done = drag
      drag = null
      cancelAnimationFrame(frame)
      layer.classList.remove('doc-ask-dragging')
      if (layer.hasPointerCapture(event.pointerId)) layer.releasePointerCapture(event.pointerId)
      setLive(null)
      setBound(null)
      if (!done.moved || event.type === 'pointercancel') return
      const pos = target({ ...done, x: event.clientX, y: event.clientY })
      const { value, lines, onChange } = current.current
      if (done.handle) {
        const moved = value.passages.map((passage) => passage.id === done.handle!.id ? { ...passage, [done.handle!.which]: pos } : passage)
        const passages = merged(lines, moved)
        const target = moved.find((passage) => passage.id === done.handle!.id)
        const holder = target && passages.find((passage) => compare(passage.start, ordered(lines, target).start) <= 0
          && compare(ordered(lines, target).end, passage.end) <= 0)
        onChange({ ...value, passages, focus: holder?.id ?? passages[0]?.id })
        return
      }
      const made = withPassage(lines, value.passages, { id: newPassageId(), start: done.origin!, end: pos }, !!done.add)
      if (made.id) onChange({ passages: made.passages, focus: made.id, pending: null })
    }
    // A double-click gives one end of a passage, the next the other: the words clicked are included.
    const doubled = (event: MouseEvent) => {
      if (event.button !== 0 || event.shiftKey || inBubble(event.target)
          || (event.target instanceof Element && event.target.closest('.doc-ask-handle'))) return
      const { value, lines, onChange } = current.current
      const word = wordAt(lines, at(event.clientX, event.clientY))
      const add = event.ctrlKey || event.metaKey
      if (!value.pending) { onChange({ ...value, pending: { ...word, add } }); return }
      const start = compare(value.pending.start, word.start) <= 0 ? value.pending.start : word.start
      const end = compare(value.pending.end, word.end) >= 0 ? value.pending.end : word.end
      const made = withPassage(lines, value.passages, { id: newPassageId(), start, end }, value.pending.add || add)
      onChange({ passages: made.passages, focus: made.id ?? value.focus, pending: null })
    }
    // The text is not selected by the browser, nor the editor focused: the passages are drawn here.
    const press = (event: MouseEvent) => { if (!inBubble(event.target)) event.preventDefault() }
    const menu = (event: MouseEvent) => { if ((event.ctrlKey || event.metaKey) && !inBubble(event.target)) event.preventDefault() }
    const scrolled = () => follow()
    // With Ctrl, ⌘ or Shift held (to add or stretch a passage), the bubble lets the text under it be reached. A Shift
    // pressed while the question is typed writes capitals: it counts once the pointer moves with it.
    const through = (event: KeyboardEvent | PointerEvent) => layer.classList.toggle('doc-ask-through',
      event.ctrlKey || event.metaKey || (event.shiftKey && (event instanceof PointerEvent || !inBubble(document.activeElement))))
    const away = () => layer.classList.remove('doc-ask-through')
    layer.addEventListener('pointerdown', down)
    layer.addEventListener('pointermove', move)
    layer.addEventListener('pointerup', up)
    layer.addEventListener('pointercancel', up)
    layer.addEventListener('dblclick', doubled)
    layer.addEventListener('mousedown', press)
    layer.addEventListener('contextmenu', menu)
    scroller?.addEventListener('scroll', scrolled, { passive: true })
    window.addEventListener('keydown', through, true)
    window.addEventListener('keyup', through, true)
    document.addEventListener('pointermove', through, true)
    window.addEventListener('blur', away)
    return () => {
      cancelAnimationFrame(frame)
      layer.classList.remove('doc-ask-dragging', 'doc-ask-through')
      window.removeEventListener('keydown', through, true)
      window.removeEventListener('keyup', through, true)
      document.removeEventListener('pointermove', through, true)
      window.removeEventListener('blur', away)
      layer.removeEventListener('pointerdown', down)
      layer.removeEventListener('pointermove', move)
      layer.removeEventListener('pointerup', up)
      layer.removeEventListener('pointercancel', up)
      layer.removeEventListener('dblclick', doubled)
      layer.removeEventListener('mousedown', press)
      layer.removeEventListener('contextmenu', menu)
      scroller?.removeEventListener('scroll', scrolled)
      setLive(null)
      setBound(null)
    }
  }, [active])

  // What is drawn: the passages, as a drag in progress changes them.
  const shown = useMemo(() => {
    if (bound) return merged(lines, value.passages.map((passage) => passage.id === bound.id ? { ...passage, [bound.which]: bound.pos } : passage))
    if (live) return merged(lines, live.add ? [...value.passages, live.passage] : [live.passage])
    return value.passages
  }, [value.passages, live, bound, lines])
  const focus = shown.find((passage) => passage.id === value.focus) ?? shown[shown.length - 1]

  // Their places on screen, measured after each change and when the editor is resized (the lines wrap again).
  const [shapes, setShapes] = useState<{ passages: (Shape & { id: string })[]; pending: Shape | null; asked: { id: string; shapes: Shape[] }[]; text: number }>(
    { passages: [], pending: null, asked: [], text: 0 })
  const [size, setSize] = useState(0)
  useLayoutEffect(() => {
    const layer = own.current?.parentElement
    const pre = layer?.querySelector<HTMLElement>('pre.code-numbered')
    if (!layer || !pre) return
    const origin = layer.getBoundingClientRect()
    const first = rowsOf(pre)[0]?.getBoundingClientRect()
    setShapes({
      passages: shown.flatMap((passage) => { const shape = shapeOf(pre, origin, lines, passage); return shape ? [{ ...shape, id: passage.id }] : [] }),
      pending: active && value.pending ? shapeOf(pre, origin, lines, value.pending) : null,
      asked: asked.map((item) => ({ id: item.id, shapes: item.passages.flatMap((passage) => shapeOf(pre, origin, lines, passage) ?? []) })),
      text: first ? first.left - origin.left : 0,
    })
  }, [shown, value.pending, asked, lines, active, size])
  useEffect(() => {
    const layer = own.current?.parentElement
    if (!layer) return
    const observer = new ResizeObserver(() => setSize((n) => n + 1))
    observer.observe(layer)
    void document.fonts.ready.then(() => setSize((n) => n + 1))
    return () => observer.disconnect()
  }, [])
  const focusShape = shapes.passages.find((shape) => shape.id === focus?.id)
  const showBubble = active && !!bubble && !!focusShape

  // The bubble comes into view when it appears under a passage the reader made or changed (not while the reader
  // scrolls, nor when it moves by itself, below).
  const bubbleBox = useRef<HTMLDivElement>(null)
  const anchor = focusShape ? `${focus?.id}:${Math.round(focusShape.last.top)}` : ''
  const movedItself = useRef(false)
  useLayoutEffect(() => {
    const element = bubbleBox.current, scroller = element?.closest<HTMLElement>('.code-editor')
    if (movedItself.current) { movedItself.current = false; return }
    if (!showBubble || !element || !scroller) return
    const box = element.getBoundingClientRect(), view = scroller.getBoundingClientRect()
    if (box.bottom > view.bottom - 8) scroller.scrollTop += Math.min(box.bottom - view.bottom + 12, box.top - view.top - 40)
  }, [anchor, showBubble])

  // Once none of the bubble is in the editor's visible part, and nothing has happened for BUBBLE_IDLE_MS (no
  // passage made or changed, no scrolling), it moves under the lowest passage whose end is on screen with room for it
  // below (the lowest whose end is on screen, when none has room). It stays when no passage ends on screen, and its
  // move scrolls nothing.
  const settle = useEffectEvent(() => {
    const element = bubbleBox.current, layer = own.current?.parentElement
    const scroller = element?.closest<HTMLElement>('.code-editor')
    if (!element || !layer || !scroller || live || bound) return
    const frame = scroller.getBoundingClientRect()
    const top = Math.max(frame.top, 0), bottom = Math.min(frame.bottom, window.innerHeight)
    const box = element.getBoundingClientRect()
    if (Math.min(box.bottom, bottom) - Math.max(box.top, top) > 0) return  // some of it is still on screen
    const origin = layer.getBoundingClientRect().top
    const ends = shapes.passages.map((shape) => ({ id: shape.id, end: origin + shape.last.top + shape.last.height }))
      .filter((item) => item.end - 2 > top && item.end <= bottom + 2)
      .sort((a, b) => b.end - a.end)
    const lowest = ends.find((item) => item.end + 8 + box.height <= bottom) ?? ends[0]
    if (!lowest || lowest.id === focus?.id) return
    movedItself.current = true
    onChange({ ...value, focus: lowest.id })
  })
  useEffect(() => {
    if (!showBubble) return
    let timer = window.setTimeout(settle, BUBBLE_IDLE_MS)
    const again = () => { window.clearTimeout(timer); timer = window.setTimeout(settle, BUBBLE_IDLE_MS) }
    document.addEventListener('scroll', again, { capture: true, passive: true })  // any scrolling, in the file or around it
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('scroll', again, { capture: true })
    }
  }, [showBubble, value.passages, value.pending, live, bound, size])

  const marks = (shape: Shape, className: string, key: string) => shape.rows.map((row, index) =>
    <div key={key + ':' + index} className={className} style={{ left: row.left, top: row.top, width: row.width, height: row.height }} />)
  return <div ref={own} className={'doc-ask-layer' + (active ? ' doc-ask-active' : '')} aria-hidden={!showBubble || undefined}>
    {shapes.asked.map((item) => {
      const question = asked.find((entry) => entry.id === item.id)
      const last = item.shapes.at(-1)?.last
      return question && <div key={item.id}>
        {item.shapes.map((shape, index) => marks(shape, 'doc-ask-mark doc-ask-mark-asked', item.id + ':' + index))}
        {last && <AskedNote item={question} style={{ top: last.top + last.height + 4, left: shapes.text }} />}
      </div>
    })}
    {active && shapes.passages.map((shape) => <div key={shape.id}>
      {marks(shape, 'doc-ask-mark' + (shape.id === focus?.id ? ' doc-ask-mark-focus' : ''), shape.id)}
      {!live && <>
        <span className="doc-ask-handle doc-ask-handle-start" data-id={shape.id} data-which="start" title="Drag to move the start of this passage"
          style={{ left: shape.first.left, top: shape.first.top, height: shape.first.height }} />
        <span className="doc-ask-handle doc-ask-handle-end" data-id={shape.id} data-which="end" title="Drag to move the end of this passage"
          style={{ left: shape.last.left + shape.last.width, top: shape.last.top, height: shape.last.height }} />
      </>}
    </div>)}
    {shapes.pending && <>
      {marks(shapes.pending, 'doc-ask-mark doc-ask-mark-pending', 'pending')}
      <p className="doc-ask-pending-note" style={{ top: shapes.pending.last.top + shapes.pending.last.height + 4, left: shapes.pending.first.left }}>
        Double-click where the passage ends</p>
    </>}
    {showBubble && <div ref={bubbleBox} className="doc-ask-bubble" role="dialog" aria-label={`Ask about ${linesLabel(focus!)}`}
      style={{ top: focusShape.last.top + focusShape.last.height + 8, left: shapes.text }}>{bubble}</div>}
  </div>
}

/** A question asked about passages, under the last of them, until its turn ends. */
function AskedNote({ item, style }: { item: AskedPassages; style: { top: number; left: number } }) {
  const status = item.state === 'sending' ? 'Sending…' : item.state === 'working' ? 'Working on it in the conversation' : item.error || 'Not sent'
  return <div className={'doc-asked notes-asked notes-asked-' + item.state} role="status" style={style}>
    <Square variant={item.state === 'error' ? 'error' : 'running'} size={13} />
    <span className="notes-asked-question">{item.question}</span>
    <span className="notes-asked-status">{status}</span>
  </div>
}

/** The question about the passages selected: Enter asks (Shift+Enter starts a new line). */
export function AskBubble({ count, question, onQuestion, onSend, onCancel, sending, error }: {
  count: number; question: string; onQuestion: (value: string) => void; onSend: () => void; onCancel: () => void
  sending: boolean; error: string
}) {
  const area = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { area.current?.focus({ preventScroll: true }) }, [])
  const keys = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); onSend() }
  }
  const about = count > 1 ? `these ${count} passages` : 'this passage'
  return <>
    <textarea ref={area} className="text-input doc-ask-input" rows={2} value={question} disabled={sending}
      aria-label={`Your question or request about ${about}`} placeholder={`Ask about ${about}, or ask to change it…`}
      onChange={(event) => onQuestion(event.target.value)} onKeyDown={keys} />
    <div className="doc-ask-actions">
      <span className="muted small">Answered in this file's conversation{count > 1 ? `, about the ${count} passages` : ''}.</span>
      <button type="button" className="btn btn-quiet btn-small" disabled={sending} onClick={onCancel}>Cancel</button>
      <button type="button" className="btn btn-primary btn-small" disabled={sending || !question.trim()} onClick={onSend}>
        {sending ? 'Sending…' : 'Ask'}</button>
    </div>
    <ErrorNote>{error}</ErrorNote>
  </>
}
