// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useRef, useState } from 'react'

type FigureFile = { name: string; mime: string; size: number }
type FigureProps = { file: FigureFile; url: string; alt: string }

export const isSharedFigure = (file: FigureFile) => /^image\/(png|jpeg|webp|svg\+xml)$/.test(file.mime)
const MAX_SVG_BYTES = 16_000_000 // the numerical sandbox's largest returned artifact
const MAX_SIDE = 2048

async function fetchSvg({ size }: FigureFile, url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' })
  if (!response.ok || !response.body) throw new Error('Unavailable plot')
  const reader = response.body.getReader()
  const bytes = new Uint8Array(size)
  let offset = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (offset + value.length > size) throw new Error('Plot size changed')
      bytes.set(value, offset)
      offset += value.length
    }
  } finally {
    await reader.cancel()
  }
  if (offset !== size) throw new Error('Incomplete plot')
  return new Blob([bytes], { type: 'image/svg+xml' })
}

async function renderPlot(svg: Blob, signal: AbortSignal) {
  const image = new Image()
  const source = URL.createObjectURL(svg)
  const cancel = () => { image.removeAttribute('src') }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    // SVG is decoded only as an image, never appended to the document or used as a navigation target.
    image.src = source
    await image.decode()
    signal.throwIfAborted()
    const { naturalWidth: w, naturalHeight: h } = image
    if (!w || !h) throw new Error('Empty plot')
    const scale = Math.min(MAX_SIDE / Math.max(w, h), window.devicePixelRatio || 1)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(w * scale))
    canvas.height = Math.max(1, Math.round(h * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas unavailable')
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
      if (blob) resolve(blob)
      else reject(new Error('Could not render plot'))
    }, 'image/png'))
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    URL.revokeObjectURL(source)
  }
}

function SvgFigure({ file, url, alt }: FigureProps) {
  const placeholder = useRef<HTMLSpanElement>(null)
  const [preview, setPreview] = useState('')
  const [failed, setFailed] = useState(false)
  const supported = Number.isSafeInteger(file.size) && file.size > 0 && file.size <= MAX_SVG_BYTES

  useEffect(() => {
    if (!supported) return
    const controller = new AbortController()
    let previewUrl = ''
    async function load() {
      try {
        const svg = await fetchSvg(file, url, controller.signal)
        const bitmap = await renderPlot(svg, controller.signal)
        if (controller.signal.aborted) return
        previewUrl = URL.createObjectURL(bitmap)
        setPreview(previewUrl)
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      }
    }
    const observer = typeof IntersectionObserver !== 'undefined' && placeholder.current
      ? new IntersectionObserver(entries => {
          if (entries.some(entry => entry.isIntersecting)) {
            observer?.disconnect()
            void load()
          }
        }, { rootMargin: '200px' }) : null
    if (observer && placeholder.current) observer.observe(placeholder.current)
    else void load()
    return () => {
      observer?.disconnect()
      controller.abort()
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [file, url, supported])

  return <span ref={placeholder}>
    {preview ? <img src={preview} alt={alt} /> : failed || !supported
      ? <a href={url} download={file.name}>Download {alt || file.name} (preview unavailable)</a>
      : <span role="status">Loading {alt || file.name}…</span>}
  </span>
}

export function SharedFigure(props: FigureProps) {
  return props.file.mime === 'image/svg+xml' ? <SvgFigure key={props.url} {...props} />
    : <img src={props.url} alt={props.alt} loading="lazy" />
}
