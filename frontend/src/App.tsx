// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { Warmup } from './components/Warmup'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ApprovalDialog } from './components/Approval'
import { DropZone } from './components/DropZone'
import { FeedbackButton } from './components/Feedback'
import { ShareButton } from './components/Share'
import { Login, Reconnect } from './components/Login'
import { AgreeHost } from './components/Agree'
import { MemoryHost } from './components/Memory'
import { JobNavigation } from './components/JobNavigation'
import { PreferenceWarning } from './components/Memory'
import { BrandMark, SideSpine, Sidebar, TopBar, useHostedAccount } from './components/Shell'
import { MODES } from './modes'
import { chatViewKey } from './pageMotion'
import { setPanelHidden, usePanelHidden } from './panels'
import { useListCrowds, useListFolds } from './components/PanelResize'
import { fileTabKey, href, PAGE_MODES, useRoute, type Route } from './router'
import { setPageSection } from './panels'
import { dismissFolderNotice, getState, setProjectFilter, useApp } from './store'
import { CloseIcon } from './components/Icons'
import { AboutView } from './views/AboutView'
import { FileView, FilePanel } from './views/FileView'
import { ChatView } from './views/ChatView'
import { ProofNew } from './views/ProofNew'
import { ProofView } from './views/ProofView'
import { ResearchNew } from './views/ResearchNew'
import { ResearchView } from './views/ResearchView'
import { WriteupNew } from './views/WriteupNew'
import { WriteupView } from './views/WriteupView'
import { StyleNew, StyleView } from './views/Style'

function View({ route, actions, onMenu }: { route: Route; actions?: ReactNode; onMenu: () => void }) {
  if (route.mode === 'about') return <AboutView actions={actions} onMenu={onMenu} />
  if (route.mode === 'file') return <FileView key={fileTabKey(route)} target={route.viewer} />
  const info = MODES[route.mode]
  if (info.kind === 'proof') return route.id ? <ProofView key={route.id} id={route.id} tab={route.tab} /> : <ProofNew />
  if (info.kind === 'chat' || info.kind === 'free') {
    // Older critique and exploration chats open as they were; new ones start in Default.
    const mode = route.id ? (route.mode as 'critic' | 'explore' | 'free') : 'free'
    // The start page keeps its view when its first message turns it into a conversation (pageMotion.ts).
    return <ChatView key={chatViewKey(mode, route.id)} mode={mode} id={route.id} actions={actions} onMenu={onMenu} />
  }
  if (info.kind === 'writeup') return route.id ? <WriteupView key={route.id} id={route.id} tab={route.tab} /> : <WriteupNew />
  if (info.kind === 'style') return route.id ? <StyleView key={route.id} id={route.id} tab={route.tab} /> : <StyleNew />
  return route.id
    ? <ResearchView key={route.id} id={route.id} tab={route.tab} />
    : <ResearchNew key={route.mode} kind={route.mode as 'literature' | 'referee'} />
}

export function App() {
  const app = useApp()
  const route = useRoute()
  const account = useHostedAccount(app.auth === 'ok', app.status?.instance)
  const [drawer, setDrawer] = useState(false)
  const navigation = useRef<HTMLDivElement>(null)
  const hiddenByChoice = usePanelHidden('sidebar')
  // Between a phone's width and a wide window, an open notebook stands beside the conversation and the list folds to
  // its spine meanwhile (the reader's own choice to show or hide it is kept for later); the spine then opens it over
  // the page.
  const folds = useListFolds()
  const notebookOpen = ['free', 'critic', 'explore'].includes(route.mode) && !!route.id && !!(route.panel || route.viewer || route.result)
  // In a wide window it folds only while the conversation is too narrow, and it can be opened again where it was: it
  // then stays, until there has been room for both.
  const crowds = useListCrowds()
  const [reopened, setReopened] = useState(false)
  useEffect(() => { if (!crowds) setReopened(false) }, [crowds])
  const foldedForNotebook = notebookOpen && !hiddenByChoice && (folds || crowds && !reopened)
  const listHidden = hiddenByChoice || foldedForNotebook
  const feedbackChatId = ['free', 'critic', 'explore'].includes(route.mode) ? route.id
    : app.chats?.some((chat) => chat.id === route.from) ? route.from : null
  // Opening a project (its page is the new conversation's) closes the drawer too, and so does Back to a page of the
  // notebook: open over it, the drawer took the next tap for itself.
  useEffect(() => setDrawer(false), [route.mode, route.id, route.panel?.tab, route.panel?.selected, fileTabKey(route), app.projectFilter])
  // On a start page the address says which project's page it is (#/free?project=<id>), so that reloading, Back and
  // Forward keep it; the conversation list opens that project.
  useEffect(() => {
    if (route.mode !== 'free' || route.id) return
    const project = route.project || 'all'
    if (getState().projectFilter !== project) setProjectFilter(project)
  }, [route.mode, route.id, route.project])
  // A skill page opened from a conversation (#/prove/<id>?from=<chat>, as older links read) is a tab of that
  // conversation's notebook: open the conversation with the page in front. Without a conversation the page stands alone.
  const pageChat = route.id && route.from && (PAGE_MODES as readonly string[]).includes(route.mode) && !route.viewer
    ? app.chats?.find((chat) => chat.id === route.from) : undefined
  const awaitingChats = !!route.id && !!route.from && (PAGE_MODES as readonly string[]).includes(route.mode) && !route.viewer && app.chats === null
  useEffect(() => {
    if (!pageChat || !route.id) return
    const key = route.mode + ':' + route.id
    if (route.tab) setPageSection(key, route.tab)
    window.history.replaceState(null, '', href(pageChat.kind, pageChat.id, null, null, { tab: 'page', selected: key }))
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  }, [pageChat, route.mode, route.id, route.tab])
  useEffect(() => {
    if (!drawer) return
    const previous = document.activeElement as HTMLElement | null
    const controls = () => Array.from(navigation.current?.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), [tabindex="0"]') || [])
      .filter((element) => element.getClientRects().length > 0)
    controls()[0]?.focus()
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setDrawer(false) }
      if (event.key !== 'Tab') return
      const items = controls(), first = items[0], last = items[items.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
    document.addEventListener('keydown', keydown)
    return () => { document.removeEventListener('keydown', keydown); if (previous?.isConnected) previous.focus() }
  }, [drawer])
  if (app.auth === 'checking') {
    return <div className="splash paper"><BrandMark size={56} /></div>
  }
  if (app.auth === 'needed') return <Login />
  const reconnect = app.auth === 'expired' && <Reconnect email={account?.email} />
  if (reconnect && !app.status) return reconnect
  // A conversation (and About, laid out as one) carries Feedback (and Share) in its title bar; other pages keep them
  // in the top right corner.
  const conversation = ['free', 'critic', 'explore', 'about'].includes(route.mode)
  const actions = <>
    {account?.sharing_enabled && feedbackChatId && <ShareButton key={feedbackChatId} chatId={feedbackChatId} />}
    <FeedbackButton chatId={feedbackChatId} chatTitle={app.chats?.find((chat) => chat.id === feedbackChatId)?.title} />
  </>
  const openMenu = () => setDrawer(true)
  // The list put away in a wide window comes back in its place; anywhere else it opens over the page.
  const revealList = () => { if (hiddenByChoice && window.matchMedia('(min-width: 1200px)').matches) setPanelHidden('sidebar', false); else openMenu() }
  return (
    <div className={'app' + (listHidden ? ' list-hidden' : '')}>
      <button type="button" className="skip-link" onClick={() => {
        const box = document.querySelector<HTMLTextAreaElement>('.composer textarea')
        if (box) box.focus(); else document.querySelector<HTMLElement>('main')?.focus()
      }}>Skip to the message box</button>
      <div ref={navigation} className={'nav' + (drawer ? ' nav-open' : '')}
        role={drawer ? 'dialog' : undefined} aria-modal={drawer || undefined} aria-label={drawer ? 'Navigation' : undefined}>
        <Sidebar route={route} account={account} reveal={revealList} />
      </div>
      <Warmup />
      {listHidden && <SideSpine route={route} onOpen={!foldedForNotebook ? undefined : folds ? openMenu : () => setReopened(true)} inPlace={!(foldedForNotebook && folds)} />}
      {drawer && <div className="scrim" onClick={() => setDrawer(false)} />}
      <main className="main" tabIndex={-1}>
        {!conversation && <TopBar route={route} onMenu={openMenu} />}
        {!conversation && <div className="page-actions">{actions}</div>}
        {app.connection === 'reconnecting' && (
          <div className="connection" role="status">Reconnecting to the harness. Saved work is safe; live updates resume when it answers.</div>
        )}
        <PreferenceWarning />
        {app.folderNotice && (
          <div className="connection connection-notice" role="status">
            <span>Another tab opened the folder {app.folderNotice.split('/').filter(Boolean).pop() || app.folderNotice}. This tab now shows it too: conversations and jobs belong to the folder they started in.</span>
            <button type="button" className="icon-btn" aria-label="Dismiss" onClick={dismissFolderNotice}><CloseIcon size={14} /></button>
          </div>
        )}
        {!pageChat && !awaitingChats && <JobNavigation route={route} />}
        {pageChat || awaitingChats ? <div className="sheet paper" /> : route.id && ['prove', 'referee', 'literature', 'style', 'writeup'].includes(route.mode) ? (
          <div className="job-source-workspace">
            <View route={route} onMenu={openMenu} />
            {route.viewer && <FilePanel key={fileTabKey(route)} target={route.viewer} />}
          </div>
        ) : <View route={route} actions={actions} onMenu={openMenu} />}
      </main>
      <ApprovalDialog />
      <DropZone />
      <MemoryHost />
      <AgreeHost />
      {reconnect}
    </div>
  )
}
