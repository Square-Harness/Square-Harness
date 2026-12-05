// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The tab's icon is the logo the side pane shows (BrandMark), in the theme's and ink's colours. While work runs, its
// small square walks round the corners as the conversation's logo does when the assistant thinks (ModelMark).
import { reducedMotion } from './pageMotion.ts'

const ROUND = 2600
// The orbit of ModelMark: a pause at each corner, then an eased move to the next (offsets within one round).
const CORNERS: [number, number][] = [[0, 0], [-7, 0], [-7, -7], [0, -7]]
const MOVES = [[0.08, 0.25], [0.33, 0.5], [0.58, 0.75], [0.83, 1]]
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2)

/** Where the small square stands (its offset from home) at `time` ms into the orbit. */
export function orbitAt(time: number): [number, number] {
  const at = (time % ROUND) / ROUND
  for (let corner = 0; corner < 4; corner++) {
    const [start, end] = MOVES[corner]
    const from = CORNERS[corner], to = CORNERS[(corner + 1) % 4]
    if (at < start) return from
    if (at < end) {
      const t = ease((at - start) / (end - start))
      return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]
    }
  }
  return CORNERS[0]
}

let colours: [string, string] | null = null
let timer: ReturnType<typeof setInterval> | null = null
let started = 0
let corner = 0

function draw([dx, dy]: [number, number] = [0, 0]) {
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  if (!icon || !colours) return
  const [cover, square] = colours
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28"><rect width="28" height="28" rx="6" fill="${cover}"/>`
    + `<rect x="${13 + dx}" y="${13 + dy}" width="9" height="9" rx="1" fill="${square}"/></svg>`
  icon.href = 'data:image/svg+xml,' + encodeURIComponent(svg)
}

// A tab out of sight gets about one timer call a second: there the square steps from corner to corner instead of
// gliding, so it is never caught half-way.
function frame() {
  if (document.hidden) draw(CORNERS[corner = (corner + 1) % 4])
  else draw(orbitAt(Date.now() - started))
}

/** The theme's logo colours, read again whenever the theme or the ink changes. */
export function paintIcon(cover: string, square: string) {
  if (!cover || !square) return
  colours = [cover, square]
  if (!timer) draw()
}

/** Whether work is running: the small square walks while it is, and goes home when it ends. It stays still for a
 * reader who asks for less motion. */
export function iconWorking(working: boolean) {
  if (working && !timer && !reducedMotion() && typeof document !== 'undefined') {
    started = Date.now()
    corner = 0
    timer = setInterval(frame, 80)
  } else if (!working && timer) {
    clearInterval(timer)
    timer = null
    draw()
  }
}
