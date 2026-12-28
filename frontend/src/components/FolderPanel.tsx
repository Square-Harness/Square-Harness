// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The files of the folder linked to the conversation, in its notebook (WorkPanel): the tree, a file by its name, and
// text in every file. Desktop app only: WorkPanel draws it when hasFolder() (folder.ts), which is false on the web.
// One panel in three forms (beside the open file, over the whole notebook, or as a menu), so that what is unfolded and
// what is searched stay when the form changes. It reads names one folder at a time. Its menus create, rename and send to
// the trash (FolderActions.tsx).

import { createContext, memo, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type PointerEvent as Press, type ReactNode } from 'react'
import { FOLDER_LINKED, FOLDER_SAVED, folderAct, folderChanges, folderNames, folderStamp, folderText, listFolder, tellDrafts, type FolderChanges, type FolderDone, type FolderListing, type FolderMatch, type FolderName, type FolderPage, type FolderState, type Stamp } from '../folder'
import { dropTrashed, hasDraft, linkedPath, moveDrafts, movedPath, textsIn, useUnsavedFiles } from '../fileDrafts'
import { notebookPages } from '../panels'
import { closeGoneTabs, linkedKey, moveTabs, openViewer, openWorkPanel, parse, type LineRange, type ViewerTarget } from '../router'
import { keysShown, useShortcuts } from '../shortcuts'
import { plural } from '../format'
import { useTick } from '../store'
import { showInEditor, useReview, type ReviewRow } from '../toReview'
import { ItemMenu, LinkButton, NameField, type FolderAct } from './FolderActions'
import { ChevronIcon, CloseIcon, FileIcon, FolderIcon, MoreIcon, PlusIcon, SearchIcon } from './Icons'
import { GitGraph } from './GitGraph'
import { GitPanel } from './GitPanel'
import { countOf, useGit } from '../git'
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
const plain = (id: string) => id.replace(/\/$/, '')
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
/** The folders a file is in, from the outermost. */
const parents = (path: string) => path.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'))

const MARKS: Partial<Record<FolderState, [string, string]>> = {
  modified: ['M', 'Modified since the last commit'], new: ['N', 'New since the last commit'],
  conflicted: ['!', 'Has a merge conflict'],
}
const LEFT_OUT: Record<string, string> = {
  ignored: 'files ignored by Git', binary: 'files that are not text', unreadable: 'items that could not be read',
  excluded: 'secrets, links, dependencies, build output and repositories that are not linked',
}
/** The tree shows dependencies, build output and other repositories; the searches do not look in them. */
const NOT_SHOWN = { ...LEFT_OUT, excluded: 'secrets and links' }
export const leftOut = (kinds: string[], what = LEFT_OUT) => kinds.flatMap((kind) => what[kind] ?? []).join('; ')

/** How often the tree looks at the disk while it is on screen, in ms: soon enough to follow another program beside
 * Square. A look reads metadata only, and one that takes long makes the next wait 20 times as long. */
const LOOK = 2000
/** A press that moves less than this, in px, is a click. command_bridge.js has the same. */
const DRAG = 5

type RowProps = {
  id: string; name: string; title: string; folder?: boolean; open?: boolean; depth?: number; where?: string
  ignored?: boolean; state?: FolderState; on: boolean; reached: boolean; act: (id: string) => void
  unsaved?: boolean; more?: (id: string, button: HTMLElement) => void; menu?: boolean
  generated?: boolean
  /** In a repository that is not linked. For the repository itself, `link` is the folder linked now. */
  apart?: boolean; link?: string; onFail?: (reason: unknown) => void
  /** New items go in this folder. */
  place?: boolean
  /** Changes of the Assistant are left to review in it. */
  review?: boolean
  /** What the bridge signs when this row is dragged, and when another is let go on it ('': refused there). */
  drag?: string; drop?: string; over?: boolean
}
const Row = memo(function Row({ id, name, title, folder, open, depth, where, ignored, state, on, reached, act, unsaved, more, menu, generated, apart, link, onFail, place, review, drag, drop, over }: RowProps) {
  const mark = state && MARKS[state], tree = depth !== undefined
  const row = <button type="button" data-row={id} tabIndex={reached ? 0 : -1} title={title} onClick={() => act(id)} data-square-drag={drag} data-square-drop={drop} aria-description={place ? 'New files and folders go here' : undefined}
    className={'explorer-row' + (ignored || generated || apart ? ' explorer-row-ignored' : '') + (on ? ' explorer-row-on' : '') + (place ? ' explorer-row-place' : '') + (over ? ' explorer-drop' : '')} style={{ '--depth': depth ?? 0 } as CSSProperties}
    {...tree ? { role: 'treeitem', 'aria-level': depth + 1, 'aria-selected': on, 'aria-expanded': folder ? !!open : undefined } : { 'aria-current': on || undefined }}>
    {tree && <span className={'explorer-row-fold' + (open ? ' explorer-row-open' : '')}>{folder && <ChevronIcon size={11} />}</span>}
    {folder ? <FolderIcon size={15} /> : <FileIcon size={15} />}
    <span className="explorer-row-name">{name}{where && <small> {where}</small>}{link && <small className="explorer-apart">Not linked</small>}</span>
    {(generated || ignored) && <span className="sr-only">{generated ? ', build output or dependencies' : ', ignored by Git'}</span>}
    {review && <><i className="explorer-to-review" title={folder ? 'Files to review in it' : 'Changes to review'} aria-hidden="true" /><span className="sr-only">, to review</span></>}
    {unsaved ? <><em className="explorer-unsaved" title="Unsaved changes" aria-hidden="true">●</em><span className="sr-only">, unsaved changes</span></>
      : mark && <><em className={'explorer-mark-' + state} title={mark[1]} aria-hidden="true">{mark[0]}</em><span className="sr-only">, {mark[1]}</span></>}
  </button>
  return !more ? row : <div role="none" className={'explorer-item' + (link ? ' explorer-item-apart' : '') + (menu ? ' explorer-item-open' : '')} onContextMenu={(event) => { event.preventDefault(); more(id, event.currentTarget.querySelector<HTMLElement>('.explorer-dots')!) }}>
    {row}{link && <LinkButton folder={link} path={plain(id)} tabIndex={reached ? 0 : -1} onFail={onFail} />}<button type="button" className="explorer-dots" tabIndex={reached ? 0 : -1} aria-label={'More for ' + name} title="More" aria-haspopup="menu" aria-expanded={!!menu}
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
const NONE: ReviewRow[] = []
export function FolderPanel({ chat, form, asked, at, front, onClose, onChanges, onGraph }: {
  chat: string; form: 'column' | 'full' | 'menu' | null; asked: FilesAsked | null
  /** Where the menu opens. */
  at: { left: number; top: number } | null
  /** What the notebook shows: its row is marked when it is a file of this folder. */
  front?: ViewerTarget
  /** Close the menu; `focus`: give the keyboard back to what opened it. */
  onClose: (focus: boolean) => void
  /** Changes is shown, which needs more room than names. */
  onChanges?: () => void
  /** The graph of the commits takes the whole notebook, or no longer does. */
  onGraph?: (large: boolean) => void
}) {
  const box = useRef<HTMLElement>(null), list = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null)
  const [picked, setTab] = useState<'names' | 'text' | 'changes'>('names')
  const [name, setName] = useState('')
  const [text, setText] = useState('')
  const [exact, setExact] = useState(false)
  const [root, setRoot] = useState<Root | null>(null)
  const tab = picked === 'changes' && !root ? 'names' : picked  // Git is about a linked folder
  const [levels, setLevels] = useState<ReadonlyMap<string, FolderListing>>(new Map())
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [git, setGit] = useState<FolderChanges | null>(null)
  const [error, setError] = useState('')
  const [unlinkedNow, setUnlinkedNow] = useState(false)  // no folder is linked, as opposed to one that cannot be read
  const [moved, setMoved] = useState('')
  /** The folder last clicked, or that of the file last clicked: `+` creates there. */
  const [chosenPlace, setPlace] = useState('')
  const [reached, setReached] = useState('')
  const shown = form !== null
  // What the answers that come late read: the state of now, or nothing once the conversation is left.
  const now = useRef({ root, open, alive: true })
  now.current.root = root; now.current.open = open
  useEffect(() => { const held = now.current; held.alive = true; return () => { held.alive = false } }, [])

  /** Read folders of the tree, and show them together: rows that come and go one folder after another would slip away from
   * under the mouse. A folder that stays closed says why in its place. */
  const loadLevels = async (directories: Iterable<string>, folder: string, top?: FolderListing) => {
    const read = await Promise.all([...directories].map((directory) => twice(() => listFolder(directory, folder))
    .catch((reason: Error): FolderListing => ({ folder, folder_name: '', entries: [], omitted: [], path: directory, refused: 'unavailable', note: reason.message }))
      .then((level) => [directory, level] as const)))
    if (!now.current.alive || now.current.root?.folder !== folder) return
    show(top ? [['', top], ...read] : read)
  }
  const show = (read: (readonly [string, FolderListing])[], other = false) => {
    for (const [directory, level] of read) keep(directory, level)
    setLevels((all) => new Map([...other ? [] : all, ...read]))
  }
  // What the disk looked like when each folder, and the state since the last commit, were read.
  const seen = useRef({ levels: new Map<string, Stamp>(), git: '' })
  const keep = (directory: string, level: FolderListing) => { if (level.stamp) seen.current.levels.set(directory, level.stamp); else seen.current.levels.delete(directory) }
  const loadState = async (folder: string) => {
    const state = await twice(() => folderChanges(folder))
      .catch((reason: Error): FolderChanges => ({ folder, folder_name: '', git: 'unavailable', files: [], omitted: [], note: `The state since the last commit could not be read. ${reason.message}` }))
    if (now.current.alive && now.current.root?.folder === folder) { seen.current.git = state.stamp ?? ''; setGit(state) }
  }

  // Nothing announces a change on the disk. The unfolded folders and the state since the last commit are read again when
  // the reader comes back to the window or to this panel, and when the conversation moves on. In between, the tree on
  // screen looks for a change (`look`) and reads again only what did. One reading at a time.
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
          setOpen(new Set()); setGit(null); setPlace(''); setMoving(null); now.current.open = new Set(); seen.current = { levels: new Map(), git: '' }
          setMoved(`This conversation is now linked to “${top.folder_name}”.`)
        }
        now.current.root = { folder, name: top.folder_name }
        setRoot(now.current.root); setError(''); setUnlinkedNow(false)
        if (other || !levels.size) show([['', top]], other)
        await loadLevels(now.current.open, folder, top)
        await loadState(folder)
      } catch (reason) {
        // Unlinked, moved or not permitted any more: its old list would only mislead. What was unfolded is kept. With no
        // folder linked, nothing of the last one stays on screen, its search results included.
        if (now.current.alive) {
          setError((reason as Error).message); setLevels(new Map()); setGit(null)
          setUnlinkedNow(!!(reason as { unlinked?: boolean }).unlinked)
          if ((reason as { unlinked?: boolean }).unlinked) {
            unlinked.current = now.current.root ?? unlinked.current; now.current.root = null
            setRoot(null); setMenu(null); setNaming(null); setMoving(null); setOutcome(null); setMoved('')
          }
        }
      }
    } while (now.current.alive && (running.current as string) === 'again')
    running.current = ''
  })
  const look = useEffectEvent(async () => {
    const { root, open } = now.current
    if (!root || running.current || held.current) return
    if (error) { await refresh(); return }  // it may be readable again
    running.current = 'once'
    let done = false
    try {
      const folders = ['', ...open], got = await folderStamp(folders, root.folder)
      if (now.current.root !== root) return
      const changed = (i: number, what: 0 | 1) => seen.current.levels.get(folders[i])?.[what] !== got.levels[i][what]
      const renamed = folders.filter((_, i) => changed(i, 0))
      if (renamed.length || got.git !== seen.current.git || folders.some((_, i) => changed(i, 1))) {
        folders.forEach((directory, i) => seen.current.levels.set(directory, got.levels[i]))
        await loadLevels(renamed, root.folder)
        await loadState(root.folder)
      }
      done = true
    } catch { /* read everything again: that says what is wrong */ } finally {
      const again = (running.current as string) === 'again'
      running.current = ''
      if (now.current.alive && (!done || again)) await refresh()
    }
  })
  const looking = shown && tab === 'names'
  useEffect(() => {
    if (!looking) return
    let timer = 0, turn = 0
    const start = () => {
      const mine = ++turn
      clearTimeout(timer)
      if (document.visibilityState !== 'visible') return
      const next = async () => {
        const from = performance.now()
        await look()
        if (mine === turn) timer = window.setTimeout(next, Math.max(LOOK, 20 * (performance.now() - from)))
      }
      timer = window.setTimeout(next, LOOK)
    }
    start()
    document.addEventListener('visibilitychange', start)
    return () => { turn++; clearTimeout(timer); document.removeEventListener('visibilitychange', start) }
  }, [looking])
  const moves = useTick(chat)
  useEffect(() => { if (shown) void refresh() }, [shown, moves])
  useEffect(() => {
    if (!shown) return
    const back = () => { void refresh() }
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', back)
    window.addEventListener(FOLDER_SAVED, back)
    // The app says that something changed in its card, not what: any answer tells whether another folder is linked.
    const changed = () => { tellDrafts(); if (!now.current.root) back() }
    window.addEventListener('square-command-changed', changed)
    window.addEventListener(FOLDER_LINKED, back)
    return () => {
      window.removeEventListener('focus', back); window.removeEventListener(FOLDER_SAVED, back); document.removeEventListener('visibilitychange', back)
      window.removeEventListener('square-command-changed', changed); window.removeEventListener(FOLDER_LINKED, back)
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
  /** A file found by its name: the tree comes back, with this file shown in it. */
  const openFound = (path: string, folder: string) => {
    setName('')
    if (path === frontPath) { revealing.current = true; unfold(parents(path), folder) }
    openFile(path, folder, undefined, true)
  }
  const found = useSearch<FolderName>(folderNames, name.trim(), false, ({ path }, folder) => openFound(path, folder))
  const hits = useSearch<FolderMatch>(folderText, text, exact, (hit, folder) => openFile(hit.path, folder, { start: hit.line, end: hit.line }, true))
  const linkedNow = root?.folder, was = useRef(linkedNow), lost = useRef(false)
  useEffect(() => {
    if (linkedNow !== was.current && (was.current || lost.current)) { found.again(); hits.again() }  // they were the other folder's
    lost.current = !linkedNow && !!(was.current || lost.current || unlinkedNow)
    was.current = linkedNow
  }, [linkedNow, unlinkedNow])

  // Asked for by a shortcut, the button or the file's name.
  const seeking = useRef(false), toField = () => { input.current?.focus({ preventScroll: true }); input.current?.select() }
  useLayoutEffect(() => {  // before a key can be typed: it goes to the field asked for
    if (!asked || !shown) return
    if (asked.what) setTab(asked.what)
    if (asked.text) setText(asked.text)
  }, [asked, shown])
  useEffect(() => {
    if (!asked || !shown || !asked.what && form !== 'menu') return
    if (tab !== 'changes') toField()
    else if (asked.what) seeking.current = true  // the field shows once the tab changed
    else box.current?.querySelector<HTMLElement>('.explorer-changes')?.focus({ preventScroll: true })
  }, [asked, shown])
  useEffect(() => { if (seeking.current && tab !== 'changes') { seeking.current = false; toField() } }, [tab])

  const unfold = (directories: string[], folder: string) => {
    const missing = directories.filter((directory) => !now.current.open.has(directory))
    if (!missing.length) return
    now.current.open = new Set([...now.current.open, ...missing])
    setOpen(now.current.open)
    void loadLevels(missing, folder)
  }
  // The file in front is found in the tree: the folders around it unfold, once, when it comes in front.
  const frontPath = front?.kind === 'folder' && front.folder === linkedNow ? front.path : ''
  const revealing = useRef(false)
  useEffect(() => {
    if (!frontPath || !linkedNow || !shown) return
    revealing.current = true
    unfold(parents(frontPath), linkedNow)
  }, [frontPath, linkedNow, shown])
  useEffect(() => {
    if (!revealing.current) return
    const row = list.current?.querySelector('.explorer-row-on')
    if (row) { revealing.current = false; row.scrollIntoView({ block: 'nearest' }) }
  })

  const states = useMemo(() => new Map(git?.files.map(({ path, state }) => [path, state])), [git])
  // What Git says of the folder (GitPanel): its count shows on the tab whatever the panel shows.
  const repository = useGit(linkedNow, shown)
  useEffect(() => { if (git && shown) void repository.repository?.load() }, [git])
  const changed = countOf(repository.shown?.status)
  const byName = tab === 'names' && !!name.trim()
  // What the Assistant changed in this folder and is left to review: the files, and the folders that hold them.
  const { list: reviewed } = useReview(chat), toReview = linkedNow && reviewed?.folder === linkedNow ? reviewed.files : NONE
  const marked = useMemo(() => new Set(toReview.flatMap(({ path }) => [path, ...parents(path).map((directory) => directory + '/')])), [toReview])
  const made = useMemo(() => new Set(toReview.filter(({ generated }) => generated).map(({ path }) => path)), [toReview])
  const tree: ReactNode[] = []
  const rows: string[] = []
  const act = useCallback((id: string) => press.current(id), [])
  const reviewOne = useCallback((path: string) => { showInEditor(chat, path) }, [chat])
  const press = useRef<(id: string) => void>(() => {})
  press.current = (id) => {
    const folder = byName ? found.found?.folder : linkedNow
    if (!folder) return
    if (!id.endsWith('/')) { if (byName) openFound(id, folder); else { setPlace(folderOf(id)); openFile(id, folder) } return }
    const directory = id.slice(0, -1), next = new Set(open)
    if (moving) { if (moving.busy) return; setMoving({ ...moving, into: directory, error: '' }) } else setPlace(directory)
    if (!next.delete(directory)) { next.add(directory); void loadLevels([directory], folder) }
    setOpen(next)
  }
  /** What the tree shows of a path, once its folder is read. */
  const entryOf = (path: string) => levels.get(folderOf(path))?.entries.find((entry) => entry.path === path)
  // The place chosen may have gone since, or be one where Square creates nothing: then the folder around it.
  let place = chosenPlace
  while (place) { const entry = entryOf(place); if (entry?.kind === 'tree' && !entry.generated) break; place = folderOf(place) }
  // Creating, renaming, moving, the trash. `id` is a row's: a folder's ends with '/', and '' is the linked folder.
  const [menu, setMenu] = useState<{ id: string; from: HTMLElement; plus?: boolean } | null>(null)
  const [naming, setNaming] = useState<{ act: FolderAct; id: string; error: string; busy: boolean } | null>(null)
  /** Move…: the tree shows the folders only, for one to be chosen (`into`). */
  const [moving, setMoving] = useState<{ id: string; into: string; error: string; busy: boolean } | null>(null)
  const [outcome, setOutcome] = useState<{ text: string; failed?: boolean } | null>(null)
  const openMore = useRef<(id: string, from: HTMLElement) => void>(() => {})
  openMore.current = (id, from) => { setNaming(null); setOutcome(null); setMenu(menu?.from === from ? null : { id, from, plus: !!from.closest('.explorer-plus') }) }
  const more = useCallback((id: string, from: HTMLElement) => openMore.current(id, from), [])
  const focusRow = (id: string) => requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)?.focus())
  /** What went wrong. Without an answer, only the list can tell. */
  const failure = (reason: unknown) => typeof reason === 'string' ? reason  // from the native part
    : reason instanceof TypeError ? 'Square could not tell whether this was done. The list shows the folder as it is.' : (reason as Error).message
  const again = () => window.dispatchEvent(new Event(FOLDER_SAVED))  // this list, and the open files, are read again
  const chosen = (act: FolderAct) => {
    const { id } = menu!
    setMenu(null)
    if (act === 'trash') { void trash(plain(id)); return }
    if (act === 'reveal') { folderAct().catch((reason) => setOutcome({ text: failure(reason), failed: true })); return }
    if (act === 'move') {
      const into = folderOf(plain(id))
      setMoving({ id, into, error: '', busy: false }); unfold([...parents(plain(id))], linkedNow!)
      return
    }
    setNaming({ act, id, error: '', busy: false })
    if (act.startsWith('create') && id) unfold([...parents(plain(id)), plain(id)], linkedNow!)  // to show the new item
  }
  /** An item has another path: its unsaved text, its tabs, and what is unfolded or chosen here, go with it. */
  const relocated = (got: FolderDone, path: string) => {
    const to = got.to
    if (to === undefined || to === path) return
    moveDrafts(got.folder, path, to)
    const follow = (at: string) => movedPath(at, path, to) ?? at
    now.current.open = new Set([...now.current.open].map(follow))
    setOpen(now.current.open); setPlace(follow)
    moveTabs({ folder: got.folder, from: path, to })
  }
  /** Whether an item can go in this folder: not where it is, nor in itself. */
  const movable = (id: string, into: string) => into !== folderOf(plain(id)) && movedPath(into, plain(id), '') === undefined
    && repositoryAt(into) === repositoryAt(folderOf(plain(id)))
  /** The repository a folder is in, or is: the innermost one that is not linked, '' for the linked folder's own. */
  const repositoryAt = (directory: string) => [...parents(directory + '/')].reverse().find((at) => entryOf(at)?.unlinked) ?? ''
  /** Called in the gesture itself, on the button or as the row is let go: the bridge took both paths from it. Nothing may
   * come before folderAct(). */
  const move = async (id: string, into: string) => {
    const path = plain(id), to = (into ? into + '/' : '') + nameOf(path), kept = textAt(path, to)
    const doing = kept ? null : folderAct(), said = (error: string) => {
      if (moving) setMoving({ ...moving, error, busy: false }); else setOutcome({ text: error, failed: true })
    }
    setOutcome(null)
    if (moving) setMoving({ ...moving, error: '', busy: true })
    if (!doing) { said(await whyNot(to, kept!)); return }
    try {
      const got = await doing
      relocated(got, path)
      if (!now.current.alive) { again(); return }
      setMoving(null)
      unfold([...parents(to)], got.folder)
      again()
      setOutcome({ text: `“${nameOf(path)}” is now in ${into || now.current.root?.name || 'the linked folder'}.` })
      setReached(to + (id.endsWith('/') ? '/' : ''))
      if (moving) focusRow(to + (id.endsWith('/') ? '/' : ''))
    } catch (reason) {
      if (!now.current.alive) return
      said(failure(reason))
      if (reason instanceof TypeError) { setMoving(null); setOutcome({ text: failure(reason), failed: true }); again() }
    }
  }
  /** Enter in the field: the bridge has just taken the name from it. Nothing may come before folderAct(). */
  const named = async () => {
    const doing = folderAct(), { act, id } = naming!, path = plain(id)
    setNaming({ act, id, error: '', busy: true })
    try {
      const got = await doing, to = got.to ?? got.path
      relocated(got, path)  // even if this list has closed since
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
  const textAt = (path: string, to: string) => [...textsIn(linkedNow!, to).keys()].map(linkedPath).find((at) => movedPath(at, path, path) === undefined)
  /** Why `to` is not free for another item, `kept` being the unsaved text there: only the disk tells. */
  const whyNot = async (to: string, kept: string) => {
    const same = (path: string) => path.normalize('NFD').toLowerCase()
    const level = await twice(() => listFolder(folderOf(to), linkedNow)).catch(() => null)
    const taken = level?.entries.find((entry) => same(entry.path) === same(to))
    return taken ? `“${nameOf(taken.path)}” already exists.`
      : `“${kept}” ${level && !level.refused ? 'is no longer in the folder, but has' : 'has'} unsaved changes here. Close its tab first.`
  }
  const occupied = (typed: string) => {
    const { act, id } = naming!, path = plain(id), to = path.slice(0, path.lastIndexOf('/') + 1) + typed
    const kept = act === 'rename' ? textAt(path, to) : undefined
    if (!kept) return false
    setNaming({ act, id, error: '', busy: true })
    void whyNot(to, kept).then((error) => setNaming((now) => now?.id === id && now.act === act ? { act, id, error, busy: false } : now))
    return true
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
  // A row dragged to a folder, with the mouse or a pen: a finger scrolls. Not the browser's own drag and drop, which the
  // desktop window keeps for files dropped from outside. The bridge sees the same press and release.
  const held = useRef<(() => void) | null>(null)
  const ghost = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<{ id: string; over: string | null } | null>(null)
  const drop = useEffectEvent((id: string, into: string) => void move(id, into))
  const canDrop = useEffectEvent((id: string, into: string) => movable(id, into))
  const linger = useEffectEvent((into: string) => { if (into && linkedNow) unfold([into], linkedNow) })
  const grab = (event: Press) => {
    const row = (event.target as Element).closest<HTMLElement>('[data-square-drag]'), id = row?.dataset.row
    if (!id || event.button || event.ctrlKey || event.pointerType === 'touch' || held.current || naming) return
    const { clientX, clientY, pointerId } = event, stop = new AbortController(), listen = { capture: true, signal: stop.signal }
    let live = false, over: string | null = null, open = 0, scroll = 0, y = clientY
    const end = () => { stop.abort(); clearTimeout(open); clearInterval(scroll); held.current = null; setDrag(null) }
    const far = (at: PointerEvent) => Math.hypot(at.clientX - clientX, at.clientY - clientY) >= DRAG
    const follow = (at: PointerEvent) => {
      if (at.pointerId !== pointerId) return
      if (!at.buttons) { end(); return }  // let go outside the window
      if (!live && !far(at)) return
      y = at.clientY
      const target = document.elementFromPoint(at.clientX, y)?.closest<HTMLElement>('[data-square-drop]')?.dataset.squareDrop
      const into = target ? linkedPath(target) : null, next = into !== null && canDrop(id, into) ? into : null
      if (!live) scroll = window.setInterval(() => {  // near an end of the list, it scrolls
        const box = list.current?.getBoundingClientRect()
        if (box) list.current!.scrollTop += y < box.top + 24 ? -12 : y > box.bottom - 24 ? 12 : 0
      }, 40)
      if (!live || next !== over) {
        setDrag({ id, over: next })
        clearTimeout(open)
        if (next) open = window.setTimeout(() => linger(next), 700)  // held over a folder, it unfolds
      }
      live = true; over = next
      requestAnimationFrame(() => { if (ghost.current) ghost.current.style.translate = `${at.clientX + 12}px ${at.clientY + 8}px` })
    }
    held.current = end
    window.addEventListener('pointermove', follow, listen)
    window.addEventListener('pointerup', (at) => {
      if (at.pointerId !== pointerId) return
      const into = over
      end()
      if (!live) return
      // Let go on the row it left, it is not a click.
      const click = (event: Event) => { event.preventDefault(); event.stopPropagation() }
      window.addEventListener('click', click, true)
      setTimeout(() => window.removeEventListener('click', click, true))
      if (into !== null && far(at)) drop(id, into)
    }, listen)
    window.addEventListener('keydown', (at) => { if (live && at.key === 'Escape') { at.preventDefault(); at.stopPropagation(); end() } }, listen)
    for (const name of ['pointercancel', 'blur', 'contextmenu']) window.addEventListener(name, (at) => { if (at.target === window || name !== 'blur') end() }, listen)
  }
  useEffect(() => () => held.current?.(), [])
  const field = (depth: number, value: string) => <NameField key="naming" act={naming!.act} value={value} error={naming!.error} busy={naming!.busy} depth={depth}
    onEnter={(typed) => { if (typed === value) setNaming(null); else if (!occupied(typed)) void named() }}
    onCancel={(focus) => { setNaming(null); if (focus) { if (naming!.id) focusRow(naming!.id); else input.current?.focus() } }} />
  const linkFailed = useCallback((reason: unknown) => setOutcome({ text: failure(reason), failed: true }), [])
  const creating = naming?.act.startsWith('create') ? plain(naming.id) : null
  const unsaved = useUnsavedFiles()
  const omitted = new Set<string>()
  const key = (path: string) => linkedKey(linkedNow ?? '', path)
  const walk = (directory: string, depth: number, closed = false, apart = false) => {
    const level = levels.get(directory), say = (what: string) => tree.push(<p key={directory + '/?'} className="explorer-note" data-square-drop={closed ? '' : key(directory)} style={{ '--depth': depth } as CSSProperties}>{what}</p>)
    if (!level) { say('Loading…'); return }
    if (level.note) { say(level.note); return }
    if (creating === directory) tree.push(field(depth, ''))
    for (const kind of level.omitted) omitted.add(kind)
    if (!level.entries.length && !moving) say('This folder is empty.')
    const sorted = [...level.entries].sort((a, b) => Number(b.kind === 'tree') - Number(a.kind === 'tree') || names.compare(a.path, b.path))
    for (const { path, kind, ignored, generated, unlinked } of sorted) {
      const folder = kind === 'tree', id = folder ? path + '/' : path, unfolded = folder && open.has(path)
      if (moving && (!folder || generated || id === moving.id)) continue
      if (naming?.id === id && creating === null) { tree.push(field(depth, nameOf(path))); continue }
      rows.push(id)
      tree.push(<Row key={id} id={id} name={nameOf(path)} title={path + (unlinked ? ', another repository, not linked' : '')} folder={folder} open={unfolded} depth={depth} state={apart || unlinked ? undefined : states.get(id)}
        ignored={ignored || states.get(id) === 'ignored'} on={moving ? path === moving.into : path === frontPath && !folder} reached={id === reached} act={act}
        generated={generated} apart={apart || unlinked} link={unlinked && !moving ? level.folder : undefined} onFail={linkFailed} place={!moving && folder && path === place} review={!moving && !unfolded && marked.has(id)} over={!!folder && drag?.over === path}
        drag={generated || unlinked || moving ? undefined : key(path)} drop={generated ? '' : key(folder ? path : directory)}
        unsaved={!folder && unsaved.includes(linkedKey(level.folder, path))} more={moving ? undefined : more} menu={menu?.id === id && !menu.plus} />)
      if (unfolded) walk(path, depth + 1, generated, apart || unlinked)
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
    if (tab === 'changes') { if (event.key === 'Escape' && form === 'menu') { event.preventDefault(); event.stopPropagation(); onClose(true) } return }
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
    const all = [...list.current?.querySelectorAll<HTMLElement>('[data-row]') ?? []], here = all.indexOf(document.activeElement as HTMLElement)
    const field = event.target === input.current, id = all[here]?.dataset.row ?? ''
    let to = -1
    if (event.key === 'Escape' && moving) { event.preventDefault(); event.stopPropagation(); stay(); return }
    if (event.key === 'Escape') {
      const typed = tab === 'names' ? name : text
      if (typed && (field || here >= 0)) { if (tab === 'names') setName(''); else setText(''); input.current?.focus() }
      else if (form === 'menu') onClose(true)
      else if (place && here >= 0) setPlace('')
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

  const movingId = moving?.id
  useLayoutEffect(() => {
    if (movingId) (list.current?.querySelector<HTMLElement>('.explorer-row-on') ?? list.current?.querySelector('button'))?.focus()
  }, [movingId])
  /** Move… given up. */
  const stay = () => { const { id } = moving!; setMoving(null); focusRow(id) }

  // The menu closes on a click elsewhere, or when the keyboard leaves it.
  const close = useEffectEvent(onClose)
  const within = (target: Element) => box.current?.contains(target) || target.closest('[data-files-menu], .work-files-toggle, .modal-scrim')  // these toggle it, or ask something for it
  useEffect(() => {
    if (form !== 'menu') return
    const away = (event: PointerEvent) => {
      const target = event.target as Element
      if (!within(target)) close(false)
    }
    document.addEventListener('pointerdown', away, true)
    return () => document.removeEventListener('pointerdown', away, true)
  }, [form])

  const leave = useCallback(() => close(false), [])
  const shortcuts = useShortcuts(), hint = (keys: string) => keys && ` (${keysShown(keys)})`
  const value = tab === 'names' ? name : text, change = tab === 'names' ? setName : setText
  const label = tab === 'names' ? 'Find a file' : 'Search in all files'
  const count = (n: number, rest: boolean) => `${n}${rest ? '+' : ''} ${n === 1 && !rest ? 'result' : 'results'}`
  const active = tab === 'names' ? found : hits
  const said = !(tab === 'names' ? name.trim() : text) ? '' : active.busy && !active.found?.next ? 'Searching…' : active.found && !active.error ? count(active.found.items.length, !!active.found.next) : ''
  const choose = (next: 'names' | 'text') => { setTab(next); requestAnimationFrame(() => input.current?.focus()) }
  const gap = leftOut([...omitted], NOT_SHOWN)
  const review = !!toReview.length && <button type="button" className="explorer-review" title="What the Assistant changed, to keep or undo"
    onClick={() => { if (form === 'menu') onClose(false); openWorkPanel('review') }}><i className="explorer-to-review" aria-hidden="true" />{plural(toReview.length, 'file')} to review<ChevronIcon size={11} /></button>
  return <section ref={box} className={'explorer-panel' + (form ? ' explorer-panel-' + form : '')} hidden={!shown} aria-label={'Files of ' + (root?.name || 'the linked folder')}
    style={form === 'menu' && at ? { left: at.left, top: at.top } : undefined}
    onKeyDown={keys} onPointerEnter={() => void refresh()}
    onBlur={(event) => { if (form === 'menu' && event.relatedTarget && !within(event.relatedTarget as Element)) onClose(false) }}>
    <div className="explorer-tabs">
      <button type="button" aria-pressed={tab === 'names'} title={root?.name} onClick={() => setTab('names')}>Files</button>
      {linkedNow && <button type="button" aria-pressed={tab === 'changes'} className="explorer-changes" aria-label={changed ? `Changes, ${changed} ${changed === 1 ? 'file' : 'files'}` : 'Changes'} title="What changed since the last commit"
        onClick={() => { setTab('changes'); onChanges?.() }}>Changes{changed > 0 && <span className="git-count">{changed}</span>}</button>}
      <button type="button" aria-pressed={tab === 'text'} className="explorer-loupe" aria-label="Search in all files" title={'Search in all files' + hint(shortcuts.searchFiles)} onClick={() => choose('text')}><SearchIcon size={16} /></button>
    </div>
    {tab === 'changes' && linkedNow && <GitPanel key={linkedNow} folder={linkedNow} shown={shown} review={review} marked={marked} made={made} open={frontPath} onReview={reviewOne}
      graph={form !== 'menu' && <GitGraph folder={linkedNow} shown={shown} onLarge={onGraph} />} onLeave={form === 'menu' ? leave : undefined} />}
    <div className="explorer-find" role="search" hidden={tab === 'changes'}>
      {/* First here, last on screen: Tab goes from the field to the list. */}
      {tab === 'names' && !byName && !error && linkedNow && !moving && <button type="button" className="explorer-plus" aria-label="New file or folder" title={'New file or folder in ' + (place || root!.name)} aria-haspopup="menu" aria-expanded={!!menu?.plus}
        aria-description={'In ' + (place || root!.name)} onClick={(event) => more(place && place + '/', event.currentTarget)}><PlusIcon size={16} /></button>}
      <input ref={input} type="text" value={value} spellCheck={false} autoComplete="off" autoCapitalize="off" aria-label={label} title={label + hint(tab === 'names' ? shortcuts.openFile : shortcuts.searchFiles)}
        placeholder={tab === 'names' && shortcuts.openFile ? `${label}  ${keysShown(shortcuts.openFile)}` : label} onChange={(event) => change(event.target.value)} />
      {value && <button type="button" className="icon-btn" aria-label="Clear" title="Clear" onClick={() => { change(''); input.current?.focus() }}><CloseIcon size={13} /></button>}
      {tab === 'text' && <button type="button" className="explorer-exact" aria-pressed={exact} aria-label="Match case" title="Match case" onClick={() => setExact(!exact)}>Aa</button>}
    </div>
    {menu && linkedNow && <ItemMenu key={menu.id + !!menu.plus} into={menu.plus ? plain(menu.id) || root!.name : undefined} fixed={entryOf(plain(menu.id))?.generated} apart={entryOf(plain(menu.id))?.unlinked} folder={linkedNow} path={plain(menu.id)} tree={!menu.id || menu.id.endsWith('/')} from={menu.from} onAct={chosen}
      onClose={(focus) => { setMenu(null); if (focus) menu.from.focus() }} />}
    {outcome && <p className={'explorer-note' + (outcome.failed ? ' explorer-refused' : '')} role={outcome.failed ? 'alert' : 'status'}>{outcome.text}</p>}
    {moved && <p className="explorer-note" role="status">{moved}</p>}
    <p className="explorer-count" role="status">{said}</p>
    {tab === 'names' && !byName && !moving && review}
    {moving && linkedNow && <div className="explorer-moving" role="group" aria-label={'Move ' + nameOf(plain(moving.id))}>
      <p>Move <strong>{nameOf(plain(moving.id))}</strong> to <strong>{moving.into || root!.name}</strong></p>
      {moving.error && <p className="explorer-refused" role="alert">{moving.error}</p>}
      <button type="button" className="btn btn-small" onClick={stay}>Cancel</button>
      <button type="button" className="btn btn-small btn-primary" disabled={moving.busy || !movable(moving.id, moving.into)} data-square-act="move" data-square-at={key(plain(moving.id))} data-square-into={moving.into}
        onClick={() => void move(moving.id, moving.into)}>Move here</button>
    </div>}
    {drag && <div ref={ghost} className="explorer-ghost" aria-hidden="true">{nameOf(plain(drag.id))}</div>}
    <div ref={list} hidden={tab === 'changes' && !!linkedNow} data-square-drop={linkedNow && key('')} onPointerDown={grab} onClick={(event) => { if (event.target === event.currentTarget || (event.target as Element).role === 'tree') setPlace('') }}
      className={'explorer-list' + (drag ? ' explorer-dragging' : '') + (active.busy && !active.found?.next ? ' explorer-list-old' : '')} onFocus={reach}>
      {unlinkedNow ? <p className="explorer-note" role="alert">{error} <button type="button" className="btn btn-small" data-square-link>Link a folder…</button></p>
        : error && !(tab === 'names' ? byName : text) && <p className="explorer-note" role="alert">{error} <button type="button" className="link-btn" onClick={() => void refresh()}>Try again</button></p>}
      {!!tree.length && !!levels.size && linkedNow && <button type="button" tabIndex={moving ? 0 : -1} data-square-drop={key('')} aria-pressed={moving ? !moving.into : !place} title={root!.name + ', the linked folder'}
        className={'explorer-root' + (moving ? moving.into ? '' : ' explorer-row-on' : place ? '' : ' explorer-row-place') + (drag?.over === '' ? ' explorer-drop' : '')}
        onClick={() => { if (!moving) setPlace(''); else if (!moving.busy) setMoving({ ...moving, into: '', error: '' }) }}>{root!.name}</button>}
      {!!tree.length && <div role="tree" aria-label={'Files of ' + (root?.name || 'the linked folder')}>{tree}</div>}
      {byName && !unlinkedNow && <>
        {found.found?.items.map(({ path }) => <Row key={path} id={path} name={nameOf(path)} where={folderOf(path)} title={path} state={states.get(path)} review={marked.has(path)} on={path === frontPath} reached={path === reached} act={act} />)}
        <SearchEnd search={found} none="No file with this name." />
      </>}
      {tab === 'text' && !unlinkedNow && (text ? <>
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
