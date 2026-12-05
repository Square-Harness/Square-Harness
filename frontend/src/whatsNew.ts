// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What is new in this version, shown on the start page under the skills (StartPage.tsx). Update it at each release:
// one entry per version (major.minor, as the status reports it), at most three items, each true of that version.
// A version without an entry shows only its number. An item's action only opens a part of the interface; it never
// calls a skill (the assistant chooses the skills).
export type NewsAction = 'personalization' | 'new-project'
export type NewsItem = { title: string; text: string; action?: { label: string; opens: NewsAction } }

export const WHATS_NEW: Record<string, NewsItem[]> = {
  '1.1': [
    { title: 'Projects', text: 'Group the conversations about one problem, with its notes and files: every new conversation in a project reads them.',
      action: { label: 'New project', opens: 'new-project' } },
    { title: 'One notebook for every skill', text: 'Each skill’s page reads the same way: Result, Steps, Checks, Sources and Details.' },
    { title: 'Black, and the backgrounds', text: 'A Black theme, and a square in front of a light behind the conversation that moves while the work runs, chosen in Personalization.',
      action: { label: 'Personalization', opens: 'personalization' } },
  ],
}

/** "1.1" from "1.1.0". */
export const releaseOf = (version: string) => version.split('.').slice(0, 2).join('.')
