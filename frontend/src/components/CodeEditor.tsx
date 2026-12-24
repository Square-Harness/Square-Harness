// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { createContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { colour, languageOf, MAX_COLOURED, numberedLines, type Language } from '../highlight'
import { REVEAL_LINES, type LineRange } from '../router'
import { spanOfLines, textareaHandle, type EditorHandle } from '../editor/handle'
import { ErrorNote } from './common'
import { useInFront } from '../keptTabs'
import './CodeEditor.css'

/** The editor's right margin (CodeEditor's `margin`), for comments on passages (FileQuote.tsx): `wide` holds them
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

function useNumbered(name: string, text: string, lines?: LineRange, syntax?: Language, editable = false, always = false, errors?: ReadonlySet<number>) {
  const start = lines?.start, end = lines?.end
  // `always`: numbered whatever its size (passages are selected on the numbered lines); a large file then stays plain.
  const language = always && !lines && !syntax && text.length > MAX_COLOURED ? null : syntax ?? languageOf(name)
  const enabled = !!lines || !!syntax || text.length <= MAX_COLOURED || always
  // The editable overlay is rebuilt on each keystroke. For a large source, tokenize only the cited passage.
  const rangeOnly = editable && text.length > MAX_COLOURED && language
  const from = rangeOnly && start, to = rangeOnly && end
  const coloured = useMemo(() => {
    if (!enabled) return null
    return from && to ? colourLines(text, language, from, to) : colour(text, language)
  }, [enabled, text, language, from, to])
  return useMemo(() => {
    if (coloured === null) return null
    const { html, count } = numberedLines(coloured, start, end, errors)
    return { html, count, style: { '--gutter': Math.max(2, String(count).length) + 'ch' } as CSSProperties }
  }, [coloured, start, end, errors])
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

/**
 * A text file to edit, numbered by line and coloured for its language (TeX, BibTeX, Python, Julia, Rust and other
 * code; other text stays plain). The coloured copy lies under a transparent textarea with the same metrics: the
 * textarea grows with the text and the box around both scrolls, so the two always line up and typing, selection
 * and undo stay the browser's own. The line numbers sit in the copy's left margin, outside the text.
 */
export type EditorProps = {
  name: string; value: string; onChange: (value: string) => void; autoFocus?: boolean; lines?: LineRange
  /** Lines the last compile of this source stopped at, marked in red. */
  errorLines?: ReadonlySet<number>
  /** Cmd+click (Ctrl+click) on a line: the switch to the PDF at that line (a LaTeX source with its PDF). */
  onSyncClick?: (line: number) => void
  /** Put the caret at the start of this line, a third of the way down (a double-click in rendered notes). */
  caret?: { line: number }
  /** Drawn over the text, in its coordinates (the quoted passages and their Reply bubble). */
  overlay?: ReactNode
  /** A margin right of the text, for the overlay's comments (EditorMargin says how wide). */
  margin?: boolean
  /** Lets the viewer read the text, its selection and its places, and scroll to them. */
  handle?: RefObject<EditorHandle | null>
}

export function CodeEditor({ name, value, onChange, autoFocus = false, lines, onSyncClick, errorLines, caret, overlay, margin = false, handle }: EditorProps) {
  const numbered = useNumbered(name, value, lines, undefined, true, !!overlay || margin, errorLines)
  const box = useRef<HTMLDivElement>(null), input = useRef<HTMLTextAreaElement>(null), copy = useRef<HTMLPreElement>(null)
  const drawn = useRef(value)
  drawn.current = value
  const [editor] = useState(() => textareaHandle({ box, input, copy, drawn }))
  useImperativeHandle(handle, () => editor, [editor])
  useRevealLines(box, lines, editor)
  const marginMode = useMarginMode(box, margin && !!numbered)
  useEffect(() => { if (autoFocus) editor.focus() }, [autoFocus, editor])
  useLayoutEffect(() => {
    const area = input.current
    if (!caret || !area) return
    const offset = area.value.split('\n').slice(0, caret.line - 1).reduce((total, line) => total + line.length + 1, 0)
    area.focus({ preventScroll: true })
    area.setSelectionRange(offset, offset)
    const scroller = box.current
    const row = scroller?.querySelector<HTMLElement>(`.code-line[data-line="${caret.line}"]`)
    if (scroller && row) scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight / 3
  }, [caret])  // once per double-click: `caret` is a new object each time
  const textarea = <textarea ref={input} className={numbered ? 'code-editor-input' : 'file-view-editor'} value={value} spellCheck={false}
    autoCapitalize="off" autoCorrect="off" aria-label={`Edit ${name}`}
    onChange={(event) => onChange(event.target.value)}
    onClick={onSyncClick && ((event) => {
      if (!(event.metaKey || event.ctrlKey)) return
      const area = event.currentTarget  // the click has put the caret where it landed
      onSyncClick(area.value.slice(0, area.selectionStart).split('\n').length)
    })} />
  if (!numbered) return textarea
  return <>
    {lines && lines.end > numbered.count && <ErrorNote>The citation extends past the end of this file.</ErrorNote>}
    <div ref={box} className={'code-editor' + (marginMode ? ' code-editor-margin-' + marginMode : '')}
      style={numbered.style}>
      <div className="code-editor-layer">
        <pre ref={copy} className="code-editor-highlight code-numbered" aria-hidden="true" dangerouslySetInnerHTML={{ __html: numbered.html }} />
        {textarea}
        <EditorMargin.Provider value={marginMode}>{overlay}</EditorMargin.Provider>
      </div>
    </div>
  </>
}
