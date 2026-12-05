// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The background behind the middle pane: one square, tilted by 18 degrees, filled with the page's own colour, with a
// fine edge in the ink and a soft halo of the ink behind it (a sheet in front of a lamp), so that every theme and ink
// draws it. Three choices add a small theorem on the square (the odd numbers, the quarters, Archimedes's disc); the
// squared paper of the first interface and None are the two others. Ported from the mock-up Louis approved on
// 2026-12-05 (its geometry, strengths and timings as they were).
//
// Where it lies (Place): off the right edge of the conversation, a little less than half of it showing and fading
// towards the text, or whole under the text at 55% strength. The start page and a project's page always show it large
// on the right. Between the two it glides (0.75 s), across a change of view too (the place is carried, as
// pageMotion.ts carries the message box).
//
// What moves (Movement), only while this conversation's turn works (ChatView) and never with reduced motion: At work
// develops the figure with the number of agents at work (1 for the assistant alone) and brings it back to rest when
// they stop; Backlight keeps the figure at rest and moves the light behind the square. When a piece of work finishes,
// the halo flares once. The animation loop runs only while something moves, never in a hidden tab, and reads no
// layout: the place is computed when the pane's size or the choice changes.
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type Ref } from 'react'
import { reducedMotion } from '../pageMotion'

export const BACKGROUNDS = ['square', 'odd', 'quarters', 'disc', 'paper', 'none'] as const
export type BackgroundChoice = typeof BACKGROUNDS[number]
export type FigureName = Exclude<BackgroundChoice, 'paper' | 'none'>
export type Place = 'edge' | 'under'
export type Movement = 'work' | 'light'
export type Backdrop = { background: BackgroundChoice; place: Place; movement: Movement }
export const isFigure = (choice: BackgroundChoice): choice is FigureName => choice !== 'paper' && choice !== 'none'

// -- the figures --------------------------------------------------------------------------------------------------
// Each is drawn on one square of half-side A in a box from -100 to 100, then tilted with it. Off the edge the page
// shows the square's left side, so every figure grows from that side or from its two corners. `dev` is how far the
// work has developed the figure: 0 at rest, the number of agents at work once they all are.
const A = 60, L = 2 * A, TILT = 18, LINE = 0.58
const part = (x: number) => Math.max(0, Math.min(1, x))
const n = (v: number) => v.toFixed(2)
const line = (d: string, o: number, more = '') => o > 0.004 ? `<path class="backlit-copy" d="${d}" ${more} stroke-opacity="${(o * LINE).toFixed(3)}"/>` : ''
const tint = (d: string, o: number) => o > 0.002 ? `<path class="backlit-tint" d="${d}" fill-opacity="${o.toFixed(3)}"/>` : ''
const SQUARE = `M${-A} ${-A}H${A}V${A}H${-A}Z`
const ring = (r: number) => `M${n(r)} 0A${n(r)} ${n(r)} 0 1 1 ${n(-r)} 0A${n(r)} ${n(r)} 0 1 1 ${n(r)} 0Z`

/** `same`: the whole square turns while it works, and looks the same again after that many degrees (a quarter turn
 * for the plain square, a full turn once something is drawn on it). `timed`: its drawing changes with time while it
 * works. */
const FIGURES: Record<FigureName, { same?: number; timed?: boolean; lines: (dev: number, time: number) => string }> = {
  // Each agent at work adds a turned copy that peels off the square: two make an eight-pointed star, more a ring.
  square: {
    same: 90,
    lines(dev) { let s = ''; for (let k = 1; k < Math.ceil(dev); k++) s += line(SQUARE, part(dev - k), `transform="rotate(${n(k * 90 / dev)})"`); return s },
  },
  // 1 + 3 + 5 + … = n²: three bands at rest, one more for each agent at work.
  odd: {
    same: 360,
    lines(dev) {
      const bands = 3 + dev, cell = L / bands
      let s = tint(`M${-A} ${A}h${n(cell)}v${n(-cell)}h${n(-cell)}Z`, 0.16)
      for (let i = 1; i < bands; i++) s += line(`M${n(-A + i * cell)} ${A}V${n(A - i * cell)}H${-A}`, part(bands - i))
      return s
    },
  },
  // ¼ + 1⁄16 + 1⁄64 + … = ⅓: two terms at rest, the next one for each agent at work, towards the corner.
  quarters: {
    same: 360,
    lines(dev) {
      const terms = 2 + dev
      let s = ''
      for (let k = 0; k < terms && k < 12; k++) {
        const side = L / 2 ** k, o = part(terms - k)
        s += tint(`M${n(-A + side / 2)} ${n(A - side)}h${n(side / 2)}v${n(side / 2)}h${n(-side / 2)}Z`, 0.11 * o)
        s += line(`M${n(-A + side / 2)} ${n(A - side)}V${A}M${-A} ${n(A - side / 2)}H${n(-A + side)}`, o)
      }
      return s
    },
  },
  // The disc takes π/4 of the square; each agent at work adds a side to the polygon in it, from the triangle on.
  disc: {
    timed: true,
    lines(dev, time) {
      const sides = dev + 2
      let s = line(ring(A), 1)
      for (let k = 3; k <= 12; k++) {
        const o = Math.max(0, 1 - Math.abs(sides - k))
        if (o <= 0) continue
        let d = ''
        for (let i = 0; i < k; i++) {
          const a = Math.PI + i * 2 * Math.PI / k + time * 0.06
          d += (i ? 'L' : 'M') + n(A * Math.cos(a)) + ' ' + n(A * Math.sin(a))
        }
        s += tint(d + 'Z', 0.05 * o) + line(d + 'Z', o)
      }
      return s
    },
  },
}

/** Where the light sits at rest, a little above and left of the square's centre. */
const REST_LIGHT: [number, number] = [-6, -10]

/** The square in front of its light. `glow` must be unique in the page (it names the halo's gradient). The lines of
 * the figure are written by the caller into the `lines` group, outside React. */
function BacklitSvg({ glow, svg, turn, light, lines, rest }: {
  glow: string; svg?: Ref<SVGSVGElement>; turn?: Ref<SVGGElement>; light?: Ref<SVGGElement>
  lines?: Ref<SVGGElement>; rest?: { name: FigureName; box: string }
}) {
  return <svg ref={svg} className="backlit" viewBox={rest?.box || '-100 -100 200 200'} aria-hidden="true" focusable="false"
    onAnimationEnd={(event) => event.currentTarget.classList.remove('backlit-pulse')}>
    <defs><radialGradient id={glow} gradientUnits="userSpaceOnUse" cx="0" cy="0" r="98">
      <stop className="backlit-glow-a" offset=".3" stopColor="currentColor" />
      <stop className="backlit-glow-b" offset=".62" stopColor="currentColor" />
      <stop offset="1" stopColor="currentColor" stopOpacity="0" />
    </radialGradient></defs>
    <g ref={light} transform={rest ? `translate(${REST_LIGHT[0]} ${REST_LIGHT[1]})` : undefined}><circle className="backlit-glow" r="98" fill={`url(#${glow})`} /></g>
    <g ref={turn} transform={rest ? `rotate(${TILT})` : undefined}>
      <path className="backlit-base" d={SQUARE} />
      {rest ? <g dangerouslySetInnerHTML={{ __html: FIGURES[rest.name].lines(0, 0) }} /> : <g ref={lines} />}
      <path className="backlit-copy" d={SQUARE} strokeOpacity={0.85} />
    </g>
  </svg>
}

/** An id usable in `url(#…)`. */
function useSvgId(prefix: string) {
  return prefix + useId().replace(/[^a-zA-Z0-9_-]/g, '')
}

/** A figure at rest, small, for the chooser. */
export function FigureMark({ name }: { name: FigureName }) {
  return <BacklitSvg glow={useSvgId('mark-glow')} rest={{ name, box: '-82 -82 164 164' }} />
}

/** Squared paper, small, for the chooser: a few squares and the red margin rule. */
export function PaperPreview() {
  return <span className="paper-preview"><span /></span>
}

// -- the choice, remembered per browser like the theme and the ink ---------------------------------------------------

const KEY = 'square-background'
const PLACE_KEY = 'square-background-place'
const MOVEMENT_KEY = 'square-background-movement'
const CHANGE = 'square-background-change'
/** Saved choices of the earlier figures (until 2026-12-05) become the nearest of today's; the others the square. */
const EARLIER: Record<string, BackgroundChoice> = { series: 'quarters', circle: 'disc' }

function read(key: string) {
  try { return localStorage.getItem(key) } catch { return null }
}

export function readBackdrop(): Backdrop {
  const saved = read(KEY) || ''
  const background = (BACKGROUNDS as readonly string[]).includes(saved) ? saved as BackgroundChoice : EARLIER[saved] || 'square'
  return { background, place: read(PLACE_KEY) === 'under' ? 'under' : 'edge', movement: read(MOVEMENT_KEY) === 'light' ? 'light' : 'work' }
}

export function applyBackdrop({ background, place, movement }: Backdrop) {
  try {
    localStorage.setItem(KEY, background)
    localStorage.setItem(PLACE_KEY, place)
    localStorage.setItem(MOVEMENT_KEY, movement)
  } catch { /* private mode: the choice lasts for this page */ }
  window.dispatchEvent(new Event(CHANGE))
}

/** The three choices as one string (a stable snapshot), followed in this tab and in the others. */
function useBackdrop(): Backdrop {
  const value = useSyncExternalStore((change) => {
    window.addEventListener(CHANGE, change)
    window.addEventListener('storage', change)
    return () => { window.removeEventListener(CHANGE, change); window.removeEventListener('storage', change) }
  }, () => { const { background, place, movement } = readBackdrop(); return `${background} ${place} ${movement}` })
  const [background, place, movement] = value.split(' ')
  return { background: background as BackgroundChoice, place: place as Place, movement: movement as Movement }
}

// -- where the square lies ------------------------------------------------------------------------------------------

type At = 'start' | 'edge' | 'under'
type Pane = { width: number; height: number; bar: number }
type Spot = { transform: string; opacity: string; fade: string }

/** The square's place in the pane (W x H, with a title bar of `bar` px), its strength and how much the text side of
 * the pane keeps of it (`fade`). The square's box is 800 px, moved and scaled as a whole, so its lines keep their
 * width at every size. */
function spotOf(at: At, { width: W, height: H, bar }: Pane): Spot {
  const big = Math.min(Math.max(H * 1.04, 560), 880, W * 1.05)
  let size = big, x: number, y: number, strength = 1, fade = 1
  if (at === 'start') { x = Math.max(W * 0.74, W - size * 0.42); y = H * 0.55; fade = 0.4 }
  else if (at === 'under') { x = W / 2; y = bar + (H - bar) / 2; strength = 0.55 }
  // Off the edge, the part on the page is about a third of the square's size: in a narrow pane (the notebook open, a
  // phone) the square is made smaller, so that it never takes more than about 30% of the pane's width from the text.
  else { size = Math.min(H * 0.86, 700, W * 0.9); x = W + size * 0.06; y = bar + (H - bar) * 0.47; fade = 0.45 }
  return {
    transform: `translate(${(x - size / 2).toFixed(1)}px, ${(y - size / 2).toFixed(1)}px) scale(${(size / 800).toFixed(4)})`,
    opacity: String(strength), fade: String(fade),
  }
}

type Fig = { dev: number; turn: number; time: number; light: [number, number] }
const atRest = (): Fig => ({ dev: 0, turn: 0, time: 0, light: [...REST_LIGHT] })
/** What the view just replaced left (its square's place and form), for the view that replaces it in the same commit. */
let carried: { name: FigureName; spot: Spot; fig: Fig; at: number } | null = null
const CARRY_MS = 200
const GLIDE_MS = 750

/** The square behind the pane: placed, developed by the work and lit (see the module's comment). */
function Backlit({ name, at, pane, work, light, flare, enter, leaving }: {
  name: FigureName; at: At; pane: Pane; work: number; light: boolean; flare: number; enter: boolean; leaving: boolean
}) {
  const wrap = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const svg = useRef<SVGSVGElement>(null)
  const turnG = useRef<SVGGElement>(null)
  const lightG = useRef<SVGGElement>(null)
  const linesG = useRef<SVGGElement>(null)
  const glow = useSvgId('pane-glow')
  const [still] = useState(reducedMotion)
  const fig = useRef<Fig>(atRest())
  const from = useRef<Spot | null>(null)
  const spot = useRef<Spot | null>(null)
  const drawn = useRef('')

  const draw = () => {
    const f = fig.current
    turnG.current?.setAttribute('transform', `rotate(${n(TILT + f.turn)})`)
    lightG.current?.setAttribute('transform', `translate(${n(f.light[0])} ${n(f.light[1])})`)
    const lines = FIGURES[name].lines(f.dev, f.time)
    if (linesG.current && lines !== drawn.current) { linesG.current.innerHTML = lines; drawn.current = lines }
  }
  // The view this one replaces has left its square in this commit (read here, not while rendering, which comes first).
  useLayoutEffect(() => {
    const left = carried
    carried = null
    if (left && left.name === name && performance.now() - left.at < CARRY_MS) {
      from.current = left.spot
      if (!still) fig.current = { ...left.fig, light: [...left.fig.light] }
    }
    draw()
  }, [])

  // The place: glides when the page or the choice changes, follows a resize at once (unless a glide is under way),
  // and starts where the view just replaced left it.
  const placed = useRef<{ at: At; glide: number } | null>(null)
  const entering = useRef(enter)  // only the first placement asks (a change of figure fades the new one in)
  useLayoutEffect(() => {
    const element = box.current, outer = wrap.current
    if (!element || !outer || !pane.width || !pane.height) return
    const target = spotOf(at, pane)
    const set = (s: Spot) => { element.style.transform = s.transform; element.style.opacity = s.opacity; outer.style.setProperty('--fade', s.fade) }
    const jump = (s: Spot) => {
      element.classList.add('pane-sig-jump'); outer.classList.add('pane-sig-jump')
      set(s)
      void getComputedStyle(element).transform  // the jump is drawn before the transitions come back
      element.classList.remove('pane-sig-jump'); outer.classList.remove('pane-sig-jump')
    }
    const now = performance.now()
    const before = placed.current
    if (!before) {
      if (from.current && !still) { jump(from.current); set(target); placed.current = { at, glide: now } }
      else if (entering.current && !still) { jump({ ...target, opacity: '0' }); set(target); placed.current = { at, glide: -Infinity } }
      else { jump(target); placed.current = { at, glide: -Infinity } }
    } else if (before.at !== at) { set(target); placed.current = { at, glide: now } }
    else if (now - before.glide < GLIDE_MS) set(target)
    else jump(target)
    spot.current = target
  }, [at, pane, still])

  // Leaving (another view replaces this one): the place and the form, for the next view to start from.
  useLayoutEffect(() => () => {
    if (spot.current) carried = { name, spot: spot.current, fig: { ...fig.current, light: [...fig.current.light] }, at: performance.now() }
  }, [name])

  // The movement: one loop, running only while something moves.
  const goal = useRef({ work, light, edge: at === 'edge' })
  goal.current = { work: still ? 0 : work, light, edge: at === 'edge' }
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
      // At work, the figure develops with the agents at work and comes back to its resting form when they stop.
      const dev = working && !g.light ? g.work : 0
      if (Math.abs(f.dev - dev) > 0.002) { f.dev += (dev - f.dev) * Math.min(1, dt * 2.2); moved = true }
      else if (f.dev !== dev) { f.dev = dev; moved = true }
      if (working) { f.time += dt; if (g.light || (figure.timed && f.dev > 0)) moved = true }
      // The square, Odd numbers and Quarters turn as a whole while they work. At rest the figure comes back to its own
      // tilt by the shorter way: the nearest turn that shows the same figure, eased and never faster than 150 degrees a
      // second, so that a figure left half a turn away swings home instead of snapping.
      if (figure.same && dev) { f.turn += dt * 4; moved = true }
      else {
        const same = figure.same || 90, rest = Math.round(f.turn / same) * same, left = rest - f.turn
        if (Math.abs(left) > 0.02) { f.turn += Math.sign(left) * Math.min(Math.abs(left) * ease, dt * 150); moved = true } else f.turn = rest
      }
      // Backlight: off the edge only the square's left side is on the page, so the light swings up and down that side;
      // where the whole square shows, it goes all the way round. At rest it comes home.
      const lit = working && g.light
      const where = g.edge ? Math.PI + 1.15 * Math.sin(0.5 * f.time) : 0.55 * f.time + 3.9
      const lx = lit ? 36 * Math.cos(where) : REST_LIGHT[0], ly = lit ? 36 * Math.sin(where) : REST_LIGHT[1]
      if (Math.abs(lx - f.light[0]) + Math.abs(ly - f.light[1]) > 0.01) {
        f.light[0] += (lx - f.light[0]) * ease; f.light[1] += (ly - f.light[1]) * ease; moved = true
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
  useEffect(() => { wake.current() }, [work, light, at])

  // A piece of work has finished: the halo flares once.
  const flared = useRef(flare)
  useEffect(() => {
    if (flare === flared.current) return
    flared.current = flare
    const element = svg.current
    if (!element || still) return
    element.classList.remove('backlit-pulse')
    void element.getBoundingClientRect()  // restarts the animation
    element.classList.add('backlit-pulse')
  }, [flare, still])

  return <div className={'pane-figure' + (at === 'edge' ? ' pane-figure-edge' : '')} ref={wrap} style={{ height: pane.height }}>
    <div className={'pane-sig' + (leaving ? ' pane-sig-swap' : '')} ref={box}>
      <BacklitSvg glow={glow} svg={svg} turn={turnG} light={lightG} lines={linesG} />
    </div>
  </div>
}

/** How many of this conversation's agents work (1 for the assistant alone, 0 at rest), and a count that goes up each
 * time a piece of work finishes: an agent, or the turn itself (not when it is paused). */
export function useFlare(working: number, finished: number, running: boolean) {
  const last = useRef({ working, finished })
  const [flare, setFlare] = useState(0)
  useEffect(() => {
    const before = last.current
    last.current = { working, finished }
    const agentDone = finished > before.finished && (working > 0 || before.working > 0)
    const turnDone = before.working > 0 && !working && !running
    if (agentDone || turnDone) setFlare((count) => count + 1)
  }, [working, finished, running])
  return flare
}

/** The background behind the middle pane, never taking clicks. It hangs from a sticky anchor at the top of the pane, so
 * a start page that scrolls (a phone) leaves it in place. `work`: how many things work in this conversation (0 at
 * rest); `flare`: goes up when a piece of work finishes. */
export function PaneFigure({ chat, work = 0, flare = 0 }: { chat: string | null; work?: number; flare?: number }) {
  const { background, place, movement } = useBackdrop()
  const figure = isFigure(background) ? background : null
  const anchor = useRef<HTMLDivElement>(null)
  const [pane, setPane] = useState<Pane>({ width: 0, height: 0, bar: 0 })
  // The pane's size, and the title bar's height (the conversation's square is centred below it; the squared paper's
  // margin rule starts under it).
  useLayoutEffect(() => {
    const element = anchor.current?.parentElement
    if (!element) return
    const bar = element.querySelector<HTMLElement>(':scope > .chat-titlebar')
    const measure = () => {
      const next = { width: element.clientWidth, height: element.clientHeight, bar: bar?.offsetHeight ?? 0 }
      setPane((now) => now.width === next.width && now.height === next.height && now.bar === next.bar ? now : next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (bar) observer.observe(bar)
    return () => observer.disconnect()
  }, [])
  // A change of figure: the square fades out (0.2 s), and the new one fades in.
  const [shown, setShown] = useState(figure)
  const [leaving, setLeaving] = useState(false)
  const [changed, setChanged] = useState(false)
  useEffect(() => {
    if (figure === shown) { setLeaving(false); return }
    setChanged(true)
    if (!shown || reducedMotion()) { setShown(figure); return }
    setLeaving(true)
    const timer = window.setTimeout(() => { setShown(figure); setLeaving(false) }, 210)
    return () => window.clearTimeout(timer)
  }, [figure, shown])
  const at: At = chat ? place : 'start'
  return <div className="pane-figure-anchor" ref={anchor} aria-hidden="true">
    {/* Squared paper: the grid over the whole pane, not tilted, and the margin rule left of the column. */}
    {background === 'paper' && <div className="pane-paper" style={{ height: pane.height, '--paper-top': pane.bar + 'px' } as CSSProperties}><span className="pane-paper-rule" /></div>}
    {shown && <Backlit key={shown} name={shown} at={at} pane={pane} work={work} light={movement === 'light'} flare={flare}
      enter={changed} leaving={leaving} />}
  </div>
}
