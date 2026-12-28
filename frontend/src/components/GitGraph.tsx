// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The commits and branches of the linked folder, to read: a section under the lists of Changes (GitPanel), or over the
// whole notebook. A commit opens in a tab of the notebook (ResultPanel), or beside the large graph. Desktop app only.
// Folded, it reads nothing. Names and messages may come from anyone: they are shown as plain text, with their hidden
// characters written out (gitGraph.ts), never as Markdown.

import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { FOLDER_SAVED, folderCommit, folderCommitFile, folderGraph, folderRefs, leaveGraph, placeNow, type FolderCommit, type GraphFacts } from '../folder'
import { ago, plural } from '../format'
import { GraphLayout, plainName, plainText, type GitCommit, type GitRef, type GraphRow } from '../gitGraph'
import { commitId, isCommit, openAlone, parseCommit, useGit } from '../git'
import { closeFile, useRouteValue } from '../router'
import { ViewerHead, ViewerPanel } from '../views/FileView'
import { DiffView } from './Changes'
import { BackIcon, ChevronIcon, ExpandIcon, RestoreIcon } from './Icons'
import './GitGraph.css'

/** How often it looks for a branch that moved, in ms, as the tree of the files does (FolderPanel): one that takes
 * long makes the next wait 20 times as long. */
const LOOK = 2000
const COLOURS = 5
/** The width of a column, and the least when there are many. */
const LANE = 13, LEAST = 4
const colour = (lane: number) => `var(--graph-${lane % COLOURS})`
const twice = <T,>(ask: () => Promise<T>) => ask().catch(ask)
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const short = (id: string) => id.slice(0, 7)
/** A date that a calendar holds, or undefined. */
const dated = (time: number | null) => time !== null && !Number.isNaN(new Date(time * 1000).getTime()) ? time : undefined
const when = (time: number | null) => { const at = dated(time); return at === undefined ? '' : ago(new Date(at * 1000).toISOString()) }
const exactly = (time: number | null) => { const at = dated(time); return at === undefined ? 'unknown date' : new Date(at * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) }

type History = { layout: GraphLayout; facts?: GraphFacts; note: string; refs: string; cursor: string | null }

/** The history as it is read: from the top, then on as the reader scrolls, and again from the top when a branch moves. */
function useHistory(folder: string, active: boolean, needed: RefObject<number>) {
  const [history, setHistory] = useState<History | null>(null)
  const [error, setError] = useState('')
  const [, drawn] = useState(0)
  const now = useRef<History | null>(null), turn = useRef(0), busy = useRef(false)

  /** Read from the top as far as the reader had gone, then show it in one go: what is on screen stays until then. */
  const start = async () => {
    const mine = ++turn.current
    busy.current = true
    let next: History | null = null
    try {
      do {
        const page = await twice(() => folderGraph(next?.cursor ?? undefined, folder))
        if (mine !== turn.current) return
        if (page.state === 'moved') { next = null; await pause(LOOK / 4); if (mine !== turn.current) return; continue }
        next ??= { layout: new GraphLayout(), note: page.note, refs: page.refs, cursor: null, facts: page.head === undefined ? undefined : page as GraphFacts }
        next.layout.add(page.commits)
        next.cursor = page.next_cursor
        if (page.note) next.note = page.note
      } while (!next || next.cursor && next.layout.commits.length < Math.max(1, needed.current))
      now.current = next; setHistory(next); setError('')
    } catch (reason) {
      if (mine === turn.current) setError((reason as Error).message)
    } finally { if (mine === turn.current) busy.current = false }
  }
  const more = async () => {
    const at = now.current
    if (!at?.cursor || busy.current) return
    const mine = turn.current
    busy.current = true
    let moved = false
    try {
      const page = await folderGraph(at.cursor, folder)
      if (mine !== turn.current) return
      if (page.state === 'moved') moved = true
      else if (page.state !== 'ready') { at.cursor = null; at.note = page.note }  // what was read is right; the rest cannot be
      else { at.layout.add(page.commits); at.cursor = page.next_cursor }
      drawn((n) => n + 1)
    } catch { moved = true  // a page is served once: only the top can be asked for again
    } finally { if (mine === turn.current) busy.current = false }
    if (moved && mine === turn.current) await start()
  }
  /** Gives how long the look itself took, in ms: a branch that moved is read again without making the next look wait. */
  const look = async () => {
    const from = performance.now(), took = () => performance.now() - from
    if (busy.current) return 0
    if (error || !now.current) { await start(); return took() }
    const mine = turn.current
    const got = await folderRefs(folder).catch(() => null)  // refused once: seen next time
    const spent = took()
    if (got && mine === turn.current && !busy.current && got.refs !== now.current.refs) await start()
    return spent
  }
  const begin = useEffectEvent(start), watch = useEffectEvent(look)
  useEffect(() => {
    if (!active) return
    now.current = null; setHistory(null); setError('')
    void begin()
    let timer = 0, over = false
    const next = async () => {
      const spent = document.visibilityState === 'visible' ? await watch() : 0
      if (!over) timer = window.setTimeout(next, Math.max(LOOK, 20 * spent))
    }
    timer = window.setTimeout(next, LOOK)
    const saved = () => void watch()  // a commit made here shows at once
    window.addEventListener(FOLDER_SAVED, saved)
    return () => { over = true; window.removeEventListener(FOLDER_SAVED, saved); clearTimeout(timer); turn.current++; busy.current = false; leaveGraph() }
  }, [active, folder])
  return { history, error, again: () => void start(), more, turn }
}

/** Rows of one height in a scrolling box: only those on screen, and a few around, are in the page. */
function Rows({ box, count, height, children, onRange }: {
  box: RefObject<HTMLElement | null>; count: number; height: number; children: (first: number, last: number) => ReactNode; onRange?: (last: number) => void
}) {
  const top = useRef<HTMLDivElement>(null)
  const [[first, last], setRange] = useState([0, 0])
  const measure = useEffectEvent(() => {
    if (!box.current || !top.current) return
    const from = box.current.getBoundingClientRect().top - top.current.getBoundingClientRect().top
    const first = Math.max(0, Math.min(count, Math.floor(from / height)) - 8), last = Math.max(0, Math.min(count, Math.ceil((from + box.current.clientHeight) / height) + 8))
    setRange((now) => now[0] === first && now[1] === last ? now : [first, last])
    onRange?.(last)
  })
  useLayoutEffect(() => measure(), [count, height])
  useEffect(() => {
    const element = box.current!, seen = () => measure(), size = new ResizeObserver(seen)
    seen()  // the box is known from here on: no empty frame
    element.addEventListener('scroll', seen, { passive: true }); size.observe(element)
    return () => { element.removeEventListener('scroll', seen); size.disconnect() }
  }, [box])
  return <div ref={top} className="graph-rows" role="presentation" style={{ height: count * height, position: 'relative' }}>
    <div className="graph-rows" role="presentation" style={{ position: 'absolute', insetInline: 0, top: first * height }}>{children(first, Math.min(last, count))}</div>
  </div>
}

/** The lines and the point of one commit. `room`: the most width they take; a point further is drawn at its edge. */
function Lines({ row, height, lane, width, head, merge }: { row: GraphRow; height: number; lane: number; width: number; head: boolean; merge: boolean }) {
  const x = (i: number) => i * lane + 9, half = height / 2, at = Math.min(x(row.col), width - 7), tint = colour(row.col)
  const line = (from: number, to: number, y: number, key: string, shade: number) => <path key={key} stroke={colour(shade)}
    d={from === to ? `M${from} ${y}v${half}` : `M${from} ${y}C${from} ${y + half / 2} ${to} ${y + half / 2} ${to} ${y + half}`} />
  return <svg width={width} height={height} fill="none" strokeWidth="2" aria-hidden="true">
    {row.above.map(([from, to]) => line(x(from), to === row.col ? at : x(to), 0, `a${from}`, from))}
    {row.below.map(([from, to], i) => line(from === row.col ? at : x(from), to === row.col ? at : x(to), half, `b${i}`, to))}
    {head ? <><circle cx={at} cy={half} r="5.5" fill="var(--paper-2)" stroke={tint} /><circle cx={at} cy={half} r="2.2" fill={tint} /></>
      : merge ? <circle cx={at} cy={half} r="3.6" fill="var(--paper-2)" stroke={tint} /> : <circle cx={at} cy={half} r="4" fill={tint} />}
  </svg>
}

type Label = { name: string; kind: GitRef['kind'] | 'head'; title: string }
const KINDS = { branch: 'Branch', remote: 'Remote branch, as last fetched', tag: 'Tag', head: 'Current branch' }
/** The names on a commit: where the user is comes first, then branches, remotes and tags. */
type Here = Pick<GraphFacts, 'head' | 'branch' | 'detached'>
function labels(refs: GitRef[], id: string, facts?: Here): Label[] {
  const here = facts?.head === id, order = ['branch', 'remote', 'tag']
  const current = (ref: GitRef) => here && !facts.detached && ref.kind === 'branch' && ref.name === facts.branch
  const rest = refs.filter((ref) => !current(ref)).sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
    .map(({ name, kind }): Label => ({ name: plainName(name), kind, title: `${KINDS[kind]}: ${plainName(name)}` }))
  if (!here) return rest
  const name = facts.detached ? 'HEAD (detached)' : plainName(facts.branch)
  return [{ name, kind: 'head', title: facts.detached ? 'You are on this commit, not on a branch' : `${KINDS.head}: ${name}` }, ...rest]
}
const Labels = ({ all, most = all.length }: { all: Label[]; most?: number }) => !all.length ? null : <span className="graph-refs">
  {all.slice(0, most).map(({ name, kind, title }) => <i key={kind + name} className={'graph-ref-' + kind} title={title}>{name}</i>)}
  {all.length > most && <i className="graph-ref-more" title={all.slice(most).map((label) => label.title).join('\n')}>+{all.length - most}</i>}
</span>

/** Where the list is: its first row on screen, kept when it is read again or changes form. */
type Place = { id: string; index: number; offset: number; active: string }

function Commits({ history, wide, selected, place, needed, onOpen, onMore, onHead, focus }: {
  history: History; wide: boolean; selected?: string; place: RefObject<Place>; needed: RefObject<number>
  onOpen: (id: string) => void; onMore: () => void
  /** Whether the current commit is in sight. */
  onHead: (seen: boolean) => void
  /** Give the keyboard to the list when it appears. */
  focus: boolean
}) {
  const box = useRef<HTMLDivElement>(null), height = wide ? 32 : 28
  const { layout, facts, cursor } = history, { commits } = layout
  const [active, setActive] = useState(place.current.active)
  const [room, setRoom] = useState(0)
  const reached = layout.at.has(active) ? active : commits[0]?.id ?? ''
  useLayoutEffect(() => {
    const size = new ResizeObserver(() => setRoom(box.current?.clientWidth ?? 0))
    size.observe(box.current!); setRoom(box.current!.clientWidth)
    if (focus) box.current!.focus({ preventScroll: true })
    return () => size.disconnect()
  }, [])
  // Read again, or in another form: the same commit stays under the eye. At the very top, the new ones show.
  useLayoutEffect(() => {
    const { id, index, offset } = place.current
    box.current!.scrollTop = index || offset ? ((layout.at.get(id) ?? index) * height) + offset : 0
  }, [layout, height])
  const at = facts?.head ? layout.at.get(facts.head) : undefined
  const sight = () => {
    const view = box.current!
    onHead(at !== undefined && at * height >= view.scrollTop - height / 2 && (at + 1) * height <= view.scrollTop + view.clientHeight + height / 2)
  }
  useLayoutEffect(() => {
    const size = new ResizeObserver(sight)
    size.observe(box.current!); sight()
    return () => size.disconnect()
  }, [at, height])
  const scrolled = () => {
    sight()
    const top = box.current!.scrollTop, index = Math.floor(top / height)
    place.current = { ...place.current, id: commits[index]?.id ?? '', index, offset: top - index * height }
  }
  const go = (index: number) => {
    const at = Math.max(0, Math.min(commits.length - 1, index)), top = at * height, view = box.current!
    if (!commits[at]) return
    setActive(commits[at].id); place.current.active = commits[at].id
    if (top < view.scrollTop) view.scrollTop = top
    else if (top + height > view.scrollTop + view.clientHeight) view.scrollTop = top + height - view.clientHeight
  }
  const keys = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return
    const at = layout.at.get(reached) ?? 0, page = Math.max(1, Math.floor(box.current!.clientHeight / height) - 1)
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, PageDown: at + page, PageUp: at - page, Home: 0, End: commits.length - 1 }[event.key]
    if (to !== undefined) go(to)
    else if ((event.key === 'Enter' || event.key === ' ') && reached) onOpen(reached)
    else return
    event.preventDefault(); event.stopPropagation()
  }
  const range = (last: number) => { needed.current = last; if (cursor && last > commits.length - 100) onMore() }
  // Many branches in a narrow column: the lines come closer, then stop at an edge, and the words keep their place.
  const most = Math.max(60, room * .4), lane = Math.max(LEAST, Math.min(LANE, (most - 14) / Math.max(1, layout.lanes)))
  const width = Math.min(most, layout.lanes * lane + 6)
  const row = (commit: GitCommit, line: GraphRow, index: number) => {
    const names = labels(commit.refs, commit.id, facts), head = facts?.head === commit.id, subject = plainText(commit.subject) || '(no message)', author = plainName(commit.author)
    return <div key={commit.id} id={'git-' + commit.id} role="option" aria-selected={commit.id === selected} aria-posinset={index + 1} aria-setsize={cursor ? -1 : commits.length}
      aria-label={[subject, ...names.map((name) => name.title), author, when(commit.time), short(commit.id)].filter(Boolean).join(', ')} data-commit={commit.id}
      className={'graph-commit' + (head ? ' graph-commit-head' : '') + (commit.id === selected ? ' graph-commit-on' : '') + (commit.id === reached ? ' graph-commit-reached' : '')} style={{ height }}
      title={[subject, `${short(commit.id)} · ${author} · ${exactly(commit.time)}`, ...names.map((name) => name.title)].join('\n')}
      onClick={() => { setActive(commit.id); place.current.active = commit.id; onOpen(commit.id) }}>
      <Lines row={line} height={height} lane={lane} width={width} head={head} merge={commit.parents.length > 1} />
      <span className="graph-subject">{subject}</span>
      <Labels all={names} most={wide ? 3 : 1} />
      {wide && <><small className="graph-author">{author}</small><small className="graph-when">{when(commit.time)}</small><small className="graph-id">{short(commit.id)}</small></>}
    </div>
  }
  return <div ref={box} className="graph-commits" role="listbox" tabIndex={0} aria-label="Commits, newest first" aria-activedescendant={reached && 'git-' + reached} onKeyDown={keys} onScroll={scrolled}>
    <Rows box={box} count={commits.length} height={height} onRange={range}>{(first, last) => layout.rows(first, last).map((line, i) => row(commits[first + i], line, first + i))}</Rows>
    {history.note ? <p className="graph-note" role="status">{history.note}</p> : cursor ? <p className="graph-note">Loading older commits…</p>
      : facts?.shallow && <p className="graph-note">Older commits were not downloaded to this computer.</p>}
  </div>
}

const LETTERS = { added: ['A', 'Added'], modified: ['M', 'Modified'], deleted: ['D', 'Deleted'] } as const

/** One commit: its whole message, who wrote it and when, and the files it changed. */
function Detail({ id, folder, facts, onFile, onCommit, box }: {
  id: string; folder: string; facts?: Here; onFile: (path: string) => void; onCommit: (id: string) => void; box: RefObject<HTMLDivElement | null>
}) {
  const [found, setFound] = useState<FolderCommit | null>(null)
  const [error, setError] = useState('')
  const [round, setRound] = useState(0)
  useEffect(() => {
    let mine = true
    setFound(null); setError('')
    twice(() => folderCommit(id, folder)).then((commit) => { if (mine) setFound(commit) }, (reason: Error) => { if (mine) setError(reason.message) })
    return () => { mine = false }
  }, [id, folder, round])
  if (error) return <p className="graph-note" role="alert">{error} <button type="button" className="link-btn" onClick={() => setRound((n) => n + 1)}>Try again</button></p>
  if (!found) return <p className="graph-note">Loading…</p>
  const [subject, ...body] = plainText(found.message, true).split('\n'), { files } = found
  const other = found.committer !== found.author || found.committer_email !== found.email
  return <>
    <h3 className="graph-title">{subject || '(no message)'}</h3>
    <Labels all={labels(found.refs, found.id, facts)} />
    {body.join('\n').trim() && <pre className="graph-message">{body.join('\n').replace(/^\n+/, '')}</pre>}
    <dl className="graph-facts">
      <dt>Author</dt><dd>{plainName(found.author)} <small>{plainName(found.email)}</small></dd>
      <dt>Date</dt><dd>{exactly(found.time)}</dd>
      {other && <><dt>Committer</dt><dd>{plainName(found.committer)} <small>{exactly(found.committed)}</small></dd></>}
      <dt>Commit</dt><dd><code>{found.id}</code></dd>
      {!!found.parents.length && <><dt>{found.parents.length === 1 ? 'Parent' : 'Parents'}</dt>
        <dd>{found.parents.map((parent) => <button key={parent} type="button" className="link-btn" title={'Open commit ' + parent} onClick={() => onCommit(parent)}><code>{short(parent)}</code></button>)}</dd></>}
    </dl>
    {found.note ? <p className="graph-note">{found.note}</p> : <h4 className="graph-count">{files.length || !found.hidden ? plural(files.length, 'file') + ' changed' : 'Files changed'}
      {found.parents.length > 1 && <small>, compared with the first parent</small>}</h4>}
    <Rows box={box} count={files.length} height={28}>{(first, last) => files.slice(first, last).map(({ path, state, kind }) => {
      const name = path.slice(path.lastIndexOf('/') + 1), folder = path.slice(0, Math.max(0, path.length - name.length - 1)), [letter, word] = LETTERS[state]
      return <button key={path} type="button" className={'graph-file graph-file-' + state} disabled={kind !== 'file'} title={`${plainName(path)}, ${word.toLowerCase()}${kind === 'file' ? '' : kind === 'link' ? ', a link' : ', a submodule'}`} onClick={() => onFile(path)}>
        <span>{plainName(name)}</span><small>{plainName(folder)}</small><em aria-hidden="true">{letter}</em><span className="sr-only">, {word}</span></button>
    })}</Rows>
    {!!found.hidden && <p className="graph-note">Not shown: {plural(found.hidden, 'file')} that Square keeps closed, such as secrets.</p>}
  </>
}

function Change({ id, path, folder }: { id: string; path: string; folder: string }) {
  const [found, setFound] = useState<Awaited<ReturnType<typeof folderCommitFile>> | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let mine = true
    setFound(null); setError('')
    twice(() => folderCommitFile(id, path, folder)).then((file) => { if (mine) setFound(file) }, (reason: Error) => { if (mine) setError(reason.message) })
    return () => { mine = false }
  }, [id, path, folder])
  return <>
    <h3 className="graph-title">{plainName(path)}</h3>
    {error ? <p className="graph-note" role="alert">{error}</p> : !found ? <p className="graph-note">Loading…</p> : 'refused' in found ? <p className="graph-note">{found.note}</p>
      : !found.rows.some((row) => row.type === 'add' || row.type === 'del') ? <p className="graph-note">Its text did not change: only its permissions or its line breaks did.</p>
        : <div className="graph-diff"><DiffView rows={found.rows} path={path} />{found.truncated && <p className="graph-note">The comparison stops here: it is too long to show in full.</p>}</div>}
  </>
}

/** What is read of a commit, or of one file it changed. */
function Reading({ id, file, folder, facts, onFile, onCommit }: {
  id: string; file: string; folder: string; facts?: Here; onFile: (path: string) => void; onCommit: (id: string) => void
}) {
  const pane = useRef<HTMLDivElement>(null)
  useEffect(() => { pane.current?.focus({ preventScroll: true }); pane.current?.scrollTo(0, 0) }, [id, file])
  return <div ref={pane} className="graph-detail-body" tabIndex={-1} role="region" aria-label={file ? 'What the commit changed in ' + plainName(file) : 'Commit ' + short(id)}>
    {file ? <Change id={id} path={file} folder={folder} /> : <Detail id={id} folder={folder} facts={facts} box={pane} onCommit={onCommit} onFile={onFile} />}
  </div>
}

/** A commit in a tab of the notebook. */
export function GitCommitPanel({ id }: { id: string }) {
  const asked = parseCommit(id), { folder } = placeNow(asked.folder, ''), [file, setFile] = useState('')
  const repo = useGit(folder, false).shown?.status?.repo
  return <ViewerPanel label={'Commit ' + short(asked.commit)}>
    <ViewerHead name={'Commit ' + short(asked.commit)} title={asked.commit} onClose={closeFile} meta={file ? plainName(file) : 'Read only'}
      tools={file && <button type="button" className="btn btn-small" onClick={() => setFile('')}><BackIcon size={13} /> Back to the commit</button>} />
    <div className="file-view graph-detail graph-page" onKeyDown={(event) => { if (event.key === 'Escape' && file) { event.preventDefault(); event.stopPropagation(); setFile('') } }}>
      <Reading id={asked.commit} file={file} folder={folder} facts={repo ? { ...repo, branch: repo.branch ?? '' } : undefined} onFile={setFile} onCommit={(commit) => openAlone(commitId(folder, commit))} />
    </div>
  </ViewerPanel>
}

/** Folded by the reader, it stays so. */
let folded = false
export function GitGraph({ folder, shown, onLarge }: {
  /** It takes the whole notebook, or no longer does: the notebook then gives it more room than a list of names. */
  onLarge?: (large: boolean) => void
  folder: string
  /** Whether the panel is on screen. */
  shown: boolean
}) {
  const result = useRouteValue((route) => route.result), front = isCommit(result) ? parseCommit(result) : null
  const [open, setOpen] = useState(!folded)
  const [large, setLarge] = useState(false)
  const [commit, setCommit] = useState('')
  const [file, setFile] = useState('')
  const [seeking, setSeeking] = useState(false)
  const section = useRef<HTMLElement>(null), enlarge = useRef<HTMLButtonElement>(null)
  const needed = useRef(0), place = useRef<Place>({ id: '', index: 0, offset: 0, active: '' }), keyboard = useRef(false)
  const { history, error, again, more, turn } = useHistory(folder, open && shown, needed)
  const facts = history?.facts, wide = large
  useEffect(() => {  // another folder: nothing of the last one stays
    setCommit(''); setFile(''); needed.current = 0; place.current = { id: '', index: 0, offset: 0, active: '' }
  }, [folder])
  useEffect(() => { if (!shown) setLarge(false) }, [shown])
  useEffect(() => { if (!large) { setCommit(''); setFile('') } }, [large])
  const covers = large && open && shown
  useEffect(() => {
    if (!covers) return
    onLarge?.(true)
    return () => onLarge?.(false)
  }, [covers, onLarge])
  useEffect(() => {  // a tab or a file opened meanwhile would stay hidden behind it
    if (!large) return
    const leave = () => setLarge(false)
    window.addEventListener('hashchange', leave)
    return () => window.removeEventListener('hashchange', leave)
  }, [large])

  const choose = (id: string) => { if (large) { setCommit(id); setFile('') } else openAlone(commitId(folder, id)) }
  const focusList = () => requestAnimationFrame(() => host()?.querySelector<HTMLElement>('.graph-commits')?.focus({ preventScroll: true }))
  const host = () => section.current?.closest('.work-panel-row') ?? section.current
  const back = () => { if (file) setFile(''); else { keyboard.current = true; setCommit(''); focusList() } }
  const resize = (to: boolean) => { keyboard.current = true; setLarge(to); if (!to) requestAnimationFrame(() => enlarge.current?.focus()) }
  const escape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !large) return
    event.preventDefault(); event.stopPropagation()
    if (commit) back(); else resize(false)
  }
  /** To the commit the user is on, reading older ones until it is there. */
  const goHead = async () => {
    const head = facts?.head, mine = turn.current
    if (!head || !history || seeking) return
    setSeeking(true)
    try {
      while (!history.layout.at.has(head) && history.cursor && mine === turn.current) { await more(); await pause(0) }
      const index = history.layout.at.get(head)
      if (index === undefined || mine !== turn.current) return
      place.current = { id: head, index: Math.max(0, index - 3), offset: 0, active: head }
      place.current.id = history.layout.commits[place.current.index].id
      keyboard.current = true
      setMoves((n) => n + 1)  // the list is drawn again, at its new place
    } finally { setSeeking(false) }
  }
  const [moves, setMoves] = useState(0)
  const [seen, setSeen] = useState(true)
  const upstream = facts?.upstream, branch = facts && (facts.detached ? 'HEAD (detached)' : plainName(facts.branch))
  const ahead = upstream && !upstream.gone && [upstream.ahead && `↑${upstream.ahead}`, upstream.behind && `↓${upstream.behind}`].filter(Boolean).join(' ')
  const compared = upstream && (upstream.gone ? `${plainName(upstream.name)} is gone from the last known state of the remote`
    : `${plural(upstream.ahead, 'commit')} ahead and ${upstream.behind} behind ${plainName(upstream.name)}, as last fetched`)
  const tools = open && !!history?.layout.commits.length && <>
    {facts?.head && !seen && <button type="button" className="icon-btn graph-here" disabled={seeking} aria-label="Go to the current commit" title="Go to the current commit" onClick={() => void goHead()}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="12" cy="12" r="3.5" /><path d="M12 3v5.5M12 15.5V21M3 12h5.5M15.5 12H21" /></svg></button>}
    <button type="button" ref={large ? undefined : enlarge} className="icon-btn" aria-label={large ? 'Back to Changes' : 'Open the graph large'} title={large ? 'Back to Changes' : 'Open the graph large'} onClick={() => resize(!large)}>
      {large ? <RestoreIcon size={15} /> : <ExpandIcon size={15} />}</button>
  </>
  const where = open && branch && <small className="graph-where" title={[branch, compared].filter(Boolean).join('\n')}><span>{branch}</span>{ahead && <b> {ahead}</b>}{compared && <span className="sr-only">, {compared}</span>}</small>
  const list = history && <Commits key={'c' + moves} history={history} wide={wide} selected={wide ? commit : front?.folder === folder ? front.commit : ''} place={place} needed={needed} onHead={setSeen} focus={keyboard.current} onOpen={choose} onMore={() => void more()} />
  const detail = large && commit && history && <div className="graph-detail">
    <div className="graph-detail-bar"><button type="button" className="link-btn" onClick={back}><BackIcon size={13} /> {file ? 'Back to the commit' : 'Close'}</button></div>
    <Reading id={commit} file={file} folder={folder} facts={facts} onCommit={choose} onFile={setFile} />
  </div>
  const body = <div className="graph-body">
    {error && <p className="graph-note" role="alert">{error} <button type="button" className="link-btn" onClick={again}>Try again</button></p>}
    {!history && !error && <p className="graph-note">Loading…</p>}
    <div className="graph-panes">{list}{detail}</div>
  </div>
  const target = large && host()
  return <section ref={section} className={'git-graph' + (open ? ' git-graph-open' : '')} aria-label="Graph of the commits" onKeyDown={escape}>
    <div className="graph-bar"><button type="button" className="graph-fold" aria-expanded={open} onClick={() => { folded = open; setOpen(!open); keyboard.current = false }}>
      <ChevronIcon size={11} /> Graph</button>{!large && tools}</div>
    {open && !large && body}
    {open && target && createPortal(<section className="git-graph git-graph-large" aria-label="Graph of the commits, large">
      <div className="graph-bar"><div className="graph-heading"><h2>Graph</h2><p>All branches, newest first. Remote branches are as last fetched.</p></div>{where}{tools}</div>{body}</section>, target)}
  </section>
}
