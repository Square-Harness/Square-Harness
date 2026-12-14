// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { normalizeMathBlocks } from '../mathtext'
import { blocksAround, lineAt, noteBlocks, type NoteBlock } from '../notes'
import type { Passage } from '../selections'
import { EditorMargin, useMarginMode } from './CodeEditor'
import { ErrorNote } from './common'
import { Markdown } from './Markdown'
import { Square } from './Square'
import './Notes.css'

/** A question asked about a block from the notes, shown under that block until its turn ends (`task`, the Assistant
 * turn or queued message that answers it; `seen` once it was seen running). */
export type AskedQuestion = { id: string; start: number; source: string; question: string; state: 'sending' | 'working' | 'error'
  error?: string; task?: string; seen?: boolean; sent: number
  /** Asked about passages selected in a text file (DocumentAsk.tsx) rather than a block of notes. */
  passages?: Pick<Passage, 'start' | 'end'>[] }

// The questions asked from each file, kept while the viewer is replaced (opening the conversation beside the notes).
const askedByPath = new Map<string, AskedQuestion[]>()
const askedListeners = new Set<() => void>()
const NONE: AskedQuestion[] = []
const subscribeAsked = (listener: () => void) => { askedListeners.add(listener); return () => { askedListeners.delete(listener) } }

export function useAsked(path: string) {
  return useSyncExternalStore(subscribeAsked, () => askedByPath.get(path) || NONE)
}

export function updateAsked(path: string, update: (list: AskedQuestion[]) => AskedQuestion[]) {
  const next = update(askedByPath.get(path) || NONE)
  if (next.length) askedByPath.set(path, next)
  else askedByPath.delete(path)
  askedListeners.forEach((listener) => listener())
}

/** A block of the notes being edited in place: its lines in the text, and the line the caret opened on. */
export type NotesCell = { start: number; end: number; caret?: number }

/**
 * Markdown notes rendered block by block (notes.ts). A double-click edits that block alone, in place (`cell`, given
 * by the viewer, which holds the text and saves it), the others staying rendered, as a notebook's cells do; without
 * `onCell` it opens the whole source at that line (`onEdit`). A task box is ticked in the file, and with `onAsk` each
 * block has an Ask button on hover that opens a writing zone under it. The question goes to the notes' own
 * conversation; it is shown under its block while it is answered. With `margin`, the notes leave a margin on their
 * right for `overlay` (the comments of passages quoted with Reply, FileQuote.tsx), wide or narrow as the editor's.
 */
export function NotesDocument({ text, onEdit, onToggle, onAsk, asked = [], onDismiss, cell, onCell, onCellText, onCellClose, overlay, margin = false }: {
  text: string
  onEdit: (line: number) => void
  onToggle: (line: number) => void
  onAsk?: (block: NoteBlock, question: string) => Promise<void>
  asked?: AskedQuestion[]
  onDismiss?: (id: string) => void
  cell?: NotesCell | null
  /** A double-click on `block`, at its line `line`: edit it in place. */
  onCell?: (block: NoteBlock, line: number) => void
  /** The new source of the block edited in place. */
  onCellText?: (source: string) => void
  /** Leave the block edited in place (the viewer saves its changes and shows it rendered again). */
  onCellClose?: () => void
  overlay?: ReactNode
  margin?: boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  const marginMode = useMarginMode(host, margin)
  const parts = useMemo(() => cell ? blocksAround(text, cell.start, cell.end) : { before: noteBlocks(text), source: '', after: [] },
    [text, cell?.start, cell?.end])
  const blocks = useMemo(() => [...parts.before, ...parts.after], [parts])
  const prepared = useMemo(() => normalizeMathBlocks(blocks.map((block) => block.text)), [blocks])
  // The block asked about, by its first line: a block's place in the list changes when the one edited in place closes.
  const [asking, setAsking] = useState<number | null>(null)
  if (!blocks.length && !cell) return <div ref={host}><p className="muted notes-empty" onDoubleClick={() => onEdit(1)}>This file is empty. Double-click to write.</p></div>
  const edit = (event: MouseEvent<HTMLDivElement>, block: NoteBlock) => {
    if (event.target instanceof Element && event.target.closest('button, a, input, textarea, .notes-ask-zone, .notes-asked')) return
    const box = event.currentTarget.getBoundingClientRect()
    window.getSelection()?.removeAllRanges()  // the double-click selected a word of the rendering
    const line = lineAt(block, (event.clientY - box.top) / Math.max(1, box.height))
    if (onCell) onCell(block, line)
    else onEdit(line)
  }
  const tick = (event: MouseEvent<HTMLDivElement>, block: NoteBlock) => {
    const input = event.target instanceof Element ? event.target.closest('input.task-box') : null
    if (!input) return
    event.preventDefault()
    const boxes = Array.from(event.currentTarget.querySelectorAll('input.task-box'))
    const line = block.tasks[boxes.indexOf(input)]
    if (line !== undefined) onToggle(line)
  }
  const editor = cell && <NoteCell key={'cell:' + cell.start} source={parts.source} start={cell.start} caret={cell.caret}
    onChange={(source) => onCellText?.(source)} onClose={() => onCellClose?.()} />
  return (
    <div ref={host} className={'notes-host' + (marginMode ? ' notes-margin-' + marginMode : '')}>
    <div className="notes">
      {cell && !parts.before.length && editor}
      {blocks.map((block, index) => {
        const questions = asked.filter((item) => item.start === block.start || item.source === block.source)
        const open = asking === block.start
        const shown = (
          <div key={block.start} className={`notes-block notes-${block.kind}` + (open ? ' notes-block-asking' : '')}
            data-line={block.start} data-end={block.end} onDoubleClick={(event) => edit(event, block)} onClick={(event) => tick(event, block)}>
            {onAsk && !open && <button type="button" className="btn btn-primary notes-ask"
              onClick={() => { if (cell) onCellClose?.(); setAsking(block.start) }}
              title="Ask Square Harness about this block">Ask</button>}
            <Markdown prepared tasks>{prepared[index]}</Markdown>
            {questions.map((item) => <AskedMarker key={item.id} item={item} onDismiss={onDismiss} />)}
            {onAsk && open && <AskZone onCancel={() => setAsking(null)}
              onSend={async (question) => { await onAsk(block, question); setAsking(null) }} />}
          </div>
        )
        // The block edited in place comes after the blocks before it.
        return cell && index === parts.before.length - 1 ? [shown, editor] : shown
      })}
    </div>
    <EditorMargin.Provider value={marginMode}>{overlay}</EditorMargin.Provider>
    </div>
  )
}

/**
 * The source of one block, edited in place among the rendered notes: it grows with its text and opens with the caret
 * on the line double-clicked. Escape or Shift+Enter leaves it (`onClose`: the viewer saves it), as a click elsewhere
 * does.
 */
function NoteCell({ source, start, caret, onChange, onClose }: {
  source: string; start: number; caret?: number; onChange: (source: string) => void; onClose: () => void
}) {
  const area = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const field = area.current
    if (!field) return
    field.style.height = 'auto'
    field.style.height = field.scrollHeight + 2 + 'px'
  }, [source])
  useEffect(() => {
    const field = area.current
    if (!field) return
    const before = source.split('\n').slice(0, Math.max(0, (caret ?? start) - start))
    const at = before.reduce((count, line) => count + line.length + 1, 0)
    field.focus({ preventScroll: true })
    field.setSelectionRange(at, at)
  }, [])  // once, when the block opens
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape' || (event.key === 'Enter' && event.shiftKey && !event.nativeEvent.isComposing)) {
      event.preventDefault()
      event.stopPropagation()  // Escape shows the block; it does not close the notebook
      onClose()
    }
  }
  const lines = source.split('\n').length
  return <div className="notes-cell">
    <textarea ref={area} className="notes-cell-input" value={source} spellCheck={false} rows={Math.max(1, lines)}
      aria-label={lines > 1 ? `Lines ${start}–${start + lines - 1} of the notes` : `Line ${start} of the notes`}
      onChange={(event) => onChange(event.target.value)} onKeyDown={keys} />
    <p className="muted small notes-cell-hint">Click elsewhere, Escape or Shift+Enter saves it and shows the block (Ctrl+S saves and stays).</p>
  </div>
}

/** The writing zone under a block: Enter asks (Shift+Enter starts a new line), Escape closes it. */
function AskZone({ onSend, onCancel }: { onSend: (question: string) => Promise<void>; onCancel: () => void }) {
  const [question, setQuestion] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const send = async () => {
    if (!question.trim() || sending) return
    setSending(true); setError('')
    try {
      await onSend(question.trim())
    } catch (reason) {
      setError((reason as Error).message)
      setSending(false)
    }
  }
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send() }
    if (event.key === 'Escape') { event.preventDefault(); onCancel() }
  }
  return (
    <div className="notes-ask-zone">
      <textarea className="text-input notes-ask-input" autoFocus rows={3} value={question} disabled={sending}
        aria-label="Your question or request about this block" placeholder="Ask about this block, or ask to change it…"
        onChange={(event) => setQuestion(event.target.value)} onKeyDown={keys} />
      <div className="notes-ask-actions">
        <span className="muted small">Answered in this file's conversation; changes appear here.</span>
        <button type="button" className="btn btn-quiet btn-small" disabled={sending} onClick={onCancel}>Cancel</button>
        <button type="button" className="btn btn-primary btn-small" disabled={sending || !question.trim()} onClick={() => void send()}>
          {sending ? 'Sending…' : 'Ask'}</button>
      </div>
      <ErrorNote>{error}</ErrorNote>
    </div>
  )
}

function AskedMarker({ item, onDismiss }: { item: AskedQuestion; onDismiss?: (id: string) => void }) {
  const status = item.state === 'sending' ? 'Sending…' : item.state === 'working' ? 'Working on it in the conversation' : item.error || 'Not sent'
  return (
    <div className={'notes-asked notes-asked-' + item.state} role="status">
      <Square variant={item.state === 'error' ? 'error' : 'running'} size={13} />
      <span className="notes-asked-question">{item.question}</span>
      <span className="notes-asked-status">{status}</span>
      {item.state === 'error' && onDismiss && <button type="button" className="link-btn" onClick={() => onDismiss(item.id)}>Dismiss</button>}
    </div>
  )
}
