// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Part of a formula drawn by KaTeX, as TeX: a selection may cut a formula (Reply, components/ReplyQuote.tsx), and
// KaTeX keeps no link from what it draws back to the source. The source is cut into its top-level pieces (a symbol
// with its sub- and superscripts, a command with its arguments, a group, an environment, \left…\right), each piece
// is drawn alone, and the pieces whose glyphs the selection covers are quoted. When the pieces drawn alone do not
// give exactly the formula's glyphs (a macro), no part is given: the caller quotes the whole formula. A piece KaTeX
// refuses alone (\sqrt in \sqrt 2, whose argument has no braces) is taken with the pieces that complete it.

import { renderToString } from 'katex'
import { KATEX } from './components/MathMacros'

const LETTER = /[a-zA-Z@]/
const SPACE = /\s/

/** The end of the brace or bracket group that opens at `at`, or -1 when it is not closed. */
function groupEnd(tex: string, at: number, open: string, close: string): number {
  let depth = 0
  for (let i = at; i < tex.length; i++) {
    const c = tex[i]
    if (c === '\\') { i++; continue }
    if (c === open) depth++
    else if (c === close && --depth === 0) return i + 1
  }
  return -1
}

/** The end of the command name that starts with the backslash at `at`. */
function nameEnd(tex: string, at: number): number {
  let j = at + 1
  if (j < tex.length && LETTER.test(tex[j])) { while (j < tex.length && LETTER.test(tex[j])) j++ }
  else j++
  return j
}

const skip = (tex: string, at: number) => { while (at < tex.length && SPACE.test(tex[at])) at++; return at }

/** The end of the atom (a symbol, a group, a command with its arguments) that starts at `at`, or -1. */
function atomEnd(tex: string, at: number): number {
  const c = tex[at]
  if (c === undefined) return -1
  if (c === '{') return groupEnd(tex, at, '{', '}')
  if (c !== '\\') return at + (tex.codePointAt(at)! > 0xffff ? 2 : 1)
  const end = nameEnd(tex, at)
  const name = tex.slice(at + 1, end)
  if (name === 'begin') {
    // The environment up to its own \end, nested ones of the same name included.
    const head = groupEnd(tex, end, '{', '}')
    if (head < 0) return -1
    const env = tex.slice(end + 1, head - 1)
    let depth = 1, i = head
    while (i < tex.length) {
      if (tex.startsWith('\\begin{' + env + '}', i)) { depth++; i += 8 + env.length }
      else if (tex.startsWith('\\end{' + env + '}', i)) { i += 6 + env.length; if (--depth === 0) return i }
      else i += tex[i] === '\\' ? 2 : 1
    }
    return -1
  }
  if (name === 'left') {
    // \left, its delimiter, and everything up to the matching \right and its delimiter.
    let depth = 1, i = atomEnd(tex, skip(tex, end))
    while (i > 0 && i < tex.length) {
      if (tex[i] !== '\\') { i++; continue }
      const word = tex.slice(i + 1, nameEnd(tex, i))
      if (word === 'left') depth++
      if (word === 'right' && --depth === 0) return atomEnd(tex, skip(tex, nameEnd(tex, i)))
      i = word ? nameEnd(tex, i) : i + 2
    }
    return -1
  }
  // A command's arguments: an optional [..] then the braced groups that follow it.
  let i = end, braced = false
  for (;;) {
    const k = skip(tex, i)
    if (!braced && tex[k] === '[') { const e = groupEnd(tex, k, '[', ']'); if (e < 0) return -1; i = e; continue }
    if (tex[k] === '{') { const e = groupEnd(tex, k, '{', '}'); if (e < 0) return -1; i = e; braced = true; continue }
    return i
  }
}

/** The top-level pieces of a formula's TeX, which joined give it back exactly, or null when it does not parse. */
export function texPieces(tex: string): string[] | null {
  const pieces: string[] = []
  let i = 0
  while (i < tex.length) {
    const start = i
    i = skip(tex, i)
    if (i >= tex.length) { if (pieces.length) pieces[pieces.length - 1] += tex.slice(start); else pieces.push(tex.slice(start)); break }
    if (tex[i] === '%') return null
    let end = atomEnd(tex, i)
    if (end < 0) return null
    // Sub- and superscripts, primes and \limits stay with their symbol.
    for (;;) {
      const k = skip(tex, end)
      if (tex[k] === '^' || tex[k] === '_') { end = atomEnd(tex, skip(tex, k + 1)); if (end < 0) return null; continue }
      if (tex[k] === "'") { end = k + 1; continue }
      const word = tex[k] === '\\' ? tex.slice(k + 1, nameEnd(tex, k)) : ''
      if (word === 'limits' || word === 'nolimits') { end = nameEnd(tex, k); continue }
      break
    }
    pieces.push(tex.slice(start, end))
    i = end
  }
  return pieces
}

/** What a reader sees of a formula: its glyphs, without spaces. */
const glyphs = (text: string) => text.replace(/[\s​]/g, '')

/** The glyphs of a piece of TeX drawn alone by KaTeX. */
function drawn(tex: string, macros: Record<string, string | object>): string {
  const element = document.createElement('div')
  element.innerHTML = renderToString(tex, { ...KATEX, macros: { ...macros } })
  return glyphs(element.querySelector('.katex-html')?.textContent ?? '')
}

/** The pieces, each one that KaTeX cannot read alone joined to those after it until it can. */
function complete(pieces: string[], macros: Record<string, string | object>): string[] {
  const out: string[] = []
  let open = ''
  for (const piece of pieces) {
    open += piece
    try { renderToString(open, { ...KATEX, throwOnError: true, macros: { ...macros } }) } catch { continue }
    out.push(open)
    open = ''
  }
  return open ? [...out, open] : out
}

/** The number of glyphs of the formula's drawing (`html`) before a place in it, or null when the place is not in it. */
function glyphsBefore(html: Element, node: Node, offset: number): number | null {
  if (!html.contains(node)) return null
  const range = document.createRange()
  range.setStart(html, 0)
  range.setEnd(node, offset)
  return glyphs(range.toString()).length
}

/**
 * The TeX of the part of a KaTeX formula (`katex`, its source `tex`) between two places of its drawing (null: its
 * start or its end): the whole pieces whose glyphs the part covers. Null when it cannot be told (the caller then
 * quotes the whole formula).
 */
export function formulaPart(katex: Element, tex: string, from: [Node, number] | null, to: [Node, number] | null,
  macros: Record<string, string | object>): string | null {
  const html = katex.querySelector('.katex-html')
  if (!html) return null
  const whole = glyphs(html.textContent ?? '')
  const start = from ? glyphsBefore(html, ...from) : 0
  const end = to ? glyphsBefore(html, ...to) : whole.length
  if (start === null || end === null || start >= end) return null
  const cut = texPieces(tex)
  if (!cut) return null
  const pieces = complete(cut, macros)
  const seen = pieces.map((piece) => drawn(piece, macros))
  if (seen.join('') !== whole) return null
  let at = 0, first = -1, last = -1
  seen.forEach((text, index) => {
    const a = at, b = at + text.length
    at = b
    if (text.length && b > start && a < end) { if (first < 0) first = index; last = index }
  })
  return first < 0 ? null : pieces.slice(first, last + 1).join('').trim()
}
