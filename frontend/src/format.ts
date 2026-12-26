// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

export function ago(iso: string | number | null | undefined): string {
  if (!iso) return ''
  const time = typeof iso === 'number' ? iso * 1000 : Date.parse(iso)
  const seconds = Math.max(0, (Date.now() - time) / 1000)
  if (seconds < 45) return 'just now'
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`
  const days = Math.round(seconds / 86400)
  if (days < 7) return `${days} d ago`
  return new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

/** The day something was last touched, on the reader's calendar: "Today", "Yesterday", "12 Dec", "12 Dec 2025". */
export function day(iso: string, now: number): string {
  const date = new Date(iso), today = new Date(now), yesterday = new Date(now)
  yesterday.setDate(today.getDate() - 1)
  if (date.toDateString() === today.toDateString()) return 'Today'
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday'
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) })
}

export function duration(seconds: number): string {
  if (!isFinite(seconds)) return ''
  seconds = Math.round(seconds)
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} min ${seconds % 60} s`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

/** How long work has run, to the minute: "45 s", "7 min", "1 h 7 min". */
export function elapsed(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return ''
  if (seconds < 60) return `${Math.round(seconds)} s`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

// The interface is written in English: numbers follow it, not the browser's locale.
export const NUMBER = new Intl.NumberFormat('en-US')
export function count(value: number): string {
  return NUMBER.format(Math.round(value))
}

export function bytes(value: number): string {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

export function plural(n: number, one: string, many = one + 's') {
  return `${count(n)} ${n === 1 ? one : many}`
}

export function firstLine(text: string, limit = 120): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= limit ? line : line.slice(0, limit - 1) + '…'
}

const fold = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()

/** Where a search query occurs in text, ignoring case and accents (as the server's search does). */
export function findFolded(text: string, query: string): [number, number] | null {
  const wanted = fold(query.trim())
  if (!wanted) return null
  let folded = ''
  const starts: number[] = []
  for (let index = 0; index < text.length;) {
    const char = String.fromCodePoint(text.codePointAt(index)!)
    const piece = fold(char)
    for (let k = 0; k < piece.length; k++) starts.push(index)
    folded += piece
    index += char.length
  }
  const at = folded.indexOf(wanted)
  if (at < 0) return null
  const last = starts[at + wanted.length - 1]
  return [starts[at], last + String.fromCodePoint(text.codePointAt(last)!).length]
}

/** A file as the person knows it: a project's own files without their internal projects/<id>/ folder. */
export const displayPath = (path: string) => path.replace(/^projects\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\//, '')

/** A conversation's title as shown: a leading label a model may have written ("Conversation title: …") is dropped.
 * New titles are cleaned where they are made (store.clean_generated_title); this covers those saved before. */
const TITLE_LABEL = /^\W*?(?:(?:conversation|chat)\s+)?(?:title|titre(?:\s+de\s+la\s+conversation)?)\s*[*_]*\s*[:：]\s*/i
export const chatTitle = (title: string) => {
  const clean = title.replace(TITLE_LABEL, '').replace(/^[\s"'`*_]+|[\s"'`*_]+$/g, '')
  return clean && clean !== title.trim() ? clean : title
}

/** A version of the linked folder's files (desktop app), as its readings name it. */
export const folderVersion = (value: string) =>
  ({ working: 'the files on disk', index: 'what is staged', HEAD: 'the last commit' } as Record<string, string>)[value] || value

/** What a program printed, as a terminal leaves it: a line that rewrote itself in its last state, without colour codes
 * (as command_card.js, `printed`). */
export const printed = (text: string) =>
  text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g, '').split('\n')
    .map((line) => line.split('\r').reduce((shown, part) => part + shown.slice(part.length), '')).join('\n')
