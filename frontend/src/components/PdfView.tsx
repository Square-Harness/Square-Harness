// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type RefObject } from 'react'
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
/** A folder PDF larger than this (a scanned book) is read in pieces, the pages shown first; a smaller one whole. */
const PIECES_FROM = 8 * 1024 * 1024
/** Where pdf.js finds its JavaScript image decoders (fax, JBIG2, JPEG 2000: scans), shipped by vite.config.ts. */
const DECODERS = '/pdfjs/'
const CHUNK = 64 * 1024  // the smallest piece asked for (measured: larger pieces fetch more of a scan)
const PAD = 12
const ZOOM = 1.2, ZOOM_MIN = 0.25, ZOOM_MAX = 5
/** The pages read for the width of the text: the first ones, where an article has a full line. */
const READ_FOR_WIDTH = 3
/** The point of the pages held under the fingers by a pinch: in the scrolled pages, and in the panel's view. */
type Pinch = { x: number; y: number; left: number; top: number }

type Size = { width: number; height: number }
type Pdfjs = typeof import('pdfjs-dist')
/** An entry of the PDF's outline (its bookmarks), as pdf.js gives it. */
type OutlineNode = Awaited<ReturnType<PDFDocumentProxy['getOutline']>>[number]
/** A link of a page: its box in the page's own size, and where it leads (a place of the PDF, or a web address). */
type PageLink = { box: { left: number; top: number; width: number; height: number }; url?: string; dest?: OutlineNode['dest'] }
const webAddress = (url: unknown): url is string => typeof url === 'string' && /^https?:\/\//i.test(url)
/** Where the text stands between the left and right edges of a page, in PDF points. */
type Column = { left: number; right: number }
type Loaded = { pdf: PDFDocumentProxy; lib: Pdfjs; outline: OutlineNode[] | null; column: Column | null }

let loading: Promise<Pdfjs> | null = null
/** pdf.js, loaded on first use (its own chunk), with its worker from this origin and no WebAssembly (the page's
 * Content-Security-Policy allows neither eval nor WebAssembly). */
function pdfjs() {
  loading ??= import('pdfjs-dist').then((module) => { module.GlobalWorkerOptions.workerSrc = workerUrl; return module })
  return loading
}

/** The column of a document's text, or null when its pages are not those of a text: slides, a drawing with a few words,
 * a scan. Text set sideways (a stamp in the margin) is not part of it. */
async function textColumn(pdf: PDFDocumentProxy): Promise<Column | null> {
  let left = Infinity, right = 0, width = 1
  for (let n = 1; n <= Math.min(pdf.numPages, READ_FOR_WIDTH); n++) {
    const page = await pdf.getPage(n), viewport = page.getViewport({ scale: 1 })
    if (viewport.width > viewport.height || viewport.rotation) return null
    width = Math.max(width, viewport.width)
    for (const item of (await page.getTextContent()).items) {
      if (!('str' in item) || !item.str.trim() || item.transform[1]) continue
      const [x] = viewport.convertToViewportPoint(item.transform[4], item.transform[5])
      left = Math.min(left, x)
      right = Math.max(right, x + item.width)
    }
  }
  return right - left >= width / 2 ? { left, right } : null
}

/**
 * Every PDF the app shows, drawn by pdf.js: pages fit to the panel's width (or zoomed), drawn as they come into
 * view, with their text selectable. In a panel narrower than the page, a text is fitted by its lines, the margins out
 * of view on both sides; the percentage in the toolbar gives the whole page, and back. Its outline (bookmarks), when it has one, opens over the pages from the button
 * left of the zoom, as in the browser's viewer. `place` is scrolled to on opening, and a SyncTeX box flashes there;
 * Cmd+click (Ctrl+click) on a page gives that point to `onSource` (a PDF with a LaTeX source); `handle` lets the
 * header ask for the reader's point: the place the switch or the outline landed on, or the last point clicked, until
 * the reader scrolls; then the point a third of the way down the panel. If pdf.js cannot open the file, the
 * browser's own viewer shows it instead.
 */
export function PdfView({ path, sha256, size, url, blob, name, version, place, onSource, handle, onFailure }: {
  /** A workspace file (with its size in bytes), or `url`: a PDF the harness serves (a job's result, an uploaded or
   * converted file). */
  path?: string; sha256?: string; size?: number; url?: string
  /** Or the PDF itself: a file of the linked folder, which no address serves. */
  blob?: Blob; name: string; version: string; place?: PdfPlace
  onSource?: (point: PdfPoint) => void; handle?: RefObject<PdfHandle | null>
  /** Converted documents have a structured preview instead of retrying the same conversion in an iframe. */
  onFailure?: (message: string) => void
}) {
  const source = url ?? fileRawUrl(path || '', sha256)
  const scroller = useRef<HTMLDivElement>(null)
  const [doc, setDoc] = useState<Loaded | null>(null)
  // The size of each page (PDF points at scale 1). A PDF read in pieces starts with the first page's size for every
  // page; each page's own size replaces it when the page is drawn (resize).
  const [sizes, setSizes] = useState<Size[]>([])
  const [outlineOpen, setOutlineOpen] = useState(false)
  const outlineButton = useRef<HTMLButtonElement>(null)
  const outlineId = useId()
  const [failed, setFailed] = useState<Error | null>(null)
  const [zoom, setZoom] = useState<number | 'fit' | 'page'>('fit')
  const [typedZoom, setTypedZoom] = useState<string | null>(null)
  const [width, setWidth] = useState(0)
  const [flash, setFlash] = useState<{ page: number; box: [number, number, number, number]; key: number } | null>(null)
  // The reader's point while they have not scrolled away from it: where the switch landed, or the last click. A place
  // gone to (a typed page, a link, an outline entry) also keeps where it was put in the panel (`at`, pixels below its
  // top): the pages changing size, measured as they are drawn, leave it there.
  const focus = useRef<{ page: number; y: number; at?: number } | null>(null)
  // Where the reader was (a fraction of the scroll range) when the PDF shown was replaced by a new build.
  const resume = useRef<number | null>(null)

  // The document and the size of each page. A new build of the PDF shown opens where the reader was; a point of the
  // old pages is not one of the new ones.
  useEffect(() => {
    const controller = new AbortController()
    let task: ReturnType<Pdfjs['getDocument']> | null = null
    const box = scroller.current
    if (box && box.scrollHeight > box.clientHeight) resume.current = box.scrollTop / (box.scrollHeight - box.clientHeight)
    focus.current = null
    setDoc(null); setSizes([]); setFailed(null); setFlash(null)
    const refused = async (response: Response) => {
      const detail = await response.json().catch(() => null)
      return new ApiError(response.status, detail?.error || `The PDF could not be read (${response.status})`)
    }
    const fail = (reason: Error) => {
      if (controller.signal.aborted) return
      void task?.destroy()
      if (onFailure) onFailure(reason.message || 'pdf.js could not open this PDF')
      else setFailed(reason)
    }
    ;(async () => {
      const lib = await pdfjs()
      let pdf: PDFDocumentProxy
      const measured: Size[] = []
      if (path && size && size > PIECES_FROM) {
        // The pieces pdf.js asks for (byte ranges: the file's end, the pages near the view), never the whole file
        // at once. They are fetched here, past the browser's cache, which would otherwise queue the requests for one
        // address one after another; a refusal (a changed file, an expired session) says why. Every page takes the
        // first page's size until it is drawn.
        const transport = new lib.PDFDataRangeTransport(size, null)
        transport.requestDataRange = (begin: number, end: number) => {
          apiFetch(source, { signal: controller.signal, cache: 'no-store', headers: { Range: `bytes=${begin}-${end - 1}` } })
            .then(async (response) => {
              if (response.status !== 206) throw response.ok ? new Error('The server sent the whole file, not a part') : await refused(response)
              transport.onDataRange(begin, new Uint8Array(await response.arrayBuffer()))
            })
            .catch(fail)
        }
        task = lib.getDocument({ range: transport, rangeChunkSize: CHUNK, disableAutoFetch: true, disableStream: true,
          useWasm: false, wasmUrl: DECODERS })
        pdf = await task.promise
        const first = (await pdf.getPage(1)).getViewport({ scale: 1 })
        for (let n = 1; n <= pdf.numPages; n++) measured.push({ width: first.width, height: first.height })
      } else {
        const response = blob ?? await apiFetch(source, { signal: controller.signal })
        if ('ok' in response && !response.ok) throw await refused(response)
        const bytes = new Uint8Array(await response.arrayBuffer())
        if (controller.signal.aborted) return
        task = lib.getDocument({ data: bytes, useWasm: false, wasmUrl: DECODERS })
        pdf = await task.promise
        for (let n = 1; n <= pdf.numPages; n++) {
          const viewport = (await pdf.getPage(n)).getViewport({ scale: 1 })
          measured.push({ width: viewport.width, height: viewport.height })
        }
      }
      const outline = await pdf.getOutline().catch(() => null)
      // Not for a PDF read in pieces: its pages are not fetched before they are shown.
      const column = size && size > PIECES_FROM ? null : await textColumn(pdf).catch(() => null)
      if (!controller.signal.aborted) {
        setSizes(measured)
        setDoc({ pdf, lib, outline: outline?.length ? outline : null, column })
      }
    })().catch(fail)
    return () => { controller.abort(); void task?.destroy() }
  }, [source, version, onFailure, path, size, blob])

  // The panel's width, for the fit-to-width scale.
  useLayoutEffect(() => {
    const box = scroller.current
    if (!box) return
    const observer = new ResizeObserver(() => setWidth((now) => Math.abs(now - box.clientWidth) > 1 ? box.clientWidth : now))
    observer.observe(box)
    setWidth(box.clientWidth)
    return () => observer.disconnect()
  }, [doc])

  const widest = useMemo(() => sizes.reduce((max, page) => Math.max(max, page.width), 1), [sizes])
  // Fit to the width, a pixel short of it: a fractional overflow would add a horizontal scroll bar, shrink the
  // panel's height, and so on. (The vertical scroll bar's room is kept free: scrollbar-gutter in PdfView.css.)
  const room = Math.floor(width - 2 * PAD - 2), whole = Math.max(0.2, room / widest)
  const column = whole < 1 ? doc?.column : null
  const scale = zoom === 'page' || zoom === 'fit' && !column ? whole
    : zoom === 'fit' ? Math.max(whole, Math.min(1, room / (column!.right - column!.left))) : zoom
  const tops = useMemo(() => {
    let next = PAD
    return sizes.map((page) => {
      const top = next
      next += page.height * scale + GAP
      return top
    })
  }, [sizes, scale])

  // Keep the destination page in view so it gets measured even when the requested point is below its estimated
  // bottom. The next layout uses the original PDF coordinate with the page's actual height.
  const pointTop = useCallback((page: number, y: number) =>
    tops[page - 1] + Math.max(0, Math.min(y, sizes[page - 1].height)) * scale, [tops, sizes, scale])

  // Where the view is, under the layout `before` stands for: kept by every scroll, the reader's or this viewer's
  // (scrollTo). A change of layout maps that place, never the panel's scrollTop read afterwards: by then the browser
  // may have clamped it to the shorter content (pages measured smaller, or a page wider than the first one, which
  // narrows every page at fit-to-width).
  const before = useRef<{ tops: number[]; scale: number; top: number } | null>(null)
  const scrollTo = useCallback((top: number) => {
    const box = scroller.current
    if (!box) return
    box.scrollTop = top
    if (before.current) before.current.top = box.scrollTop
  }, [])
  useEffect(() => {
    const box = scroller.current
    if (!box) return
    const seen = () => { if (before.current) before.current.top = box.scrollTop }
    box.addEventListener('scroll', seen, { passive: true })
    return () => box.removeEventListener('scroll', seen)
  }, [doc])

  // The page a third of the way down the panel, shown in the toolbar; typing a number there goes to that page.
  const [current, setCurrent] = useState(1)
  const [typed, setTyped] = useState<string | null>(null)
  useEffect(() => {
    const box = scroller.current
    if (!box || !tops.length) return
    let frame = 0
    const read = () => {
      frame = 0
      const at = box.scrollTop + box.clientHeight / 3
      let page = 0
      while (page + 1 < tops.length && tops[page + 1] - GAP / 2 <= at) page++
      setCurrent(page + 1)
    }
    const scrolled = () => { frame ||= requestAnimationFrame(read) }
    read()
    box.addEventListener('scroll', scrolled, { passive: true })
    return () => { box.removeEventListener('scroll', scrolled); cancelAnimationFrame(frame) }
  }, [tops])
  const goToPage = (text: string) => {
    const page = Math.min(sizes.length, Math.max(1, Math.round(Number(text))))
    const box = scroller.current
    setTyped(null)
    if (!box || !Number.isFinite(page)) return
    scrollTo(tops[page - 1] - PAD)
    focus.current = { page, y: 0, at: PAD }
  }

  // A page drawn with another size than the one assumed (a PDF read in pieces) takes its own.
  const known = useRef(sizes)
  known.current = sizes
  const resize = useCallback((number: number, next: Size) => {
    const old = known.current[number - 1]
    if (!old || (Math.abs(old.width - next.width) < 0.5 && Math.abs(old.height - next.height) < 0.5)) return
    setSizes((all) => all.map((page, i) => i === number - 1 ? next : page))
  }, [])

  // When the pages change size (a zoom, a pinch, the panel's width, a page drawn at its own size), the view keeps
  // the point it showed: the same place of the same page, at the top of the panel, or under the fingers of a pinch.
  const anchor = useRef<Pinch | null>(null)
  useLayoutEffect(() => {
    const box = scroller.current
    const old = before.current
    const now = { tops, scale, top: box ? box.scrollTop : 0 }
    before.current = now
    const held = anchor.current
    anchor.current = null
    if (!box || !old || !old.tops.length || old.tops.length !== tops.length || old.tops === tops) return
    const moved = (y: number) => {
      let page = 0
      while (page + 1 < old.tops.length && old.tops[page + 1] <= y) page++
      return tops[page] + (y - old.tops[page]) * scale / old.scale
    }
    const target = focus.current
    if (held) {
      box.scrollTop = moved(held.y) - held.top
      box.scrollLeft = (held.x - PAD) * scale / old.scale + PAD - held.left
    } else if (target?.at !== undefined && target.page <= tops.length) {
      box.scrollTop = pointTop(target.page, target.y) - target.at
    } else box.scrollTop = moved(old.top)
    now.top = box.scrollTop
  }, [tops, scale, pointTop])

  // Fitted by its lines, a page is wider than the panel: the text is put in its middle.
  useLayoutEffect(() => {
    const box = scroller.current
    if (box && column && zoom === 'fit') box.scrollLeft = PAD + (column.left + column.right) / 2 * scale - box.clientWidth / 2
  }, [column, zoom, scale, width])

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
      const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, base * factor))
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
      pinch.factor = Math.min(ZOOM_MAX / pinch.base, Math.max(ZOOM_MIN / pinch.base, pinch.factor * by))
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
      if (back !== null) scrollTo(back * (box.scrollHeight - box.clientHeight))
      return
    }
    placed.current = key
    if ('fraction' in place) {
      focus.current = null
      setFlash(null)
      scrollTo(place.fraction * (box.scrollHeight - box.clientHeight))
      return
    }
    const page = Math.min(place.page, sizes.length)
    // A page alone (no point in it: a source read at that page) opens at its top.
    const at = !place.y && !place.box ? PAD : box.clientHeight / 3
    scrollTo(pointTop(page, place.y || 0) - at)
    focus.current = { page, y: place.y || 0, at }
    if (place.box) setFlash({ page, box: place.box, key: Date.now() })
  }, [doc, width, place, path, sizes.length, pointTop, scrollTo])

  // The point a third of the way down the panel, for the switch back to the source.
  useEffect(() => {
    if (!handle) return
    handle.current = {
      current: () => {
        const box = scroller.current
        if (!box || !doc) return null
        if (focus.current) {
          const { y } = focus.current
          const page = Math.min(focus.current.page, sizes.length)
          return { page, x: sizes[page - 1].width / 2, y, fraction: (tops[page - 1] + y * scale) / Math.max(1, box.scrollHeight) }
        }
        const at = box.scrollTop + box.clientHeight / 3
        let page = tops.findIndex((top, i) => at < top + sizes[i].height * scale + GAP / 2)
        if (page < 0) page = sizes.length - 1
        const y = Math.min(sizes[page].height, Math.max(0, (at - tops[page]) / scale))
        return { page: page + 1, x: sizes[page].width / 2, y, fraction: Math.min(1, at / Math.max(1, box.scrollHeight)) }
      },
    }
    return () => { handle.current = null }
  }, [handle, doc, sizes, tops, scale])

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
    if (!box || index < 0 || index >= sizes.length) return
    const kind = (explicit[1] as { name?: string } | null)?.name
    const top = kind === 'XYZ' ? explicit[3] : kind === 'FitH' || kind === 'FitBH' ? explicit[2] : kind === 'FitR' ? explicit[5] : null
    const left = kind === 'XYZ' || kind === 'FitR' ? explicit[2] : 0
    let y = 0
    if (typeof top === 'number') {
      const viewport = (await doc.pdf.getPage(index + 1)).getViewport({ scale: 1 })
      resize(index + 1, { width: viewport.width, height: viewport.height })
      y = Math.min(viewport.height, Math.max(0, viewport.convertToViewportPoint(typeof left === 'number' ? left : 0, top)[1]))
    }
    scrollTo(pointTop(index + 1, y))
    focus.current = { page: index + 1, y, at: 0 }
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
  if (failed && blob) return <ErrorNote>{`pdf.js could not show this PDF (${failed.message}).`}</ErrorNote>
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
      <button type="button" className="btn btn-quiet btn-small" data-glyph aria-label="Zoom out" title="Zoom out" disabled={!doc}
        onClick={() => setZoom(Math.max(ZOOM_MIN, scale / ZOOM))}>−</button>
      <label className="pdf-view-page pdf-view-zoom muted small"><input type="text" inputMode="numeric" aria-label="Zoom, in percent" title="Type a size, then Enter" size={3} disabled={!doc}
        value={typedZoom ?? String(Math.round(scale * 100))} onChange={(event) => setTypedZoom(event.target.value.replace(/\D/g, ''))}
        onFocus={(event) => event.target.select()} onBlur={() => setTypedZoom(null)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && Number(typedZoom)) setZoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(typedZoom) / 100)))
          if (event.key === 'Enter' || event.key === 'Escape') setTypedZoom(null)
        }} />%</label>
      <button type="button" className="btn btn-quiet btn-small" data-glyph aria-label="Zoom in" title="Zoom in" disabled={!doc}
        onClick={() => setZoom(Math.min(ZOOM_MAX, scale * ZOOM))}>+</button>
      <button type="button" className="btn btn-quiet btn-small" aria-pressed={zoom === 'fit'} disabled={!doc} onClick={() => setZoom(column && zoom === 'fit' ? 'page' : 'fit')}
        title={column && zoom === 'fit' ? 'Show the whole width of the page' : column ? 'Fit the lines of the text to the panel' : 'Fit the page width to the panel'}>Fit</button>
      {doc && <label className="pdf-view-page muted small">Page
        <input type="text" inputMode="numeric" aria-label="Page" size={Math.max(2, String(sizes.length).length)}
          value={typed ?? String(current)} onChange={(event) => setTyped(event.target.value.replace(/\D/g, ''))}
          onFocus={(event) => event.target.select()} onBlur={() => setTyped(null)}
          onKeyDown={(event) => { if (event.key === 'Enter' && typed) goToPage(typed); if (event.key === 'Escape') setTyped(null) }} />
        of {sizes.length}</label>}
      {onSource && <span className="muted small pdf-view-hint">{navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'}+click: the source there</span>}
    </div>
    <div className="pdf-view-body">
      <div ref={scroller} className="pdf-view-pages" tabIndex={0} aria-label={name}>
        {!doc && <Loading />}
        {doc && <div ref={zoomer}>{sizes.map((page, i) => (
          <PdfPage key={i} doc={doc} number={i + 1} size={page} scale={scale} root={scroller} onSize={resize}
            flash={flash?.page === i + 1 ? flash : null} onLink={(dest) => void goTo(dest)} onClick={(event) => click(event, i + 1)} />
        ))}</div>}
      </div>
      {/* Kept while hidden: the entries opened stay open, as in the browser's viewer. */}
      {outline && <nav id={outlineId} className="pdf-outline" aria-label="Outline" hidden={!outlineOpen}
        onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); setOutlineOpen(false); outlineButton.current?.focus() } }}>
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
  const link = webAddress(item.url)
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
function PdfPage({ doc, number, size, scale, root, flash, onClick, onLink, onSize }: {
  doc: { pdf: PDFDocumentProxy; lib: Pdfjs }; number: number; size: Size; scale: number
  root: RefObject<HTMLDivElement | null>; flash: { box: [number, number, number, number]; key: number } | null
  onClick: (event: ReactMouseEvent<HTMLDivElement>) => void
  /** A link of the page to another place of the PDF. */
  onLink: (dest: OutlineNode['dest']) => void
  /** The page's own size, once read (a PDF read in pieces assumes the first page's). */
  onSize: (number: number, size: Size) => void
}) {
  const frame = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [near, setNear] = useState(false)
  const [links, setLinks] = useState<PageLink[]>([])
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
      const own = page.getViewport({ scale: 1 })
      onSize(number, { width: own.width, height: own.height })
      const viewport = page.getViewport({ scale })
      // Below its own size a page is drawn finer than the screen (as at 200%): drawn at the screen's own resolution, the
      // thin strokes of small mathematics, a minus sign in an exponent, disappear.
      const ratio = Math.max(window.devicePixelRatio || 1, Math.min(2, 2 / scale))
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
  }, [near, doc, number, scale, onSize])
  useEffect(() => {
    if (!near) return
    let live = true
    ;(async () => {
      const page = await doc.pdf.getPage(number)
      const viewport = page.getViewport({ scale: 1 })
      const found: PageLink[] = []
      for (const { subtype, rect, url, dest } of await page.getAnnotations()) {
        if (subtype !== 'Link' || !Array.isArray(rect) || !(webAddress(url) || dest)) continue
        const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1])
        const [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3])
        found.push({ box: { left: Math.min(x1, x2), top: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) },
          ...(webAddress(url) ? { url } : { dest }) })
      }
      if (live) setLinks(found)
    })().catch(() => { /* the page is shown without its links */ })
    return () => { live = false }
  }, [near, doc, number])
  const width = size.width * scale, height = size.height * scale
  // Cmd+click (Ctrl+click) on a link stays the page's own: the source there.
  const follow = (event: ReactMouseEvent, link: PageLink) => {
    if (event.metaKey || event.ctrlKey) return
    event.stopPropagation()
    if (!link.url) onLink(link.dest!)
  }
  return <div ref={frame} className="pdf-page" data-page={number} onClick={onClick}
    style={{ width, height, '--scale-factor': scale, '--total-scale-factor': scale } as CSSProperties}>
    <canvas ref={canvas} style={{ width, height }} aria-hidden="true" />
    {near && links.map((link, i) => {
      const style = { left: link.box.left * scale, top: link.box.top * scale, width: link.box.width * scale, height: link.box.height * scale }
      return link.url
        ? <a key={i} className="pdf-link" style={style} href={link.url} title={link.url} aria-label={link.url} target="_blank"
            rel="noopener noreferrer" onClick={(event) => follow(event, link)} />
        : <button key={i} type="button" className="pdf-link" style={style} aria-label="Go to this place in the PDF" onClick={(event) => follow(event, link)} />
    })}
    {flash && flash.box[1] < size.height && <span key={flash.key} className="pdf-flash" aria-hidden="true" style={{ left: flash.box[0] * scale - 4,
      top: flash.box[1] * scale - 2, width: flash.box[2] * scale + 8, height: flash.box[3] * scale + 4 }} />}
  </div>
}

/** The largest a picture of a figure is drawn, in CSS pixels, and how much a small one is enlarged. */
const PICTURE = { width: 560, height: 320, scale: 1.6 }

/** The first page of a figure's PDF as a picture, to see it where its card is. Nothing while it loads, nor when it cannot
 * be drawn: the card's buttons open the file. */
export function PdfPicture({ path, sha256, label, onOpen }: { path: string; sha256: string; label: string; onOpen: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    let task: ReturnType<Pdfjs['getDocument']> | null = null
    ;(async () => {
      const [lib, response] = await Promise.all([pdfjs(), apiFetch(fileRawUrl(path, sha256), { signal: controller.signal })])
      if (!response.ok) return
      task = lib.getDocument({ data: new Uint8Array(await response.arrayBuffer()), useWasm: false, wasmUrl: DECODERS })
      const page = await (await task.promise).getPage(1)
      const own = page.getViewport({ scale: 1 })
      const scale = Math.min(PICTURE.width / own.width, PICTURE.height / own.height, PICTURE.scale)
      const viewport = page.getViewport({ scale: scale * Math.max(2, window.devicePixelRatio) })
      const target = canvas.current
      if (!target || controller.signal.aborted) return
      target.width = Math.ceil(viewport.width)
      target.height = Math.ceil(viewport.height)
      await page.render({ canvas: target, viewport }).promise
      if (!controller.signal.aborted) setWidth(Math.ceil(own.width * scale))
    })().catch(() => { if (!controller.signal.aborted) setWidth(0) })
    return () => { controller.abort(); void task?.destroy() }
  }, [path, sha256])
  return <button type="button" className="pdf-picture" hidden={!width} aria-label={label} onClick={onOpen}>
    <canvas ref={canvas} style={{ width }} /></button>
}
