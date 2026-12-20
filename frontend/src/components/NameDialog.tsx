// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useState, type FormEvent } from 'react'
import { api, ApiError, type FileUpload } from '../api'
import { ErrorNote, Modal } from './common'

/** What the dialog does with a typed name: '' once it was taken, otherwise why not (the dialog stays open). */
type Attempt = (name: string) => Promise<string>
type Ask = { original: string; reason: string; suggestion: string; attempt: Attempt; resolve: (taken: boolean) => void }
let open: ((ask: Ask) => void) | null = null

/** Ask for another name for `original`, which the server refused for `reason`, offering `suggestion`. Each name the
 * user submits goes to `attempt`; true once one was taken, false when the user gives up. */
function askName(original: string, reason: string, suggestion: string, attempt: Attempt): Promise<boolean> {
  return new Promise((resolve) => (open ? open({ original, reason, suggestion, attempt, resolve }) : resolve(false)))
}

/** Upload a dropped or chosen file. When the server refuses its name (code invalid_name), the user types another
 * one, starting from the name it offers; the server checks every name, typed or pasted, by the same rule. */
export async function uploadAsking(file: File, project_id?: string | null, pending = false): Promise<FileUpload> {
  try {
    return await api.upload(file, project_id, pending)
  } catch (reason) {
    const data = reason instanceof ApiError ? reason.data : null
    if (!data || data.code !== 'invalid_name') throw reason
    const result: { saved?: FileUpload } = {}
    const taken = await askName(file.name, (reason as Error).message, typeof data.suggestion === 'string' ? data.suggestion : '',
      async (name) => {
        try {
          result.saved = await api.upload(file, project_id, pending, name)
          return ''
        } catch (again) {
          return (again as Error).message
        }
      })
    if (!taken || !result.saved) throw new Error('Not added: no other name was chosen.')
    return result.saved
  }
}

/** The dialogs asked by uploadAsking, one at a time, wherever the upload started. Mounted once (DropZone). */
export function NameDialogHost() {
  const [queue, setQueue] = useState<Ask[]>([])
  useEffect(() => {
    open = (ask) => setQueue((items) => [...items, ask])
    return () => { open = null }
  }, [])
  const ask = queue[0]
  if (!ask) return null
  const done = (taken: boolean) => { ask.resolve(taken); setQueue((items) => items.slice(1)) }
  return <NameDialog key={queue.length + ask.original} ask={ask} done={done} />
}

function NameDialog({ ask, done }: { ask: Ask; done: (taken: boolean) => void }) {
  const [name, setName] = useState(ask.suggestion)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!name.trim() || busy) return
    setBusy(true)
    const refused = await ask.attempt(name)
    if (!refused) return done(true)
    setError(refused)
    setBusy(false)
  }
  return (
    <Modal title="Choose another name" onClose={() => done(false)}>
      <p className="modal-lede">The file <strong>{ask.original}</strong> cannot be saved under this name. {ask.reason}</p>
      <form className="folder-new" onSubmit={submit}>
        <input className="text-input" value={name} onChange={(event) => { setName(event.target.value); setError('') }}
          aria-label="File name" spellCheck={false} />
      </form>
      <ErrorNote>{error}</ErrorNote>
      <div className="modal-actions">
        <button type="button" className="btn" onClick={() => done(false)}>Do not add it</button>
        <button type="button" className="btn btn-primary" disabled={busy || !name.trim()} onClick={submit}>Save with this name</button>
      </div>
    </Modal>
  )
}
