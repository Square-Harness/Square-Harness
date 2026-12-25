// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useState, type ReactNode } from 'react'
import { api, apiFetch, fileDownloadUrl, type TranscriptItem } from '../api'
import { citationChat, openFile, openResult, openViewer, useRoute } from '../router'
import { useApp, useTick } from '../store'
import { hasDraft } from '../views/FileView'
import { DownloadIcon } from './Icons'

type Outputs = NonNullable<TranscriptItem['outputs']>

function saveBlob(blob: Blob, name: string) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

/** The text of a proof or a review as LaTeX and, where LaTeX is installed, as the PDF made from it. */
export function DocumentDownloads({ base }: { base: string }) {
  const { status } = useApp()
  const chat = citationChat(useRoute()), query = chat ? '?chat=' + chat : ''
  const [making, setMaking] = useState(false)
  const [note, setNote] = useState<{ text: string; failed?: boolean } | null>(null)
  const pdf = async () => {
    setMaking(true)
    setNote(null)
    try {
      const response = await apiFetch(base + '/download.pdf' + query)
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || 'the interface gave no reason')
      const named = response.headers.get('Content-Disposition')?.split('"')[1]
      const missing = response.headers.get('X-Square-Unprintable')?.trim()
      saveBlob(await response.blob(), named || 'document.pdf')
      if (missing) setNote({ text: `The PDF lacks some characters, which LaTeX does not have here: ${missing}. The .tex keeps them.` })
    } catch (reason) {
      setNote({ text: `The PDF could not be made: ${(reason as Error).message}`, failed: true })
    } finally {
      setMaking(false)
    }
  }
  return <>
    <a className="btn" href={base + '/download.tex' + query} download title="Download the text as LaTeX (.tex)">.tex</a>
    {status?.latex && <button type="button" className="btn" disabled={making} onClick={() => void pdf()} title="Make a PDF of the text and download it">{making ? 'Making the PDF…' : 'PDF'}</button>}
    {note && <span className={note.failed ? 'small' : 'small muted'} style={note.failed ? { color: 'var(--red)' } : undefined} role={note.failed ? 'alert' : 'status'}>{note.text}</span>}
  </>
}

/** Whether the outputs are a write-up's or a summary's (a PDF, its LaTeX, its sources archive), not a folder document's. */
export const writeupFiles = (outputs?: TranscriptItem['outputs'] | null) =>
  !!outputs && !outputs.document && !outputs.revision && !!(outputs.pdf || outputs.source || outputs.download)

/** A write-up's, summary's or review's actions on its card. A write-up or a summary has three, each shown when it has
 * something to open: View the PDF (its compiled PDF), View .tex (its main LaTeX file) and Download all (.zip) (its sources
 * archive), the first two in the file viewer, where the .tex is edited, compiled and quoted like a file of the folder
 * (it is copied into the folder at the first of these: FileView's WriteupSource). A review keeps its own downloads
 * after View. `lead`: the first action is the card's filled button; while the work runs it is not (Open in notebook
 * is). */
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
        title={'Open ' + outputs.download + ', to read, edit and compile it'} aria-label={'View .tex: ' + outputs.download}>View .tex</button>}
      {outputs.download && <NewerVersion job={job} />}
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

/** A write-up's files are kept with its job until the user edits its LaTeX in the viewer, compiles it or replies to a
 * passage of it: it is then copied into the folder (FileView's WriteupSource), and View the PDF and .tex open that
 * copy. When the write-up has a newer version than the copy (its review or its resumed writing finished after the
 * copy), Copy the new version puts it in the folder: in place of a copy left unchanged, in a new file beside an
 * edited one. */
function NewerVersion({ job }: { job: string }) {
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
  const update = async () => {
    setBusy(true); setError(''); setNote('')
    try {
      const result = await api.writeupToFolder(job, chat, { update: true })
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
    {copy.tex && copy.outdated && <button type="button" className="btn btn-small" disabled={busy} onClick={() => void update()}
      title={`The write-up changed after ${name} was copied into your folder: put its new version there (your changes, if any, are kept)`}>
      {busy ? 'Copying…' : 'Copy the new version'}</button>}
    {note && <span className="muted small" role="status">{note}</span>}
    {error && <span className="small" style={{ color: 'var(--red)' }} role="alert">{error}</span>}
  </>
}

/** Whether a card's outputs include a document to download. */
export const hasDocument = (outputs?: TranscriptItem['outputs'] | null) =>
  !!outputs && !!(outputs.document || outputs.pdf || outputs.source || outputs.download || outputs.review || outputs.bib)

/** A document the Document worker saved in the folder (paths relative to the open folder). The file is already
 * the user's, so opening it is the first action; a LaTeX document also has its PDF. The downloads follow, quieter.
 * `lead` (a revision's View changes) comes first and is then the main action. `brief`: the two main ones only. */
export function DocumentActions({ outputs, lead, brief }: { outputs: NonNullable<TranscriptItem['outputs']>; lead?: ReactNode; brief?: boolean }) {
  const { status } = useApp()
  const [pdfError, setPdfError] = useState('')
  if (!outputs.document) return null
  const prefix = status?.workspace_path ? status.workspace_path + '/' : ''
  const file = prefix + outputs.document
  const pdf = typeof outputs.pdf === 'string' ? prefix + outputs.pdf : null
  // A past card records a path. A different PDF may have taken its place.
  const usePdf = async (path: string, download: boolean) => {
    const location = window.location.href
    setPdfError('')
    const found = await api.syncForward(file, 1, hasDraft(file)).catch(() => null)
    if (location !== window.location.href) return
    if (!found?.ok || found.pdf !== path || !found.pdf_sha) {
      // Never without a word: what was asked for is a PDF, and it is the source that opens, or nothing.
      setPdfError((found?.note || 'The PDF made with this version is no longer in the folder.') + (download ? '' : ' Its source is open instead.'))
      if (!download) openFile(file)
      return
    }
    if (!download) { openViewer({ kind: 'file', path, pdfSha: found.pdf_sha }); return }
    try {
      const response = await apiFetch(fileDownloadUrl(path, found.pdf_sha))
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || 'The PDF could not be downloaded.')
      const blob = await response.blob()
      if (location !== window.location.href) return
      saveBlob(blob, path.split('/').pop() || 'document.pdf')
    } catch (reason) {
      setPdfError((reason as Error).message)
    }
  }
  const name = outputs.document.split('/').pop()
  const suffix = name?.includes('.') ? '.' + name.split('.').pop() : 'file'
  const failure = pdfError && <span className="small" style={{ color: 'var(--red)' }} role="alert">{pdfError}</span>
  // The head of the worker's page has the two main ones; all of them are in its Details and on its card.
  if (brief) return <>
    {lead}
    {pdf && !outputs.revision ? <button type="button" className="btn" onClick={() => void usePdf(pdf, false)}>View the PDF</button>
      : <button type="button" className="btn" onClick={() => openFile(file)} title={'Open ' + name}>{outputs.revision ? 'View file' : 'View'}</button>}
    {!outputs.revision && <a className="btn" href={fileDownloadUrl(file)} download={name} title={'Download ' + name} aria-label={'Download ' + name}>Download {suffix}</a>}
    {failure}
  </>
  return <>
    {lead}
    {/* A compiled document is read in its PDF. */}
    {pdf && !lead && <button type="button" className="btn btn-small btn-primary" onClick={() => void usePdf(pdf, false)}>View the PDF</button>}
    <button type="button" className={'btn btn-small' + (lead || pdf ? '' : ' btn-primary')} onClick={() => openFile(file)} title={'Open ' + name}>{lead ? 'View file' : pdf ? 'View ' + suffix : 'View'}</button>
    {pdf && lead && <button type="button" className="btn btn-small" onClick={() => void usePdf(pdf, false)}>View the PDF</button>}
    <a className="btn btn-small btn-quiet document-download" href={fileDownloadUrl(file)} download={name} title={'Download ' + name}
      aria-label={'Download ' + name}><DownloadIcon size={14} /> Download {suffix}</a>
    {pdf && <button type="button" className="btn btn-small btn-quiet document-download" onClick={() => void usePdf(pdf, true)}
      title="Download the PDF"><DownloadIcon size={14} /> Download PDF</button>}
    {failure}
  </>
}
