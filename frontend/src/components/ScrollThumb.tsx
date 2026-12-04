// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'

/**
 * A thin scrollbar drawn by the page, for the panes people read (the conversation, the conversation list, the
 * notebook's tabs). The system's own bar is hidden there: with overlay scrollbars (GNOME's default, followed by
 * Firefox) it shows only while scrolling, so nothing told that a pane had more below. This one shows whenever the
 * content is longer than the pane, and only then; it can be dragged. Place it as the first child of the scroller.
 */
export function ScrollThumb() {
  const rail = useRef<HTMLDivElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const thumb = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const box = rail.current?.parentElement, bar = thumb.current, lane = track.current
    if (!box || !bar || !lane) return
    box.classList.add('scroll-thumbed')
    let frame = 0
    const place = () => {
      frame = 0
      const { scrollHeight, clientHeight, scrollTop } = box
      const over = scrollHeight - clientHeight > 1
      bar.hidden = lane.hidden = !over
      if (!over) return
      const height = Math.max(28, clientHeight * clientHeight / scrollHeight)
      const y = (clientHeight - height) * scrollTop / (scrollHeight - clientHeight)
      // The rail sticks near the top of the pane (where depends on the pane's padding): the thumb is placed from the
      // pane's own edges.
      const pane = box.getBoundingClientRect(), at = rail.current!.getBoundingClientRect()
      bar.style.height = height - 6 + 'px'
      bar.style.transform = `translateY(${pane.top + box.clientTop + y + 3 - at.top}px)`
      bar.style.right = at.right - (pane.left + box.clientLeft + box.clientWidth) + 3 + 'px'
      // The track under it, the pane's height: a click above or below the thumb moves by a page.
      lane.style.height = clientHeight + 'px'
      lane.style.transform = `translateY(${pane.top + box.clientTop - at.top}px)`
      lane.style.right = at.right - (pane.left + box.clientLeft + box.clientWidth) + 'px'
    }
    const later = () => { if (!frame) frame = requestAnimationFrame(place) }
    const sizes = new ResizeObserver(later)
    const watch = () => { sizes.disconnect(); sizes.observe(box); for (const child of box.children) sizes.observe(child) }
    const children = new MutationObserver(watch)
    watch()
    children.observe(box, { childList: true })
    box.addEventListener('scroll', later, { passive: true })
    place()
    return () => {
      cancelAnimationFrame(frame); sizes.disconnect(); children.disconnect()
      box.removeEventListener('scroll', later); box.classList.remove('scroll-thumbed')
    }
  }, [])
  // Dragging the thumb scrolls the pane by as much as the thumb moves along it: the thumb's free run (the pane less
  // the thumb, which is never shorter than 28 px) stands for the whole scroll.
  const drag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const box = rail.current?.parentElement
    if (!box || event.button !== 0) return
    event.preventDefault()
    const target = event.currentTarget
    target.setPointerCapture(event.pointerId)
    const start = event.clientY, from = box.scrollTop
    const { scrollHeight, clientHeight } = box
    const run = clientHeight - Math.max(28, clientHeight * clientHeight / scrollHeight)
    const ratio = run > 0 ? (scrollHeight - clientHeight) / run : 0
    const move = (next: PointerEvent) => { box.scrollTop = from + (next.clientY - start) * ratio }
    const end = () => { target.removeEventListener('pointermove', move); target.removeEventListener('pointerup', end); target.removeEventListener('pointercancel', end) }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', end)
    target.addEventListener('pointercancel', end)
  }
  const page = (event: ReactPointerEvent<HTMLDivElement>) => {
    const box = rail.current?.parentElement, bar = thumb.current
    if (!box || !bar || event.button !== 0 || event.target !== event.currentTarget) return
    event.preventDefault()
    const { top, bottom } = bar.getBoundingClientRect()
    if (event.clientY < top) box.scrollTop -= box.clientHeight * 0.9
    else if (event.clientY > bottom) box.scrollTop += box.clientHeight * 0.9
  }
  return <div ref={rail} className="scroll-rail" aria-hidden="true">
    <div ref={track} className="scroll-track" hidden onPointerDown={page} />
    <div ref={thumb} className="scroll-thumb" hidden onPointerDown={drag} />
  </div>
}
