// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// A LaTeX source and its PDF side by side in the notebook (WorkPanel.tsx holds them, views/FileView.tsx asks for them).
// Each keeps its tab; the source is the one in front, and the address names one of the two.

import { createContext } from 'react'
import type { ViewerTarget } from '../router'

/** The keys of the two tabs. */
export type Pair = { source: string; pdf: string }
export type SideBySide = {
  /** Whether the notebook is wide enough for two files. Too narrow, it shows one, and both again once it is wide. */
  room: boolean
  /** The files the reader has side by side, the last ones first. */
  pairs: Pair[]
  /** `pdf`: where to show it; without it, it stays where it is. */
  open: (source: ViewerTarget, pdf: ViewerTarget) => void
  /** Show the source alone. Compile then no longer brings its PDF beside it, until the reader asks again. */
  close: (pair: Pair) => void
  closed: (source: string) => boolean
  /** The reader asks for both, though there is no PDF yet. */
  reopen: (source: string) => void
}
/** Null outside the notebook. */
export const Beside = createContext<SideBySide | null>(null)
