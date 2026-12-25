// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The steps of a worker without a job page of its own (Exploration, Literature Check, Document, Python Lab…), from what
// the server reports of it: the tools it used, what its model is doing, and the notices of the harness itself.
import type { Agent, TranscriptItem } from '../api'
import { plural } from '../format'
import { stepsAt, type Step, type WorkerSteps } from '../workerSteps'

/** `partial`: it kept a result it could not finish, or a problem it reported is still open (OPEN_PROBLEM). */
type Lane = Pick<Agent, 'mode' | 'status' | 'stage' | 'tools' | 'timeline'> & { error?: Agent['error']; outcome?: string; outputs?: TranscriptItem['outputs'] | null; partial?: boolean; run?: Agent['run'] }

// A kind of tool work: its step, the sentence while it is under way, and what one call of it counts as. A call is
// counted when it is made: the words say what was tried, never that it was found or read.
type Work = { title: string; now: string; one: string; many?: string }
const WORK = {
  literature: { title: 'Search the literature', now: 'Searching the literature.', one: 'search', many: 'searches' },
  web: { title: 'Search the web', now: 'Searching the web.', one: 'search', many: 'searches' },
  open: { title: 'Open the pages', now: 'Opening the pages it found.', one: 'page tried', many: 'pages tried' },
  pages: { title: 'Read the pages', now: 'Reading the pages it opened.', one: 'passage asked for', many: 'passages asked for' },
  paper: { title: 'Open the papers', now: 'Opening a paper it found.', one: 'paper tried', many: 'papers tried' },
  papers: { title: 'Read the papers', now: 'Reading the papers it opened.', one: 'passage asked for', many: 'passages asked for' },
  record: { title: 'Look the reference up', now: 'Looking the reference up in the public records.', one: 'lookup' },
  reference: { title: 'Have a reference checked', now: 'Having a reference checked.', one: 'reference' },
  look: { title: 'Look through your files', now: 'Looking through your files.', one: 'search', many: 'searches' },
  files: { title: 'Read your files', now: 'Reading your files.', one: 'passage asked for', many: 'passages asked for' },
  earlier: { title: 'Look through earlier work', now: 'Looking through earlier work.', one: 'reading' },
  python: { title: 'Run a calculation', now: 'Running a calculation in the sandbox.', one: 'run' },
  results: { title: 'Reread a calculation', now: 'Rereading a calculation.', one: 'reading' },
  entries: { title: 'Judge each entry', now: 'Going through the entries of the bibliography.', one: 'pass', many: 'passes' },
  missing: { title: 'Note what is missing', now: 'Noting what the material lacks.', one: 'note' },
  obstacle: { title: 'Report an obstacle', now: 'Telling the Assistant what stands in the way.', one: 'message' },
  unwritten: { title: 'Leave the file unwritten', now: 'Leaving the file unwritten: its condition is not met.', one: 'note' },
  other: { title: 'Use other tools', now: 'Consulting a research tool.', one: 'call' },
} satisfies Record<string, Work>
type Kind = keyof typeof WORK

// A tool added here also needs its caption in workNotice.ts.
const KIND_OF: Record<string, Kind> = {
  search_papers: 'literature', find_quotes: 'literature',
  search_web: 'web', open_url: 'open', read_page: 'pages', search_page: 'pages',
  open_paper: 'paper', read_paper: 'papers', search_paper: 'papers', read_references: 'papers',
  lookup_identifier: 'record', lookup_identifiers: 'record', check_reference: 'reference',
  read_audit: 'entries', record_audit: 'entries',
  list_files: 'look', search_text: 'look', search_document: 'look', read_file: 'files', view_pdf_page: 'files', read_document: 'files',
  list_index: 'earlier', read_index: 'earlier', read_proof_evidence: 'earlier', read_research_evidence: 'earlier',
  execute_python: 'python', read_experiment: 'results', report_missing_material: 'missing',
  report_blocker: 'obstacle', resolve_blocker: 'obstacle', leave_unwritten: 'unwritten',
}
const kindOf = (tool: string): Kind => KIND_OF[tool] || 'other'

/** The tool a timeline entry names: the server writes 'Using <tool>'. */
const toolOf = (text: string) => text.slice('Using '.length)

/** The tools the worker used, in the order first used, with their counts as last saved. A tool only its timeline names
 * (work saved before they were counted, or a first use since) has no number (0). */
function toolsOf({ tools, timeline }: Lane): Record<string, number> {
  const named: Record<string, number> = { ...tools }
  for (const event of timeline) if (event.kind === 'tool' && !(toolOf(event.text) in named)) named[toolOf(event.text)] = 0
  return named
}

/** The worker's latest tool call; `returned`: its result has come back. */
function latestTool(timeline: Lane['timeline']) {
  const at = timeline.map((event) => event.kind).lastIndexOf('tool')
  return at < 0 ? null : { name: toolOf(timeline[at].text), returned: timeline.slice(at + 1).some((event) => event.kind === 'result') }
}

// The notices of the Document, TikZ Figure and Revision workers (workers.py, documents.py) that say where they stand. A
// repair is announced with its number, so the notices are matched by how they begin.
const NOTICES: [string, 'write' | 'compile' | 'repair'][] = [
  ['Continuing the ', 'write'],
  ['Correcting the ', 'write'], ['Compiling the ', 'compile'], ['Repairing the LaTeX errors', 'repair'],
  ['Fixing what the changes broke', 'repair'],
]
function latestNotice(timeline: Lane['timeline']) {
  for (const event of [...timeline].reverse()) {
    const known = event.kind === 'notice' && NOTICES.find(([start]) => event.text.startsWith(start))
    if (known) return known[1]
  }
  return null
}

const fileName = (path: string) => path.split('/').pop() || path

// Text it writes can be its answer, or a sentence before it looks something up: nothing tells them apart yet.
const UNSETTLED = 'It may still look something up first'

/** A worker that chooses its steps: one step for each kind of tool it used, in the order first used, then its answer. */
function freeSteps(lane: Lane, last: string, titles: Partial<Record<Kind, string>> = {}): WorkerSteps {
  const counts = new Map<Kind, number>()
  for (const [tool, n] of Object.entries(toolsOf(lane))) counts.set(kindOf(tool), (counts.get(kindOf(tool)) || 0) + n)
  const tool = latestTool(lane.timeline)
  // At rest nothing says whether it was thinking or writing: once its last tool had answered, its answer was next.
  const resting = lane.status !== 'running' && !!tool?.returned
  const answering = lane.stage === 'writing' || resting
  const current = answering ? null : tool ? kindOf(tool.name) : [...counts.keys()].at(-1)
  const steps: Step[] = [...counts].map(([kind, n]) => {
    const work: Work = WORK[kind]
    return { title: titles[kind] || work.title, line: n ? plural(n, work.one, work.many) : undefined, kind: kind === current ? 'now' : 'done' }
  })
  if (!steps.length && !answering) steps.push({ title: 'Think it through', kind: 'now' })
  steps.push({ title: last, line: answering && !resting ? UNSETTLED : undefined, kind: answering ? 'now' : 'next' })
  return { free: true, steps, now: answering ? 'Writing.' : !current ? 'Thinking the question through.'
    : lane.stage === 'thinking' ? 'Thinking over what it found.' : WORK[current].now }
}

/** Where a worker with fixed steps stands: its titles, the step under way, and the sentence for it. */
function workingSteps(lane: Lane): WorkerSteps {
  const { mode, stage, timeline } = lane
  const tools = toolsOf(lane)
  const used = Object.keys(tools).length > 0
  const tool = latestTool(timeline)
  switch (mode) {
    case 'explore': case 'explain': {
      const words = mode === 'explain'
        ? { answer: 'Write the explanation', both: 'Think it through and write the explanation', thinking: 'Thinking it through.', writing: 'Writing the explanation.' }
        : { answer: 'Write its answer', both: 'Think it through and write its answer', thinking: 'Thinking the question through.', writing: 'Writing its answer.' }
      if (used) return freeSteps(lane, words.answer)
      // Only live work says whether it thinks or writes (`stage`): paused, the two are one step.
      if (lane.status !== 'running') return { steps: [{ title: words.both, kind: 'now' }], now: words.thinking }
      const writing = stage === 'writing'
      return { steps: stepsAt([{ title: 'Think it through' }, { title: words.answer, doing: UNSETTLED }], writing ? 1 : 0), now: writing ? words.writing : words.thinking }
    }
    case 'check': return freeSteps(lane, 'Answer, with the exact place')
    case 'web_research': return freeSteps(lane, 'Answer, with links to the pages it opened', { web: 'Search' })
    case 'document': {
      const notice = latestNotice(timeline), compiling = notice === 'compile' || notice === 'repair'
      return { steps: stepsAt([{ title: 'Write it' }, { title: 'Save it in your folder' }], compiling ? 1 : 0),
        now: notice === 'compile' ? 'Compiling the document before it is saved.' : notice === 'repair' ? 'Repairing the document before it is saved.'
          : stage === 'writing' ? 'Writing the document.' : stage === 'thinking' ? 'Thinking the document through.'
          : tool ? WORK[kindOf(tool.name)].now : 'Working on the document.' }
    }
    case 'tikz': {
      const notice = latestNotice(timeline), compiling = notice === 'compile' || notice === 'repair'
      return { steps: stepsAt([{ title: 'Draw it' }, { title: 'Compile it' }], compiling ? 1 : 0),
        now: notice === 'compile' ? 'Compiling the figure.' : notice === 'repair' ? 'Repairing the figure so that it compiles.'
          : stage === 'writing' ? 'Writing the figure in TikZ.' : stage === 'thinking' ? 'Thinking the figure through.'
          : tool ? WORK[kindOf(tool.name)].now : 'Working on the figure.' }
    }
    case 'revise': case 'notes': {
      const changed = 'edit_document' in tools || 'write_document' in tools
      const repairing = latestNotice(timeline) === 'repair'
      const at = repairing || (changed && tool?.name === 'check_document') ? 2 : changed ? 1 : 0
      // How a file is checked depends on its kind (a compilation, the syntax of a program, nothing for notes), which is
      // not known here: the check is listed once it began.
      return { steps: stepsAt([{ title: 'Read the file' }, { title: 'Change it' }, ...(at === 2 || 'check_document' in tools ? [{ title: 'Check it' }] : [])], at),
        now: repairing ? 'Fixing what the changes broke.' : ['Reading the file.', 'Changing the file.', 'Checking the changed file.'][at] }
    }
    case 'python_lab': {
      const at = !('execute_python' in tools) ? 0 : tool?.name === 'execute_python' && !tool.returned ? 1 : 2
      return { steps: stepsAt([{ title: 'Write the code' }, { title: 'Run it' }, { title: 'Read the results' }], at),
        now: ['Writing the code.', 'Running the calculation in the sandbox.', 'Reading the results.'][at] }
    }
    case 'sanity_check': {
      const at = 'execute_python' in tools ? 1 : 0
      return { steps: stepsAt([{ title: 'Write the claim as a test' }, { title: 'Try examples' }], at), now: ['Writing the claim as a test.', 'Trying examples.'][at] }
    }
    // A job's worker whose job is not in the lists yet.
    default: return used ? freeSteps(lane, 'Write its result') : { free: true, steps: [], now: 'Starting work.' }
  }
}

/** The closing sentence of a calculation that explained its results but not all it was asked (workers.py). */
const OPEN_PROBLEM = 'The problem it reported is still open.'

/** How finished work ended, with the lines its saved files prove. */
function finishedSteps(lane: Lane): WorkerSteps {
  const { mode, outputs } = lane
  const { steps, free } = workingSteps(lane)
  // A kind of tool work the worker never announced is not listed: each step shown was reached.
  const done: Step[] = steps.map((step) => ({ title: step.title, line: step.line, kind: 'done' }))
  const file = outputs?.document ? fileName(outputs.document) : ''
  const lines = (...values: (string | undefined)[]) => done.map((step, i) => ({ ...step, line: values[i] || step.line }))
  switch (mode) {
    case 'explain': return { steps: done, free, now: 'The explanation is ready.' }
    case 'document': return file ? { steps: lines(undefined, file), now: `Saved in your folder: ${file}` }
      // The file was wanted under a condition that is not met: its closing sentence says so.
      : lane.outcome ? { steps: [{ title: 'Write it', line: 'Not needed', kind: 'skipped' }], now: lane.outcome }
      : { steps: done, now: 'The document is finished.' }
    case 'tikz': return outputs?.pdf ? { steps: lines(undefined, 'Compiled'), now: 'Drawn and compiled.' }
      : { steps: [done[0], { title: 'Compile it', line: 'No PDF was saved', kind: 'skipped' }], now: 'The figure is drawn. No PDF was saved.' }
    case 'revise': case 'notes': {
      if (file && outputs?.reverted) return { steps: lines(file, 'Reverted').slice(0, 2), now: `The changes to ${file} were reverted: it is back to your version.` }
      if (!file || !(outputs?.revision || outputs?.notes)) return { steps: [done[0], { title: 'Change it', line: 'No change was saved', kind: 'skipped' }], now: (!outputs && lane.outcome) || 'No change was made to the file.' }
      const changed = outputs.added === undefined && outputs.removed === undefined ? undefined
        : `+${outputs.added || 0} −${outputs.removed || 0} lines`
      const read = lines(file, changed).slice(0, 2)
      return { steps: outputs.pdf ? [...read, { title: 'Compile it', line: 'Compiled', kind: 'done' }] : read,
        now: `${file} is changed.${outputs.partly_reverted ? ' Part of it was put back since.' : outputs.pdf ? ' It compiles.' : ''}` }
    }
    case 'python_lab': case 'sanity_check': {
      const lab = mode === 'python_lab'
      // An older record does not say which tools it used: nothing is said of its runs.
      if (!lane.tools && !('execute_python' in toolsOf(lane))) return { steps: [], now: lab ? 'The answer is ready.' : 'The test is finished.' }
      if (!('execute_python' in toolsOf(lane))) return { steps: [{ title: lab ? 'Run it' : 'Try examples', line: 'No code was run', kind: 'skipped' }], now: 'It answered without running any code.' }
      const ran = lines(undefined, lane.tools?.execute_python ? plural(lane.tools.execute_python, 'run') : undefined)
      if (lab && lane.partial && lane.outcome !== OPEN_PROBLEM) return { steps: [...ran.slice(0, 2), { title: 'Read the results', line: 'Not finished', kind: 'skipped' }],
        now: 'The calculation ran and its results are saved. Their explanation is not finished.' }
      return { steps: ran, now: lab ? 'The results are ready.' : 'The test is finished.' }
    }
    case 'explore': case 'check': case 'web_research': return { steps: done, free, now: 'The answer is ready.' }
    default: return { steps: done, free, now: 'Its work is finished.' }
  }
}

/** The Python sandbox could not start: the worker never began (workers.py raises it before the first model call). */
export const sandboxFailed = ({ error, status }: Pick<Agent, 'status'> & { error?: Agent['error'] }) => status === 'failed' && error?.code === 'sandbox_unavailable'

/** Whether the worker's run was paused, stopped or left waiting before it began: it reached none of its steps. */
export const neverBegan = ({ run }: { run?: Agent['run'] }) => run?.started === false

/** The steps of a worker without a job page, from its record. Work that has not started has all its steps to come. */
export function laneSteps(lane: Lane): WorkerSteps {
  if (sandboxFailed(lane)) return { steps: [{ title: 'Start the sandbox', kind: 'failed' }, { title: 'Write the code', kind: 'next' }, { title: 'Run it', kind: 'next' },
    ...(lane.mode === 'python_lab' ? [{ title: 'Read the results', kind: 'next' as const }] : [])], now: 'The Python sandbox could not start, so nothing was computed.' }
  if (lane.status === 'finished') return finishedSteps(lane)
  const working = workingSteps(lane)
  // Resumed, or waiting for a file, it keeps what it had done.
  if (lane.status === 'waiting' && lane.run?.started) return { ...working, now: 'Waiting to continue.' }
  if (lane.status === 'waiting' || lane.status === 'scheduled' || neverBegan(lane)) return {
    ...working, steps: working.steps.map((step) => ({ ...step, kind: 'next' })), now: lane.status === 'scheduled' ? 'Scheduled: it has not started.' : 'Waiting to start.',
  }
  return lane.status === 'failed' ? { ...working, steps: working.steps.map((step) => step.kind === 'now' ? { ...step, kind: 'failed' } : step) } : working
}
