// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { SourceLink, sourceLink } from './Markdown'
import { CopyButton } from './common'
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

function FindingRow({ finding, first }: { finding: Finding; first: boolean }) {
  const { title, location, impact, citation, correction, severity } = finding
  const token = citation && sourceLink(citation)
  return <details className="code-finding" open={first}>
    <summary><span className={'code-rank ' + severity}>{severity}</span><strong>{codeSpans(title)}</strong></summary>
    {location && (token ? <SourceLink token={token} label={location} /> : <code>{location}</code>)}
    <p>{codeSpans(impact)}</p>
    <p><b>Suggested fix</b> {codeSpans(correction)}</p>
  </details>
}

export function Findings({ findings, title = 'Review' }: { findings: Finding[]; title?: string }) {
  const ordered = severities.flatMap(s => findings.filter(f => f.severity === s))
  return <section className="code-card" aria-label={title}>
    <header><strong>{title}</strong><span>{ordered.length ? ordered.length + (ordered.length === 1 ? ' finding' : ' findings')
      : 'No findings reported'}</span></header>
    {ordered.map((row, i) => <FindingRow key={i} finding={row} first={!i} />)}
  </section>
}

export function CodeCard({ event, live = false, replied = false }: { event: Presentation; live?: boolean; replied?: boolean }) {
  if (event.kind === 'report_code_findings')
    return <Findings findings={event.findings} title={event.independent ? 'Independent review' : 'Review'} />
  if (event.kind === 'present_plan') return <details open className="code-card">
    <summary><strong>{codeSpans(event.title)}</strong><span>Proposed plan</span></summary>
    <ol>{event.steps.map((step, i) => <li key={i}>{codeSpans(step)}</li>)}</ol>
    <footer>
      {event.validation && <div><b>How to verify</b> {codeSpans(event.validation)}</div>}
      <div className="code-reuse">
        <CopyButton label="Copy plan" text={() => [event.title, ...event.steps.map((s, i) => (i + 1) + '. ' + s),
          event.validation && 'How to verify\n' + event.validation].filter(Boolean).join('\n')} />
      </div>
    </footer>
  </details>
  const count = event.steps.filter(s => s.status === 'completed').length
  const active = live && event.steps.find(s => s.status === 'in_progress')
  const saved = !live && count !== event.steps.length
  return <details className="code-card code-progress" open={live && count !== event.steps.length}>
    <summary><strong>{saved ? 'Last progress update' : 'Assistant progress'}</strong>
      <span aria-live="polite">{saved && replied && 'Reply sent · '}{count} of {event.steps.length} steps</span></summary>
    <progress max={event.steps.length} value={count} aria-label="Assistant progress" />
    <ul>{event.steps.map((row, i) => <li key={i} className={saved && row.status === 'in_progress' ? 'previous' : row.status} aria-current={row === active ? 'step' : undefined}>
      <span aria-label={saved && row.status === 'in_progress' ? 'Last reported step' : row.status.replace('_', ' ')} role="img">{row.status === 'completed' ? '✓' : row === active ? '◉' : '○'}</span>
      <div>{codeSpans(row.step)}</div></li>)}</ul>
  </details>
}
