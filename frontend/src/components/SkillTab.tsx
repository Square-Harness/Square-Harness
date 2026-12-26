// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useState, type ReactNode } from 'react'
import { duration, elapsed } from '../format'
import { workerName } from '../modeCalls'
import { guideOf } from '../workerGuide'
import { stepGroups, type RunState, type Step } from '../workerSteps'
import { Collapse } from './common'
import { SkillCover } from './SkillCover'
import { Square, type Variant } from './Square'
import './SkillTab.css'

/**
 * One layout for every worker's page, in a notebook tab or on its own page. The head says who works (its cover, its
 * name, what it does), its state with the working time and the actions of that state, and one sentence: what it is
 * doing now or, once it has ended, how it ended and what that is worth (`limit`). Below it the views, always in this
 * order, each shown only when it has something: Result, Attempts (a proof's), Plan (an investigation's), Sources,
 * Details. Models, tokens, files and records are in Details only. The page opens on Result (WorkerResult).
 */
export const VIEWS = ['result', 'attempts', 'plan', 'sources', 'details'] as const
export type ViewId = typeof VIEWS[number]
const NAMES: Record<ViewId, string> = { result: 'Result', attempts: 'Attempts', plan: 'Plan', sources: 'Sources', details: 'Details' }

/** A view's content, or null when it has nothing (the view is then not offered). */
export type SkillViews = Partial<Record<ViewId, { count?: number; content: ReactNode } | null>>

/** The view an address names: one of the five, or a section of the earlier pages (`legacy` maps it to its view). */
export function viewOf(tab: string | null, legacy: Record<string, ViewId>): ViewId {
  if (!tab) return 'result'
  return (VIEWS as readonly string[]).includes(tab) ? tab as ViewId : legacy[tab] || 'result'
}

/** `word`: the state in a word or two (Working, Paused, Done, Stopped). `now`: the sentence under it. `notes`: what
 * needs the reader (a question, an error), under the sentence. */
export function SkillTab({ mode, description = guideOf(mode)?.does, variant, word, seconds, action, now, limit, notes, views, view, onView }: {
  description?: string
  mode: string; variant: Variant; word: string; seconds?: number; action?: ReactNode; now?: ReactNode; limit?: ReactNode
  notes?: ReactNode; views: SkillViews; view: ViewId; onView: (view: ViewId) => void
}) {
  const offered = VIEWS.filter((id) => id === 'result' || views[id])
  const shown = offered.includes(view) ? view : 'result'
  // A view stays as it was once seen (its scroll, its opened rows, its loaded text): changing view is immediate.
  const [seen, setSeen] = useState<ViewId[]>([shown])
  useEffect(() => { if (!seen.includes(shown)) setSeen([...seen, shown]) }, [shown, seen])
  return <div className="sk">
    <header className="sk-head">
      <div className="sk-who">
        <SkillCover mode={mode} />
        <div><h2>{workerName(mode)}</h2>{description && <p>{description}</p>}</div>
      </div>
      <div className="sk-state">
        <Square variant={variant} size={14} />
        <strong>{word}</strong>
        {/* To the second while it works, so that it is seen to go on; to the minute once it has ended. */}
        <span className="sk-time">{seconds !== undefined && seconds >= 1 ? (variant === 'running' ? duration : elapsed)(seconds) : ''}</span>
        <span className="sk-actions">{action}</span>
      </div>
      {now && <p className="sk-now" role="status">{now}</p>}
      {limit && <p className="sk-limit">{limit}</p>}
      {notes}
    </header>
    {offered.length > 1 && <div className="sk-views" role="group" aria-label="Views">
      {offered.map((id) => <button key={id} type="button" className="sk-view" aria-pressed={id === shown} onClick={() => onView(id)}>
        {NAMES[id]}{views[id]?.count ? <span className="sk-count">{views[id]!.count}</span> : null}
      </button>)}
    </div>}
    {[...new Set([...seen, shown])].filter((id) => offered.includes(id)).map((id) =>
      <div key={id} className="sk-pane" hidden={id !== shown}>{views[id]?.content}</div>)}
  </div>
}

/** What the reader still has to look at or decide, first on the page of a worker that has ended. */
function LeftForYou({ items }: { items?: ReactNode[] }) {
  if (!items?.length) return null
  return <div className="sk-left"><p className="sk-label"><span>Left for you</span></p><ul>{items.map((item, i) => <li key={i}>{item}</li>)}</ul></div>
}

/** The rows of a list of steps, each with its square and its line. */
export function StepList({ steps, at }: { steps: Step[]; at?: Variant }) {
  return <div className="sk-steps">{steps.map((step, i) => <StepRow key={i} kind={step.kind} title={step.title} line={step.line} variant={stepSquare(step, at)} />)}</div>
}

/** A step's square. `at`: the square of the step the work stands at, when it is not running (paused, waiting, stopped). */
export const stepSquare = (step: Step, at: Variant = 'running'): Variant =>
  step.kind === 'done' ? (step.gap ? 'gap' : 'complete') : step.kind === 'now' ? at
    : step.kind === 'failed' ? 'error' : step.kind === 'skipped' ? 'spent' : 'ready'

/** Result, the same for every worker. At work, paused or cut short: the steps in three lists (done, now, still to do),
 * then what the worker has saved so far (`saved`, never text still being written), or `quiet`, one line saying when the
 * result will appear. Ended: what is left for the reader, the result (`children`), and the steps folded under it.
 * `waiting`: its turn has not come, so no step is under way. */
export function WorkerResult({ state, waiting = false, steps, saved, quiet, left, children }: {
  state: RunState; waiting?: boolean; steps: Step[]; saved?: { label: string; content: ReactNode; long?: boolean } | null; quiet?: string; left?: ReactNode[]; children?: ReactNode
}) {
  if (state === 'done') return <>
    <LeftForYou items={left} />
    <div className="sk-result">{children}</div>
    {steps.length > 0 && <Collapse summary="How it went, step by step"><StepList steps={steps} /></Collapse>}
  </>
  const at = waiting ? 'waiting' : state === 'working' ? 'running' : state === 'paused' ? 'paused' : 'spent'
  return <>
    <LeftForYou items={left} />
    {stepGroups(steps, state, waiting).map(({ label, rows }) => <div key={label} className="sk-group">
      <p className="sk-label"><span>{label}</span></p><StepList steps={rows} at={at} /></div>)}
    {saved ? <div className="sk-group"><p className="sk-label"><span>{saved.label}</span></p>
      <div className="sk-sofar">{saved.long ? <Clipped>{saved.content}</Clipped> : saved.content}</div></div>
      : quiet && (state === 'working' || state === 'paused') ? <p className="sk-quiet">{quiet}</p> : null}
    {children}
  </>
}

/** A long saved text, its first lines until asked for all of it. */
function Clipped({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return <><div className={open ? undefined : 'sk-clip'}>{children}</div>
    <button type="button" className="link-btn sk-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show all of it'}</button></>
}

/** A step or an attempt: its square, its title and what happened, its time; opened, what it holds. */
export function StepRow({ kind, variant, title, line, time, children, open: initial = false }: {
  kind?: Step['kind']; variant: Variant; title: ReactNode; line?: ReactNode; time?: string; children?: ReactNode; open?: boolean
}) {
  const [open, setOpen] = useState(initial)
  return <div className={'sk-step' + (open ? ' sk-step-open' : '') + (kind === 'now' ? ' sk-step-now' : kind === 'next' ? ' sk-step-next' : '')}>
    <button type="button" className="sk-step-head" aria-expanded={children ? open : undefined} disabled={!children} onClick={() => setOpen(!open)}>
      <Square variant={variant} size={12} />
      <span className="sk-step-text"><span className="sk-step-title">{title}</span>{line && <span className="sk-step-line">{line}</span>}</span>
      {time && <span className="sk-step-time">{time}</span>}
      {children && <span className="sk-step-chevron" aria-hidden="true">›</span>}
    </button>
    {open && children && <div className="sk-step-body">{children}</div>}
  </div>
}

/** A piece of the result: a name and a line, with its action on the right. */
export function Piece({ variant, name, line, children }: { variant?: Variant; name: ReactNode; line?: ReactNode; children?: ReactNode }) {
  return <div className="sk-piece">
    {variant && <Square variant={variant} size={12} />}
    <span className="sk-piece-text"><strong>{name}</strong>{line && <span>{line}</span>}</span>
    {children}
  </div>
}

/** Details: what the worker gives and how it works, folded. */
export function HowItWorks({ mode }: { mode: string }) {
  const guide = guideOf(mode)
  if (!guide) return null
  return <Collapse summary="What it gives and how it works">
    <p className="sk-text">{guide.get}</p>
    <p className="sk-text">{guide.how}</p>
    <p className="sk-text">You can leave its page while it works: the work goes on. If Square Harness closes, the work pauses and Resume continues it.</p>
  </Collapse>
}
