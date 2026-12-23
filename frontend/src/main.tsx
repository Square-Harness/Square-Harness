// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { Component, StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/atkinson-hyperlegible-next'
import '@fontsource-variable/atkinson-hyperlegible-next/wght-italic.css'
import './theme.css'
import './shell.css'
import './content.css'

const shared = /^\/s(?:\/|$)/.test(location.pathname)

class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    return this.state.failed ? <div className="sheet paper"><p role="alert">This page could not be displayed. {shared
      ? <a href={location.pathname}>Reload the shared conversation</a>
      : <><a href="#/free" onClick={() => this.setState({ failed: false })}>Open conversations</a> or reload the page.</>}</p></div> : this.props.children
  }
}

async function openPage() {
  if (shared) {
    const { SharedChat } = await import('./views/SharedChat')
    return <SharedChat />
  }
  const [{ App }, { applyTheme, readInk, readTheme, start }] = await Promise.all([import('./App'), import('./store')])
  // Applied, not saved: a browser where no theme was chosen keeps no choice, and so follows the default.
  applyTheme(readTheme(), readInk(), false)
  start()
  return <App />
}

const root = createRoot(document.getElementById('root')!)
openPage().then(page => root.render(<StrictMode><ErrorBoundary>{page}</ErrorBoundary></StrictMode>))
  .catch(() => root.render(<p role="alert">This page could not be loaded. <a href={location.href}>Reload the page</a>.</p>))
