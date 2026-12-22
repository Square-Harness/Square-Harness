// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Opening a conversation for the first time used to freeze the page while its whole text was typeset (Markdown and
// KaTeX: 130 to 270 ms of script in Chromium for a long one, about twice that in Firefox, measured 2026-12-05),
// before anything moved. Here that work is done ahead, in idle moments: for the most recent conversations once the
// page has loaded, and for a row as soon as the pointer rests on it (chatAhead reads it, this typesets it). Markdown
// keeps each typeset text (typesetOnce), so the view that opens the conversation finds it ready.
//
// One message is typeset at a time, in a hidden element that is removed at once: nothing is laid out or painted.
// The fonts not yet needed are fetched ahead too (loadFontsAhead).

import { startTransition, useEffect, useRef, useState } from 'react'
import type { Chat } from '../api'
import { hasChat, onChatKept, readAhead } from '../chatAhead'
import { literalUnderscores, LONG_TEXT, normalizeMath, splitSections } from '../mathtext'
import { useApp } from '../store'
import { Markdown, MathMacrosProvider } from './Markdown'

type Job = { id: string; quiet: boolean; text: string; macros?: Record<string, string>; only: number }

const RECENT = 5  // conversations read and typeset ahead after the page has loaded
// A piece of typesetting blocks the page while it runs: a long message is prepared section by section (Markdown), and
// one that cannot be cut into sections is prepared only when short enough to pass unnoticed.
const MAX_CHARS = 16_000
// Never while the reader is doing something: a click starts a drawing and a movement that this work would stall.
const QUIET = 800
let lastActive = 0
if (typeof window !== 'undefined') {
  const active = () => { lastActive = performance.now() }
  for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart']) window.addEventListener(type, active, { capture: true, passive: true })
}
/** Runs at the browser's next idle moment (after `wait` ms when given); returns how to call it off. */
function idle(run: () => void, wait = 0): () => void {
  let timer = 0, handle = 0
  const ask = () => {
    if ('requestIdleCallback' in window) handle = window.requestIdleCallback(run, { timeout: 2000 })
    else timer = setTimeout(run, 60) as unknown as number
  }
  if (wait) timer = window.setTimeout(ask, wait)
  else ask()
  return () => { window.clearTimeout(timer); if (handle) window.cancelIdleCallback(handle) }
}

/** The messages of a conversation as its view will typeset them (ChatView's UserMessage and assistant answers),
 * the last first: the end of a conversation is what its reader sees. */
function jobsOf(chat: Chat, seen: Set<string>): Job[] {
  const jobs: Job[] = []
  for (let index = chat.transcript.length - 1; index >= 0; index--) {
    const item = chat.transcript[index]
    if (!item.content || item.investigation_id || (item.role !== 'user' && item.role !== 'assistant')) continue
    const id = chat.id + ':' + index + ':' + item.content.length
    if (seen.has(id)) continue
    seen.add(id)
    const quiet = item.role === 'user', text = item.content
    // A long text is prepared section by section, as Markdown typesets it, the last section first. One that cannot
    // be cut is left to its view when it is too long to pass unnoticed, as is one that cannot be read (AsWritten).
    let sections = 0
    try {
      const source = quiet ? literalUnderscores(text) : text
      if (source.length > LONG_TEXT) sections = splitSections(normalizeMath(source))?.length || 0
    } catch { continue }
    if (!sections && text.length > MAX_CHARS) continue
    for (let only = Math.max(sections, 1) - 1; only >= 0; only--) jobs.push({ id: id + ':' + only, quiet, text, macros: chat.math_macros, only })
  }
  return jobs
}

/** The fonts the interface declares but has not needed yet (KaTeX's sizes and alphabets, the italic and bold of the
 * text face) are fetched in a quiet moment. Otherwise the first conversation that needs one is laid out, then laid
 * out again as each font arrives: two or three more frozen frames right after it opens (measured in Firefox). */
function loadFontsAhead() {
  if (!document.fonts) return
  const faces: FontFace[] = []
  document.fonts.forEach((face) => { if (face.status === 'unloaded') faces.push(face) })
  const next = () => {
    const face = faces.shift()
    if (!face) return
    face.load().then(() => undefined, () => undefined).then(() => idle(next))
  }
  next()
}

export function Warmup() {
  const { chats } = useApp()
  useEffect(() => idle(loadFontsAhead, 600), [])
  const queue = useRef<Job[]>([])
  const seen = useRef(new Set<string>())
  // The job being typeset (by being rendered, hidden), and a count that restarts the loop when work arrives.
  const [current, setCurrent] = useState<Job | null>(null)
  const [wake, setWake] = useState(0)
  // Every conversation read ahead joins the queue. One read by its own view (it is open) is typeset by that view:
  // its messages are only marked as done.
  useEffect(() => onChatKept((chat) => {
    const jobs = jobsOf(chat, seen.current)
    if (!jobs.length || window.location.hash.includes(chat.id)) return
    queue.current.unshift(...jobs)
    setWake((n) => n + 1)
  }), [])
  // One job at a time, each started at an idle moment and never within QUIET ms of a click, a key or a scroll: a
  // click starts a drawing and a movement that this work would stall.
  useEffect(() => {
    const step = () => {
      const wait = QUIET - (performance.now() - lastActive)
      if (wait > 0) { cancel = idle(step, wait); return }
      const next = queue.current.shift() || null
      startTransition(() => setCurrent(next))
    }
    if (!current && !queue.current.length) return
    let cancel = idle(step)
    return () => cancel()
  }, [current, wake])
  // Once the list is known and nothing is left to typeset: the most recent conversations, one after the other.
  const recent = (chats || []).slice(0, RECENT).map((chat) => chat.id).join(' ')
  useEffect(() => {
    if (!recent || current || queue.current.length) return
    const next = recent.split(' ').find((id) => !hasChat(id) && !seen.current.has('read:' + id))
    if (!next) return
    return idle(() => { seen.current.add('read:' + next); readAhead(next) }, 1200)
  }, [recent, current, wake])
  if (!current) return null
  return <div hidden aria-hidden="true">
    <MathMacrosProvider definitions={current.macros}><Markdown key={current.id} quiet={current.quiet} message={current.quiet} only={current.only}>{current.text}</Markdown></MathMacrosProvider>
  </div>
}
