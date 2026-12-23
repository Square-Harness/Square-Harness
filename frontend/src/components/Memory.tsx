// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { api, type MemoryChange, type MemoryNote, type MemoryProposal, type MemoryRef, type MemoryType, type Personalization, type PreferenceProblem } from '../api'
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

/** One note, open for reading and editing. Saving sends the version that was loaded, so that a note the Assistant
 * changed meanwhile is not replaced unseen. */
function NoteEditor({ target, onDone, beforeMove }: { target: MemoryRef; onDone: () => void; beforeMove: () => Promise<boolean> }) {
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
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => { if (window.confirm('Delete this note? Its text is erased and cannot be put back.')) act(() => api.memoryDelete({ ...target, revision: data?.revision || '' })) }}><TrashIcon size={14} /> Delete</button>
        <button type="button" className="btn btn-quiet" disabled={busy || !!draft}
          onClick={() => act(() => beforeMove().then((ok) => ok ? api.memoryPromote({ ...target, revision: data?.revision || '' }) : Promise.reject(new Error('Your instructions could not be saved, so the note was not moved.'))))}
          title={target.scope === 'user' ? 'Add this text to your instructions at the top of this page, which the Assistant always follows, and remove the note'
            : 'Add this text to the project notes, which the Assistant always reads in this project, and remove the note'}>
          {target.scope === 'user' ? 'Move to my instructions' : 'Move to project notes'}</button>
        <button type="button" className="btn" disabled={busy} onClick={onDone}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={busy || !draft}>Save</button>
      </div>
    </form>
  )
}

function Notes({ notes, scope, project, open, onOpen, onDone, beforeMove }: {
  notes: MemoryNote[]; scope: 'user' | 'project'; project: string | null; open: MemoryRef | null
  onOpen: (target: MemoryRef) => void; onDone: () => void; beforeMove: () => Promise<boolean>
}) {
  if (!notes.length) return <p className="field-hint memory-empty">No notes yet.</p>
  return <ul className="memory-notes">
    {notes.map((note) => {
      const target = { scope, project, name: note.name + '.md' }
      if (note.problem) return <li key={note.name}><UnreadableNote target={target} problem={note.problem} /></li>
      const shown = !!open && open.scope === scope && open.project === project && open.name === target.name
      const facts = [TYPES.find((type) => type.id === note.type)?.name, note.modified.slice(0, 10), AUTHORS[note.by],
        note.sources && note.by !== 'import' ? 'sources read' : ''].filter(Boolean)
      return <li key={note.name}>
        <button type="button" className="memory-note" aria-expanded={shown} onClick={() => shown ? onDone() : onOpen(target)}>
          <span className="memory-note-text">{note.description || note.name}</span>
          <span className="field-hint">{facts.join(' · ')}</span>
        </button>
        {shown && <NoteEditor target={target} onDone={onDone} beforeMove={beforeMove} />}
      </li>
    })}
  </ul>
}

/** A note whose file cannot be read (edited by hand, damaged): the Assistant does not see it, and it can be deleted. */
function UnreadableNote({ target, problem }: { target: MemoryRef; problem: string }) {
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const remove = () => {
    if (!window.confirm(`Delete ${target.name}? It cannot be read, and it cannot be put back.`)) return
    setBusy(true)
    setFailure('')
    api.memoryDelete({ ...target, revision: '' }).catch((reason) => { setFailure(message(reason)); setBusy(false) })
  }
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
  const tick = useTick('memory') + useTick('personalization')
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

const differs = (a: Personalization, b: Personalization) => a.instructions !== b.instructions || a.macros !== b.macros || a.typo_words !== b.typo_words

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
  useEffect(() => {
    if (!data || typedNow.current || busy.current) return
    savedNow.current = data
    setBase(data)
  }, [data])
  function persist(): Promise<boolean> {
    if (busy.current) return busy.current.then((ok) => ok ? persist() : false)
    const typed = typedNow.current, last = savedNow.current
    if (!typed || !last || !differs(typed, last)) return Promise.resolve(true)
    setState('saving')
    setSaveError('')
    busy.current = api.savePersonalization({ ...typed, revision: last.revision }).then((saved) => {
      savedNow.current = saved
      setBase(saved)
      if (typedNow.current === typed) { typedNow.current = null; setDraft(null) }  // nothing typed meanwhile
      setState('saved')
      return true
    }, (reason) => {
      setSaveError(message(reason))
      setState('idle')
      return false
    }).finally(() => { busy.current = null })
    return busy.current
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
  return { value, error, saveError, edit, persist,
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

/** What the Assistant carries from one conversation to the next: the user's own instructions and macros, then
 * everything it has noted, by scope, with the switches that stop it. */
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
  const own = useInstructions()
  // Leaving saves what was typed first; if that fails the page stays open with the text and the reason.
  const leave = () => { void own.persist().then((ok) => { if (ok) onClose() }) }
  // The rows shown open: the general notes at first, or the project of the note this page was opened on.
  const [opened, setOpened] = useState<string[]>([initial?.scope === 'project' && initial.project ? initial.project : 'user'])
  const flip = (key: string) => setOpened((keys) => keys.includes(key) ? keys.filter((item) => item !== key) : [...keys, key])
  const [notebook, setNotebook] = useState<string | null>(null)
  const problems = useProblems()
  return (
    <Modal title="Memory" icon={<NotesIcon />} wide onClose={leave}>
      <ErrorNote>{error || failure || own.error || own.saveError}</ErrorNote>
      {problems.map((problem) => <ErrorNote key={problem.file}>{problem.text}</ErrorNote>)}
      <div className="memory-page">
        <section className="memory-part">
          <header className="memory-part-head">
            <h3 className="appearance-title">Your instructions</h3>
            <p className="field-hint">You write these. Every new message follows them, in all your folders; they add to the request and to any project notes.</p>
          </header>
          {!own.value && !own.error && <Loading />}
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
                // The page changes only once the text is saved.
                event.preventDefault()
                void own.persist().then((ok) => { if (ok) { onClose(); window.location.hash = href('style') } })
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
                  <Notes notes={data.user} scope="user" project={null} open={open} onOpen={setOpen} onDone={() => setOpen(null)} beforeMove={own.persist} />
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
                      <Notes notes={project.notes} scope="project" project={project.id} open={open} onOpen={setOpen} onDone={() => setOpen(null)} beforeMove={own.persist} />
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
        <button type="button" className="btn btn-primary" onClick={leave}>Done</button>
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
      <button type="button" className="memory-notice-action" onClick={() => setPage(true)}>See notes</button>
    </>}
    {failure && <span className="memory-notice-error"> {failure}</span>}
    {change.first && <p className="memory-notice-first">The Assistant keeps short notes like this one, on your preferences and
      ongoing work, so that later conversations start informed. They stay on this installation. You can read, edit or
      delete them, or switch them off, under Memory in the menu.</p>}
    {page && <MemorySettings onClose={() => setPage(false)} initial={change.action === 'deleted' || state === 'undone' ? null : target} />}
  </div>
}
