// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { MODES } from '../modes'
import type { Mode } from '../router'
import { BrushIcon, BulbIcon, FileIcon, FlaskIcon, InvestigationIcon, PencilIcon, ProofCheckIcon, SearchIcon, TypoIcon } from './Icons'

// A literature check's mark in an Assistant conversation: a citation.
export const CHECK_GLYPH = '[1]'
// A numerical sanity check looks for a counterexample: it tests whether "for all" fails.
export const SANITY_GLYPH = '¬∀'

/** Marks of the Assistant's @ calls that are not notebooks. */
export type Cover = Mode | 'investigate' | 'check' | 'explain' | 'proof_check' | 'typo' | 'python_lab' | 'sanity_check' | 'document' | 'revise' | 'tikz' | 'web_research'

/** A mark. Literature, Explain, the Python Lab, Document, Revise and TikZ are drawn (sized by the font); the others are notation. */
export function Glyph({ mode }: { mode: Cover }) {
  if (mode === 'investigate') return <InvestigationIcon size="1em" />
  if (mode === 'literature' || mode === 'web_research') return <SearchIcon size="1em" />
  if (mode === 'explain') return <BulbIcon size="1em" />
  if (mode === 'proof_check') return <ProofCheckIcon size="1em" />
  if (mode === 'typo') return <TypoIcon size="1em" />
  if (mode === 'python_lab') return <FlaskIcon size="1em" />
  if (mode === 'document') return <FileIcon size="1em" />
  if (mode === 'revise') return <PencilIcon size="1em" />
  if (mode === 'tikz') return <BrushIcon size="1em" />
  if (mode === 'sanity_check') return <>{SANITY_GLYPH}</>
  // The assistant's own mark is the logo's small square, not a symbol.
  if (mode === 'free') return <span className="glyph-square" aria-hidden="true" />
  return <>{mode === 'check' ? CHECK_GLYPH : MODES[mode].glyph}</>
}
