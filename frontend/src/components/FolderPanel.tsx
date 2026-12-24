// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The files of the folder linked to the conversation, in its notebook (WorkPanel): the tree, a file by its name, and
// text in every file. Desktop app only: WorkPanel draws it when hasFolder() (folder.ts), which is false on the web.
// One panel in three forms (beside the open file, over the whole notebook, or as a menu), so that what is unfolded and
// what is searched stay when the form changes. It reads names one folder at a time. Its menus create, rename and send to
// the trash (FolderActions.tsx).

import { createContext, memo, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react'
import { FOLDER_LINKED, FOLDER_SAVED, folderAct, folderChanges, folderNames, folderText, listFolder, tellDrafts, type FolderChanges, type FolderListing, type FolderMatch, type FolderName, type FolderPage, type FolderState } from '../folder'
import { dropTrashed, hasDraft, linkedPath, moveDrafts, movedPath, textsIn, useUnsavedFiles } from '../fileDrafts'
import { notebookPages } from '../panels'
import { closeGoneTabs, linkedKey, moveTabs, openViewer, parse, type LineRange, type ViewerTarget } from '../router'
import { keysShown, useShortcuts } from '../shortcuts'
import { useTick } from '../store'
import { ItemMenu, NameField, type FolderAct } from './FolderActions'
import { ChevronIcon, CloseIcon, FileIcon, FolderIcon, MoreIcon, PlusIcon, SearchIcon } from './Icons'
import './FolderPanel.css'

/** Whether the open file's name opens the files as a menu, and what does it (ViewerHead). */
export type FilesMenu = { open: boolean; toggle: (button: HTMLElement) => void }
export const FilesMenu = createContext<FilesMenu | null>(null)
/** What the reader asked the panel for: a file by its name, a text in every file (`text`), or only to be shown. */
export type FilesAsked = { what: 'names' | 'text' | null; text?: string }

/** An answer is refused when a permission or the folder changes while it is prepared: ask twice before saying so. */
const twice = <T,>(ask: () => Promise<T>) => ask().catch(ask)
const names = new Intl.Collator(undefined, { numeric: true })
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
/** The folders a file is in, from the outermost. */
const parents = (path: string) => path.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'))

const MARKS: Partial<Record<FolderState, [string, string]>> = {
  modified: ['M', 'Modified since the last commit'], new: ['N', 'New since the last commit'],
  conflicted: ['!', 'Has a merge conflict'],
}
const LEFT_OUT: Record<string, string> = {
  ignored: 'files ignored by Git', binary: 'files that are not text', unreadable: 'items that could not be read',
  excluded: 'secrets, links, dependencies, build output and other repositories',
}
const leftOut = (kinds: string[]) => kinds.flatMap((kind) => LEFT_OUT[kind] ?? []).join('; ')

type RowProps = {
  id: string; name: string; title: string; folder?: boolean; open?: boolean; depth?: number; where?: string
  ignored?: boolean; state?: FolderState; on: boolean; reached: boolean; act: (id: string) => void
  unsaved?: boolean; more?: (id: string, button: HTMLElement) => void; menu?: boolean
}
const Row = memo(function Row({ id, name, title, folder, open, depth, where, ignored, state, on, reached, act, unsaved, more, menu }: RowProps) {
  const mark = state && MARKS[state], tree = depth !== undefined
  const row = <button type="button" data-row={id} tabIndex={reached ? 0 : -1} title={title} onClick={() => act(id)}
    className={'explorer-row' + (ignored ? ' explorer-row-ignored' : '') + (on ? ' explorer-row-on' : '')} style={{ '--depth': depth ?? 0 } as CSSProperties}
    {...tree ? { role: 'treeitem', 'aria-level': depth + 1, 'aria-selected': on, 'aria-expanded': folder ? !!open : undefined } : { 'aria-current': on || undefined }}>
    {tree && <span className={'explorer-row-fold' + (open ? ' explorer-row-open' : '')}>{folder && <ChevronIcon size={11} />}</span>}
    {folder ? <FolderIcon size={15} /> : <FileIcon size={15} />}
    <span className="explorer-row-name">{name}{where && <small> {where}</small>}</span>
    {ignored && <span className="sr-only">, ignored by Git</span>}
    {unsaved ? <><em className="explorer-unsaved" title="Unsaved changes" aria-hidden="true">●</em><span className="sr-only">, unsaved changes</span></>
      : mark && <><em className={'explorer-mark-' + state} title={mark[1]} aria-hidden="true">{mark[0]}</em><span className="sr-only">, {mark[1]}</span></>}
  </button>
  return !more ? row : <div role="none" className={'explorer-item' + (menu ? ' explorer-item-open' : '')} onContextMenu={(event) => { event.preventDefault(); more(id, event.currentTarget.querySelector<HTMLElement>('.explorer-dots')!) }}>
    {row}<button type="button" className="explorer-dots" tabIndex={reached ? 0 : -1} aria-label={'More for ' + name} title="More" aria-haspopup="menu" aria-expanded={!!menu}
      onClick={(event) => more(id, event.currentTarget)}><MoreIcon size={15} /></button></div>
})

type Found<T> = FolderPage<T> & { text: string; exact: boolean }
/** One search box: its answers, page after page. Another text drops whatever the last one still answers. `first`: open
 * the first result as soon as it is there. */
function useSearch<T>(make: () => ReturnType<typeof folderText> | ReturnType<typeof folderNames>, text: string, exact: boolean, open: (item: T, folder: string) => void) {
  const query = useMemo(make, [])
  const [found, setFound] = useState<Found<T> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [round, setRound] = useState(0)
  const waiting = useRef(false), paging = useRef(false)
  const opened = useEffectEvent(open)
  useEffect(() => {
    waiting.current = paging.current = false
    setError('')
    if (!text) { query.stop(); setFound(null); setBusy(false); return }
    setBusy(true)
    let mine = true
    const ask = () => query.ask(text, { matchCase: exact }) as Promise<FolderPage<T> | undefined>
    ask().catch((reason) => { if (mine) return ask(); throw reason }).then((page) => {
      if (!mine || !page) return
      setFound({ ...page, text, exact }); setBusy(false)
      if (waiting.current && page.items.length) opened(page.items[0], page.folder)
      waiting.current = false
    }, (reason: Error) => { if (mine) { setFound(null); setBusy(false); setError(reason.message) } })
    return () => { mine = false; query.stop() }
  }, [query, text, exact, round])
  const more = async () => {
    if (!found?.next || paging.current || busy) return
    paging.current = true; setBusy(true)
    try {
      const page = await found.next()
      if (!page) return  // another search took its place
      setFound({ ...page, text: found.text, exact: found.exact, items: [...found.items, ...page.items], skipped: [...found.skipped, ...page.skipped] })
      setBusy(false)
    } catch (reason) {
      setBusy(false); setError((reason as Error).message)
    } finally { paging.current = false }
  }
  const current = found?.text === text && found.exact === exact
  return { found, busy, error, more, again: () => setRound((n) => n + 1),
    first: () => { if (current && found.items.length) open(found.items[0], found.folder); else waiting.current = !current } }
}

/** What a search says under its results: how many, what it left out, and the way to the rest. */
function SearchEnd({ search: { found, busy, error, more, again }, none }: { search: ReturnType<typeof useSearch<any>>; none: string }) {
  const button = useRef<HTMLButtonElement>(null)
  const next = useEffectEvent(() => void more())
  // On screen, More presses itself: the rest comes as the reader scrolls to it.
  useEffect(() => {
    if (!button.current || error) return
    const seen = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) next() })
    seen.observe(button.current)
    return () => seen.disconnect()
  }, [found, error])
  const omitted = found ? leftOut(found.omitted) : ''
  return <>
    {error && <p className="explorer-note" role="alert">{error} <button type="button" className="link-btn" onClick={again}>Try again</button></p>}
    {!error && !busy && found && !found.next && !found.items.length && <p className="explorer-note">{none}</p>}
    {!error && found?.next && <button type="button" ref={button} className="explorer-more" disabled={busy} onClick={() => void more()}>{busy ? 'Searching…' : 'More'}</button>}
    {!!found?.skipped.length && <details className="explorer-note"><summary>{found.skipped.length === 1 ? 'One item was not searched' : `${found.skipped.length} items were not searched`}</summary>
      <ul>{found.skipped.map((item, i) => <li key={i}><strong>{item.path}</strong>: {item.note}</li>)}</ul></details>}
    {omitted && <p className="explorer-note">Left out: {omitted}.</p>}
  </>
}

/** The line around a match, from a little before it: the match itself has to be visible in a narrow column. */
function Match({ hit }: { hit: FolderMatch }) {
  const before = Array.from(hit.before.trimStart()), near = before.slice(-16).join('')
  return <code>{near.length < hit.before.trimStart().length && '…'}{near}<mark>{hit.match}</mark>{hit.after}{hit.clipped && '…'}</code>
}

type Root = { folder: string; name: string }
export function FolderPanel({ chat, form, asked, at, front, onClose }: {
  chat: string; form: 'column' | 'full' | 'menu' | null; asked: FilesAsked | null
  /** Where the menu opens. */
  at: { left: number; top: number } | null
  /** What the notebook shows: its row is marked when it is a file of this folder. */
  front?: ViewerTarget
  /** Close the menu; `focus`: give the keyboard back to what opened it. */
  onClose: (focus: boolean) => void
}) {
  const box = useRef<HTMLElement>(null), list = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null)
  const [tab, setTab] = useState<'names' | 'text'>('names')
  const [name, setName] = useState('')
  const [text, setText] = useState('')
  const [exact, setExact] = useState(false)
  const [root, setRoot] = useState<Root | null>(null)
  const [levels, setLevels] = useState<ReadonlyMap<string, FolderListing>>(new Map())
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [git, setGit] = useState<FolderChanges | null>(null)
  const [error, setError] = useState('')
  const [moved, setMoved] = useState('')
  const [reached, setReached] = useState('')
  const shown = form !== null
  // What the answers that come late read: the state of now, or nothing once the conversation is left.
  const now = useRef({ root, open, alive: true })
  now.current.root = root; now.current.open = open
  useEffect(() => { const held = now.current; held.alive = true; return () => { held.alive = false } }, [])

  /** Read one folder of the tree. A folder that stays closed says why in its place. */
  const loadLevel = (directory: string, folder: string) => twice(() => listFolder(directory, folder))
    .catch((reason: Error): FolderListing => ({ folder, folder_name: '', entries: [], omitted: [], path: directory, refused: 'unavailable', note: reason.message }))
    .then((level) => { if (now.current.alive && now.current.root?.folder === folder) setLevels((all) => new Map(all).set(directory, level)) })

  // Nothing announces a change on the disk. The unfolded folders and the state since the last commit are read again when
  // the reader comes back to the window or to this panel, and when the conversation moves on. One reading at a time.
  const running = useRef<'' | 'once' | 'again'>('')
  const unlinked = useRef<Root | null>(null)  // the folder shown before it was unlinked
  const refresh = useEffectEvent(async () => {
    if (!shown || document.visibilityState !== 'visible') return
    if (running.current) { running.current = 'again'; return }
    do {
      running.current = 'once'
      try {
        const top = await twice(() => listFolder())
        if (!now.current.alive) break
        const { folder } = top, last = now.current.root ?? unlinked.current, other = last !== null && last.folder !== folder
        if (other) {
          setOpen(new Set()); setGit(null); now.current.open = new Set()
          setMoved(`This conversation is now linked to “${top.folder_name}”.`)
        }
        now.current.root = { folder, name: top.folder_name }
        setRoot(now.current.root); setError('')
        setLevels((all) => new Map(other ? [] : all).set('', top))
        await Promise.all([...now.current.open].map((directory) => loadLevel(directory, folder)))
        const state = await twice(() => folderChanges(folder))
          .catch((reason: Error): FolderChanges => ({ folder, folder_name: '', git: 'unavailable', files: [], omitted: [], note: `The state since the last commit could not be read. ${reason.message}` }))
        if (now.current.alive && now.current.root?.folder === folder) setGit(state)
      } catch (reason) {
        // Unlinked, moved or not permitted any more: its old list would only mislead. What was unfolded is kept. With no
        // folder linked, nothing of the last one stays on screen, its search results included.
        if (now.current.alive) {
          setError((reason as Error).message); setLevels(new Map()); setGit(null)
          if ((reason as { unlinked?: boolean }).unlinked) {
            unlinked.current = now.current.root ?? unlinked.current; now.current.root = null
            setRoot(null); setMenu(null); setNaming(null); setOutcome(null); setMoved('')
          }
        }
      }
    } while (now.current.alive && (running.current as string) === 'again')
    running.current = ''
  })
  const moves = useTick(chat)
  useEffect(() => { if (shown) void refresh() }, [shown, moves])
  useEffect(() => {
    if (!shown) return
    const back = () => { void refresh() }
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', back)
    window.addEventListener(FOLDER_SAVED, back)
    // The app says that something changed in its card, not what: any answer tells whether another folder is linked.
    window.addEventListener('square-command-changed', tellDrafts)
    window.addEventListener(FOLDER_LINKED, back)
    return () => {
      window.removeEventListener('focus', back); window.removeEventListener(FOLDER_SAVED, back); document.removeEventListener('visibilitychange', back)
      window.removeEventListener('square-command-changed', tellDrafts); window.removeEventListener(FOLDER_LINKED, back)
    }
  }, [shown])

  /** `follow`: the keyboard goes to the file, so that Cmd+F looks in it. */
  const openFile = (path: string, folder: string, lines?: LineRange, follow = form === 'menu') => {
    const from = window.location.hash
    if (parse(from).id !== chat || !now.current.alive) return
    setMoved('')
    if (form === 'menu') onClose(false)
    openViewer({ kind: 'folder', path, folder, ...(lines && { lines }) })
    if (!follow) return
    const focus = () => requestAnimationFrame(() => document.getElementById('work-panel-content')?.focus({ preventScroll: true }))
    if (window.location.hash === from) focus()
    else window.addEventListener('hashchange', focus, { once: true })
  }
  const found = useSearch<FolderName>(folderNames, name.trim(), false, ({ path }, folder) => openFile(path, folder, undefined, true))
  const hits = useSearch<FolderMatch>(folderText, text, exact, (hit, folder) => openFile(hit.path, folder, { start: hit.line, end: hit.line }, true))
  const linkedNow = root?.folder, was = useRef(linkedNow)
  useEffect(() => {
    if (was.current && linkedNow !== was.current) { found.again(); hits.again() }  // they were the other folder's
    was.current = linkedNow
  }, [linkedNow])

  // Asked for by a shortcut, the button or the file's name.
  useLayoutEffect(() => {
    if (!asked || !shown) return
    if (asked.what) setTab(asked.what)
    if (asked.text) setText(asked.text)
  }, [asked, shown])
  useEffect(() => {
    if (!asked || !shown || !asked.what && form !== 'menu') return
    input.current?.focus({ preventScroll: true }); input.current?.select()
  }, [asked, shown])

  // The file in front is found in the tree: the folders around it unfold, once, when it comes in front.
  const frontPath = front?.kind === 'folder' && front.folder === linkedNow ? front.path : ''
  const revealing = useRef(false)
  useEffect(() => {
    if (!frontPath || !linkedNow || !shown) return
    revealing.current = true
    const missing = parents(frontPath).filter((directory) => !now.current.open.has(directory))
    if (!missing.length) return
    setOpen((all) => new Set([...all, ...missing]))
    for (const directory of missing) void loadLevel(directory, linkedNow)
  }, [frontPath, linkedNow, shown])
  useEffect(() => {
    if (!revealing.current) return
    const row = list.current?.querySelector('.explorer-row-on')
    if (row) { revealing.current = false; row.scrollIntoView({ block: 'nearest' }) }
  })

  const states = useMemo(() => new Map(git?.files.map(({ path, state }) => [path, state])), [git])
  const byName = tab === 'names' && !!name.trim()
  const tree: ReactNode[] = []
  const rows: string[] = []
  const act = useCallback((id: string) => press.current(id), [])
  const press = useRef<(id: string) => void>(() => {})
  press.current = (id) => {
    const folder = byName ? found.found?.folder : linkedNow
    if (!folder) return
    if (!id.endsWith('/')) { openFile(id, folder); return }
    const directory = id.slice(0, -1), next = new Set(open)
    if (!next.delete(directory)) { next.add(directory); void loadLevel(directory, folder) }
    setOpen(next)
  }
  // Creating, renaming, the trash. `id` is a row's: a folder's ends with '/', and '' is the linked folder.
  const [menu, setMenu] = useState<{ id: string; from: HTMLElement } | null>(null)
  const [naming, setNaming] = useState<{ act: FolderAct; id: string; error: string; busy: boolean } | null>(null)
  const [outcome, setOutcome] = useState<{ text: string; failed?: boolean } | null>(null)
  const openMore = useRef<(id: string, from: HTMLElement) => void>(() => {})
  openMore.current = (id, from) => { setNaming(null); setOutcome(null); setMenu(menu?.from === from ? null : { id, from }) }
  const more = useCallback((id: string, from: HTMLElement) => openMore.current(id, from), [])
  const focusRow = (id: string) => requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)?.focus())
  const plain = (id: string) => id.replace(/\/$/, '')
  /** What went wrong. Without an answer, only the list can tell. */
  const failure = (reason: unknown) => reason instanceof TypeError ? 'Square could not tell whether this was done. The list shows the folder as it is.' : (reason as Error).message
  const again = () => window.dispatchEvent(new Event(FOLDER_SAVED))  // this list, and the open files, are read again
  const chosen = (act: FolderAct) => {
    const { id } = menu!
    if (act === 'trash') { setMenu(null); void trash(plain(id)); return }
    setMenu(null); setNaming({ act, id, error: '', busy: false })
    if (act.startsWith('create') && id && !open.has(plain(id))) press.current(id)  // unfolded, to show the new item
  }
  /** Enter in the field: the bridge has just taken the name from it. Nothing may come before folderAct(). */
  const named = async () => {
    const doing = folderAct(), { act, id } = naming!, path = plain(id)
    setNaming({ act, id, error: '', busy: true })
    try {
      const got = await doing, to = got.to ?? got.path
      if (got.to !== undefined && got.to !== path) {  // even if this list has closed since
        moveDrafts(got.folder, path, got.to)
        const follow = (at: string) => movedPath(at, path, got.to!) ?? at
        now.current.open = new Set([...now.current.open].map(follow))
        setOpen(now.current.open)
        moveTabs({ folder: got.folder, from: path, to: got.to })
      }
      if (!now.current.alive) { again(); return }
      setNaming(null)
      again()
      setReached(to + (got.kind === 'tree' ? '/' : ''))
      if (act === 'create_file') openFile(to, got.folder, undefined, true)
      else focusRow(to + (got.kind === 'tree' ? '/' : ''))
    } catch (reason) {
      if (!now.current.alive) return
      if (reason instanceof TypeError) { setNaming(null); setOutcome({ text: failure(reason), failed: true }); again() }
      else setNaming({ act, id, error: failure(reason), busy: false })
    }
  }
  /** A file gone from the disk can still have unsaved text here: another item does not take its name, and its text. */
  const occupied = (typed: string) => {
    const { act, id } = naming!, path = plain(id)
    if (act !== 'rename' && act !== 'move') return false
    const to = act === 'move' ? typed : path.slice(0, path.lastIndexOf('/') + 1) + typed
    const kept = [...textsIn(linkedNow!, to).keys()].map(linkedPath).find((at) => movedPath(at, path, path) === undefined)
    if (kept) setNaming({ act, id, error: `“${kept}” is no longer in the folder, but has unsaved changes here. Close its tab first.`, busy: false })
    return !!kept
  }
  /** The native part asks the user, with the real path, then moves the item to the system trash. */
  const trash = async (path: string) => {
    const doing = folderAct(), folder = linkedNow!, before = textsIn(folder, path)
    try {
      const got = await doing
      if (!got.moved) return
      dropTrashed(got.drafts ?? [], before)
      const prefix = linkedKey(folder, '')
      closeGoneTabs(notebookPages(chat).filter((key) => key.startsWith(prefix) && movedPath(linkedPath(key), path, path) !== undefined && !hasDraft(key)))
      setOutcome({ text: `“${nameOf(path)}” is in the Trash.` })
    } catch (reason) { setOutcome({ text: failure(reason), failed: true }) }
    again()
  }
  const field = (depth: number, value: string) => <NameField key="naming" act={naming!.act} value={value} error={naming!.error} busy={naming!.busy} depth={depth}
    onEnter={(typed) => { if (typed === value) setNaming(null); else if (!occupied(typed)) void named() }}
    onCancel={(focus) => { setNaming(null); if (focus) { if (naming!.id) focusRow(naming!.id); else input.current?.focus() } }} />
  const creating = naming?.act.startsWith('create') ? plain(naming.id) : null
  const unsaved = useUnsavedFiles()
  const omitted = new Set<string>()
  const walk = (directory: string, depth: number) => {
    const level = levels.get(directory), say = (what: string) => tree.push(<p key={directory + '/?'} className="explorer-note" style={{ '--depth': depth } as CSSProperties}>{what}</p>)
    if (!level) { say('Loading…'); return }
    if (level.note) { say(level.note); return }
    if (creating === directory) tree.push(field(depth, ''))
    for (const kind of level.omitted) omitted.add(kind)
    if (!level.entries.length) say('This folder is empty.')
    const sorted = [...level.entries].sort((a, b) => Number(b.kind === 'tree') - Number(a.kind === 'tree') || names.compare(a.path, b.path))
    for (const { path, kind, ignored } of sorted) {
      const folder = kind === 'tree', id = folder ? path + '/' : path, unfolded = folder && open.has(path)
      if (naming?.id === id && creating === null) { tree.push(field(depth, naming.act === 'move' ? path : nameOf(path))); continue }
      rows.push(id)
      tree.push(<Row key={id} id={id} name={nameOf(path)} title={path} folder={folder} open={unfolded} depth={depth} state={states.get(id)}
        ignored={ignored || states.get(id) === 'ignored'} on={path === frontPath && !folder} reached={id === reached} act={act}
        unsaved={!folder && unsaved.includes(linkedKey(level.folder, path))} more={more} menu={menu?.id === id} />)
      if (unfolded) walk(path, depth + 1)
    }
  }
  if (tab === 'names' && !byName && !error) { if (levels.size) walk('', 0); else tree.push(<p key="?" className="explorer-note">Loading…</p>) }

  // Tab goes to one row, the last one reached or the first; the arrows go to the others.
  useLayoutEffect(() => {
    const all = list.current?.querySelectorAll<HTMLElement>('[data-row]')
    if (all?.length && !list.current!.querySelector('[data-row][tabindex="0"]')) setReached(all[0].dataset.row!)
  })
  const reach = (event: FocusEvent) => { const row = (event.target as HTMLElement).dataset.row; if (row !== undefined) setReached(row) }
  const keys = (event: KeyboardEvent) => {
    if ((event.target as Element).closest('.explorer-naming, .explorer-menu')) return
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
    const all = [...list.current?.querySelectorAll<HTMLElement>('[data-row]') ?? []], here = all.indexOf(document.activeElement as HTMLElement)
    const field = event.target === input.current, id = all[here]?.dataset.row ?? ''
    let to = -1
    if (event.key === 'Escape') {
      const typed = tab === 'names' ? name : text
      if (typed && (field || here >= 0)) { if (tab === 'names') setName(''); else setText(''); input.current?.focus() }
      else if (form === 'menu') onClose(true)
      else return
      event.preventDefault(); event.stopPropagation(); return
    }
    if (field && event.key === 'Enter') { event.preventDefault(); if (tab === 'text') hits.first(); else if (name.trim()) found.first(); return }
    if (event.key === 'ArrowDown' && (field || here >= 0)) to = Math.min(here + 1, all.length - 1)
    else if (here < 0) return
    else if (event.key === 'ArrowUp') { if (!here) { event.preventDefault(); input.current?.focus(); return } to = here - 1 }
    else if (event.key === 'Home') to = 0
    else if (event.key === 'End') to = all.length - 1
    else if (tab === 'names' && !byName && event.key === 'ArrowRight' && id.endsWith('/')) { if (open.has(id.slice(0, -1))) to = here + 1; else act(id) }
    else if (tab === 'names' && !byName && event.key === 'ArrowLeft') {
      if (id.endsWith('/') && open.has(id.slice(0, -1))) act(id)
      else to = rows.indexOf(folderOf(id.replace(/\/$/, '')) + '/')
    } else return
    event.preventDefault()
    all[to]?.focus()
  }

  // The menu closes on a click elsewhere, or when the keyboard leaves it.
  const close = useEffectEvent(onClose)
  const within = (target: Element) => box.current?.contains(target) || target.closest('[data-files-menu], .work-files-toggle')  // these toggle it
  useEffect(() => {
    if (form !== 'menu') return
    const away = (event: PointerEvent) => {
      const target = event.target as Element
      if (!within(target)) close(false)
    }
    document.addEventListener('pointerdown', away, true)
    return () => document.removeEventListener('pointerdown', away, true)
  }, [form])

  const shortcuts = useShortcuts(), hint = (keys: string) => keys && ` (${keysShown(keys)})`
  const value = tab === 'names' ? name : text, change = tab === 'names' ? setName : setText
  const label = tab === 'names' ? 'Find a file' : 'Search in all files'
  const count = (n: number, rest: boolean) => `${n}${rest ? '+' : ''} ${n === 1 && !rest ? 'result' : 'results'}`
  const active = tab === 'names' ? found : hits
  const said = !(tab === 'names' ? name.trim() : text) ? '' : active.busy && !active.found?.next ? 'Searching…' : active.found && !active.error ? count(active.found.items.length, !!active.found.next) : ''
  const choose = (next: 'names' | 'text') => { setTab(next); requestAnimationFrame(() => input.current?.focus()) }
  const gap = leftOut([...omitted])
  return <section ref={box} className={'explorer-panel' + (form ? ' explorer-panel-' + form : '')} hidden={!shown} aria-label={'Files of ' + (root?.name || 'the linked folder')}
    style={form === 'menu' && at ? { left: at.left, top: at.top } : undefined}
    onKeyDown={keys} onPointerEnter={() => void refresh()}
    onBlur={(event) => { if (form === 'menu' && event.relatedTarget && !within(event.relatedTarget as Element)) onClose(false) }}>
    <div className="explorer-tabs">
      <button type="button" aria-pressed={tab === 'names'} title={root?.name} onClick={() => setTab('names')}>Files</button>
      <button type="button" aria-pressed={tab === 'text'} className="explorer-loupe" aria-label="Search in all files" title={'Search in all files' + hint(shortcuts.searchFiles)} onClick={() => choose('text')}><SearchIcon size={16} /></button>
    </div>
    <div className="explorer-find" role="search">
      {/* First here, last on screen: Tab goes from the field to the list. */}
      {tab === 'names' && !byName && !error && linkedNow && <button type="button" className="explorer-plus" aria-label="New file or folder" title="New file or folder" aria-haspopup="menu" aria-expanded={menu?.id === ''}
        onClick={(event) => more('', event.currentTarget)}><PlusIcon size={16} /></button>}
      <input ref={input} type="text" value={value} spellCheck={false} autoComplete="off" autoCapitalize="off" aria-label={label} title={label + hint(tab === 'names' ? shortcuts.openFile : shortcuts.searchFiles)}
        placeholder={tab === 'names' && shortcuts.openFile ? `${label}  ${keysShown(shortcuts.openFile)}` : label} onChange={(event) => change(event.target.value)} />
      {value && <button type="button" className="icon-btn" aria-label="Clear" title="Clear" onClick={() => { change(''); input.current?.focus() }}><CloseIcon size={13} /></button>}
      {tab === 'text' && <button type="button" className="explorer-exact" aria-pressed={exact} aria-label="Match case" title="Match case" onClick={() => setExact(!exact)}>Aa</button>}
    </div>
    {menu && linkedNow && <ItemMenu key={menu.id} folder={linkedNow} path={plain(menu.id)} tree={!menu.id || menu.id.endsWith('/')} from={menu.from} onAct={chosen}
      onClose={(focus) => { setMenu(null); if (focus) menu.from.focus() }} />}
    {outcome && <p className={'explorer-note' + (outcome.failed ? ' explorer-refused' : '')} role={outcome.failed ? 'alert' : 'status'}>{outcome.text}</p>}
    {moved && <p className="explorer-note" role="status">{moved}</p>}
    <p className="explorer-count" role="status">{said}</p>
    <div ref={list} className={'explorer-list' + (active.busy && !active.found?.next ? ' explorer-list-old' : '')} onFocus={reach}>
      {error && !(tab === 'names' ? byName : text) && <p className="explorer-note" role="alert">{error} <button type="button" className="link-btn" onClick={() => void refresh()}>Try again</button></p>}
      {!!tree.length && <div role="tree" aria-label={'Files of ' + (root?.name || 'the linked folder')}>{tree}</div>}
      {byName && <>
        {found.found?.items.map(({ path }) => <Row key={path} id={path} name={nameOf(path)} where={folderOf(path)} title={path} state={states.get(path)} on={path === frontPath} reached={path === reached} act={act} />)}
        <SearchEnd search={found} none="No file with this name." />
      </>}
      {tab === 'text' && (text ? <>
        {hits.found?.items.map((hit, i, all) => {
          const id = `${hit.path}:${hit.line}:${hit.column}`
          return <div key={id}>
            {hit.path !== all[i - 1]?.path && <h3 title={hit.path}>{nameOf(hit.path)} <small>{folderOf(hit.path)}</small></h3>}
            <button type="button" className="explorer-hit" data-row={id} tabIndex={id === reached ? 0 : -1} title={`${hit.path}, line ${hit.line}`}
              onClick={() => openFile(hit.path, hits.found!.folder, { start: hit.line, end: hit.line })}><small>{hit.line}</small><Match hit={hit} /></button>
          </div>
        })}
        <SearchEnd search={hits} none="Nothing found." />
      </> : <p className="explorer-note">Type a word to search the text of every file.</p>)}
      {!!tree.length && !!levels.size && <>
        {git?.note && <p className="explorer-note">{git.note}</p>}
        {git?.omitted.some((kind) => kind !== 'excluded') && <p className="explorer-note">Git could not describe some files: they have no mark.</p>}
        {omitted.has('ignore_rules') && <p className="explorer-note">The .gitignore rules could not be read, so ignored files are not grey.</p>}
        {gap && <p className="explorer-note">Not shown: {gap}.</p>}
      </>}
    </div>
  </section>
}
