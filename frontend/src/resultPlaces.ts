// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Where to show a result in the viewer beside a conversation (a write-up's LaTeX at a line, its PDF at a place), asked
// for by the switch between the two. A result's address names it alone, so the place is kept here for the viewer that
// opens after the switch, or is already open behind the other one.

import { useEffect, useState } from 'react'
import type { LineRange, PdfPlace } from './router'

/** `note`: what the switch has to say there (a place that is only an estimate); `key` tells one switch from the next. */
export type ResultPlace = { lines?: LineRange; place?: PdfPlace; note?: string; key: number }

export const ESTIMATED_PLACE = 'This place is an estimate. This PDF was compiled without a SyncTeX map.'
export const ESTIMATED_LINE = 'This source line is an estimate. This PDF was compiled without a SyncTeX map.'

/** A place in a PDF as a SyncTeX lookup gives it: a point and its box, or a fraction of the document. */
export const placeOf = (found: { page?: number; y?: number; h?: number; v?: number; W?: number; H?: number; fraction?: number }): PdfPlace =>
  found.page && found.y !== undefined
    ? { page: found.page, y: found.y, box: [found.h ?? 0, (found.v ?? found.y) - (found.H ?? 0), found.W ?? 0, found.H ?? 0] }
    : { fraction: found.fraction ?? 0 }

/** What the viewer has to say about the file a link or a switch opens, shown once there: unsaved changes left out of a
 * PDF, a compile that failed, a place that is only estimated, lines changed since the report that names them. */
export type ViewerNote = { text: string; pdf?: string }
export const viewerNotes = new Map<string, ViewerNote>()

const places = new Map<string, ResultPlace>()
const EVENT = 'square-result-place'

export function showResultPlace(id: string, value: Omit<ResultPlace, 'key'>) {
  places.set(id, { ...value, key: Date.now() })
  window.dispatchEvent(new CustomEvent(EVENT, { detail: id }))
}

export const hasResultPlace = (id: string) => places.has(id)

export function useResultPlace(id: string) {
  const [value, setValue] = useState(() => places.get(id))
  useEffect(() => {
    setValue(places.get(id))
    const update = (event: Event) => { if ((event as CustomEvent<string>).detail === id) setValue(places.get(id)) }
    window.addEventListener(EVENT, update)
    return () => window.removeEventListener(EVENT, update)
  }, [id])
  return value
}
