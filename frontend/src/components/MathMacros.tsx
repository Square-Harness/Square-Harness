// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { createContext, useMemo, type ReactNode } from 'react'
import { renderToString } from 'katex'

export const KATEX = { throwOnError: false, strict: 'ignore', trust: false, maxExpand: 500, maxSize: 20 } as const
/** Common author macros KaTeX does not know, as titles copied from arXiv carry them ("An $\eps$-regularity criterion").
 * A definition of the user's own (MathMacrosProvider) replaces them. */
export const DEFAULT_MACROS: Record<string, string> = { '\\eps': '\\varepsilon' }
export const MathMacros = createContext<Record<string, string | object>>({})

/** The definitions each macro table was built from, as text. KaTeX keeps what it has read as token objects that point
 * back at the table (tokens → lexer → settings → macros), so the table itself cannot be written out as JSON. */
const SOURCES = new WeakMap<object, string>()

/** A stable key for a macro table, for caching typeset text: the same definitions give the same key. */
export const macrosKey = (macros: object) => SOURCES.get(macros) ?? '{}'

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
    SOURCES.set(macros, JSON.stringify(definitions || {}))
    return macros
  }, [definitions])
  return <MathMacros.Provider value={macros}>{children}</MathMacros.Provider>
}
