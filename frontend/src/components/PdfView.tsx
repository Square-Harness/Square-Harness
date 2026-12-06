// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type RefObject } from 'react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { fileRawUrl } from '../api'
import type { PdfPlace } from '../router'
import { ErrorNote, Loading } from './common'
import './PdfView.css'

/** A point of the PDF (page, PDF points from the page's top left) and its place in the whole document. */
export type PdfPoint = { page: number; x: number; y: number; fraction: number }
/** What the viewer's header asks of the PDF: the reader's point (see PdfView). */
export type PdfHandle = { current: () => PdfPoint | null }

const GAP = 12  // between pages, in CSS pixels
const PAD = 12
const ZOOM = 1.2
/** The point of the pages held under the fingers by a pinch: in the scrolled pages, and in the panel's view. */
type Pinch = { x: number; y: number; left: number; top: number }

type Size = { width: number; height: number }
type Pdfjs = typeof import('pdfjs-dist')

let loading: Promise<Pdfjs> | null = null
/** pdf.js, loaded on first use (its own chunk), with its worker from this origin and no WebAssembly (the page's
 * Content-Security-Policy allows neither eval nor WebAssembly). */
function pdfjs() {
  loading ??= import('pdfjs-dist').then((module) => { module.GlobalWorkerOptions.workerSrc = workerUrl; return module })
  return loading
}

/**
 * A PDF drawn by pdf.js, for a LaTeX source's PDF: pages fit to the panel's width (or zoomed), drawn as they come
 * into view, with their text selectable. `place` is scrolled to on opening, and a SyncTeX box flashes there;
 * Cmd+click (Ctrl+click) on a page gives that point to `onSource`; `handle` lets the header ask for the reader's
 * point: the place the switch landed on, or the last point clicked, until the reader scrolls; then the point a third
 * of the way down the panel. If pdf.js cannot open the file, the browser's own viewer shows it instead.
 */
export function PdfView({ path, url, name, version, place, onSource, handle }: {
  /** A workspace file, or `url`: a PDF the harness serves (a write-up's), without the switch to its source. */
  path?: string; url?: string; name: string; version: string; place?: PdfPlace
  onSource?: (point: PdfPoint) => void; handle?: RefObject<PdfHandle | null>
}) {
  const source = url ?? fileRawUrl(path || '')
  const scroller = useRef<HTMLDivElement>(null)
  const [doc, setDoc] = useState<{ pdf: PDFDocumentProxy; lib: Pdfjs; sizes: Size[] } | null>(null)
  const [failed, setFailed] = useState('')
  const [zoom, setZoom] = useState<number | 'fit'>('fit')
  const [width, setWidth] = useState(0)
  const [flash, setFlash] = useState<{ page: number; box: [number, number, number, number]; key: number } | null>(null)
  // The reader's point while they have not scrolled away from it: where the switch landed, or the last click.
  const focus = useRef<{ page: number; y: number } | null>(null)
  // Where the reader was (a fraction of the scroll range) when the PDF shown was replaced by a new build.
  const resume = useRef<number | null>(null)

  // The document and the size of each page (PDF points at scale 1). A new build of the PDF shown opens where the
  // reader was; a point of the old pages is not one of the new ones.
  useEffect(() => {
    const controller = new AbortController()
    let task: ReturnType<Pdfjs['getDocument']> | null = null
    const box = scroller.current
    if (box && box.scrollHeight > box.clientHeight) resume.current = box.scrollTop / (box.scrollHeight - box.clientHeight)
    focus.current = null
    setDoc(null); setFailed(''); setFlash(null)
    ;(async () => {
      const lib = await pdfjs()
      const response = await fetch(source, { credentials: 'same-origin', signal: controller.signal })
      if (!response.ok) throw new Error(`The PDF could not be read (${response.status})`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (controller.signal.aborted) return
      task = lib.getDocument({ data: bytes, useWasm: false })
      const pdf = await task.promise
      const sizes: Size[] = []
      for (let n = 1; n <= pdf.numPages; n++) {
        const viewport = (await pdf.getPage(n)).getViewport({ scale: 1 })
        sizes.push({ width: viewport.width, height: viewport.height })
      }
      if (!controller.signal.aborted) setDoc({ pdf, lib, sizes })
    })().catch((reason: Error) => { if (!controller.signal.aborted) setFailed(reason.message || 'pdf.js could not open this PDF') })
    return () => { controller.abort(); void task?.destroy() }
  }, [source, version])

  // The panel's width, for the fit-to-width scale.
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box) return
    const observer = new ResizeObserver(() => setWidth((now) => Math.abs(now - box.clientWidth) > 1 ? box.clientWidth : now))
    observer.observe(box)
    setWidth(box.clientWidth)
    return () => observer.disconnect()
  }, [doc])

  const widest = useMemo(() => doc?.sizes.reduce((max, page) => Math.max(max, page.width), 1) ?? 1, [doc])
  // Fit to the width, a pixel short of it: a fractional overflow would add a horizontal scroll bar, shrink the
  // panel's height, and so on. (The vertical scroll bar's room is kept free: scrollbar-gutter in PdfView.css.)
  const scale = zoom === 'fit' ? Math.max(0.2, Math.floor(width - 2 * PAD - 2) / widest) : zoom
  const tops = useMemo(() => {
    let next = PAD
    return doc?.sizes.map((size) => {
      const top = next
      next += size.height * scale + GAP
      return top
    }) ?? []
  }, [doc, scale])

  // A zoom keeps the point at the top of the panel where it was; a pinch keeps the point under the fingers.
  const previous = useRef(scale)
  const anchor = useRef<Pinch | null>(null)
  useLayoutEffect(() => {
    const box = scroller.current
    if (box && previous.current !== scale && width) {
      const ratio = scale / previous.current
      const held = anchor.current
      if (held) {
        box.scrollTop = (held.y - PAD) * ratio + PAD - held.top
        box.scrollLeft = (held.x - PAD) * ratio + PAD - held.left
      } else box.scrollTop = (box.scrollTop - PAD) * ratio + PAD
    }
    anchor.current = null
    previous.current = scale
  }, [scale, width])

  // A pinch on a trackpad (Chrome and Firefox send it as a wheel with ctrlKey, Safari as gesture events) zooms the
  // pages at the fingers. The pages scale as a picture while it lasts (the page layout and the bitmaps would be redone
  // at every event); a short pause then makes the new zoom, drawn sharp.
  const zoomer = useRef<HTMLDivElement>(null)
  const latest = useRef(scale)
  latest.current = scale
  useEffect(() => {
    const box = scroller.current
    if (!box || !doc) return
    let pinch: (Pinch & { factor: number; base: number; timer?: number }) | null = null
    const commit = () => {
      if (!pinch) return
      const { factor, base, x, y, top, left } = pinch
      pinch = null
      if (zoomer.current) { zoomer.current.style.transform = ''; zoomer.current.style.transformOrigin = '' }
      const next = Math.min(5, Math.max(0.25, base * factor))
      if (Math.abs(next - latest.current) < 1e-6) return  // already at the limit: nothing will redraw
      anchor.current = { x, y, top, left }
      setZoom(next)
    }
    const move = (by: number, clientX: number, clientY: number) => {
      const rect = box.getBoundingClientRect()
      if (!pinch) {
        const left = clientX - rect.left, top = clientY - rect.top
        pinch = { x: box.scrollLeft + left, y: box.scrollTop + top, left, top, factor: 1, base: latest.current }
      }
      pinch.factor = Math.min(5 / pinch.base, Math.max(0.25 / pinch.base, pinch.factor * by))
      if (zoomer.current) {
        zoomer.current.style.transformOrigin = `${pinch.x - PAD}px ${pinch.y - PAD}px`
        zoomer.current.style.transform = `scale(${pinch.factor})`
      }
      window.clearTimeout(pinch.timer)
      pinch.timer = window.setTimeout(commit, 140)
    }
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return  // a plain wheel scrolls
      event.preventDefault()  // and the browser does not zoom the whole page
      move(Math.exp(-Math.max(-25, Math.min(25, event.deltaY)) * 0.01), event.clientX, event.clientY)
    }
    let seen = 1
    const start = (event: Event) => { event.preventDefault(); seen = 1 }
    const change = (event: Event) => {
      event.preventDefault()
      const { scale: total, clientX, clientY } = event as Event & { scale: number; clientX: number; clientY: number }
      move(total / seen, clientX, clientY)
      seen = total
    }
    box.addEventListener('wheel', wheel, { passive: false })
    box.addEventListener('gesturestart', start)
    box.addEventListener('gesturechange', change)
    return () => {
      box.removeEventListener('wheel', wheel); box.removeEventListener('gesturestart', start); box.removeEventListener('gesturechange', change)
      if (pinch) window.clearTimeout(pinch.timer)
      if (zoomer.current) { zoomer.current.style.transform = ''; zoomer.current.style.transformOrigin = '' }
    }
  }, [doc])

  // The place asked for: scrolled to a third of the way down the panel, its SyncTeX box flashing. A new build without
  // a new place stays where the reader was.
  const placed = useRef('')
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box || !doc || !width) return
    const back = resume.current
    resume.current = null
    const key = place ? path + JSON.stringify(place) : ''
    if (!place || placed.current === key) {
      if (back !== null) box.scrollTop = back * (box.scrollHeight - box.clientHeight)
      return
    }
    placed.current = key
    if ('fraction' in place) {
      box.scrollTop = place.fraction * (box.scrollHeight - box.clientHeight)
      return
    }
    const page = Math.min(place.page, doc.sizes.length)
    box.scrollTop = tops[page - 1] + place.y * scale - box.clientHeight / 3
    focus.current = { page, y: place.y }
    if (place.box) setFlash({ page, box: place.box, key: Date.now() })
  }, [doc, width, place, path, scale, tops])

  // The point a third of the way down the panel, for the switch back to the source.
  useEffect(() => {
    if (!handle) return
    handle.current = {
      current: () => {
        const box = scroller.current
        if (!box || !doc) return null
        if (focus.current) {
          const { y } = focus.current
          const page = Math.min(focus.current.page, doc.sizes.length)
          return { page, x: doc.sizes[page - 1].width / 2, y, fraction: (tops[page - 1] + y * scale) / Math.max(1, box.scrollHeight) }
        }
        const at = box.scrollTop + box.clientHeight / 3
        let page = tops.findIndex((top, i) => at < top + doc.sizes[i].height * scale + GAP / 2)
        if (page < 0) page = doc.sizes.length - 1
        const y = Math.min(doc.sizes[page].height, Math.max(0, (at - tops[page]) / scale))
        return { page: page + 1, x: doc.sizes[page].width / 2, y, fraction: Math.min(1, at / Math.max(1, box.scrollHeight)) }
      },
    }
    return () => { handle.current = null }
  }, [handle, doc, tops, scale])

  // Scrolling (wheel, touch, keys, the scroll bar) leaves the reader's point: the view's third then stands for it.
  useEffect(() => {
    const box = scroller.current
    if (!box) return
    const leave = () => { focus.current = null }
    const keys = (event: KeyboardEvent) => { if (/^(Arrow|Page|Home|End| )/.test(event.key)) leave() }
    const bar = (event: PointerEvent) => { if (event.target === box) leave() }
    box.addEventListener('wheel', leave, { passive: true })
    box.addEventListener('touchmove', leave, { passive: true })
    box.addEventListener('keydown', keys)
    box.addEventListener('pointerdown', bar)
    return () => {
      box.removeEventListener('wheel', leave); box.removeEventListener('touchmove', leave)
      box.removeEventListener('keydown', keys); box.removeEventListener('pointerdown', bar)
    }
  }, [doc])

  const click = (event: ReactMouseEvent<HTMLDivElement>, page: number) => {
    if (!doc) return
    const rect = event.currentTarget.getBoundingClientRect()
    const box = scroller.current!
    const y = (event.clientY - rect.top) / scale
    focus.current = { page, y }  // a click marks the reader's point, as a caret does in the source
    if (!(event.metaKey || event.ctrlKey) || !onSource) return
    event.preventDefault()
    onSource({ page, x: (event.clientX - rect.left) / scale, y, fraction: (tops[page - 1] + y * scale) / Math.max(1, box.scrollHeight) })
  }

  if (failed) return <>
    <ErrorNote>{`pdf.js could not show this PDF (${failed}): the browser's viewer shows it instead, without the switch to the source at the same place.`}</ErrorNote>
    <iframe className="file-view-frame" title={name} src={source} />
  </>
  return <div className="pdf-view">
    <div className="pdf-view-tools" role="toolbar" aria-label="Zoom">
      <button type="button" className="btn btn-quiet btn-small" aria-label="Zoom out" title="Zoom out" disabled={!doc}
        onClick={() => setZoom(Math.max(0.25, scale / ZOOM))}>−</button>
      <button type="button" className="btn btn-quiet btn-small" aria-pressed={zoom === 'fit'} disabled={!doc}
        onClick={() => setZoom('fit')} title="Fit the page width to the panel">{Math.round(scale * 100)}%</button>
      <button type="button" className="btn btn-quiet btn-small" aria-label="Zoom in" title="Zoom in" disabled={!doc}
        onClick={() => setZoom(Math.min(5, scale * ZOOM))}>+</button>
      {onSource && <span className="muted small pdf-view-hint">{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'}+click: the source there</span>}
    </div>
    <div ref={scroller} className="pdf-view-pages" tabIndex={0} aria-label={name}>
      {!doc && <Loading />}
      {doc && <div ref={zoomer}>{doc.sizes.map((size, i) => (
        <PdfPage key={i} doc={doc} number={i + 1} size={size} scale={scale} root={scroller}
          flash={flash?.page === i + 1 ? flash : null} onClick={(event) => click(event, i + 1)} />
      ))}</div>}
    </div>
  </div>
}

/** One page, drawn (with its text layer) once it is near the panel's view, and again after a zoom. */
function PdfPage({ doc, number, size, scale, root, flash, onClick }: {
  doc: { pdf: PDFDocumentProxy; lib: Pdfjs }; number: number; size: Size; scale: number
  root: RefObject<HTMLDivElement | null>; flash: { box: [number, number, number, number]; key: number } | null
  onClick: (event: ReactMouseEvent<HTMLDivElement>) => void
}) {
  const frame = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [near, setNear] = useState(false)
  useEffect(() => {
    const element = frame.current
    if (!element) return
    const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), { root: root.current, rootMargin: '150% 0px' })
    observer.observe(element)
    return () => observer.disconnect()
  }, [root])
  useEffect(() => {
    if (!near) {
      // The page keeps its layout, while the bitmap and selectable text only occupy memory near the viewport.
      if (canvas.current) { canvas.current.width = 0; canvas.current.height = 0 }
      frame.current?.querySelector(':scope > .textLayer')?.remove()
      return
    }
    let task: RenderTask | null = null
    let layer: InstanceType<Pdfjs['TextLayer']> | null = null
    let live = true
    ;(async () => {
      const page = await doc.pdf.getPage(number)
      if (!live || !canvas.current || !frame.current) return
      const viewport = page.getViewport({ scale })
      const ratio = window.devicePixelRatio || 1
      const target = canvas.current
      target.width = Math.floor(viewport.width * ratio)
      target.height = Math.floor(viewport.height * ratio)
      task = page.render({ canvas: target, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] })
      await task.promise
      if (!live) return
      // The new text layer replaces the old one once it is complete, so that the text never disappears meanwhile.
      const fresh = document.createElement('div')
      fresh.className = 'textLayer'
      layer = new doc.lib.TextLayer({ textContentSource: page.streamTextContent(), container: fresh, viewport })
      await layer.render()
      if (!live || !frame.current) return
      frame.current.querySelectorAll(':scope > .textLayer').forEach((old) => old.remove())
      frame.current.insertBefore(fresh, canvas.current?.nextSibling ?? null)
    })().catch(() => { /* a cancelled drawing (zoom, scroll away) is drawn again when needed */ })
    return () => { live = false; task?.cancel(); layer?.cancel() }
  }, [near, doc, number, scale])
  const width = size.width * scale, height = size.height * scale
  return <div ref={frame} className="pdf-page" data-page={number} onClick={onClick}
    style={{ width, height, '--scale-factor': scale, '--total-scale-factor': scale } as CSSProperties}>
    <canvas ref={canvas} style={{ width, height }} aria-hidden="true" />
    {flash && <span key={flash.key} className="pdf-flash" aria-hidden="true" style={{ left: flash.box[0] * scale - 4,
      top: flash.box[1] * scale - 2, width: flash.box[2] * scale + 8, height: flash.box[3] * scale + 4 }} />}
  </div>
}
