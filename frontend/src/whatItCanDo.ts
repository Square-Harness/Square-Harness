// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What the harness can do, shown by example: the tasks of the start page (StartPage.tsx) and of the Tips
// page (AboutView.tsx). Every example is a request the Assistant handles as written in this version; a task names the
// workers that would do it. Nothing here calls a worker: an example only goes into a new conversation's message box,
// and the Assistant chooses.
import { agree } from './agree'
import type { RouteMode } from './api'
import type { Cover } from './components/Glyph'

/** Who does a task: a worker (by its mode), or one of the parts of the harness that are not workers. */
export type Doer = RouteMode | 'assistant' | 'memory' | 'projects' | 'style'

export type Task = { id: string; cover: Cover; name: string; examples: string[]; by: Doer[] }

/** The start page's tasks, in their order: proofs first, then everything else a mathematician brings. */
export const TASKS: Task[] = [
  { id: 'prove', cover: 'prove', name: 'Prove and explore', by: ['prove', 'explore', 'investigate'], examples: [
    'Prove that a bounded sequence in a Hilbert space has a weakly convergent subsequence.',
    'Is the unit ball of ℓ¹ weakly compact? Why or why not?',
    'What are the possible approaches to this conjecture, and where does each one break?',
    'Make a research plan for this problem and follow several lines of attack.',
  ] },
  { id: 'read', cover: 'referee', name: 'Read and review', by: ['referee', 'quick_review', 'explain', 'typo_check'], examples: [
    'Review this manuscript before I submit it.',
    'Check the proof of Lemma 2 in my notes.',
    'Explain Section 3 of this paper to someone from probability.',
    'Find the typos in my draft.',
  ] },
  { id: 'find', cover: 'literature', name: 'Look it up', by: ['literature', 'check', 'web_research'], examples: [
    'What is known about the narrow escape problem in dimension three?',
    'Where is this inequality stated? I need the theorem number.',
    'Check every entry of my bibliography (.bib file).',
    'Find the registration page of the next Journées EDP.',
  ] },
  { id: 'write', cover: 'writeup', name: 'Write mathematics', by: ['writeup', 'tikz'], examples: [
    'Write this conversation up as a short note.',
    'Turn the photo of my handwritten notes into lecture notes.',
    'Make 20-minute Beamer slides from my paper.',
    'Draw the domain with a small window on its boundary.',
  ] },
  { id: 'change', cover: 'revise', name: 'Change my files', by: ['revise', 'prove'], examples: [
    'Replace \\epsilon by \\varepsilon everywhere in paper.tex.',
    'Translate Section 2 of paper.tex into English.',
    'Answer the questions I left as comments in paper.tex, below each comment.',
    'Prove Lemma 3 and add the proof to notes.tex.',
  ] },
  { id: 'code', cover: 'python_lab', name: 'Code and compute', by: ['python_lab', 'revise', 'assistant'], examples: [
    'Test this conjecture for every n up to 10⁶ before I try to prove it.',
    'Simulate this SDE and plot ten sample paths.',
    'Why does solver.py diverge when h is small?',
    'Fix solver.cpp so that it matches reference.py.',
  ] },
  { id: 'admin', cover: 'document', name: 'Administrative work', by: ['document', 'assistant'], examples: [
    'Draft an email to the editor asking for two more weeks.',
    'Fill in the attached PDF mission form for my trip to Bonn.',
    'Make the expense table in Excel, with the totals checked.',
    'Write a one-page report on the project for the lab council.',
  ] },
  { id: 'memory', cover: 'style', name: 'Memory and style', by: ['memory', 'style', 'projects'], examples: [
    'Remember that I write \\RR for the real numbers.',
    'What did we say about weak-star convergence last week?',
    'From now on, answer in French.',
    'Use the notation of the project notes.',
  ] },
]

/** Requests that join several tasks, on the Tips page after the tasks: the Assistant plans them in order. */
export const SEVERAL: Task = { id: 'several', cover: 'free', name: 'Several things at once', by: [], examples: [
  'Check the reference, prove the lemma with it, then add the proof to my notes.',
  'Prove the lemma, then write it up as a two-page note.',
] }

/** An example takes the place of what the message box holds (`then`): nothing, another example left as it was, or a
 * message its author agrees to lose. */
export function giveWay(unsent: string, then: () => void) {
  if (!unsent.trim() || [...TASKS, SEVERAL].some((task) => task.examples.includes(unsent.trim()))) then()
  else agree({ text: 'Replace the message you have not sent yet?', yes: 'Replace' }, then)
}

const PARTS: Record<Exclude<Doer, RouteMode>, string> = {
  assistant: 'the Assistant itself', memory: 'Memory', projects: 'Projects', style: 'Writing Style',
}
/** A part of the harness that is not a worker, by name; a worker is named by workerName. */
export const partName = (doer: Doer) => (PARTS as Record<string, string | undefined>)[doer]
