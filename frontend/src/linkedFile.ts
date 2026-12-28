// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// A file of the linked folder as the viewer shows it (views/FileView.tsx), and where a link of a reply leads when the
// conversation has a linked folder besides the workspace. Desktop app only: on the web nothing here is reached.

import { createContext, useSyncExternalStore } from 'react'
import { api, isFileQuote, type FileQuote, type QuoteReceipt, type ReplyQuote, type ViewedFile } from './api'
import { findPassages, folderNow, hasFolder, placeNow, readFolderBytes, readFolderFile, unlinkedFile, watchLinks, type FolderFile, type TexFacts } from './folder'
import { fileTabKey, linkedKey, type ViewerTarget } from './router'

/** The reply being drawn: the revision of the folder linked when its message was sent, '' when unknown (a reply being
 * written, an older conversation). null: this text is not a reply, its links name files of the workspace. */
export const ReplyFolder = createContext<string | null>(null)
/** The text drawn is itself a file of the linked folder (this revision): its links stay in that folder. */
export const FolderBase = createContext<string | null>(null)

/** The revision of a conversation that never had a linked folder (desktop/src-tauri/src/commands/bindings.rs). */
const UNLINKED = 'workspace'
export const mayBeLinked = (folder: string | null): folder is string => folder !== null && folder !== UNLINKED && hasFolder()

/** unlinkedFile (folder.ts) for the file a viewer shows, as it changes. */
export const useUnlinked = (target?: { kind: string; path: string; folder?: string } | null) =>
  useSyncExternalStore(watchLinks, () => target?.kind === 'folder' && target.folder ? unlinkedFile(target.folder, target.path) : '')

const TEX_FACTS = ['pair', 'existing_pdf', 'compilable', 'chapter', 'main', 'outdated'] as const
/** Paths of the folder, not keys. */
const texFacts = (value: TexFacts) => Object.fromEntries(TEX_FACTS.filter((name) => value[name]).map((name) => [name, value[name]])) as TexFacts
const sameTex = (a: TexFacts, b: TexFacts) => TEX_FACTS.every((name) => (a[name] || '') === (b[name] || ''))

/** Its `path` is the tab's key, not a path: nothing meant for the workspace can reach the file of the same name there. A
 * file that stays closed is shown as the sentence that says why; for a text that cannot be edited, `note` says it. */
export async function readLinkedFile({ path, folder }: ViewerTarget): Promise<ViewedFile> {
  const value = await readFolderFile(path, folder)
  const file = { path: linkedKey(folder!, path), name: path.split('/').pop()!, folderName: value.folder_name }
  const closed = (note: string): ViewedFile => ({ ...file, kind: 'unsupported', size: 0, updated_at: '', note })
  if ('refused' in value) return { ...closed(value.note), gone: value.refused === 'missing' }
  const facts = { ...file, size: value.size, updated_at: value.modified_at, ...texFacts(value) }
  if ('text' in value) return { ...facts, kind: value.kind, text: value.text, encoding: value.encoding, sha256: value.sha256,
    line_breaks: value.line_breaks, editable: !value.fixed, quotable: value.quotable, ...(value.fixed && { note: value.fixed }) }
  const bytes = await readFolderBytes(path, folder)
  return 'refused' in bytes ? closed(bytes.note) : { ...facts, kind: value.kind, blob: bytes.blob, sha256: bytes.sha256 }
}

/** Why a file is no longer as it is shown. `disk`: the file as it is now; `gone`: there is none any more; `again`: it
 * changed once more since the reader was told; `apart`: its folder cannot be read now. `left`: because the conversation is
 * not linked to it any more. `there`: the folder linked now, when it has a file at this path too. */
export type LinkedChange = { text: string; disk?: ViewedFile; gone?: boolean; again?: boolean; apart?: boolean; left?: boolean; there?: string }
export const sameChange = (a: LinkedChange | null, b: LinkedChange | null) => !!a && !!b && a.text === b.text && a.there === b.there
  && a.left === b.left && a.gone === b.gone && a.disk?.sha256 === b.disk?.sha256 && a.disk?.editable === b.disk?.editable

/** An excluded name is refused whether or not there is such a file. */
const has = (value: FolderFile) => !('refused' in value) || value.refused !== 'missing' && value.refused !== 'denied'
/** The folder linked now, null for none, undefined when that could not be asked. */
const inFolderNow = (path: string) => readFolderFile(path).catch((why: { unlinked?: boolean }) => why.unlinked ? null : undefined)

/** Reading a file of a linked folder failed for `reason`: what to say of it. */
export async function unreadable({ path, folder }: ViewerTarget, reason: Error): Promise<LinkedChange> {
  const now = await inFolderNow(path)
  if (now === undefined || now?.folder === folder) return { text: reason.message, apart: true }
  return { text: now ? 'This conversation is now linked to another folder.' : 'The folder of this file is no longer linked to this conversation.',
    apart: true, left: true, there: now && has(now) ? now.folder : undefined }
}
/** Null while `shown` is the file on the disk, and can be edited or not as it says. The bytes of an image or a PDF are read
 * again only when its date or its size changed. */
export async function linkedChange({ path, folder }: ViewerTarget, shown: ViewedFile): Promise<LinkedChange | null> {
  const value = await readFolderFile(path, folder)
  if ('refused' in value) return value.note === shown.note ? null : { text: value.note, gone: value.refused === 'missing' }
  if (sameTex(value, shown) && ('text' in value ? value.sha256 === shown.sha256 && !value.fixed === !!shown.editable : value.size === shown.size && value.modified_at === shown.updated_at)) return null
  const disk = await readLinkedFile({ kind: 'folder', path, folder })
  return disk.sha256 === shown.sha256 && disk.editable === shown.editable && sameTex(disk, shown) ? null : { text: disk.sha256 ? 'This file changed on disk.' : disk.note!, disk }
}

/** Where a link of a reply leads: the linked folder when it has the file, since the Assistant works there; otherwise the
 * workspace. `folder`: the reply's own (ReplyFolder). A folder linked since is never read in its place. `note`: the file
 * opened is not the one the reply was about. */
export async function linkedTarget(path: string, folder: string): Promise<{ target: ViewerTarget; note?: string }> {
  const workspace: ViewerTarget = { kind: 'file', path }, linked = (folder: string) => ({ target: { kind: 'folder' as const, path, folder } })
  const found = await readFolderFile(path, folder || undefined).catch(() => null)
  if (found && has(found)) return linked(found.folder)
  const now = !found && folder ? await inFolderNow(path) : undefined, left = now !== undefined && now?.folder !== folder
  if (await api.viewFile(path).then(() => true, () => false)) return { target: workspace,
    ...(left && { note: `This reply was about ${path.split('/').pop()} in a folder that is no longer linked. This is the workspace file.` }) }
  if (found && 'refused' in found && found.refused === 'denied') return linked(found.folder)
  // The reply's folder is no longer the one linked: the viewer says so.
  return now ? linked(folder) : { target: workspace }
}

/** The file a passage is quoted from (Reply): of the workspace, or of the linked folder by the revision it has now. */
type QuotedFile = Pick<FileQuote, 'file' | 'folder' | 'folder_name' | 'version'>
export const quoteTarget = ({ file, folder }: QuotedFile): ViewerTarget =>
  folder === undefined ? { kind: 'file', path: file } : { kind: 'folder', ...placeNow(folder, file) }
/** The same for two quotes of one file, and only then: a path of the workspace never equals one of a linked folder. */
export const quotedKey = (quote: QuotedFile) => (quote.version ? quote.version + ' ' : '') + fileTabKey({ viewer: quoteTarget(quote) })!

/** The passages of a message about to be sent, as they go. Those of the linked folder are looked for on the disk first: the
 * message then carries a receipt in their place. Throws, and nothing is sent, when one is no longer there. */
export async function checkedQuotes(quotes: ReplyQuote[]): Promise<(ReplyQuote | QuoteReceipt)[]> {
  const linked = quotes.filter((quote): quote is FileQuote & { folder: string } => isFileQuote(quote) && quote.folder !== undefined)
  if (!linked.length) return quotes
  const refuse = (quote: FileQuote, why: string) => new Error(`Not sent. The passage of “${quote.file}”, line ${quote.start[0]}, cannot go with the message. ${why} Remove it, or quote it again.`)
  const now = await folderNow(), places = linked.map((quote) => placeNow(quote.folder, quote.file))
  const left = places.findIndex(({ folder }) => folder !== now)
  if (left >= 0) throw refuse(linked[left], 'Its folder is no longer linked to this conversation.')
  const found = await findPassages(now!, linked.map(({ start, end, text, version }, i) => ({ file: places[i].path, start, end, text, version })))
  return quotes.map((quote) => {
    const at = linked.indexOf(quote as typeof linked[number])
    if (at < 0) return quote
    const one = found[at]
    if (!('receipt' in one)) throw refuse(linked[at], one.note)
    return { receipt: one.receipt, comment: quote.comment }
  })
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
