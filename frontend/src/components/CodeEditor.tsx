// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { createContext, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { colour, languageOf, MAX_COLOURED, numberedLines, type Language } from '../highlight'
import { REVEAL_LINES, type LineRange } from '../router'
import { spanOfLines, type EditorHandle } from '../editor/handle'
import { ErrorNote } from './common'
import { useInFront } from '../keptTabs'
import './CodeEditor.css'

/** The editor's right margin (EditorProps `margin`), for comments on passages (FileQuote.tsx): `wide` holds them
 * written out, `narrow` only a marker each; null, no margin. */
export type MarginMode = 'wide' | 'narrow' | null
export const EditorMargin = createContext<MarginMode>(null)
/** The editor width from which the margin is wide: the wide margin (--quote-margin in CodeEditor.css, 232px) then
 * leaves about 70 characters of the editor's 14px monospace text beside it. */
const WIDE_FROM = 760

/** The margin an editor box of this width has, measured as it is resized. */
export function useMarginMode(box: RefObject<HTMLDivElement | null>, enabled: boolean): MarginMode {
  const [wide, setWide] = useState(false)
  useLayoutEffect(() => {
    const element = box.current
    if (!enabled || !element) return
    const measure = () => setWide(element.clientWidth >= WIDE_FROM)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [box, enabled])
  return enabled ? wide ? 'wide' : 'narrow' : null
}

/** The text as HTML with only its lines `from`–`to` coloured: a large source's cited passage. */
export function colourLines(text: string, language: Language | null, from: number, to: number) {
  const rows = text.split('\n')
  return [rows.slice(0, from - 1), rows.slice(from - 1, to), rows.slice(to)]
    .map((part, index) => part.length ? colour(part.join('\n'), index === 1 ? language : null) : null)
    .filter((part) => part !== null).join('\n')
}

function useNumbered(name: string, text: string, lines?: LineRange, syntax?: Language) {
  const start = lines?.start, end = lines?.end
  const language = syntax ?? languageOf(name)
  const enabled = !!lines || !!syntax || text.length <= MAX_COLOURED
  const coloured = useMemo(() => enabled ? colour(text, language) : null, [enabled, text, language])
  return useMemo(() => {
    if (coloured === null) return null
    const { html, count } = numberedLines(coloured, start, end)
    return { html, count, style: { '--gutter': Math.max(2, String(count).length) + 'ch' } as CSSProperties }
  }, [coloured, start, end])
}

/** Brings the cited lines of `box` into view, selected when they are in an `editor`. */
export function useRevealLines(box: RefObject<HTMLDivElement | null>, lines?: LineRange, editor?: EditorHandle) {
  const start = lines?.start, end = lines?.end
  // A notebook tab kept behind the one in front keeps its caret and scroll when a citation is clicked again.
  const inFront = useRef(true)
  inFront.current = useInFront()
  useLayoutEffect(() => {
    const scroller = box.current
    if (!start || !end || !scroller) return
    let following = true
    const stopFollowing = () => { following = false }
    const position = (onlyIfHidden: boolean) => {
      if (editor) {
        const cited = spanOfLines(editor.text(), start, end)
        if (cited) editor.reveal(cited.from, cited.to, onlyIfHidden)
        return
      }
      const row = scroller.querySelector('.cited-source-selected')
      if (!row) return
      const top = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      if (!onlyIfHidden || top < 0 || top >= scroller.clientHeight) scroller.scrollTop += top - scroller.clientHeight / 4
    }
    const reveal = () => {
      const cited = editor && spanOfLines(editor.text(), start, end)
      if (editor ? !cited : !scroller.querySelector('.cited-source-selected')) return
      following = true
      if (editor && cited) editor.select(cited.from, cited.to)
      position(false)
    }
    reveal()
    // Font loading or a resized panel can rewrap every preceding line. Respect manual scrolling and typing.
    const afterLayout = () => { if (following) position(true) }
    void document.fonts.ready.then(afterLayout)
    const observer = new ResizeObserver(afterLayout)
    observer.observe(scroller)
    const inputs = ['pointerdown', 'wheel', 'keydown']
    inputs.forEach(type => scroller.addEventListener(type, stopFollowing, { passive: true }))
    const revealAgain = () => { if (inFront.current) reveal() }
    window.addEventListener(REVEAL_LINES, revealAgain)
    return () => {
      stopFollowing(); observer.disconnect()
      inputs.forEach(type => scroller.removeEventListener(type, stopFollowing))
      window.removeEventListener(REVEAL_LINES, revealAgain)
    }
  }, [box, start, end, editor])
}

/** A saved source or output, coloured and numbered like the editor. */
export function CodeView({ name, text, lines, syntax }: { name: string; text: string; lines?: LineRange; syntax?: Language }) {
  const numbered = useNumbered(name, text, lines, syntax)
  const box = useRef<HTMLDivElement>(null)
  useRevealLines(box, lines)
  return <>
    {lines && numbered && lines.end > numbered.count && <ErrorNote>The citation extends past the end of this document.</ErrorNote>}
    <div ref={box} className="code-editor code-view" style={numbered?.style} tabIndex={lines ? 0 : undefined}
      aria-label={lines ? name : undefined} role={lines ? 'region' : undefined}>
      <div className="code-editor-layer">
        {numbered ? <pre className="code-editor-highlight code-numbered" dangerouslySetInnerHTML={{ __html: numbered.html }} />
          : <pre className="code-editor-highlight">{text}</pre>}
      </div>
    </div>
  </>
}

/** A text file to edit (editor/FileEditor.tsx), numbered by line and coloured for its language (TeX, BibTeX, Python,
 * Julia, Rust and other code; other text stays plain). */
export type EditorProps = {
  name: string; value: string; onChange: (value: string) => void; autoFocus?: boolean; lines?: LineRange
  /** Lines the last compile of this source stopped at, marked in red. */
  errorLines?: ReadonlySet<number>
  /** Cmd+click (Ctrl+click) on a line: the switch to the PDF at that line (a LaTeX source with its PDF). */
  onSyncClick?: (line: number) => void
  /** A click on the number of a line that has text: a comment on that line. */
  onNumber?: (line: number) => void
  /** Put the caret at the start of this line, a third of the way down (a double-click in rendered notes). */
  caret?: { line: number }
  /** Drawn over the text, in its coordinates (the quoted passages and their Reply bubble). */
  overlay?: ReactNode
  /** A margin right of the text, for the overlay's comments (EditorMargin says how wide). */
  margin?: boolean
  /** Lets the viewer read the text, its selection and its places, and scroll to them. */
  handle?: RefObject<EditorHandle | null>
  /** The text before it was read again from the disk by itself: the lines that differ are marked until the next edit. */
  before?: string
  /** The text on the disk as last read or saved, to tell a file read again from an edit. */
  disk?: string
  /** The text can be selected and searched, not changed. */
  readOnly?: boolean
}
