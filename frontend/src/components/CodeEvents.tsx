// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { Step } from '../workerSteps'
import { CopyButton } from './common'
import { SourceLink, sourceLink } from './Markdown'
import { StepList, stepSquare } from './SkillTab'
import { Square, type Variant } from './Square'
import './CodeEvents.css'

const severities = ['high', 'medium', 'low'] as const
export type Finding = {
  severity: typeof severities[number]; title: string; impact: string; correction: string
  location?: string; citation?: string
}
type Progress = { step: string; status: 'pending' | 'in_progress' | 'completed' }
type Presentation =
  | { kind: 'update_plan'; steps: Progress[] }
  | { kind: 'present_plan'; title: string; steps: string[]; validation?: string }
  | { kind: 'report_code_findings'; findings: Finding[]; independent?: boolean }

// Saved data is display-only, including model claims about progress. Never read a
// card from prose, raw tool arguments, a shell command or a failed tool result.
export function presentation(value: unknown): Presentation | undefined {
  if (!value || typeof value !== 'object') return
  const data = value as Presentation
  const text = (v: unknown) => typeof v === 'string'
  switch (data.kind) {
    case 'update_plan':
      if (Array.isArray(data.steps) && data.steps.length && data.steps.every(row => text(row?.step)
        && ['pending', 'in_progress', 'completed'].includes(row.status))) return data
      break
    case 'present_plan':
      if (text(data.title) && Array.isArray(data.steps) && data.steps.length && data.steps.every(text)
        && (data.validation === undefined || text(data.validation))) return data
      break
    case 'report_code_findings':
      if (Array.isArray(data.findings) && data.findings.every(f => severities.includes(f?.severity)
        && text(f.title) && text(f.impact) && text(f.correction) && (f.location === undefined || text(f.location))
        && (f.citation === undefined || text(f.citation)))) return data
  }
}

// Allow inline code without enabling links, images or markup from a finding.
function codeSpans(text: string) {
  return text.split(/(`[^`\n]+`)/).map((part, i) => i % 2 ? <code key={i}>{part.slice(1, -1)}</code> : part)
}

const RANKS: Record<Finding['severity'], { variant: Variant; word: string }> = {
  high: { variant: 'gap', word: 'High' }, medium: { variant: 'limited', word: 'Medium' }, low: { variant: 'uncertain', word: 'Low' },
}

function FindingRow({ finding, first }: { finding: Finding; first: boolean }) {
  const { title, location, impact, citation, correction, severity } = finding
  const token = citation && sourceLink(citation)
  return <details className="code-finding" open={first}>
    <summary><Square variant={RANKS[severity].variant} size={12} /><strong>{codeSpans(title)}</strong><span className="code-note">{RANKS[severity].word}</span></summary>
    {location && (token ? <SourceLink token={token} label={location} /> : <code>{location}</code>)}
    <p>{codeSpans(impact)}</p>
    <p><b>Suggested fix</b> {codeSpans(correction)}</p>
  </details>
}

export function Findings({ findings, title = 'Review' }: { findings: Finding[]; title?: string }) {
  const ordered = severities.flatMap(s => findings.filter(f => f.severity === s))
  return <section className="code-card" aria-label={title}>
    <header><strong>{title}</strong><span className="code-note">{ordered.length ? ordered.length + (ordered.length === 1 ? ' finding' : ' findings')
      : 'No findings reported'}</span></header>
    {ordered.map((row, i) => <FindingRow key={i} finding={row} first={!i} />)}
  </section>
}

const KINDS: Record<Progress['status'], Step['kind']> = { completed: 'done', in_progress: 'now', pending: 'next' }
/** The Assistant's own list, in the three lists of a worker's page. One it left unfinished says what it last reported:
 * the work may have gone further than its ticks. */
const LISTS: Record<'live' | 'saved', [Step['kind'], string][]> = {
  live: [['done', 'Done'], ['now', 'Now'], ['next', 'Still to do']],
  saved: [['done', 'Done'], ['now', 'Under way at the last update'], ['next', 'Not ticked']],
}

function ProgressCard({ rows, live, replied }: { rows: Progress[]; live: boolean; replied: boolean }) {
  const steps = rows.map((row): Step => ({ title: codeSpans(row.step), kind: KINDS[row.status] }))
  const done = steps.filter(step => step.kind === 'done').length
  const open = done !== steps.length
  const at: Variant = live ? 'running' : 'partial'
  return <details className="code-card" open={live && open}>
    <summary><Square variant={open ? at : 'complete'} /><strong>The Assistant’s steps</strong>
      <span className="code-squares" aria-hidden="true">{steps.map((step, i) => <Square key={i} variant={stepSquare(step, at)} size={11} />)}</span>
      <span className="code-note" aria-live="polite">{done} of {steps.length} {live || !open ? 'done' : replied ? 'ticked when it replied' : 'ticked at the last update'}</span></summary>
    <div className="code-lists">{LISTS[live ? 'live' : 'saved'].map(([kind, label]) => [label, steps.filter(step => step.kind === kind)] as const)
      .filter(([, list]) => list.length).map(([label, list]) => <div key={label} className="sk-group">
        <p className="sk-label"><span>{label}</span></p><StepList steps={list} at={at} /></div>)}</div>
  </details>
}

export function CodeCard({ event, live = false, replied = false }: { event: Presentation; live?: boolean; replied?: boolean }) {
  if (event.kind === 'report_code_findings')
    return <Findings findings={event.findings} title={event.independent ? 'Independent review' : 'Review'} />
  if (event.kind === 'update_plan') return <ProgressCard rows={event.steps} live={live} replied={replied} />
  return <details open className="code-card">
    <summary><Square variant="ready" /><strong>{codeSpans(event.title)}</strong><span className="code-note">Proposed plan</span></summary>
    <ol className="code-plan">{event.steps.map((step, i) => <li key={i}><span>{codeSpans(step)}</span></li>)}</ol>
    <footer>
      {event.validation && <p><b>How to verify</b> {codeSpans(event.validation)}</p>}
      <CopyButton label="Copy plan" text={() => [event.title, ...event.steps.map((s, i) => (i + 1) + '. ' + s),
        event.validation && 'How to verify\n' + event.validation].filter(Boolean).join('\n')} />
    </footer>
  </details>
}
