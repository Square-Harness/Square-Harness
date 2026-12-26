// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useState } from 'react'
import { api, type Chat, type RecordEntry } from '../api'
import { plural } from '../format'
import { SearchIcon } from './Icons'
import { Square, type Variant } from './Square'
import { href } from '../router'
import { useApp, useTick } from '../store'
import { ErrorNote, useLoad } from './common'
import { Inline } from './Markdown'
import { workerName } from '../modeCalls'

const evidenceLabels: Record<string, [string, Variant]> = {
  'model-reviewed proof': ['Proofs: a second reader found no gap', 'reviewed'],
  'model-reviewed refutation': ['Refutations: a second reader found no gap', 'refuted'],
  'referee report': ['Review reports', 'complete'],
  'lead (model-written)': ['Exploratory leads', 'ready'],
  'source read': ['Sources read', 'complete'],
  'passages read': ['Sources with passages read', 'complete'],
  'abstract only': ['Sources known by their abstract only', 'uncertain'],
  'record only': ['Sources known by their record only', 'uncertain'],
  'ran': ['Numerical observations', 'complete'],
  'not reviewed': ['Awaiting review', 'waiting'],
  'review uncertain': ['Uncertain reviews', 'uncertain'],
  'objections found': ['Open objections', 'gap'],
  'located, place unconfirmed': ['Source located, passage unconfirmed', 'uncertain'],
  'failed run': ['Computations that failed', 'halted'],
  'stopped at the time limit': ['Computations stopped at the time limit', 'halted'],
  'superseded run': ['Computations replaced by a later run', 'waiting'],
  'model-reviewed, direction unknown': ['Reviewed, proof or refutation not recorded', 'reviewed'],
}

const qualifierLabels: Record<string, string> = {
  'worded by a model brief': 'Question formulated by the assistant',
  'relative to pinned context': 'Judged on the text and assumptions you gave',
  'bounded record': 'Partial experiment record',
  'legacy format': 'Earlier record format',
  'kept copy': 'Archived copy',
  'reviewed with the request outranking the brief': 'Judged against your request',
  'started in another project': 'Started in another project',
}

/** Qualifiers a reader can use; internal ones (identifiers, storage notes without a wording) are left out. */
const qualifiers = (entry: RecordEntry) => entry.qualifiers.map(item => qualifierLabels[item] || '').filter(Boolean)

/** `index`: the saved index the notebook already loaded (Contents shares it); without it the tab loads its own. */
export function RecordTab({ chat, onOutput, index }: { chat: Chat; onOutput: (id: string) => void; index?: { data: { entries: RecordEntry[] } | null; error: string; reload: () => void } }) {
  const { projects, chats } = useApp()
  const tick = useTick(chat.id)
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState('')
  const own = useLoad(() => index ? Promise.resolve(null) : api.index({ chat: chat.id }), [chat.id, chat.project_id, !!index], index ? 0 : tick)
  const { data, error, reload } = index || own
  const project = projects?.find(item => item.id === chat.project_id)
  const entries = data?.entries || []
  const needle = query.toLocaleLowerCase().trim()
  const visible = entries.filter(entry => (!mode || mode === entry.mode) && (!needle ||
    [entry.task.text, entry.summary, entry.status, ...entry.qualifiers].join(' ').toLocaleLowerCase().includes(needle)))
  const modes = [...new Set(entries.map(entry => entry.mode))].sort()
  const groups = new Map<string, RecordEntry[]>()
  for (const entry of visible) {
    const group = groups.get(entry.status)
    if (group) group.push(entry)
    else groups.set(entry.status, [entry])
  }
  function link(entry: RecordEntry) {
    const job = entry.job_id
    const id = entry.chat_id
    if (!id || !job) return null
    if (id === chat.id) return <button className="work-text-link" type="button"
      onClick={() => onOutput(job)}>Open its page <span aria-hidden="true">→</span></button>
    const source = chats?.find(item => item.id === id)
    return <a className="work-text-link" href={href(source?.kind || 'free', id, null, null, { tab: 'outputs', selected: job })}>
      Open in {source?.title || 'source conversation'}</a>
  }
  return <section className="work-tab-content work-evidence">
    <div className="work-section-head"><h3>{chat.project_id ? 'Findings of this project' : 'Findings of this conversation'}</h3>
      {data && <small>{plural(entries.length, 'entry', 'entries')}</small>}</div>
    {project && <p className="work-project-name">{project.name}</p>}
    {(entries.length > 1 || query || mode) && <div className="work-record-filter">
      <label className="work-search"><SearchIcon size={16} />
        <input className="text-input" aria-label="Search findings" placeholder="Search findings…" type="search"
          value={query} onChange={e => setQuery(e.target.value)} /></label>
      {modes.length > 1 && <select aria-label="Filter by method" value={mode} onChange={e => setMode(e.target.value)}>
        <option value="">All methods</option>{modes.map(m => <option key={m} value={m}>{workerName(m)}</option>)}
      </select>}
    </div>}
    <ErrorNote>{error}</ErrorNote>{error && <button type="button" className="btn btn-small" onClick={reload}>Retry</button>}
    {!data && !error && <p role="status">Loading findings…</p>}
    {data && !visible.length && <p className="empty-note">{entries.length ? 'No entries match this filter.' : 'What the agents establish, the sources they read and the experiments they run will be listed here, each with its status.'}</p>}
    {[...groups].map(([label, items]) => {
      const [group, mark] = evidenceLabels[label] || [label.charAt(0).toUpperCase() + label.slice(1), null]
      return <section key={label} className="work-record-group">
        <h4>{mark && <Square variant={mark} size={14} />}{group}</h4>
        <ul className="work-record-list">{items.map(entry => {
          // A source is known by the work that was found; everything else by the question it answers.
          const source = entry.kind === 'source' && !!entry.summary
          const title = source ? entry.summary : entry.task.text || entry.summary || workerName(entry.mode)
          const places = [...new Set((entry.documents || []).flatMap(doc => (doc.passages || []).map(passage => passage.label || '').filter(Boolean)))]
          return <li key={entry.id}><details className="work-fold">
            <summary><span className="work-entry-kind">{workerName(entry.mode)}</span><Inline>{title}</Inline></summary>
            <div className="work-entry-content">
              {source && places.length > 0 && <p className="work-entry-note">Read there: {places.slice(0, 8).join(', ')}{places.length > 8 ? '…' : ''}</p>}
              {source && entry.task.text && <p className="work-entry-note">Found for: <Inline limit={160}>{entry.task.text}</Inline></p>}
              {!source && entry.summary && entry.summary !== title && <blockquote className="work-excerpt">
                <Inline>{entry.kind === 'lead' ? entry.summary.replace(/^#{1,6}\s+Findings\s+/i, '') : entry.summary}</Inline>
              </blockquote>}
              {entry.direction && !label.includes('proof') && !label.includes('refutation') &&
                <p className="work-entry-note">Assessment · {entry.direction.replace(/_/g, ' ')}</p>}
              {qualifiers(entry).length > 0 && <p className="work-entry-note">{qualifiers(entry).join(' · ')}</p>}
              {link(entry)}
            </div>
          </details></li>
        })}</ul>
      </section>
    })}
  </section>
}
