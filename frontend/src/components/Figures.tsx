// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The background behind the middle pane, in one of two places (Louis's design of 2026-12-05, after people found the
// 1.1.0 square too visible and too distracting: ui-revamp/quieter-backgrounds-2026-12-05/DESIGN-BRIEF.md).
//
// Off the edge: one square tilted by 18 degrees, its face in the page's own colour and only its edge drawn, faint
// (--whisper in theme.css), with no light behind it, at one strength everywhere: no fade towards the text, the same on
// the start page and in a conversation. Archimedes draws the disc in it. On the start page and a project's page it
// stands large and further in (it may pass behind their content); in a conversation it lies in the right margin, clear
// of the text column; between the two it glides (0.75 s), across a change of view too (the place is carried, as
// pageMotion.ts carries the message box). Thinking animations: Yes, Not while thinking (the default) or No. With Yes it
// follows this conversation's work, never with reduced motion: the square adds a turned copy for each agent at work and
// turns slowly, Archimedes adds a side to the polygon in the disc; both come back to rest when the work stops.
//
// Under the text: the first, static figures of the redesign (2026-12-04), a small theorem in its square, tilted, as tall
// as the pane and centred, faint (--still), fainter in a conversation. They never move with the work. With Square chosen,
// each conversation draws one of six, Pythagoras on the start page.
//
// Archimedes, in either place, unless Thinking animations are No: going from the start page to a conversation or back,
// the polygons run once through the disc, from the triangle to the twelve-sided one, which fades into the circle. With
// No nothing moves inside a figure: off the edge it only glides to its place.
//
// Squared paper (the first interface's look) and None are the other choices, in either place. The animation loop runs
// only while something moves, never in a hidden tab, and reads no layout.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type Ref } from 'react'
import { reducedMotion } from '../pageMotion'

export type Place = 'edge' | 'under'
export const EDGE_CHOICES = ['square', 'disc', 'paper', 'none'] as const
export const UNDER_CHOICES = ['square', 'odd', 'quarters', 'disc', 'paper', 'none'] as const
export type EdgeChoice = typeof EDGE_CHOICES[number]
export type UnderChoice = typeof UNDER_CHOICES[number]
export type BackgroundChoice = UnderChoice
/** Thinking animations: 'on' Yes, 'off' Not while thinking (the default), 'none' No. */
export type Thinking = 'on' | 'off' | 'none'
export type Backdrop = { place: Place; edge: EdgeChoice; under: UnderChoice; thinking: Thinking }
export const isFigure = (choice: BackgroundChoice) => choice !== 'paper' && choice !== 'none'
/** The background drawn in the chosen place. */
export const backgroundOf = (look: Backdrop): BackgroundChoice => look.place === 'under' ? look.under : look.edge

// -- off the edge: the square and Archimedes -------------------------------------------------------------------------
// Each is drawn on one square of half-side A in a box from -100 to 100, then tilted with it. In a conversation the page
// shows the square's left side, so both grow from that side or its corners. `dev` is how far the work has developed the
// figure: 0 at rest, the number of agents at work once they all are.
type EdgeFigure = 'square' | 'disc'
const A = 60, TILT = 18, LINE = 0.58, EDGE = 0.85
const part = (x: number) => Math.max(0, Math.min(1, x))
const n = (v: number) => v.toFixed(2)
const line = (d: string, o: number, more = '') => o > 0.004 ? `<path class="backlit-copy" d="${d}" ${more} stroke-opacity="${(o * LINE).toFixed(3)}"/>` : ''
const tint = (d: string, o: number) => o > 0.002 ? `<path class="backlit-tint" d="${d}" fill-opacity="${o.toFixed(3)}"/>` : ''
const SQUARE = `M${-A} ${-A}H${A}V${A}H${-A}Z`
const ring = (r: number) => `M${n(r)} 0A${n(r)} ${n(r)} 0 1 1 ${n(-r)} 0A${n(r)} ${n(r)} 0 1 1 ${n(r)} 0Z`

/** The polygons in a disc of radius `r` about (cx, cy): the k-gon with strength 1 − |sides − k|, from the triangle to
 * the twelve-sided one, first corner at `turn` radians from the left. */
function polygons(sides: number, r: number, cx: number, cy: number, turn: number, stroke: (d: string, o: number) => string) {
  let s = ''
  for (let k = 3; k <= 12; k++) {
    const o = Math.max(0, 1 - Math.abs(sides - k))
    if (o <= 0) continue
    let d = ''
    for (let i = 0; i < k; i++) {
      const a = Math.PI + i * 2 * Math.PI / k + turn
      d += (i ? 'L' : 'M') + n(cx + r * Math.cos(a)) + ' ' + n(cy + r * Math.sin(a))
    }
    s += stroke(d + 'Z', o)
  }
  return s
}

/** `same`: the whole square turns while it works, and looks the same again after that many degrees. `timed`: its
 * drawing changes with time while it works. */
const FIGURES: Record<EdgeFigure, { same?: number; timed?: boolean; lines: (dev: number, time: number) => string }> = {
  // Each agent at work adds a turned copy that peels off the square: two make an eight-pointed star, more a ring.
  square: {
    same: 90,
    lines(dev) { let s = ''; for (let k = 1; k < Math.ceil(dev); k++) s += line(SQUARE, part(dev - k), `transform="rotate(${n(k * 90 / dev)})"`); return s },
  },
  // The disc takes π/4 of the square; each agent at work adds a side to the polygon in it, from the triangle on.
  disc: {
    timed: true,
    lines(dev, time) { return line(ring(A), 1) + polygons(dev + 2, A, 0, 0, time * 0.06, (d, o) => tint(d, 0.05 * o) + line(d, o)) },
  },
}

/** The square, its face in the page's colour and its edge in the ink. The lines of the figure are written by the caller
 * into the `lines` group, outside React. */
function BacklitSvg({ svg, turn, lines, rest }: {
  svg?: Ref<SVGSVGElement>; turn?: Ref<SVGGElement>; lines?: Ref<SVGGElement>; rest?: { name: EdgeFigure; box: string }
}) {
  return <svg ref={svg} className="backlit" viewBox={rest?.box || '-100 -100 200 200'} aria-hidden="true" focusable="false">
    <g ref={turn} transform={rest ? `rotate(${TILT})` : undefined}>
      <path className="backlit-base" d={SQUARE} />
      {rest ? <g dangerouslySetInnerHTML={{ __html: FIGURES[rest.name].lines(0, 0) }} /> : <g ref={lines} />}
      <path className="backlit-copy" d={SQUARE} strokeOpacity={EDGE} />
    </g>
  </svg>
}

/** An off-the-edge figure at rest, small, for the chooser (at full strength, so that it reads at that size). */
export function FigureMark({ name }: { name: EdgeFigure }) {
  return <BacklitSvg rest={{ name, box: '-82 -82 164 164' }} />
}

// -- under the text: the static figures -------------------------------------------------------------------------------
// Each drawn in a 100 x 100 box in the ink and tilted by 18 degrees with its square, so that no line behind the text runs
// along the page (a horizontal or vertical line reads as grid paper).
type StillName = 'pyth' | 'circle' | 'binom' | 'odd' | 'series' | 'quarters4'
/** The ones a conversation draws when Square is chosen, picked by its id. */
const STILL_SET: StillName[] = ['pyth', 'circle', 'binom', 'odd', 'series', 'quarters4']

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
function body(name: StillName): ReactNode {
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

/** One static figure in its square, tilted. `frame`: how strongly the square's own sides are drawn. `polygons`: a group
 * for Archimedes's run of polygons, written by the caller. */
function SquareFigure({ name, frame = 1, pane = false, polygonsRef, className }: {
  name: StillName; frame?: number; pane?: boolean; polygonsRef?: Ref<SVGGElement>; className?: string
}) {
  return <svg className={'square-figure' + (className ? ' ' + className : '')} viewBox={pane ? '-13 -13 126 126' : '-15 -15 130 130'} aria-hidden="true" focusable="false">
    <g transform="rotate(18 50 50)" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" fill="none">
      <rect x={0} y={0} width={100} height={100} strokeOpacity={frame} />
      {body(name)}
      {polygonsRef && <g ref={polygonsRef} />}
    </g>
  </svg>
}

const STILL_OF: Record<Exclude<UnderChoice, 'square' | 'paper' | 'none'>, StillName> = { odd: 'odd', quarters: 'series', disc: 'circle' }

/** An under-the-text figure, small, for the chooser; Square shows Pythagoras, the first of its six. */
export function StillMark({ choice }: { choice: Exclude<UnderChoice, 'paper' | 'none'> }) {
  return <SquareFigure name={choice === 'square' ? 'pyth' : STILL_OF[choice]} />
}

/** Squared paper, small, for the chooser: a few squares and the red margin rule. */
export function PaperPreview() {
  return <span className="paper-preview"><span /></span>
}

/** A stable pick for a conversation: FNV-1a of its id, among the six. */
function stillFor(chat: string): StillName {
  let hash = 0x811c9dc5
  for (let i = 0; i < chat.length; i++) hash = Math.imul(hash ^ chat.charCodeAt(i), 0x01000193)
  return STILL_SET[(hash >>> 0) % STILL_SET.length]
}

// -- the choice, remembered per browser like the theme and the ink ---------------------------------------------------

const OLD_KEY = 'square-background'  // 1.1.0: one background for both places
const PLACE_KEY = 'square-background-place'
const EDGE_KEY = 'square-background-edge'
const UNDER_KEY = 'square-background-under'
const THINKING_KEY = 'square-background-thinking'  // new key: Not while thinking by default, also for 1.1.0's browsers
const CHANGE = 'square-background-change'

function read(key: string) {
  try { return localStorage.getItem(key) } catch { return null }
}
const among = <T extends string>(list: readonly T[], value: string | null): T | null => (list as readonly string[]).includes(value || '') ? value as T : null

/** The saved choices. A browser that chose under 1.1.0 keeps what still exists: its background goes to the place it was
 * shown in (Odd numbers and Quarters only exist under the text, Squared paper and None go to both). */
export function readBackdrop(): Backdrop {
  const place: Place = read(PLACE_KEY) === 'under' ? 'under' : 'edge'
  const old = read(OLD_KEY) === 'series' ? 'quarters' : read(OLD_KEY) === 'circle' ? 'disc' : read(OLD_KEY)
  const oldPlain = old === 'paper' || old === 'none' ? old : null
  const edge = among(EDGE_CHOICES, read(EDGE_KEY)) || oldPlain || (place === 'edge' && among(EDGE_CHOICES, old)) || 'square'
  const under = among(UNDER_CHOICES, read(UNDER_KEY)) || oldPlain || (place === 'under' || old === 'odd' || old === 'quarters' ? among(UNDER_CHOICES, old) : null) || 'disc'
  const thinking = read(THINKING_KEY)
  return { place, edge, under, thinking: thinking === 'on' || thinking === 'none' ? thinking : 'off' }
}

export function applyBackdrop({ place, edge, under, thinking }: Backdrop) {
  try {
    localStorage.setItem(PLACE_KEY, place)
    localStorage.setItem(EDGE_KEY, edge)
    localStorage.setItem(UNDER_KEY, under)
    localStorage.setItem(THINKING_KEY, thinking)
  } catch { /* private mode: the choice lasts for this page */ }
  window.dispatchEvent(new Event(CHANGE))
}

/** The choices as one string (a stable snapshot), followed in this tab and in the others. */
function useBackdrop(): Backdrop {
  const value = useSyncExternalStore((change) => {
    window.addEventListener(CHANGE, change)
    window.addEventListener('storage', change)
    return () => { window.removeEventListener(CHANGE, change); window.removeEventListener('storage', change) }
  }, () => { const { place, edge, under, thinking } = readBackdrop(); return `${place} ${edge} ${under} ${thinking}` })
  const [place, edge, under, thinking] = value.split(' ')
  return { place: place as Place, edge: edge as EdgeChoice, under: under as UnderChoice, thinking: thinking as Thinking }
}

// -- the run of polygons through Archimedes's disc --------------------------------------------------------------------
// From the start page to a conversation or back, once: `sides` goes from 2 (nothing) through the triangle to the
// twelve-sided polygon and on to 13, where it has faded into the circle.
const RUN_MS = 1800
const runSides = (t: number) => 2 + 11 * Math.min(1, t / RUN_MS)
/** The last page drawn ('start' or 'chat'), kept across the views that replace one another. */
let lastPage: 'start' | 'chat' | null = null

/** Counts each change between the start page (or a project's page) and a conversation, also when one view replaces
 * another; the first page drawn counts nothing. */
function usePageChange(chat: string | null) {
  const page = chat ? 'chat' : 'start'
  const [count, setCount] = useState(0)
  useLayoutEffect(() => {
    const before = lastPage
    lastPage = page
    if (before && before !== page) setCount((value) => value + 1)
  }, [page])
  return count
}

// -- where the square lies off the edge -------------------------------------------------------------------------------

type At = 'start' | 'edge'
/** The pane (W x H, with a title bar of `bar` px) and the right edge of its text column. */
type Pane = { width: number; height: number; bar: number; textEnd: number }
type Spot = { transform: string }

/** The square's place in the pane. The square's box is 800 px, moved and scaled as a whole, so its lines keep their
 * width at every size. In a conversation its widest reach (0.4 of the box, turned copies included) stays 16 px clear of
 * the text column; in a narrow pane at least a tenth of it stays on the page. */
function spotOf(at: At, { width: W, height: H, bar, textEnd }: Pane): Spot {
  let size: number, x: number, y: number
  if (at === 'start') { size = Math.min(Math.max(H * 1.04, 560), 880, W * 1.05); x = Math.max(W * 0.74, W - size * 0.42); y = H * 0.55 }
  else { size = Math.min(H * 0.86, 700, W * 0.9); x = Math.min(Math.max(W + size * 0.06, textEnd + 16 + 0.4 * size), W + 0.3 * size); y = bar + (H - bar) * 0.47 }
  return { transform: `translate(${(x - size / 2).toFixed(1)}px, ${(y - size / 2).toFixed(1)}px) scale(${(size / 800).toFixed(4)})` }
}

type Fig = { dev: number; turn: number; time: number }
const atRest = (): Fig => ({ dev: 0, turn: 0, time: 0 })
/** What the view just replaced left (its square's place and form), for the view that replaces it in the same commit. */
let carried: { name: EdgeFigure; spot: Spot; fig: Fig; at: number } | null = null
const CARRY_MS = 200
const GLIDE_MS = 750

/** The square off the edge: placed, developed by the work when `moving`, and run through by the polygons when `run`
 * changes (Archimedes), if `runs`. */
function Backlit({ name, at, pane, work, moving, run, runs, enter, leaving }: {
  name: EdgeFigure; at: At; pane: Pane; work: number; moving: boolean; run: number; runs: boolean; enter: boolean; leaving: boolean
}) {
  const box = useRef<HTMLDivElement>(null)
  const turnG = useRef<SVGGElement>(null)
  const linesG = useRef<SVGGElement>(null)
  const [still] = useState(reducedMotion)
  const fig = useRef<Fig>(atRest())
  const from = useRef<Spot | null>(null)
  const spot = useRef<Spot | null>(null)
  const drawn = useRef('')
  const runFrom = useRef(-Infinity)

  const draw = () => {
    const f = fig.current
    turnG.current?.setAttribute('transform', `rotate(${n(TILT + f.turn)})`)
    const lines = FIGURES[name].lines(f.dev, f.time)
    if (linesG.current && lines !== drawn.current) { linesG.current.innerHTML = lines; drawn.current = lines }
  }
  // The view this one replaces has left its square in this commit (read here, not while rendering, which comes first).
  useLayoutEffect(() => {
    const left = carried
    carried = null
    if (left && left.name === name && performance.now() - left.at < CARRY_MS) {
      from.current = left.spot
      if (!still) fig.current = { ...left.fig }
    }
    draw()
  }, [])

  // The place: glides when the page changes, follows a resize at once (unless a glide is under way), and starts where
  // the view just replaced left it. A new figure fades in.
  const placed = useRef<{ at: At; glide: number } | null>(null)
  const entering = useRef(enter)
  useLayoutEffect(() => {
    const element = box.current
    if (!element || !pane.width || !pane.height) return
    const target = spotOf(at, pane)
    const set = (s: Spot, opacity = '') => { element.style.transform = s.transform; element.style.opacity = opacity }
    const jump = (s: Spot, opacity = '') => {
      element.classList.add('pane-sig-jump')
      set(s, opacity)
      void getComputedStyle(element).transform  // the jump is drawn before the transitions come back
      element.classList.remove('pane-sig-jump')
    }
    const now = performance.now()
    const before = placed.current
    if (!before) {
      if (from.current && !still) { jump(from.current); set(target); placed.current = { at, glide: now } }
      else if (entering.current && !still) { jump(target, '0'); set(target); placed.current = { at, glide: -Infinity } }
      else { jump(target); placed.current = { at, glide: -Infinity } }
    } else if (before.at !== at) { set(target); placed.current = { at, glide: now } }
    else if (now - before.glide < GLIDE_MS) set(target)
    else jump(target)
    spot.current = target
  }, [at, pane, still])

  // Leaving (another view replaces this one): the place and the form, for the next view to start from.
  useLayoutEffect(() => () => {
    if (spot.current) carried = { name, spot: spot.current, fig: { ...fig.current }, at: performance.now() }
  }, [name])

  // The movement: one loop, running only while something moves.
  const goal = useRef({ work })
  goal.current = { work: still || !moving ? 0 : work }
  const wake = useRef(() => {})
  useEffect(() => {
    if (still) return
    let frame = 0, last = 0
    const figure = FIGURES[name]
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      const f = fig.current, g = goal.current, ease = Math.min(1, dt * 3)
      const working = g.work > 0
      let moved = false
      // Archimedes's run of polygons, once, over the work's own polygon if any.
      const t = now - runFrom.current
      const running = name === 'disc' && t < RUN_MS
      if (running) { f.dev = Math.max(g.work, runSides(t) - 2); moved = true }
      else if (runFrom.current > -Infinity && name === 'disc') { runFrom.current = -Infinity; f.dev = g.work; moved = true }
      else {
        // At work, the figure develops with the agents at work and comes back to its resting form when they stop.
        const dev = g.work
        if (Math.abs(f.dev - dev) > 0.002) { f.dev += (dev - f.dev) * Math.min(1, dt * 0.6); moved = true }
        else if (f.dev !== dev) { f.dev = dev; moved = true }
      }
      if (working) { f.time += dt; if (figure.timed && f.dev > 0) moved = true }
      // The square turns as a whole while it works; at rest it comes back to its own tilt by the shorter way, eased and
      // never faster than 150 degrees a second.
      if (figure.same && working) { f.turn += dt * 4; moved = true }
      else {
        const same = figure.same || 90, rest = Math.round(f.turn / same) * same, left = rest - f.turn
        if (Math.abs(left) > 0.02) { f.turn += Math.sign(left) * Math.min(Math.abs(left) * ease, dt * 150); moved = true } else f.turn = rest
      }
      if (moved) { draw(); frame = requestAnimationFrame(tick) } else frame = 0
    }
    const start = () => { if (!frame && !document.hidden) { last = performance.now(); frame = requestAnimationFrame(tick) } }
    const visibility = () => { if (document.hidden) { cancelAnimationFrame(frame); frame = 0 } else start() }
    wake.current = start
    document.addEventListener('visibilitychange', visibility)
    start()
    return () => { cancelAnimationFrame(frame); document.removeEventListener('visibilitychange', visibility); wake.current = () => {} }
  }, [name, still])
  useEffect(() => { wake.current() }, [work, moving])
  const ran = useRef(run)
  useEffect(() => {
    if (run === ran.current) return
    ran.current = run
    if (still || !runs || name !== 'disc') return
    runFrom.current = performance.now()
    wake.current()
  }, [run, runs, still, name])

  return <div className="pane-figure" style={{ height: pane.height }}>
    <div className={'pane-sig' + (leaving ? ' pane-sig-swap' : '')} ref={box}>
      <BacklitSvg turn={turnG} lines={linesG} />
    </div>
  </div>
}

/** The static figures under the text: the new one fades in over the old one, which fades out. Archimedes's polygons run
 * through its disc when `run` changes, if `runs`. */
function StillFigures({ name, quiet, height, run, runs }: { name: StillName | null; quiet: boolean; height: number; run: number; runs: boolean }) {
  const [shown, setShown] = useState<{ name: StillName; leaving: boolean }[]>(() => name ? [{ name, leaving: false }] : [])
  const wrap = useRef<HTMLDivElement>(null)
  const poly = useRef<SVGGElement>(null)
  useEffect(() => {
    setShown((items) => {
      if (items.at(-1)?.name === name && !items.at(-1)?.leaving) return items
      return [...items.filter((item) => item.name !== name).map((item) => ({ ...item, leaving: true })), ...(name ? [{ name, leaving: false }] : [])]
    })
    const timer = window.setTimeout(() => setShown((items) => items.filter((item) => !item.leaving)), 520)
    return () => window.clearTimeout(timer)
  }, [name])
  // A change of figure fades across (script-driven: a CSS animation under the sticky anchor of a scrolling start page
  // did not start in Chromium). Each figure fades once per change of its part.
  const changed = useRef(false)
  useLayoutEffect(() => {
    if (!changed.current) { changed.current = true; return }
    if (reducedMotion()) return
    wrap.current?.querySelectorAll<SVGSVGElement>('.square-figure').forEach((figure) => {
      const fade = figure.classList.contains('pane-figure-leaving') ? 'out' : 'in'
      if (figure.dataset.fade === fade) return
      figure.dataset.fade = fade
      figure.getAnimations().forEach((animation) => animation.cancel())
      figure.animate([{ opacity: fade === 'out' ? 1 : 0 }, { opacity: fade === 'out' ? 0 : 1 }], { duration: 500, easing: 'ease', fill: 'forwards' })
    })
  }, [shown])
  // The run of polygons through the disc (the figure's own frame: radius 50 about the square's centre).
  const ran = useRef(run)
  useEffect(() => {
    if (run === ran.current) return
    ran.current = run
    if (reducedMotion() || !runs || name !== 'circle') return
    let frame = 0
    const begin = performance.now()
    const tick = (now: number) => {
      const group = poly.current
      if (!group) return
      const t = now - begin
      group.innerHTML = t < RUN_MS ? polygons(runSides(t), 50, 50, 50, 0, (d, o) =>
        `<path d="${d}" stroke-opacity="${o.toFixed(3)}" fill="currentColor" fill-opacity="${(0.05 * o).toFixed(3)}"/>`) : ''
      if (t < RUN_MS) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => { cancelAnimationFrame(frame); if (poly.current) poly.current.innerHTML = '' }
  }, [run, runs, name])
  if (!shown.length) return null
  return <div className={'pane-figure pane-figure-still' + (quiet ? ' pane-figure-quiet' : '')} ref={wrap} style={{ height }}>
    {shown.map((item) => <SquareFigure key={item.name} name={item.name} frame={0.4} pane
      polygonsRef={!item.leaving && item.name === 'circle' ? poly : undefined}
      className={item.leaving ? 'pane-figure-leaving' : undefined} />)}
  </div>
}

/** The background behind the middle pane, never taking clicks. It hangs from a sticky anchor at the top of the pane, so
 * a start page that scrolls (a phone) leaves it in place. `work`: how many things work in this conversation (0 at
 * rest). */
export function PaneFigure({ chat, work = 0 }: { chat: string | null; work?: number }) {
  const look = useBackdrop()
  const background = backgroundOf(look)
  const edgeFigure: EdgeFigure | null = look.place === 'edge' && (background === 'square' || background === 'disc') ? background : null
  const still: StillName | null = look.place === 'under' && isFigure(background)
    ? background === 'square' ? (chat ? stillFor(chat) : 'pyth') : STILL_OF[background as keyof typeof STILL_OF]
    : null
  const run = usePageChange(chat)
  const anchor = useRef<HTMLDivElement>(null)
  const [pane, setPane] = useState<Pane>({ width: 0, height: 0, bar: 0, textEnd: 0 })
  // The pane's size, the title bar's height (the conversation's square is centred below it; the squared paper's margin
  // rule starts under it) and the right edge of the text column (--measure, centred, with 24 px of padding each side).
  useLayoutEffect(() => {
    const element = anchor.current?.parentElement
    if (!element) return
    const bar = element.querySelector<HTMLElement>(':scope > .chat-titlebar')
    const measure = () => {
      const width = element.clientWidth
      const column = parseFloat(getComputedStyle(element).getPropertyValue('--measure')) || 760
      const next = { width, height: element.clientHeight, bar: bar?.offsetHeight ?? 0, textEnd: width / 2 + Math.min(column, width - 48) / 2 }
      setPane((now) => now.width === next.width && now.height === next.height && now.bar === next.bar && now.textEnd === next.textEnd ? now : next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (bar) observer.observe(bar)
    return () => observer.disconnect()
  }, [])
  // A change of figure off the edge: the square fades out (0.2 s), and the new one fades in.
  const [shown, setShown] = useState(edgeFigure)
  const [leaving, setLeaving] = useState(false)
  const [changed, setChanged] = useState(false)
  useEffect(() => {
    if (edgeFigure === shown) { setLeaving(false); return }
    setChanged(true)
    if (!shown || reducedMotion()) { setShown(edgeFigure); return }
    setLeaving(true)
    const timer = window.setTimeout(() => { setShown(edgeFigure); setLeaving(false) }, 210)
    return () => window.clearTimeout(timer)
  }, [edgeFigure, shown])
  return <div className="pane-figure-anchor" ref={anchor} aria-hidden="true">
    {/* Squared paper: the grid over the whole pane, not tilted, and the margin rule left of the column. */}
    {background === 'paper' && <div className="pane-paper" style={{ height: pane.height, '--paper-top': pane.bar + 'px' } as CSSProperties}><span className="pane-paper-rule" /></div>}
    <StillFigures name={still} quiet={!!chat} height={pane.height} run={run} runs={look.thinking !== 'none'} />
    {shown && <Backlit key={shown} name={shown} at={chat ? 'edge' : 'start'} pane={pane} work={work} moving={look.thinking === 'on'}
      run={run} runs={look.thinking !== 'none'} enter={changed} leaving={leaving} />}
  </div>
}
