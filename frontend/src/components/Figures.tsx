// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Twelve small theorems that fit in a square, one per field, each drawn in a 100 x 100 box in the current colour (the
// ink), so that every theme and ink draws them. One lies large and faint behind the middle pane (PaneFigure); the
// Personalization dialog shows them small, to choose from.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { reducedMotion } from '../pageMotion'

export const FIGURES = ['pyth', 'odd', 'binom', 'series', 'torus', 'commute', 'walk', 'hilbert', 'dyck', 'circle', 'carpet', 'root2'] as const
export type FigureName = typeof FIGURES[number]
/** The calm ones (no grid of lines that would compete with the interface's own edges) that conversations draw by chance.
 * The torus is left out: at the size of the pane only its arrow heads show, and they read as stray marks. */
const CALM: FigureName[] = ['pyth', 'circle', 'commute', 'root2']

export const FIGURE_INFO: Record<FigureName, { name: string; caption: string; field: string }> = {
  pyth: { name: 'Pythagoras', caption: 'a² + b² = c²', field: 'Geometry' },
  odd: { name: 'Odd numbers', caption: '1 + 3 + 5 + 7 + 9 = 5²', field: 'Arithmetic' },
  binom: { name: '(a + b)²', caption: '(a + b)² = a² + 2ab + b²', field: 'Algebra' },
  series: { name: 'Quarters', caption: '¼ + 1⁄16 + 1⁄64 + … = ⅓', field: 'Analysis' },
  torus: { name: 'Torus', caption: 'Glue the sides: a torus', field: 'Topology' },
  commute: { name: 'Commutative square', caption: 'The square commutes', field: 'Categories' },
  walk: { name: 'Brownian path', caption: 'A Brownian path in the square', field: 'Probability' },
  hilbert: { name: 'Hilbert’s curve', caption: 'Hilbert’s curve fills the square', field: 'Real analysis' },
  dyck: { name: 'Paths under the diagonal', caption: 'Paths under the diagonal: 1, 2, 5, 14, 42', field: 'Combinatorics' },
  circle: { name: 'Disc in the square', caption: 'The disc takes π/4 of the square', field: 'Measure' },
  carpet: { name: 'Sierpiński’s carpet', caption: 'Sierpiński’s carpet has area zero', field: 'Fractals' },
  root2: { name: 'Diagonal √2', caption: 'The diagonal is √2, not a fraction', field: 'Number theory' },
}

const fill = (x: number, y: number, w: number, h: number, opacity: number, key?: string | number) =>
  <rect key={key} x={x} y={y} width={w} height={h} fill="currentColor" fillOpacity={opacity} stroke="none" />
/** A small arrow head at (x, y), pointing right, up or down. */
function chevron(x: number, y: number, to: 'r' | 'u' | 'd', key?: string | number) {
  const s = 4.5
  const d = to === 'r' ? `M${x - s} ${y - s} L${x} ${y} L${x - s} ${y + s}` : to === 'u' ? `M${x - s} ${y + s} L${x} ${y} L${x + s} ${y + s}`
    : `M${x - s} ${y - s} L${x} ${y} L${x + s} ${y - s}`
  return <path key={key} d={d} />
}

/** The index of a point along Hilbert's curve of side n, as its cell (x, y). */
function hilbertCell(n: number, index: number) {
  let x = 0, y = 0, d = index
  for (let s = 1; s < n; s *= 2) {
    const rx = 1 & (d >> 1), ry = 1 & (d ^ rx)
    if (ry === 0) {
      if (rx === 1) { x = s - 1 - x; y = s - 1 - y }
      ;[x, y] = [y, x]
    }
    x += s * rx; y += s * ry; d >>= 2
  }
  return [x, y]
}

// One sample of a reflected random walk (seeded, as in the approved design): drawn once, the same everywhere.
const WALK = [
  'M26.0 74.0 L22.2 74.6 L21.5 73.4 L24.0 73.5 L23.3 78.2 L22.0 74.9 L18.5 73.6 L20.2 75.8 L23.1 80.6',
  '27.6 82.3 L31.1 84.1 L29.8 86.4 L30.0 86.0 L35.4 88.1 L34.3 88.1 L40.5 87.5 L42.6 89.3 L44.1 91.0',
  '43.0 89.9 L42.7 89.1 L45.0 92.7 L42.8 91.8 L40.3 90.1 L39.9 90.5 L38.9 83.8 L42.7 83.2 L41.1 85.1',
  '39.7 81.5 L41.1 82.8 L39.1 85.1 L40.2 82.3 L45.0 83.1 L42.1 84.5 L42.6 87.2 L39.2 90.1 L41.8 92.0',
  '43.6 90.4 L45.6 90.8 L43.6 92.1 L46.3 93.0 L46.8 91.0 L40.3 91.9 L33.9 92.7 L36.8 88.1 L35.7 89.4',
  '35.6 83.7 L37.7 83.8 L38.0 81.4 L38.0 81.8 L41.5 82.7 L50.8 81.7 L50.3 81.7 L48.3 85.8 L50.1 82.6',
  '50.5 85.7 L46.9 86.2 L46.4 92.5 L47.6 91.6 L46.2 89.3 L45.1 90.5 L41.1 90.1 L40.6 88.4 L40.2 90.4',
  '38.6 86.7 L42.2 90.7 L40.6 91.6 L33.9 91.5 L30.5 90.2 L36.3 87.0 L36.5 84.3 L31.8 81.3 L32.6 78.0',
  '31.2 80.0 L30.9 76.7 L34.9 77.1 L38.8 74.5 L43.3 71.1 L38.9 70.1 L38.0 70.9 L36.6 72.7 L40.3 71.1',
  '36.8 70.1 L39.0 72.4 L38.2 69.9 L38.3 72.6 L36.6 76.1 L37.3 77.0 L35.7 80.7 L36.0 76.9 L38.2 75.9',
  '41.2 76.5 L39.7 77.0 L38.5 75.0 L38.7 77.3 L39.0 77.2 L37.6 78.8 L38.4 81.4 L39.5 87.2 L35.5 87.1',
  '37.0 89.6 L33.1 86.5 L33.1 89.4 L36.1 85.5 L36.6 88.7 L36.7 86.1 L35.0 82.7 L38.2 82.1 L37.2 79.9',
  '36.9 77.7 L34.5 77.7 L34.0 79.0 L34.5 82.2 L34.5 83.0 L35.2 81.0 L38.4 79.6 L34.4 83.0 L36.2 81.6',
  '38.8 84.3 L40.8 81.3 L41.3 78.7 L39.8 77.3 L37.7 78.7 L35.8 80.5 L36.3 79.0 L36.9 80.9 L40.0 80.3',
  '44.7 81.9 L48.0 78.5 L45.4 81.8 L44.9 83.1 L48.1 79.4 L49.4 84.6 L51.6 85.0 L53.2 85.1 L55.4 88.6',
  '54.9 90.2 L55.8 92.3 L58.1 89.6 L61.2 91.9 L58.5 91.3 L54.8 90.7 L55.7 87.7 L53.8 85.5 L52.1 83.6',
  '49.4 85.2 L48.9 83.2 L51.6 81.8 L54.1 78.6 L57.9 77.6 L55.5 78.7 L52.1 76.0 L52.8 74.9 L54.0 75.3',
  '54.7 75.8 L56.7 75.9 L59.7 78.5 L54.7 74.0 L58.8 72.9 L59.4 72.7 L60.2 78.6 L58.5 78.9 L58.6 76.2',
  '56.4 75.5 L56.5 76.7 L51.5 72.7 L55.9 72.3 L58.1 71.3 L56.4 76.9 L53.2 74.6 L55.1 74.8 L50.9 75.3',
  '52.9 71.4 L51.6 73.5 L56.7 67.5 L55.0 67.7 L52.7 65.4 L51.4 66.9 L48.8 69.2 L51.0 71.6 L55.1 70.3',
  '55.1 73.0 L58.5 75.5 L57.4 74.4 L54.1 73.3 L51.8 72.1 L50.9 74.4 L53.3 74.4 L50.4 74.3 L51.6 76.6',
  '52.2 78.8 L50.6 80.6 L52.6 79.8 L50.8 83.1 L48.3 85.0 L47.6 84.2 L47.1 83.1 L47.1 87.9 L51.0 87.6',
  '52.3 90.1 L51.3 91.0 L51.4 92.8 L49.0 89.9 L46.5 88.3 L49.3 87.6 L51.7 86.6 L49.3 87.1 L48.4 82.9',
  '48.6 86.1 L48.1 83.0 L46.3 80.0 L45.7 77.6 L45.5 78.1 L49.1 75.2 L43.8 79.6 L45.0 78.7 L46.4 76.4',
  '45.6 78.2 L44.9 78.7 L46.2 79.1 L45.6 80.5 L49.2 83.9 L47.0 86.0 L42.1 82.4 L43.2 83.9 L46.9 79.5',
  '49.8 78.2 L48.6 79.4 L52.4 77.0 L48.0 75.6 L47.8 78.8 L48.9 78.1 L47.6 77.0 L50.2 72.7 L48.5 70.5',
  '51.5 71.0 L49.9 73.0 L55.0 75.7 L51.7 75.3 L54.7 70.6 L51.6 69.6 L53.1 67.6 L53.5 67.2 L54.5 64.2',
  '48.8 58.7 L49.3 61.3 L50.6 57.2 L46.1 56.5 L43.8 51.8 L42.4 49.8 L42.1 50.8 L42.7 51.4 L44.1 51.2',
  '43.0 50.3 L46.1 49.6 L48.3 54.0 L52.8 48.5 L53.3 51.1 L52.2 49.3 L48.5 47.6 L48.5 42.7 L48.5 40.6',
  '48.6 37.8 L48.9 38.3 L47.1 36.6 L49.6 38.3 L47.7 39.5 L44.7 38.2 L37.2 36.7 L39.0 35.5 L40.5 33.9',
  '41.4 33.5 L38.9 39.0 L36.7 35.5 L37.1 36.8 L38.0 36.6 L39.3 39.0 L40.9 35.5 L45.4 35.4 L40.2 37.6',
  '39.8 38.4 L45.0 37.1 L43.4 34.5 L43.9 36.3 L45.0 36.8 L39.5 37.5 L42.3 36.2 L41.0 33.6 L41.7 29.6',
  '46.7 29.1 L45.1 26.0 L46.6 28.6 L45.2 29.0 L46.0 31.6 L47.6 34.8 L44.0 41.7 L42.7 38.8 L40.3 39.8',
  '42.4 46.2 L45.6 44.2 L44.7 43.1 L43.2 42.7 L41.7 45.7 L42.6 47.4 L42.2 44.4 L43.4 43.5 L48.6 46.7',
  '45.5 44.2 L44.1 43.7 L47.1 43.2 L48.4 42.5 L47.8 45.7 L47.9 50.8 L47.9 51.9 L48.9 53.7 L54.0 51.9',
  '52.7 49.5 L57.4 50.8 L58.6 52.0 L53.9 54.1 L54.2 55.0 L54.5 54.8 L54.4 53.3 L53.8 55.0 L48.4 57.2',
  '50.1 54.5 L51.5 55.4 L50.2 59.8 L50.7 59.5 L47.4 65.2 L48.0 66.1 L47.5 71.5 L47.1 75.6 L49.9 78.2',
  '51.6 81.3 L51.4 75.9 L44.4 78.9 L39.2 82.4 L47.2 77.5 L48.9 78.8 L47.1 73.7 L46.9 78.2 L46.7 78.2',
  '46.9 78.4 L47.7 84.3 L45.5 79.7 L47.8 78.4 L46.5 74.8 L46.1 73.7 L47.3 72.7 L43.5 74.1 L43.4 69.2',
  '42.5 71.2 L42.4 70.4 L44.0 68.8 L42.2 70.2 L41.9 68.7 L42.5 69.4 L45.0 72.0 L45.3 72.0 L42.9 72.6',
  '42.0 74.8 L44.1 76.5 L44.0 77.4 L48.0 81.9 L46.5 74.6 L48.2 70.7 L48.4 71.9 L52.3 71.6 L52.0 70.1',
  '52.9 67.0 L54.4 68.0 L58.0 67.2 L58.9 67.8 L58.9 65.4 L57.5 65.6 L58.8 68.3 L57.3 69.0 L58.9 71.3',
  '59.7 71.9 L58.8 72.1 L58.4 67.7 L56.6 61.5 L58.0 63.9 L57.1 64.4 L57.6 63.8 L61.5 63.4 L62.4 63.3',
  '67.6 59.1 L68.2 55.8 L66.5 53.4 L68.5 50.7 L66.0 49.9 L63.6 47.4 L67.8 45.7 L65.8 49.4 L66.1 52.3',
  '61.9 51.7 L63.3 52.3 L64.7 55.6 L66.3 58.5 L68.4 56.7 L68.9 60.1 L66.6 61.6 L68.3 65.1 L64.1 71.4',
  '60.1 71.5 L66.8 68.1 L72.7 68.9 L77.7 72.7 L78.2 70.7 L77.5 67.5 L74.0 68.6 L70.3 69.6 L70.2 69.3',
  '67.6 66.2 L69.8 63.8 L68.4 63.4 L70.2 68.6 L75.4 70.8 L77.2 72.6 L76.8 72.1',
].join(' L')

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

function carpet() {
  const holes: ReactNode[] = []
  for (let level = 1; level <= 3; level++) {
    const n = 3 ** level, s = 100 / n
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      let inner = i % 3 === 1 && j % 3 === 1
      for (let k = 1; k < level && inner; k++) inner = !(Math.floor(i / 3 ** k) % 3 === 1 && Math.floor(j / 3 ** k) % 3 === 1)
      if (inner) holes.push(fill(i * s, j * s, s, s, 0.4, `${level}-${i}-${j}`))
    }
  }
  return holes
}

function dyck() {
  let x = 0, y = 100, d = 'M0 100'
  for (const step of 'ENEENENNEN') { if (step === 'E') x += 20; else y -= 20; d += ` L${x} ${y}` }
  return d
}

/** The body of each figure; all but the commutative square are drawn inside their square's frame. */
function body(name: FigureName): ReactNode {
  switch (name) {
    case 'pyth': return <path d="M30 0 L100 30 L70 100 L0 70 Z" fill="currentColor" fillOpacity={0.12} />
    case 'odd': return <>{[5, 3, 1].map((k) => fill(100 - 20 * k, 100 - 20 * k, 20 * k, 20 * k, 0.07, k))}{fill(80, 80, 20, 20, 0.45)}
      {[1, 2, 3, 4].map((k) => <path key={'p' + k} d={`M${100 - 20 * k} 100 V${100 - 20 * k} H100`} />)}</>
    case 'binom': return <>{fill(0, 0, 62, 62, 0.12)}{fill(62, 62, 38, 38, 0.3)}<path d="M62 0 V100 M0 62 H100" /></>
    case 'series': return <>{series()}</>
    case 'torus': return <>{chevron(52, 0, 'r', 1)}{chevron(52, 100, 'r', 2)}{chevron(0, 46, 'u', 3)}{chevron(0, 54, 'u', 4)}{chevron(100, 46, 'u', 5)}{chevron(100, 54, 'u', 6)}</>
    case 'commute': return <>{[[16, 16], [84, 16], [16, 84], [84, 84]].map(([x, y]) => fill(x - 4, y - 4, 8, 8, 0.9, x + '-' + y))}
      <path d="M26 16 H74 M26 84 H74 M16 26 V74 M84 26 V74" />{chevron(74, 16, 'r', 1)}{chevron(74, 84, 'r', 2)}{chevron(16, 74, 'd', 3)}{chevron(84, 74, 'd', 4)}</>
    case 'walk': return <><path strokeWidth={1} d={WALK} />{fill(73.75, 69.12, 6, 6, 1)}</>
    case 'hilbert': return <path d={'M' + Array.from({ length: 64 }, (_, i) => hilbertCell(8, i)).map(([a, b]) => `${6.25 + 12.5 * a} ${93.75 - 12.5 * b}`).join(' L')} />
    case 'dyck': return <><path strokeOpacity={0.25} strokeWidth={1} d={[1, 2, 3, 4].map((i) => `M${20 * i} 0 V100 M0 ${20 * i} H100`).join(' ')} />
      <path strokeDasharray="3 4" d="M0 100 L100 0" /><path strokeWidth={2.5} d={dyck()} /></>
    case 'circle': return <circle cx={50} cy={50} r={50} fill="currentColor" fillOpacity={0.1} />
    case 'carpet': return <>{carpet()}</>
    case 'root2': return <><path strokeWidth={2.5} d="M0 100 L100 0" /><path d="M88 100 V88 H100" /></>
  }
}

/** One figure in its square. `frame`: how strongly the square's own sides are drawn (faint behind the pane). */
export function SquareFigure({ name, className, frame = 1, pane = false }: { name: FigureName; className?: string; frame?: number; pane?: boolean }) {
  // Behind the pane the square's top and bottom are the pane's own edges; small, it keeps a margin for its lines.
  return <svg className={'square-figure' + (className ? ' ' + className : '')} viewBox={pane ? '0 0 100 100' : '-2 -2 104 104'} aria-hidden="true" focusable="false">
    <g stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" fill="none">
      {name !== 'commute' && <rect x={0} y={0} width={100} height={100} strokeOpacity={frame} />}
      {body(name)}
    </g>
  </svg>
}

// -- the choice, remembered per browser like the theme and the ink -------------------------------------------------

/** 'none', 'auto' (a different calm figure for each conversation, Pythagoras on the start page), or one figure. */
export type BackgroundChoice = 'none' | 'auto' | FigureName
const KEY = 'square-background'
const CHANGE = 'square-background-change'

export function readBackground(): BackgroundChoice {
  try {
    const value = localStorage.getItem(KEY)
    return value === 'none' || (FIGURES as readonly string[]).includes(value || '') ? value as BackgroundChoice : 'auto'
  } catch { return 'auto' }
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
  const name = choice === 'none' ? null : choice === 'auto' ? (chat ? figureFor(chat) : 'pyth') : choice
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
    anchor.current?.querySelectorAll('.square-figure').forEach((figure) => {
      const leaving = figure.classList.contains('pane-figure-leaving')
      if (!figure.getAnimations().length) figure.animate([{ opacity: leaving ? 1 : 0 }, { opacity: leaving ? 0 : 1 }], { duration: 500, easing: 'ease', fill: 'forwards' })
    })
  }, [shown])
  useLayoutEffect(() => {
    const pane = anchor.current?.parentElement
    if (!pane) return
    setHeight(pane.clientHeight)
    const observer = new ResizeObserver(() => setHeight(pane.clientHeight))
    observer.observe(pane)
    return () => observer.disconnect()
  }, [])
  return <div className="pane-figure-anchor" ref={anchor} aria-hidden="true">
    {shown.length > 0 && <div className={'pane-figure' + (chat ? ' pane-figure-quiet' : '')} style={{ height }}>
      {shown.map((item) => <SquareFigure key={item.name} name={item.name} frame={0.4} pane className={item.leaving ? 'pane-figure-leaving' : undefined} />)}
    </div>}
  </div>
}
