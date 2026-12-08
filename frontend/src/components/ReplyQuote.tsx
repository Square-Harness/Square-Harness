// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Reply: a passage of a reply of the Assistant, selected with the mouse (or the keyboard, or a touch screen's handles),
// quoted in the next message with an optional comment, or answered at once (mathagent/quotes.py). The browser's own
// selection is used: a reply is rendered Markdown and formulas, not numbered lines.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { ReplyQuote } from '../api'
import { CloseIcon, CommentAddIcon, ReplyIcon } from './Icons'
import { Markdown } from './Markdown'
import './ReplyQuote.css'

/** The element of a reply that can be quoted: ChatView marks it with the reply's index in the transcript. */
const REPLY = '[data-reply]'
const HIGHLIGHT = 'reply-quote'
const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

const BLOCKS = new Set(['P', 'DIV', 'SECTION', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'TABLE', 'THEAD', 'TBODY', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'FIGURE'])

/** A formula's TeX source, which KaTeX keeps beside its drawing (its MathML annotation). */
const texOf = (element: Element) =>
  element.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() ?? element.textContent ?? ''

/** The text of selected nodes as the model should read it: formulas as their TeX between $ (displayed: $$), lines
 * between blocks, list items marked, buttons left out. */
function textOf(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  const inner = () => Array.from(node.childNodes, textOf).join('')
  if (!(node instanceof Element)) return inner()
  if (node.classList.contains('katex-display')) return '\n$$' + texOf(node) + '$$\n'
  if (node.classList.contains('katex')) return '$' + texOf(node) + '$'
  if (node.tagName === 'BR') return '\n'
  if (node.matches('button, .message-actions')) return ''
  if (node.tagName === 'LI') return '\n- ' + inner().trim() + '\n'
  if (node.tagName === 'TD' || node.tagName === 'TH') return inner().trim() + ' | '
  return BLOCKS.has(node.tagName) ? '\n' + inner() + '\n' : inner()
}

/** The range widened so that it holds whole formulas (a selection that cuts one quotes all of it). */
function wholeFormulas(range: Range): Range {
  const out = range.cloneRange()
  const formula = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest('.katex-display, .katex')
  const first = formula(out.startContainer), last = formula(out.endContainer)
  if (first) out.setStartBefore(first.closest('.katex-display') ?? first)
  if (last) out.setEndAfter(last.closest('.katex-display') ?? last)
  return out
}

/** The text of a selection in a reply, as quoted. */
export function quotedText(range: Range): string {
  return textOf(wholeFormulas(range).cloneContents()).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** The bubble's reminder of the passage, on one line: drawn as the reply drew it, its lines side by side a quad apart
 * (ReplyQuote.css). When it is longer than the bubble, its end fades out; all of it is in the hover title. */
function Excerpt({ text }: { text: string }) {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    let live = true
    const measure = () => { if (live) element.classList.toggle('reply-quote-clipped', element.scrollWidth > element.clientWidth + 1) }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(element)
    document.fonts?.ready.then(measure)
    return () => { live = false; observer?.disconnect() }
  }, [text])
  return <div ref={box} className="reply-quote-excerpt" title={text}><Markdown quiet>{text}</Markdown></div>
}

type Picked = { reply: number; text: string; range: Range }

/** The passage selected in a reply under `root`, or null: both ends in the same reply. */
function picked(root: HTMLElement): Picked | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  const replyOf = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(REPLY)
  const reply = replyOf(range.startContainer)
  if (!reply || reply !== replyOf(range.endContainer) || !root.contains(reply)) return null
  const text = quotedText(range)
  return text ? { reply: Number(reply.dataset.reply), text, range: range.cloneRange() } : null
}

/** Where the button and the bubble go: under the selection's last line, inside the window. */
function placeOf(range: Range, width: number): { left: number; top: number } | null {
  const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 || rect.height > 0)
  const last = rects.at(-1) ?? range.getBoundingClientRect()
  if (!last || last.bottom < 0 || last.top > window.innerHeight) return null
  const first = rects[0] ?? last
  return { left: Math.max(8, Math.min(first.left, window.innerWidth - 8 - Math.min(width, window.innerWidth - 16))), top: last.bottom + 8 }
}

/** An icon button with its label and key shown above it on hover or keyboard focus. */
function TipButton({ label, keys, onClick, disabled, primary, children }: {
  label: string; keys: string; onClick: () => void; disabled?: boolean; primary?: boolean; children: ReactNode
}) {
  return <button type="button" className={'icon-btn reply-quote-action' + (primary ? ' reply-quote-action-primary' : '')}
    aria-label={`${label} (${keys})`} disabled={disabled} onClick={onClick}>
    {children}<span className="reply-quote-tip" aria-hidden="true">{label}<kbd>{keys}</kbd></span>
  </button>
}

/**
 * The Reply button under a passage selected in a reply, then the bubble: the passage, and a field for a comment.
 * Enter adds the passage and the comment to the message being written (`onQuote`); Ctrl/⌘+Enter sends the comment
 * at once as a reply to that passage (`onSend`), when a message can go (`sendable`).
 */
export function ReplySelection({ root, enabled, sendable, onQuote, onSend }: {
  root: RefObject<HTMLElement | null>; enabled: boolean; sendable: boolean
  onQuote: (quote: ReplyQuote) => void; onSend: (quote: ReplyQuote, text: string) => void
}) {
  const [passage, setPassage] = useState<Picked | null>(null)
  const [open, setOpen] = useState(false)
  const [comment, setComment] = useState('')
  const [, setMoved] = useState(0)
  const pointerDown = useRef(false)
  const bubble = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)

  const close = useCallback(() => { setPassage(null); setOpen(false); setComment('') }, [])

  // The selection is read once the pointer is released (not while it is dragged), and after keyboard or touch
  // changes to it.
  useEffect(() => {
    if (!enabled) return
    const read = () => {
      const element = root.current
      if (!element || bubble.current?.contains(document.activeElement)) return
      setPassage(picked(element))
    }
    const down = (event: PointerEvent) => {
      pointerDown.current = true
      if (!bubble.current?.contains(event.target as Node)) { setOpen(false); setComment('') }
    }
    const up = () => { pointerDown.current = false; window.setTimeout(read) }
    const changed = () => { if (!pointerDown.current) read() }
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('pointerup', up, true)
    document.addEventListener('selectionchange', changed)
    return () => {
      document.removeEventListener('pointerdown', down, true)
      document.removeEventListener('pointerup', up, true)
      document.removeEventListener('selectionchange', changed)
    }
  }, [enabled, root])
  useEffect(() => { if (!enabled) close() }, [enabled, close])
  useEffect(() => { if (open) field.current?.focus({ preventScroll: true }) }, [open])

  // The button and the bubble follow the passage when the conversation scrolls or the window changes size.
  useEffect(() => {
    if (!passage) return
    const move = () => setMoved((n) => n + 1)
    window.addEventListener('scroll', move, true)
    window.addEventListener('resize', move)
    return () => { window.removeEventListener('scroll', move, true); window.removeEventListener('resize', move) }
  }, [passage])

  // While the comment is typed, the passage stays marked (the browser's selection leaves it for the field).
  useEffect(() => {
    const highlights = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights
    const Highlight = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight
    if (!open || !passage || !highlights || !Highlight) return
    highlights.set(HIGHLIGHT, new Highlight(passage.range))
    return () => { highlights.delete(HIGHLIGHT) }
  }, [open, passage])

  if (!enabled || !passage) return null
  const place = placeOf(passage.range, open ? 520 : 120)
  if (!place) return null
  const quote = { reply: passage.reply, text: passage.text, comment: comment.trim() }
  const finish = () => { window.getSelection()?.removeAllRanges(); close() }
  const add = () => { onQuote(quote); finish() }
  const canSend = sendable && !!quote.comment
  const reply = () => { if (canSend) { onSend({ ...quote, comment: '' }, quote.comment); finish() } }
  const keys = (event: ReactKeyboardEvent) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
    else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (event.metaKey || event.ctrlKey) reply()
      else add()
    }
  }
  const sendKeys = MAC ? '⌘↵' : 'Ctrl+↵'
  return createPortal(open
    ? <div ref={bubble} className="reply-quote-bubble" role="dialog" aria-label="Reply to this passage" style={place} onKeyDown={keys}>
      <Excerpt text={passage.text} />
      <div className="reply-quote-row">
        <textarea ref={field} className="reply-quote-field" rows={1} value={comment} placeholder="Reply to the Assistant"
          aria-label="Your comment or reply about this passage" onChange={(event) => setComment(event.target.value)} />
        <TipButton label="Add to message" keys="↵" onClick={add}><CommentAddIcon size={18} /></TipButton>
        <TipButton label="Send reply" keys={sendKeys} onClick={reply} disabled={!canSend} primary><ReplyIcon size={18} /></TipButton>
      </div>
    </div>
    : <div ref={bubble} className="reply-quote-pop" style={place}>
      <button type="button" className="btn btn-small reply-quote-button" onClick={() => setOpen(true)}
        onPointerDown={(event) => event.preventDefault() /* keeps the selection */}>
        Reply <ReplyIcon size={15} /></button>
    </div>, document.body)
}

/** Scrolls the conversation to a quoted reply. */
const showReply = (index: number) =>
  document.querySelector(`[data-reply="${index}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })

/** One quote: the passage, drawn as the reply drew it (its first lines, all of it on hover), and the comment. A click
 * shows the passage's reply. */
function Quote({ quote }: { quote: ReplyQuote }) {
  return <>
    <div className="reply-quote-text" role="link" tabIndex={0} title="Show this passage in its reply" onClick={() => showReply(quote.reply)}
      onKeyDown={(event) => { if (event.key === 'Enter') showReply(quote.reply) }}>
      <Markdown quiet>{quote.text}</Markdown></div>
    {quote.comment && <span className="reply-quote-comment">{quote.comment}</span>}
  </>
}

/** The passages quoted in the message being written, each removable. */
export function QuoteChips({ quotes, onRemove, disabled }: { quotes: ReplyQuote[]; onRemove: (index: number) => void; disabled: boolean }) {
  if (!quotes.length) return null
  return <div className="reply-quotes reply-quotes-draft" role="group" aria-label="Passages quoted in your next message">
    {quotes.map((quote, index) => <div key={index} className="reply-quote">
      <Quote quote={quote} />
      <button type="button" className="chip-remove" disabled={disabled} aria-label="Remove this quoted passage"
        onClick={() => onRemove(index)}><CloseIcon size={13} /></button>
    </div>)}
  </div>
}

/** The passages a sent message quoted, above it. */
export function QuotedPassages({ quotes }: { quotes: ReplyQuote[] }) {
  return <div className="reply-quotes" role="group" aria-label="Passages quoted in this message">
    {quotes.map((quote, index) => <div key={index} className="reply-quote"><Quote quote={quote} /></div>)}
  </div>
}
