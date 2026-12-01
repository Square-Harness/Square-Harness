// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useMemo, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from 'react'
import { normalizeMathBlocks } from '../mathtext'
import { lineAt, noteBlocks, type NoteBlock } from '../notes'
import { ErrorNote } from './common'
import { Markdown } from './Markdown'
import { Square } from './Square'
import './Notes.css'

/** A question asked about a block from the notes, shown under that block until its turn ends (`task`, the Assistant
 * turn or queued message that answers it; `seen` once it was seen running). */
export type AskedQuestion = { id: string; start: number; source: string; question: string; state: 'sending' | 'working' | 'error'
  error?: string; task?: string; seen?: boolean; sent: number }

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

/**
 * Markdown notes rendered block by block (notes.ts): a double-click opens the editor at that line, a task box is
 * ticked in the file, and with `onAsk` each block has an Ask button on hover that opens a writing zone under it.
 * The question goes to the notes' own conversation; it is shown under its block while it is answered.
 */
export function NotesDocument({ text, onEdit, onToggle, onAsk, asked = [], onDismiss }: {
  text: string
  onEdit: (line: number) => void
  onToggle: (line: number) => void
  onAsk?: (block: NoteBlock, question: string) => Promise<void>
  asked?: AskedQuestion[]
  onDismiss?: (id: string) => void
}) {
  const blocks = useMemo(() => noteBlocks(text), [text])
  const prepared = useMemo(() => normalizeMathBlocks(blocks.map((block) => block.text)), [blocks])
  const [asking, setAsking] = useState<number | null>(null)
  if (!blocks.length) return <p className="muted notes-empty" onDoubleClick={() => onEdit(1)}>This file is empty. Double-click to write.</p>
  const edit = (event: MouseEvent<HTMLDivElement>, block: NoteBlock) => {
    if (event.target instanceof Element && event.target.closest('button, a, input, textarea, .notes-ask-zone, .notes-asked')) return
    const box = event.currentTarget.getBoundingClientRect()
    window.getSelection()?.removeAllRanges()  // the double-click selected a word of the rendering
    onEdit(lineAt(block, (event.clientY - box.top) / Math.max(1, box.height)))
  }
  const tick = (event: MouseEvent<HTMLDivElement>, block: NoteBlock) => {
    const input = event.target instanceof Element ? event.target.closest('input.task-box') : null
    if (!input) return
    event.preventDefault()
    const boxes = Array.from(event.currentTarget.querySelectorAll('input.task-box'))
    const line = block.tasks[boxes.indexOf(input)]
    if (line !== undefined) onToggle(line)
  }
  return (
    <div className="notes">
      {blocks.map((block, index) => {
        const questions = asked.filter((item) => item.start === block.start || item.source === block.source)
        return (
          <div key={index} className={`notes-block notes-${block.kind}` + (asking === index ? ' notes-block-asking' : '')}
            data-line={block.start} onDoubleClick={(event) => edit(event, block)} onClick={(event) => tick(event, block)}>
            {onAsk && asking !== index && <button type="button" className="notes-ask" onClick={() => setAsking(index)}
              title="Ask Square Harness about this block">Ask</button>}
            <Markdown prepared tasks>{prepared[index]}</Markdown>
            {questions.map((item) => <AskedMarker key={item.id} item={item} onDismiss={onDismiss} />)}
            {onAsk && asking === index && <AskZone onCancel={() => setAsking(null)}
              onSend={async (question) => { await onAsk(block, question); setAsking(null) }} />}
          </div>
        )
      })}
    </div>
  )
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
