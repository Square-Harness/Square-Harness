// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { ReactNode } from 'react'
import { api, fileDownloadUrl, type TranscriptItem } from '../api'
import { openFile } from '../router'
import { useApp } from '../store'
import { DownloadIcon } from './Icons'

/** The files a finished write-up, summary or literature review can be downloaded as. The first is the primary one. */
export function JobDownloads({ job, outputs, partial = false }: {
  job: string; outputs: NonNullable<TranscriptItem['outputs']>
  /** A review stopped before the end: its download says it is partial. */
  partial?: boolean
}) {
  return <>
    {outputs.pdf && <a className="btn btn-small btn-primary" href={api.researchPdfDownloadUrl(job)} download>Download PDF</a>}
    {outputs.source && <a className={'btn btn-small' + (outputs.pdf ? '' : ' btn-primary')} href={api.researchSourceUrl(job)} download={outputs.source}>Sources (.zip)</a>}
    {outputs.download && <a className={'btn btn-small' + (outputs.pdf || outputs.source ? '' : ' btn-primary')} href={api.researchTexUrl(job)} download={outputs.download} title="Only the main LaTeX file. Images and template files must be beside it to compile; use Sources (.zip) for the complete bundle.">Main .tex only</a>}
    {outputs.download && outputs.body && <a className="btn btn-small" href={api.researchBodyUrl(job)} download={outputs.body} title="The text alone, without preamble, title or bibliography: paste it into your paper or \input it. Definitions it needs are listed at its top.">Body .tex</a>}
    {outputs.review && <a className="btn btn-small btn-primary" href={api.reviewMarkdownUrl(job)} download>{partial ? 'Download partial review (.md)' : 'Download review (.md)'}</a>}
    {outputs.bib && <a className={'btn btn-small' + (outputs.review ? '' : ' btn-primary')} href={outputs.review ? api.reviewBibtexUrl(job) : api.researchBibDownloadUrl(job)} download>BibTeX (.bib)</a>}
  </>
}

/** Whether a card's outputs include a document to download. */
export const hasDocument = (outputs?: TranscriptItem['outputs'] | null) =>
  !!outputs && !!(outputs.document || outputs.pdf || outputs.source || outputs.download || outputs.review || outputs.bib)

/** A document the Document worker saved in the folder (paths relative to the open folder). The file is already
 * the user's, so opening it is the first action; a LaTeX document also has its PDF. The downloads follow, quieter.
 * `lead` (a revision's View changes) comes first and is then the main action. */
export function DocumentActions({ outputs, lead }: { outputs: NonNullable<TranscriptItem['outputs']>; lead?: ReactNode }) {
  const { status } = useApp()
  if (!outputs.document) return null
  const prefix = status?.workspace_path ? status.workspace_path + '/' : ''
  const file = prefix + outputs.document
  const pdf = typeof outputs.pdf === 'string' ? prefix + outputs.pdf : null
  const name = outputs.document.split('/').pop()
  const suffix = name?.includes('.') ? '.' + name.split('.').pop() : 'file'
  return <>
    {lead}
    <button type="button" className={'btn btn-small' + (lead ? '' : ' btn-primary')} onClick={() => openFile(file)} title={'Open ' + name}>{lead ? 'View file' : 'View'}</button>
    {pdf && <button type="button" className="btn btn-small" onClick={() => openFile(pdf)}>View PDF</button>}
    <a className="btn btn-small btn-quiet document-download" href={fileDownloadUrl(file)} download={name} title={'Download ' + name}
      aria-label={'Download ' + name}><DownloadIcon size={14} /> {suffix}</a>
    {pdf && <a className="btn btn-small btn-quiet document-download" href={fileDownloadUrl(pdf)} download title="Download the PDF"
      aria-label="Download the PDF"><DownloadIcon size={14} /> .pdf</a>}
  </>
}
