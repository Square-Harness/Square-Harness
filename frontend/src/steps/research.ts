// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The steps of a review (Review, Proof Check, Typo Check) and of a literature review, for the page and for the card.
// The engine's phases: reading_review.py, review.py, referee.py, litreview.py, literature_job.py, research.py.
import { LIST_PIPELINE, REVIEW_PIPELINE, type ResearchDetail, type ReviewReference, type ReviewVariant, type WorkProgress } from '../api'
import { count, plural } from '../format'
import { PIPELINE_STEPS, READINGS_PIPELINE, VARIANT_STEP_NAMES, VARIANT_STEPS, VERDICTS } from '../review'
import { stepsAt, type WorkerSteps } from '../workerSteps'
import { PHASES } from '../workProgress'

/** What the steps are read from. The page also has the paper, the effort, the references and what was searched, each
 * shown in a line; the card's list entry does without them. */
type Research = {
  kind: string; status: string; running: boolean; phase: string; pipeline?: string | null; variant?: string | null
  progress?: WorkProgress | null; survey?: boolean; independent_check?: ResearchDetail['independent_check']; unweighed?: number; unjudged?: number; verdict?: string | null; level?: string | null
  paper?: { path: string; lines: number }; references?: ReviewReference[]; selected?: number
}
type Fixed = Parameters<typeof stepsAt>[0][number] & { now: string }

// Statuses of work cut short by an error.
const FAILED = ['error', 'failed', 'budget_violation']

export function researchSteps(r: Research): WorkerSteps {
  const { titles, at } = stages(r)
  const steps = stepsAt(titles, at)
  return {
    steps: !r.running && FAILED.includes(r.status) ? steps.map((step) => step.kind === 'now' ? { ...step, kind: 'failed' } : step) : steps,
    now: r.phase === 'done' ? outcome(r) : titles[at]?.now || 'Working.',
  }
}

/** The steps of this kind of work and the one under way (`at`; past the last one: all done). */
function stages(r: Research): { titles: Fixed[]; at: number } {
  const place = (groups: string[][]) => r.phase === 'done' ? groups.length : groups.findIndex((phases) => phases.includes(r.phase))
  const paper = r.paper && `${r.paper.path === 'pasted-text.md' ? 'The text you pasted' : r.paper.path}, ${plural(r.paper.lines, 'line')}`
  const { completed = 0, total = 0 } = r.progress || {}
  // Reaching the end is not finishing: the count says what part of the work gave something usable.
  const short = total > 0 && completed < total
  if (r.pipeline === READINGS_PIPELINE) {
    // The progress counts the finished readings, the final one last. The phase stays `review` through all of them.
    return {
      titles: [
        { title: 'Prepare the paper', now: 'Preparing the paper.', done: paper },
        { title: 'Two readings', now: 'Two readers are going through the paper, each on its own.',
          doing: !completed ? 'None finished yet' : r.running ? 'One finished, the other under way' : 'One finished', done: 'Both finished' },
        { title: 'Final reading', now: 'The final reading is checking both readings against the paper.', done: 'Both readings checked against the paper' },
        { title: 'Report', now: 'Writing the report.' },
      ],
      at: r.phase === 'done' ? 4 : r.phase === 'plan' ? 0 : !total || completed < total - 1 ? 1 : completed < total ? 2 : 3,
    }
  }
  if (r.variant === 'quick') {
    const reading = PROOF_READINGS[r.level || ''] || { title: 'Read the proof', now: 'Reading the proof.' }
    const titles: Fixed[] = [
      { title: 'Find the claim and its proof', now: 'Finding the claim and its proof.' },
      { ...reading, doing: reading.line, done: short ? `${count(completed)} of ${count(total)} checks finished` : reading.line, gap: short },
      { title: 'Weigh the objections', now: `Weighing the objections${r.level === 'high' ? ' of the three readers' : ''}.`,
        // No reading gave anything usable: there was nothing to weigh. Otherwise some objections can be left unweighed.
        ...(r.verdict === 'unavailable' ? { done: 'Not run', skipped: true } : r.verdict === 'no_issue_found' ? { done: 'No objection stands' }
          : r.unweighed ? { done: `${plural(r.unweighed, 'objection')} not weighed`, gap: true }
          : r.verdict === 'issues_alleged' ? { done: 'Some were not weighed', gap: true } : {}) },
    ]
    return { titles: r.level === 'low' ? titles.slice(0, 2) : titles, at: place([['plan', 'extract'], ['verify'], ['confirm']]) }
  }
  if (r.variant === 'typos') {
    // One phase holds the reading and the second look: every part read, what is left is the second look.
    const read = total > 0 && !short
    const partial = r.status === 'partial'
    // What is missing from an unfinished check: parts not read, corrections not looked at again or, with neither, a part
    // of the reading that its report names (the notation).
    const unjudged = partial && (r.unjudged ?? 1) > 0
    return {
      titles: [
        { title: 'Read the paper', now: 'Reading the paper for typos.', done: partial && short ? `${count(completed)} of ${count(total)} parts read` : partial && !unjudged ? 'Not finished' : paper, gap: partial && (short || !unjudged),
          doing: total > 1 ? `${count(completed)} of ${count(total)} parts read` : undefined },
        { title: 'Look at each typo again', now: 'Looking at each typo again, in its sentence.',
          ...(unjudged ? { done: r.unjudged ? `${plural(r.unjudged, 'correction')} not looked at again` : 'Not finished', gap: true } : {}) },
      ],
      at: r.phase === 'done' ? 2 : r.phase === 'write' || read ? 1 : 0,
    }
  }
  if (r.pipeline === REVIEW_PIPELINE) {
    // A survey is compared with what a second reader finds by its own search. Earlier reviews were checked by section.
    const survey = r.survey || r.progress?.unit === 'tools'
    const check: Fixed = { title: 'Check it against the sources', now: survey ? 'Comparing the review with a second, independent search.' : 'Checking the review against its sources.',
      ...(r.independent_check && r.independent_check !== 'not_planned' ? INDEPENDENT[r.independent_check] : {}) }
    const bibliography: Fixed = { title: 'Bibliography', now: 'Preparing the bibliography.', done: r.references?.length ? plural(r.references.length, 'entry', 'entries') : undefined }
    // A survey's author searches, reads and writes in the order it chooses, all in one phase. Its progress counts tools.
    // Written from given sources, or without the web, it has no second search to be compared with.
    const planned = r.independent_check !== 'not_planned'
    if (survey) return {
      titles: [{ title: 'Search, read and write the review', now: 'Searching, reading and writing the review.' }, ...(planned ? [check] : []), bibliography],
      at: place([['plan', 'read', 'search', 'write'], ...(planned ? [['check']] : []), ['assemble']]),
    }
    return {
      titles: [
        { title: 'Settle the question', now: 'Settling what the review covers.' },
        { title: 'Search, and follow the citations', now: 'Searching, and following the citations of what it finds.' },
        { title: 'Choose the works to read', now: 'Choosing the works to read.', done: r.selected ? plural(r.selected, 'work') + ' kept' : undefined },
        { title: 'Read them', now: 'Reading the works it chose.' },
        { title: 'Write the review', now: 'Writing the review.' },
        check, bibliography,
      ],
      // Records are screened between two searches: that is still the search.
      at: place([['plan', 'scope'], ['search', 'screen', 'expand'], ['rank'], ['read'], ['outline', 'write'], ['check'], ['assemble']]),
    }
  }
  // Earlier workflows keep their own phases, under the names they always had.
  const phases = (r.variant ? (r.pipeline && PIPELINE_STEPS[r.pipeline]) || VARIANT_STEPS[r.variant as ReviewVariant] : r.pipeline ? LIST_STEPS : STEPS).filter((phase) => phase !== 'done')
  const name = (phase: string) => r.variant === 'explain' && phase === 'check' ? 'Accuracy' : (r.variant ? VARIANT_STEP_NAMES : STEP_NAMES)[phase]
  return {
    titles: phases.map((phase) => ({ title: name(phase), now: (PHASES[phase] || name(phase)) + '.' })),
    at: r.phase === 'done' ? phases.length : phases.indexOf(r.phase === 'plan' && r.pipeline === LIST_PIPELINE ? 'scope' : r.phase),
  }
}

// What came of a survey's independent check (literature_explore.py, `outcome`).
const INDEPENDENT: Record<Exclude<NonNullable<Research['independent_check']>, 'not_planned'>, Pick<Fixed, 'done' | 'gap' | 'skipped'>> = {
  author_only: { done: 'Not run', skipped: true }, incomplete: { done: 'Not finished', gap: true },
  unchanged: { done: 'Compared with a second search: nothing to change' }, amended: { done: 'Compared with a second search, then corrected' },
  declined: { done: 'Compared with a second search: its remarks were not kept' },
}

// How a proof check reads the proof at each effort (review.py, EFFORT); at Low nothing weighs the objections.
const PROOF_READINGS: Record<string, { title: string; now: string; line?: string }> = {
  low: { title: 'Read it line by line', now: 'A reader is going through the proof line by line.' },
  medium: { title: 'Read it two ways', now: 'Two readers are going through the proof.', line: 'Line by line, and as an adversary' },
  high: { title: 'Read it three ways', now: 'Three readers are going through the proof.', line: 'Line by line, as an adversary, and through the results it uses' },
}

const STEPS = ['plan', 'investigate', 'draft', 'review', 'revise']
// Older literature jobs built a reading list: code searched and followed citations, the model screened and organised.
const LIST_STEPS = ['scope', 'sweep', 'graph', 'screen', 'organise', 'annotate', 'write']
const STEP_NAMES: Record<string, string> = {
  plan: 'Plan', investigate: 'Investigate', draft: 'Draft', review: 'Review', revise: 'Revise',
  scope: 'Scope', sweep: 'Search', graph: 'Citations', screen: 'Screen', organise: 'Organise', annotate: 'Annotate', write: 'Write',
}

/** The sentence of work that has ended: what there is to read, and a proof check's verdict. */
function outcome(r: Research) {
  if (r.variant === 'quick' && r.verdict && VERDICTS[r.verdict]) return VERDICTS[r.verdict].label + '.'
  if (r.variant === 'typos') return r.status === 'partial' ? 'The list of typos is ready, but the check is not finished.' : 'The list of typos is ready.'
  if (r.variant === 'explain') return 'The explanation is ready.'
  if (r.pipeline === REVIEW_PIPELINE && r.status === 'partial') return 'It ended with gaps: they are listed below.'
  if (r.pipeline === REVIEW_PIPELINE) return `The review is written${r.references?.length ? ': ' + plural(r.references.length, 'reference') : ''}.`
  return r.pipeline === LIST_PIPELINE ? 'The reading list is ready.'
    : r.status === 'partial' ? 'The report is ready, but it is not complete.' : 'The report is ready.'
}
