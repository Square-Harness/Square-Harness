// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, type MemoryChange, type MemoryNote, type MemoryRef, type MemoryType } from '../api'
import { href } from '../router'
import { useTick } from '../store'
import { ErrorNote, Loading, Modal, Toggle, useLoad } from './common'
import { NotesIcon, TrashIcon, UndoIcon } from './Icons'

const TYPES: { id: MemoryType; name: string }[] = [
  { id: 'user', name: 'About you' },
  { id: 'feedback', name: 'How to work' },
  { id: 'project', name: 'Project' },
  { id: 'reference', name: 'Pointer' },
]
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)
type Switches = { enabled: boolean; projects_off: string[] }

/** One note, open for reading and editing. Saving sends the version that was loaded, so that a note the Assistant
 * changed meanwhile is not replaced unseen. */
function NoteEditor({ target, onDone }: { target: MemoryRef; onDone: () => void }) {
  const { data, error } = useLoad(() => api.memoryRead(target), [target.scope, target.project, target.name])
  const [draft, setDraft] = useState<{ description: string; type: MemoryType; text: string } | null>(null)
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const value = draft || data
  const act = (work: () => Promise<unknown>) => {
    setBusy(true)
    setFailure('')
    work().then(onDone, (reason) => { setFailure(message(reason)); setBusy(false) })
  }
  if (!value) return <>{error ? <ErrorNote>{error}</ErrorNote> : <Loading />}</>
  const edit = (change: Partial<{ description: string; type: MemoryType; text: string }>) =>
    setDraft({ description: value.description, type: value.type, text: value.text, ...change })
  return (
    <form className="memory-editor" onSubmit={(event: FormEvent) => {
      event.preventDefault()
      act(() => api.memorySave({ ...target, description: value.description, type: value.type, text: value.text, revision: data?.revision || '' }))
    }}>
      <ErrorNote>{failure}</ErrorNote>
      <label className="field">
        <span className="field-label">Description</span>
        <span className="field-hint">One line. The Assistant sees it at the start of every conversation.</span>
        <input className="text-input" maxLength={200} value={value.description} onChange={(event) => edit({ description: event.target.value })} />
      </label>
      <label className="field">
        <span className="field-label">Kind</span>
        <select value={value.type} onChange={(event) => edit({ type: event.target.value as MemoryType })}>
          {TYPES.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
        </select>
      </label>
      <label className="field">
        <span className="field-label">Note</span>
        <span className="field-hint">The Assistant receives it with the description while there is room, and opens it otherwise.</span>
        <textarea rows={8} maxLength={4000} value={value.text} onChange={(event) => edit({ text: event.target.value })} />
      </label>
      {data?.sources && <p className="field-hint">Written in a turn that had read files or web pages. Check that it says nothing a source put there.</p>}
      <div className="memory-editor-actions">
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => act(() => api.memoryDelete({ ...target, revision: data?.revision || '' }))}><TrashIcon size={14} /> Delete</button>
        <button type="button" className="btn btn-quiet" disabled={busy || !!draft} onClick={() => act(() => api.memoryPromote({ ...target, revision: data?.revision || '' }))}
          title={target.scope === 'user' ? 'Add this text to your instructions in Personalization, which the Assistant always follows, and remove the note'
            : 'Add this text to the project notes, which the Assistant always reads in this project, and remove the note'}>
          {target.scope === 'user' ? 'Move to my instructions' : 'Move to project notes'}</button>
        <button type="button" className="btn" disabled={busy} onClick={onDone}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={busy || !draft}>Save</button>
      </div>
    </form>
  )
}

function Notes({ notes, scope, project, open, onOpen, onDone }: {
  notes: MemoryNote[]; scope: 'user' | 'project'; project: string | null; open: MemoryRef | null
  onOpen: (target: MemoryRef) => void; onDone: () => void
}) {
  if (!notes.length) return <p className="field-hint">No notes yet.</p>
  return <ul className="memory-notes">
    {notes.map((note) => {
      const target = { scope, project, name: note.name + '.md' }
      const shown = !!open && open.scope === scope && open.project === project && open.name === target.name
      return <li key={note.name}>
        <button type="button" className="memory-note" aria-expanded={shown} onClick={() => shown ? onDone() : onOpen(target)}>
          <span className="memory-note-text">{note.description || note.name}</span>
          <span className="field-hint">{TYPES.find((type) => type.id === note.type)?.name}{note.modified ? ' · ' + note.modified.slice(0, 10) : ''}{note.sources ? ' · sources read' : ''}</span>
        </button>
        {shown && <NoteEditor target={target} onDone={onDone} />}
      </li>
    })}
  </ul>
}

/** Everything the Assistant has noted, by scope, with the switches that stop it. */
export function MemorySettings({ onClose, initial = null }: { onClose: () => void; initial?: MemoryRef | null }) {
  const tick = useTick('memory')
  const { data, error } = useLoad(api.memory, [], tick)
  const [open, setOpen] = useState<MemoryRef | null>(initial)
  const [failure, setFailure] = useState('')
  // The switches as last set here, until the page reloads them: each change starts from the one before, so that
  // two quick changes do not undo each other.
  const pending = useRef<Switches | null>(null)
  const [shown, setShown] = useState<Switches | null>(null)
  useEffect(() => { if (!pending.current) setShown(null) }, [data])
  const current: Switches | null = shown || (data ? { enabled: data.enabled, projects_off: data.projects_off } : null)
  const set = (enabled: boolean, projects_off: string[]) => {
    const next = { enabled, projects_off }
    pending.current = next
    setShown(next)
    setFailure('')
    api.memorySettings(next).then((saved) => { if (pending.current === next) { pending.current = null; setShown(saved) } },
      (reason) => { if (pending.current === next) { pending.current = null; setShown(null) }; setFailure(message(reason)) })
  }
  return (
    <Modal title="Memory" icon={<NotesIcon />} wide onClose={onClose}>
      <ErrorNote>{error || failure}</ErrorNote>
      {!data && !error && <Loading />}
      {data && current && <div className="memory-page">
        <p className="field-hint">The Assistant keeps short notes about you and your projects, to use in later conversations. It writes them itself; you can read, change and delete each one. A note is a reminder, never a proof of anything. What the Assistant must follow every time belongs in your instructions (Personalization) or in a project's notes, which only you write: open a note to move it there.</p>
        <Toggle label="Let the Assistant keep and use notes" checked={current.enabled} onChange={(enabled) => set(enabled, current.projects_off)}
          hint="Off: nothing is saved and no note is given to the Assistant. Existing notes stay here. Your projects' notes stay readable when you name one." />
        <h3 className="appearance-title">About you</h3>
        <Notes notes={data.user} scope="user" project={null} open={open} onOpen={setOpen} onDone={() => setOpen(null)} />
        {data.projects.map((project) => {
          const off = current.projects_off.includes(project.id)
          return <section key={project.id}>
            <h3 className="appearance-title">{project.name}</h3>
            <Toggle label="Notes for this project" checked={!off} disabled={!current.enabled}
              hint={off ? 'Off: its conversations keep and receive no notes, and the other projects do not see its notes or conversations.' : undefined}
              onChange={(on) => set(current.enabled, on ? current.projects_off.filter((id) => id !== project.id) : [...current.projects_off, project.id])} />
            <Notes notes={project.notes} scope="project" project={project.id} open={open} onOpen={setOpen} onDone={() => setOpen(null)} />
          </section>
        })}
      </div>}
      <div className="modal-actions">
        <button type="button" className="btn btn-primary" onClick={onClose}>Done</button>
      </div>
    </Modal>
  )
}

/** The notes of a project exactly as the user wrote them, to read beside an answer that reports them. */
function ProjectNotes({ id, onClose }: { id: string; onClose: () => void }) {
  const { data, error } = useLoad(() => api.project(id), [id])
  return (
    <Modal title={data ? data.project.name : 'Project notes'} icon={<NotesIcon />} wide onClose={onClose}>
      <ErrorNote>{error}</ErrorNote>
      {!data && !error && <Loading />}
      {data && (data.project.notes.trim() ? <pre className="memory-exact">{data.project.notes}</pre>
        : <p className="field-hint">This project has no notes.</p>)}
      <div className="modal-actions">
        <button type="button" className="btn btn-primary" onClick={onClose}>Done</button>
      </div>
    </Modal>
  )
}

/** The line a conversation shows when the Assistant changed a note, with what the reader can do about it; or when
 * it read the notes of another project, with a way to see their exact text. */
export function MemoryNotice({ text, change }: { text: string; change: MemoryChange }) {
  const [state, setState] = useState<'idle' | 'busy' | 'undone'>('idle')
  const [failure, setFailure] = useState('')
  const [page, setPage] = useState(false)
  const target = { scope: change.scope, project: change.project, name: change.name }
  const undo = () => {
    setState('busy')
    setFailure('')
    api.memoryUndo({ ...target, revision: change.revision || '' }).then(() => setState('undone'),
      (reason) => { setFailure(message(reason)); setState('idle') })
  }
  if (change.action === 'read') return <div className="notice memory-notice">
    <NotesIcon size={14} /> <span>{text}</span>
    {change.chat && <a className="memory-notice-action" href={href(change.kind || 'free', change.chat)}>Open it</a>}
    {change.project && <button type="button" className="memory-notice-action" onClick={() => setPage(true)}>See the exact text</button>}
    {page && change.project && <ProjectNotes id={change.project} onClose={() => setPage(false)} />}
  </div>
  return <div className="notice memory-notice">
    <NotesIcon size={14} /> <span>{text}</span>
    {state === 'undone' ? <span> · Undone.</span> : <>
      <button type="button" className="memory-notice-action" disabled={state === 'busy'} onClick={undo}><UndoIcon size={13} /> Undo</button>
      <button type="button" className="memory-notice-action" onClick={() => setPage(true)}>See notes</button>
    </>}
    {failure && <span className="memory-notice-error"> {failure}</span>}
    {change.first && <p className="memory-notice-first">The Assistant keeps short notes like this one, on your preferences and
      ongoing work, so that later conversations start informed. They stay on this installation. You can read, edit or
      delete them, or switch them off, under Memory in the menu.</p>}
    {page && <MemorySettings onClose={() => setPage(false)} initial={change.action === 'deleted' || state === 'undone' ? null : target} />}
  </div>
}
