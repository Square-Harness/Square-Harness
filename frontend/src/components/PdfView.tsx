// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type RefObject } from 'react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { apiFetch, ApiError, fileRawUrl, PDF_FIT } from '../api'
import type { PdfPlace } from '../router'
import { ErrorNote, Loading } from './common'
import { ChevronIcon, OutlineIcon } from './Icons'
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
/** An entry of the PDF's outline (its bookmarks), as pdf.js gives it. */
type OutlineNode = Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number]
type Loaded = { pdf: PDFDocumentProxy; lib: Pdfjs; sizes: Size[]; outline: OutlineNode[] | null }

let loading: Promise<Pdfjs> | null = null
/** pdf.js, loaded on first use (its own chunk), with its worker from this origin and no WebAssembly (the page's
 * Content-Security-Policy allows neither eval nor WebAssembly). */
function pdfjs() {
  loading ??= import('pdfjs-dist').then((module) => { module.GlobalWorkerOptions.workerSrc = workerUrl; return module })
  return loading
}

/**
 * Every PDF the app shows, drawn by pdf.js: pages fit to the panel's width (or zoomed), drawn as they come into
 * view, with their text selectable. Its outline (bookmarks), when it has one, opens over the pages from the button
 * left of the zoom, as in the browser's viewer. `place` is scrolled to on opening, and a SyncTeX box flashes there;
 * Cmd+click (Ctrl+click) on a page gives that point to `onSource` (a PDF with a LaTeX source); `handle` lets the
 * header ask for the reader's point: the place the switch or the outline landed on, or the last point clicked, until
 * the reader scrolls; then the point a third of the way down the panel. If pdf.js cannot open the file, the
 * browser's own viewer shows it instead.
 */
export function PdfView({ path, sha256, url, name, version, place, onSource, handle, onFailure }: {
  /** A workspace file, or `url`: a PDF the harness serves (a job's result, an uploaded or converted file). */
  path?: string; sha256?: string; url?: string; name: string; version: string; place?: PdfPlace
  onSource?: (point: PdfPoint) => void; handle?: RefObject<PdfHandle | null>
  /** Converted documents have a structured preview instead of retrying the same conversion in an iframe. */
  onFailure?: (message: string) => void
}) {
  const source = url ?? fileRawUrl(path || '', sha256)
  const scroller = useRef<HTMLDivElement>(null)
  const [doc, setDoc] = useState<Loaded | null>(null)
  const [outlineOpen, setOutlineOpen] = useState(false)
  const outlineButton = useRef<HTMLButtonElement>(null)
  const outlineId = useId()
  const [failed, setFailed] = useState<Error | null>(null)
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
    setDoc(null); setFailed(null); setFlash(null)
    ;(async () => {
      const lib = await pdfjs()
      const response = await apiFetch(source, { signal: controller.signal })
      if (!response.ok) {
        const detail = await response.json().catch(() => null)
        throw new ApiError(response.status, detail?.error || `The PDF could not be read (${response.status})`)
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (controller.signal.aborted) return
      task = lib.getDocument({ data: bytes, useWasm: false })
      const pdf = await task.promise
      const sizes: Size[] = []
      for (let n = 1; n <= pdf.numPages; n++) {
        const viewport = (await pdf.getPage(n)).getViewport({ scale: 1 })
        sizes.push({ width: viewport.width, height: viewport.height })
      }
      const outline = await pdf.getOutline().catch(() => null)
      if (!controller.signal.aborted) setDoc({ pdf, lib, sizes, outline: outline?.length ? outline : null })
    })().catch((reason: Error) => {
      if (controller.signal.aborted) return
      if (onFailure) onFailure(reason.message || 'pdf.js could not open this PDF')
      else setFailed(reason)
    })
    return () => { controller.abort(); void task?.destroy() }
  }, [source, version, onFailure])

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
    // A page alone (no point in it: a source read at that page) opens at its top.
    box.scrollTop = !place.y && !place.box ? tops[page - 1] - PAD : tops[page - 1] + place.y * scale - box.clientHeight / 3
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

  // An outline entry's destination: its page, and its top edge (PDF user space, by the destination's kind: XYZ,
  // FitH, FitBH or FitR) at the top of the panel; the page's top for the others (Fit, FitB, FitV).
  const goTo = async (dest: OutlineNode['dest']) => {
    if (!doc || !dest) return
    const explicit = typeof dest === 'string' ? await doc.pdf.getDestination(dest) : dest
    if (!Array.isArray(explicit) || !explicit.length) return
    const ref = explicit[0]
    const index = ref && typeof ref === 'object' ? await doc.pdf.getPageIndex(ref) : Number.isInteger(ref) ? ref as number : -1
    const box = scroller.current
    if (!box || index < 0 || index >= doc.sizes.length) return
    const kind = (explicit[1] as { name?: string } | null)?.name
    const top = kind === 'XYZ' ? explicit[3] : kind === 'FitH' || kind === 'FitBH' ? explicit[2] : kind === 'FitR' ? explicit[5] : null
    const left = kind === 'XYZ' || kind === 'FitR' ? explicit[2] : 0
    let y = 0
    if (typeof top === 'number') {
      const viewport = (await doc.pdf.getPage(index + 1)).getViewport({ scale: 1 })
      y = Math.min(doc.sizes[index].height, Math.max(0, viewport.convertToViewportPoint(typeof left === 'number' ? left : 0, top)[1]))
    }
    box.scrollTop = tops[index] + y * scale
    focus.current = { page: index + 1, y }
  }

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

  if (failed instanceof ApiError && failed.status === 409) return <ErrorNote>{failed.message}</ErrorNote>
  if (failed) return <>
    <ErrorNote>{`pdf.js could not show this PDF (${failed.message}): the browser's viewer shows it instead, without the switch to the source at the same place.`}</ErrorNote>
    <iframe className="file-view-frame" title={name} src={source + PDF_FIT} />
  </>
  const outline = doc?.outline
  return <div className="pdf-view">
    <div className="pdf-view-tools" role="toolbar" aria-label="PDF">
      {outline && <button ref={outlineButton} type="button" className="btn btn-quiet btn-small" aria-pressed={outlineOpen}
        aria-expanded={outlineOpen} aria-controls={outlineId} title={outlineOpen ? 'Hide the outline' : 'Show the outline'}
        aria-label="Outline" onClick={() => setOutlineOpen(!outlineOpen)}><OutlineIcon size={16} /></button>}
      <button type="button" className="btn btn-quiet btn-small" aria-label="Zoom out" title="Zoom out" disabled={!doc}
        onClick={() => setZoom(Math.max(0.25, scale / ZOOM))}>−</button>
      <button type="button" className="btn btn-quiet btn-small" aria-pressed={zoom === 'fit'} disabled={!doc}
        onClick={() => setZoom('fit')} title="Fit the page width to the panel">{Math.round(scale * 100)}%</button>
      <button type="button" className="btn btn-quiet btn-small" aria-label="Zoom in" title="Zoom in" disabled={!doc}
        onClick={() => setZoom(Math.min(5, scale * ZOOM))}>+</button>
      {onSource && <span className="muted small pdf-view-hint">{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'}+click: the source there</span>}
    </div>
    <div className="pdf-view-body">
      <div ref={scroller} className="pdf-view-pages" tabIndex={0} aria-label={name}>
        {!doc && <Loading />}
        {doc && <div ref={zoomer}>{doc.sizes.map((size, i) => (
          <PdfPage key={i} doc={doc} number={i + 1} size={size} scale={scale} root={scroller}
            flash={flash?.page === i + 1 ? flash : null} onClick={(event) => click(event, i + 1)} />
        ))}</div>}
      </div>
      {/* Kept while hidden: the entries opened stay open, as in the browser's viewer. */}
      {outline && <nav id={outlineId} className="pdf-outline" aria-label="Outline" hidden={!outlineOpen}
        onKeyDown={(event) => { if (event.key === 'Escape') { setOutlineOpen(false); outlineButton.current?.focus() } }}>
        <OutlineList items={outline} onGo={(dest) => void goTo(dest)} />
      </nav>}
    </div>
  </div>
}

/** The outline's entries, nested; an entry with entries under it has a toggle. As in pdf.js's viewer, an entry is
 * open unless the PDF says it starts closed (a negative count). */
function OutlineList({ items, onGo }: { items: OutlineNode[]; onGo: (dest: OutlineNode['dest']) => void }) {
  return <ul className="pdf-outline-list">{items.map((item, i) => <OutlineEntry key={i} item={item} onGo={onGo} />)}</ul>
}

function OutlineEntry({ item, onGo }: { item: OutlineNode; onGo: (dest: OutlineNode['dest']) => void }) {
  const children: OutlineNode[] = item.items || []
  const [open, setOpen] = useState(!(typeof item.count === 'number' && item.count < 0))
  const style: CSSProperties = { fontWeight: item.bold ? 600 : undefined, fontStyle: item.italic ? 'italic' : undefined }
  const title = item.title || '(untitled)'
  const link = item.url && /^https?:\/\//i.test(item.url)
  return <li className="pdf-outline-entry">
    <div className="pdf-outline-row">
      {children.length > 0
        ? <button type="button" className={'pdf-outline-toggle' + (open ? ' pdf-outline-open' : '')} aria-expanded={open}
            aria-label={(open ? 'Collapse ' : 'Expand ') + title} onClick={() => setOpen(!open)}><ChevronIcon size={13} /></button>
        : <span className="pdf-outline-toggle" aria-hidden="true" />}
      {link
        ? <a className="pdf-outline-link" href={item.url!} target="_blank" rel="noopener noreferrer" style={style} title={title}>{title}</a>
        : <button type="button" className="pdf-outline-link" style={style} title={title} disabled={!item.dest}
            onClick={() => onGo(item.dest)}>{title}</button>}
    </div>
    {children.length > 0 && open && <OutlineList items={children} onGo={onGo} />}
  </li>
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
