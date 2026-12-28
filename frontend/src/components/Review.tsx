// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What the Assistant changed in the linked folder, with Keep, Undo and Redo for a change, a file or all of them. Desktop app
// only. `LinkedFile`: a file of the folder in its own tab, its changes coloured in the text while some are left to review.
// `ReviewPanel`: the list of them all ("To review"). Each stands alone in a tab of WorkPanel.tsx. What protects the text is
// not here (toReview.ts).

import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { moveDrafts, showWritten } from '../fileDrafts'
import type { ViewedFile } from '../api'
import { FOLDER_SAVED } from '../folder'
import { plural } from '../format'
import type { Acts, Block, Compared, DiffHandle } from '../editor/DiffEditor'
import { loadDiffEditor, texPathOf } from '../editor/FileEditor'
import { useInFront } from '../keptTabs'
import { readLinkedFile } from '../linkedFile'
import { comparedOf, firstAsked, firstShown, FIRST_CHANGE, inFile, readReview, redoOf, refreshReview, REVIEW_ASKED, requestOf, reviewAct, rowAsked, rowShown, showInEditor, useReview, type ReviewFile, type ReviewRow } from '../toReview'
import { closeFile, linkedKey, moveTabs, openViewer, type ViewerTarget } from '../router'
import { FileViewer, openable, ViewerHead, ViewerPanel, type ShownFile } from '../views/FileView'
import { ChangesNav, chosenLayout, DiffView, LAYOUT, LayoutChoice, NONE, OverviewRuler, useBlocks, useSplit, type Layout } from './Changes'
import { ErrorNote, Loading } from './common'
import { FilesMenu } from './FolderPanel'
import { CloseIcon } from './Icons'
import './Review.css'

const SAVE_FIRST = 'Save your own edits first.', LOOK_AGAIN = 'This file changed. Look at it again.'
const nameOf = (path: string) => path.split('/').pop()!
const KINDS = { created: 'New file', deleted: 'Deleted', moved: 'Moved', modified: 'Edited' } as const
const origin = (row: ReviewRow) => row.kind === 'moved' ? `Moved from ${row.was}` : KINDS[row.kind]
const author = (row: ReviewRow) => row.command ? 'while a command ran' : 'by the Assistant'
const Counts = ({ row }: { row: ReviewRow }) => <span className="review-counts"><span className="changes-added">+{row.additions}</span>{' '}<span className="changes-removed">−{row.deletions}</span></span>

type DiffEditorView = NonNullable<Awaited<ReturnType<typeof loadDiffEditor>>>
type Said = { text: string; redo: string[]; refused: { path: string; why: string }[] }
/** What the buttons do. `paths`: the files, by the id of what was asked. `key`: which change of the file. */
type Act = (verb: 'Kept' | 'Undone' | 'Redone', paths: Map<string, string>, key?: string) => void

/** What Keep, Undo and Redo do, and what they have to say. `onDone`: the files done with. `next`: where the keyboard goes on
 * once the button is gone with what it was for. */
function useActs(chat: string, folder: string, next: () => HTMLElement | null | undefined, onDone?: (id: string) => void) {
  const doingNow = useRef(new Set<string>()), [busy, setBusy] = useState(false)
  const [said, say] = useState<Said | null>(null)
  /** Nothing may come before reviewAct(): the click is still under way. */
  const act: Act = (verb, paths, key = '') => {
    // A double click asks once. Another file, or another change, does not wait: the runtime takes them one after the other.
    const what = [verb, ...paths.keys(), key].join('\n')
    if (doingNow.current.has(what)) return
    doingNow.current.add(what)
    const doing = reviewAct(), from = document.activeElement
    setBusy(true)
    void (async () => {
      try {
        const { done } = await doing, ok = done.filter((item) => item.done)
        for (const { id } of ok) onDone?.(id)
        if (verb !== 'Kept') {
          for (const { id, path } of ok) {
            const was = paths.get(id)
            if (!was || was === path) continue
            moveDrafts(folder, was, path!)  // typed since the click
            moveTabs({ folder, from: was, to: path! })
          }
          await Promise.all(ok.map(({ path }) => showWritten(linkedKey(folder, path!), () => readLinkedFile({ kind: 'folder', folder, path: path! }).then(openable)).catch(() => { /* its viewer says so */ })))
          window.dispatchEvent(new Event(FOLDER_SAVED))
        }
        const latest = ok.map(({ operation }) => operation!).reverse()
        say({ text: ok.length ? `${verb}: ${ok.length > 1 ? plural(ok.length, 'file') : ok[0].path}.` : '', redo: verb === 'Undone' ? latest : [],
          refused: done.flatMap(({ id, path, reason, warning }) => reason || warning ? [{ path: path ?? paths.get(id) ?? '', why: (reason || warning)! }] : []) })
      } catch (reason) {
        say({ text: '', redo: [], refused: [{ path: '', why: reason instanceof TypeError ? 'Square could not tell whether this was done. The list shows what is left.' : (reason as Error).message }] })
      }
      await refreshReview(chat)
      doingNow.current.delete(what)
      setBusy(doingNow.current.size > 0)
      requestAnimationFrame(() => { if (from instanceof HTMLElement && !from.isConnected && document.activeElement === document.body) next()?.focus() })
    })()
  }
  const refuse = (path: string, why: string) => say({ text: '', redo: [], refused: [{ path, why }] })
  return { act, refuse, busy, said, say }
}

/** What was just done, with Redo, and what was refused. */
const Outcome = ({ said, folder, act, undone, children }: { said: Said | null; folder: string; act: Act; undone: Map<string, string>; children?: ReactNode }) =>
  <div className="review-outcome" aria-live="polite">
    {said?.text && <p className="review-said">{said.text}{' '}
      {!!said.redo.length && <button type="button" className="btn btn-small" aria-label="Redo what was just undone" {...redoOf(folder, said.redo)} onClick={() => act('Redone', undone)}>Redo</button>}{children}</p>}
    {said?.refused.map(({ path, why }, i) => <p key={i} className="warning-note">{path && <strong>{path}: </strong>}{why}</p>)}
  </div>

export function ReviewPanel({ chat }: { chat: string }) {
  const { list, error } = useReview(chat)
  const [picked, pick] = useState<{ folder: string; row: ReviewRow } | null>(null)
  // What a program wrote comes last, folded.
  const files = useMemo(() => list && [...list.files.filter(({ generated }) => !generated), ...list.files.filter(({ generated }) => generated)], [list]), folder = list?.folder ?? ''
  const listed = useRef<HTMLUListElement>(null)

  // The file shown stays shown once nothing of it is left to review, for the reader may still be typing in it; unless it is
  // they who kept or undid it: then the next one is.
  const place = useRef(0), settled = useRef(new Set<string>())
  useEffect(() => {
    if (!files) { pick(null); return }
    const same = picked?.folder === folder ? files.findIndex(({ id }) => id === picked.row.id) : -1
    if (same >= 0) { place.current = same; if (files[same] !== picked!.row) pick({ folder, row: files[same] }) }
    else if (!picked || picked.folder !== folder || settled.current.has(picked.row.id)) {
      const next = files[Math.min(place.current, files.length - 1)]
      pick(next ? { folder, row: next } : null)
    }
    settled.current.clear()
  }, [files, folder])
  // A line of the conversation, or of the files, asks for one of them. Read again when the list comes: it can be late.
  useEffect(() => {
    const show = () => {
      if (!files) return
      const id = rowAsked(), row = files.find((item) => item.id === id)
      if (row) { rowShown(); pick({ folder, row }) }
    }
    show()
    window.addEventListener(REVIEW_ASKED, show)
    return () => window.removeEventListener(REVIEW_ASKED, show)
  }, [files, folder])
  const row = picked && files?.find(({ id }) => id === picked.row.id)

  const { act, refuse, busy, said } = useActs(chat, folder, () => listed.current?.querySelector<HTMLElement>('[aria-current="true"]') ?? listed.current, (id) => settled.current.add(id))
  const pathsOf = (rows: ReviewRow[]) => new Map(rows.map(({ id, path }) => [id, path]))
  const undoable = files?.filter((item) => item.can_undo) ?? [], keepable = files?.filter((item) => item.can_keep) ?? []
  const notes = [...new Set(list?.commands.filter(({ note, files: changed }) => note && files!.some(({ path }) => changed.includes(path))).map(({ note }) => note))]
  const made = files?.filter(({ generated }) => generated) ?? []
  const line = (item: ReviewRow) => {
    const at = item.path.lastIndexOf('/'), current = item.id === picked?.row.id
    return <li key={item.id} className={'review-file' + (current ? ' review-file-on' : '')} data-path={item.path}>
      <button type="button" className="review-name" aria-current={current} title={item.path} onClick={() => pick({ folder, row: item })}>
        <span className="review-stem">{nameOf(item.path)}</span>
        <span className="review-where">{[item.kind === 'modified' ? '' : origin(item), at > 0 ? item.path.slice(0, at) : ''].filter(Boolean).join(' · ')}</span>
      </button>
      <Counts row={item} />
      {item.can_undo && <button type="button" className="btn btn-small review-act" aria-label={'Undo ' + item.path} {...requestOf('undo', folder, [item])} onClick={() => act('Undone', pathsOf([item]))}>Undo</button>}
      {item.can_keep && <button type="button" className="btn btn-small review-act" aria-label={'Keep ' + item.path} {...requestOf('keep', folder, [item])} onClick={() => act('Kept', pathsOf([item]))}>Keep</button>}
      {item.reason && <p className="review-reason">{item.reason}</p>}
    </li>
  }
  const undone = list?.undone ?? [], undonePaths = new Map(undone.map(({ id, path }) => [id, path]))

  return <div className="review" aria-busy={busy}><div className="review-panes">
    <section className="review-list" aria-label="Files to review">
      <header>
        <h2>{files?.length ? plural(files.length, 'file') + ' to review' : 'To review'}</h2>
        {!!undoable.length && <button type="button" className="btn btn-small" aria-label="Undo all files" title="Put back every file as it was before these changes. The lines you typed in Square stay; what another program wrote during a command goes too. Redo brings it back" {...requestOf('undo', folder, undoable)} onClick={() => act('Undone', pathsOf(undoable))}>Undo all</button>}
        {!!keepable.length && <button type="button" className="btn btn-small" aria-label="Keep all files" title="Accept every change. The files stay as they are" {...requestOf('keep', folder, keepable)} onClick={() => act('Kept', pathsOf(keepable))}>Keep all</button>}
      </header>
      <ErrorNote>{error}</ErrorNote>
      {list?.problems.map(({ id, reason, recovery_path }) => <p key={id} className="warning-note">{reason}{recovery_path && <> <code>{recovery_path}</code></>}</p>)}
      {notes.map((note) => <p key={note} className="muted">{note}</p>)}
      <ul ref={listed} tabIndex={-1}>
        {files?.filter(({ generated }) => !generated).map(line)}
      </ul>
      {!!made.length && <details className="work-fold review-made" open={made.some(({ id }) => id === picked?.row.id) || undefined}><summary>{plural(made.length, 'generated file')}</summary><ul>{made.map(line)}</ul></details>}
      {list && !files!.length && <p className="muted review-none">Nothing left to review.</p>}
      {!list && !error && <p className="muted review-none">Link a folder to this conversation to review what the Assistant changes in it.</p>}
      {!!undone.length && <details className="work-fold review-undone"><summary>Undone ({undone.length})</summary>
        <ul>{undone.map(({ id, path }, i) => <li key={id}><span title={path}>{path}</span>
          <button type="button" className="btn btn-small" aria-label={'Redo ' + path + (undone.findIndex((item) => item.path === path) < i ? ` (${undone.slice(0, i).filter((item) => item.path === path).length + 1})` : '')}
            {...redoOf(folder, [id])} onClick={() => act('Redone', undonePaths)}>Redo</button></li>)}</ul></details>}
      {/* Last, and always in sight: what it says never moves the button about to be clicked. */}
      <Outcome {...{ said, folder, act }} undone={undonePaths} />
    </section>
    {picked && <Pane key={folder + ':' + picked.row.path} {...{ chat, folder, act, refuse }} shown={picked.row} row={row ?? null} />}
  </div></div>
}

/** The two texts of a file left to review, and the editor that draws them. */
function useCompared(chat: string, folder: string, row: ReviewRow | null) {
  const [read, setRead] = useState<ReviewFile | null>(null)
  const [error, setError] = useState('')
  const [Editor, setEditor] = useState<{ Diff: DiffEditorView }>()
  useEffect(() => { let active = true; void loadDiffEditor().then((Diff) => { if (active) { if (Diff) setEditor({ Diff }); else setError('The editor could not be loaded. Reload the page.') } }, (reason: Error) => { if (active) setError(reason.message) }); return () => { active = false } }, [])
  useEffect(() => {
    if (!row) return
    let active = true
    readReview(row.id, folder).then((value) => { if (active) { setRead(value); setError('') } },
      (reason: Error) => { if (active) { setError(reason.message); void refreshReview(chat) } })
    return () => { active = false }
  }, [row?.id, row?.digest, folder])
  return { read, error, Editor }
}

/** What Undo does while the text on screen is not saved, when it can: Keep then works as ever. */
type Typing = { putBack?: () => void }
/** Undo and Keep for the whole file. `why`: what stops them now. */
const toolsOf = ({ folder, path, id, row, read, act, refuse }: { folder: string; path: string; id: string; row: ReviewRow | null; read: ReviewFile | null; act: Act; refuse: (path: string, why: string) => void }) => (why: string, typing?: Typing) => {
  const button = (verb: 'keep' | 'undo', text: string, title: string, done: 'Kept' | 'Undone', className = '') => {
    const stop = typing && verb === 'keep' ? '' : why, here = verb === 'undo' && typing?.putBack
    return <button type="button" className={'btn btn-small' + className} aria-label={text + ' the whole file'} title={title} {...(!stop && read && requestOf(verb, folder, [read]))}
      onClick={() => here ? here() : stop ? refuse(path, stop) : act(done, new Map([[id, path]]))}>{text}</button>
  }
  return row && read && <>
    {row.can_undo && button('undo', 'Undo', 'Put this file back as it was before these changes. The lines you typed in Square stay; what another program wrote during a command goes too. Redo brings it back', 'Undone')}
    {row.can_keep && button('keep', 'Keep', 'Accept these changes. The file stays as it is', 'Kept', ' btn-primary')}
  </>
}

/** The file chosen: its changes, and the text itself, edited there. */
function Pane({ chat, folder, shown, row, act, refuse }: { chat: string; folder: string; act: Act; refuse: (path: string, why: string) => void
  /** The row last seen for it; `row` is null once nothing of it is left to review. */
  shown: ReviewRow; row: ReviewRow | null }) {
  const { path } = shown, name = nameOf(path)
  const { read, error, Editor } = useCompared(chat, folder, row)
  const diff = useRef<DiffHandle>(null)
  const seen = useCallback((from: number, to: number) => !diff.current?.folded(from, to), [])
  const target = useMemo(() => ({ kind: 'folder' as const, folder, path }), [folder, path])
  const tools = toolsOf({ folder, path, id: shown.id, row, read, act, refuse })
  const plain = shown.kind === 'deleted' || !!shown.reason
  let body: ReactNode
  if (plain) {
    const text = read && comparedOf(read).before, lines = text ? text.replace(/\n$/, '').split('\n') : []
    body = <>
      <ViewerHead name={name} title={path} meta={<>{origin(shown)} {author(shown)} · <Counts row={shown} /></>} onClose={() => {}} tools={tools('')} />
      <div className="file-view changes-view">
        <ErrorNote>{error}</ErrorNote>
        {shown.reason ? <p className="changes-state">{shown.reason}</p> : !read && !error && <Loading />}
        {!shown.reason && !!lines.length && <DiffView path={path} rows={lines.map((text, i) => ({ type: 'del', old: i + 1, new: null, text }))} />}
      </div></>
  } else body = Editor ? <FileViewer target={target} onClose={() => {}} changes={{ chat, seen, draw: (file) =>
    <Live {...{ file, read, row, shown: shown, name, path, folder, tools, diff, act, refuse, error }} DiffEditor={Editor.Diff} /> }} /> : error ? <ErrorNote>{error}</ErrorNote> : <Loading />
  return <section className="file-tab review-pane" aria-label={'Changes to ' + path} data-path={path} data-ready={plain ? read ? '' : undefined : undefined}>{body}</section>
}

/** A file of the linked folder in its own tab. While the Assistant's changes are left to review in it, the same viewer draws
 * them in the text, over whatever else it would show of what changed on the disk; the text typed, the caret and the undo
 * history go on from one drawing to the other. */
export function LinkedFile({ chat, target }: { chat: string; target: ViewerTarget }) {
  const { path } = target, folder = target.folder ?? '', name = nameOf(path)
  const { list } = useReview(chat), here = list?.folder === folder ? list : null
  const row = here?.files.find((item) => item.path === path && inFile(item)) ?? null
  const last = useRef(row)  // what is said of it while text typed holds the drawing
  if (row) last.current = row
  const box = useRef<HTMLDivElement>(null)
  const { act, refuse, said, say } = useActs(chat, folder, () => box.current?.querySelector<HTMLElement>('.review-next, .cm-content'))
  const { read, error, Editor } = useCompared(chat, folder, row)
  const diff = useRef<DiffHandle>(null)
  const seen = useCallback(() => true, [])  // no line is folded here
  // Known as the file opens, its changes are what is drawn first. Later, never over text being typed: once it is saved, and
  // the text on screen is the one compared.
  const on = useRef(!!row), fresh = useRef(on.current && !target.lines)
  const when = (file: ViewedFile | null, dirty: boolean) => {
    if (error && !(Editor && read) || file && file.text === undefined) on.current = false
    else if (row) on.current ||= !!Editor && !dirty && read?.digest === row.digest && read.sha256 === file?.sha256
    else if (!dirty || !here) on.current = false
    return on.current
  }
  const left = here?.files.filter((item) => item.path !== path && inFile(item)) ?? []
  const undone = useMemo(() => new Map(list?.undone.map(({ id, path }) => [id, path])), [list])
  return <ViewerPanel label={'File ' + name}><div ref={box} className="review-file-tab">
    <FileViewer target={target} onClose={closeFile} changes={{ chat, seen, when, draw: (file) => Editor && last.current
      ? <Live own {...{ file, read, row, name, path, folder, diff, act, refuse, error }} shown={last.current} fresh={fresh} tools={toolsOf({ folder, path, id: last.current.id, row, read, act, refuse })} DiffEditor={Editor.Diff} />
      : <Loading /> }} />
    {said && <div className="review-here">
      <Outcome {...{ said, folder, act, undone }}>
        {!row && !!left.length && <button type="button" className="btn btn-small review-next" onClick={() => showInEditor(chat, left[0].path)}>Next: {nameOf(left[0].path)}</button>}
      </Outcome>
      <button type="button" className="icon-btn" aria-label="Dismiss" title="Dismiss" onClick={() => say(null)}><CloseIcon size={14} /></button>
    </div>}
  </div></ViewerPanel>
}

const NO_CHANGE = { before: '', now: '', blocks: [], folds: [] }

function Live({ file: view, read, row, shown, name, path, folder, tools, diff, act, refuse, error, DiffEditor, own = false, fresh }: {
  /** In the file's own tab: the whole text, in one column. `fresh`: it has just been opened, at no line in particular. */
  own?: boolean; fresh?: RefObject<boolean>
  file: ShownFile; read: ReviewFile | null; row: ReviewRow | null; shown: ReviewRow; name: string; path: string; folder: string; error: string
  tools: (why: string, typing?: Typing) => ReactNode; diff: RefObject<DiffHandle | null>; act: Act; refuse: (path: string, why: string) => void
  DiffEditor: DiffEditorView }) {
  const { box, file, text, dirty, saves } = view
  const [layout, setLayout] = useState(chosenLayout), { split: two, room } = useSplit(box, null, layout), split = two && !own
  const choose = (value: Layout) => { setLayout(value); try { localStorage.setItem(LAYOUT, value) } catch { /* for this file only */ } }
  // Nothing left to review: the file, beside itself.
  const found = useMemo(() => row ? read && comparedOf(read, own) : null, [read, !row])
  const alone = useMemo(() => row || file?.text === undefined ? null : { ...NO_CHANGE, before: file.text, now: file.text }, [!row, file?.sha256])
  const both = row ? found : alone, onDisk = !!file && (!row || read?.sha256 === file.sha256)
  // Another comparison waits until the text is the one on the disk, and is on screen: it never disturbs what is being typed.
  const [compared, setCompared] = useState<Compared | null>(null)
  useEffect(() => { if (both && file?.text !== undefined && (!compared || onDisk && (!dirty || both.now === compared.now))) setCompared(both) }, [both, onDisk, dirty, !file])
  const matched = !!compared && compared === both && onDisk && !dirty
  // While the reader types: Keep only takes note, and what they typed stays as it is; Undo changes the text on screen, which
  // is theirs to save. A file that was created or moved is put back on the disk, once it is saved.
  const typing = !!compared && compared === both && onDisk && dirty && !!row, putsBack = typing && row.kind === 'modified'
  const why = matched ? '' : dirty ? SAVE_FIRST : LOOK_AGAIN
  const [blocks, setBlocks] = useState<Block[]>([])
  const { at, scrollTo, marks } = useBlocks(diff, box, blocks)
  const acts: Acts | undefined = row && read ? { stamp: folder + read.digest + matched + typing, of: (index) => {
    const carried = (verb: 'keep' | 'undo') => index === null || !(matched || typing && verb === 'keep') ? undefined : requestOf(verb, folder, [read], [read.changes[index].id])
    return [{ text: 'Undo', title: 'Put this change back as it was before, and keep the others', attributes: carried('undo') },
      { text: 'Keep', title: 'Accept this change, and leave the others to review', attributes: carried('keep') }]
  } } : undefined
  const refocus = useRef<number | null>(null)
  const onAct = (block: number, button: number, served: number | null) => {
    if (!button && putsBack) { diff.current?.putBack(block); return }
    if (typing && button && served !== null) { act('Kept', new Map([[read!.id, path]]), String(served)); return }
    if (!matched) { refuse(path, why); return }
    refocus.current = block
    act(button ? 'Kept' : 'Undone', new Map([[read!.id, path]]), String(block))
  }
  // The focus the button had goes to the next change, which now has its number, or to the text.
  useEffect(() => {
    const block = refocus.current
    if (block === null || !matched) return
    refocus.current = null
    if (document.activeElement === document.body && !diff.current?.focusRevert(block)) view.editor.current?.focus()
  }, [compared])
  // To the first change: as the file opens, unless the reader is sent elsewhere in it or back to where they were, and when a
  // line of the conversation asks for it.
  const inFront = useInFront(), files = useContext(FilesMenu)
  useLayoutEffect(() => {
    if (!own || !matched || !inFront || !blocks.length) return
    const go = () => {
      const opened = fresh?.current && !view.editor.current?.selection().from && !box.current?.scrollTop && !box.current?.closest('[data-placed]')
      if (fresh) fresh.current = false
      if (!firstAsked(linkedKey(folder, path)) && !opened) return
      firstShown(); scrollTo(0)
    }
    go()
    window.addEventListener(FIRST_CHANGE, go)
    return () => window.removeEventListener(FIRST_CHANGE, go)
  }, [matched, inFront, blocks])
  const added = blocks.reduce((sum, { b }) => sum + b.to - b.from, 0), removed = blocks.reduce((sum, { a }) => sum + a.to - a.from, 0)
  return <>
    <ViewerHead name={name} title={path} onClose={() => {}} files={own ? files : null} meta={<>{view.state && <><span className="file-view-state-inline">{view.state}</span>{' · '}</>}
      {blocks.length > 0 && <><ChangesNav at={at} count={blocks.length} go={scrollTo} />{' · '}</>}
      {view.main}{origin(shown)} {author(shown)} · <span className="changes-added">+{added}</span> <span className="changes-removed">−{removed}</span>
      <span className="sr-only" role="status">{view.state}</span></>} tools={<>
      {!own && <LayoutChoice {...{ split, room, choose }} />}
      {view.build}
      {view.saveButton}
      {!own && <button type="button" className="btn btn-quiet btn-small" title="Open the file in its own tab" onClick={() => openViewer({ kind: 'folder', folder, path })}>Open file</button>}
      {tools(why, typing ? { putBack: putsBack ? () => diff.current?.putBack() : undefined } : undefined)}
    </>} />
    <div className="changes-body">
      <div ref={box} {...saves} className="file-view changes-view" role="region" aria-label="The file with its changes" data-ready={compared && compared === both ? '' : undefined}>
        <ErrorNote>{error}</ErrorNote>
        {view.notices}
        {!row && !own && <p className="changes-state">Nothing left to review in this file.</p>}
        {row && both && !!both.blocks.length && both.before === both.now && <p className="changes-state">Only the line breaks changed (Windows or Unix), or the mark at the start of the file.</p>}
        {file && file.text === undefined ? <p className="muted">{file.note}</p> : file && compared ? <DiffEditor split={split} name={file.name} value={text} disk={file.text} readOnly={!file.editable} handle={view.editor} diff={diff}
            mine compared={compared} server={matched && row ? compared.blocks : null} onBlocks={setBlocks} acts={acts} onAct={onAct} onChange={view.onText}
            conflicts={linkedKey(folder, path)} texPath={texPathOf(linkedKey(folder, path))} {...own && { file: linkedKey(folder, path), lines: view.lines }}
            onNumber={view.comment} overlay={view.quotes} margin={!!view.quotes} />
          : !error && <Loading />}
      </div>
      <OverviewRuler scroller={box} marks={marks} drawn={blocks} reverted={NONE} />
    </div>
    {view.reply}
  </>
}
