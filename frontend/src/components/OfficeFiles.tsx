// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useState } from 'react'
import { fileRawUrl, PDF_FIT, type OfficeCell, type OfficeFormat, type OfficeOutput, type OfficePreview, type OfficeSource, type OfficeTable } from '../api'
import { displayPath } from '../format'
import { officeOutputId } from '../outputs'
import { openFile, openResult, useRoute, viewHref } from '../router'
import { useApp } from '../store'
import { DownloadIcon, FileIcon, PanelRightIcon } from './Icons'
import './OfficeFiles.css'

const FORMAT_NAME: Record<OfficeFormat, string> = { docx: 'Word document', xlsx: 'Excel workbook', pdf: 'PDF document' }

export function OfficeOutputCards({ outputs }: { outputs: OfficeOutput[] }) {
  return <ul className="office-files" aria-label="Generated files">{outputs.map(output => (
    <li key={output.id} className={'office-file office-file-' + output.format}>
      <span className="office-file-mark"><FileIcon size={20} /></span>
      <div className="office-file-title">
        <strong>{output.name}</strong>
        <small>{FORMAT_NAME[output.format]}{output.status === 'draft' ? ' · Draft' : ''}</small>
      </div>
      <div className="office-file-actions">
        <button type="button" className="btn btn-quiet btn-small" aria-label={'Preview ' + output.name}
          onClick={() => openResult(officeOutputId(output.id))}><PanelRightIcon size={16} /> Preview</button>
        <a className="btn btn-small" aria-label={'Download ' + output.name} href={output.url} download={output.name}>
          <DownloadIcon size={16} /> Download
        </a>
      </div>
    </li>
  ))}</ul>
}

function cellText(value: OfficeCell | undefined) {
  return value == null ? '' : String(value)
}

function columnName(index: number) {
  let name = ''
  for (let column = index + 1; column > 0; column = Math.floor((column - 1) / 26)) {
    name = String.fromCharCode(65 + (column - 1) % 26) + name
  }
  return name
}

function SheetTable({ table, label, spreadsheet = false }: { table: OfficeTable; label: string; spreadsheet?: boolean }) {
  const { headers = [], rows, range } = table
  const width = Math.max(headers.length, ...rows.map(row => row.length))
  if (!width) return null
  const firstColumn = range?.match(/^([A-Z]+)\d/i)?.[1]?.toUpperCase() || 'A'
  const start = Array.from(firstColumn).reduce((column, letter) => column * 26 + letter.charCodeAt(0) - 64, 0) - 1
  const columns = Array.from({ length: width }, (_, index) => headers[index] || columnName(start + index))
  const startRow = table.start_row ?? (range ? Number(range.match(/\d+/)?.[0] || 1) : headers.length ? 2 : 1)
  return <div className="office-table-scroll" role="region" aria-label={label} tabIndex={0}>
    <table className="office-table">
      <caption className="sr-only">{label}</caption>
      {(spreadsheet || headers.length > 0) && <thead><tr>
        {spreadsheet && <td className="office-row-number" />}
        {columns.map((column, index) => <th key={index} scope="col">{column}</th>)}
      </tr></thead>}
      <tbody>{rows.map((row, index) => <tr key={index}>
        {spreadsheet && <th scope="row" className="office-row-number">{startRow + index}</th>}
        {columns.map((_, column) => <td key={column} className={typeof row[column] === 'number' ? 'office-number' : undefined}>
          {cellText(row[column])}
        </td>)}
      </tr>)}</tbody>
    </table>
  </div>
}

function WorkbookChart({ sheet }: { sheet: OfficeTable }) {
  const { headers, rows } = sheet
  if (headers?.length !== 2 || !headers[0] || !headers[1]) return null
  const data = rows.filter(row => row.some(value => value != null && value !== ''))
  if (data.length < 2 || data.length > 8) return null
  const entries: { label: string; value: number }[] = []
  for (const [label, value, ...rest] of data) {
    if (typeof label !== 'string' || !label.trim() || /^(?:(?:grand |sub)?total|somme|sous-total)(?:\b|\s|$)/i.test(label.trim()) ||
        typeof value !== 'number' || !Number.isFinite(value) || value < 0 || rest.some(cell => cell != null && cell !== '') ||
        entries.some(entry => entry.label === label.trim())) return null
    entries.push({ label: label.trim(), value })
  }
  const maximum = Math.max(...entries.map(entry => entry.value))
  if (maximum === 0) return null
  return <figure className="office-chart">
    <figcaption>{headers[1]} by {headers[0]}</figcaption>
    <ul>{entries.map(({ label, value }) => <li key={label}>
      <span>{label}</span>
      <div className="office-chart-track" aria-hidden="true"><div style={{ width: `${100 * (value / maximum)}%` }} /></div>
      <strong className="office-number">{value}</strong>
    </li>)}</ul>
  </figure>
}

type LoadSheet = (sheet: string, offset: number) => Promise<OfficePreview>

function WorkbookPreview({ preview, loadSheet }: { preview: OfficePreview; loadSheet?: LoadSheet }) {
  const [selected, setSelected] = useState('')
  const [page, setPage] = useState<{ preview: OfficePreview; offsets: number[] } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const current = page?.preview || preview
  const offsets = page?.offsets || [0]
  const sheets = current.sheets || []
  const sheet = sheets.find(item => item.name === selected) || sheets[0]
  const names = loadSheet && current.sheet_names?.length ? current.sheet_names : sheets.map(item => item.name)
  const next = current.next_offset
  const truncated = current.row_count !== undefined && !!sheet && sheet.rows.length < current.row_count
  const open = async (name: string, sequence: number[]) => {
    if (!loadSheet) { setSelected(name); return }
    setBusy(true)
    setError('')
    try {
      setPage({ preview: await loadSheet(name, sequence[sequence.length - 1]), offsets: sequence })
      setSelected(name)
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'The worksheet preview could not be opened.') }
    finally { setBusy(false) }
  }
  return <>
    {!!current.totals?.length && <dl className="office-totals" aria-label="Workbook totals">{current.totals.map(({ label, value }, index) => (
      <div key={index}><dt>{label}</dt><dd className="office-number">{value}</dd></div>
    ))}</dl>}
    {sheet ? <>
      <div className="office-sheet-head">
        {names.length > 1 ? <label>Sheet <select disabled={busy} value={sheet.name} onChange={event => void open(event.target.value, [0])}>
          {names.map(name => <option key={name}>{name}</option>)}
        </select></label> : <h3>{sheet.name}</h3>}
        {sheet.range && <span className="muted small">{sheet.range}</span>}
      </div>
      {error && <p className="error-note" role="alert">{error}</p>}
      {sheet.rows.length ? <SheetTable table={sheet} label={sheet.name} spreadsheet /> : <p className="muted">This sheet has no rows in the preview.</p>}
      {!!current.formulas?.length && <details className="work-fold">
        <summary>Formulas in this range</summary>
        <FormValues fields={current.formulas.map(({ cell, formula }) => ({ name: cell, value: formula }))} />
      </details>}
      {loadSheet && !!current.warnings?.length && <ul className="warning-note office-warnings">
        {current.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
      </ul>}
      {!truncated && next == null && offsets.length === 1 && <WorkbookChart sheet={sheet} />}
      {truncated && <p className="muted small">Showing {sheet.rows.length} of {current.row_count} rows.</p>}
      {loadSheet && (offsets.length > 1 || next != null) && <div className="office-file-actions">
        <button type="button" className="btn btn-quiet btn-small" disabled={busy || offsets.length === 1}
          onClick={() => void open(sheet.name, offsets.slice(0, -1))}>Previous rows</button>
        <button type="button" className="btn btn-quiet btn-small" disabled={busy || next == null}
          onClick={() => { if (next != null) void open(sheet.name, [...offsets, next]) }}>Next rows</button>
      </div>}
      {busy && <p className="muted small" role="status">Loading worksheet…</p>}
    </> : <p className="muted">No worksheet preview is available.</p>}
  </>
}

function FormValues({ fields }: { fields: NonNullable<OfficePreview['fields']> }) {
  return <dl className="office-fields">{fields.map(({ name, value }, index) => <div key={index}>
    <dt>{name}</dt><dd>{value == null || value === '' ? <span className="muted">Blank</span> : cellText(value)}</dd>
  </div>)}</dl>
}

const WORD_HEADINGS = ['h3', 'h4', 'h5', 'h6'] as const

function WordParagraph({ text, style }: { text: string; style?: string }) {
  const name = style?.trim().toLowerCase()
  if (name === 'title') return <h2 className="office-doc-title">{text}</h2>
  if (name === 'subtitle') return <p className="office-doc-subtitle">{text}</p>
  const level = name?.match(/^heading\s*([1-9])$/)?.[1]
  if (level) {
    const Heading = WORD_HEADINGS[Math.min(Number(level) - 1, WORD_HEADINGS.length - 1)]
    return <Heading className="office-doc-heading">{text}</Heading>
  }
  return <p>{text}</p>
}

function OfficeSources({ sources }: { sources: OfficeSource[] }) {
  const workspace = useApp().status?.workspace_path
  const route = useRoute()
  const links = new Map<string, { path: string; label: string; page?: number }>()
  for (const source of sources) {
    const page = source.page && source.page > 0 && /\.pdf$/i.test(source.path) ? source.page : undefined
    const locator = page ? 'page ' + page : [source.sheet, source.range].filter(Boolean).join('!')
    const label = [displayPath(source.path), locator].filter(Boolean).join(' · ')
    const path = workspace ? workspace + '/' + source.path : source.path
    links.set(path + '\0' + locator, { label, path, page })
  }
  return <details className="work-fold office-sources">
    <summary>Sources</summary>
    <ul>{[...links].map(([key, { path, label, page }]) => <li key={key}>{page
      ? <a href={fileRawUrl(path) + '#page=' + page} target="_blank" rel="noopener noreferrer">{label}</a>
      : <a href={viewHref(route, path)} onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        openFile(path)
      }}>{label}</a>}</li>)}</ul>
  </details>
}

export function OfficeFilePreview({ format, name, preview, pdfUrl, warnings = [], loadSheet, sources }: {
  format: OfficeFormat; name: string; preview?: OfficePreview; pdfUrl?: string; warnings?: string[]; loadSheet?: LoadSheet; sources?: OfficeSource[]
}) {
  const notices = [...new Set([...warnings, ...(loadSheet ? [] : preview?.warnings || [])])]
  const paragraphs = preview?.paragraphs?.flatMap((text, index) => text.trim() ? [{ text, style: preview.paragraph_styles?.[index] }] : [])
  const fields = preview?.fields || []
  const tables = preview?.tables || []
  const pdfInformation = format === 'pdf' && (fields.length > 0 || (!pdfUrl && !!preview?.pages?.length))
  return <>
    {(preview || notices.length > 0 || !!sources?.length) && <div className={'office-preview' + (pdfUrl ? ' office-preview-pdf' : '')}>
      {notices.length > 0 && <ul className="warning-note office-warnings">{notices.map(notice => <li key={notice}>{notice}</li>)}</ul>}
      {format === 'xlsx' && preview && <WorkbookPreview preview={preview} loadSheet={loadSheet} />}
      {format === 'docx' && preview && <>
        {!!(paragraphs?.length || tables.length) && <div className="office-paper" aria-label="Document content">
          {paragraphs?.map((paragraph, index) => <WordParagraph key={index} {...paragraph} />)}
          {tables.map((table, index) => <SheetTable table={table} label={'Document table ' + (index + 1)} key={index} />)}
        </div>}
        {fields.length > 0 && <details className="work-fold" open={!paragraphs?.length && !tables.length}>
          <summary>Template fields</summary><FormValues fields={fields} />
        </details>}
        {!paragraphs?.length && !fields.length && !tables.length && <p className="muted">No document text is available for preview.</p>}
      </>}
      {pdfInformation && <>
        {fields.length > 0 && <details className="work-fold" open={!pdfUrl}>
          <summary>Form fields</summary><FormValues fields={fields} />
        </details>}
        {!pdfUrl && preview?.pages?.map(page => <div key={page.number} className="office-paper">
          <h3>Page {page.number}{page.method === 'ocr' && <small className="muted"> · OCR</small>}</h3>
          <p>{page.text || 'No readable text on this page.'}</p>
        </div>)}
      </>}
      {preview?.next_offset != null && !pdfUrl && !loadSheet && <p className="muted small">The preview shows part of this file.</p>}
      {!!sources?.length && <OfficeSources sources={sources} />}
    </div>}
    {pdfUrl && <iframe className="file-view-frame" title={name} src={pdfUrl + PDF_FIT} />}
    {!pdfUrl && (!preview || (format === 'pdf' && !pdfInformation)) && <p className="muted file-view-note">Preview unavailable. Download the file to open it.</p>}
  </>
}
