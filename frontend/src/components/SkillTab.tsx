// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { elapsed } from '../format'
import { MoreIcon } from './Icons'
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
        <span className="sk-actions">{action}{more && <MoreMenu>{more}</MoreMenu>}</span>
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

/** The "more" button: the actions other than the main one. They stay mounted while the menu is closed, so a dialog one
 * of them opened stays open. */
function MoreMenu({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [open])
  // Escape closes the open menu only, from its button too (the notebook would take it to close itself).
  return <span className="sk-more" ref={box}
    onKeyDown={(event) => { if (open && event.key === 'Escape') { event.stopPropagation(); setOpen(false); box.current?.querySelector<HTMLElement>('.sk-more-button')?.focus() } }}>
    <button type="button" className="btn sk-more-button" aria-expanded={open} aria-label="More actions" title="More actions"
      onClick={() => setOpen(!open)}><MoreIcon size={16} /></button>
    <span className="sk-more-menu" hidden={!open} onClick={(event) => { if ((event.target as HTMLElement).closest('button, a')) setOpen(false) }}>
      {children}
    </span>
  </span>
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
