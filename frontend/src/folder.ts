// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Reading the folder linked to the conversation on screen. In the desktop app only: `squareFolder` is put in the page
// by desktop/src-tauri/src/command_bridge.js, and desktop/runtime/square_folder.py answers. On the web there is no
// such folder: hasFolder() is false and every call is refused here, before any request.

/** Why something stays closed. `note` says it in a sentence. */
export interface FolderRefusal { path: string; refused: string; note: string }
/** The folder an answer comes from. Give it back as `folder` and the answer is refused once another one is linked.
 * `folder_name` is for display. */
interface Answer { folder: string; folder_name: string }
export interface FolderEntry { path: string; kind: 'tree' | 'file'; ignored: boolean }
/** `omitted` holds `ignore_rules` when Git's rules could not be read: `ignored` is then false everywhere. */
export type FolderListing = Answer & { entries: FolderEntry[]; omitted: string[] } & Partial<FolderRefusal>
/** `text` is the file as decoded, with its own line breaks, as for a file of the workspace. */
export interface FolderText {
  path: string; name: string; kind: 'text' | 'markdown'; size: number
  modified_at: string; text: string; encoding: string; line_breaks: 'lf' | 'crlf' | 'cr' | 'mixed' | null; sha256: string
}
/** An image or a PDF: its bytes come with readFolderBytes. */
export interface FolderMedia { path: string; name: string; kind: 'image' | 'pdf'; size: number; modified_at: string }
export type FolderFile = Answer & (FolderText | FolderMedia | FolderRefusal)
export type FolderBytes = Answer & ({ path: string; blob: Blob; sha256: string } | FolderRefusal)
export type FolderState = 'modified' | 'new' | 'deleted' | 'ignored' | 'conflicted'
export interface FolderChanges extends Answer {
  /** `ready`: compared with the last commit. Otherwise `note` says why there is nothing to compare with. */
  git: 'ready' | 'no_commit' | 'none' | 'unsupported' | 'unavailable'
  note: string
  /** An ignored folder is one entry, ending with '/'. */
  files: { path: string; state: FolderState }[]
  omitted: string[]
}
export interface FolderName { path: string }
/** `line` from 1. `column` (from 0) and `length` in UTF-16 units, as the editor counts them. */
export interface FolderMatch {
  path: string; line: number; column: number; length: number
  before: string; match: string; after: string
  /** The line is longer than what `before` and `after` show. */
  clipped: boolean
}
export interface FolderPage<T> extends Answer {
  items: T[]
  /** Files and folders that could not be read, each with its reason. */
  skipped: FolderRefusal[]
  /** Kinds of things left out so far: binary, ignored, excluded, unreadable. */
  omitted: string[]
  /** The next page, or null at the end. */
  next: (() => Promise<FolderPage<T> | undefined>) | null
}

type Bridge = (question: Record<string, unknown>) => Promise<any>
const bridge = (): Bridge | undefined => globalThis.customElements?.get('square-commands')
  && (globalThis as { squareFolder?: Bridge }).squareFolder

export const hasFolder = () => !!bridge()
async function ask(question: Record<string, unknown>) {
  const call = bridge()
  if (!call) throw new Error('Linked folders are available in the desktop app only.')
  return call(question)
}

export const listFolder = (directory = '', folder?: string): Promise<FolderListing> =>
  ask({ verb: 'browse', directory, folder })
export const readFolderFile = (path: string, folder?: string): Promise<FolderFile> => ask({ verb: 'read', path, folder })
export const folderChanges = (folder?: string): Promise<FolderChanges> => ask({ verb: 'compare', folder })
export async function readFolderBytes(path: string, folder?: string): Promise<FolderBytes> {
  const { data, type, ...answer } = await ask({ verb: 'raw', path, folder })
  if (answer.refused) return answer
  const text = atob(data), bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i)
  return { path: answer.path, sha256: answer.sha256, folder: answer.folder, folder_name: answer.folder_name, blob: new Blob([bytes], { type }) }
}

/** One search box. A newer question, or stop(), drops whatever the last one still answers: its promise then gives
 * undefined, error or not, and there is nothing to show. */
function folderQuery<T>(verb: 'find' | 'search') {
  let latest = 0
  async function page(mine: number, question: Record<string, unknown>): Promise<FolderPage<T> | undefined> {
    const skipped: FolderRefusal[] = []
    try {
      for (let cursor = question.cursor; ;) {
        const got = await ask({ ...question, verb, cursor })
        if (mine !== latest) return
        skipped.push(...got.skipped)
        cursor = got.next_cursor ?? undefined
        // Each answer covers a short stretch of work: go on until there is something to show.
        if (cursor && !got.items.length) continue
        const following = { ...question, folder: got.folder, cursor }
        return { items: got.items, skipped, omitted: got.omitted, folder: got.folder, folder_name: got.folder_name,
          next: cursor ? () => mine === latest ? page(mine, following) : Promise.resolve(undefined) : null }
      }
    } catch (error) {
      if (mine === latest) throw error
    }
  }
  return {
    ask: (text: string, { matchCase = false, folder }: { matchCase?: boolean; folder?: string } = {}) =>
      page(++latest, { text, match_case: matchCase, folder }),
    stop: () => { latest++ },
  }
}
/** Files by name, those whose own name holds the text first. An empty text gives them all. */
export const folderNames = () => folderQuery<FolderName>('find')
/** Text in the files, literally, in the order of the paths. */
export const folderText = () => folderQuery<FolderMatch>('search')
