// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import type { MouseEvent, ReactNode } from 'react'
import { hasDraft, isLinked, linkedPath, savesOf, type NotSaved } from '../fileDrafts'

const list = (names: ReactNode[]) => names.map((name, i) => <span key={i}>{i > 0 && (i === names.length - 1 ? ' and ' : ', ')}<strong>{name}</strong></span>)

/** A message waits: files of the workspace, or of the folder linked to its conversation, have unsaved text, which the
 * Assistant would not see.
 * Nothing is saved or sent before a click here. `files` are those unsaved now. The buttons carry what the desktop bridge
 * needs to know a real click (command_bridge.js): the files to save, and what `attributes` adds for the message. */
export function UnsavedHold({ files, failed, busy, submit, attributes, onSend, onCancel }: {
  files: string[]; failed: NotSaved[]; busy: boolean
  /** The buttons are those of the form of the message. */
  submit?: boolean; attributes?: Record<string, string>
  /** Called in the click itself. */
  onSend: (save: boolean) => void; onCancel: () => void
}) {
  const type = submit ? 'submit' : 'button'
  const choose = (save: boolean) => (event: MouseEvent) => { event.preventDefault(); onSend(save) }
  // The two can have a file of the same name.
  const nameOf = (key: string) => linkedPath(key) + (!isLinked(key) && files.some(isLinked) ? ' (workspace)' : '')
  const missed = failed.filter(({ key }) => hasDraft(key))
  return <div className="warning-note unsaved-hold" role="alert">
    {missed.length ? missed.map(({ key, why }) => <p key={key}>Not sent: <strong>{nameOf(key)}</strong> was not saved. {why}</p>)
      : files.length ? <p>Not sent yet: {list(files.map(nameOf))} {files.length === 1 ? 'has' : 'have'} unsaved changes. The Assistant reads the {files.length === 1 ? 'file' : 'files'} on disk.</p>
      : <p>Not sent yet. Nothing is unsaved now.</p>}
    <div>
      {!!files.length && <button type={type} className="btn btn-primary btn-small" disabled={busy} {...attributes} data-square-saves={savesOf(files)} onClick={choose(true)}>Save and send</button>}
      <button type={type} className="btn btn-small" disabled={busy} {...attributes} onClick={choose(false)}>{files.length || missed.length ? 'Send anyway' : 'Send'}</button>
      <button type="button" className="btn btn-quiet btn-small" disabled={busy} onClick={onCancel}>Not now</button>
    </div>
  </div>
}
