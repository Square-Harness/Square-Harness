// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useMemo } from 'react'
import type { Chat } from '../api'
import { ago } from '../format'
import { closeFile } from '../router'
import type { WorkOutput } from '../outputs'
import { useResultPlace } from '../resultPlaces'
import { FileViewer, ViewerPanel, ViewerHead, writeupPath, type WriteupSource } from '../views/FileView'
import { MathMacrosProvider } from './Markdown'
import { PendingReview, ResultDocument, useChatOutputs } from './OutputsTab'
import { ChangesPanel } from './Changes'
import { GitDiffPanel } from './GitDiff'
import { GitCommitPanel } from './GitGraph'
import { isCommit, isGitDiff } from '../git'
import { workerName } from '../modeCalls'

/**
 * A document an agent produced (a write-up's PDF or LaTeX, a review, a BibTeX file, a figure), opened in the file
 * viewer beside the conversation like any other file: its file name on top, then the document alone. A write-up's
 * LaTeX and PDF, kept with its job, are shown by the file viewer itself (WriteupFile), with what it offers for a file.
 */
export function ResultPanel({ chat, id }: { chat: Chat; id: string }) {
  if (id.startsWith('changes:')) {
    // The changes a Revise worker made: read from the conversation's own versions, not from its results' index.
    const revision = id.slice('changes:'.length)
    const card = chat.transcript.findIndex(item => item.role === 'route' && item.outputs?.revision === revision)
    return <ChangesPanel key={revision} chat={chat} revision={revision} card={card < 0 ? null : card} />
  }
  if (isGitDiff(id)) return <GitDiffPanel key={id} id={id} />
  if (isCommit(id)) return <GitCommitPanel key={id} id={id} />
  return <ResultView chat={chat} id={id} />
}

function ResultView({ chat, id }: { chat: Chat; id: string }) {
  const { outputs, pendingReview, loaded, error } = useChatOutputs(chat, id)
  const output = outputs.find(item => item.id === id || item.aliases.includes(id))
  const name = output?.fileName || output?.name || (pendingReview ? workerName('literature') : 'Document')
  const meta = output ? [output.producer, output.time ? 'saved ' + ago(output.time) : ''].filter(Boolean).join(' · ') : ''
  const writeup = output && writeupSource(output, outputs)
  if (writeup) return <WriteupFile key={writeup.job + ':' + writeup.part} source={writeup} />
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

/** A write-up's or a summary's LaTeX or PDF as the file viewer takes it (FileView's WriteupSource), from its results. */
function writeupSource(output: WorkOutput, outputs: WorkOutput[]): WriteupSource | null {
  if (!(output.mode === 'writeup' || output.mode === 'summarize') || !(output.kind === 'tex' || output.kind === 'pdf')) return null
  const of = (kind: 'tex' | 'pdf') => outputs.find(item => item.job === output.job && item.kind === kind)
  const tex = of('tex'), pdf = of('pdf')
  if (!tex?.url) return null  // a PDF without its LaTeX is read as any PDF result
  return { job: output.job, part: output.kind, texName: tex.fileName || 'writeup.tex', texUrl: tex.url, updated: output.time,
    ...(pdf?.url && { pdfName: pdf.fileName || 'writeup.pdf', pdfUrl: pdf.url, pdfDownload: pdf.download }) }
}

/** The file viewer on a write-up kept with its job, at the place the switch between its LaTeX and its PDF asked for. */
function WriteupFile({ source }: { source: WriteupSource }) {
  const place = useResultPlace(source.job + ':' + source.part)
  const name = source.part === 'pdf' ? source.pdfName! : source.texName
  const target = useMemo(() => ({ kind: 'file' as const, path: writeupPath(source.job, name), lines: place?.lines, place: place?.place }),
    [source.job, name, place])
  return <ViewerPanel label={'File ' + name}><FileViewer target={target} writeup={source} note={place} onClose={closeFile} /></ViewerPanel>
}
