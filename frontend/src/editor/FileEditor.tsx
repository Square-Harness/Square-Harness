// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { CodeView, type EditorProps } from '../components/CodeEditor'
import { ErrorNote } from '../components/common'
import { hasFolder } from '../folder'

let Editor: typeof import('./CodeMirrorEditor').default | undefined
let Follow: typeof import('./Follow').default | undefined  // in the desktop app only
let Conflicts: typeof import('./Conflicts').default | undefined  // the same

/** Loads the editor's code, with the first text file opened and not with the page. The viewer waits for it before it shows
 * the file: a <Suspense> would hold the editor back for the 300 ms React keeps a placeholder on screen. */
export async function loadEditor() {
  if (Editor) return
  const follow = hasFolder() ? import('./Follow').then((module) => { Follow = module.default }, () => { /* the editor does without */ }) : null
  const conflicts = hasFolder() ? import('./Conflicts').then((module) => { Conflicts = module.default }, () => { /* the same */ }) : null
  try { Editor = (await import('./CodeMirrorEditor')).default; await follow; await conflicts } catch { /* FileEditor says so; the next file tries again */ }
}

let Diff: typeof import('./DiffEditor').default | undefined
/** The same for the editor of a file beside its version before (components/Changes.tsx shows the changes to read without it). */
export async function loadDiffEditor() {
  try { Diff ??= (await import('./DiffEditor')).default } catch { /* as above */ }
  return Diff
}

/** Cmd+click and the shortcuts for places, beside an editor just drawn. */
export const FileFollow = ({ file, name, handle }: { file: string; name: string; handle: NonNullable<EditorProps['handle']> }) => Follow ? <Follow {...{ file, name, handle }} /> : null

/** The buttons of the conflicts left in a text, beside an editor just drawn. */
export const FileConflicts = ({ file, handle, readOnly }: { file: string; handle: NonNullable<EditorProps['handle']>; readOnly: boolean }) => Conflicts ? <Conflicts {...{ file, handle, readOnly }} /> : null

/** The file whose \cite and \ref are completed, when it is one (a format: .tex). */
export const texPathOf = (file: string) => /\.tex$/i.test(file) && !file.startsWith('writeup:') ? file : undefined

/** The editor of a text file (`file` tells one file from another of the same name; `id`, when
 * given, does it for a file whose path can change), once `loadEditor` is done. */
export function FileEditor({ file, id = file, ...props }: EditorProps & { file: string; id?: string | number }) {
  if (Editor) return <><Editor key={id} {...props} texPath={texPathOf(file)} />{Follow && props.handle && <Follow key={id + ' '} file={file} name={props.name} handle={props.handle} />}
    {Conflicts && props.handle && <Conflicts key={id + '  '} file={file} handle={props.handle} readOnly={!!props.readOnly} />}</>
  // The page is older than the server (Square was updated) or the server is stopped.
  return <>
    <ErrorNote>The editor could not be loaded, so this file is shown read-only. Reload the page to edit it.</ErrorNote>
    <CodeView name={props.name} text={props.value} lines={props.lines} />
  </>
}
