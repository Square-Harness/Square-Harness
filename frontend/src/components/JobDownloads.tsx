// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useState, type ReactNode } from 'react'
import { api, fileDownloadUrl, type TranscriptItem } from '../api'
import { citationChat, openFile, openResult, useRoute } from '../router'
import { useApp, useTick } from '../store'
import { DownloadIcon } from './Icons'

type Outputs = NonNullable<TranscriptItem['outputs']>

/** Whether the outputs are a write-up's or a summary's (a PDF, its LaTeX, its sources archive), not a folder document's. */
export const writeupFiles = (outputs?: TranscriptItem['outputs'] | null) =>
  !!outputs && !outputs.document && !outputs.revision && !!(outputs.pdf || outputs.source || outputs.download)

/** A write-up's, summary's or review's actions on its card. A write-up or a summary has three, each shown when it has
 * something to open: View the PDF (its compiled PDF), .tex (its main LaTeX file) and Download all (.zip) (its sources
 * archive), the first two in notebook tabs. Its files are kept with the job, not in the folder, so the .tex is shown
 * read-only; Edit in folder copies it into the folder to edit and compile it. A review keeps its own downloads after View. `lead`: the first action is the card's filled button; while
 * the work runs it is not (Open in notebook is). */
export function JobDownloads({ job, outputs, partial = false, view, lead = true }: {
  job: string; outputs: Outputs
  /** A review stopped before the end: its download says it is partial. */
  partial?: boolean
  /** The result View opens for a review; a write-up's View opens its PDF. */
  view?: string | null
  lead?: boolean
}) {
  const button = (first: boolean) => 'btn btn-small' + (lead && first ? ' btn-primary' : '')
  if (writeupFiles(outputs)) {
    // The job's results in this conversation: its PDF first (the result named after the job), then its LaTeX.
    return <>
      {outputs.pdf && <button type="button" className={button(true)} onClick={() => openResult(job)} title="Open the compiled PDF">View the PDF</button>}
      {outputs.download && <button type="button" className={button(!outputs.pdf)} onClick={() => openResult(job + ':tex')}
        title={'Open ' + outputs.download} aria-label={'Open ' + outputs.download}>.tex</button>}
      {outputs.download && <EditInFolder job={job} />}
      {outputs.source && <a className={button(!outputs.pdf && !outputs.download)} href={api.researchSourceUrl(job)} download={outputs.source}
        title={(outputs.pdf ? 'The PDF, the LaTeX' : 'The LaTeX') + ' and the code, figures and template files it needs, to compile it yourself'}>Download all (.zip)</a>}
    </>
  }
  return <>
    {view && <button type="button" className={button(true)} onClick={() => openResult(view)}>View</button>}
    {outputs.review && <a className={button(!view)} href={api.reviewMarkdownUrl(job)} download>{partial ? 'Download partial review (.md)' : 'Download review (.md)'}</a>}
    {outputs.bib && <a className={button(!view && !outputs.review)} href={outputs.review ? api.reviewBibtexUrl(job) : api.researchBibDownloadUrl(job)} download>BibTeX (.bib)</a>}
  </>
}

/** A write-up's files are kept with its job: Edit in folder copies its LaTeX into the folder (its PDF built there),
 * joins it to the conversation's files and opens it in the file viewer, where it is edited, compiled and revised like
 * any file of the folder. Once the copy exists the button is View file, which opens it as the user left it. When the
 * write-up has a newer version than the copy (its review or its resumed writing finished after the copy), Copy the
 * new version puts it in the folder: in place of a copy left unchanged, in a new file beside an edited one. */
function EditInFolder({ job }: { job: string }) {
  const chat = citationChat(useRoute())
  const files = useTick('files')
  const [copy, setCopy] = useState<{ tex: string | null; outdated: boolean }>({ tex: null, outdated: false })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  useEffect(() => {
    let live = true
    api.writeupCopy(job).then((value) => { if (live) setCopy(value) }, () => {})
    return () => { live = false }
  }, [job, files])
  const open = async (update: boolean) => {
    setBusy(true); setError(''); setNote('')
    try {
      const result = await api.writeupToFolder(job, chat, update)
      setCopy({ tex: result.tex, outdated: false })
      if (result.kept) setNote(`Your changes stay in ${result.kept.split('/').pop()}; the new version is ${result.tex.split('/').pop()}.`)
      openFile(result.tex)
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const name = copy.tex?.split('/').pop()
  return <>
    {copy.tex && copy.outdated && <button type="button" className="btn btn-small" disabled={busy} onClick={() => void open(true)}
      title={`The write-up changed after ${name} was copied: put its new version in the folder (your changes, if any, are kept)`}>
      {busy ? 'Copying…' : 'Copy the new version'}</button>}
    <button type="button" className="btn btn-small" disabled={busy} onClick={() => void open(false)}
      title={copy.tex ? `Open ${name}, the copy of this write-up in the folder${copy.outdated ? ' (an older version)' : ''}` : 'Copy the LaTeX into the folder, then edit and compile it there'}>
      {busy && !copy.tex ? 'Copying…' : copy.tex ? 'View file' : 'Edit in folder'}</button>
    {note && <span className="muted small" role="status">{note}</span>}
    {error && <span className="small" style={{ color: 'var(--red)' }} role="alert">{error}</span>}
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
    {pdf && <button type="button" className="btn btn-small" onClick={() => openFile(pdf)}>View the PDF</button>}
    <a className="btn btn-small btn-quiet document-download" href={fileDownloadUrl(file)} download={name} title={'Download ' + name}
      aria-label={'Download ' + name}><DownloadIcon size={14} /> {suffix}</a>
    {pdf && <a className="btn btn-small btn-quiet document-download" href={fileDownloadUrl(pdf)} download title="Download the PDF"
      ><DownloadIcon size={14} /> Download PDF</a>}
  </>
}
