// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, type Project, type ProjectFile } from '../api'
import { chatDeleteBlocked } from '../chatDeletion'
import { refreshLists, setProjectFilter, useApp, useTick } from '../store'
import { goStart, parse, useRoute } from '../router'
import { ErrorNote, Modal } from './common'
import { Markdown } from './Markdown'
import { MoreIcon, NotesIcon, PlusIcon, ProjectIcon, TrashIcon } from './Icons'
import { uploadAsking } from './NameDialog'
import { bytes, plural } from '../format'

const SHOWN = 6

/** Open a project: its page is the start page of a new conversation in it. The open composer can ask first before
 * leaving an unsent message behind. */
export function openProject(id: string) {
  const open = () => { setProjectFilter(id); goStart(id) }
  if (window.dispatchEvent(new CustomEvent('square-new-project-chat', { cancelable: true, detail: open }))) open()
}

/** Projects are folders of conversations, listed above them. The open project holds its conversations under its
 * row (`nest`); the others are one line each: icon, name, count. Choosing the open project on its own page closes it. */
export function ProjectNav({ nest }: { nest: (project: Project) => ReactNode }) {
  const app = useApp()
  const route = useRoute()
  const [editing, setEditing] = useState<Project | 'new' | null>(null)
  const [all, setAll] = useState(false)
  const editor = editing && <ProjectEditor project={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={(project) => {
    refreshLists(); if (editing === 'new') openProject(project.id); setEditing(null)
  }} />
  const count = (id: string) => app.chats?.filter((chat) => chat.project_id === id).length ?? 0
  const projects = app.projects || []
  const openIndex = projects.findIndex((project) => project.id === app.projectFilter)
  // The open project stays in view even when it is not among the first ones.
  const shown = all || openIndex < SHOWN ? (all ? projects : projects.slice(0, SHOWN)) : [...projects.slice(0, SHOWN - 1), projects[openIndex]]
  const onPage = route.mode === 'free' && !route.id
  return <section className="side-section side-projects" aria-label="Projects">
    <div className="side-label"><span>Projects</span>
      <button type="button" className="icon-btn side-label-action" title="New project" aria-label="New project" onClick={() => setEditing('new')}><PlusIcon size={15} /></button>
    </div>
    {app.projects && !projects.length && <p className="side-empty side-quiet">None yet. A project groups conversations around one problem.</p>}
    {shown.map((project) => {
      const open = project.id === app.projectFilter
      return <div key={project.id} className="project-block">
        <div className={'project-row' + (open ? ' project-row-open' : '')}>
          <button type="button" className="project-open" aria-expanded={open} aria-current={open && onPage ? 'page' : undefined}
            title={open && onPage ? `Close ${project.name}` : `Open ${project.name}`}
            onClick={() => open && onPage ? goStart(null) : openProject(project.id)}>
            <ProjectIcon size={16} /><span className="project-name">{project.name}</span><span className="project-count">{count(project.id)}</span>
          </button>
          <button type="button" className="icon-btn row-more" title="Project notes" aria-label={`Edit project notes: ${project.name}`} onClick={() => setEditing(project)}><MoreIcon size={17} /></button>
        </div>
        {open && nest(project)}
      </div>
    })}
    {projects.length > SHOWN && <button type="button" className="side-more" aria-expanded={all} onClick={() => setAll(!all)}>
      {all ? 'Show fewer' : `Show ${projects.length - SHOWN} more`}
    </button>}
    {editor}
  </section>
}

export function ProjectSelector({ value, onChange, disabled = false }: { value: string | null; onChange: (id: string | null) => void; disabled?: boolean }) {
  const { projects } = useApp()
  const [editing, setEditing] = useState(false)
  const project = projects?.find((item) => item.id === value)
  return <div className="project-selector">
    <label className="composer-chip" title={disabled ? 'Wait for current work to finish before moving this conversation.' : 'The project this conversation belongs to'}>
      <ProjectIcon size={15} />
      <select aria-label="Conversation project" value={value || ''} disabled={disabled} onChange={(event) => onChange(event.target.value || null)}>
        <option value="">No project</option>
        {projects?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
    {project && <button type="button" className="btn btn-quiet btn-small" onClick={() => setEditing(true)} aria-label="Project notes"><NotesIcon size={14} /><span className="composer-long-label"> Project notes</span></button>}
    {editing && project && <ProjectEditor project={project} onClose={() => setEditing(false)} onSaved={() => { refreshLists(); setEditing(false) }} />}
  </div>
}

/** The files saved in the project's folder, on its page: each one click from the next message. Add files saves files
 * from this device in the folder at once (the message box's own attachments wait for the message). */
export function ProjectFiles({ project }: { project: Project }) {
  const { status } = useApp()
  const [files, setFiles] = useState<ProjectFile[] | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState('')
  const [adding, setAdding] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const changed = useTick('files')
  const [reload, setReload] = useState(0)
  useEffect(() => {
    let current = true
    api.projectFiles(project.id).then((result) => { if (current) { setFiles(result.files); setTruncated(!!result.truncated); setError('') } },
      (reason: Error) => { if (current) setError(reason.message) })
    return () => { current = false }
  }, [project.id, changed, reload])
  const attach = async (path: string) => {
    const workspace = status?.workspace_path || ''
    const source = workspace ? workspace + '/' + path : path
    setError('')
    try {
      const { files: [file] } = await api.copyFiles([source], workspace, project.id)
      if (!file.path) { setError(file.error || 'Could not attach the file.'); return }
      const route = parse(window.location.hash)
      if (route.project === project.id && !route.id) {
        window.dispatchEvent(new CustomEvent('square-attach-paths', { detail: [file.path] }))
      }
    } catch (reason) {
      setError((reason as Error).message)
    }
  }
  const add = async (chosen: File[]) => {
    if (!chosen.length) return
    setAdding(true); setError('')
    const failed: string[] = []
    for (const file of chosen) {
      try {
        const { left_out } = await uploadAsking(file, project.id)
        if (left_out) failed.push(`${file.name}: left out ${left_out}.`)
      } catch (reason) { failed.push(`${file.name}: ${(reason as Error).message}`) }
    }
    setAdding(false); setReload((n) => n + 1)
    if (failed.length) setError(failed.join(' '))
  }
  return <section className="project-list" aria-labelledby="project-files-title">
    <div className="start-label"><h2 id="project-files-title">Files</h2>
      <button type="button" className="link-btn" disabled={adding} onClick={() => picker.current?.click()}>{adding ? 'Adding…' : 'Add files'}</button>
      <input ref={picker} type="file" multiple hidden aria-label={`Add files to ${project.name}`}
        onChange={(event) => { const chosen = Array.from(event.target.files || []); event.target.value = ''; void add(chosen) }} />
    </div>
    <ErrorNote>{error}</ErrorNote>
    {!files && !error && <p className="project-list-empty">Reading the project folder…</p>}
    {files && !files.length && <p className="project-list-empty">No files yet. Add files here, or drop them on a conversation of this project.</p>}
    {files && files.length > 0 && <ul className="project-rows">{files.map((file) => <li key={file.path} className="project-file">
      <span className="project-row-text"><strong title={file.path}>{file.name}</strong><span>{bytes(file.size)}</span></span>
      <button type="button" className="link-btn project-row-action" title="Attach to the next message" aria-label={`Attach ${file.name} to the next message`} onClick={() => attach(file.path)}>Attach</button>
    </li>)}</ul>}
    {truncated && <p className="project-list-empty">Only the first files are listed.</p>}
  </section>
}

/** Deleting keeps everything the person made: conversations move to no project, files stay in the folder. */
function DeleteProject({ project, onCancel, onDeleted }: { project: Project; onCancel: () => void; onDeleted: () => void }) {
  const app = useApp()
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const chats = app.chats?.filter((chat) => chat.project_id === project.id) || []
  const busy = chats.some((chat) => chatDeleteBlocked(app.snapshot, chat.id))
  async function remove() {
    setDeleting(true); setError('')
    try {
      await api.deleteProject(project.id); setProjectFilter('all')
      // On the deleted project's page, the plain start page takes its place (and its address).
      if (parse(window.location.hash).project === project.id) goStart(null, true)
      refreshLists(); onDeleted()
    } catch (reason) { setError((reason as Error).message); setDeleting(false) }
  }
  return <Modal title="Delete this project?" icon={<TrashIcon />} tone="danger" onClose={deleting ? undefined : onCancel}>
    <p><strong>{project.name}</strong> leaves the list of projects, with its notes. The notes the Assistant kept for it (Memory) are erased.</p>
    <p>{chats.length === 1 ? 'Its conversation is deleted with it, with its messages.' : chats.length ? `Its ${plural(chats.length, 'conversation')} are deleted with it, with their messages.` : 'It has no conversations.'} The files in its folder stay where they are, and so do the proofs, reports and other jobs its conversations started.</p>
    {busy && <p className="muted">A conversation in this project is still running or queued. Pause it or wait for it to finish first.</p>}
    <ErrorNote>{error}</ErrorNote>
    <div className="modal-actions">
      <button type="button" className="btn" disabled={deleting} onClick={onCancel}>Cancel</button>
      <button type="button" className="btn btn-delete" disabled={deleting || busy} onClick={() => void remove()}><TrashIcon size={16} /> {deleting ? 'Deleting…' : 'Delete project'}</button>
    </div>
  </Modal>
}

type Draft = { name: string; notes: string }
const draftOf = (project: Project | null): Draft => ({ name: project?.name || '', notes: project?.notes || '' })

/** Notes remain a normal text draft; stale saves never replace what the person typed. */
export function ProjectEditor({ project, onClose, onSaved }: { project: Project | null; onClose: () => void; onSaved: (project: Project) => void }) {
  const [baseline, setBaseline] = useState(project)
  const [draft, setDraft] = useState<Draft>(() => draftOf(project))
  const [backup, setBackup] = useState<Draft | null>(null)
  const [latest, setLatest] = useState<Project | null>(null)
  const [stale, setStale] = useState(false)
  const [saving, setSaving] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const original = draftOf(baseline)
  const dirty = draft.name !== original.name || draft.notes !== original.notes
  useEffect(() => {
    if (!dirty && !backup) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty, backup])
  const close = () => { if (dirty || backup) setDiscard(true); else onClose() }
  async function save() {
    if (saving || !draft.name.trim()) return
    setSaving(true); setError('')
    try {
      const result = baseline ? await api.saveProject(baseline.id, { ...draft, name: draft.name.trim(), revision: baseline.revision })
        : await api.createProject(draft.name.trim(), draft.notes)
      onSaved(result.project)
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409 && baseline) {
        setStale(true)
        try { setLatest((await api.project(baseline.id)).project) } catch { /* The draft still stays on screen. */ }
        setError('This project changed elsewhere. Your draft has been kept. Load the latest version before saving again.')
      } else setError((reason as Error).message)
      setSaving(false)
    }
  }
  async function loadLatest() {
    if (!baseline || saving) return
    setSaving(true)
    try {
      const updated = latest || (await api.project(baseline.id)).project
      setBackup(draft); setBaseline(updated); setDraft(draftOf(updated)); setLatest(null); setStale(false); setError('')
    } catch (reason) { setError((reason as Error).message) }
    finally { setSaving(false) }
  }
  return <Modal title={baseline ? 'Project notes' : 'New project'} icon={baseline ? <NotesIcon /> : <ProjectIcon />} onClose={saving ? undefined : close} wide>
    <form className="project-editor" onSubmit={(event) => { event.preventDefault(); void save() }}>
      <label className="field"><span className="field-label">Project name</span>
        <input className="text-input" autoComplete="off" autoFocus={!baseline} maxLength={100} value={draft.name} placeholder="For example, Heat equation observability" onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
      </label>
      <div className="project-notes-columns">
        <label className="project-notes-pane"><span className="project-notes-label"><span className="field-label">Notes</span><span className="muted small">{draft.notes.length.toLocaleString('en-US')} characters{dirty ? ' · unsaved' : ''}</span></span><textarea className="project-notes" aria-label="Project notes" rows={18} value={draft.notes}
          placeholder={'# Goal\nWhat are you trying to prove or understand?\n\n## Definitions and notation\n\n## Established facts\n\n## Open steps and possible approaches\nLabel assumptions and conjectures clearly.\n\n## References and files'}
          onChange={(event) => setDraft({ ...draft, notes: event.target.value })} /></label>
        <div className="project-notes-pane"><span className="project-notes-label"><span className="field-label">Preview</span></span><div className="project-notes-preview" aria-label="Project notes preview">{draft.notes ? <Markdown>{draft.notes}</Markdown> : <p className="muted">Your project notes will appear here as you write.</p>}</div></div>
      </div>
      <p className="muted small">Keep the goal, notation, established facts and open steps here, in Markdown. New turns in this project read these notes; work already running is not changed.</p>
      <ErrorNote>{error}</ErrorNote>
      {stale && <div className="warning-note"><p>Reloading the latest version keeps a recoverable copy of your current draft.</p>
        <button type="button" className="btn btn-small" disabled={saving} onClick={() => void loadLatest()}>Load latest version</button>
      </div>}
      {backup && <p className="draft-backup">Your earlier draft is kept. <button type="button" className="btn btn-quiet btn-small" onClick={() => { setDraft(backup); setBackup(null) }}>Restore my draft</button></p>}
      {discard ? <div className="warning-note" role="alert"><p>Discard your unsaved changes{backup ? ' and the earlier draft' : ''}?</p><div className="modal-actions">
        <button type="button" className="btn" onClick={() => setDiscard(false)}>Keep editing</button>
        <button type="button" className="btn btn-delete" onClick={onClose}>Discard changes</button>
      </div></div> : <div className="modal-actions">
        {baseline && <button type="button" className="btn btn-quiet btn-delete action-start" disabled={saving} onClick={() => setDeleting(true)}><TrashIcon size={15} /> Delete project…</button>}
        <button type="button" className="btn" disabled={saving} onClick={close}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={saving || !draft.name.trim() || stale}>{saving ? 'Saving…' : 'Save project'}</button>
      </div>}
    </form>
    {deleting && baseline && <DeleteProject project={baseline} onCancel={() => setDeleting(false)} onDeleted={onClose} />}
  </Modal>
}
