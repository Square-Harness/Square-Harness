// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Six small theorems that fit in a square, each drawn in a 100 x 100 box in the current colour (the ink), so that
// every theme and ink draws them. One lies large and faint behind the middle pane (PaneFigure); the Personalization
// dialog shows them small, to choose from. Every figure is tilted by 18 degrees, its square with it, so that no line
// behind the text runs along it (a horizontal or vertical line reads as grid paper, which is its own choice: Squared
// paper, drawn by PaneFigure over the whole pane). The busy
// ones (a Brownian path, Hilbert's curve, Sierpiński's carpet, paths under the diagonal) were removed: too much
// behind text.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { reducedMotion } from '../pageMotion'

export const FIGURES = ['pyth', 'circle', 'binom', 'odd', 'series', 'quarters4'] as const
export type FigureName = typeof FIGURES[number]
/** The ones conversations draw by chance: all of them. The torus, the commutative square and the diagonal were removed
 * (2026-12-04): Louis found them awful behind a conversation. Of ten more tried that evening, he kept the four
 * quarter circles. */
const CALM: FigureName[] = [...FIGURES]

export const FIGURE_INFO: Record<FigureName, { name: string; caption: string; field: string }> = {
  pyth: { name: 'Pythagoras', caption: 'a² + b² = c²', field: 'Geometry' },
  odd: { name: 'Odd numbers', caption: '1 + 3 + 5 + 7 + 9 = 5²', field: 'Arithmetic' },
  binom: { name: '(a + b)²', caption: '(a + b)² = a² + 2ab + b²', field: 'Algebra' },
  series: { name: 'Quarters', caption: '¼ + 1⁄16 + 1⁄64 + … = ⅓', field: 'Analysis' },
  circle: { name: 'Disc in the square', caption: 'The disc takes π/4 of the square', field: 'Measure' },
  quarters4: { name: 'Four quarter circles', caption: 'The middle has area 1 − √3 + π/3', field: 'Areas' },
}

const fill = (x: number, y: number, w: number, h: number, opacity: number, key?: string | number) =>
  <rect key={key} x={x} y={y} width={w} height={h} fill="currentColor" fillOpacity={opacity} stroke="none" />

function series() {
  const parts: ReactNode[] = []
  let x = 0, size = 100
  for (let k = 0; k < 5; k++) {
    const h = size / 2
    parts.push(fill(x, h, h, h, 0.28, 'f' + k), <path key={'p' + k} d={`M${x + h} 0 V${size} M${x} ${h} H${x + size}`} />)
    x += h; size = h
  }
  return parts
}

/** The body of each figure, drawn inside its square's frame. */
function body(name: FigureName): ReactNode {
  switch (name) {
    case 'pyth': return <path d="M30 0 L100 30 L70 100 L0 70 Z" fill="currentColor" fillOpacity={0.12} />
    case 'odd': return <>{[5, 3, 1].map((k) => fill(100 - 20 * k, 100 - 20 * k, 20 * k, 20 * k, 0.07, k))}{fill(80, 80, 20, 20, 0.45)}
      {[1, 2, 3, 4].map((k) => <path key={'p' + k} d={`M${100 - 20 * k} 100 V${100 - 20 * k} H100`} />)}</>
    case 'binom': return <>{fill(0, 0, 62, 62, 0.12)}{fill(62, 62, 38, 38, 0.3)}<path d="M62 0 V100 M0 62 H100" /></>
    case 'series': return <>{series()}</>
    case 'circle': return <circle cx={50} cy={50} r={50} fill="currentColor" fillOpacity={0.1} />
    // A quarter circle of radius 1 about each corner; the four overlap in a curved square in the middle.
    case 'quarters4': return <>
      <path d="M13.40 50 A100 100 0 0 1 50 13.40 A100 100 0 0 1 86.60 50 A100 100 0 0 1 50 86.60 A100 100 0 0 1 13.40 50 Z"
        fill="currentColor" fillOpacity={0.14} stroke="none" />
      <path d="M100 0 A100 100 0 0 1 0 100 M100 100 A100 100 0 0 1 0 0 M0 100 A100 100 0 0 1 100 0 M0 0 A100 100 0 0 1 100 100" />
    </>
  }
}

/** One figure in its square, tilted. `frame`: how strongly the square's own sides are drawn (faint behind the pane). */
export function SquareFigure({ name, className, frame = 1, pane = false }: { name: FigureName; className?: string; frame?: number; pane?: boolean }) {
  // Tilted by 18 degrees (clockwise, so that Pythagoras's inner square stays tilted too), the square spans 126 units:
  // behind the pane it just fits the pane's height; small, it keeps a margin for its lines.
  return <svg className={'square-figure' + (className ? ' ' + className : '')} viewBox={pane ? '-13 -13 126 126' : '-15 -15 130 130'} aria-hidden="true" focusable="false">
    <g transform="rotate(18 50 50)" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" fill="none">
      <rect x={0} y={0} width={100} height={100} strokeOpacity={frame} />
      {body(name)}
    </g>
  </svg>
}

// -- the choice, remembered per browser like the theme and the ink -------------------------------------------------

/** 'none', 'auto' (a different calm figure for each conversation, Pythagoras on the start page), one figure, or
 * 'paper': the squared paper of a school notebook, never drawn by chance. */
export type BackgroundChoice = 'none' | 'auto' | 'paper' | FigureName
const KEY = 'square-background'
const CHANGE = 'square-background-change'

export function readBackground(): BackgroundChoice {
  try {
    const value = localStorage.getItem(KEY)
    return value === 'none' || value === 'paper' || (FIGURES as readonly string[]).includes(value || '') ? value as BackgroundChoice : 'auto'
  } catch { return 'auto' }
}

/** Squared paper, small, for the chooser: a few squares and the red margin rule. */
export function PaperPreview() {
  return <span className="paper-preview"><span /></span>
}

export function applyBackground(choice: BackgroundChoice) {
  try { localStorage.setItem(KEY, choice) } catch { /* private mode: the choice lasts for this page */ }
  window.dispatchEvent(new Event(CHANGE))
}

function useBackground() {
  return useSyncExternalStore((change) => {
    window.addEventListener(CHANGE, change)
    window.addEventListener('storage', change)
    return () => { window.removeEventListener(CHANGE, change); window.removeEventListener('storage', change) }
  }, readBackground)
}

/** A stable pick for a conversation: FNV-1a of its id, among the calm figures. */
function figureFor(chat: string): FigureName {
  let hash = 0x811c9dc5
  for (let i = 0; i < chat.length; i++) hash = Math.imul(hash ^ chat.charCodeAt(i), 0x01000193)
  return CALM[(hash >>> 0) % CALM.length]
}

/** The figure behind the middle pane: a square as tall as the pane, centred, faint, never taking clicks. Full strength
 * on the start page and a project's page, fainter once a conversation is open; a change of figure fades across. It
 * hangs from a sticky anchor at the top of the column, so a start page that scrolls (a phone) leaves it in place. */
export function PaneFigure({ chat }: { chat: string | null }) {
  const choice = useBackground()
  const paper = choice === 'paper'
  const name = choice === 'none' || choice === 'paper' ? null : choice === 'auto' ? (chat ? figureFor(chat) : 'pyth') : choice
  const [shown, setShown] = useState<{ name: FigureName; leaving: boolean }[]>(() => name ? [{ name, leaving: false }] : [])
  const anchor = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(0)
  useEffect(() => {
    setShown((items) => {
      if (items.at(-1)?.name === name && !items.at(-1)?.leaving) return items
      return [...items.filter((item) => item.name !== name).map((item) => ({ ...item, leaving: true })), ...(name ? [{ name, leaving: false }] : [])]
    })
    const timer = window.setTimeout(() => setShown((items) => items.filter((item) => !item.leaving)), 520)
    return () => window.clearTimeout(timer)
  }, [name])
  // A new figure fades in over the old one, which fades out (script-driven: a CSS animation under the sticky anchor
  // of a scrolling start page did not start in Chromium).
  const changed = useRef(false)
  useLayoutEffect(() => {
    if (!changed.current) { changed.current = true; return }
    if (reducedMotion()) return
    // Each figure fades once per change of its part (in, then out): a figure kept from the last change has its
    // finished fade-in still attached, which must not stop its fade-out.
    anchor.current?.querySelectorAll<SVGSVGElement>('.square-figure').forEach((figure) => {
      const fade = figure.classList.contains('pane-figure-leaving') ? 'out' : 'in'
      if (figure.dataset.fade === fade) return
      figure.dataset.fade = fade
      figure.getAnimations().forEach((animation) => animation.cancel())
      figure.animate([{ opacity: fade === 'out' ? 1 : 0 }, { opacity: fade === 'out' ? 0 : 1 }], { duration: 500, easing: 'ease', fill: 'forwards' })
    })
  }, [shown])
  // The pane's height, and (for the squared paper's margin rule, which starts under it) the title bar's.
  const [titlebar, setTitlebar] = useState(0)
  useLayoutEffect(() => {
    const pane = anchor.current?.parentElement
    if (!pane) return
    const bar = pane.querySelector<HTMLElement>(':scope > .chat-titlebar')
    const measure = () => { setHeight(pane.clientHeight); setTitlebar(bar?.offsetHeight ?? 0) }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(pane)
    if (bar) observer.observe(bar)
    return () => observer.disconnect()
  }, [])
  return <div className="pane-figure-anchor" ref={anchor} aria-hidden="true">
    {/* Squared paper: the grid over the whole pane, not tilted, and the margin rule left of the column. */}
    {paper && <div className="pane-paper" style={{ height, '--paper-top': titlebar + 'px' } as CSSProperties}><span className="pane-paper-rule" /></div>}
    {shown.length > 0 && <div className={'pane-figure' + (chat ? ' pane-figure-quiet' : '')} style={{ height }}>
      {shown.map((item) => <SquareFigure key={item.name} name={item.name} frame={0.4} pane className={item.leaving ? 'pane-figure-leaving' : undefined} />)}
    </div>}
  </div>
}
