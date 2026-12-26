// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useState, type ReactNode } from 'react'
import { leaveOpen, wasOpen, type PartName } from './common'
import './WorkLine.css'

/** One line of work in a reply: its square, what it is for, the text it is about, how it ended and how long it took.
 * The desktop app draws its own commands and edits on the same grid (command_card.js, `lineStyle`): a change here is a
 * change there. With children, the line opens on them; they are drawn once it was opened. With a `name`, it opens again
 * as it was left.
 * `outcome`: a line that can fold with its neighbours, and what the count then says of it (ModelSteps). */
export function WorkLine({ mark, purpose, text, state, measure, outcome, className, name, children }: {
  mark: ReactNode; purpose: ReactNode; text?: ReactNode; state?: ReactNode; measure?: ReactNode; outcome?: string; className?: string
  name?: PartName; children?: ReactNode
}) {
  const [opened, setOpened] = useState(() => wasOpen(name))
  const extra = className ? ' ' + className : ''
  const cells = <>
    <span className="work-line-mark">{mark}</span>
    <span className="work-line-purpose">{purpose}</span>
    <code className="work-line-text" dir="ltr">{text}</code>
    <span className="work-line-state">{state}</span>
    <span className="work-line-measure">{measure}</span>
  </>
  if (!children) return <p className={'work-line' + extra} {...{ outcome }}>{cells}</p>
  return <details className={'work-line-open' + extra} {...{ outcome }} open={wasOpen(name)} onToggle={(event) => {
    const { open } = event.currentTarget
    leaveOpen(name, open)
    if (open) setOpened(true)
  }}>
    <summary className="work-line">{cells}</summary>
    <div className="work-line-body">{opened && children}</div>
  </details>
}
