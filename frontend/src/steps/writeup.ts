// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The steps of a Write-Up and of a Summary, from the runner's phase (mathagent/writeup.py, _step).
import type { WorkProgress } from '../api'
import { plural } from '../format'
import { stepsAt, type WorkerSteps } from '../workerSteps'

/** What the steps are read from: the page has all of it, a conversation's card only what the job list gives. */
export type WriteupRecord = {
  status: string; phase: string; variant?: string | null; progress?: WorkProgress | null; conversion_source?: string | null
  review_pending?: boolean; review_offer?: string | null; review_round?: number; revisions?: number | null
  document?: string; outline?: { sections: unknown[] } | null
  compile?: { available: boolean; ok: boolean } | null; reviews?: { issues: unknown[]; complete: boolean; calls?: number; layers?: Record<string, string> }[]
}

const PLANNING = ['outline', 'skeleton']
const WRITING = ['draft', 'splice', 'frame', 'stitch']
const REPAIRING = ['repair', 'undo', 'tidy']
/** The phases of the review, when no answer is awaited about it: it reads a text that compiles. */
const REVIEWING = ['check', 'revise', 'select', 'export']
const FAILED = ['failed', 'error', 'budget_violation']

export function writeupSteps(r: WriteupRecord): WorkerSteps {
  const summary = r.variant === 'summary'
  const conversion = !!r.conversion_source || r.phase === 'convert_markdown'
  const noun = summary ? 'page' : 'document'
  // Until the author accepts it (or once declined), the review is not run (writeup.py, _review_held).
  const held = !!r.review_offer && r.review_offer !== 'accepted'
  // A review compiles the document again after each correction: from its start on, every phase belongs to it.
  const reviewing = !!r.review_pending || r.review_offer === 'accepted' || !!r.review_round || !!r.reviews?.length
    || !r.review_offer && REVIEWING.includes(r.phase) && r.compile?.ok !== false
  const checked = !conversion && (summary ? !held || reviewing : reviewing)

  const parts = r.progress?.total || 0, written = r.progress?.completed || 0
  // It ended before its first line: the material lacked what the document needs.
  const unwritten = r.phase === 'done' && !r.document && parts > 0 && !written
  const compiled = !r.compile ? undefined : r.compile.ok ? 'Compiled, no error' : r.compile.available ? 'It does not compile' : 'The LaTeX compiler was not found'
  // A round that found nothing to change counts as a review round, not as a revision.
  const clean = !!r.reviews?.length && r.revisions === 0 && r.reviews.every((review) => review.complete && !review.issues.length)
  // A review is saved even when a part of it did not run (no usable answer, too long for one call, no budget left).
  const last = r.reviews?.at(-1)
  const cut = !!last && (!last.complete || Object.values(last.layers || {}).some((part) => part !== 'done'))
  const corrected = r.revisions ? plural(r.revisions, 'round') + ' of corrections' : ''

  const compileStep = { title: 'Compile it', done: compiled }
  const writeStep = { title: summary ? 'Write the page' : 'Write it', done: parts > 1 ? plural(parts, 'part') : undefined,
    doing: r.status === 'needs_input' ? 'Waiting for material' : parts > 1 && written < parts ? `Part ${written + 1} of ${parts}` : undefined }
  const titles = conversion ? [{ title: 'Convert the Markdown' }, compileStep] : [
    { title: summary ? 'Collect the results' : 'Gather the results' },
    // A summary has no plan: it is written from the results at once.
    ...(summary ? [] : [{ title: 'Plan the document', done: r.outline ? plural(r.outline.sections.length, 'section') : undefined }]),
    writeStep, compileStep,
    ...(checked ? [{ title: summary ? 'Compare it with the results' : 'Check it', gap: cut,
      done: cut ? (corrected ? corrected + ', then not finished' : 'Not finished') : clean ? 'Nothing to change' : corrected || undefined }] : []),
  ]

  const write = titles.indexOf(writeStep), compile = titles.indexOf(compileStep)
  const at = unwritten ? write : r.phase === 'done' ? titles.length
    : r.phase === 'style' || r.phase === 'convert_markdown' ? 0
    : PLANNING.includes(r.phase) ? 1 : WRITING.includes(r.phase) ? write
    : checked && reviewing ? titles.length - 1 : compile

  const now = r.phase === 'style' ? (summary ? 'Collecting the results of the conversation.' : 'Gathering the results.')
    : r.phase === 'convert_markdown' ? 'Converting the Markdown.'
    : PLANNING.includes(r.phase) ? `Planning the ${noun}.` : WRITING.includes(r.phase) ? `Writing the ${noun}.`
    : REPAIRING.includes(r.phase) ? 'Repairing what the compilation reported.'
    : r.phase === 'look' ? 'Looking at the compiled pages.'
    : r.phase === 'check' ? (!reviewing ? 'Checking the LaTeX source.' : summary ? 'Comparing the page with the results it sums up.' : 'Checking the document.')
    : r.phase === 'revise' ? 'Correcting what the check found.'
    : r.phase === 'select' || r.phase === 'export' ? `Saving the ${noun}.`
    // A correction of the check is compiled in its turn: the check stays the step under way.
    : `Compiling the ${noun}${checked && reviewing ? ' again' : ''}.`

  // A document that does not compile is not reviewed, nor one whose allowance has no round for it.
  const unchecked = !!r.reviews && !r.review_round && r.reviews.every((review) => review.calls === 0)
  const steps = stepsAt(titles, at).map((step, i) => {
    if (i === at) return FAILED.includes(r.status) ? { ...step, kind: 'failed' as const } : step
    if (i > at) return step
    if (step.title === 'Plan the document' && r.outline === null) return { ...step, line: 'Written without a plan', kind: 'skipped' as const }
    if (i === compile && r.compile === null) return { ...step, line: 'Not compiled', kind: 'skipped' as const }
    if (i === compile && r.compile && !r.compile.ok) return r.compile.available ? { ...step, gap: true } : { ...step, kind: 'skipped' as const }
    return i > compile && unchecked ? { ...step, line: 'Not run', kind: 'skipped' as const, gap: undefined } : step
  })
  return { steps, now }
}
