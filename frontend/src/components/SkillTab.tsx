// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useState, type ReactNode } from 'react'
import { elapsed } from '../format'
import { guideOf } from '../workerGuide'
import { Collapse } from './common'
import { CountSquares, Square, type Variant } from './Square'
import './SkillTab.css'

/**
 * One layout for every skill's page, in a notebook tab or on its own page. A head of two lines: the state square, the
 * state in a short sentence, one main action for that state and a "more" button for the others; then one quiet line
 * of progress in squares and the working time. Below it the same five views, always in this order, each shown only
 * when it has something: Result (what did I get?), Steps (how did it get there?), Checks (what is wrong or open?),
 * Sources (what did it read?), Details (what did it cost, what was asked?). The page opens on Result.
 */
export const VIEWS = ['result', 'steps', 'checks', 'sources', 'details'] as const
export type ViewId = typeof VIEWS[number]
const NAMES: Record<ViewId, string> = { result: 'Result', steps: 'Steps', checks: 'Checks', sources: 'Sources', details: 'Details' }

/** A view's content, or null when it has nothing (the view is then not offered). */
export type SkillViews = Partial<Record<ViewId, { count?: number; content: ReactNode } | null>>

/** The view an address names: one of the five, or a section of the earlier pages (`legacy` maps it to its view). */
export function viewOf(tab: string | null, legacy: Record<string, ViewId>): ViewId {
  if (!tab) return 'result'
  return (VIEWS as readonly string[]).includes(tab) ? tab as ViewId : legacy[tab] || 'result'
}

export function SkillTab({ variant, sentence, action, more, progress, seconds, views, view, onView, notes }: {
  variant: Variant; sentence: string; action?: ReactNode; more?: ReactNode
  progress?: { label: string; used: number; limit: number | null | undefined; running?: boolean }
  seconds?: number; views: SkillViews; view: ViewId; onView: (view: ViewId) => void; notes?: ReactNode
}) {
  // The actions other than the main one (pause, stop, downloads) close the Details view: no menu in the head.
  if (more) views = { ...views, details: { ...views.details, content: <>{views.details?.content}<div className="sk-acts sk-acts-more">{more}</div></> } }
  const offered = VIEWS.filter((id) => id === 'result' || views[id])
  const shown = offered.includes(view) ? view : 'result'
  // A view stays as it was once seen (its scroll, its opened rows, its loaded text): changing view is immediate.
  const [seen, setSeen] = useState<ViewId[]>([shown])
  useEffect(() => { if (!seen.includes(shown)) setSeen([...seen, shown]) }, [shown, seen])
  const time = seconds !== undefined && seconds >= 1 ? (elapsed(seconds) || '0 s') + ' of work' : ''
  return <div className="sk">
    <header className="sk-head">
      <div className="sk-state">
        <Square variant={variant} size={14} />
        <strong>{sentence}</strong>
        <span className="sk-actions">{action}</span>
      </div>
      {(progress || time) && <p className="sk-line">
        {progress && <span className="sk-progress">{progress.label} {Math.max(0, Math.floor(progress.used))} of {progress.limit}
          <CountSquares used={progress.used} limit={progress.limit} running={progress.running} size={10} /></span>}
        {time && <span>{time}</span>}
      </p>}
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

/** A line of Steps: its state, its title and what happened, its time; opened, what it holds. */
export function StepRow({ variant, title, line, time, children, open: initial = false }: {
  variant: Variant; title: ReactNode; line?: ReactNode; time?: string; children?: ReactNode; open?: boolean
}) {
  const [open, setOpen] = useState(initial)
  return <div className={'sk-step' + (open ? ' sk-step-open' : '')}>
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

/** A stage of a worker's work: its square, its title, and a line (Now, on the stage under way). */
export type Stage = { title: ReactNode; variant: Variant; line?: ReactNode }

/** Where the work stands, for WorkerAbout: `label` names the list, the stages of a worker with fixed stages or what a
 * worker that works freely with tools has done so far. */
export type Progress = { label: string; stages: Stage[] }

/** The same top of Result for every worker. While it works: what you will get and how it works (workerGuide.ts),
 * where the work stands, and what it is writing now (`live`). Once it has ended, the same is folded under the result. */
export function WorkerAbout({ mode, working, progress, live }: { mode: string; working: boolean; progress?: Progress | null; live?: ReactNode }) {
  const guide = guideOf(mode)
  const stages = progress?.stages.length ? <>
    <p className="sk-label"><span>{progress.label}</span></p>
    <div className="sk-steps">{progress.stages.map((stage, index) =>
      <StepRow key={index} variant={stage.variant} title={stage.title} line={stage.line} />)}</div>
  </> : null
  const about = <>
    {guide && <>
      <p className="sk-label"><span>What you will get</span></p>
      <p className="sk-text">{guide.get}</p>
      {guide.how && <><p className="sk-label"><span>How it works</span></p><p className="sk-text">{guide.how}</p></>}
    </>}
    {stages}
  </>
  if (working) return <div className="sk-about">{about}{live && <><p className="sk-label"><span>So far</span></p>{live}</>}</div>
  if (!guide && !stages) return null
  return <div className="sk-about"><Collapse summary="What it was and how it worked">{about}</Collapse></div>
}
