// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The question of agree.ts, when the page asks it: the button that agrees, Cancel, and Save when a file would lose its text.

import { useState } from 'react'
import { closeQuestion, useQuestion, type Question } from '../agree'
import { linkedPath, savable, savesOf, saveUnsaved, type NotSaved } from '../fileDrafts'
import { Modal } from './common'

export function AgreeHost() {
  const question = useQuestion()
  return question && <Asked key={question.text} {...question} />
}

function Asked({ text, yes, unsaved = [], then }: Question & { then: () => void }) {
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState<NotSaved[]>([])
  const goOn = () => { closeQuestion(); then() }
  const save = () => {
    const saving = saveUnsaved(unsaved)  // at once: the click is what allows it
    setBusy(true)
    void saving.then((left) => { if (left.length) { setFailed(left); setBusy(false) } else goOn() })
  }
  const saves = unsaved.length > 0 && unsaved.every(savable)
  return <Modal title={saves ? 'Save your changes?' : 'Are you sure?'} tone="caution" onClose={busy ? undefined : closeQuestion}>
    <p>{text}</p>
    {failed.map(({ key, why }) => <p key={key} className="warning-note" role="alert"><strong>{linkedPath(key)}: </strong>{why}</p>)}
    <div className="modal-actions">
      <button type="button" className="btn" disabled={busy} onClick={closeQuestion}>Cancel</button>
      <button type="button" className={saves ? 'btn' : 'btn btn-delete'} disabled={busy} onClick={goOn}>{yes}</button>
      {saves && <button type="button" className="btn btn-primary" disabled={busy} data-square-saves={savesOf(unsaved)} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>}
    </div>
  </Modal>
}
