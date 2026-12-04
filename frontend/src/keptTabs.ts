// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { createContext, useCallback, useContext, useRef, useSyncExternalStore } from 'react'

/**
 * The notebook keeps every tab mounted once it has been in front (WorkPanel), so that coming back to one is a
 * repaint: its data, scroll, PDF pages and unsaved editor text are where they were. A tab not in front reads the
 * app's state, the address and the clock as they were when it was last in front: nothing in it renders again while
 * another tab is in front, and coming back it renders once with whatever changed meanwhile.
 */
export const KeptTab = createContext<string | null>(null)

let front: string | null = null
const listeners = new Set<() => void>()

function subscribeFront(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The notebook names the tab in front (after it renders, so the tab that leaves never renders for it). */
export function setFrontTab(key: string | null) {
  if (front === key) return
  front = key
  listeners.forEach((listener) => listener())
}

/** True outside the notebook's tabs, and inside the tab in front. */
export function useInFront(): boolean {
  const tab = useContext(KeptTab)
  return useSyncExternalStore(subscribeFront, () => tab === null || front === tab)
}

/** useSyncExternalStore, held still inside a notebook tab that is not in front. `subscribe` must be stable. */
export function useKeptStore<T>(subscribe: (listener: () => void) => () => void, read: () => T): T {
  const tab = useContext(KeptTab)
  const kept = useRef<{ value: T } | null>(null)
  const both = useCallback((listener: () => void) => {
    const stop = subscribe(listener)
    if (tab === null) return stop
    const stopFront = subscribeFront(listener)
    return () => { stop(); stopFront() }
  }, [subscribe, tab])
  return useSyncExternalStore(both, () => {
    if (tab === null) return read()
    if (front === tab || !kept.current) kept.current = { value: read() }
    return kept.current.value
  })
}
