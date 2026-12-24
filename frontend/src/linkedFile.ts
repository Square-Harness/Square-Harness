// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// A file of the linked folder as the viewer shows it (views/FileView.tsx), and where a link of a reply leads when the
// conversation has a linked folder besides the workspace. Desktop app only: on the web nothing here is reached.

import { createContext } from 'react'
import { api, type ViewedFile } from './api'
import { hasFolder, readFolderBytes, readFolderFile } from './folder'
import { linkedKey, type ViewerTarget } from './router'

/** The reply being drawn: the revision of the folder linked when its message was sent, '' when unknown (a reply being
 * written, an older conversation). null: this text is not a reply, its links name files of the workspace. */
export const ReplyFolder = createContext<string | null>(null)
/** The text drawn is itself a file of the linked folder (this revision): its links stay in that folder. */
export const FolderBase = createContext<string | null>(null)

/** The revision of a conversation that never had a linked folder (desktop/src-tauri/src/commands/bindings.rs). */
const UNLINKED = 'workspace'
export const mayBeLinked = (folder: string | null): folder is string => folder !== null && folder !== UNLINKED && hasFolder()

/** Its `path` is the tab's key, not a path: nothing meant for the workspace can reach the file of the same name there. A
 * file that stays closed is shown as the sentence that says why; for a text that cannot be edited, `note` says it. */
export async function readLinkedFile({ path, folder }: ViewerTarget): Promise<ViewedFile> {
  const value = await readFolderFile(path, folder)
  const file = { path: linkedKey(folder!, path), name: path.split('/').pop()!, folderName: value.folder_name }
  const closed = (note: string): ViewedFile => ({ ...file, kind: 'unsupported', size: 0, updated_at: '', note })
  if ('refused' in value) return closed(value.note)
  const facts = { ...file, size: value.size, updated_at: value.modified_at }
  if ('text' in value) return { ...facts, kind: value.kind, text: value.text, encoding: value.encoding, sha256: value.sha256,
    editable: !value.fixed, ...(value.fixed && { note: value.fixed }) }
  const bytes = await readFolderBytes(path, folder)
  return 'refused' in bytes ? closed(bytes.note) : { ...facts, kind: value.kind, blob: bytes.blob, sha256: bytes.sha256 }
}

/** Why a file is no longer as it is shown. `disk`: the file as it is now; `apart`: its folder cannot be read now, for
 * instance because another one is linked; `again`: it changed once more since the reader was told. */
export type LinkedChange = { text: string; disk?: ViewedFile; apart?: boolean; again?: boolean }
/** Null while `shown` is the file on the disk. The bytes of an image or a PDF are read again only when its date or its
 * size changed. */
export async function linkedChange({ path, folder }: ViewerTarget, shown: ViewedFile): Promise<LinkedChange | null> {
  const value = await readFolderFile(path, folder)
  if ('refused' in value) return value.note === shown.note ? null : { text: value.note }
  if ('text' in value ? value.sha256 === shown.sha256 : value.size === shown.size && value.modified_at === shown.updated_at) return null
  const disk = await readLinkedFile({ kind: 'folder', path, folder })
  return disk.sha256 === shown.sha256 ? null : { text: disk.sha256 ? 'This file changed on disk.' : disk.note!, disk }
}

/** Where a link of a reply leads: the linked folder when it has the file, since the Assistant works there; otherwise the
 * workspace. `folder`: the reply's own (ReplyFolder). A folder linked since is never read in its place. */
export async function linkedTarget(path: string, folder: string): Promise<ViewerTarget> {
  const workspace: ViewerTarget = { kind: 'file', path }
  const found = await readFolderFile(path, folder || undefined).catch(() => null)
  const refused = found && 'refused' in found ? found.refused : ''
  // An excluded name is refused whether or not there is such a file.
  if (found && refused !== 'missing' && refused !== 'denied') return { kind: 'folder', path, folder: found.folder }
  if (await api.viewFile(path).then(() => true, () => false)) return workspace
  if (refused === 'denied') return { kind: 'folder', path, folder: found!.folder }
  // The reply's folder is no longer the one linked: the viewer says so.
  if (!found && folder && await readFolderFile(path).then(() => true, () => false)) return { kind: 'folder', path, folder }
  return workspace
}

/** An image for the page. As data: the page's Content-Security-Policy allows no blob: image. */
export const dataUrl = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(reader.result as string)
  reader.onerror = () => reject(reader.error)
  reader.readAsDataURL(blob)
})

/** An image a reply shows, when the linked folder has it. */
export async function linkedImage(path: string, folder: string) {
  const file = await readFolderFile(path, folder || undefined)
  if ('refused' in file || file.kind !== 'image') return null
  const bytes = await readFolderBytes(path, file.folder)
  return 'refused' in bytes ? null : { url: await dataUrl(bytes.blob), folder: file.folder }
}
