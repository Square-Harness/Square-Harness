// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The chart format of an answer: what the model writes in a ```chart block or a sandbox run saves as
// <name>.chart.json. The text is untrusted, so it is checked here before anything is drawn.
// mathagent/charts.py checks the same format when a run saves a chart file. Keep the two in step.

export type ChartSeries = { name: string; x: (number | string)[]; y: (number | null)[] }
export type ChartView = { name: string; series: ChartSeries[] }
export type ChartSpec = {
  type: 'line' | 'scatter' | 'bar'
  title: string
  x: string
  y: string
  unit: string
  xLog: boolean
  yLog: boolean
  /** The label of the control that switches between views. */
  control: string
  /** Whether every view is drawn on the axes of all of them, so that switching compares like with like. */
  shared: boolean
  views: ChartView[]
}

export const CHART_LIMITS = { series: 8, points: 2000, views: 12, text: 160 }

const text = (value: unknown, what: string, required = false) => {
  if (value == null && !required) return ''
  if (typeof value !== 'string' || value.length > CHART_LIMITS.text || (required && !value.trim())) {
    throw new Error(`${what} must be ${required ? 'a nonempty ' : ''}text of at most ${CHART_LIMITS.text} characters`)
  }
  return value.trim()
}

function series(value: unknown, type: ChartSpec['type'], where: string): ChartSeries[] {
  if (!Array.isArray(value) || !value.length || value.length > CHART_LIMITS.series) {
    throw new Error(`${where} needs 1 to ${CHART_LIMITS.series} series`)
  }
  return value.map((item, index) => {
    const at = `${where}[${index}]`
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`${at} must be an object with name, x and y`)
    const { name, x, y } = item as Record<string, unknown>
    if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length || !x.length || x.length > CHART_LIMITS.points) {
      throw new Error(`${at}: x and y must be lists of the same length, of 1 to ${CHART_LIMITS.points} values`)
    }
    const category = type === 'bar'
    if (!x.every(v => category ? (typeof v === 'string' && v.length <= CHART_LIMITS.text) || Number.isFinite(v) : Number.isFinite(v))) {
      throw new Error(`${at}: x must hold ${category ? 'the category names' : 'finite numbers'}`)
    }
    if (!y.every(v => v === null || Number.isFinite(v))) throw new Error(`${at}: y must hold finite numbers (null for a gap)`)
    return { name: text(name, `${at}.name`, value.length > 1) || '', x: category ? x.map(String) : x as number[], y: y as (number | null)[] }
  })
}

/** The checked chart of a parsed JSON value; throws an Error that says what is wrong. */
export function chartSpec(value: unknown): ChartSpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('A chart is a JSON object')
  const spec = value as Record<string, unknown>
  const type = spec.type
  if (type !== 'line' && type !== 'scatter' && type !== 'bar') throw new Error('type must be "line", "scatter" or "bar"')
  for (const key of ['x_scale', 'y_scale'] as const) {
    if (spec[key] != null && spec[key] !== 'linear' && spec[key] !== 'log') throw new Error(`${key} must be "linear" or "log"`)
  }
  if (spec.scale != null && spec.scale !== 'shared' && spec.scale !== 'each') throw new Error('scale must be "shared" or "each"')
  if ((spec.series == null) === (spec.views == null)) throw new Error('Give either series or views')
  let views: ChartView[]
  if (spec.views != null) {
    if (!Array.isArray(spec.views) || !spec.views.length || spec.views.length > CHART_LIMITS.views) {
      throw new Error(`views needs 1 to ${CHART_LIMITS.views} entries`)
    }
    views = spec.views.map((view, index) => {
      if (!view || typeof view !== 'object' || Array.isArray(view)) throw new Error(`views[${index}] must be an object with name and series`)
      const entry = view as Record<string, unknown>
      return { name: text(entry.name, `views[${index}].name`, true), series: series(entry.series, type, `views[${index}].series`) }
    })
  } else views = [{ name: '', series: series(spec.series, type, 'series') }]
  const result: ChartSpec = {
    type, title: text(spec.title, 'title'), x: text(spec.x, 'x'), y: text(spec.y, 'y'), unit: text(spec.unit, 'unit'),
    xLog: type !== 'bar' && spec.x_scale === 'log', yLog: spec.y_scale === 'log', control: text(spec.control, 'control'),
    shared: spec.scale !== 'each', views,
  }
  for (const view of views) {
    for (const item of view.series) {
      if (result.yLog && item.y.some(v => v !== null && v <= 0)) throw new Error('A log scale needs positive y values')
      if (result.xLog && item.x.some(v => (v as number) <= 0)) throw new Error('A log scale needs positive x values')
    }
  }
  return result
}

/** The chart written in JSON text, or the reason it cannot be drawn. */
export function parseChart(source: string): { spec: ChartSpec } | { error: string } {
  let value: unknown
  try { value = JSON.parse(source) } catch { return { error: 'This chart is not valid JSON.' } }
  try { return { spec: chartSpec(value) } } catch (reason) { return { error: reason instanceof Error ? reason.message : 'Invalid chart.' } }
}

// -- scales ------------------------------------------------------------------------

export type Scale = { map: (value: number) => number; ticks: number[]; min: number; max: number }

/** Round tick values covering [min, max]: steps of 1, 2 or 5 times a power of ten. */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (min === max) { const pad = Math.abs(min) > 0 ? Math.abs(min) * 0.5 : 1; min -= pad; max += pad }
  const raw = (max - min) / Math.max(1, count)
  const power = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 5, 10].map(m => m * power).find(s => s >= raw) ?? 10 * power
  const first = Math.floor(min / step + 1e-9) * step
  const ticks: number[] = []
  for (let value = first; value <= max + step * (1 - 1e-9); value += step) ticks.push(Math.abs(value) < step * 1e-9 ? 0 : Number(value.toPrecision(12)))
  return ticks
}

/** A linear or base-10 logarithmic scale from the data range to [from, to] pixels. */
export function scale(values: number[], from: number, to: number, log: boolean, includeZero = false): Scale {
  let min = Math.min(...values), max = Math.max(...values)
  if (!Number.isFinite(min)) { min = log ? 1 : 0; max = log ? 10 : 1 }
  if (log) {
    let low = Math.floor(Math.log10(min) + 1e-9), high = Math.ceil(Math.log10(max) - 1e-9)
    if (low === high) { low -= 1; high += 1 }
    const every = Math.max(1, Math.ceil((high - low) / 8))
    const ticks: number[] = []
    for (let power = low; power <= high; power += every) ticks.push(10 ** power)
    return { min: 10 ** low, max: 10 ** high, ticks, map: value => from + (Math.log10(value) - low) / (high - low) * (to - from) }
  }
  if (includeZero) { min = Math.min(min, 0); max = Math.max(max, 0) }
  const ticks = niceTicks(min, max)
  const low = ticks[0], high = ticks[ticks.length - 1]
  return { min: low, max: high, ticks, map: value => from + (value - low) / (high - low || 1) * (to - from) }
}

const SUPERSCRIPT = '⁰¹²³⁴⁵⁶⁷⁸⁹'
const power = (exponent: number) => (exponent < 0 ? '⁻' : '') + String(Math.abs(exponent)).replace(/\d/g, digit => SUPERSCRIPT[Number(digit)])

/** A number as a reader of mathematics expects it: 0.25, 1 200, 3.2×10⁻⁵. */
export function formatNumber(value: number, digits = 4): string {
  if (value === 0) return '0'
  const size = Math.abs(value)
  if (size >= 1e6 || size < 1e-4) {
    const exponent = Math.floor(Math.log10(size) + 1e-12)
    const mantissa = Number((value / 10 ** exponent).toPrecision(Math.min(digits, 3)))
    return (mantissa === 1 ? '' : mantissa === -1 ? '−' : String(mantissa).replace('-', '−') + '×') + '10' + power(exponent)
  }
  return String(Number(value.toPrecision(digits))).replace('-', '−')
}
