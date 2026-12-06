// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { RouteMode } from './api'
import type { Cover } from './components/Glyph'

/** The cover a mode call is drawn with: the Proof Check, the Review, the Typo check and Explain each have their own mark. */
export const coverOf = (mode: RouteMode): Cover =>
  mode === 'quick_review' ? 'proof_check' : mode === 'typo_check' ? 'typo' : mode === 'detailed_review' ? 'referee'
    : mode === 'summarize' ? 'writeup' : mode === 'notes' ? 'revise' : mode
export const MODE_CALLS: { mode: RouteMode; label: string; summary: string; hidden?: true }[] = [
  { mode: 'prove', label: 'Prove', summary: 'Prove a statement, review the proof, and repair objections.' },
  { mode: 'check', label: 'Literature Check', summary: 'Find or verify a reference for a known result.' },
  { mode: 'literature', label: 'Literature', summary: 'Survey a mathematical question through its main results, methods and sources.' },
  { mode: 'quick_review', label: 'Proof Check', summary: 'Check whether a given proof is correct: verdict and located issues.' },
  { mode: 'referee', label: 'Review', summary: 'Review the statements and proofs of an attached manuscript.' },
  { mode: 'typo_check', label: 'Typo', summary: 'List the typos and presentation problems of a manuscript, each correction checked.' },
  { mode: 'explain', label: 'Explain', summary: 'Explain a result, a passage or a whole paper from its source.' },
  { mode: 'writeup', label: 'Write-Up', summary: 'Write up results from this conversation, or an attached draft, as a .tex file in your style. Alone, it summarizes.' },
  // Not callable: a summary is @writeup with nothing after it, or a job the Assistant starts itself.
  { mode: 'summarize', label: 'Summarize', summary: 'Summarize the important results obtained so far as a .tex file.', hidden: true },
  { mode: 'document', label: 'Document', summary: 'Write a document you ask for as a file in your folder, when it is not a mathematical text (that is a Write-Up): a report of many points, remarks, a plan, long code or data. A .tex file is compiled.' },
  { mode: 'revise', label: 'Revise', summary: 'Change a file of your folder that you name or attach, and list every change. Code, LaTeX and data changes are shown line by line; a .tex file is compiled. Revert right after.' },
  { mode: 'tikz', label: 'TikZ', summary: 'Draw a figure as a standalone TikZ file, in the style of a paper, from a description, an attached picture, or both (a picture with a line saying what it shows works best). It is compiled to PDF and saved in your folder.' },
  { mode: 'investigate', label: 'Investigate', summary: 'Make a research plan, follow several lines of work, and bring the findings together.' },
  { mode: 'explore', label: 'Explore', summary: 'Explore approaches, with heuristics labelled.' },
  // User-only: the Assistant cannot start these itself.
  { mode: 'python_lab', label: 'Python Lab', summary: 'Run Python in an isolated sandbox: computations, simulations and plots.' },
  // Not callable: the sanity check is the short Python check that Explore, Proof and Review run themselves.
  { mode: 'sanity_check', label: 'Sanity Check', summary: 'Try to falsify a claim with quick numerical experiments.', hidden: true },
]
/** The skills the user can call: offered in the @ menu, recognised when typed and listed on the About page.
 *  A hidden entry only gives its label and mark to the cards of the Assistant's jobs and of saved conversations. */
export const LISTED_CALLS = MODE_CALLS.filter((item) => !item.hidden)
/** The handle a skill is called by, matching its name (@proof_check for Proof Check), where it differs from the
 * engine's mode. The same table is in mathagent/router.py (CALL_HANDLES), which accepts a message with either. */
const HANDLES: Partial<Record<string, string>> = { quick_review: 'proof_check', referee: 'review', typo_check: 'typo', check: 'literature_check' }
/** The handle shown and typed: @proof_check, @review, @typo, @literature_check; else the mode itself. */
export const callName = (mode: string) => HANDLES[mode] || mode
/** Every handle that calls a mode, the shown one first. The mode's own name (@quick_review, @referee, @typo_check,
 * @check) stays a silent alias: scripts and saved conversations use it. */
export const callNames = (mode: string) => [...new Set([callName(mode), mode])]
/** The writers a notes conversation does not offer: its own notes worker is its only writer (notes.py). */
export const NOTES_EXCLUDED: RouteMode[] = ['writeup', 'summarize', 'document', 'revise', 'tikz']
/** The writers the conversation of another text file does not offer: Revise, on that file, is its writer. */
export const DOCUMENT_EXCLUDED: RouteMode[] = ['writeup', 'summarize', 'document', 'tikz']
/** Exact names and handle prefixes take precedence over words inside a label; `exclude`, modes this conversation lacks. */
export const modeOptions = (query: string, exclude: RouteMode[] = []) => {
  const names = (item: typeof MODE_CALLS[number]) => callNames(item.mode)
  const score = (item: typeof MODE_CALLS[number]) => names(item).includes(query) || item.label.toLowerCase() === query ? 0
    : names(item).some((name) => name.startsWith(query)) ? 1 : item.label.toLowerCase().split(/[\s-]+/).some((word) => word.startsWith(query)) ? 2 : 3
  return LISTED_CALLS.filter((item) => score(item) < 3 && !exclude.includes(item.mode)).sort((a, b) => score(a) - score(b))
}
export type ModeCall = { mode: RouteMode; start: number; end: number }
export type ModeQuery = { start: number; end: number; query: string }
const word = (char: string) => /[\p{L}\p{N}_@.+/\-]/u.test(char)

export function validCall(text: string, call: ModeCall | null): call is ModeCall {
  return !!call && callNames(call.mode).includes(text.slice(call.start + 1, call.end)) && text[call.start] === '@'
    && (!call.start || !word(text[call.start - 1]))
    && (call.end === text.length || !word(text[call.end]))
}

/** A mode name typed out in full, as if picked from the menu: followed by a space, or ending the text when `atEnd`. */
export function typedCall(text: string, atEnd = false): ModeCall | null {
  for (const match of text.matchAll(/@([a-z_]+)/g)) {
    const start = match.index!, end = start + match[0].length
    const selected = LISTED_CALLS.find(item => callNames(item.mode).includes(match[1]))
    if (!selected || (start && word(text[start - 1]))) continue
    if (end < text.length ? !/\s/.test(text[end]) : !atEnd) continue
    return { mode: selected.mode, start, end }
  }
  return null
}

export function modeQuery(text: string, caret: number, end = caret): ModeQuery | null {
  if (caret !== end) return null
  const before = text.slice(0, caret)
  // Handles have underscores (@proof_check, @literature_check): the list follows them as they are typed.
  const match = /@([a-z_]*)$/i.exec(before)
  if (!match || (match.index && word(text[match.index - 1]))) return null
  const tail = /^[a-z_]*/i.exec(text.slice(caret))![0]
  const tokenEnd = caret + tail.length
  if (tokenEnd < text.length && word(text[tokenEnd])) return null
  return { start: match.index, end: tokenEnd, query: match[1].toLowerCase() }
}

export function updateCall(before: string, after: string, call: ModeCall | null): ModeCall | null {
  if (!call) return null
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let end = before.length, nextEnd = after.length
  while (end > start && nextEnd > start && before[end - 1] === after[nextEnd - 1]) { end--; nextEnd-- }
  const delta = after.length - before.length
  const next = end <= call.start ? { ...call, start: call.start + delta, end: call.end + delta }
    : start >= call.end ? call : null
  return validCall(after, next) ? next : null
}

export function callPayload(text: string, call: ModeCall | null) {
  if (!validCall(text, call)) return undefined
  // DOM selections use UTF-16 offsets; the server indexes Unicode code points.
  return { mode: call.mode, start: Array.from(text.slice(0, call.start)).length, effort: 'high' as const }
}
