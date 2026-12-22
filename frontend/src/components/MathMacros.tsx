// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { createContext, useMemo, type ReactNode } from 'react'
import { renderToString } from 'katex'

export const KATEX = { throwOnError: false, strict: 'ignore', trust: false, maxExpand: 500, maxSize: 20 } as const
export const MathMacros = createContext<Record<string, string | object>>({})

/** The number of the definitions each macro table was built from. KaTeX keeps what it has read as token objects that
 * point back at the table (tokens → lexer → settings → macros), so the table itself cannot be written out as JSON. */
const NUMBERS = new WeakMap<object, number>()
// The definitions numbered so far, as text. Forgotten beyond NUMBERED_CHARS characters: the same ones then get a new
// number, and texts typeset with them are typeset again.
const NUMBERED_CHARS = 3_000_000
const numbered = new Map<string, number>()
let last = 0, numberedSize = 0
function numberOf(definitions: string) {
  let number = numbered.get(definitions)
  if (number === undefined) {
    if ((numberedSize += definitions.length) > NUMBERED_CHARS) { numbered.clear(); numberedSize = definitions.length }
    numbered.set(definitions, number = ++last)
  }
  return number
}

/** A short key for a macro table, for caching typeset text: the same definitions give the same key. */
export const macrosKey = (macros: object) => String(NUMBERS.get(macros) ?? 0)

type Table = Record<string, string | object>
const fails = (tex: string, macros: Table, displayMode = false): string => {
  try { renderToString(tex, { ...KATEX, throwOnError: true, macros, displayMode }); return '' }
  catch (error) { return String((error as Error).message) }
}
/** The command a KaTeX error is about. */
const UNDEFINED = /Undefined control sequence: \\([A-Za-z]+)|when command \\([A-Za-z]+) does not yet exist/, REDEFINED = /attempting to redefine \\([A-Za-z]+)/

// Which commands KaTeX has of its own, in mathematics (\sum) or in text only (\ss, \textdollar), learnt once per name.
const native = new Map<string, 'math' | 'text' | null>()
function nativeMode(name: string) {
  let mode = native.get(name)
  if (mode === undefined) {
    mode = !UNDEFINED.test(fails(`\\${name}`, {})) ? 'math' : !UNDEFINED.test(fails(`\\text{\\${name}}`, {})) ? 'text' : null
    native.set(name, mode)
  }
  return mode
}
// What a definition defines in its own body (\def\tmp{…}).
const DEFINED = /\\(?:[gex]?def|let|(?:new|renew|provide)command\*?\s*\{?)\s*\\([A-Za-z]+)/g
const COMMAND = /\\(?:([A-Za-z]+)|[^A-Za-z])/g
const commands = (tex: string) => [...tex.matchAll(COMMAND)].flatMap((match) => match[1] ?? [])

/** The commands a macro of a table expands to: its text, or the tokens KaTeX has read. */
const expansion = (macro: string | object) =>
  commands(typeof macro === 'string' ? macro : ((macro as { tokens?: { text: string }[] }).tokens ?? []).map((token) => token.text).join(' '))

/** Whether KaTeX or the table has every command of a formula, and of the macros it uses in turn. */
function settled(names: string[], table: Table) {
  const seen = new Set(names)
  for (const name of seen) {
    if (('\\' + name) in table) for (const used of expansion(table['\\' + name])) seen.add(used)
    else if (nativeMode(name) !== 'math') return false
  }
  return true
}

/** Typesets one formula with the conversation's macros (`table`):
 * - a command nobody defined (\cE, \Tr: a macro of the writer's own) is shown as its name, upright, instead of the
 *   formula's raw source. KaTeX says which one, so that what the formula defines itself, or uses in \text, is left alone;
 * - a formula may state with \newcommand a macro the conversation already has: its own definition holds in it.
 * Both are changes to the table for this formula only, undone after it (the table can hold thousands of macros: it is
 * not copied). What a formula defines for all (\gdef) stays in the table for the next ones. */
export function withMacros<T>(tex: string, displayMode: boolean, table: Table, draw: (macros: Table) => T): T {
  const names = commands(tex)
  if (!names.includes('newcommand') && settled(names, table)) return draw(table)
  // A trial must not define anything for good: \xdef\x{\x a} would count twice.
  const lasting = names.some((name) => name === 'gdef' || name === 'xdef' || name === 'global')
  const added = new Map<string, string>(), removed = new Map<string, string | object>()
  // Each round adds or removes a command, each at most once, so this ends.
  for (;;) {
    const error = fails(tex, lasting ? { ...table } : table, displayMode)
    const undefinedName = UNDEFINED.exec(error), missing = undefinedName && '\\' + (undefinedName[1] ?? undefinedName[2])
    const redefined = REDEFINED.exec(error), again = redefined && '\\' + redefined[1]
    if (missing && !(missing in table) && !added.has(missing)) {
      const upright = `\\textrm{${missing.slice(1)}}`
      added.set(missing, upright)
      table[missing] = upright
    } else if (again && again in table && !removed.has(again)) {
      removed.set(again, table[again])
      delete table[again]
    } else break
  }
  try { return draw(table) }
  finally {
    for (const [name, upright] of added) if (table[name] === upright) delete table[name]
    for (const [name, macro] of removed) if (!(name in table)) table[name] = macro
  }
}

export function MathMacrosProvider({ definitions, children }: { definitions?: Record<string, string>; children: ReactNode }) {
  const macros = useMemo(() => {
    const macros: Record<string, string | object> = {}
    for (const [name, definition] of Object.entries(definitions || {})) {
      // The server selected each definition with request notation ahead of templates.
      const source = definition.replace(/^\\(?:newcommand|providecommand)\b/, '\\renewcommand')
      const replacement = source.startsWith('\\renewcommand')
      if (replacement) macros['\\' + name] = ''
      try {
        renderToString(source, { ...KATEX, throwOnError: true, macros, globalGroup: true })
      } catch {
        if (replacement) delete macros['\\' + name]
      }
    }
    // A paper may redefine a command of KaTeX's through one KaTeX does not have (\let\oldsqrt\sqrt, then \sqrt by
    // \oldsqrt): KaTeX's own is kept, or every formula with it would be unreadable.
    for (let dropped = true; dropped;) {
      dropped = false
      for (const [name, definition] of Object.entries(definitions || {})) {
        if (!(('\\' + name) in macros) || !nativeMode(name)) continue
        const own = new Set([...definition.matchAll(DEFINED)].map((match) => match[1]))
        if (commands(definition).some((used) => !own.has(used) && !(('\\' + used) in macros) && !nativeMode(used))) { delete macros['\\' + name]; dropped = true }
      }
    }
    NUMBERS.set(macros, numberOf(JSON.stringify(definitions || {})))
    return macros
  }, [definitions])
  return <MathMacros.Provider value={macros}>{children}</MathMacros.Provider>
}
