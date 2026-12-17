// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { Fragment, useCallback, useState, type ReactNode } from 'react'
import type { OfficeCell, OfficeFormat, OfficeOutput, OfficePage, OfficePreview, OfficeSource, OfficeTable } from '../api'
import { displayPath } from '../format'
import { officeOutputId, officeVersion } from '../outputs'
import { openResult, openViewer, useRoute, viewerHref, type ViewerTarget } from '../router'
import { useApp } from '../store'
import { DownloadIcon, FileIcon, PanelRightIcon } from './Icons'
import { PdfView } from './PdfView'
import { ErrorNote } from './common'
import './OfficeFiles.css'

/** A deliverable PDF is always a filled copy of the form the user attached. */
const FORMAT_NAME: Record<OfficeFormat, string> = { docx: 'Word document', xlsx: 'Excel workbook', pdf: 'Filled PDF form' }

export function OfficeOutputCards({ outputs }: { outputs: OfficeOutput[] }) {
  return <ul className="office-files" aria-label="Generated files">{outputs.map(output => {
    const notice = output.preview?.warnings?.[0] || output.warnings?.[0]
    return <li key={output.id} className={'office-file office-file-' + output.format}>
      <span className="office-file-mark"><FileIcon size={20} /></span>
      <div className="office-file-title">
        <strong>{output.name}</strong>
        <small>{[FORMAT_NAME[output.format], officeVersion(output), output.status === 'draft' ? 'Draft' : ''].filter(Boolean).join(' · ')}</small>
      </div>
      <div className="office-file-actions">
        <button type="button" className="btn btn-quiet btn-small" aria-label={'Preview ' + output.name}
          onClick={() => openResult(officeOutputId(output.id))}><PanelRightIcon size={16} /> Preview</button>
        <a className="btn btn-small" aria-label={'Download ' + output.name} href={output.url} download={output.name}>
          <DownloadIcon size={16} /> Download
        </a>
      </div>
      {notice && <p className="office-file-notice">To check: {notice}</p>}
    </li>
  })}</ul>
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

function columnIndex(name: string) {
  return Array.from(name.toUpperCase()).reduce((column, letter) => column * 26 + letter.charCodeAt(0) - 64, 0) - 1
}

/** Clip merged cells to this window. A continuation names its anchor without copying its value. */
function mergedCells(table: OfficeTable, first: number, width: number) {
  const top = table.start_row ?? 1
  const spans = new Map<number, { rowSpan: number; colSpan: number; title: string; continued?: string } | null>()
  for (const range of table.merges || []) {
    const match = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i.exec(range)
    if (!match) continue
    const row = Number(match[2]) - top, column = columnIndex(match[1]) - first
    const left = Math.max(0, column), start = Math.max(0, row)
    const right = Math.min(width, columnIndex(match[3]) - first + 1)
    const end = Math.min(table.rows.length, Number(match[4]) - top + 1)
    for (let r = start; r < end; r++) {
      for (let c = left; c < right; c++) {
        spans.set(r * width + c, r === start && c === left
          ? { rowSpan: end - start, colSpan: right - left, title: 'Merged cells ' + range,
              continued: row < 0 || column < 0 ? 'Merged with ' + match[1] + match[2] : undefined }
          : null)
      }
    }
  }
  return spans
}

/** A table of a Word document: its rows as they are, the first one not assumed to be a header. */
function DocumentTable({ table, label }: { table: OfficeTable; label: string }) {
  const width = Math.max(0, ...table.rows.map(row => row.length))
  if (!width) return null
  const merges = mergedCells(table, 0, width)
  return <div className="office-table-scroll" role="region" aria-label={label} tabIndex={0}>
    <table className="office-table">
      <caption className={table.source ? undefined : 'sr-only'}>{table.source || label}</caption>
      <tbody>{table.rows.map((row, index) => <tr key={index}>
        {Array.from({ length: width }, (_, column) => {
          const merge = merges.get(index * width + column)
          return merge === null ? null : <td key={column} rowSpan={merge?.rowSpan} colSpan={merge?.colSpan} title={merge?.title}>
            {merge?.continued ?? cellText(row[column])}
          </td>
        })}
      </tr>)}</tbody>
    </table>
  </div>
}

type GridCell = { value: OfficeCell | undefined; formula?: string }
type GridRow = { number: number; cells: GridCell[]; strong?: boolean } | { gap: string }

/**
 * The sheet as a spreadsheet shows it: lettered columns, numbered rows, the header in row 1 and the total in the
 * row the file has it. A preview kept with a generated workbook holds its first data rows and its totals; a page
 * read from a file holds the cells themselves.
 */
function sheetGrid(sheet: OfficeTable, preview: OfficePreview): { first: number; width: number; rows: GridRow[] } {
  const first = sheet.range ? columnIndex(sheet.range.match(/^([A-Z]+)\d/i)?.[1] || 'A') : 0
  const start = sheet.start_row ?? (sheet.range ? Number(sheet.range.match(/\d+/)?.[0] || 1) : sheet.headers?.length ? 2 : 1)
  const formulas = new Map((preview.formulas || []).map(item => [item.cell.toUpperCase(), item.formula]))
  const rows: GridRow[] = []
  if (sheet.headers?.length) rows.push({ number: start - 1, strong: true, cells: sheet.headers.map(value => ({ value })) })
  sheet.rows.forEach((row, index) => rows.push({ number: start + index, cells: row.map((value, column) => (
    { value, formula: value == null ? formulas.get(columnName(first + column) + (start + index)) : undefined })) }))
  if (sheet.headers?.length && preview.row_count !== undefined) {
    const hidden = preview.row_count - sheet.rows.length
    if (hidden > 0) rows.push({ gap: hidden === 1 ? '1 more row' : hidden + ' more rows' })
    const totals = preview.totals || []
    if (totals.length) {
      const cells: GridCell[] = sheet.headers.map(() => ({ value: null }))
      const label = sheet.headers.findIndex(header => !totals.some(total => total.label === header))
      if (label >= 0) cells[label] = { value: preview.total_label ?? 'Total' } // Older files used this literal.
      for (const total of totals) {
        const column = sheet.headers.indexOf(total.label)
        if (column >= 0) cells[column] = { value: Number.isFinite(Number(total.value)) ? Number(total.value) : total.value }
      }
      rows.push({ number: preview.row_count + 2, strong: true, cells })
    }
  }
  const width = Math.max(1, ...rows.map(row => 'cells' in row ? row.cells.length : 0))
  return { first, width, rows }
}

function SheetGrid({ sheet, preview }: { sheet: OfficeTable & { name: string }; preview: OfficePreview }) {
  const { first, width, rows } = sheetGrid(sheet, preview)
  const merges = mergedCells(sheet, first, width)
  return <div className="office-table-scroll" role="region" aria-label={sheet.name} tabIndex={0}>
    <table className="office-table office-grid">
      <caption className="sr-only">{sheet.name}</caption>
      <thead><tr>
        <td className="office-row-number" />
        {Array.from({ length: width }, (_, index) => <th key={index} scope="col">{columnName(first + index)}</th>)}
      </tr></thead>
      <tbody>{rows.map((row, index) => 'gap' in row
        ? <tr key={index} className="office-grid-gap"><th scope="row" className="office-row-number">⋮</th><td colSpan={width}>{row.gap}</td></tr>
        : <tr key={index} className={row.strong ? 'office-grid-strong' : undefined}>
          <th scope="row" className="office-row-number">{row.number}</th>
          {Array.from({ length: width }, (_, column) => {
            const merge = merges.get(index * width + column)
            if (merge === null) return null
            const cell = row.cells[column]
            return <td key={column} rowSpan={merge?.rowSpan} colSpan={merge?.colSpan}
              title={merge?.title ?? (cell?.formula ? 'The file holds no saved result for this formula' : undefined)}
              className={cell?.formula ? 'office-formula' : typeof cell?.value === 'number' ? 'office-number' : undefined}>
              {merge?.continued ?? cell?.formula ?? cellText(cell?.value)}
            </td>
          })}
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
    if (typeof label !== 'string' || !label.trim() ||
        typeof value !== 'number' || !Number.isFinite(value) || value < 0 || rest.some(cell => cell != null && cell !== '') ||
        entries.some(entry => entry.label === label.trim())) return null
    entries.push({ label: label.trim(), value })
  }
  const maximum = Math.max(...entries.map(entry => entry.value))
  if (maximum === 0) return null
  return <figure className="office-chart">
    <figcaption>{headers[1]} · {headers[0]}</figcaption>
    <ul>{entries.map(({ label, value }) => <li key={label}>
      <span>{label}</span>
      <div className="office-chart-track" aria-hidden="true"><div style={{ width: `${100 * (value / maximum)}%` }} /></div>
      <strong className="office-number">{value}</strong>
    </li>)}</ul>
  </figure>
}

/** A page of the file read again: the rows (or Word paragraphs) after `offset`, of one sheet for a workbook. */
export type LoadOfficePage = (page: OfficePage) => Promise<OfficePreview>

function WorkbookPreview({ preview, load }: { preview: OfficePreview; load?: LoadOfficePage }) {
  const [page, setPage] = useState<{ preview: OfficePreview; offsets: number[]; columns: number[] } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const current = page?.preview || preview
  const offsets = page?.offsets || [0]
  const columns = page?.columns || [current.column_offset ?? 0]
  const sheet = current.sheets?.[0]
  const names = (load && current.sheet_names?.length ? current.sheet_names : current.sheets?.map(item => item.name)) || []
  const next = current.next_offset
  const nextColumn = current.next_column_offset
  const totals = preview.totals || []
  // The preview kept with a generated workbook holds its first rows; the file itself is read for the rest.
  const partial = !page && current.row_count !== undefined && !!sheet && sheet.rows.length < current.row_count
  const open = async (name: string, rows = [0], cols = [0]) => {
    if (!load) return
    setBusy(true)
    setError('')
    try {
      const result = await load({ offset: rows[rows.length - 1], column_offset: cols[cols.length - 1], sheet: name })
      setPage({ preview: result, offsets: rows, columns: cols })
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'The worksheet could not be opened.') }
    finally { setBusy(false) }
  }
  if (!sheet) return <>
    <p className="muted">No worksheet preview is available.</p>
    <ErrorNote>{error}</ErrorNote>
    {load && names.length > 0 && <div><button type="button" className="btn btn-small" disabled={busy}
      onClick={() => void open(names[0])}>{busy ? 'Loading…' : 'Open worksheet'}</button></div>}
  </>
  return <>
    {totals.length > 0 && <dl className="office-totals" aria-label="Workbook totals">{totals.map(({ label, value }, index) => (
      <div key={index}><dt>{preview.total_label || 'Σ'} · {label}</dt><dd className="office-number">{value}</dd></div>
    ))}</dl>}
    <div className="office-sheet-head">
      {names.length > 1 ? <label>Sheet <select disabled={busy} value={sheet.name} onChange={event => void open(event.target.value)}>
        {names.map(name => <option key={name}>{name}</option>)}
      </select></label> : <h3>{sheet.name}</h3>}
      {sheet.range && <span className="muted small">{sheet.range}</span>}
    </div>
    <ErrorNote>{error}</ErrorNote>
    {sheet.rows.length || sheet.headers?.length ? <SheetGrid key={sheet.name + ':' + columns.length} sheet={sheet} preview={current} /> : <p className="muted">This sheet has no rows here.</p>}
    {!page && totals.some(total => total.formula) && <p className="muted small office-caption">
      {totals.length === 1 ? 'The total is a live formula' : 'The totals are live formulas'} in the file
      ({totals.filter(total => total.formula).map(total => `${total.cell} ${total.formula}`).join(', ')}).
      {' '}The displayed {totals.length === 1 ? 'value was' : 'values were'} checked when the file was written.
    </p>}
    {!!current.formulas?.length && <details className="work-fold">
      <summary>Formulas in these rows</summary>
      <FormValues fields={current.formulas.map(({ cell, formula }) => ({ name: cell, value: formula }))} />
    </details>}
    {!!current.warnings?.length && <ul className="warning-note office-warnings">
      {current.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
    </ul>}
    {current.chart && !partial && !page && <WorkbookChart sheet={sheet} />}
    {(partial || offsets.length > 1 || next != null || columns.length > 1 || nextColumn != null) && <div className="office-file-actions office-pager">
      {partial && <>
        <span className="muted small">Showing the first {sheet.rows.length} of {current.row_count} rows.</span>
        {load && <button type="button" className="btn btn-quiet btn-small" disabled={busy} onClick={() => void open(sheet.name)}>Show all rows</button>}
      </>}
      {load && (offsets.length > 1 || next != null) && <>
        <button type="button" className="btn btn-quiet btn-small" disabled={busy || offsets.length === 1}
          onClick={() => void open(sheet.name, offsets.slice(0, -1), columns)}>Previous rows</button>
        <button type="button" className="btn btn-quiet btn-small" disabled={busy || next == null}
          onClick={() => { if (next != null) void open(sheet.name, [...offsets, next], columns) }}>Next rows</button>
      </>}
      {load && (columns.length > 1 || nextColumn != null) && <>
        <button type="button" className="btn btn-quiet btn-small" disabled={busy || columns.length === 1}
          onClick={() => void open(sheet.name, offsets, columns.slice(0, -1))}>Previous columns</button>
        <button type="button" className="btn btn-quiet btn-small" disabled={busy || nextColumn == null}
          onClick={() => { if (nextColumn != null) void open(sheet.name, offsets, [...columns, nextColumn]) }}>Next columns</button>
      </>}
      {busy && <span className="muted small" role="status">Loading…</span>}
    </div>}
  </>
}

function FormValues({ fields }: { fields: NonNullable<OfficePreview['fields']> }) {
  return <dl className="office-fields">{fields.map(({ name, value }, index) => <div key={index}>
    <dt>{name}</dt><dd>{value == null || value === '' ? <span className="muted">Blank</span> : value === true ? 'Checked' : value === false ? 'Not checked' : cellText(value)}</dd>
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

/** Paragraphs and tables in the order of the document (each carries the number of its block). */
function wordBlocks(pages: OfficePreview[]) {
  const blocks: { order: number; key: string; node: ReactNode }[] = []
  const tables: OfficeTable[] = []
  pages.forEach((preview, page) => {
    preview.paragraphs?.forEach((text, index) => {
      if (text.trim()) blocks.push({ order: preview.paragraph_blocks?.[index] ?? index, key: `${page}p${index}`,
        node: <WordParagraph text={text} style={preview.paragraph_styles?.[index]} /> })
    })
    // A row boundary can cut through a vertical merge. Rejoin the parts of the same table as pages arrive.
    for (const table of preview.tables || []) {
      const previous = tables[tables.length - 1]
      if (table.block != null && previous?.block === table.block) {
        previous.rows.push(...table.rows)
        previous.merges = [...new Set([...(previous.merges || []), ...(table.merges || [])])]
      } else tables.push({ ...table, rows: [...table.rows] })
    }
  })
  tables.forEach((table, index) => blocks.push({ order: table.block ?? Number.MAX_SAFE_INTEGER, key: 't' + index,
    node: <DocumentTable table={table} label={'Document table ' + (index + 1)} /> }))
  return blocks.sort((a, b) => a.order - b.order)
}

function WordPreview({ preview, load }: { preview: OfficePreview; load?: LoadOfficePage }) {
  const [pages, setPages] = useState<OfficePreview[]>([preview])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const shortened = pages[0].preview_shortened
  const next = shortened ? 0 : pages[pages.length - 1].next_offset
  const blocks = wordBlocks(pages)
  const notices = [...new Set(pages.flatMap(page => page.warnings || []))].filter(note => !preview.warnings?.includes(note))
  const fields = preview.fields || []
  const more = async () => {
    if (!load || next == null) return
    setBusy(true)
    setError('')
    try { const page = await load({ offset: next }); setPages(loaded => shortened ? [page] : [...loaded, page]) }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'The rest of the document could not be opened.') }
    finally { setBusy(false) }
  }
  return <>
    {notices.length > 0 && <ul className="warning-note office-warnings">{notices.map(note => <li key={note}>{note}</li>)}</ul>}
    {blocks.length > 0 && <div className="office-paper" aria-label="Document content">
      {blocks.map(block => <Fragment key={block.key}>{block.node}</Fragment>)}
    </div>}
    <ErrorNote>{error}</ErrorNote>
    {next != null && <div className="office-file-actions office-pager">
      <span className="muted small">{shortened ? 'Some text was shortened in this preview.' : 'This is the beginning of the document.'}</span>
      {load ? <button type="button" className="btn btn-quiet btn-small" disabled={busy} onClick={() => void more()}>{busy ? 'Loading…' : shortened ? 'Show full text' : 'Show more'}</button>
        : <span className="muted small">Download it to read the rest.</span>}
    </div>}
    {fields.length > 0 && <details className="work-fold" open={!blocks.length}>
      <summary>Filled template fields</summary><FormValues fields={fields} />
    </details>}
    {!fields.length && !!preview.placeholders?.length && <details className="work-fold">
      <summary>Placeholders of this template</summary>
      <FormValues fields={preview.placeholders.map(({ name, count, fillable, fillable_count }) => ({ name: `{{${name}}}`,
        value: fillable === false ? 'Cannot be filled' : fillable_count != null && fillable_count < count
          ? `${fillable_count} of ${count} can be filled` : count === 1 ? 'Once' : count + ' times' }))} />
    </details>}
    {!blocks.length && !fields.length && <p className="muted">This document has no text to show.</p>}
  </>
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
    <summary>Files read for this result</summary>
    <ul>{[...links].map(([key, { path, label, page }]) => {
      // A PDF opens at the page read, in the app's viewer.
      const target: ViewerTarget = { kind: 'file', path, ...(page && { place: { page, y: 0 } }) }
      return <li key={key}><a href={viewerHref(route, target)} onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        openViewer(target)
      }}>{label}</a></li>
    })}</ul>
  </details>
}

/**
 * A Word, Excel or PDF file read for the viewer. `preview` is its first page; `load` reads the following ones
 * (more rows, another sheet, the rest of a document) from the file. A PDF is shown by the app's viewer (PdfView).
 */
export function OfficeFilePreview({ format, name, preview, pdfUrl, pagesUrl, warnings = [], load, sources }: {
  format: OfficeFormat; name: string; preview?: OfficePreview; pdfUrl?: string; warnings?: string[]; load?: LoadOfficePage; sources?: OfficeSource[]
  /** Where the server gives this Word or Excel file as its printed pages (a PDF made by LibreOffice). */
  pagesUrl?: string
}) {
  // A Word file opens as its pages when the server can make them: the document as it looks, not only its text.
  // A workbook opens as its table, which reads better than a printed sheet; its pages are one click away.
  const canPage = !!useApp().status?.office_pages && !!pagesUrl && (format === 'docx' || format === 'xlsx')
  const [chosen, setChosen] = useState<'pages' | 'text' | null>(null)
  const [pageError, setPageError] = useState('')
  const failed = useCallback((message: string) => {
    setPageError(message)
    setChosen('text')
  }, [])
  const mode = !canPage ? 'text' : chosen || (format === 'docx' ? 'pages' : 'text')
  const pages = mode === 'pages'
  // A workbook's warnings belong to the rows shown, and change with the sheet and the page.
  const notices = [...new Set([...warnings, ...(format === 'xlsx' ? [] : preview?.warnings || [])])]
  const fields = preview?.fields || []
  const pdfInformation = format === 'pdf' && (fields.length > 0 || (!pdfUrl && !!preview?.pages?.length))
  const frame = pages ? pagesUrl : pdfUrl
  return <>
    {canPage && <div className="sk-views office-modes" role="group" aria-label="How the file is shown">
      <button type="button" className="sk-view" aria-pressed={pages} onClick={() => { setPageError(''); setChosen('pages') }}>Pages</button>
      <button type="button" className="sk-view" aria-pressed={!pages} onClick={() => setChosen('text')}>{format === 'xlsx' ? 'Table' : 'Text'}</button>
    </div>}
    {pageError && !notices.includes(pageError) && <ErrorNote>Pages unavailable. {pageError}</ErrorNote>}
    {(preview || notices.length > 0 || !!sources?.length) && <div className={'office-preview' + (frame ? ' office-preview-pdf' : '')}>
      {notices.length > 0 && <ul className="warning-note office-warnings">{notices.map(notice => <li key={notice}>{notice}</li>)}</ul>}
      {preview && format !== 'pdf' && <div className="office-structured" hidden={pages}>
        {format === 'xlsx' ? <WorkbookPreview preview={preview} load={load} /> : <WordPreview preview={preview} load={load} />}
      </div>}
      {pdfInformation && <>
        {fields.length > 0 && <details className="work-fold" open={!pdfUrl}>
          <summary>Filled form fields</summary><FormValues fields={fields} />
        </details>}
        {!pdfUrl && preview?.pages?.map(page => <div key={page.number} className="office-paper">
          <h3>Page {page.number}{page.method === 'ocr' && <small className="muted"> · OCR</small>}</h3>
          <p>{page.text || 'No readable text on this page.'}</p>
        </div>)}
      </>}
      {!!sources?.length && <OfficeSources sources={sources} />}
    </div>}
    {frame && <PdfView key={frame} url={frame} name={name} version={frame} onFailure={pages ? failed : undefined} />}
    {!frame && (!preview || (format === 'pdf' && !pdfInformation)) && <p className="muted file-view-note">Preview unavailable. Download the file to open it.</p>}
  </>
}
