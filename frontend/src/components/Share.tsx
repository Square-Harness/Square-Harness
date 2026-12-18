// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useState } from 'react'
import { api, ApiError, type ChatShare } from '../api'
import { CopyButton, ErrorNote, Modal } from './common'
import { ShareIcon } from './Icons'

export function ShareButton({ chatId }: { chatId: string }) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="share-open" onClick={() => setOpen(true)} aria-haspopup="dialog">
      <ShareIcon size={15} /> Share
    </button>
    {open && <ShareDialog chatId={chatId} onClose={() => setOpen(false)} />}
  </>
}

function ShareDialog({ chatId, onClose }: { chatId: string; onClose: () => void }) {
  const [share, setShare] = useState<ChatShare | null>(null)
  const [busy, setBusy] = useState<'publish' | 'revoke' | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [reload, setReload] = useState(0)
  useEffect(() => {
    let active = true
    api.chatShare(chatId).then((value) => { if (active) setShare(value) },
      (reason: Error) => { if (active) setError(reason.message) })
    return () => { active = false }
  }, [chatId, reload])

  async function change(action: 'publish' | 'revoke') {
    if (!share || busy || (action === 'revoke' && !share.url)) return
    setBusy(action)
    setError('')
    setNotice('')
    try {
      const next = action === 'revoke' && share.url
        ? await api.revokeChat(chatId, share.url)
        : await api.publishChat(chatId, share.url)
      setShare(next)
      setNotice(action === 'revoke' ? 'Link revoked.' : share.url ? 'Shared copy updated.' : 'Link created.')
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        setError('Sharing changed in another tab. Check the current link before trying again.')
        setShare(null)
        setReload((value) => value + 1)
      } else {
        setError((reason as Error).message)
      }
    } finally {
      setBusy(null)
    }
  }

  return <Modal title="Share this conversation" icon={<ShareIcon />} onClose={busy ? undefined : onClose}>
    <p>Anyone with the link can read this conversation, including quoted passages and the notebook,
      and download attachments and generated files without an account.</p>
    <p className="muted small">Later messages and file changes stay private until you update the shared copy.</p>
    {share?.url && <>
      <label className="field"><span className="field-label">Share link</span>
        <input className="text-input" readOnly value={share.url} onFocus={(event) => event.currentTarget.select()} />
      </label>
      <div className="share-link-tools">
        <CopyButton text={share.url} label="Copy link" />
        <a href={share.url} target="_blank" rel="noopener noreferrer">Open shared copy</a>
      </div>
      {share.shared_at && <p className="muted small">Last shared <time dateTime={share.shared_at}>{new Date(share.shared_at).toLocaleString()}</time>.</p>}
    </>}
    <ErrorNote>{error}</ErrorNote>
    <p role="status" className="small">{busy === 'revoke' ? 'Revoking link…' : busy === 'publish' ? 'Preparing shared copy…'
      : !share && !error ? 'Checking sharing…' : notice}</p>
    <div className="modal-actions">
      {share?.url && <button type="button" className="btn btn-delete action-start" disabled={!!busy} onClick={() => void change('revoke')}>Revoke link</button>}
      {!share && error && <button type="button" className="btn" onClick={() => { setError(''); setReload((value) => value + 1) }}>Retry</button>}
      <button type="button" className="btn btn-primary" disabled={!share || !!busy} onClick={() => void change('publish')}>
        {share?.url ? 'Update shared copy' : 'Create link'}
      </button>
    </div>
  </Modal>
}
