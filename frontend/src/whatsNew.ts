// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What is new in this version, shown on the start page under the skills (StartPage.tsx). Update it at each release:
// one entry per version (major.minor, as the status reports it), at most three items, each true of that version.
// A version without an entry shows only its number. An item's action only opens a part of the interface; it never
// calls a skill (the assistant chooses the skills).
export type NewsAction = 'personalization' | 'new-project'
export type NewsItem = { title: string; text: string; action?: { label: string; opens: NewsAction } }

export const WHATS_NEW: Record<string, NewsItem[]> = {
  '1.2': [
    { title: 'Memory', text: 'The Assistant can remember your preferences and project decisions across conversations. You can edit, delete or turn off notes in Memory.' },
    { title: 'Keep chatting', text: 'Ask another question while a proof or review runs. If the Assistant is still writing, it reads your message as soon as that reply ends.' },
  ],
  '1.1': [
    { title: 'New look', text: 'A new interface: four themes, eight inks, a choice of backgrounds behind the text or off its edge, and a start page that shows what the skills do.',
      action: { label: 'Personalization', opens: 'personalization' } },
    { title: 'No more windows', text: 'Everything now opens in the notebook beside the conversation: each skill\u2019s page, the proofs, the PDFs and the .tex files, as tabs.' },
    { title: 'Slides', text: 'Square Harness can now write the slides of a talk: ask for slides from a paper and Write-Up shows the plan of the talk, then writes a Beamer presentation.' },
  ],
}

/** "1.2" from "1.2.0". */
export const releaseOf = (version: string) => version.split('.').slice(0, 2).join('.')
