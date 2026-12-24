// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Looks in the files for what definitions.ts reads in a text: the linked folder with the searches of folder.ts, the
// open folder with the file list and the viewer's reading. What is typed and not saved counts instead of the disk.

import { api, ApiError } from '../api'
import { drafts, hasDraft, linkedPath } from '../fileDrafts'
import { readFolderFile, searchWord } from '../folder'
import { languageOf, type Language } from '../highlight'
import { spotOf, type Spot } from '../places'
import { linkedKey, type ViewerTarget } from '../router'
import { importedFrom, latexTargets, Source, type Code, type LatexLink, type Name } from './definitions'
import type { Span } from './handle'

/** The open file: its text on screen, and the open folder ('' when it is the interface's own) for a file of the workspace. */
export type Here = { target: ViewerTarget; text: string; workspace: string }
/** `rank`: the open file, then those it imports, then the others. `sure`: false when the text names another module. */
export type Found = { target: ViewerTarget; spot: Spot; rank: number; sure: boolean }
export type Look = {
  found: Found[]
  /** Files that could hold it and could not be read, each with its reason. */
  unread: { path: string; note: string }[]
  /** Kinds of things the folder's search left out. */
  omitted: string[]
  /** The cursor is on a definition: `found` holds the others. */
  self: boolean
}
type Text = { path: string; text: string }

const plain = (text: string) => text.replace(/\r\n?/g, '\n')
const at = ({ target }: Here, path: string): ViewerTarget => target.kind === 'folder' ? { kind: 'folder', path, folder: target.folder } : { kind: 'file', path }
const keyOf = (target: ViewerTarget) => target.kind === 'folder' ? linkedKey(target.folder!, target.path) : target.path

/** The texts that hold `word` in the files of these languages, apart from the open one. `glued`: a match that goes on
 * with a letter or a digit is another word. */
async function* texts(here: Here, word: string, languages: Language[], glued: boolean, look: Look, signal: AbortSignal): AsyncGenerator<Text> {
  const { kind, folder, path: open } = here.target, seen = new Set([open])
  const wanted = (path: string) => languages.includes(languageOf(path)!)
  for (const [key, draft] of drafts) {
    if (kind === 'folder' ? !key.startsWith(linkedKey(folder!, '')) : /^(folder|writeup):/.test(key)) continue
    const path = kind === 'folder' ? linkedPath(key) : key
    if (seen.has(path) || !wanted(path)) continue
    seen.add(path)
    yield { path, text: draft.text }
  }
  if (kind === 'folder') {
    const letter = /[\p{L}\p{N}_]/u
    for await (const { items, skipped, omitted } of searchWord(word, folder!, signal)) {
      look.omitted = omitted
      // A folder that could not be read may hold some.
      look.unread.push(...skipped.filter(({ path }) => wanted(path) || !path.split('/').pop()!.includes('.')))
      for (const { path, before, after } of items) {
        if (seen.has(path) || !wanted(path) || glued && (letter.test(before.slice(-1)) || letter.test(after.slice(0, 1)))) continue
        seen.add(path)
        const file = await readFolderFile(path, folder)
        if (signal.aborted) return
        if ('text' in file) yield { path, text: plain(file.text) }
        else if ('refused' in file) look.unread.push(file)
      }
    }
    return
  }
  const { files, truncated } = await api.files()
  if (truncated) look.unread.push({ path: 'More files', note: 'the list of files is not complete.' })
  for (const file of files) {
    const path = (here.workspace && here.workspace + '/') + file.path
    if (signal.aborted) return
    if (seen.has(path) || !wanted(path)) continue
    try {
      const { text, note } = await api.viewFile(path)
      if (text === undefined) look.unread.push({ path, note: note ?? 'it is not shown as text.' })
      else if (text.includes(word)) yield { path, text: plain(text) }
    } catch (reason) {
      if (!(reason instanceof ApiError)) throw reason
      look.unread.push({ path, note: reason.message })
    }
  }
}

const empty = (): Look => ({ found: [], unread: [], omitted: [], self: false })
const order = (a: Found, b: Found) => a.rank - b.rank || (a.target.path < b.target.path ? -1 : a.target.path > b.target.path ? 1 : a.spot.line - b.spot.line)
/** `report` is given what is found so far, file after file. Aborted, the answer is what was found until then. */
type Report = (look: Look) => void

async function collect(here: Here, pos: number, word: string, languages: Language[], glued: boolean, find: (text: Text) => Span[], rank: (path: string) => number,
  sure: (rank: number) => boolean, enough: (look: Look) => boolean, signal: AbortSignal, report: Report): Promise<Look> {
  const look = empty()
  const add = ({ path, text }: Text) => {
    const spans = find({ path, text }), n = rank(path)
    if (!spans.length) return
    look.found = [...look.found, ...spans.map(({ from, to }) => ({ target: at(here, path), spot: spotOf(text, from, to - from), rank: n, sure: sure(n) }))].sort(order)
    report({ ...look })
  }
  const own = find({ path: here.target.path, text: here.text }), others = own.filter(({ from, to }) => pos < from || pos > to)
  look.self = others.length < own.length
  if (others.length) {
    look.found = others.map(({ from, to }) => ({ target: at(here, here.target.path), spot: spotOf(here.text, from, to - from), rank: 0, sure: sure(0) }))
    report({ ...look })
  }
  if (enough(look)) return look
  for await (const text of texts(here, word, languages, glued, look, signal)) {
    if (signal.aborted) break
    add(text)
    if (enough(look)) break
  }
  return look
}

export function lookName(here: Here, source: Source, name: Name, pos: number, signal: AbortSignal, report: Report): Promise<Look> {
  const { code } = source, { path } = here.target
  const find = (text: Text) => (text.path === path ? source : new Source(text.text, code)).definitions(name.word, name.macro)
  const rank = (file: string) => file === path ? 0 : importedFrom(file, name) ? 1 : 2
  // The nearest is the one meant in Python. In Julia, a function is all its methods, wherever they are.
  const enough = ({ found }: Look) => code === 'python' && found.some((item) => item.sure && (item.rank === 0 || name.strict && importedFrom(item.target.path, name) === 'exact'))
  return collect(here, pos, name.word, [code as Code], true, find, rank, (rank) => !name.strict || rank === 1, enough, signal, report)
    .then((look) => code === 'julia' ? look : { ...look, found: look.found.filter(({ rank }, _, all) => !all[0].sure || rank === all[0].rank) })
}

export function lookLatex(here: Here, link: Exclude<LatexLink, { files: string[] }>, pos: number, signal: AbortSignal, report: Report): Promise<Look> {
  const label = 'label' in link
  return collect(here, pos, label ? link.label : link.cite, label ? ['latex'] : ['bibtex', 'latex'], false, ({ text }) => latexTargets(text, link),
    (path) => path === here.target.path ? 0 : 2, () => true, ({ found }) => found.length > 0 && found[0].rank === 0, signal, report)
}

/** The first of these files that is there. One that is there and stays closed counts: the viewer says why. */
export async function firstFile(here: Here, files: string[], signal: AbortSignal): Promise<ViewerTarget | null> {
  for (const path of files) {
    const target = at(here, path)
    if (signal.aborted) return null
    if (hasDraft(keyOf(target))) return target
    if (target.kind === 'folder') {
      const file = await readFolderFile(path, target.folder)
      if (!('refused' in file) || !['missing', 'denied', 'unsupported'].includes(file.refused)) return target  // 'unsupported': a folder
    } else if (await api.viewFile(path).then(() => true, (reason) => { if (reason instanceof ApiError) return false; throw reason })) return target
  }
  return null
}
