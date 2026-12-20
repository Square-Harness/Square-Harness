// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { workerName } from './modeCalls'
import type { Mode } from './router'

export type ModeInfo = {
  mode: Mode
  label: string
  historyLabel: string
  glyph: string
  kind: 'free' | 'proof' | 'chat' | 'research' | 'writeup' | 'style'
  summary: string
  newLabel: string
  empty: string
}

// Glyphs are the subject's own notation: ∀ any task, ⊢ proves, ⊥ contradiction,
// ∃ search for existence, a magnifying glass for the literature (drawn: components/Glyph.tsx),
// ¶ an edited manuscript, § a written section, ≅ a style like yours. A literature check in Default is marked [1], a citation.
export const MODES: Record<Mode, ModeInfo> = {
  free: {
    mode: 'free', label: 'Square Harness', historyLabel: 'Square Harness', glyph: '∀', kind: 'free',
    summary: 'Discuss mathematics, get a quick answer, or work through a harder task with focused help.',
    newLabel: 'New conversation', empty: 'No conversations yet.',
  },
  prove: {
    mode: 'prove', label: workerName('prove'), historyLabel: 'Proof history', glyph: '⊢', kind: 'proof',
    summary: 'Solve the whole problem, review the written proof, repair a concrete objection.',
    newLabel: 'New proof', empty: 'No proofs yet in this workspace.',
  },
  // Worker modes also keep older conversations readable.
  critic: {
    mode: 'critic', label: workerName('critic'), historyLabel: 'Critique history', glyph: '⊥', kind: 'chat',
    summary: 'Look for the first unjustified step and try counterexamples.',
    newLabel: 'New conversation', empty: 'No conversations yet.',
  },
  explore: {
    mode: 'explore', label: workerName('explore'), historyLabel: 'Exploration history', glyph: '∃', kind: 'chat',
    summary: 'Explore approaches and connections, with heuristics labelled.',
    newLabel: 'New conversation', empty: 'No conversations yet.',
  },
  literature: {
    mode: 'literature', label: workerName('literature'), historyLabel: 'Literature history', glyph: '⌕', kind: 'research',
    summary: 'A research survey comparing the main theorems, their hypotheses and methods, with links to the papers.',
    newLabel: 'New literature review', empty: 'No literature reviews yet.',
  },
  referee: {
    mode: 'referee', label: workerName('referee'), historyLabel: 'Review history', glyph: '¶', kind: 'research',
    summary: 'Check a proof, review a manuscript or check its typos, with line-level citations.',
    newLabel: 'New review', empty: 'No reviews yet.',
  },
  writeup: {
    mode: 'writeup', label: workerName('writeup'), historyLabel: 'Write-Up history', glyph: '§', kind: 'writeup',
    summary: 'Turn notes, drafts or PDFs into clean LaTeX in your own template style.',
    newLabel: 'New write-up', empty: 'No write-ups yet.',
  },
  style: {
    mode: 'style', label: workerName('style'), historyLabel: 'Writing Styles', glyph: '≅', kind: 'style',
    summary: 'Condense your earlier articles into a style per domain: macros, structure and how you explain.',
    newLabel: 'New style', empty: 'No styles learnt yet.',
  },
}
