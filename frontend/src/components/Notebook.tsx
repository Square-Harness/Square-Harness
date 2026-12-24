// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useMemo } from 'react'
import { colour, languageOf, languageOfFence, type Language } from '../highlight'
import { CopyButton, ErrorNote } from './common'
import { Markdown } from './Markdown'
import './Notebook.css'

/**
 * A Jupyter notebook (.ipynb) drawn in the file viewer, read-only: Markdown cells typeset with their mathematics, code
 * cells coloured in the kernel's language, and the outputs the file saved from its last run. Nothing is run. Of the
 * outputs, only inert kinds are drawn: text, Markdown, LaTeX, and PNG, JPEG, GIF or SVG pictures (an <img> runs no
 * script). HTML, JavaScript and widget outputs are never put in the page; a cell with nothing else says so. The file's
 * text stays the one the editor (Edit) and the model work on.
 */
type Json = Record<string, unknown>

const record = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {})
/** A notebook stores a text as a string or as a list of lines. */
const joined = (value: unknown) => Array.isArray(value) ? value.filter((line) => typeof line === 'string').join('')
  : typeof value === 'string' ? value : ''
/** Terminal colour codes in printed output and tracebacks (ESC [ … letter) are not text. */
const plain = (text: string) => text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
const PICTURES = ['image/png', 'image/jpeg', 'image/gif']

/** The kernel's language, from the notebook's metadata: its file extension, else its name. */
function kernelLanguage(metadata: Json): Language | null {
  const info = record(metadata.language_info)
  const kernel = record(metadata.kernelspec)
  if (typeof info.file_extension === 'string') {
    const language = languageOf('cell' + info.file_extension)
    if (language) return language
  }
  for (const name of [info.name, kernel.language]) {
    if (typeof name === 'string' && languageOfFence(name)) return languageOfFence(name)
  }
  return null
}

function parse(text: string): { cells: Json[]; language: Language | null } | { error: string } {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (reason) {
    return { error: 'This notebook is not valid JSON (' + (reason as Error).message + '). Edit shows its text.' }
  }
  const notebook = record(value)
  if (!Array.isArray(notebook.cells)) return { error: 'This file has no list of cells, so it is not a notebook Jupyter can open. Edit shows its text.' }
  return { cells: notebook.cells.map(record), language: kernelLanguage(record(notebook.metadata)) }
}

function Output({ output, linkBase }: { output: Json; linkBase: string }) {
  const kind = output.output_type
  if (kind === 'stream') {
    return <pre className={'nb-output' + (output.name === 'stderr' ? ' nb-stderr' : '')}>{plain(joined(output.text))}</pre>
  }
  if (kind === 'error') {
    const traceback = Array.isArray(output.traceback) ? output.traceback.filter((line) => typeof line === 'string').join('\n') : ''
    return <pre className="nb-output nb-stderr">{plain(traceback || `${joined(output.ename)}: ${joined(output.evalue)}`)}</pre>
  }
  if (kind !== 'execute_result' && kind !== 'display_data') return null
  const data = record(output.data)
  const picture = PICTURES.find((type) => typeof data[type] === 'string' || Array.isArray(data[type]))
  if (picture) return <img className="nb-picture" src={`data:${picture};base64,${joined(data[picture]).replace(/\s/g, '')}`} alt="Output picture" />
  if (data['image/svg+xml'] !== undefined) {
    return <img className="nb-picture" src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(joined(data['image/svg+xml']))} alt="Output picture" />
  }
  for (const type of ['text/markdown', 'text/latex']) {
    if (data[type] !== undefined) return <div className="nb-rich"><Markdown linkBase={linkBase}>{joined(data[type])}</Markdown></div>
  }
  if (data['text/plain'] !== undefined) return <pre className="nb-output">{plain(joined(data['text/plain']))}</pre>
  const kinds = Object.keys(data)
  return kinds.length ? <p className="muted small nb-hidden">An output of kind {kinds.join(', ')} is not shown here.</p> : null
}

function Cell({ cell, language, linkBase }: { cell: Json; language: Language | null; linkBase: string }) {
  const source = joined(cell.source)
  if (cell.cell_type === 'markdown') return <div className="nb-cell nb-markdown"><Markdown linkBase={linkBase}>{source}</Markdown></div>
  if (cell.cell_type !== 'code') return <div className="nb-cell"><pre className="nb-output">{source}</pre></div>
  const count = typeof cell.execution_count === 'number' ? cell.execution_count : null
  const outputs = Array.isArray(cell.outputs) ? cell.outputs.map(record) : []
  return (
    <div className="nb-cell nb-code-cell">
      <span className="nb-count" aria-label={count === null ? 'Not run' : `Run ${count}`}>[{count ?? ' '}]</span>
      <div className="nb-body">
        <div className="md-code nb-code">
          <pre><code dangerouslySetInnerHTML={{ __html: colour(source, language) }} /></pre>
          <div className="code-actions"><CopyButton className="code-copy" label="Copy" title="Copy this cell's code" text={source} /></div>
        </div>
        {outputs.map((output, index) => <Output key={index} output={output} linkBase={linkBase} />)}
      </div>
    </div>
  )
}

/** `linkBase`: the file's folder, relative to the open folder, where its relative links start. */
export function NotebookDocument({ text, linkBase }: { text: string; linkBase: string }) {
  const notebook = useMemo(() => parse(text), [text])
  if ('error' in notebook) return <ErrorNote>{notebook.error}</ErrorNote>
  if (!notebook.cells.length) return <p className="muted">This notebook has no cells.</p>
  return (
    <div className="notebook">
      <p className="muted small nb-note">The outputs are those saved in the file by its last run in Jupyter: the notebook is not run here.</p>
      {notebook.cells.map((cell, index) => <Cell key={index} cell={cell} language={notebook.language} linkBase={linkBase} />)}
    </div>
  )
}
