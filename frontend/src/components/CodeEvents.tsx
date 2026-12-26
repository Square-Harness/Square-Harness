// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { Step } from '../workerSteps'
import { CopyButton, leaveOpen, wasOpen } from './common'
import { Literal, SourceLink, sourceLink } from './Markdown'
import { StepList, stepSquare } from './SkillTab'
import { Square, type Variant } from './Square'
import './CodeEvents.css'

const severities = ['high', 'medium', 'low'] as const
type Finding = {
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

const RANKS: Record<Finding['severity'], string> = { high: 'High', medium: 'Medium', low: 'Low' }

/** A finding under its number, in the red pen for a serious one: "correct 2" is enough to answer it. */
function FindingRow({ finding, number, name }: { finding: Finding; number: number; name?: string }) {
  const { title, location, impact, citation, correction, severity } = finding
  const token = citation && sourceLink(citation)
  return <details className="code-finding" open={wasOpen(name) ?? number === 1} onToggle={(event) => leaveOpen(name, event.currentTarget.open)}>
    <summary><span className={'code-tile code-' + severity}>{number}</span><strong><Literal>{title}</Literal></strong><span className="code-note">{RANKS[severity]}</span></summary>
    {location && (token ? <SourceLink token={token} label={location} /> : <code>{location}</code>)}
    <p><Literal>{impact}</Literal></p>
    <p><b>Suggested fix</b> <Literal>{correction}</Literal></p>
  </details>
}

function Findings({ findings, title = 'Review', name }: { findings: Finding[]; title?: string; name?: string }) {
  const ordered = severities.flatMap(s => findings.filter(f => f.severity === s))
  return <section className="code-card" aria-label={title}>
    <header><strong>{title}</strong><span className="code-note">{ordered.length ? ordered.length + (ordered.length === 1 ? ' finding' : ' findings')
      : 'No findings reported'}</span></header>
    {ordered.map((row, i) => <FindingRow key={i} finding={row} number={i + 1} name={name && name + ':' + i} />)}
  </section>
}

const KINDS: Record<Progress['status'], Step['kind']> = { completed: 'done', in_progress: 'now', pending: 'next' }
/** The Assistant's own list, in the three lists of a worker's page. What it did not tick by the end is left open: the
 * work may have gone further than its ticks. */
const LISTS: Record<'live' | 'saved', [string, Step['kind'][]][]> = {
  live: [['Done', ['done']], ['Now', ['now']], ['Still to do', ['next']]],
  saved: [['Done', ['done']], ['Left open', ['now', 'next']]],
}

function ProgressCard({ rows, live, open }: { rows: Progress[]; live: boolean; open: boolean }) {
  const steps = rows.map((row): Step => ({ title: <Literal>{row.step}</Literal>, kind: KINDS[row.status] }))
  const left = steps.filter(step => step.kind !== 'done')
  const at: Variant = live ? 'running' : 'partial'
  return <details className="code-card" open={open && left.length > 0}>
    <summary><Square variant={left.length ? at : 'complete'} /><span className="code-steps"><strong>The Assistant’s steps</strong>
      <span className="code-squares" aria-hidden="true">{steps.map((step, i) => <Square key={i} variant={stepSquare(step, at)} size={11} />)}</span>
      <span className="code-note" aria-live="polite">{steps.length - left.length} of {steps.length} done</span>
      {!live && left.length > 0 && <span className="code-note code-left">{left.length === 1 ? <>Left open: {left[0].title}</> : left.length + ' left open'}</span>}</span></summary>
    <div className="code-lists">{LISTS[live ? 'live' : 'saved'].map(([label, kinds]) => [label, steps.filter(step => kinds.includes(step.kind))] as const)
      .filter(([, list]) => list.length).map(([label, list]) => <div key={label} className="sk-group">
        <p className="sk-label"><span>{label}</span></p><StepList steps={list} at={at} /></div>)}</div>
  </details>
}

/** `name`: what the reader opened in it is so again (`wasOpen`). Of a list of steps: `live`, its reply is being written;
 * `open`, it shows what is left without a click. */
export function CodeCard({ event, name, live = false, open = false }: { event: Presentation; name?: string; live?: boolean; open?: boolean }) {
  if (event.kind === 'report_code_findings')
    return <Findings findings={event.findings} title={event.independent ? 'Second reading' : 'Review'} name={name} />
  if (event.kind === 'update_plan') return <ProgressCard rows={event.steps} live={live} open={open} />
  return <details open={wasOpen(name) ?? true} onToggle={(event) => leaveOpen(name, event.currentTarget.open)} className="code-card">
    <summary><Square variant="ready" /><strong><Literal>{event.title}</Literal></strong><span className="code-note">Proposed plan</span></summary>
    <ol className="code-plan">{event.steps.map((step, i) => <li key={i}><span className="code-tile">{i + 1}</span><span><Literal>{step}</Literal></span></li>)}</ol>
    <footer>
      {event.validation && <p><b>How to verify</b> <Literal>{event.validation}</Literal></p>}
      <CopyButton label="Copy plan" text={() => [event.title, ...event.steps.map((s, i) => (i + 1) + '. ' + s),
        event.validation && 'How to verify\n' + event.validation].filter(Boolean).join('\n')} />
    </footer>
  </details>
}
