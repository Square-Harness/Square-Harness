// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useRef, useState, type Ref } from 'react'
import { duration } from '../format'
import { reducedMotion } from '../pageMotion'
import { useApp, useNow } from '../store'

/** The Square Harness logo: an ink square with a small square in its corner. */
export function BrandMark({ size = 28, square }: { size?: number; square?: Ref<SVGRectElement> }) {
  return (
    <svg width={size} height={size} viewBox="0 0 28 28" aria-hidden="true" className="brand-mark">
      <rect width="28" height="28" rx="6" className="brand-cover" />
      <rect ref={square} x="13" y="13" width="9" height="9" rx="1" className="brand-square" />
    </svg>
  )
}

// The small square walks round the logo's four corners (7 units each way, as far from the edge as it starts), pausing
// at each, eased between them; one round takes 2.6 s.
const STEP = { easing: 'cubic-bezier(0.65, 0, 0.35, 1)' }
const ORBIT: Keyframe[] = [
  { offset: 0, transform: 'translate(0px, 0px)', ...STEP }, { offset: 0.08, transform: 'translate(0px, 0px)', ...STEP },
  { offset: 0.25, transform: 'translate(-7px, 0px)', ...STEP }, { offset: 0.33, transform: 'translate(-7px, 0px)', ...STEP },
  { offset: 0.5, transform: 'translate(-7px, -7px)', ...STEP }, { offset: 0.58, transform: 'translate(-7px, -7px)', ...STEP },
  { offset: 0.75, transform: 'translate(0px, -7px)', ...STEP }, { offset: 0.83, transform: 'translate(0px, -7px)', ...STEP },
  { offset: 1, transform: 'translate(0px, 0px)' },
]

/** The model's mark beside its messages in a conversation: the logo, never a skill's symbol. `title` names what wrote
 * the message when it is not the plain assistant (an investigation's report, a literature check's answer). While the
 * assistant itself thinks (before its answer starts, between its steps) the small square walks round the corners and
 * glides home when the answer starts; it stays still for a reader who asks for less motion. */
export function ModelMark({ title, thinking = false }: { title?: string; thinking?: boolean }) {
  const square = useRef<SVGRectElement>(null)
  const orbit = useRef<Animation | null>(null)
  useEffect(() => {
    const element = square.current
    if (!element || reducedMotion()) return
    if (thinking) {
      orbit.current ??= element.animate(ORBIT, { duration: 2600, iterations: Infinity })
      return
    }
    const running = orbit.current
    orbit.current = null
    if (!running) return
    const at = getComputedStyle(element).transform
    running.cancel()
    if (at && at !== 'none') element.animate([{ transform: at }, { transform: 'translate(0px, 0px)' }], { duration: 320, easing: 'ease-out' })
  }, [thinking])
  useEffect(() => () => orbit.current?.cancel(), [])
  return <span className={'in-margin speaker model-mark' + (thinking ? ' model-mark-thinking' : '')} title={title || 'Square Harness'}>
    <BrandMark size={22} square={square} />
  </span>
}

/** How long something has been running, counting up to the second (`since`, in seconds since the epoch). */
export function Timer({ since }: { since: number }) {
  const now = useNow()
  return <time className="timer">{duration(Math.max(0, now / 1000 - since))}</time>
}

/** Beside the thinking logo: the word the conversation already uses for what the assistant is doing, and how long it
 * has been at it (`since`, in seconds since the epoch). Only the word is announced to a screen reader. */
export function ThinkingLine({ word, since }: { word: string; since?: number | null }) {
  const [mounted] = useState(() => Date.now() / 1000)
  return <p className="thinking-line"><span role="status">{word}</span><Timer since={since || mounted} /></p>
}

/** The model a job runs on, after the job's name, where the page has a model menu: each tab chooses its own model,
 * so two jobs side by side can run on different ones. Nothing with a single model, which the sidebar already names. */
export function JobModel({ model }: { model?: string | null }) {
  const choices = useApp().status?.model_choices
  if (!model || !choices || choices.length < 2) return null
  const name = choices.find((choice) => choice.id === model)?.name || model.split('/').pop() || model
  return <span className="job-model" title={`This job runs on ${name}`}> · {name}</span>
}
