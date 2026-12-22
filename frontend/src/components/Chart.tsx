// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// A chart drawn in an answer: lines, points or bars, on the interface's own surface in both themes.
// The data comes from a ```chart block or from a file a sandbox run saved. Drawn as plain SVG, with no
// script or style from the data: names and values are untrusted text and only ever become text nodes.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { formatNumber, parseChart, scale, type ChartSeries, type ChartSpec, type ChartView, type Scale } from '../chart'
import type { Element } from 'hast'
import { apiFetch } from '../api'
import { useLoad } from './common'
import './Chart.css'

const color = (index: number) => `var(--chart-${index % 8 + 1})`
const withUnit = (value: number, unit: string, digits = 6) => formatNumber(value, digits) + (unit ? ' ' + unit : '')
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

function useWidth() {
  const element = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const node = element.current
    if (!node) return
    const measure = () => setWidth(Math.floor(node.getBoundingClientRect().width))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return [element, width] as const
}

type Tip = { left: number; top: number; title: string; rows: { name: string; color: string; value: string; line: boolean }[] }

function Tooltip({ tip, width }: { tip: Tip; width: number }) {
  const right = tip.left > width / 2
  return <div className="chart-tip" role="status" style={{ top: tip.top, ...(right ? { right: width - tip.left + 12 } : { left: tip.left + 12 }) }}>
    {tip.title && <p className="chart-tip-title">{tip.title}</p>}
    {tip.rows.map((row, index) => <p key={index}>
      <span className={row.line ? 'chart-key-line' : 'chart-key-box'} style={{ background: row.color }} />
      <strong>{row.value}</strong>{row.name && <span>{row.name}</span>}
    </p>)}
  </div>
}

function axisDomain(spec: ChartSpec, view: ChartView) {
  const views = spec.shared ? spec.views : [view]
  const all = views.flatMap(item => item.series)
  return {
    xs: spec.type === 'bar' ? [] : all.flatMap(item => item.x as number[]),
    ys: all.flatMap(item => item.y.filter((value): value is number => value !== null)),
  }
}

function LinePlot({ spec, view, width }: { spec: ChartSpec; view: ChartView; width: number }) {
  const [hover, setHover] = useState<number | null>(null)
  const { xs, ys } = useMemo(() => axisDomain(spec, view), [spec, view])
  const height = clamp(Math.round(width * 0.5), 230, 380)
  const top = 12, bottom = height - (spec.x ? 50 : 30)
  const ySketch = scale(ys, bottom, top, spec.yLog)
  const labels = ySketch.ticks.map(tick => formatNumber(tick))
  const left = Math.max(...labels.map(label => label.length)) * 7.2 + 14 + (spec.y ? 20 : 0)
  const right = width - 14
  const y = ySketch
  const x = scale(xs, left, right, spec.xLog, false, Math.max(2, Math.floor((right - left) / 90)))
  const positions = useMemo(() => [...new Set(view.series.flatMap(item => item.x as number[]))].sort((a, b) => a - b), [view])
  const marked = spec.type === 'scatter' || view.series.every(item => item.x.length <= 40)
  const at = hover === null ? null : positions[clamp(hover, 0, positions.length - 1)]
  const nearest = (pixel: number) => {
    let best = 0
    positions.forEach((value, index) => { if (Math.abs(x.map(value) - pixel) < Math.abs(x.map(positions[best]) - pixel)) best = index })
    return best
  }
  const move = (event: PointerEvent<SVGRectElement>) => setHover(nearest(event.clientX - event.currentTarget.ownerSVGElement!.getBoundingClientRect().left))
  const keys = (event: KeyboardEvent<SVGSVGElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    setHover(current => clamp((current ?? (event.key === 'ArrowRight' ? -1 : positions.length)) + (event.key === 'ArrowRight' ? 1 : -1), 0, positions.length - 1))
  }
  const rows = at === null ? [] : view.series.flatMap((item, index) => {
    const found = (item.x as number[]).indexOf(at)
    return found < 0 || item.y[found] === null ? [] : [{ name: item.name, color: color(index), value: withUnit(item.y[found]!, spec.unit), line: spec.type === 'line', y: y.map(item.y[found]!) }]
  })
  const tip: Tip | null = at === null || !rows.length ? null : {
    left: x.map(at), top: clamp(Math.min(...rows.map(row => row.y)) - 8, 4, bottom - 30),
    title: (spec.x ? spec.x + ' ' : 'x = ') + formatNumber(at, 6), rows,
  }
  return <div className="chart-plot" style={{ height }}>
    <svg width={width} height={height} role="img" tabIndex={0} onKeyDown={keys} onBlur={() => setHover(null)}
      aria-label={[spec.title || 'Chart', view.name, 'Use the arrow keys to read the values.'].filter(Boolean).join('. ')}>
      {y.ticks.map((tick, index) => <g key={index}>
        <line className={'chart-grid' + (tick === 0 && !spec.yLog ? ' chart-zero' : '')} x1={left} x2={right} y1={y.map(tick)} y2={y.map(tick)} />
        <text className="chart-tick" x={left - 8} y={y.map(tick)} dy="0.32em" textAnchor="end">{labels[index]}</text>
      </g>)}
      {x.ticks.map((tick, index) => <text key={index} className="chart-tick" x={x.map(tick)} y={bottom + 18} textAnchor="middle">{formatNumber(tick)}</text>)}
      {spec.x && <text className="chart-axis" x={(left + right) / 2} y={height - 8} textAnchor="middle">{spec.x}</text>}
      {spec.y && <text className="chart-axis" transform={`translate(13 ${(top + bottom) / 2}) rotate(-90)`} textAnchor="middle">{spec.y}</text>}
      {tip && <line className="chart-cross" x1={tip.left} x2={tip.left} y1={top} y2={bottom} />}
      {view.series.map((item, index) => <g key={index}>
        {spec.type === 'line' && <path className="chart-line" stroke={color(index)} d={linePath(item, x, y)} />}
        {marked && item.x.map((value, point) => item.y[point] === null ? null : <circle key={point} className="chart-dot"
          cx={x.map(value as number)} cy={y.map(item.y[point]!)} r={value === at ? 5.5 : spec.type === 'scatter' ? 3.5 : 4} fill={color(index)} />)}
        {!marked && at !== null && rows.filter(row => row.color === color(index)).map((row, point) => <circle key={point} className="chart-dot" cx={x.map(at)} cy={row.y} r={5.5} fill={color(index)} />)}
      </g>)}
      <rect className="chart-hit" x={left} y={top} width={Math.max(0, right - left)} height={Math.max(0, bottom - top)}
        onPointerMove={move} onPointerDown={move} onPointerLeave={() => setHover(null)} />
    </svg>
    {tip && <Tooltip tip={tip} width={width} />}
  </div>
}

function linePath(item: ChartSeries, x: Scale, y: Scale) {
  let path = '', open = false
  item.x.forEach((value, index) => {
    const height = item.y[index]
    if (height === null) { open = false; return }
    path += `${open ? 'L' : 'M'}${x.map(value as number).toFixed(1)} ${y.map(height).toFixed(1)}`
    open = true
  })
  return path
}

const shorten = (label: string, room: number) => label.length * 7 <= room ? label : label.slice(0, Math.max(1, Math.floor(room / 7) - 1)) + '…'

function BarPlot({ spec, view, width }: { spec: ChartSpec; view: ChartView; width: number }) {
  const [tip, setTip] = useState<Tip | null>(null)
  const categories = useMemo(() => [...new Set(view.series.flatMap(item => item.x as string[]))], [view])
  const { ys } = useMemo(() => axisDomain(spec, view), [spec, view])
  const count = view.series.length
  const thick = count === 1 ? 22 : count <= 3 ? 16 : 11
  const band = count * thick + (count - 1) * 2 + 14
  const top = 6
  const bottom = top + categories.length * band
  const height = bottom + (spec.y ? 46 : 28)
  const labelRoom = clamp(Math.max(...categories.map(name => name.length)) * 7 + 12, 40, width * 0.36)
  const left = labelRoom
  const single = count === 1
  const longestLabel = single ? ys.reduce((length, value) => Math.max(length, withUnit(value, spec.unit, 4).length), 0) : 0
  const right = Math.max(left + 1, width - longestLabel * 7 - 14)
  const x = scale(ys, left, right, spec.yLog, true)
  const base = spec.yLog ? left : x.map(0)
  return <div className="chart-plot" style={{ height }}>
    <svg width={width} height={height} role="img" aria-label={[spec.title || 'Bar chart', view.name].filter(Boolean).join('. ')}>
      {x.ticks.map((tick, index) => <g key={index}>
        <line className={'chart-grid' + (tick === 0 ? ' chart-zero' : '')} x1={x.map(tick)} x2={x.map(tick)} y1={top} y2={bottom} />
        <text className="chart-tick" x={x.map(tick)} y={bottom + 17} textAnchor="middle">{withUnit(tick, spec.unit, 4)}</text>
      </g>)}
      {spec.y && <text className="chart-axis" x={(left + right) / 2} y={height - 8} textAnchor="middle">{spec.y}</text>}
      {categories.map((name, row) => <g key={row}>
        <text className="chart-category" x={left - 9} y={top + row * band + band / 2} dy="0.32em" textAnchor="end">
          <title>{name}</title>{shorten(name, labelRoom - 12)}
        </text>
        {view.series.map((item, index) => {
          const found = (item.x as string[]).indexOf(name)
          const value = found < 0 ? null : item.y[found]
          if (value === null) return null
          const end = x.map(value), start = Math.min(base, end), length = Math.max(1, Math.abs(end - base))
          const y = top + row * band + 7 + index * (thick + 2)
          const show = () => setTip({ left: end, top: y - 4, title: name, rows: [{ name: item.name, color: color(index), value: withUnit(value, spec.unit), line: false }] })
          return <g key={index}>
            <path className="chart-bar" fill={color(index)} d={barPath(start, y, length, thick, end >= base)} tabIndex={0}
              aria-label={`${name}${item.name ? ', ' + item.name : ''}: ${withUnit(value, spec.unit)}`}
              onPointerEnter={show} onPointerLeave={() => setTip(null)} onFocus={show} onBlur={() => setTip(null)} />
            {single && <text className="chart-value" x={end >= base ? end + 7 : end - 7} y={y + thick / 2} dy="0.32em"
              textAnchor={end >= base ? 'start' : 'end'}>{withUnit(value, spec.unit, 4)}</text>}
          </g>
        })}
      </g>)}
    </svg>
    {tip && <Tooltip tip={tip} width={width} />}
  </div>
}

/** A bar square at the baseline and rounded at its data end. */
function barPath(x: number, y: number, length: number, thick: number, forward: boolean) {
  const r = Math.min(4, length, thick / 2)
  return forward
    ? `M${x} ${y}h${length - r}a${r} ${r} 0 0 1 ${r} ${r}v${thick - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(length - r)}z`
    : `M${x + length} ${y}h${-(length - r)}a${r} ${r} 0 0 0 ${-r} ${r}v${thick - 2 * r}a${r} ${r} 0 0 0 ${r} ${r}h${length - r}z`
}

const TABLE_ROWS = 200

/** The numbers behind the marks: every value of the view, reachable without hovering. */
function DataTable({ spec, view }: { spec: ChartSpec; view: ChartView }) {
  const [open, setOpen] = useState(false)
  const [limit, setLimit] = useState(TABLE_ROWS)
  const same = view.series.every(item => item.x.length === view.series[0].x.length && item.x.every((value, index) => value === view.series[0].x[index]))
  const head = spec.x || (spec.type === 'bar' ? '' : 'x')
  const cell = (value: number | string | null) => value === null ? '' : String(value)
  const tables = same ? [{ columns: [head, ...view.series.map(item => item.name || spec.y || 'y')],
    rows: view.series[0].x.map((value, index) => [value, ...view.series.map(item => item.y[index])]) }]
    : view.series.map(item => ({ columns: [head, item.name || spec.y || 'y'], rows: item.x.map((value, index) => [value, item.y[index]]) }))
  return <details className="work-fold chart-data" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary data-unquoted>Data</summary>
    {open && tables.map((table, index) => <div key={index} className="chart-data-scroll" tabIndex={0}>
      <table>
        <thead><tr>{table.columns.map((name, column) => <th key={column} scope="col">{name}</th>)}</tr></thead>
        <tbody>{table.rows.slice(0, limit).map((row, line) => <tr key={line}>{row.map((value, column) => (
          <td key={column} className={typeof value === 'number' ? 'chart-number' : undefined}>{cell(value)}</td>))}</tr>)}</tbody>
      </table>
      {table.rows.length > limit && <button type="button" className="btn btn-quiet btn-small" onClick={() => setLimit(limit + TABLE_ROWS)}>
        Show more rows ({limit} of {table.rows.length})
      </button>}
    </div>)}
  </details>
}

export function Chart({ spec, caption }: { spec: ChartSpec; caption?: string }) {
  const [frame, width] = useWidth()
  const [selected, setSelected] = useState(0)
  const control = useId()
  const view = spec.views[Math.min(selected, spec.views.length - 1)]
  const title = spec.title || caption
  // What a quote of the chart says in place of its drawing (ReplyQuote.tsx).
  const quoted = `[Chart${view.name ? ' · ' + view.name : ''}${spec.x || spec.y ? `: ${spec.y || 'y'} against ${spec.x || 'x'}` : ''}]`
  return <figure className="chart">
    {title && <figcaption>{title}</figcaption>}
    {spec.views.length > 1 && <div className="chart-control" data-unquoted>
      <label htmlFor={control}>{spec.control || 'View'}</label>
      <select id={control} value={selected} onChange={event => setSelected(Number(event.target.value))}>
        {spec.views.map((item, index) => <option key={index} value={index}>{item.name}</option>)}
      </select>
    </div>}
    <div ref={frame} className="chart-frame" data-quoted={quoted}>
      {width > 0 && (spec.type === 'bar' ? <BarPlot spec={spec} view={view} width={width} /> : <LinePlot spec={spec} view={view} width={width} />)}
    </div>
    {view.series.length > 1 && <ul className="chart-legend">{view.series.map((item, index) => <li key={index}>
      <span className={spec.type === 'line' ? 'chart-key-line' : spec.type === 'bar' ? 'chart-key-box' : 'chart-key-dot'} style={{ background: color(index) }} />{item.name}
    </li>)}</ul>}
    <DataTable spec={spec} view={view} />
  </figure>
}

function ChartProblem({ reason, source }: { reason: string; source?: string }) {
  return <div className="chart-problem">
    <p className="muted small">This chart could not be drawn: {reason}</p>
    {source && <pre>{source}</pre>}
  </div>
}

/** The payload of a fenced chart block in either the private or published Markdown tree. */
export function chartFence(pre?: Element): string | undefined {
  const code = pre?.children[0]
  if (code?.type !== 'element' || code.tagName !== 'code') return
  const classes = code.properties.className
  if (Array.isArray(classes) && classes.includes('language-chart')) {
    return code.children.map(child => child.type === 'text' ? child.value : '').join('')
  }
}

/** A chart is a block figure. A Markdown paragraph containing one needs a block-content wrapper. */
export function hasChartImage(node: Element | undefined, isChart: (url: string) => boolean): boolean {
  if (!node) return false
  if (node.tagName === 'img' && typeof node.properties.src === 'string') return isChart(node.properties.src)
  return node.children.some(child => child.type === 'element' && hasChartImage(child, isChart))
}

/** The chart of a ```chart block. While the answer is still being written its JSON is incomplete. */
export function ChartBlock({ source, live }: { source: string; live?: boolean }) {
  const parsed = useMemo(() => parseChart(source), [source])
  if (!('spec' in parsed) && live) return <p className="muted small" role="status">Drawing the chart…</p>
  return 'spec' in parsed ? <Chart spec={parsed.spec} /> : <ChartProblem reason={parsed.error} source={source} />
}

/** A chart a sandbox run saved, fetched from the run's files. */
export function RunChart({ url, caption }: { url: string; caption?: string }) {
  const { data, error } = useLoad(async () => {
    const response = await apiFetch(url)
    if (!response.ok) throw new Error('The chart file is unavailable.')
    return parseChart(await response.text())
  }, [url])
  if (error) return <ChartProblem reason={error} />
  if (!data) return <p className="muted small" role="status">Loading the chart…</p>
  return 'spec' in data ? <Chart spec={data.spec} caption={caption} /> : <ChartProblem reason={data.error} />
}
