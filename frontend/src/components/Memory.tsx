// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, type MemoryChange, type MemoryNote, type MemoryProposal, type MemoryRef, type MemoryType } from '../api'
import { href } from '../router'
import { useApp, useTick } from '../store'
import { ErrorNote, Loading, Modal, Toggle, useLoad } from './common'
import { NotesIcon, TrashIcon, UndoIcon } from './Icons'

const TYPES: { id: MemoryType; name: string }[] = [
  { id: 'user', name: 'About you' },
  { id: 'feedback', name: 'How to work' },
  { id: 'project', name: 'Project' },
  { id: 'reference', name: 'Pointer' },
]
const AUTHORS: Record<string, string> = { user: 'written by you', review: 'noted after a reply', import: 'imported' }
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
          <span className="field-hint">{TYPES.find((type) => type.id === note.type)?.name}{note.modified ? ' · ' + note.modified.slice(0, 10) : ''}{AUTHORS[note.by] ? ' · ' + AUTHORS[note.by] : ''}{note.sources && note.by !== 'import' ? ' · sources read' : ''}</span>
        </button>
        {shown && <NoteEditor target={target} onDone={onDone} />}
      </li>
    })}
  </ul>
}

/** Notes from another assistant's memory (Claude Code, Codex, ChatGPT…): the user pastes or picks the file, the model
 * proposes notes from it, and only the ticked ones are saved, where the user chooses. */
function ImportMemory({ projects, onClose }: { projects: { id: string; name: string }[]; onClose: () => void }) {
  const app = useApp()
  const [text, setText] = useState('')
  const [target, setTarget] = useState('')
  const [found, setFound] = useState<{ proposals: MemoryProposal[]; refused: number; redacted: boolean; usage: { input_tokens: number; output_tokens: number; seconds: number } } | null>(null)
  const [ticked, setTicked] = useState<boolean[]>([])
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [saved, setSaved] = useState<number | null>(null)
  const read = () => {
    setBusy(true); setFailure('')
    api.memoryImportPropose(text, app.selectedModel?.id).then((result) => { setFound(result); setTicked(result.proposals.map(() => true)); setBusy(false) },
      (reason) => { setFailure(message(reason)); setBusy(false) })
  }
  const save = () => {
    if (!found) return
    setBusy(true); setFailure('')
    api.memoryImportSave({ scope: target ? 'project' : 'user', project: target || null, notes: found.proposals.filter((_, index) => ticked[index]) })
      .then((result) => { setSaved(result.saved); setBusy(false) }, (reason) => { setFailure(message(reason)); setBusy(false) })
  }
  return (
    <Modal title="Import memory" icon={<NotesIcon />} wide onClose={onClose}>
      <ErrorNote>{failure}</ErrorNote>
      {saved !== null ? <p>{saved === 1 ? 'One note was' : `${saved} notes were`} added. They are marked as imported in the list.</p>
        : !found ? <>
          <p className="field-hint">Paste what another assistant keeps about you (a CLAUDE.md or AGENTS.md file, Claude Code memory files, the memory list of ChatGPT…), or choose the file. The model proposes notes from it; nothing is saved until you tick them. Keys and passwords are removed before it reads the file.</p>
          <label className="field">
            <span className="field-label">File</span>
            <input type="file" accept=".md,.txt,.json,text/markdown,text/plain,application/json" disabled={busy}
              onChange={(event) => { const file = event.target.files?.[0]; if (file) file.text().then(setText, (reason) => setFailure(message(reason))) }} />
          </label>
          <label className="field">
            <span className="field-label">Text</span>
            <textarea rows={10} value={text} disabled={busy} onChange={(event) => setText(event.target.value)} />
          </label>
          {busy && <p className="field-hint">Reading it. This takes up to a minute or two for a long file.</p>}
        </> : <>
          {found.redacted && <p className="field-hint">Something that looked like a key, a token or a password was removed before reading.</p>}
          {!found.proposals.length ? <p>Nothing in it looks useful to keep for your mathematical work.</p> : <>
            <label className="field">
              <span className="field-label">Keep them in</span>
              <select value={target} onChange={(event) => setTarget(event.target.value)}>
                <option value="">About you (every conversation)</option>
                {projects.map((project) => <option key={project.id} value={project.id}>Project: {project.name}</option>)}
              </select>
            </label>
            <ul className="memory-notes">
              {found.proposals.map((proposal, index) => <li key={index}>
                <label className="memory-proposal">
                  <input type="checkbox" checked={!!ticked[index]} onChange={(event) => setTicked(ticked.map((value, i) => i === index ? event.target.checked : value))} />
                  <span><span className="memory-note-text">{proposal.description}</span>
                    <span className="field-hint"> · {TYPES.find((type) => type.id === proposal.type)?.name}</span>
                    <span className="memory-proposal-text">{proposal.text}</span></span>
                </label>
              </li>)}
            </ul>
          </>}
          <p className="field-hint">Reading it used {found.usage.input_tokens.toLocaleString()} input and {found.usage.output_tokens.toLocaleString()} output tokens.</p>
        </>}
      <div className="modal-actions">
        <button type="button" className="btn" onClick={onClose}>{saved !== null ? 'Done' : 'Cancel'}</button>
        {saved === null && !found && <button type="button" className="btn btn-primary" disabled={busy || !text.trim()} onClick={read}>Read it</button>}
        {saved === null && found && !!found.proposals.length && <button type="button" className="btn btn-primary" disabled={busy || !ticked.some(Boolean)} onClick={save}>
          Save {ticked.filter(Boolean).length} {ticked.filter(Boolean).length === 1 ? 'note' : 'notes'}</button>}
      </div>
    </Modal>
  )
}

/** Everything the Assistant has noted, by scope, with the switches that stop it. */
export function MemorySettings({ onClose, initial = null }: { onClose: () => void; initial?: MemoryRef | null }) {
  const tick = useTick('memory')
  const { data, error } = useLoad(api.memory, [], tick)
  const [open, setOpen] = useState<MemoryRef | null>(initial)
  const [failure, setFailure] = useState('')
  const [importing, setImporting] = useState(false)
  const download = () => {
    setFailure('')
    api.memoryExport().then((blob) => {
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a'); link.href = url; link.download = 'memories.zip'; link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    }, (reason) => setFailure(message(reason)))
  }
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
      {importing && data && current && <ImportMemory projects={data.projects.filter((project) => !current.projects_off.includes(project.id))}
        onClose={() => setImporting(false)} />}
      <div className="modal-actions">
        <button type="button" className="btn btn-quiet" disabled={!data || !current?.enabled} onClick={() => setImporting(true)}
          title={current?.enabled === false ? 'Notes are switched off' : 'Bring in what another assistant (Claude Code, Codex, ChatGPT…) keeps about you'}>Import…</button>
        <button type="button" className="btn btn-quiet" disabled={!data} onClick={download}
          title="Download every note, your instructions and your project notes as Markdown files">Export</button>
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
export function MemoryNotice({ text, change, chatId }: { text: string; change: MemoryChange; chatId?: string }) {
  // The conversation records an undo (and a deletion of the note since), so the line stays undone after a reload.
  const [state, setState] = useState<'idle' | 'busy' | 'undone'>(change.undone ? 'undone' : 'idle')
  useEffect(() => { if (change.undone) setState('undone') }, [change.undone])
  const [failure, setFailure] = useState('')
  const [page, setPage] = useState(false)
  const target = { scope: change.scope, project: change.project, name: change.name }
  const undo = () => {
    setState('busy')
    setFailure('')
    api.memoryUndo({ ...target, revision: change.revision || '', ...(chatId ? { chat: chatId } : {}) }).then(() => setState('undone'),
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
