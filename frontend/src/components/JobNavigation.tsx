// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { href, type Route } from '../router'
import { useApp } from '../store'
import { BackIcon } from './Icons'

export function JobNavigation({ route }: { route: Route }) {
  const app = useApp()
  // About is laid out as a conversation (its title bar, its column): it needs no way back above it.
  if (!['prove', 'literature', 'referee', 'writeup', 'style', 'file'].includes(route.mode)) return null
  const origin = (route.id || route.mode === 'file') && route.from && (!app.chats || app.chats.some((chat) => chat.id === route.from))
    ? route.from : null
  return (
    <nav className="job-navigation" aria-label="Return to the conversations">
      <a className="btn btn-quiet back-link" href={href('free', origin)}>
        <BackIcon size={18} /> {origin ? 'Back to conversation' : 'Back to conversations'}
      </a>
    </nav>
  )
}
