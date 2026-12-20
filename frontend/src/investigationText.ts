// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Saved chats carry an immutable, controller-written report. Read its structural markers
// while preserving the recorded mathematical qualifications.
import type { RouteMode } from './api'

const digestLine = /^SHA-256 [0-9a-f]{64}$/m
const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
const recordId = '([A-Z])-(' + uuid + '|exp-\\d{8}-\\d{6}-[a-z0-9]+)(?:\\.\\d+)?'
const currentId = new RegExp(' \\| entry id \\(for read_index only\\): ' + recordId + '$')
const legacyId = new RegExp('^' + recordId + ' \\| ')
const jobEnd = new RegExp(' · job (' + uuid + ')$')
const reportTask = /^- \*\*(t[1-9][0-9]*) · (explore|check|literature|prove|quick_review) · ([a-z_]+)\*\* — (.*)$/
export type Finding = { kind: string; job: string; label: string; qualifiers: string[]; summary: string }
export type ReportStep = { id: string; mode: RouteMode; state: string; objective: string; claim: string; job: string; evidence: Finding[]; notes: string[]; excerpt: string }

function finding(line: string): Finding | null {
  // project_index.line now starts with the record type and ends with the ID.
  const tail = currentId.exec(line)
  const id = tail || legacyId.exec(line)
  if (!id) return null
  const [, kind, job] = id
  const body = tail ? line.slice(0, tail.index) : line.slice(id[0].length)
  const parts = /^([^|]+) \| (?:Task|Recorded task|Recorded request): (.*)$/.exec(body)
  if (!parts) return null
  const [, qualification, content] = parts
  const [label, ...qualifiers] = qualification.split(' · ').slice(tail ? 1 : 0)
  if (!label) return null
  // A proof or review task and its assessment share an unescaped separator, which
  // can also occur in formulas. Preserve the complete record together.
  if (kind === 'P' || kind === 'R') return { kind, job, label, qualifiers, summary: content }
  const separator = content.lastIndexOf(' | ')
  const last = separator < 0 ? '' : content.slice(separator + 3)
  // 'Recorded request: … | Model brief: …' carries the brief, not a summary, in its last part.
  return { kind, job, label, qualifiers, summary: last.startsWith('Model brief: ') ? '' : last }
}

// Older drafts include a controller footer. It can predate the latest review.
// Keep related verdicts that older reports do not list separately.
export function answerProse(text: string | undefined, targetLogged: boolean, reviewedVariants: { statement: string }[] = []) {
  const prose = (text || '').trim().replace(/^#{1,2}\s+(?:Research answer|Working answer|Answer)\s*\n+/i, '')
    .replace(/\s*\(`exact_target_review: true`\)/g, '')
  const records = '\n\n**Saved Proof records**\n\n'
  const disclaimer = 'Model review does not certify a formal proof.'
  const start = prose.lastIndexOf(records)
  if (start < 0 || !prose.endsWith('\n\n' + disclaimer)) return prose
  const body = prose.slice(0, start)
  const footer = prose.slice(start + records.length).replace(/^Research question — /, 'Proposed statement — ')
  const target = /^Proposed statement — [^\n]+\.\n\n/.exec(footer)
  if (!targetLogged || !target) return body + records + footer
  const related = footer.slice(target[0].length)
  if (related === disclaimer) return body
  // A resumed plan may pair an old draft with newer, separately displayed reviews.
  // Drop the legacy block only if every statement it lists has its own review.
  const [prefix, ...cases] = related.slice(0, -disclaimer.length).split(
    /\*\*Model-reviewed (?:proof|refutation) of the related statement\*\*\n\n(?:\*Statement examined and refuted\*\n\n)?/)
  const shown = new Set(reviewedVariants.map(v => v.statement))
  return !prefix && cases.length && cases.every(text => shown.has(text.trim())) ? body : body + records + related
}

// Only the logged conclusion can attribute a proof or refutation to the proposed statement.
export function readInvestigationReport(content: string) {
  const head = '## Investigation report'
  if (!content.startsWith(head + '\n')) return null
  const sections = new Map<string, string>()
  const names = /\n### (Research answer|Original request|Selected question|Confirmed statement|Proposed statement|(?:Corrected|Related) statement v\d+|Related statements|Model-declared variants|Work and evidence|Status of the (?:confirmed|proposed) target|Status of (?:corrected|related) statement v\d+)\n/g
  // The answer and request can quote an entire earlier report. The controller
  // appends the current proposal, then its variants, work and verdicts.
  const headings = [...content.matchAll(names)]
  const titles = headings.map(m => m[1])
  const evidence = titles.lastIndexOf('Work and evidence')
  const proposal = evidence < 0 ? -1 : Math.max(
    titles.lastIndexOf('Proposed statement', evidence), titles.lastIndexOf('Confirmed statement', evidence))
  const intro = ['reason', 'Selected question', 'Research answer', 'Original request']
  let start = head.length, section = 'reason'
  for (const [i, m] of headings.entries()) {
    const name = m[1]
    if (i < proposal && intro.indexOf(name) <= intro.indexOf(section)) continue
    if (name === 'Selected question' && section !== 'reason') continue
    if (name.startsWith('Status of ') && i <= evidence) continue
    if ((name.startsWith('Corrected statement ') || name.startsWith('Related statement ')) &&
      (proposal < 0 || i <= proposal || i >= evidence)) continue
    sections.set(section, content.slice(start, m.index).trim())
    section = name; start = m.index + m[0].length
  }
  sections.set(section, content.slice(start).trim())
  const work: ReportStep[] = []
  for (const line of (sections.get('Work and evidence') || '').split('\n')) {
    const match = reportTask.exec(line)
    if (match) {
      const state = match[3], mode = match[2] as RouteMode
      let objective = match[4]
      const native = / · (?:Worker status: [\w -]+ \(supporting finding unavailable\)|native status [\w-]+ \(index evidence unavailable\))$/.exec(objective)
      if (native) objective = objective.slice(0, native.index)
      const job = jobEnd.exec(objective)
      if (job) objective = objective.slice(0, job.index)
      const claim = / · claim (target|variant|v\d+)$/.exec(objective)
      if (claim) objective = objective.slice(0, claim.index)
      work.push({ id: match[1], mode, state, objective, job: job?.[1] || '', claim: claim?.[1] || '', evidence: [],
        notes: native ? ['The supporting record is unavailable.'] : [], excerpt: '' })
    } else if (line.trim()) {
      const last = work.at(-1)
      if (!last) return null
      const text = line.trim()
      const entry = finding(text)
      // A report saved before objectives were written on one line: the job and claim markers end a
      // later line, and the lines in between belong to the objective.
      const tail = !last.job && !last.evidence.length && !last.excerpt && !entry && jobEnd.exec(text)
      if (tail) {
        let rest = text.slice(0, tail.index)
        const claim = / · claim (target|variant|v\d+)$/.exec(rest)
        if (claim) { rest = rest.slice(0, claim.index); last.claim = claim[1] }
        last.objective = [last.objective, ...last.notes, rest].join(' ')
        last.notes = []; last.job = tail[1]
      }
      else if (entry) last.evidence.push(entry)
      else if (text.startsWith('Model-written lead (excerpt): ')) last.excerpt = text.slice('Model-written lead (excerpt): '.length)
      else last.notes.push(text)
    }
  }
  const statement = (sections.get('Proposed statement') || sections.get('Confirmed statement') || '').replace(digestLine, '').trim()
  const verdict = sections.get('Status of the proposed target') || sections.get('Status of the confirmed target') || ''
  // A separate statement, digest and review for each correction or related claim.
  function statements(kind: 'Corrected' | 'Related') {
    const prefix = kind + ' statement '
    return [...sections].filter(([name]) => name.startsWith(prefix)).map(([name, text]) => {
      const id = name.slice(prefix.length)
      const status = sections.get('Status of ' + kind.toLowerCase() + ' statement ' + id) || ''
      const digest = digestLine.exec(text)
      // The verdict repeats the Proof entry from the step that examined this claim.
      const step = work.find(step => step.mode === 'prove' && step.claim === id)
      const reviewed = digest && step ? reviews(status).filter(review =>
        step.job === review.job && step.evidence.some(entry =>
          entry.kind === 'P' && entry.job === review.job && entry.label === review.label)) : []
      return { id, statement: (digest ? text.slice(0, digest.index) : text).trim(),
        note: digest ? text.slice(digest.index + digest[0].length).trim() : '', reviewed, missingReview: noReview(status) }
    })
  }
  // Older reports grouped all related statements in one block.
  const variants = (sections.get('Related statements') || sections.get('Model-declared variants') || '').replace(/^\*\*v(\d+)\*\* \((.*?)\) · [0-9a-f]{64}$/gm, '**Related statement $1** ($2)\n')
  return { statement, selected: sections.get('Selected question') || '', synthesis: sections.get('Research answer') || '',
    reason: sections.get('reason') || '', work, reviewed: reviews(verdict), variants,
    corrected: statements('Corrected'), related: statements('Related'),
    missingReview: noReview(verdict), original: sections.get('Original request') || '' }
}

function reviews(status: string) {
  return status.split('\n').filter(line => line.startsWith('• ')).map(line => finding(line.slice(2)))
    .filter((entry): entry is Finding => entry?.kind === 'P' && ['model-reviewed proof', 'model-reviewed refutation'].includes(entry.label))
}

function noReview(status: string) {
  return /^No (?:indexed )?model-reviewed proof/.test(status)
}
