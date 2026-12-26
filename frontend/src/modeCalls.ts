// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { RouteMode } from './api'
import type { Cover } from './components/Glyph'

/** The cover a mode call is drawn with: the Proof Check, the Review, the Typo check and Explain each have their own mark. */
export const coverOf = (mode: RouteMode): Cover =>
  mode === 'quick_review' ? 'proof_check' : mode === 'typo_check' ? 'typo' : mode === 'detailed_review' ? 'referee'
    : mode === 'summarize' ? 'writeup' : mode === 'notes' ? 'revise' : mode
/** Every worker's one name: the same on its card, its notebook tab, the @ menu, the conversation's lines and the
 * Tips page. The name says what comes back (a Proof, a Review); the handle typed after @ is callName.
 * The same table is in mathagent/router.py (WORKER_NAMES), which names the work in previews, tasks and records. */
const NAMES: Record<string, string> = {
  prove: 'Proof', quick_review: 'Proof Check', referee: 'Review', detailed_review: 'Review', typo_check: 'Typo Check',
  explain: 'Explanation', explore: 'Exploration', investigate: 'Investigation', literature: 'Literature Review',
  check: 'Literature Check', web_research: 'Web Search', writeup: 'Write-Up', summarize: 'Summary', document: 'Document',
  revise: 'Revision', notes: 'Notes', tikz: 'TikZ Figure', python_lab: 'Python Lab', sanity_check: 'Numerical Check',
  numerics: 'Numerical Check', critic: 'Critique', style: 'Writing Style',
}
/** A worker's name; an unknown mode is spelt out, and no mode is the Assistant. */
export const workerName = (mode: string) => NAMES[mode] || mode.replace(/_/g, ' ') || 'Assistant'
/** The same with its article, for a sentence: a Proof, an Exploration. `a`: 'A' where it begins the sentence. */
export const aWorker = (mode: string, a = 'a') => a + ('AEIOU'.includes(workerName(mode)[0]) ? 'n ' : ' ') + workerName(mode)
export const MODE_CALLS: { mode: RouteMode; label: string; summary: string; hidden?: true }[] = ([
  { mode: 'prove', summary: 'Prove a statement, review the proof, and repair objections.' },
  { mode: 'check', summary: 'Find or verify a reference for a known result.' },
  { mode: 'literature', summary: 'Survey a mathematical question through its main results, methods and sources.' },
  { mode: 'quick_review', summary: 'Check whether a given proof is correct: verdict and located issues.' },
  { mode: 'referee', summary: 'Review the statements and proofs of an attached manuscript.' },
  { mode: 'typo_check', summary: 'List the typos and presentation problems of a manuscript, each correction checked.' },
  { mode: 'explain', summary: 'Explain a result, a passage or a whole paper from its source.' },
  { mode: 'writeup', summary: 'Write up results from this conversation, or an attached draft, as a .tex file in your style. Alone, it summarizes.' },
  // Not callable: a summary is @writeup with nothing after it, or a job the Assistant starts itself.
  { mode: 'summarize', summary: 'Summarize the important results obtained so far as a .tex file.', hidden: true },
  { mode: 'document', summary: 'Write a document you ask for as a file in your folder, when it is not a mathematical text (that is a Write-Up): a report of many points, remarks, a plan, long code or data. A .tex file is compiled.' },
  { mode: 'revise', summary: 'Change a file of your folder that you name or attach, and list every change. Code, LaTeX and data changes are shown line by line; a .tex file is compiled. Revert right after.' },
  { mode: 'tikz', summary: 'Draw a figure as a standalone TikZ file, in the style of a paper, from a description, an attached picture, or both (a picture with a line saying what it shows works best). It is compiled to PDF and saved in your folder.' },
  { mode: 'investigate', summary: 'Make a research plan, follow several lines of work, and bring the findings together.' },
  { mode: 'explore', summary: 'Explore approaches, with heuristics labelled.' },
  // User-only: the Assistant cannot start these itself.
  { mode: 'python_lab', summary: 'Run Python in an isolated sandbox: computations, simulations and plots.' },
  // Not callable: the sanity check is the short Python check that Explore, Proof and Review run themselves.
  { mode: 'sanity_check', summary: 'Try to falsify a claim with quick numerical experiments.', hidden: true },
] as { mode: RouteMode; summary: string; hidden?: true }[]).map((call) => ({ ...call, label: workerName(call.mode) }))
/** The skills the user can call: offered in the @ menu, recognised when typed and listed on the Tips page.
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
/** Exact handles and handle prefixes take precedence over the words of a worker's name, so that a handle typed
 * picks what it picked before the names changed (@proof: Proof Check, then Proof); `exclude`, modes this
 * conversation lacks. */
export const modeOptions = (query: string, exclude: RouteMode[] = []) => {
  const names = (item: typeof MODE_CALLS[number]) => callNames(item.mode)
  const score = (item: typeof MODE_CALLS[number]) => names(item).includes(query) ? 0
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
