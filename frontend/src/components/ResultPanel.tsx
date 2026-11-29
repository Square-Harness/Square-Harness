// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { Chat } from '../api'
import { ago } from '../format'
import { closeFile } from '../router'
import { ViewerPanel, ViewerHead } from '../views/FileView'
import { MathMacrosProvider } from './Markdown'
import { PendingReview, ResultDocument, useChatOutputs } from './OutputsTab'
import { ChangesPanel } from './Changes'

/**
 * A document an agent produced (a write-up's PDF or LaTeX, a review, a BibTeX file, a figure), opened in the file
 * viewer beside the conversation like any other file: its file name on top, then the document alone.
 */
export function ResultPanel({ chat, id }: { chat: Chat; id: string }) {
  if (id.startsWith('changes:')) {
    // The changes a Revise worker made: read from the conversation's own versions, not from its results' index.
    const revision = id.slice('changes:'.length)
    const card = chat.transcript.findIndex(item => item.role === 'route' && item.outputs?.revision === revision)
    return <ChangesPanel key={revision} chat={chat} revision={revision} card={card < 0 ? null : card} />
  }
  return <ResultView chat={chat} id={id} />
}

function ResultView({ chat, id }: { chat: Chat; id: string }) {
  const { outputs, pendingReview, loaded, error } = useChatOutputs(chat, id)
  const output = outputs.find(item => item.id === id || item.aliases.includes(id))
  const name = output?.fileName || output?.name || (pendingReview ? 'Literature review' : 'Document')
  const meta = output ? [output.producer, output.time ? 'saved ' + ago(output.time) : ''].filter(Boolean).join(' · ') : ''
  return <ViewerPanel label={name}>
    <ViewerHead name={name} meta={meta} download={output?.download} downloadName={output?.fileName} onClose={closeFile} />
    <div className="file-view">
      <MathMacrosProvider definitions={chat.math_macros}>
        {output ? <ResultDocument key={output.id} output={output} chat={chat.id} />
          : pendingReview ? <PendingReview url={pendingReview} />
          : <p role="status" className="muted">{error || (loaded ? 'This document is unavailable in this conversation.' : 'Loading the document…')}</p>}
      </MathMacrosProvider>
    </div>
  </ViewerPanel>
}
