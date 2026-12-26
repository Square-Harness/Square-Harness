// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useRef, useState } from 'react'
import { api, type FileUpload } from '../api'
import { beginUpload, dropTarget, useUploadsPending } from '../drop'
import { useApp } from '../store'
import { displayPath } from '../format'
import { isImagePath } from './ImageAttachments'
import { modalOpen } from './common'
import { NameDialogHost, uploadAsking } from './NameDialog'

type Toast = { id: number; text: string; error?: boolean }

/** Drag files anywhere over the work pane: they are saved in the workspace (a message's, once it is sent). */
export function DropZone() {
  const { status, projects } = useApp()
  const [over, setOver] = useState(false)
  const [toasts, setToasts] = useState<Toast[]>([])
  const depth = useRef(0)
  const counter = useRef(0)
  const input = useRef<HTMLInputElement>(null)
  const imageSupport = useRef(false)
  imageSupport.current = status?.image_support === true
  const uploading = useUploadsPending()

  useEffect(() => {
    const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types || []).includes('Files')
    // A file dropped while a dialog is open is never for the page behind it. A dialog that takes files handles the
    // drop itself before it gets here (Feedback, Import memory).
    const dialogOpen = (event: DragEvent) => {
      if (!modalOpen()) return false
      depth.current = 0; setOver(false)
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'
      return true
    }
    const toast = (text: string, error = false, time = error ? 7000 : 4000) => {
      const id = ++counter.current
      setToasts((items) => [...items, { id, text, error }])
      window.setTimeout(() => setToasts((items) => items.filter((item) => item.id !== id)), time)
    }
    const enter = (event: DragEvent) => {
      if (!hasFiles(event)) return
      if (dialogOpen(event)) return
      event.preventDefault()
      depth.current += 1
      setOver(true)
    }
    const leave = (event: DragEvent) => {
      if (!hasFiles(event)) return
      depth.current = Math.max(0, depth.current - 1)
      if (!depth.current) setOver(false)
    }
    const overHandler = (event: DragEvent) => {
      if (!hasFiles(event)) return
      if (dialogOpen(event)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    }
    const upload = async (files: File[], target = dropTarget()) => {
      if (!files.length) return
      const finish = beginUpload(target)
      const attach = target?.handler
      const saved: FileUpload[] = []
      try {
        for (const file of files) {
          try {
            if ((isImagePath(file.name) || file.type.startsWith('image/')) && !imageSupport.current) throw new Error('This model cannot read images. Use a vision-capable model or attach text instead.')
            const { files: results, left_out } = await uploadAsking(file, target?.project_id, !!target?.staged)
            if (target?.staged && results.some((result) => !result.upload_id)) throw new Error('The server did not return a draft attachment.')
            // A ZIP is opened by the server: its images meet the model's limits here, as a dropped image does above.
            const unread = target?.staged && !imageSupport.current ? results.filter((result) => result.image) : []
            api.discardUploads(unread.map((result) => result.upload_id!))
            const kept = results.filter((result) => !unread.includes(result))
            saved.push(...kept)
            const [result] = kept
            const original = target?.project_id ? `projects/${target.project_id}/${file.name}` : file.name
            const verb = target?.staged ? 'Attached' : 'Added'
            const missing = [left_out, unread.length ? `${unread.map((item) => displayPath(item.path)).join(', ')} (this model cannot read images)` : ''].filter(Boolean).join('; ')
            toast((kept.length !== 1 ? `${verb} ${kept.length} files from ${file.name}`
              : result.path === original ? `${verb} ${displayPath(result.path)}` : `${verb} ${file.name} as ${displayPath(result.path)}`)
              + (kept.length === 1 && result.note ? `. ${result.note}` : '') + (missing ? `. Left out: ${missing}` : ''), !kept.length, missing ? 12000 : undefined)
          } catch (reason) {
            toast(`${file.name}: ${(reason as Error).message}`, true)
          }
        }
        // Navigation during an upload must not attach old files to the new composer.
        if (saved.length && target === dropTarget()) attach?.(saved.map(item => item.path), saved)
        else if (target?.staged) api.discardUploads(saved.flatMap(item => item.upload_id ? [item.upload_id] : []))  // its message box is gone: nothing will send them
      } finally { finish() }
    }
    const drop = (event: DragEvent) => {
      if (!hasFiles(event)) return
      if (dialogOpen(event)) return
      event.preventDefault(); depth.current = 0; setOver(false)
      // A dropped folder arrives as an unreadable file entry: say so instead of failing on it.
      const items = Array.from(event.dataTransfer?.items || [])
      const folders = new Set(items.flatMap((item) => {
        const entry = item.kind === 'file' ? item.webkitGetAsEntry?.() : null
        return entry?.isDirectory ? [entry.name] : []
      }))
      for (const name of folders) toast(`${name}: folders cannot be dropped. Drop the files inside it, or a ZIP of it.`, true)
      void upload(Array.from(event.dataTransfer?.files || []).filter((file) => !folders.has(file.name)))
    }
    const paste = (event: ClipboardEvent) => {
      if (event.defaultPrevented || !dropTarget() || (event.target instanceof Element && event.target.closest('[role="dialog"]'))) return
      const files = Array.from(event.clipboardData?.files || []).filter((file) => file.type.startsWith('image/'))
      if (!files.length) return
      event.preventDefault(); void upload(files)
    }
    let pickerTarget: ReturnType<typeof dropTarget> | undefined
    const choose = (event: Event) => {
      if (!input.current) return
      pickerTarget = dropTarget()
      // No filter by default: a filter lists extensions only, so it would grey out a Makefile or a Dockerfile that
      // an upload accepts. The server checks each file and says why it refuses one (upload).
      input.current.accept = event instanceof CustomEvent && typeof event.detail === 'string' ? event.detail : ''
      input.current.click()
    }
    const selected = () => {
      const files = Array.from(input.current?.files || [])
      if (input.current) input.current.value = ''
      void upload(files, pickerTarget)
      pickerTarget = undefined
    }
    window.addEventListener('dragenter', enter)
    window.addEventListener('dragleave', leave)
    window.addEventListener('dragover', overHandler)
    window.addEventListener('drop', drop)
    window.addEventListener('paste', paste)
    window.addEventListener('square-attach-files', choose)
    const picker = input.current
    picker?.addEventListener('change', selected)
    return () => {
      window.removeEventListener('dragenter', enter)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('dragover', overHandler)
      window.removeEventListener('drop', drop)
      window.removeEventListener('paste', paste)
      window.removeEventListener('square-attach-files', choose)
      picker?.removeEventListener('change', selected)
    }
  }, [])

  const folder = status?.workspace.split('/').filter(Boolean).pop() || 'the workspace'
  const target = dropTarget()
  const project = projects?.find((item) => item.id === target?.project_id)
  return (
    <>
      <input ref={input} type="file" multiple hidden aria-label="Attach files or images" />
      <NameDialogHost />
      {over && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-card">
            <p className="drop-title">{target?.staged ? 'Drop to attach' : `Drop to add to ${folder}`}</p>
            <p className="drop-hint">{target?.staged ? `Saved in ${folder} when you send the message` : target ? target.label : 'Files are saved in the folder; nothing is replaced.'}{project ? ` · ${project.name}` : ''}</p>
            <p className="drop-types">UTF-8 text and source code · LaTeX and source archives · Markdown · JSON · Jupyter · PDF · DOCX · XLSX · ZIP{status?.image_support ? ' · PNG JPEG WebP' : ''}</p>
          </div>
        </div>
      )}
      <div className="toasts" role="status">
        {uploading > 0 && <p className="toast">Uploading attachments…</p>}
        {toasts.map((item) => <p key={item.id} className={'toast' + (item.error ? ' toast-error' : '')}>{item.text}</p>)}
      </div>
    </>
  )
}
