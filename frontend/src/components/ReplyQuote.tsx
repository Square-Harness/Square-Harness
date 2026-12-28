// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Reply: a passage of a reply of the Assistant, selected with the mouse (or the keyboard, or a touch screen's handles),
// quoted in the next message with an optional comment, or answered at once (mathagent/quotes.py). The browser's own
// selection is used: a reply is rendered Markdown and formulas, not numbered lines.

import { useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { isFileQuote, type FileQuote, type ReplyQuote } from '../api'
import { placeOfRange, type Place as PagePlace } from '../editor/place'
import { placeNow } from '../folder'
import { gitDiffId, openAlone } from '../git'
import { quotedKey, quoteTarget } from '../linkedFile'
import { fileTabKey, openViewer, parse } from '../router'
import { CheckIcon, CloseIcon, CommentAddIcon, CommentIcon, FileIcon, ReplyIcon, TrashIcon } from './Icons'
import { Markdown } from './Markdown'
import { MathMacros } from './MathMacros'
import { formulaPart } from '../texParts'
import './ReplyQuote.css'

/** The element of a reply that can be quoted: ChatView marks it with the reply's index in the transcript. */
const REPLY = '[data-reply]'
const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

const BLOCKS = new Set(['P', 'DIV', 'SECTION', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'TABLE', 'THEAD', 'TBODY', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'FIGURE'])

/** A formula's TeX source, which KaTeX keeps beside its drawing (its MathML annotation). */
const texOf = (element: Element) =>
  element.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() ?? element.textContent ?? ''

/** Code as quoted: a block between ``` fences with its language (the class `language-…` the Markdown renderer gives
 * its `code`), inline code between backticks, so that the model reads it as code and the bubble does not draw a `$…$`
 * in it as a formula. */
function fenced(text: string, block: Element | null): string {
  const ticks = '`'.repeat(Math.max(...Array.from(text.matchAll(/`+/g), (run) => run[0].length), block ? 2 : 0) + 1)
  if (!block) return ticks + (text.startsWith('`') ? ' ' + text + ' ' : text) + ticks
  const language = block.querySelector('code')?.className.match(/(?:^|\s)language-(\S+)/)?.[1] ?? ''
  return '\n' + ticks + language + '\n' + text.replace(/^\n+|\n+$/g, '') + '\n' + ticks + '\n'
}

/** The text of selected nodes as the model should read it: formulas as their TeX between $ (displayed: $$), code
 * fenced, lines between blocks, list items marked, buttons left out. */
function textOf(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  const inner = () => Array.from(node.childNodes, textOf).join('')
  if (!(node instanceof Element)) return inner()
  if (node.classList.contains('katex-display')) return '\n$$' + texOf(node) + '$$\n'
  if (node.classList.contains('katex')) return '$' + texOf(node) + '$'
  if (node.tagName === 'PRE') return fenced(inner(), node)
  if (node.tagName === 'CODE' && !node.closest('pre')) return fenced(inner(), null)
  if (node.tagName === 'BR') return '\n'
  if (node.matches('button, .message-actions')) return ''
  if (node.tagName === 'LI') return '\n- ' + inner().trim() + '\n'
  if (node.tagName === 'TD' || node.tagName === 'TH') return inner().trim() + ' | '
  return BLOCKS.has(node.tagName) ? '\n' + inner() + '\n' : inner()
}

export type Macros = Record<string, string | object>
type Place = [Node, number]

/** The formula (displayed, or inline) a node is in, or null. */
const formulaOf = (node: Node) => {
  const katex = (node instanceof Element ? node : node.parentElement)?.closest('.katex')
  return katex ? katex.closest('.katex-display') ?? katex : null
}

/** A formula as quoted: whole, between $ (displayed: $$); cut by the selection (`from`, `to`: its ends inside it), the
 * TeX of the part selected between $ (texParts.ts), or all of it when the part cannot be told. */
function formulaText(formula: Element, from: Place | null, to: Place | null, macros: Macros): string {
  const whole = textOf(formula)
  if (!from && !to) return whole
  const katex = formula.classList.contains('katex') ? formula : formula.querySelector('.katex')
  const tex = texOf(formula)
  const part = katex && formulaPart(katex, tex, from, to, macros)
  return part && part !== tex ? '$' + part + '$' : whole
}

/** The text of a selection in a reply, as quoted. A formula that the selection cuts gives the TeX of the part selected
 * (`macros`: the conversation's, as the reply was drawn with them). */
export function quotedText(range: Range, macros: Macros): string {
  const first = formulaOf(range.startContainer), last = formulaOf(range.endContainer)
  const from: Place = [range.startContainer, range.startOffset], to: Place = [range.endContainer, range.endOffset]
  let text: string
  if (first && first === last) text = formulaText(first, from, to, macros)
  else {
    const middle = range.cloneRange()
    if (first) middle.setStartAfter(first)
    if (last) middle.setEndBefore(last)
    // A selection inside one piece of code is its text as written, fenced once here (its clone may hold no `pre`).
    const common = range.commonAncestorContainer
    const code = (common instanceof Element ? common : common.parentElement)?.closest('pre, code')
    text = code ? fenced(range.toString(), code.closest('pre'))
      : (first ? formulaText(first, from, null, macros) : '') + textOf(middle.cloneContents()) + (last ? formulaText(last, null, to, macros) : '')
  }
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** The bubble's reminder of the passage, on one line: drawn as the reply drew it, its lines side by side a quad apart
 * (ReplyQuote.css); a passage of a file (`plain`) as its text. When it is longer than the bubble, its end fades out;
 * all of it is in the hover title. */
function Excerpt({ text, plain }: { text: string; plain?: boolean }) {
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
  return <div ref={box} className={'reply-quote-excerpt' + (plain ? ' reply-quote-excerpt-plain' : '')} title={text}>
    {plain ? text.split('\n').map((line) => line.trim()).filter(Boolean).join(' ') : <Markdown quiet>{text}</Markdown>}</div>
}

/** Where a passage is in its reply: the number of characters of the reply's text before its start and its end. It
 * holds when the reply is drawn again (another conversation visited, the page reloaded), where a Range would not. */
type Spot = [number, number]

/** The number of characters of `reply`'s text before a place in it. */
export function charsBefore(reply: Element, node: Node, offset: number): number {
  const range = document.createRange()
  range.setStart(reply, 0)
  range.setEnd(node, offset)
  return range.toString().length
}

/** The place `at` characters into `reply`'s text: at the start of the text that follows (`forward`) or at the end of
 * the text before. */
function placeAt(reply: Element, at: number, forward: boolean): Place | null {
  const walker = document.createTreeWalker(reply, NodeFilter.SHOW_TEXT)
  let seen = 0
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0
    if (forward ? at < seen + length : at <= seen + length) return [node, at - seen]
    seen += length
  }
  return null
}

/** Where a quote's passage is, its text and comment aside: a reply's index, or a file and the passage's bounds. */
export type Where = { reply: number } | Omit<FileQuote, 'text' | 'comment'>

/** A passage under `root`: `marked` when `place` is the passage itself (it is then highlighted while the comment is
 * typed); otherwise `place` only says where the bubble goes (the passage of a quote that can no longer be found).
 * `upward`: drawn upwards, released above where it began. */
export type Picked = { where: Where; text: string; place: PagePlace; marked: boolean; spot: Spot | null; upward: boolean }

/** Where passages are quoted from, under ReplySelection's `root`: the passage selected now (`pick`), and a quote of the
 * message box found again to edit it (`locate`; `chip`, the quote's chip, places the bubble when nothing else can).
 * The conversation's replies (replySource), or a text file in the viewer (FileQuote.tsx). */
export type QuoteSource = {
  pick: (root: HTMLElement, macros: Macros) => Picked | null
  locate: (quote: ReplyQuote, root: HTMLElement, chip: Element | null, macros: Macros) => Picked | null
  /** The comment field's placeholder. */
  placeholder: string
}

/** The quote of a passage with a comment. */
const quoteOf = (passage: Picked, comment: string): ReplyQuote => ({ ...passage.where, text: passage.text, comment })
const quoteKey = (quote: ReplyQuote) => JSON.stringify(isFileQuote(quote)
  ? [quote.folder, quote.version, quote.file, quote.start, quote.end, quote.text, quote.comment] : [quote.reply, quote.text, quote.comment])
const sameQuote = (a: ReplyQuote, b: ReplyQuote) => quoteKey(a) === quoteKey(b)

/** The passage selected in a reply under `root`, or null: both ends in the same reply. */
function picked(root: HTMLElement, macros: Macros): Picked | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  const replyOf = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(REPLY)
  const reply = replyOf(range.startContainer)
  if (!reply || reply !== replyOf(range.endContainer) || !root.contains(reply)) return null
  const text = quotedText(range, macros)
  // Drawn upwards (released above where it began): the button and the bubble go above it, where the pointer is.
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection
  const upward = !!anchorNode && !!focusNode && (anchorNode === focusNode ? focusOffset < anchorOffset
    : !!(anchorNode.compareDocumentPosition(focusNode) & Node.DOCUMENT_POSITION_PRECEDING))
  const spot: Spot = [charsBefore(reply, range.startContainer, range.startOffset), charsBefore(reply, range.endContainer, range.endOffset)]
  return text ? { where: { reply: Number(reply.dataset.reply) }, text, place: placeOfRange(range.cloneRange()), marked: true, spot, upward } : null
}

/** A quote of the message box keeps where its passage is (`Spot`) under a symbol: a spread copy keeps it, and the
 * request (JSON) leaves it out. The draft kept for the conversation (drafts.ts) writes it out (`storedQuotes`). */
const SPOT = Symbol('passage spot')
type Spotted = ReplyQuote & { [SPOT]?: Spot }
const withSpot = (quote: ReplyQuote, spot: Spot | null): ReplyQuote => spot ? Object.assign(quote, { [SPOT]: spot }) : quote

/** The quotes of the message box as kept in the conversation's draft, with where their passages are. */
export const storedQuotes = (quotes: ReplyQuote[]) => quotes.map((quote) => isFileQuote(quote)
  ? { file: quote.file, start: quote.start, end: quote.end, text: quote.text, comment: quote.comment,
    ...(quote.folder !== undefined && { folder: quote.folder, folder_name: quote.folder_name, version: quote.version }) }
  : { reply: quote.reply, text: quote.text, comment: quote.comment, spot: (quote as Spotted)[SPOT] ?? null })

const isBound = (value: unknown): value is [number, number] =>
  Array.isArray(value) && value.length === 2 && value.every((n) => Number.isInteger(n) && n >= 1)

/** The quotes of a conversation's draft (`storedQuotes`), those of a valid shape. */
export function restoredQuotes(value: unknown): ReplyQuote[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const { reply, file, start, end, text, comment, spot, folder, folder_name, version } = (item ?? {}) as Record<string, unknown>
    if (typeof text !== 'string' || !text || typeof comment !== 'string') return []
    if (typeof file === 'string' && file && isBound(start) && isBound(end)) return [{ file, start, end, text, comment,
      // Never taken for a passage of the workspace: what says its folder is kept as it is, and judged when it is used.
      ...(folder !== undefined && { folder: String(folder), folder_name: String(folder_name ?? ''), ...(version !== undefined && { version: version as FileQuote['version'] }) }) }]
    if (!Number.isInteger(reply)) return []
    const place = Array.isArray(spot) && spot.length === 2 && spot.every(Number.isInteger) ? spot as Spot : null
    return [withSpot({ reply: reply as number, text, comment }, place)]
  })
}

/** A draft quote's passage in the conversation, to edit it: found again at its spot when it still gives the same text;
 * otherwise only a place for the bubble (the reply's first block, or the quote's chip when the reply is not drawn). */
function located(quote: ReplyQuote, root: HTMLElement, chip: Element | null, macros: Macros): Picked | null {
  if (isFileQuote(quote)) return null
  const reply = root.querySelector<HTMLElement>(`[data-reply="${quote.reply}"]`)
  const spot = (quote as Spotted)[SPOT] ?? null
  const from = reply && spot && placeAt(reply, spot[0], true), to = reply && spot && placeAt(reply, spot[1], false)
  const where = { reply: quote.reply }
  if (from && to) {
    const range = document.createRange()
    range.setStart(...from)
    range.setEnd(...to)
    if (!range.collapsed && quotedText(range, macros) === quote.text) return { where, text: quote.text, place: placeOfRange(range), marked: true, spot, upward: false }
  }
  const anchor = reply?.firstElementChild ?? chip
  if (!anchor) return null
  const place = document.createRange()
  place.selectNodeContents(anchor)
  return { where, text: quote.text, place: placeOfRange(place), marked: false, spot, upward: false }
}

/** Passages of the Assistant's replies in the conversation. */
export const replySource: QuoteSource = { pick: picked, locate: located, placeholder: 'Reply to the Assistant' }

/** Where the button and the bubble go, `height` being theirs as drawn, from the lines of the passage that can be seen
 * (in `view`, the conversation's box, when the passage is in it): under the last of them when they fit there,
 * otherwise above the first (anchored by its bottom, so that a growing comment grows upwards), otherwise against the
 * window's bottom edge, over the passage; above first for a passage drawn `upward`. When no line of the passage can be
 * seen: with `pinned` (the bubble, whose comment is being written), against the edge of `view` the passage went past
 * (its bottom edge when the passage is below, growing upwards; its top edge when it is above); otherwise null.
 * Always inside the window. */
function placeOf(all: DOMRect[], width: number, height: number, view: DOMRect | null, upward: boolean, pinned: boolean):
  { left: number; top?: number; bottom?: number } | null {
  const top = Math.max(0, view?.top ?? 0), bottom = Math.min(window.innerHeight, view?.bottom ?? window.innerHeight)
  const rects = all.filter((rect) => rect.bottom > top && rect.top < bottom)
  const margin = 8
  const leftOf = (rect: DOMRect) => Math.max(margin, Math.min(rect.left, window.innerWidth - margin - Math.min(width, window.innerWidth - 2 * margin)))
  if (!rects.length) {
    if (!pinned || !view) return null
    const left = leftOf(all[0])
    return all[0].top >= bottom ? { left, bottom: window.innerHeight - bottom + margin }
      : { left, top: Math.max(margin, Math.min(top + margin, window.innerHeight - margin - height)) }
  }
  const first = rects[0], last = rects.at(-1)!
  const left = leftOf(first)
  const below = last.bottom + margin + height <= window.innerHeight - margin && { left, top: last.bottom + margin }
  const above = first.top - margin - height >= margin && { left, bottom: window.innerHeight - first.top + margin }
  return (upward ? above || below : below || above) || { left, top: Math.max(margin, window.innerHeight - margin - height) }
}

/** An icon button with its label and key shown above it on hover or keyboard focus. */
function TipButton({ label, keys, onClick, disabled, primary, send, children }: {
  label: string; keys?: string; send?: boolean; onClick: () => void; disabled?: boolean; primary?: boolean; children: ReactNode
}) {
  return <button type="button" className={'icon-btn reply-quote-action' + (primary ? ' reply-quote-action-primary' : '')}
    aria-label={keys ? `${label} (${keys})` : label} disabled={disabled} data-quote-send={send ? '' : undefined} onClick={onClick}>
    {children}<span className="reply-quote-tip" aria-hidden="true">{label}{keys && <kbd>{keys}</kbd>}</span>
  </button>
}

/** Said by the file viewer when a comment typed under a passage of a file is sent at once (Ctrl/⌘+Enter): the
 * conversation `chat`, open beside it, sends it with that passage (ChatView). */
export const QUOTE_SEND = 'square-quote-send'
export type QuoteSend = { chat: string; quote: ReplyQuote; text: string; turn?: DesktopTurn }
/** In the desktop app, what makes a message the user's own: without it, nothing it asks for runs without approval. Asked
 * for in the click or the key press that sends `text` (command_bridge.js), used once the message is ready. */
export type DesktopTurn = (id: string, message: object) => Promise<string | undefined>
export const desktopTurn = (text: string) =>
  (window as Window & { squareDesktopTurn?: (body: string) => DesktopTurn | undefined }).squareDesktopTurn?.(text)

/** A chip of the message box: a pointer pressed on it leaves the bubble open (a click on it edits its quote). */
const DRAFT_CHIP = '[data-quote-draft]'
/** A comment in a file's margin (FileQuote.tsx), which a click edits too. */
export const MARGIN_NOTE = '[data-quote-margin]'

/**
 * The Reply button under a passage selected in a reply, then the bubble: the passage, and a field for a comment.
 * Enter adds the passage and the comment to the message being written (`onQuote`); Ctrl/⌘+Enter sends the comment
 * at once as a reply to that passage (`onSend`), when a message can go (`sendable`).
 * With `editing` (a quote of the message box, its chip clicked), the bubble opens on that quote's passage, scrolled
 * into view, with its comment: Enter saves it (`onEdit(quote, changed)`), the bin removes it (`onEdit(quote, null)`).
 * While the bubble is open, a new selection in a reply becomes its passage and the comment typed stays; a click
 * elsewhere closes it (`onEditEnd` then ends an edit, saving what was changed; Escape leaves the quote as it was).
 * `comment` opens the bubble at once on a passage given to it, in the event of a pointer pressed: a line, by its number.
 * `source`: where the passages are (the replies under `root` by default; a text file in the viewer, FileQuote.tsx).
 */
export function ReplySelection({ root, enabled, sendable, editing, onQuote, onSend, onEdit, onEditEnd, comment: opener, source = replySource }: {
  root: RefObject<HTMLElement | null>; enabled: boolean; sendable: boolean; editing: ReplyQuote | null
  onQuote: (quote: ReplyQuote) => void; onSend: (quote: ReplyQuote, text: string, turn?: DesktopTurn) => void
  onEdit: (quote: ReplyQuote, changed: ReplyQuote | null) => void; onEditEnd: () => void
  comment?: RefObject<((passage: Picked) => void) | null>
  source?: QuoteSource
}) {
  const [passage, setPassage] = useState<Picked | null>(null)
  const [open, setOpen] = useState(false)
  const [comment, setComment] = useState('')
  // A new selection is being drawn while the bubble is open: the passage it replaces is not marked meanwhile.
  const [drawing, setDrawing] = useState(false)
  // Counts the times the field must take the focus again (the bubble opened, edited another quote, a new passage).
  const [focusing, setFocusing] = useState(0)
  const [, setMoved] = useState(0)
  const pointerDown = useRef(false)
  // The last pointer was pressed on the bubble or a chip: the selection it changes is not a new passage (until a key).
  const kept = useRef(false)
  const bubble = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)

  const macros = useContext(MathMacros)
  useImperativeHandle(opener, () => (passage: Picked) => {
    kept.current = true  // its release reads no selection
    window.getSelection()?.removeAllRanges()
    setDrawing(false); setPassage(passage); setOpen(true); setFocusing((n) => n + 1)
  }, [])

  const close = useCallback(() => { setPassage(null); setOpen(false); setComment('') }, [])
  // Closing the bubble ends an edit too.
  const dismiss = useCallback(() => { close(); if (editing) onEditEnd() }, [close, editing, onEditEnd])
  // An edit left by a click elsewhere, or for another chip, keeps its changes: the passage now shown and the comment.
  const commit = (quote: ReplyQuote | null) => {
    if (!quote || !passage) return
    const changed = quoteOf(passage, comment.trim())
    if (!sameQuote(changed, quote)) onEdit(quote, withSpot(changed, passage.spot))
  }
  const leave = () => { commit(editing); dismiss() }
  const live = useRef({ open, leave, commit, onEditEnd, macros, source })
  useLayoutEffect(() => { live.current = { open, leave, commit, onEditEnd, macros, source } })

  // The selection is read once the pointer is released (not while it is dragged), and after keyboard or touch
  // changes to it. With the bubble open, a new passage replaces the old one and keeps the comment; no passage closes it.
  useEffect(() => {
    if (!enabled) return
    const read = () => {
      const element = root.current
      if (!element || bubble.current?.contains(document.activeElement)) return
      const next = live.current.source.pick(element, live.current.macros)
      if (!live.current.open) setPassage(next)
      else if (next) { setPassage(next); setFocusing((n) => n + 1) }
      else live.current.leave()
    }
    const down = (event: PointerEvent) => {
      pointerDown.current = true
      const target = event.target instanceof Element ? event.target : null
      kept.current = !!target && (!!bubble.current?.contains(target) || !!target.closest(`${DRAFT_CHIP}, ${MARGIN_NOTE}`))
      // In the conversation, the pointer may draw a new passage (read once it is released); elsewhere (the message
      // box, Send) the bubble closes at once, so that an edit is saved before what the click does.
      if (kept.current || !live.current.open) return
      if (target && root.current?.contains(target)) setDrawing(true)
      else live.current.leave()
    }
    const up = () => {
      pointerDown.current = false
      setDrawing(false)
      if (!kept.current) window.setTimeout(read)
    }
    const changed = () => { if (!pointerDown.current && !kept.current) read() }
    const key = () => { kept.current = false }
    document.addEventListener('pointerdown', down, true)
    document.addEventListener('keydown', key, true)
    document.addEventListener('pointerup', up, true)
    // Captured: a text field's selection (a file in the editor) is said by events at the field itself, which some
    // browsers do not pass on to the document.
    document.addEventListener('selectionchange', changed, true)
    document.addEventListener('select', changed, true)
    return () => {
      document.removeEventListener('pointerdown', down, true)
      document.removeEventListener('keydown', key, true)
      document.removeEventListener('pointerup', up, true)
      document.removeEventListener('selectionchange', changed, true)
      document.removeEventListener('select', changed, true)
    }
  }, [enabled, root])
  useEffect(() => { if (!enabled) close() }, [enabled, close])

  // A chip clicked: its passage is found again, brought into view and marked, and the bubble opens with its comment.
  // An edit that ends elsewhere (the chip removed, the message sent) closes the bubble.
  const edited = useRef<ReplyQuote | null>(null)
  useEffect(() => {
    const element = root.current
    if (!editing || !element) {
      if (edited.current) { edited.current = null; close() }
      return
    }
    if (edited.current && live.current.open) live.current.commit(edited.current)
    edited.current = editing
    const found = live.current.source.locate(editing, element, document.querySelector(`${DRAFT_CHIP} [aria-expanded="true"]`), live.current.macros)
    if (!found) { live.current.onEditEnd(); return }
    window.getSelection()?.removeAllRanges()
    setPassage(found)
    setComment(editing.comment)
    setOpen(true)
    setFocusing((n) => n + 1)
    if (found.place.under(element)) found.place.bringIntoView(element)
  }, [editing, root, close])

  // The button and the bubble follow the passage when the conversation scrolls or the window changes size.
  useEffect(() => {
    if (!passage) return
    const move = () => setMoved((n) => n + 1)
    window.addEventListener('scroll', move, true)
    window.addEventListener('resize', move)
    return () => { window.removeEventListener('scroll', move, true); window.removeEventListener('resize', move) }
  }, [passage])

  // A file of the linked folder is drawn by another editor when the Assistant changes it: the bubble goes on in that one.
  useEffect(() => {
    const element = root.current
    if (!open || !passage || !element || !('folder' in passage.where) || passage.place.under(element)) return
    const found = live.current.source.locate(quoteOf(passage, ''), element, bubble.current, live.current.macros)
    if (found) setPassage(found)
  })

  // While the comment is typed, the passage stays marked (the browser's selection leaves it for the field).
  useEffect(() => {
    if (open && !drawing && passage?.marked) return passage.place.mark()
  }, [open, drawing, passage])

  // The bubble's height as drawn (it grows with the comment), for its place; a first guess until it is measured.
  const [height, setHeight] = useState(0)
  const scroller = root.current
  const view = scroller && passage && passage.place.under(scroller) ? scroller.getBoundingClientRect() : null
  const place = enabled && passage ? placeOf(passage.place.rects(), open ? 520 : 120, height || (open ? 120 : 40), view, passage.upward, open) : null
  const drawn = !!place
  useLayoutEffect(() => {
    const element = bubble.current
    if (!drawn || !element) { setHeight(0); return }
    const measure = () => setHeight(element.offsetHeight)
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(element)
    return () => observer?.disconnect()
  }, [drawn, open])
  // The field takes the focus, its caret at the end, once the bubble is on screen (after a scroll to an edited passage).
  const shown = open && !!place
  useEffect(() => {
    const element = field.current
    if (!shown || !element) return
    element.focus({ preventScroll: true })
    element.setSelectionRange(element.value.length, element.value.length)
  }, [shown, focusing])

  if (!passage || !place) return null
  const quote = quoteOf(passage, comment.trim())
  const plain = !('reply' in passage.where)
  const finish = () => { window.getSelection()?.removeAllRanges(); dismiss() }
  const add = () => { onQuote(withSpot(quote, passage.spot)); finish() }
  const save = () => { if (editing) onEdit(editing, withSpot(quote, passage.spot)); finish() }
  const remove = () => { if (editing) onEdit(editing, null); finish() }
  const canSend = sendable && !!quote.comment && !editing
  // In the click or the shortcut itself: what follows may first save the file.
  const reply = () => { if (canSend) { onSend({ ...quote, comment: '' }, quote.comment, desktopTurn(quote.comment)); finish() } }
  const keys = (event: ReactKeyboardEvent) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss() }
    else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (editing) { if (!event.metaKey && !event.ctrlKey) save() }
      else if (event.metaKey || event.ctrlKey) reply()
      else add()
    }
  }
  const sendKeys = MAC ? '⌘↵' : 'Ctrl+↵'
  return createPortal(open
    ? <div ref={bubble} className="reply-quote-bubble" role="dialog" aria-label={editing ? 'Edit your comment on this passage' : 'Reply to this passage'}
      style={place} onKeyDown={keys}>
      <Excerpt text={passage.text} plain={plain} />
      <div className="reply-quote-row">
        <textarea ref={field} className="reply-quote-field" rows={1} value={comment} placeholder={source.placeholder}
          aria-label="Your comment or reply about this passage" onChange={(event) => setComment(event.target.value)} />
        {editing
          ? <>
            <TipButton label="Remove from message" onClick={remove}><TrashIcon size={18} /></TipButton>
            <TipButton label="Save" keys="↵" onClick={save} primary><CheckIcon size={18} /></TipButton>
          </>
          : <>
            <TipButton label="Add to message" keys="↵" onClick={add}><CommentAddIcon size={18} /></TipButton>
            <TipButton label="Send reply" keys={sendKeys} send onClick={reply} disabled={!canSend} primary><ReplyIcon size={18} /></TipButton>
          </>}
      </div>
    </div>
    : <div ref={bubble} className="reply-quote-pop" style={place}>
      <button type="button" className="btn btn-small reply-quote-button" onClick={() => { setOpen(true); setFocusing((n) => n + 1) }}
        onPointerDown={(event) => event.preventDefault() /* keeps the selection */}>
        Reply <ReplyIcon size={15} /></button>
    </div>, document.body)
}

/** Scrolls the conversation to a quoted reply. */
const showReply = (index: number) =>
  document.querySelector<HTMLElement>(`[data-reply="${index}"]`)?.firstElementChild?.scrollIntoView({ behavior: 'smooth', block: 'center' })

/** Opens a quoted file in the viewer at the passage's lines. */
const inGit = ({ folder, file, version }: FileQuote) => {
  if (!version || folder === undefined) return false
  const now = placeNow(folder, file)
  openAlone(gitDiffId(version === 'changes:before' ? 'changes' : 'staged', now.folder, now.path))
  return true
}
export const showFileQuote = (quote: FileQuote) =>
  inGit(quote) || openViewer({ ...quoteTarget(quote), lines: { start: quote.start[0], end: quote.end[0] } })

/** Opens a quoted file to edit its quote, when the viewer does not show it already: the Reply bubble of the file then
 * brings the passage into view (no lines given: they would be selected in the editor, and become the passage). */
export const openFileQuote = (quote: FileQuote) => {
  if (inGit(quote)) return
  const shown = parse(window.location.hash).viewer
  if (fileTabKey({ viewer: shown }) !== quotedKey(quote)) openViewer(quoteTarget(quote))
}

/** "name.tex, line 12", "name.tex, lines 12–14": where a quoted passage of a file is. */
export const fileQuotePlace = (quote: FileQuote) => (quote.file.split('/').pop() || quote.file)
  + (quote.folder === undefined ? ', ' : ` in the linked folder ${quote.folder_name}, `)
  + (quote.start[0] === quote.end[0] ? `line ${quote.start[0]}` : `lines ${quote.start[0]}–${quote.end[0]}`)
  + (quote.version ? { 'changes:before': ' before the changes', 'staged:before': ' in the last commit', 'staged:after': ' as staged' }[quote.version] ?? '' : '')

/** The passage and the comment in full, for a chip's hover title. */
const fullQuote = (quote: ReplyQuote) => (isFileQuote(quote) ? fileQuotePlace(quote) + '\n' : '')
  + `“${quote.text}”` + (quote.comment ? '\n\n' + quote.comment : '')

/** One quote as a chip: its comment's first words (the passage's, without a comment), the end cut by an ellipsis. */
function Chip({ quote, title, onOpen, expanded, children }: {
  quote: ReplyQuote; title: string; onOpen: () => void; expanded?: boolean; children?: ReactNode
}) {
  const words = (quote.comment || quote.text.replace(/`{3,}\S*/g, '')).replace(/\s+/g, ' ').trim()
  const file = isFileQuote(quote)
  return <div className={'reply-quote-chip' + (quote.comment ? '' : ' reply-quote-chip-passage') + (expanded ? ' reply-quote-chip-open' : '')}
    data-quote-draft={expanded === undefined ? undefined : ''}>
    <button type="button" className="reply-quote-chip-main" title={fullQuote(quote) + '\n\n' + title} aria-label={title}
      aria-expanded={expanded} onClick={onOpen}>
      {file ? <FileIcon size={14} /> : quote.comment ? <CommentIcon size={14} /> : <ReplyIcon size={14} />}
      <span className="reply-quote-chip-words">{words}</span>
    </button>
    {children}
  </div>
}

/** The passages quoted in the message being written, side by side, each removable; a click edits one (`onEdit`). */
export function QuoteChips({ quotes, editing, onEdit, onRemove, disabled }: {
  quotes: ReplyQuote[]; editing: ReplyQuote | null; onEdit: (quote: ReplyQuote) => void; onRemove: (index: number) => void; disabled: boolean
}) {
  if (!quotes.length) return null
  return <div className="reply-quotes reply-quotes-draft" role="group" aria-label="Passages quoted in your next message">
    {quotes.map((quote, index) => <Chip key={index} quote={quote} title="Edit this comment and its passage"
      expanded={quote === editing} onOpen={() => onEdit(quote)}>
      <button type="button" className="chip-remove" disabled={disabled} aria-label="Remove this quoted passage"
        onClick={() => onRemove(index)}><CloseIcon size={13} /></button>
    </Chip>)}
  </div>
}

/** The passages a sent message quoted, above it, side by side: a click shows the passage in its reply or its file. */
export function QuotedPassages({ quotes }: { quotes: ReplyQuote[] }) {
  return <div className="reply-quotes" role="group" aria-label="Passages quoted in this message">
    {quotes.map((quote, index) => isFileQuote(quote)
      ? <Chip key={index} quote={quote} title="Open this passage in its file" onOpen={() => showFileQuote(quote)} />
      : <Chip key={index} quote={quote} title="Show this passage in its reply" onOpen={() => showReply(quote.reply)} />)}
  </div>
}
