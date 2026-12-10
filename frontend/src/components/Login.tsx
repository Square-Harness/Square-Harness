// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, SessionExpired } from '../api'
import { clearDrafts } from '../drafts'
import { login, resumeSession } from '../store'
import { ErrorNote, Modal } from './common'
import { ExternalIcon, LockIcon } from './Icons'
import { BrandMark } from './Shell'

export function Login() {
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await login(token.trim())
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="login paper">
      <form className="login-card" onSubmit={submit}>
        <BrandMark size={56} />
        <h1>Connect this device</h1>
        <p>Open the address that <code>square-harness --gui</code> printed in your terminal, or paste the access token saved in <code>.mathagent/gui-token</code> inside your workspace.</p>
        <label className="field">
          <span className="field-label">Access token</span>
          <input type="password" autoComplete="off" spellCheck={false} value={token}
            onChange={(event) => setToken(event.target.value)} autoFocus />
        </label>
        <ErrorNote>{error}</ErrorNote>
        <button type="submit" className="btn btn-primary btn-block" disabled={busy || !token.trim()}>Connect</button>
      </form>
    </div>
  )
}

// Keep the original document mounted, including unsent feedback, files and editor state.
// A separate sign-in tab must not inherit its sessionStorage or retain an opener.
export function Reconnect({ email }: { email?: string }) {
  const [notice, setNotice] = useState('')
  const checking = useRef(false)
  async function check() {
    if (checking.current) return
    checking.current = true
    setNotice('Checking your session…')
    try {
      const account = await api.account()
      if (!account) {
        setNotice('Could not verify your account. Please check again.')
        return
      }
      if (!email || account.email !== email) {
        document.documentElement.style.visibility = 'hidden'
        clearDrafts()
        window.location.replace('/')
        return
      }
      resumeSession()
    } catch (error) {
      setNotice(error instanceof SessionExpired ? 'Finish signing in, then return to this tab.'
        : 'Could not verify your session. Check your connection and try again.')
    } finally {
      checking.current = false
    }
  }
  useEffect(() => {
    const focus = () => { void check() }
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  }, [email])
  return <Modal title="Your session has expired" icon={<LockIcon />}>
    <div className="session-reconnect">
      <p>Sign in{email ? ' with the same account' : ''} in the new tab. When Square Harness opens, return here.</p>
      <p className="muted">Check your conversation before sending again. Nothing will be resent automatically.</p>
      {notice && <p className="busy-note" role="status">{notice}</p>}
      <div className="modal-actions">
        <button type="button" className="btn" onClick={check}>Check again</button>
        <a className="btn btn-primary" href="/" target="_blank" rel="noopener noreferrer">Sign in again <ExternalIcon size={15} /></a>
      </div>
    </div>
  </Modal>
}
