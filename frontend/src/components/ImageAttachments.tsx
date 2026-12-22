// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useState } from 'react'
import { api, type ImageRef } from '../api'
import { useApp, useTick } from '../store'
import { CloseIcon, FileIcon } from './Icons'

export const IMAGE_SUFFIXES = ['.png', '.jpg', '.jpeg', '.webp']
export const isImagePath = (path: string) => /\.(png|jpe?g|webp)$/i.test(path)

export function ImageGallery({ images, onRemove }: { images: ImageRef[]; onRemove?: (name: string) => void }) {
  return <Thumbnails images={images.map(image => ({ name: image.name, url: api.imageUrl(image.sha256) }))} onRemove={onRemove} />
}

function Thumbnails({ images, onRemove }: {
  images: { name: string; url: string }[]; onRemove?: (name: string) => void
}) {
  return <div className="image-attachments">
    {images.map((image, index) => <figure key={image.url + ':' + index} className="image-attachment">
      <a href={image.url} target="_blank" rel="noopener noreferrer" title={`Open ${image.name}`}>
        <img src={image.url} alt={image.name} loading="lazy" decoding="async" />
      </a>
      <figcaption title={image.name}>{image.name}</figcaption>
      {onRemove && <button type="button" className="icon-btn" aria-label={`Remove ${image.name}`} onClick={() => onRemove(image.name)}><CloseIcon size={14} /></button>}
    </figure>)}
  </div>
}

/** Workspace images use immutable snapshots. Draft images have a private preview until Send. */
export function PinnedImages({ paths, pending, onRemove }: {
  paths: string[]; pending?: ReadonlyMap<string, string>; onRemove?: (path: string) => void
}) {
  const { status } = useApp()
  const changed = useTick('files')
  const selected = paths.filter(isImagePath)
  const published = selected.filter(path => !pending?.has(path))
  const key = JSON.stringify([status?.workspace, changed, published])
  const [snapshot, setSnapshot] = useState<{ key: string; images: ImageRef[]; error: string } | null>(null)
  useEffect(() => {
    let current = true
    if (published.length) {
      // A refused file keeps the other thumbnails; its message names it.
      api.previewImages(published).then((result) => {
        if (current) setSnapshot({ key, error: (result.errors || []).join('\n'),
          images: result.images.flatMap((image, index) => image ? [{ ...image, name: published[index] }] : []) })
      }, (reason: Error) => { if (current) setSnapshot({ key, images: [], error: reason.message }) })
    }
    return () => { current = false }
    // The key includes file changes and workspace, so reused names never show an old preview: it stands for
    // everything this effect reads.
  }, [key])
  if (!selected.length) return null
  const ready = snapshot?.key === key ? snapshot : null
  const urls = new Map(ready?.images.map(image => [image.name, api.imageUrl(image.sha256)]))
  pending?.forEach((id, name) => urls.set(name, api.pendingUploadUrl(id)))
  const previews = selected.flatMap(name => {
    const url = urls.get(name)
    return url ? [{ name, url }] : []
  })
  const missing = selected.filter(path => !urls.has(path))
  return <div className="pinned-images">
    {!!previews.length && <Thumbnails images={previews} onRemove={onRemove} />}
    {!!missing.length && <>
      <div className="attachments">{missing.map((path) => <span key={path} className="chip"><FileIcon size={14} /><span>{path}</span>{onRemove && <button type="button" className="chip-remove" aria-label={`Remove ${path}`} onClick={() => onRemove(path)}><CloseIcon size={13} /></button>}</span>)}</div>
      <p className="muted small">{ready?.error ? 'Image preview unavailable.' : 'Preparing image previews…'}</p>
    </>}
    {ready?.error && <div role="alert">{ready.error.split('\n').map((line) => <p key={line} className="error-note">{line}</p>)}</div>}
    <p className="muted small">Up to 8 PNG, JPEG or WebP images · 8 MiB each · 24 MiB combined.</p>
  </div>
}
