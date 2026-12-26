// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Where a link in rendered Markdown (an answer, a Markdown file) leads. Its text is untrusted, so a link goes only to a
// web or mail address, to a file of the open folder (opened in the viewer, whose server checks the path), to a file a
// sandbox run saved (served by the artifacts endpoint, which serves only a run's own outputs), or to a place in the
// same text. Anything else is shown as its text, never as a link to an empty address (the start page).
import { experimentFile } from './artifacts.ts'

/** Where a link opens its file: at lines of its text, or at a page of a PDF. */
export type Place = { lines?: { start: number; end: number }; page?: number }
export type LinkTarget =
  | { kind: 'web'; href: string }
  | { kind: 'file'; path: string } & Place
  | { kind: 'run'; href: string }
  | { kind: 'anchor'; id: string }
  | { kind: 'text' }

const TEXT: LinkTarget = { kind: 'text' }
const SCHEME = /^[a-z][a-z0-9+.-]*:/i

const decoded = (value: string) => {
  try { return decodeURIComponent(value) } catch { return value }
}

/** `relative` read from the folder `base`, both relative to the open folder; null when it leaves the open folder. */
function joined(base: string, relative: string): string | null {
  const parts: string[] = []
  for (const part of [...base.split('/'), ...relative.split('/')]) {
    if (!part || part === '.') continue
    if (part !== '..') parts.push(part)
    else if (!parts.pop()) return null
  }
  return parts.length ? parts.join('/') : null
}

/** The file name a link names, for a link that has no text of its own. */
export const fileName = (url: string) => decoded(url.replace(/[?#][^]*$/, '').split('/').pop() || '') || url

/** The folder of a file of the open folder ('' at its top): the folder its relative links start from. */
export const folderOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''

/** The place a file's address ends with: its lines (#L12, #L12-L15), or a page of a PDF (#page=7). */
function placeOf(at: string): Place {
  const number = (text: string | undefined, before: string) => {
    const value = text?.startsWith(before) ? Number(text.slice(before.length)) : NaN
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }
  const page = number(at, 'page='), [first, last, more] = at.split('-'), start = number(first, 'L'), end = last === undefined ? start : number(last, 'L')
  return page ? { page } : start && end && end >= start && more === undefined ? { lines: { start, end } } : {}
}

/** `base`: the folder, relative to the open folder, that the text's relative links start from. An answer names files
 * from the open folder itself (''); a Markdown file names them from its own folder. */
export function linkTarget(url: string, base = ''): LinkTarget {
  const href = url.trim()
  if (/^(?:https?:|mailto:)/i.test(href)) return { kind: 'web', href }
  // Footnotes alone have an id in the text: react-markdown's prefix, then the label, percent-encoded as in the links to
  // it. A heading has none, so a link to one leads nowhere.
  if (href.startsWith('#')) return href.startsWith('#user-content-') ? { kind: 'anchor', id: href.slice(1) } : TEXT
  const served = experimentFile(href)
  if (served) return { kind: 'run', href: served }
  // Another scheme, an absolute or a network path: nothing in this folder the interface can open.
  if (!href || SCHEME.test(href) || /^[/\\]/.test(href)) return TEXT
  const path = joined(base, decoded(href.replace(/[?#][^]*$/, ''))), at = href.includes('#') ? href.slice(href.indexOf('#') + 1) : ''
  if (!path) return TEXT
  const run = experimentFile(path)
  return run ? { kind: 'run', href: run } : { kind: 'file', path, ...placeOf(at) }
}
