// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, ApiError, type FileUpload } from '../api'
import { ErrorNote, Modal } from './common'

type Ask = {
  id: number
  original: string
  reason: string
  suggestion: string
  attempt: (name: string) => Promise<FileUpload>
  resolve: (saved: FileUpload | null) => void
}
let nextId = 0
let open: ((ask: Ask) => void) | null = null

/** Upload a dropped or chosen file. When the server refuses its name (code invalid_name), the user types another
 * one, starting from the name it offers; the server checks every name, typed or pasted, by the same rule. */
export async function uploadAsking(file: File, project_id?: string | null, pending = false): Promise<FileUpload> {
  try {
    return await api.upload(file, project_id, pending)
  } catch (reason) {
    if (!(reason instanceof ApiError) || reason.data?.code !== 'invalid_name') throw reason
    const suggestion = reason.data.suggestion
    const saved = await new Promise<FileUpload | null>((resolve) => {
      if (!open) return resolve(null)
      open({
        id: ++nextId, original: file.name, reason: reason.message,
        suggestion: typeof suggestion === 'string' ? suggestion : '',
        attempt: (name) => api.upload(file, project_id, pending, name), resolve,
      })
    })
    if (!saved) throw new Error('Not added: no other name was chosen.')
    return saved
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
  const done = (saved: FileUpload | null) => {
    ask.resolve(saved)
    setQueue((items) => items.filter((item) => item !== ask))
  }
  return <NameDialog key={ask.id} ask={ask} done={done} />
}

function NameDialog({ ask, done }: { ask: Ask; done: Ask['resolve'] }) {
  const [name, setName] = useState(ask.suggestion)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // The server can already have saved the file. Block another submit or dismissal even before React redraws.
  const locked = useRef(false)
  const cancel = () => {
    if (locked.current) return
    locked.current = true
    done(null)
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!name.trim() || locked.current) return
    locked.current = true
    setBusy(true)
    try {
      done(await ask.attempt(name))
    } catch (reason) {
      setError((reason as Error).message)
      locked.current = false
      setBusy(false)
    }
  }
  return (
    <Modal title="Choose another name" onClose={busy ? undefined : cancel}>
      <p className="modal-lede">The file <strong>{ask.original}</strong> cannot be saved under this name. {ask.reason}</p>
      <form className="folder-new" onSubmit={submit}>
        <input className="text-input" value={name} readOnly={busy} onChange={(event) => { setName(event.target.value); setError('') }}
          aria-label="File name" spellCheck={false} />
      </form>
      <ErrorNote>{error}</ErrorNote>
      <div className="modal-actions">
        <button type="button" className="btn" disabled={busy} onClick={cancel}>Do not add it</button>
        <button type="button" className="btn btn-primary" disabled={busy || !name.trim()} onClick={submit}>{busy ? 'Saving…' : 'Save with this name'}</button>
      </div>
    </Modal>
  )
}
