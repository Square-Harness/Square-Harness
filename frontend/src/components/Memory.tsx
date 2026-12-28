// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { agree } from '../agree'
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { api, ApiError, type MemoryChange, type MemoryNote, type MemoryProposal, type MemoryRef, type MemoryType, type Personalization, type PreferenceProblem } from '../api'
import { href } from '../router'
import { useApp, useTick } from '../store'
import { ErrorNote, Loading, Modal, Toggle, useLoad } from './common'
import { Glyph } from './Glyph'
import { ChevronIcon, CloseIcon, NotesIcon, TrashIcon, UndoIcon } from './Icons'

const TYPES: { id: MemoryType; name: string }[] = [
  { id: 'user', name: 'About you' },
  { id: 'feedback', name: 'How to work' },
  { id: 'project', name: 'Project' },
  { id: 'reference', name: 'Pointer' },
]
const AUTHORS: Record<string, string> = { user: 'written by you', review: 'noted after a reply', import: 'imported' }
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)
type Switches = { enabled: boolean; projects_off: string[] }

type Request = { end: () => void; done: () => void }
type NoteText = { description: string; type: MemoryType; text: string }
/** What is typed in the open note and not saved: `base` is the saved text it was typed over, `revision` its version. */
type NoteDraft = { typed: NoteText; base: NoteText; revision: string }
const noteText = ({ description, type, text }: NoteText): NoteText => ({ description, type, text })
const noteDiffers = (a: NoteText, b: NoteText) => a.description !== b.description || a.type !== b.type || a.text !== b.text
const sameNote = (a: MemoryRef | null, b: MemoryRef) => !!a && a.scope === b.scope && a.project === b.project && a.name === b.name

/** One note, open for reading and editing. Saving sends the version the text was typed over, so that a note changed
 * meanwhile is not replaced unseen. The draft belongs to the page, not to the row: the row goes away when the note is
 * deleted elsewhere, or its group closed. `saved`: the version the list shows, '' if unavailable. `blocked`: why the
 * draft cannot be saved. `onStale`: a change made by another interface sends no event here.
 * `begin`: a request starts for this opening of the note; its answer closes that opening only. */
function NoteEditor({ target, saved, blocked, draft, onDraft, onDone, onStale, begin, beforeMove }: {
  target: MemoryRef; saved: string; blocked?: string; draft: NoteDraft | null; onDraft: (draft: NoteDraft | null) => void
  onDone: () => void; onStale: () => void; begin: () => Request; beforeMove: () => Promise<boolean>
}) {
  const { data, error, reload } = useLoad(() => saved ? api.memoryRead(target) : Promise.resolve(null),
    [target.scope, target.project, target.name, !!saved], saved)
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const dirty = !!draft && noteDiffers(draft.typed, draft.base)
  const mine = dirty ? draft : null
  const value = mine?.typed || data
  const act = (work: () => Promise<unknown>) => {
    setBusy(true)
    setFailure('')
    const request = begin()
    work().finally(request.end).then(request.done, (reason) => {
      // Shows the other version beside the draft, or that the note is gone.
      if (reason instanceof ApiError && (reason.status === 409 || reason.status === 404)) { reload(); onStale() }
      setFailure(message(reason)); setBusy(false)
    })
  }
  if (!value) return <>{error ? <ErrorNote>{error}</ErrorNote> : <Loading />}</>
  const edit = (change: Partial<NoteText>) => {
    const from = mine || (data && { base: noteText(data), revision: data.revision })
    if (from) onDraft({ base: from.base, revision: from.revision, typed: { ...noteText(value), ...change } })
  }
  const changed = !!saved && !busy && !!mine && !!data && data.revision !== mine.revision
  const canSave = dirty && !busy && !changed && !blocked && (!saved || !!data)
  return (
    <form className="memory-editor" onSubmit={(event: FormEvent) => {
      event.preventDefault()
      if (canSave && mine) act(() => api.memorySave({ ...target, ...mine.typed, revision: saved ? mine.revision : '' }))
    }}>
      {!saved && <p className="warning-note" role="alert">{blocked
        ? `${blocked} You can copy your draft here. Cancel discards it.`
        : 'This note was deleted. Save restores it with your draft. Cancel discards the draft.'}</p>}
      {changed && data && <div className="warning-note" role="alert">
        <p>This note was changed elsewhere. What you typed is kept below. The saved version now reads:</p>
        <p><strong>{data.description}</strong> · {TYPES.find((type) => type.id === data.type)?.name}</p>
        <pre className="memory-exact">{data.text}</pre>
        <div className="modal-actions">
          <button type="button" className="btn btn-small" onClick={() => { setFailure(''); onDraft(null) }}>Use the saved version</button>
          <button type="button" className="btn btn-small" onClick={() => { setFailure(''); if (mine) onDraft({ typed: mine.typed, base: noteText(data), revision: data.revision }) }}>Keep my text</button>
        </div>
      </div>}
      <ErrorNote>{!changed && failure}</ErrorNote>
      <label className="field">
        <span className="field-label">Description</span>
        <span className="field-hint">One line. The Assistant sees it at the start of every conversation.</span>
        <input className="text-input" maxLength={200} readOnly={busy} value={value.description} onChange={(event) => edit({ description: event.target.value })} />
      </label>
      <label className="field">
        <span className="field-label">Kind</span>
        <select disabled={busy} value={value.type} onChange={(event) => edit({ type: event.target.value as MemoryType })}>
          {TYPES.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
        </select>
      </label>
      <label className="field">
        <span className="field-label">Note</span>
        <span className="field-hint">The Assistant receives it with the description while there is room, and opens it otherwise.</span>
        <textarea rows={8} maxLength={4000} readOnly={busy} value={value.text} onChange={(event) => edit({ text: event.target.value })} />
      </label>
      {data?.sources && <p className="field-hint">Written in a turn that had read files or web pages. Check that it says nothing a source put there.</p>}
      <div className="memory-editor-actions">
        {saved && <><button type="button" className="btn btn-quiet" disabled={busy} onClick={() => agree({ text: 'Delete this note? Its text is erased and cannot be put back.', yes: 'Delete' }, () => act(() => api.memoryDelete({ ...target, revision: data?.revision || '' })))}><TrashIcon size={14} /> Delete</button>
        <button type="button" className="btn btn-quiet" disabled={busy || dirty}
          onClick={() => act(() => beforeMove().then((ok) => ok ? api.memoryPromote({ ...target, revision: data?.revision || '' }) : Promise.reject(new Error('Your instructions could not be saved, so the note was not moved.'))))}
          title={target.scope === 'user' ? 'Add this text to your instructions at the top of this page, which the Assistant always follows, and remove the note'
            : 'Add this text to the project notes, which the Assistant always reads in this project, and remove the note'}>
          {target.scope === 'user' ? 'Move to my instructions' : 'Move to project notes'}</button></>}
        <button type="button" className="btn" disabled={busy} onClick={onDone}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={!canSave}>Save</button>
      </div>
    </form>
  )
}

function Notes({ notes, scope, project, open, onOpen, onClose, draft, onDraft, onDone, onStale, begin, beforeMove }: {
  notes: MemoryNote[]; scope: 'user' | 'project'; project: string | null; open: MemoryRef | null
  onOpen: (target: MemoryRef) => void; onClose: () => void; draft: NoteDraft | null; onDraft: (draft: NoteDraft | null) => void
  onDone: () => void; onStale: () => void; begin: () => Request; beforeMove: () => Promise<boolean>
}) {
  if (!notes.length) return <p className="field-hint memory-empty">No notes yet.</p>
  return <ul className="memory-notes">
    {notes.map((note) => {
      const target = { scope, project, name: note.name + '.md' }
      const shown = sameNote(open, target)
      const facts = [TYPES.find((type) => type.id === note.type)?.name, note.modified.slice(0, 10), note.edited ? 'modified by the Assistant' : AUTHORS[note.by],
        note.sources && note.by !== 'import' ? 'sources read' : ''].filter(Boolean)
      return <li key={note.name}>
        {note.problem ? <UnreadableNote target={target} problem={note.problem} /> :
          <button type="button" className="memory-note" aria-expanded={shown} onClick={() => shown ? onClose() : onOpen(target)}>
            <span className="memory-note-text">{note.description || note.name}</span>
            <span className="field-hint">{facts.join(' · ')}</span>
          </button>}
        {shown && (!note.problem || (draft && noteDiffers(draft.typed, draft.base))) &&
          <NoteEditor target={target} saved={note.revision} blocked={note.problem && 'The file cannot be read.'}
            draft={draft} onDraft={onDraft} onDone={onDone} onStale={onStale} begin={begin} beforeMove={beforeMove} />}
      </li>
    })}
  </ul>
}

/** A note whose file cannot be read (edited by hand, damaged): the Assistant does not see it, and it can be deleted. */
function UnreadableNote({ target, problem }: { target: MemoryRef; problem: string }) {
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const remove = () => agree({ text: `Delete ${target.name}? It cannot be read, and it cannot be put back.`, yes: 'Delete' }, () => {
    setBusy(true)
    setFailure('')
    api.memoryDelete({ ...target, revision: '' }).catch((reason) => { setFailure(message(reason)); setBusy(false) })
  })
  return <div className="memory-note memory-note-unreadable">
    <span className="memory-note-text">{target.name}</span>
    <span className="field-hint">This file {problem}: the Assistant does not see it. Fix the file, or delete the note.</span>
    <ErrorNote>{failure}</ErrorNote>
    <button type="button" className="btn btn-quiet btn-small" disabled={busy} onClick={remove}><TrashIcon size={14} /> Delete</button>
  </div>
}

/** What of the user's preferences cannot be read (the server's Hub.preference_problems). Asked again at each change
 * made here, and when the user comes back to the page: a file saved by hand in another editor is seen then. */
function useProblems(): PreferenceProblem[] {
  const tick = useTick('memory') + useTick('personalization') + useTick('projects')
  const { data, reload } = useLoad(api.memoryProblems, [], tick)
  useEffect(() => {
    const back = () => { if (document.visibilityState === 'visible') reload() }
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', back)
    return () => { window.removeEventListener('focus', back); document.removeEventListener('visibilitychange', back) }
  }, [reload])
  return data?.problems || []
}

/** A line above every page while a preference file cannot be read, until it is fixed (or the user dismisses it). */
export function PreferenceWarning() {
  const problems = useProblems()
  const [memory, setMemory] = useState(false)
  const [dismissed, setDismissed] = useState('')
  const key = problems.map((problem) => problem.text).join('\n')
  return <>
    {problems.length > 0 && key !== dismissed && (
      <div className="connection connection-notice preference-warning" role="alert">
        <span>{problems[0].text}{problems.length > 1 && ` ${problems.length - 1} more on the Memory page.`}</span>
        <span className="preference-warning-actions">
          <button type="button" className="btn btn-small" onClick={() => setMemory(true)}>Open Memory</button>
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => setDismissed(key)}><CloseIcon size={14} /></button>
        </span>
      </div>
    )}
    {memory && <MemorySettings onClose={() => setMemory(false)} />}
  </>
}

const counted = (count: number) => count === 0 ? 'No notes' : count === 1 ? '1 note' : `${count} notes`

/** One set of notes (the general ones, or a project's): a row that opens on them. */
function Group({ name, count, off, open, onToggle, children }: {
  name: string; count: number; off?: boolean; open: boolean; onToggle: () => void; children: ReactNode
}) {
  const body = useId()
  return <section className="memory-group">
    <h4 className="memory-group-head">
      <button type="button" aria-expanded={open} aria-controls={body} onClick={onToggle}>
        <ChevronIcon size={14} />
        <span className="memory-group-name">{name}</span>
        <span className="field-hint">{off ? 'Notes off · ' : ''}{counted(count)}</span>
      </button>
    </h4>
    {open && <div id={body} className="memory-group-body">{children}</div>}
  </section>
}

const FIELDS = { instructions: 'Standing instructions', macros: 'LaTeX macros', typo_words: 'Typo check: words to keep' } as const
const fields = Object.keys(FIELDS) as (keyof typeof FIELDS)[]
/** The fields typed here over `last` that `latest` changed too, differently. */
const clashes = (typed: Personalization, last: Personalization, latest: Personalization) =>
  fields.filter((key) => typed[key] !== last[key] && latest[key] !== last[key] && typed[key] !== latest[key])
const differs = (a: Personalization, b: Personalization) => fields.some((key) => a[key] !== b[key])

/** The user's own standing text (instructions, LaTeX macros, the typo check's words to keep), typed here and saved when a field is left and when
 * the page closes. A reload (a note moved into the instructions, another window) replaces what is shown only while
 * nothing is typed. */
function useInstructions() {
  const tick = useTick('personalization')
  const { data, error } = useLoad(api.personalization, [], tick)
  const [base, setBase] = useState<Personalization | null>(null)
  const [draft, setDraft] = useState<Personalization | null>(null)
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [saveError, setSaveError] = useState('')
  // What is saved and what is typed, read at the moment of saving (a field's blur and the page's close can come in
  // the same click, before React has drawn the first save's result).
  const busy = useRef<Promise<boolean> | null>(null)
  const savedNow = useRef<Personalization | null>(null)
  const typedNow = useRef<Personalization | null>(null)
  // The version saved elsewhere while the same field was being typed here: nothing is saved until the user chooses.
  const [conflict, setConflict] = useState<Personalization | null>(null)
  const conflictNow = useRef<Personalization | null>(null)
  const failedNow = useRef('')
  const clash = (latest: Personalization | null) => { conflictNow.current = latest; setConflict(latest) }
  /** What is typed here over `latest`: a field not typed in here takes its value from there, and so does one changed
   * on both sides unless `mine`. */
  function rebase(latest: Personalization, mine: boolean) {
    const typed = typedNow.current, last = savedNow.current
    if (!typed || !last) return
    const merged = { ...latest }, both = clashes(typed, last, latest)
    for (const key of fields) if (typed[key] !== last[key] && (mine || !both.includes(key))) merged[key] = typed[key]
    savedNow.current = latest
    setBase(latest)
    typedNow.current = differs(merged, latest) ? merged : null
    setDraft(typedNow.current)
    clash(null)
  }
  useEffect(() => {
    if (data && conflictNow.current && typedNow.current && savedNow.current) {  // changed again: show the latest one
      if (clashes(typedNow.current, savedNow.current, data).length) clash(data)
      else rebase(data, true)
      return
    }
    if (!data || typedNow.current || busy.current) return
    savedNow.current = data
    setBase(data)
  }, [data])
  function persist(): Promise<boolean> {
    if (busy.current) return busy.current.then((ok) => ok ? persist() : false)
    const typed = typedNow.current, last = savedNow.current
    if (!typed || !last || !differs(typed, last)) return Promise.resolve(true)
    if (conflictNow.current) return Promise.resolve(false)
    setState('saving')
    setSaveError('')
    busy.current = api.savePersonalization({ ...typed, revision: last.revision }).then((saved) => {
      savedNow.current = saved
      setBase(saved)
      if (typedNow.current === typed) { typedNow.current = null; setDraft(null) }  // nothing typed meanwhile
      setState('saved')
      return true
    }, async (reason) => {
      setState('idle')
      failedNow.current = message(reason)
      if (reason instanceof ApiError && reason.status === 409) {
        try {
          const latest = await api.personalization(), mine = typedNow.current || typed
          // The same field changed on both sides is the user's to settle; changes of different fields are both kept.
          if (clashes(mine, last, latest).length) {
            failedNow.current = 'they were changed elsewhere.'
            clash(latest)
            return false
          }
          rebase(latest, true)
          return 'again'
        } catch { /* The text stays on screen with the first reason. */ }
      }
      setSaveError(message(reason))
      return false
    }).then((done) => {
      busy.current = null
      return done === 'again' ? persist() : done
    })
    return busy.current
  }
  /** The user's choice in a conflict: their text over the version saved elsewhere, or that version. */
  function settle(mine: boolean) {
    const latest = conflictNow.current
    if (!latest) return
    rebase(latest, mine)
    void persist()
  }
  const value = draft || base
  const edit = (change: Partial<Personalization>) => {
    if (!value) return
    const next = { ...value, ...change }
    typedNow.current = next
    setDraft(next)
    setState('idle')
  }
  const changed = !!draft && !!base && differs(draft, base)
  return { value, error, saveError, edit, persist, changed, conflict, settle, saved: base, failure: () => failedNow.current,
    status: state === 'saving' ? 'Saving…' : changed ? 'Saved when you leave a field or close.' : state === 'saved' ? 'Saved.' : '' }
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
  const [over, setOver] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const asked = useRef<File | null>(null)
  const load = async (files: FileList) => {
    const file = asked.current = files[0]
    setFailure('')
    try {
      const read = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      if (asked.current !== file) return  // another file was given meanwhile
      setText(read)
      if (input.current) input.current.files = files  // a dropped file shows its name too
    } catch {
      if (asked.current !== file) return
      if (input.current) input.current.value = ''
      setFailure(`${file.name} could not be read as UTF-8 text.`)
    }
  }
  // While the file is being chosen, one dropped anywhere is the one to import. Heard before the page's own drop zone.
  const choosing = !found && saved === null && !busy
  useEffect(() => {
    if (!choosing) return
    let depth = 0
    const drag = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files')) return
      event.preventDefault(); event.stopPropagation()
      event.dataTransfer.dropEffect = 'copy'
      if (event.type === 'dragenter') depth++
      if (event.type === 'dragleave') depth = Math.max(0, depth - 1)
      if (event.type === 'drop') depth = 0
      setOver(depth > 0)
      if (event.type !== 'drop') return
      const files = event.dataTransfer.files
      if (files.length !== 1) { setFailure('Drop one file at a time.'); return }
      void load(files)
    }
    const types = ['dragenter', 'dragleave', 'dragover', 'drop'] as const
    types.forEach((type) => window.addEventListener(type, drag, true))
    return () => { types.forEach((type) => window.removeEventListener(type, drag, true)); setOver(false) }
  }, [choosing])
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
      {over && <div className="drop-overlay" aria-hidden="true"><div className="drop-card">
        <p className="drop-title">Drop to import</p>
        <p className="drop-hint">Its text is placed here for you to check. Nothing is attached or saved.</p>
        <p className="drop-types">UTF-8 text · Markdown · JSON</p>
      </div></div>}
      <ErrorNote>{failure}</ErrorNote>
      {saved !== null ? <p>{saved === 1 ? 'One note was' : `${saved} notes were`} added. They are marked as imported in the list.</p>
        : !found ? <>
          <p className="field-hint">Paste what another assistant keeps about you (a CLAUDE.md or AGENTS.md file, Claude Code memory files, the memory list of ChatGPT…), or choose the file. The model proposes notes from it; nothing is saved until you tick them. Keys and passwords are removed before it reads the file.</p>
          <label className="field">
            <span className="field-label">File</span>
            <input ref={input} type="file" accept=".md,.txt,.json,text/markdown,text/plain,application/json" disabled={busy}
              onChange={(event) => { if (event.target.files?.length) void load(event.target.files) }} />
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

/** What the Assistant carries from one conversation to the next: the user's own instructions and macros, then
 * everything it has noted, by scope, with the switches that stop it. */
export function MemorySettings({ onClose, initial = null }: { onClose: () => void; initial?: MemoryRef | null }) {
  const tick = useTick('memory') + useTick('projects')
  const { data, error, reload } = useLoad(api.memory, [], tick)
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
  const own = useInstructions()
  // The open note and what is typed in it. The draft goes only when the user saves it or agrees to lose it.
  const [draft, setDraft] = useState<NoteDraft | null>(null)
  const dirty = !!draft && noteDiffers(draft.typed, draft.base)
  const dirtyNow = useRef(dirty)  // read when an answer comes back, later than the click that asked
  dirtyNow.current = dirty
  const opening = useRef(0)  // counts the times a note is opened or closed
  const saving = useRef(-1)  // the opening whose request is running
  /** `then`, once the note holds nothing unsaved or the user agrees to lose it. */
  const dropping = (then: () => void) => {
    if (!dirtyNow.current) then()
    else if (saving.current === opening.current) agree({ text: 'This note is still being saved. Leave without waiting?', yes: 'Leave' }, then)
    else agree({ text: 'Discard your unsaved changes to this note?', yes: 'Discard' }, then)
  }
  const show = (target: MemoryRef | null) => { opening.current++; dirtyNow.current = false; setDraft(null); setOpen(target) }
  const begin = () => {
    const mine = opening.current
    saving.current = mine
    return { end: () => { if (saving.current === mine) saving.current = -1 }, done: () => { if (opening.current === mine) show(null) } }
  }
  const switchTo = (target: MemoryRef | null) => dropping(() => show(target))
  const notes = { open, onOpen: switchTo, onClose: () => switchTo(null), draft, onDraft: setDraft, onDone: () => show(null), onStale: reload, begin, beforeMove: own.persist }
  // A note deleted elsewhere (or with its project) while it was being edited has no row left to show its text in.
  const lost = !!open && !!data && dirty && !(open.scope === 'user' ? data.user : data.projects.find((project) => project.id === open.project)?.notes || [])
    .some((note) => note.name + '.md' === open.name)
  const unsaved = dirty || own.changed
  useEffect(() => {
    if (!unsaved) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [unsaved])
  // Leaving saves the instructions first. What cannot be saved is lost only if the user says so, and the page can
  // always be closed.
  const leaving = useRef(false)
  const closed = useRef(false)  // an answer that comes after the page closed must not close the next one
  const close = (then?: () => void) => { closed.current = true; onClose(); then?.() }
  const leave = (then?: () => void) => dropping(() => {
    if (dirtyNow.current) show(null)  // agreed: not asked again below
    if (leaving.current) {  // the save this is waiting for has not answered
      agree({ text: 'Your instructions are still being saved. Close without waiting?', yes: 'Close' }, () => close(then))
      return
    }
    leaving.current = true
    void own.persist().finally(() => { leaving.current = false }).then((ok) => {
      if (closed.current) return
      dropping(() => {  // a note may have been typed in while this waited
        if (ok) close(then)
        else agree({ text: `Your instructions could not be saved: ${own.failure()}\n\nClose and lose what you typed in them?`, yes: 'Close' }, () => close(then))
      })
    })
  })
  // The rows shown open: the general notes at first, or the project of the note this page was opened on.
  const [opened, setOpened] = useState<string[]>([initial?.scope === 'project' && initial.project ? initial.project : 'user'])
  const flip = (key: string) => setOpened((keys) => keys.includes(key) ? keys.filter((item) => item !== key) : [...keys, key])
  const [notebook, setNotebook] = useState<string | null>(null)
  const problems = useProblems()
  return (
    <Modal title="Memory" icon={<NotesIcon />} wide onClose={() => leave()}>
      <ErrorNote>{error || failure || own.error || own.saveError}</ErrorNote>
      {problems.map((problem) => <ErrorNote key={problem.file}>{problem.text}</ErrorNote>)}
      <div className="memory-page">
        <section className="memory-part">
          <header className="memory-part-head">
            <h3 className="appearance-title">Your instructions</h3>
            <p className="field-hint">You write these. Every new message follows them, in all your folders; they add to the request and to any project notes.</p>
          </header>
          {!own.value && !own.error && <Loading />}
          {own.conflict && own.value && <div className="warning-note" role="alert">
            <p>These were changed elsewhere while you were typing. What you typed is kept below and is not saved yet. The saved version now reads:</p>
            {own.saved && clashes(own.value, own.saved, own.conflict).map((key) =>
              <div key={key}><p><strong>{FIELDS[key]}</strong></p><pre className="memory-exact">{own.conflict![key] || '(empty)'}</pre></div>)}
            <div className="modal-actions">
              <button type="button" className="btn btn-small" onClick={() => own.settle(false)}>Use the saved version</button>
              <button type="button" className="btn btn-small" onClick={() => own.settle(true)}>Keep my text</button>
            </div>
          </div>}
          {own.value && <>
            <div className="memory-own">
              <label className="field">
                <span className="field-label">Standing instructions</span>
                <span className="field-hint">How you like answers: language, level of detail, conventions, what to avoid.</span>
                <textarea rows={5} maxLength={4000} value={own.value.instructions} onBlur={() => { void own.persist() }}
                  placeholder={'For example: answer in French; state every hypothesis; prefer short proofs with the key idea first.'}
                  onChange={(event) => own.edit({ instructions: event.target.value })} />
              </label>
              <label className="field">
                <span className="field-label">LaTeX macros</span>
                <span className="field-hint">Declarations such as <code>{String.raw`\newcommand{\RR}{\mathbb{R}}`}</code>, one per line. The model may use them and the chat displays them.</span>
                <textarea className="mono-input" rows={5} maxLength={4000} spellCheck={false} value={own.value.macros} onBlur={() => { void own.persist() }}
                  placeholder={String.raw`\newcommand{\RR}{\mathbb{R}}` + '\n' + String.raw`\DeclareMathOperator{\supp}{supp}`}
                  onChange={(event) => own.edit({ macros: event.target.value })} />
              </label>
            </div>
            <label className="field">
              <span className="field-label">Typo Check: words to keep</span>
              <span className="field-hint">Words the typo check accepts as written (names, terms of your field, your own spellings), separated by spaces or commas. A sentence is an instruction it follows, for example <i>Keep “well-posedness” with its hyphen.</i> It starts with common terms of mathematics. A spelling you ask the assistant to keep is saved as one of its notes below, which the typo check reads too.</span>
              <textarea className="mono-input" rows={4} maxLength={20000} spellCheck={false} value={own.value.typo_words} onBlur={() => { void own.persist() }}
                onChange={(event) => own.edit({ typo_words: event.target.value })} />
            </label>
            <div className="field personal-style">
              <a className="btn" href={href('style')} onClick={(event) => {
                event.preventDefault()
                leave(() => { window.location.hash = href('style') })
              }}>
                <span className="history-mark mode-style" aria-hidden="true"><Glyph mode="style" /></span> Learn my writing style
              </a>
              <span className="field-hint">Your own articles teach write-ups how you write.</span>
              <span className="field-hint memory-own-status" role="status">{own.status}</span>
            </div>
          </>}
        </section>
        <section className="memory-part">
          <header className="memory-part-head">
            <h3 className="appearance-title">Notes the Assistant keeps</h3>
            <p className="field-hint">The Assistant writes these short notes about you and your projects, to use in later conversations. You can read, change and delete each one. A note is a reminder, never a proof of anything. To make one binding, open it and move it to your instructions or to its project's notes.</p>
          </header>
          {!data && !error && <Loading />}
          {lost && open && <div className="memory-group-body"><NoteEditor target={open} saved=""
            blocked={open.scope === 'project' && !data?.projects.some((project) => project.id === open.project) ? 'The project of this note was deleted.' : undefined}
            draft={draft} onDraft={setDraft} onDone={() => show(null)} onStale={reload} begin={begin} beforeMove={own.persist} /></div>}
          {data && current && <>
            <Toggle label="Let the Assistant keep and use notes" checked={current.enabled} onChange={(enabled) => set(enabled, current.projects_off)}
              hint="Off: nothing is saved and no note is given to the Assistant. Existing notes stay here. Your projects' notes stay readable when you name one." />
            <section className="memory-scope">
              <header className="memory-scope-head">
                <h4>About you</h4>
                <span className="field-hint">Used in every conversation, in all your projects.</span>
              </header>
              <div className="memory-groups">
                <Group name="General notes" count={data.user.length} open={opened.includes('user')} onToggle={() => flip('user')}>
                  <Notes notes={data.user} scope="user" project={null} {...notes} />
                </Group>
              </div>
            </section>
            <section className="memory-scope">
              <header className="memory-scope-head">
                <h4>About your projects</h4>
                <span className="field-hint">Each project's notes are used only in its own conversations.</span>
              </header>
              {!data.projects.length ? <div className="memory-scope-box"><p className="field-hint memory-empty">No project yet.</p></div>
                : <div className="memory-groups">
                  {data.projects.map((project) => {
                    const off = current.projects_off.includes(project.id)
                    return <Group key={project.id} name={project.name} count={project.notes.length} off={off} open={opened.includes(project.id)} onToggle={() => flip(project.id)}>
                      <div className="memory-group-tools">
                        <Toggle label="Keep and use notes in this project" checked={!off} disabled={!current.enabled}
                          hint={off ? 'Off: its conversations keep and receive no notes, and the other projects do not see its notes or conversations.' : undefined}
                          onChange={(on) => set(current.enabled, on ? current.projects_off.filter((id) => id !== project.id) : [...current.projects_off, project.id])} />
                        <button type="button" className="link-btn" onClick={() => setNotebook(project.id)}
                          title="The project notes are yours: the Assistant always reads them in this project and never changes them">Read the project notes you wrote</button>
                      </div>
                      <Notes notes={project.notes} scope="project" project={project.id} {...notes} />
                    </Group>
                  })}
                </div>}
            </section>
          </>}
        </section>
      </div>
      {notebook && <ProjectNotes id={notebook} onClose={() => setNotebook(null)} />}
      {importing && data && current && <ImportMemory projects={data.projects.filter((project) => !current.projects_off.includes(project.id))}
        onClose={() => setImporting(false)} />}
      <div className="modal-actions">
        <button type="button" className="btn btn-quiet" disabled={!data || !current?.enabled} onClick={() => setImporting(true)}
          title={current?.enabled === false ? 'Notes are switched off' : 'Bring in what another assistant (Claude Code, Codex, ChatGPT…) keeps about you'}>Import…</button>
        <button type="button" className="btn btn-quiet" disabled={!data} onClick={download}
          title="Download every note, your instructions and your project notes as Markdown files">Export</button>
        <button type="button" className="btn btn-primary" onClick={() => leave()}>Done</button>
      </div>
    </Modal>
  )
}

const OPEN_MEMORY = 'square-open-memory'
/** The Memory page opened from a line of a conversation. It lives outside the conversation, so that leaving that
 * page (the browser's Back) does not close it on an edit that is not saved. */
export function MemoryHost() {
  const [target, setTarget] = useState<{ note: MemoryRef | null } | null>(null)
  useEffect(() => {
    const show = (event: Event) => setTarget({ note: (event as CustomEvent<MemoryRef | null>).detail })
    window.addEventListener(OPEN_MEMORY, show)
    return () => window.removeEventListener(OPEN_MEMORY, show)
  }, [])
  return target && <MemorySettings initial={target.note} onClose={() => setTarget(null)} />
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

/** What a write-up was given of the person's own, under its card: the style it follows (a saved one, or the usual
 * style of the field, with the way to learn one's own), said once it is chosen; and their LaTeX macros and standing
 * instructions, which Memory keeps. */
export function WriteupReceipts({ job }: { job: string }) {
  const item = useApp().research?.find((entry) => entry.id === job)
  const [macros, setMacros] = useState(false)
  if (!item || (!item.style_checked && !item.personal_macros && !item.personal_instructions)) return null
  return <div className="receipts">
    {item.style_checked && <div className="notice memory-notice">
      <span className="receipt-mark" aria-hidden="true"><Glyph mode="style" /></span>
      <span>{item.style ? `Written in your style “${item.style}”` : 'Written in the usual style of the field'}</span>
      <a className="memory-notice-action" href={href('style')}>{item.style ? 'Your styles' : 'Learn yours from your papers'}</a>
    </div>}
    {(!!item.personal_macros || item.personal_instructions) && <div className="notice memory-notice">
      <span className="receipt-mark" aria-hidden="true">{item.personal_macros ? '\\' : <NotesIcon size={13} />}</span>
      <span>{item.personal_macros && item.personal_instructions ? 'Your standing instructions and LaTeX macros were given to the Write-Up'
        : item.personal_macros ? 'Your LaTeX macros were given to the Write-Up' : 'Your standing instructions were given to the Write-Up'}</span>
      <button type="button" className="memory-notice-action" onClick={() => setMacros(true)}>See them</button>
      {macros && <MemorySettings onClose={() => setMacros(false)} />}
    </div>}
  </div>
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
      {!change.expired && <button type="button" className="memory-notice-action" disabled={state === 'busy'} onClick={undo}><UndoIcon size={13} /> Undo</button>}
      <button type="button" className="memory-notice-action" onClick={() => window.dispatchEvent(new CustomEvent(OPEN_MEMORY, { detail: change.action === 'deleted' ? null : target }))}>See notes</button>
    </>}
    {failure && <span className="memory-notice-error"> {failure}</span>}
    {change.first && <p className="memory-notice-first">The Assistant keeps short notes like this one, on your preferences and
      ongoing work, so that later conversations start informed. They stay on this installation. You can read, edit or
      delete them, or switch them off, under Memory in the menu.</p>}
  </div>
}
