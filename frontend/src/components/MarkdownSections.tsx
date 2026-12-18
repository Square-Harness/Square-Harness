// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { Children, cloneElement, isValidElement, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode, type RefObject } from 'react'

/** One reveal for a long text, or for all the messages of a public conversation. */
export function useSectionCount(size: number | ((count: number) => number), first = 1, box?: RefObject<HTMLElement | null>, fromEnd?: boolean) {
  const [shown, setShown] = useState(0)
  const count = Math.max(shown, first)
  const total = typeof size === 'number' ? size : size(count)
  // A text in sections is put on the page over several frames, so that no single frame carries all of it: its
  // typesetting when it was not prepared, then thousands of elements to create and lay out (78 formulas froze Firefox
  // for 0.2 to 0.5 s, measured 2026-12-05). What the reader sees first comes first (`first`), the rest follows at a
  // pace set by the machine: more sections per frame while frames stay short, fewer when one runs long.
  const pace = useRef({ step: 1, at: 0 })
  const held = useRef<{ scroller: HTMLElement; bottom: number } | null>(null)
  useLayoutEffect(() => {
    const before = held.current, root = box?.current
    held.current = null
    if (!before || !root) return
    const moved = root.getBoundingClientRect().bottom - before.bottom
    // Only when the new sections came in above the top of the view (and the browser has not already made up for it).
    if (moved > 0 && root.getBoundingClientRect().top < before.scroller.getBoundingClientRect().top) before.scroller.scrollTop += moved
  }, [count])
  useEffect(() => {
    if (count >= total) return
    const frame = requestAnimationFrame((now) => {
      const took = pace.current.at ? now - pace.current.at : 0
      if (took && took < 28) pace.current.step = Math.min(4, pace.current.step + 1)
      else if (took > 45) pace.current.step = 1
      pace.current.at = now
      // Sections arriving above what is on screen must not move it: where the text ends on screen is noted now and
      // put back once they are in (the effect below).
      const root = box?.current, scroller = fromEnd ? root?.closest<HTMLElement>('.chat-scroll') : null
      held.current = root && scroller ? { scroller, bottom: root.getBoundingClientRect().bottom } : null
      setShown(Math.min(total, count + pace.current.step))
    })
    return () => cancelAnimationFrame(frame)
  }, [count, total, box, fromEnd])
  return count
}

/** A piece of a long list typeset apart from its beginning: its list is marked so that the pieces read as one list
 * (content.css, .md-cont). */
export function continuedList(tree: ReactNode): ReactNode {
  if (!isValidElement(tree)) return tree
  const children = Children.toArray((tree.props as { children?: ReactNode }).children)
  const at = children.findIndex((child) => isValidElement(child))
  const list = children[at]
  if (!isValidElement(list) || (list.type !== 'ol' && list.type !== 'ul')) return tree
  children[at] = cloneElement(list as ReactElement<{ className?: string }>, { className: 'md-cont' })
  return <>{children}</>
}
