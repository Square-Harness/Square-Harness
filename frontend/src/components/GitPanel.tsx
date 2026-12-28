// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Changes: what differs from the last commit in the linked folder, staged or not, and the next commit. A tab of the
// folder's files (FolderPanel), in the desktop app only. A click on a file opens its changes in the notebook (GitDiff.tsx).
// The buttons that write carry their request for the bridge (`data-square-git`, git.ts). Names, branches and what a
// hook prints come from the repository: they are only ever drawn as text.

import { memo, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { folderStamp } from '../folder'
import { ago, plural } from '../format'
import { busyKey, carried, gitDiffId, isGitDiff, itemsOf, openAlone, parseGitDiff, useGit, readBranches, readDiscarded, readLastCommit, readServer, type GitBranch, type GitDiscards, type GitItem, type GitLast, type GitOutcome, type GitReply, type GitRequest, type GitRow, type GitServer, type GitSide, type GitStatus, type Repository } from '../git'
import { openViewer, parse, useRouteValue } from '../router'
import { MAC } from '../shortcuts'
import { CopyButton, Modal } from './common'
import { Menu } from './FolderActions'
import { BranchIcon, ChevronIcon, ExternalIcon, MinusIcon, MoreIcon, PlusIcon, SideBySideIcon, UndoIcon } from './Icons'
import './GitPanel.css'

/** A repository inside the folder ends with '/'. */
const plain = (path: string) => path.replace(/\/$/, '')
const nameOf = (path: string) => plain(path).split('/').pop()!
const folderOf = (path: string) => plain(path).split('/').slice(0, -1).join('/')
const WORDS: Record<GitRow['status'], string> = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', T: 'Type changed', U: 'New, not followed by Git yet', C: 'Merge conflict' }
/** The height of every line of the list, in px, as in GitPanel.css: only the lines on screen are drawn. */
const LINE = 30
/** How often the panel looks at the disk, in ms: as the list of files does (FolderPanel). */
const LOOK = 2000

/** Show the changes of a file in the notebook, in place of those of the last file looked at. */
export function openGitDiff(side: GitSide, folder: string, path: string) {
  openAlone(gitDiffId(side, folder, path))
}
/** A file in front that was staged or unstaged is on the other side now. */
export function followGitDiff(reply: GitReply | null) {
  const result = parse(window.location.hash).result
  if (!reply || !isGitDiff(result)) return
  const { side, folder, path } = parseGitDiff(result), other = side === 'staged' ? 'changes' : 'staged'
  const on = (at: GitSide) => reply.status[at].some((row) => row.path === path)
  if (folder === reply.folder && reply.done.includes(path) && !on(side) && on(other)) openGitDiff(other, folder, path)
}

type Control = 'open' | 'review' | 'file' | 'discard' | 'side' | 'move'
type Group = 'conflicts' | GitSide | 'outside'
const GROUPS: [Group, string][] = [['conflicts', 'Merge Changes'], ['staged', 'Staged Changes'], ['outside', 'Outside this folder'], ['changes', 'Changes']]
type Line = { key: string; group: Group; name: string; rows: GitRow[]; row?: GitRow }
/** What a click on a line asks. `request` is what the bridge took from the button. Discarding, and staging a file where
 * the marks of a conflict are left, are asked about first. */
type Do = { review?: (path: string) => void; marked: (row: GitRow) => void; open: (group: Group, row: GitRow) => void; file: (row: GitRow) => void; discard: (rows: GitRow[]) => void; side: (row: GitRow) => void; act: (request: GitRequest) => void }

const Tool = ({ control, label, on, request, onClick, tab, busy, children }: {
  control: Control; label: string; on?: string; request?: GitRequest; onClick: () => void; tab: number; busy?: boolean; children: ReactNode
}) => <button type="button" className="git-tool" data-control={control} title={label} aria-label={on ? `${label}: ${on}` : label} tabIndex={tab}
  data-square-git={request && !busy ? carried(request) : undefined} aria-disabled={busy || undefined} onClick={() => { if (!busy) onClick() }}>{children}</button>

const RowLine = memo(function RowLine({ line: { key, group, row }, top, folder, on, reached, busy, write, marked, does }: {
  line: Line; top: number; folder: string; on: boolean; reached: boolean; busy: boolean; write: boolean; marked: boolean; does: Do
}) {
  const { path, was, status, kind, reason } = row!, name = nameOf(path), tab = reached ? 0 : -1, items = itemsOf([row!])
  const back = group === 'staged' || group === 'outside', can = write && (back ? row!.can_unstage : row!.can_stage)
  const label = back ? 'Unstage Changes' : group === 'conflicts' ? 'Mark as resolved (stage)' : 'Stage Changes'
  const request: GitRequest = { verb: back ? 'git_unstage' : 'git_stage', folder, items }
  const readable = status !== 'D' && group !== 'outside' && kind !== 'submodule' && kind !== 'repository' && kind !== 'link'
  const title = [was ? `${was} → ${path}` : path, WORDS[status], kind === 'repository' ? 'another repository' : kind === 'submodule' ? 'submodule' : '', reason].filter(Boolean).join(' · ')
  return <div className={'git-row' + (on ? ' git-row-on' : '') + (status === 'D' ? ' git-row-gone' : '')} data-git-line={key} style={{ top }}>
    <button type="button" className="git-row-open" data-control="open" title={title} tabIndex={tab} aria-current={on || undefined} aria-description={reason ?? undefined}
      onClick={() => does.open(group, row!)}><span>{name}</span><small>{was && status === 'R' ? '← ' + nameOf(was) : folderOf(path)}</small><span className="sr-only">, {WORDS[status]}</span></button>
    {marked && does.review && <button type="button" className="git-row-review" data-control="review" tabIndex={tab} title="Changed by the Assistant: keep or undo each change" aria-label={'Review what the Assistant changed: ' + path}
      onClick={() => does.review!(path)}>Review</button>}
    <span className="git-tools">
      {readable && <Tool control="file" label="Open File" on={path} tab={tab} onClick={() => does.file(row!)}><ExternalIcon size={15} /></Tool>}
      {write && row!.can_discard && !back && <Tool control="discard" label="Discard Changes" on={path} tab={tab} busy={busy} onClick={() => does.discard([row!])}><UndoIcon size={16} /></Tool>}
      {write && row!.sides && <Tool control="side" label="Use one version of the file" on={path} tab={tab} busy={busy} onClick={() => does.side(row!)}><SideBySideIcon size={15} /></Tool>}
      {can && <Tool control="move" label={label} on={path} tab={tab} busy={busy} request={row!.marks ? undefined : request} onClick={() => row!.marks ? does.marked(row!) : does.act(request)}>{back ? <MinusIcon size={16} /> : <PlusIcon size={16} />}</Tool>}
    </span>
    <em className={'git-letter git-letter-' + status} title={WORDS[status]} aria-hidden="true">{status === 'C' ? '!' : status}</em>
  </div>
})

function GroupLine({ line: { key, group, name, rows }, folder, write, busy, does }: { line: Line; folder: string; write: boolean; busy: boolean; does: Do }) {
  const back = group === 'staged' || group === 'outside'
  const movable = useMemo(() => !write || group === 'conflicts' ? [] : rows.filter((row) => back ? row.can_unstage : row.can_stage), [rows, write])
  const lost = write && group === 'changes' ? rows.filter((row) => row.can_discard) : []
  const request = useMemo<GitRequest>(() => ({ verb: back ? 'git_unstage' : 'git_stage', folder, items: itemsOf(movable) }), [movable, folder])
  return <div className="git-group" data-git-line={key}>
    <h3 title={group === 'outside' ? 'Staged in this repository, outside the linked folder. A commit takes them too.' : undefined}>{name}</h3>
    <span className="git-tools">
      {lost.length > 0 && <Tool control="discard" label="Discard All Changes" tab={0} busy={busy} onClick={() => does.discard(lost)}><UndoIcon size={16} /></Tool>}
      {movable.length > 0 && <Tool control="move" label={(back ? 'Unstage All Changes' : 'Stage All Changes') + (group === 'outside' ? ' outside this folder' : '')} tab={0} busy={busy} request={request}
        onClick={() => does.act(request)}>{back ? <MinusIcon size={16} /> : <PlusIcon size={16} />}</Tool>}
    </span>
    <em><span className="sr-only">, </span>{rows.length}</em>
  </div>
}

/** The lines. The disk changes them while they are being read: the line under the mouse, or the one that has the
 * keyboard, stays where it is on screen, and when it goes, the next one takes its place. */
function Lines({ lines, folder, write, busy, frozen, front, marked, does, onEmpty }: {
  lines: Line[]; folder: string; write: boolean; busy: ReadonlySet<string>; frozen: boolean; front: string; marked?: ReadonlySet<string>; does: Do; onEmpty: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const [view, setView] = useState({ top: 0, height: 0 })
  const [reached, setReached] = useState('')
  /** Room kept above and below, so that the line under the mouse can stay in place at either end of the list. */
  const [room, setRoom] = useState({ above: 0, height: 0 })
  const index = useMemo(() => new Map(lines.map(({ key }, i) => [key, i])), [lines])
  const measure = () => { const at = box.current; if (at) setView((now) => now.top === at.scrollTop && now.height === at.clientHeight ? now : { top: at.scrollTop, height: at.clientHeight }) }
  useLayoutEffect(() => {
    measure()
    const seen = new ResizeObserver(measure)
    seen.observe(box.current!)
    return () => seen.disconnect()
  }, [])
  const over = useRef(''), focused = useRef<{ key: string; control: string } | null>(null), wanted = useRef<{ key: string; control: string } | null>(null)
  const before = useRef({ lines, index })
  useLayoutEffect(() => {
    const last = before.current
    before.current = { lines, index }
    if (last.lines === lines || !box.current) return
    if (!box.current.matches(':hover')) over.current = ''  // a dialog opened over it
    /** The same line, or the next one that is still there, or the one before. */
    const heir = (key: string) => {
      const from = last.index.get(key)
      if (from === undefined) return undefined
      for (let i = from; i < last.lines.length; i++) if (index.has(last.lines[i].key)) return last.lines[i].key
      for (let i = from; i--;) if (index.has(last.lines[i].key)) return last.lines[i].key
    }
    const { scrollTop, clientHeight } = box.current
    const kept = focused.current, lost = kept && !index.has(kept.key)
    const first = scrollTop > 0 ? last.lines[Math.max(0, Math.ceil((scrollTop - room.above) / LINE))]?.key : undefined
    const anchor = over.current || kept?.key || first, next = anchor ? heir(anchor) : undefined
    if (anchor && next !== undefined) {
      const top = room.above + (last.index.get(anchor)! - index.get(next)!) * LINE - scrollTop
      const above = over.current ? Math.max(0, top) : 0, scroll = Math.max(0, -top)
      flush(above, scroll, over.current ? scroll + clientHeight : 0)
    }
    if (over.current) over.current = next ?? ''
    if (lost) {
      const to = heir(kept.key)
      focused.current = null
      if (to === undefined) onEmpty()
      else { wanted.current = { key: to, control: kept.control }; setReached(to) }
    }
  }, [lines])
  // The file shown beside the list is in sight in it.
  useEffect(() => {
    const at = index.get(front), view = box.current!
    if (at === undefined) return
    const top = room.above + at * LINE
    if (top - LINE < view.scrollTop) view.scrollTop = top - LINE
    else if (top + LINE > view.scrollTop + view.clientHeight) view.scrollTop = top + LINE - view.clientHeight
    measure()
  }, [front])
  const scrollTo = useRef<number | null>(null)
  const flush = (above: number, scroll: number, height: number) => { scrollTo.current = scroll; setRoom({ above, height }) }
  useLayoutEffect(() => {
    if (scrollTo.current !== null) { box.current!.scrollTop = scrollTo.current; scrollTo.current = null; measure() }
    const to = wanted.current
    if (!to) return
    const line = [...box.current!.querySelectorAll<HTMLElement>('[data-git-line]')].find((item) => item.dataset.gitLine === to.key)
    if (!line) return
    wanted.current = null
    ;(line.querySelector<HTMLElement>(`[data-control="${to.control}"]`) ?? line.querySelector('button') ?? box.current!).focus({ preventScroll: true })
  })
  const left = () => { over.current = ''; if (room.above || room.height) setRoom({ above: 0, height: 0 }) }
  const go = (to: number) => {
    const line = lines[to], at = box.current!, top = room.above + to * LINE
    if (!line) return
    wanted.current = { key: line.key, control: 'open' }
    // A group's title covers the first line.
    if (top - LINE < at.scrollTop) at.scrollTop = top - LINE
    else if (top + LINE > at.scrollTop + at.clientHeight) at.scrollTop = top + LINE - at.clientHeight
    measure(); setReached(line.key)
  }
  const keys = (event: KeyboardEvent) => {
    const key = (event.target as Element).closest<HTMLElement>('[data-git-line]')?.dataset.gitLine, here = key === undefined ? undefined : index.get(key)
    if (here === undefined || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return
    const files = (from: number, step: number) => { let i = from; while (lines[i] && !lines[i].row) i += step; return i }
    const to = event.key === 'ArrowDown' ? files(here + 1, 1) : event.key === 'ArrowUp' ? files(here - 1, -1)
      : event.key === 'Home' ? files(0, 1) : event.key === 'End' ? files(lines.length - 1, -1) : undefined
    if (to === undefined) return
    event.preventDefault()
    go(to)
  }
  // Tab goes to one file, the last one reached or the first.
  const at = index.get(reached), stop = at !== undefined && lines[at].row ? at : lines.findIndex(({ row }) => row)
  const from = Math.floor((view.top - room.above) / LINE) - 10, to = Math.ceil((view.top - room.above + view.height) / LINE) + 10
  /** The files drawn between two places: those near the screen, and the one Tab goes to. */
  const drawn = (first: number, last: number) => {
    const places: number[] = []
    for (let place = Math.max(first, from); place <= Math.min(last, to); place++) places.push(place)
    if (stop >= first && stop <= last) { if (stop < from) places.unshift(stop); else if (stop > to) places.push(stop) }
    return places
  }
  const groups: { line: Line; start: number }[] = []
  lines.forEach((line, start) => { if (!line.row) groups.push({ line, start }) })
  return <div ref={box} className="git-lines" style={{ minHeight: Math.min(4, lines.length) * LINE }} onScroll={measure} onKeyDown={keys} onPointerLeave={left}
    onPointerOver={(event) => { if (event.pointerType === 'mouse') over.current = (event.target as Element).closest<HTMLElement>('[data-git-line]')?.dataset.gitLine ?? '' }}
    onFocus={(event) => {
      const line = event.target.closest<HTMLElement>('[data-git-line]')?.dataset.gitLine
      focused.current = line === undefined ? null : { key: line, control: event.target.dataset.control ?? 'open' }
      if (line !== undefined) setReached(line)
    }}
    onBlur={(event) => { if (event.target.isConnected) focused.current = null }}>
    <div style={{ paddingTop: room.above, minHeight: room.height, boxSizing: 'border-box' }}>
      {groups.map(({ line, start }) => <section key={line.key} aria-label={`${line.name}, ${plural(line.rows.length, 'file')}`} style={{ height: (line.rows.length + 1) * LINE }}>
        <GroupLine line={line} folder={folder} write={write} busy={frozen} does={does} />
        {drawn(start + 1, start + line.rows.length).map((place) => {
          const item = lines[place]
          return <RowLine key={item.key} line={item} top={(place - start) * LINE} folder={folder} write={write}
            on={item.key === front} reached={place === stop} busy={frozen || busy.has(busyKey(item.group === 'changes' || item.group === 'conflicts' ? 'changes' : 'staged', item.row!.path))}
            marked={!!marked?.has(item.row!.path)} does={does} />
        })}
      </section>)}
    </div>
  </div>
}

/** Colours and cursor moves of a terminal (ECMA-48 control sequences), which a hook may print. */
const TERMINAL = /\x1b\[[0-?]*[ -/]*[@-~]/g
const REFUSED: Record<string, string> = {
  hook: 'The commit was refused by this repository’s own check.', identity: 'Git does not know who you are.', signature: 'The commit could not be signed.',
  filter: 'A filter of this repository failed.', locked: 'Another program is using this repository.', conflict: 'Conflicts are left to resolve.',
  changed: 'Something changed since it was shown.', draft: 'This file has unsaved text.', denied: 'This was not allowed.',
  pushed: 'A server already has this commit.', exists: 'This name is taken.', name: 'This name cannot be used.', alone: 'This commit is on no branch.', elsewhere: 'This branch is open in another folder.',
  unreached: 'The server could not be reached.', refused: 'The server refused.', partly: 'Not everything was sent.', behind: 'The server has commits that you do not have.', diverged: 'Your branch and the server’s went apart.',
}
const DOING: Record<GitRequest['verb'], string> = { git_trust: 'Git was not turned on.', git_stage: 'Not everything was staged.', git_unstage: 'Not everything was unstaged.',
  git_discard: 'Not everything was discarded.', git_undo: 'Not everything was given back.', git_commit: 'The commit failed.', git_stop: 'This could not be stopped.',
  git_switch: 'The branch was not changed.', git_branch: 'The branch was not created.', git_amend: 'The last commit was not replaced.', git_uncommit: 'The last commit was not undone.',
  git_take: 'This version was not used.', git_abort: 'The merge was not abandoned.', git_fetch: 'Nothing was fetched.', git_pull: 'Nothing was pulled.', git_push: 'Nothing was pushed.' }
const RUNNING: Partial<Record<GitRequest['verb'], string>> = { git_switch: 'Changing branch…', git_branch: 'Creating the branch…', git_uncommit: 'Undoing…', git_abort: 'Abandoning…', git_fetch: 'Fetching…', git_pull: 'Pulling…', git_push: 'Pushing…' }
const ON_LINE: GitRequest['verb'][] = ['git_fetch', 'git_pull', 'git_push']

function Outcome({ outcome, folder, busy, act, onClose }: { outcome: GitOutcome; folder: string; busy: boolean; act: (request: GitRequest) => void; onClose: () => void }) {
  const { verb, lost, done = [], operations = [], trashed = [], refused = [], output, cut, commit, branch, on, undone, restored, abandoned, server } = outcome
  const close = <button type="button" className="git-link" onClick={onClose}>Close</button>
  const notes = <>{refused.map(({ path, note }, i) => <p key={i}>{path !== null && <><b>{path}</b>: </>}{note}</p>)}
    {output && cut && <p>The beginning of what was printed is left out.</p>}
    {output && <pre tabIndex={0} aria-label="What the repository’s programs printed">{output.replace(TERMINAL, '')}</pre>}</>
  if (commit) return <div className={'git-note' + (commit.differs ? '' : ' git-note-done')} role="status">
    <strong>{verb === 'git_amend' ? 'Last commit replaced' : 'Committed'}{on ? ' on ' + on : ''}: {commit.subject}</strong>
    {commit.differs && <p>This commit does not hold exactly what was shown here: a check of this repository, or another program, changed it. Read it before you share it.</p>}
    {notes}{close}</div>
  if (branch) return <div className="git-note git-note-done" role="status">
    <strong>{branch.created ? `Branch ${branch.name} created. You are on it.` : `Now on ${branch.name}.`}</strong>{branch.note && <p>{branch.note}</p>}{notes}{close}</div>
  if (undone) return <div className="git-note git-note-done" role="status">
    <strong>Commit undone: {undone.subject}</strong>
    <p>All it held is staged.{restored ? ' Its message is back above.' : ' Its message was:'}</p>
    {!restored && <pre tabIndex={0} aria-label="The message of the undone commit">{undone.message}</pre>}{notes}{close}</div>
  if (abandoned) return <div className="git-note git-note-done" role="status">
    <strong>The merge was abandoned. Your branch is as before it.</strong>
    {abandoned.kept && <p>The files as they were are kept in Git’s stash, as “{abandoned.kept}”. To have them back, run <code>git stash apply --index {abandoned.oid!.slice(0, 12)}</code> in a terminal.</p>}{notes}{close}</div>
  if (server) { const { did, remote, name, commits = 0, first, note } = server; return <div className="git-note git-note-done" role="status">
    <strong>{did === 'fetch' ? `Fetched from ${remote}. Your files are the same.` : did === 'pull' ? commits ? `${plural(commits, 'commit')} pulled from ${name}.` : `${name} has nothing new.`
      : first ? `Branch ${name} published on ${remote}.` : `${plural(commits, 'commit')} pushed to ${name} on ${remote}.`}</strong>{note && <p>{note}</p>}{notes}{close}</div> }
  const back: GitRequest = { verb: 'git_undo', folder, operations }
  const undo = operations.length > 0 && <button type="button" className="git-link git-undo" disabled={busy} data-square-git={busy ? undefined : carried(back)} onClick={() => act(back)}>Undo</button>
  const trash = trashed.length > 0 && <p>{trashed.length === 1 ? `Your version of ${nameOf(trashed[0])} is in the Trash.` : `Your version of ${trashed.length} files is in the Trash.`}</p>
  if (verb === 'git_discard' && !lost && !refused.length) return <div className="git-note git-note-done" role="status">
    <strong>{done.length === 1 ? `${nameOf(done[0])}: changes discarded.` : `Changes discarded in ${done.length} files.`}</strong>{trash}{undo}{close}</div>
  if (verb === 'git_take' && !lost && !refused.length) return <div className="git-note git-note-done" role="status">
    <strong>{nameOf(done[0])}: conflict resolved with one version.</strong>{trash}{undo}{close}</div>
  const codes = new Set(refused.map(({ code }) => code))
  return <div className="git-note git-note-bad" role="alert">
    <strong>{!lost && codes.size === 1 && (refused[0].code === 'stopped' && verb === 'git_commit' ? 'The commit was stopped.' : REFUSED[refused[0].code]) || DOING[verb]}</strong>
    {lost && <p>{lost} The list shows the repository as it is now.</p>}
    {notes}
    {verb === 'git_commit' && !lost && <p>Nothing was committed. Your staged files and your message are kept.</p>}
    {verb === 'git_amend' && !lost && <p>The last commit is the same, and your message is kept.</p>}
    {trash}{undo}{close}</div>
}

const sinceWhen = (since: string | number) => { const said = ago(since); return said && !said.includes('NaN') ? ` (since ${said})` : '' }

/** What the state of the repository means for the next commit. */
function Situation({ status: { repo, conflicts }, committing, onBranch, onAbandon }: { status: GitStatus; committing: boolean; onBranch?: () => void; onAbandon?: () => void }) {
  if (!repo) return null
  const { operation, detached, locked } = repo, left = conflicts.length
  return <>
    {locked && !committing && <div className="git-note" role="status"><strong>Another program is using this repository{sinceWhen(locked.since)}.</strong>
      <p>Finish or close it, then try again. If no other program is running, Git left its file index.lock behind.</p></div>}
    {operation === 'merge' && <div className="git-note" role="status"><p>Merge in progress. {left ? `Resolve the ${left === 1 ? 'file' : `${left} files`} marked “!”, then commit.` : 'All conflicts are resolved. Commit to finish.'}</p>
      {onAbandon && <button type="button" className="git-link" disabled={committing} onClick={onAbandon}>Abandon the merge…</button>}</div>}
    {operation === 'rebase' && <div className="git-note" role="status"><p><b>Rebase in progress.</b> Continue or abort it in a terminal: you cannot commit here meanwhile.</p></div>}
    {(operation === 'cherry-pick' || operation === 'revert') && <div className="git-note" role="status"><p>{operation === 'revert' ? 'Revert' : 'Cherry-pick'} in progress. {left ? 'Resolve the files marked “!”, then commit.' : 'Commit to finish.'}</p></div>}
    {detached && operation !== 'rebase' && <div className="git-note" role="status"><p>You are on a commit, not on a branch. New commits would belong to no branch.</p>
      {onBranch && <button type="button" className="git-link" disabled={committing} onClick={onBranch}>Create a branch here</button>}</div>}
  </>
}

/** The texts that a discard replaced, for as long as Square's journal has them. */
function Discarded({ found: { discards, unreadable }, folder, busy, act, show }: {
  found: GitDiscards; folder: string; busy: boolean; act: (request: GitRequest) => void; show: (operation: string) => void
}) {
  if (!discards.length && !unreadable) return null
  return <details className="git-discarded">
    <summary>Discarded <small>{discards.length}</small></summary>
    <ul>{discards.map(({ operation, path, created, ready }) => {
      const request: GitRequest = { verb: 'git_undo', folder, operations: [operation] }
      return <li key={operation}><span title={path}>{nameOf(path)} <small>{ago(created)}</small></span>
        <button type="button" className="git-link" aria-label={`Show your text of ${path}`} onClick={() => show(operation)}>Show</button>
        {ready && <button type="button" className="git-link" aria-label={`Undo: put your text back in ${path}`} disabled={busy} data-square-git={busy ? undefined : carried(request)} onClick={() => act(request)}>Undo</button>}</li>
    })}</ul>
    {unreadable > 0 && <p>{plural(unreadable, 'entry', 'entries')} of the journal could not be read.</p>}
  </details>
}

/** A question about a branch or the last commit, or a discarded text to read. */
type Dialog = { kind: 'branch' } | { kind: 'amend' | 'uncommit'; last: GitLast } | { kind: 'abandon' } | { kind: 'side'; path: string } | { kind: 'push'; server: GitServer } | { kind: 'text'; path: string; text: string }

/** `review`: the files the Assistant changed, still to read. `graph`: the history, under the list. `marked`: the paths
 * still to read, `made` those of them that a program wrote, `open` the file in front in the notebook, and `onReview` shows one with what keeps or undoes its changes. `menu`: the panel closes once a file is chosen. */
export function GitPanel({ folder, shown, review, graph, marked, made, open = '', onReview, onLeave }: {
  folder: string; shown: boolean; review?: ReactNode; graph?: ReactNode; marked?: ReadonlySet<string>; made?: ReadonlySet<string>; open?: string; onReview?: (path: string) => void; onLeave?: () => void
}) {
  const { repository, shown: now } = useGit(folder, false)  // FolderPanel, which holds the tab, watches it
  useFollow(folder, shown ? repository : null, now?.status ?? null)
  const root = useRef<HTMLDivElement>(null), field = useRef<HTMLTextAreaElement>(null)
  const [asking, setAsking] = useState<'all' | 'push' | 'marks' | GitRow[] | null>(null), [unresolved, setUnresolved] = useState<GitRow | null>(null)
  const [empty, setEmpty] = useState(false)
  const [menu, setMenu] = useState<{ kind: 'more' | 'commit' | 'branches'; from: HTMLElement; branches?: GitBranch[]; error?: string } | null>(null)
  const [dialog, setDialog] = useState<Dialog | null>(null), [typed, setTyped] = useState(''), [, setTypedAgain] = useState(0)
  const result = useRouteValue((route) => route.result), diff = isGitDiff(result) ? parseGitDiff(result) : null
  const status = now?.status ?? null, repo = status?.repo ?? null, committing = !!now?.committing
  const write = status?.state === 'ready' && !now?.error, message = repository?.message ?? ''
  const lines = useMemo(() => status ? GROUPS.flatMap(([group, name]): Line[] => {
    const rows = status[group]
    return rows.length ? [{ key: group, group, name, rows }, ...rows.map((row): Line => ({ key: busyKey(group as GitSide, row.path), group, name, rows, row }))] : []
  }) : [], [status])
  const front = diff ? diff.folder === folder ? busyKey(diff.side, diff.path) : ''
    : open && ((['changes', 'conflicts', 'staged'] as const).flatMap((group) => lines.filter((line) => line.group === group && line.row?.path === open))[0]?.key ?? '')
  // A branch that no server has yet: whether there is a server to publish it on. Nothing is asked of it.
  const unpublished = shown && write && !!repo?.branch && !!repo.head && !repo.upstream ? repo.branch + ' ' + repo.head : ''
  const [publishable, setPublishable] = useState('')
  useEffect(() => {
    if (!unpublished) return
    let mine = true
    readServer(folder).then((server) => { if (mine) setPublishable(server.first || server.commits ? unpublished : '') }, () => { if (mine) setPublishable('') })
    return () => { mine = false }
  }, [unpublished, folder])
  const act = useCallback(async (request: GitRequest) => {
    setMenu(null); setAsking(null); setDialog(null)
    const reply = await repository!.act(request)
    followGitDiff(reply)
    if (reply?.commit && thenPush.current === request) pushNow.current()
    if (reply?.branch?.created) setTyped('')
    // The button pressed may have gone with what it asked.
    if (root.current?.isConnected && document.activeElement === document.body && request.verb !== 'git_stage' && request.verb !== 'git_unstage') field.current?.focus()
  }, [repository])
  /** The commit after which the question about the push comes, and that question. */
  const thenPush = useRef<GitRequest | null>(null), pushNow = useRef(() => {})
  const does = useMemo<Do>(() => ({
    review: onReview && ((path) => { onReview(path); onLeave?.() }),
    act: (request) => void act(request),
    discard: (rows) => setAsking(rows),
    side: ({ path }) => setDialog({ kind: 'side', path }),
    marked: (row) => { setUnresolved(row); setAsking('marks') },
    file: (row) => { openViewer({ kind: 'folder', path: row.path, folder }); onLeave?.() },
    open: (group, row) => {
      if (group === 'outside') return
      if (group === 'conflicts' && row.status === 'C' && row.kind === 'text') openViewer({ kind: 'folder', path: row.path, folder })  // with the marks Git left in it
      else openGitDiff(group === 'staged' ? 'staged' : 'changes', folder, row.path)
      onLeave?.()
    },
  }), [folder, act, onReview, onLeave])
  // A question about files that are gone has no answer to give.
  useEffect(() => { setAsking((asked) => Array.isArray(asked) && status ? asked.flatMap((old) => status.changes.find((row) => row.path === old.path) ?? []) : asked) }, [status])
  useEffect(() => { if (message.trim()) setEmpty(false) }, [message])
  // The last commit is another one now: the question was about the one before.
  useEffect(() => { setDialog((asked) => asked && 'last' in asked && status && asked.last.oid !== status.repo?.head || asked && status && (asked.kind === 'push' && asked.server.head !== status.repo?.head || asked.kind === 'abandon' && status.repo?.operation !== 'merge' || asked.kind === 'side' && !status.conflicts.some((row) => row.path === asked.path && row.sides)) ? null : asked) }, [status])
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  /** Read first, then ask. */
  const askAfter = async <T,>(verb: GitRequest['verb'], read: Promise<T>, then: (found: T) => void) => {
    setMenu(null)
    try { const found = await read; if (mounted.current) then(found) } catch (reason) { repository?.failed(verb, reason) }
  }
  const showText = (operation: string) => void askAfter('git_undo', readDiscarded(folder, operation), ({ path, text }) => setDialog({ kind: 'text', path, text }))
  const resolving = asking === 'marks' && status?.conflicts.find((row) => row.path === unresolved?.path)
  const all = asking === 'all' || asking === 'push', asks = all || !!resolving || Array.isArray(asking) && asking.length > 0

  if (!repository || !now) return null
  const closeDialog = () => setDialog(null)
  const reading = dialog?.kind === 'text' && <Modal title={`Your text of ${nameOf(dialog.path)}`} icon={<UndoIcon size={18} />} wide onClose={closeDialog}>
    <p>As it was in {dialog.path} before the discard.</p>
    <pre className="git-text" tabIndex={0} aria-label="The discarded text">{dialog.text}</pre>
    <div className="modal-actions"><CopyButton text={dialog.text} label="Copy" /><button type="button" className="btn" onClick={closeDialog}>Close</button></div>
  </Modal>
  const discardedTexts = (off: boolean) => now.discards && <Discarded found={off ? { ...now.discards, discards: now.discards.discards.map((one) => ({ ...one, ready: false })) } : now.discards}
    folder={folder} busy={committing || !!now.error} act={(request) => void act(request)} show={showText} />
  const nothing = (what: ReactNode) => <div ref={root} className="git-panel" data-square-git-panel>{review}{what}{discardedTexts(true)}{reading}</div>
  if (!status) return nothing(<p className="explorer-note" role={now.error ? 'alert' : 'status'}>{now.error ? <>{now.error} <button type="button" className="link-btn" onClick={() => void repository.load()}>Try again</button></> : 'Loading…'}</p>)
  if (status.state === 'none' || status.state === 'unavailable') return nothing(<div className="git-note"><strong>{status.state === 'none' ? 'This folder is not a Git repository.' : 'Git cannot be used here.'}</strong>
    <p>{status.note || (status.state === 'none' ? 'Run “git init” in it, in a terminal, to follow its changes here.' : '')}</p>
    {now.error && <p role="alert">{now.error}</p>}
    <button type="button" className="git-link" onClick={() => void repository.load()}>Try again</button></div>)

  const { staged, changes, conflicts, outside } = status, taken = staged.length + outside.length, merging = repo?.operation === 'merge'
  const stageable = changes.filter((row) => row.can_stage && !(row.secret && row.status === 'U')), alone = changes.filter((row) => row.can_stage).length - stageable.length
  const barred = !write || committing || conflicts.length > 0 || repo?.operation === 'rebase' || !taken && !merging && !stageable.length
  const direct = taken > 0 || merging, spoken = !!message.trim()
  const commit: GitRequest = { verb: 'git_commit', folder, index: status.index, all: null }
  const everything = (): GitRequest => ({ verb: 'git_commit', folder, index: status.index, all: itemsOf(stageable) })
  const wordless = () => { setMenu(null); setEmpty(true); field.current?.focus() }
  /** Called in the click, or in Cmd+Enter: the bridge has taken the request then, when there was one to take. */
  const send = () => {
    if (barred) return
    if (!spoken) wordless()
    else if (direct) void act(commit)
    else setAsking('all')
  }
  const label = merging ? 'Commit merge' : taken ? `Commit ${plural(taken, 'staged file')}` : 'Commit'
  const trust: GitRequest | null = status.programs ? { verb: 'git_trust', folder, programs: status.programs } : null, stop: GitRequest = { verb: 'git_stop', folder }
  const { ahead = 0, behind = 0, upstream } = repo ?? {}
  const far = !repo?.branch || !repo.head || status.state !== 'ready' ? '' : !upstream ? 'not published' : ahead || behind ? [ahead && '↑' + ahead, behind && '↓' + behind].filter(Boolean).join(' ') : 'up to date'
  const distance = upstream ? `${plural(ahead, 'commit')} ahead and ${behind} behind ${upstream}, as last fetched: Square contacts the server only when you ask` : 'This branch follows no branch of a server'
  const movable = staged.filter((row) => row.can_unstage)
  const menuItem = (what: string, request: GitRequest | null, onClick: () => void, off = false, hint = '') => <button type="button" role="menuitem" tabIndex={-1} aria-disabled={off || undefined}
    data-square-git={request && !off ? carried(request) : undefined} onClick={() => { if (!off) onClick() }}>{what}{hint && <small>{hint}</small>}</button>
  function menuless(what: string, request: GitRequest | null, onClick: () => void, title?: string) {
    return <button type="button" className="git-commit-apart" title={title} data-square-git={request ? carried(request) : undefined} onClick={onClick}>{what}</button>
  }
  const doing = (what: string, request: GitRequest, items: GitItem[]) => menuItem(what, request, () => void act(request), !write || committing || !items.length)
  const discarded = Array.isArray(asking) ? asking : []
  const fresh = discarded.filter((row) => row.status === 'U').length, first = discarded[0], one = discarded.length === 1 ? nameOf(first.path) : ''
  const lost = discarded.filter((row) => row.status !== 'U' && row.status !== 'D'), kept = lost.every((row) => row.kind === 'text')
  const target = one && (staged.some((row) => row.path === first.path) ? 'its staged version' : 'its last committed version')
  const said = !one ? (fresh ? `${plural(fresh, 'new file')} ${fresh === 1 ? 'goes' : 'go'} to the Trash. ` : '') + 'The others go back to their staged version, or else to the last committed one.'
    : fresh ? 'Git does not follow this file yet. You can put it back from the Trash.' : first.status === 'D' ? `The file comes back in ${target}.`
      : `The file goes back to ${target}. ${kept ? 'You can undo this.' : 'Yours goes to the Trash.'}`
  const cancel = () => { setAsking(null); requestAnimationFrame(() => { if (document.activeElement === document.body) field.current?.focus() }) }
  /** The button of an answer carries its request, as any other. */
  const answer = (what: string, request: GitRequest, off = false, push = false) => <button type="button" className="btn btn-primary" disabled={off || !write || committing}
    data-square-git={off || !write || committing ? undefined : carried(request)} onClick={() => { if (push) thenPush.current = request; void act(request) }}>{what}</button>
  const question = !asks ? null : <Modal title={all ? 'Nothing is staged.' : resolving ? `Mark ${nameOf(resolving.path)} as resolved?` : one ? fresh ? `Move ${one} to the Trash?` : first.status === 'D' ? `Restore ${one}?` : `Discard the changes in ${one}?` : `Discard the changes in ${discarded.length} files?`}
    icon={all || resolving ? <BranchIcon size={18} /> : <UndoIcon size={18} />} onClose={cancel}>
    <p>{all ? <>Stage {stageable.length === 1 ? 'the only change' : `all ${stageable.length} changes`} and commit?{alone > 0 && ` Not ${plural(alone, 'new file')} that may hold secrets: stage ${alone === 1 ? 'it' : 'them'} one by one if you mean to.`}</>
      : resolving ? 'The marks of the conflict (<<<<<<<) are still in this file. It would be committed with them.' : said}</p>
    <div className={'modal-actions' + (all ? ' git-default' : '')}>
      {all && answer(asking === 'push' ? 'Stage all, commit and push…' : 'Stage all and commit', everything(), barred || !spoken, asking === 'push')}
      <button type="button" className="btn" onClick={cancel}>Cancel</button>
      {resolving ? answer('Mark as resolved', { verb: 'git_stage', folder, items: itemsOf([resolving]) })
        : !all && answer(one ? fresh ? 'Move to Trash' : first.status === 'D' ? 'Restore' : 'Discard' : 'Discard', { verb: 'git_discard', folder, items: itemsOf(discarded) })}
    </div>
  </Modal>
  const last = dialog && 'last' in dialog ? dialog.last : null, held = !!last?.pushed.length, off = !write || committing
  const newBranch = () => { setMenu(null); setDialog({ kind: 'branch' }) }
  const askLast = (kind: 'amend' | 'uncommit') => void askAfter(kind === 'amend' ? 'git_amend' : 'git_uncommit', readLastCommit(folder), (found) => {
    if (kind === 'amend' && repository.amending?.oid !== found.oid) repository.amending = { oid: found.oid, text: found.message.trimEnd() }
    setTypedAgain((n) => n + 1); setDialog({ kind, last: found })
  })
  const openBranches = (from: HTMLElement) => {
    if (menu) { setMenu(null); return }
    void readBranches(folder).then(({ branches }) => ({ branches }), (reason) => ({ error: String((reason as Error)?.message ?? reason) }))
      .then((found) => { if (mounted.current && from.isConnected) setMenu({ kind: 'branches', from, ...found }) })
  }
  const createBranch: GitRequest = { verb: 'git_branch', folder, head: repo?.head ?? null }
  const amend: GitRequest = { verb: 'git_amend', folder, index: status.index, pushed: held }, undoLast: GitRequest = { verb: 'git_uncommit', folder, index: status.index, pushed: held }
  const amended = repository.amending?.text ?? ''
  const warned = last && <>
    {held && <p className="git-warned"><b>This commit is already on {last.pushed.join(', ')}.</b> Others may have it. Your branch and the server’s will then differ, and Git will refuse a plain push.</p>}
    {last.parents > 1 && dialog?.kind === 'uncommit' && <p className="git-warned">It is a merge: you go back to just before its commit. Commit again to finish it, or abandon the merge.</p>}</>
  const touched = [...new Set([...conflicts, ...staged, ...outside].map(({ path }) => path))].sort()
  const sided = dialog?.kind === 'side' ? conflicts.find((row) => row.path === dialog.path) : undefined
  const takes = (side: 'ours' | 'theirs', row: GitRow): GitRequest => ({ verb: 'git_take', folder, side, items: itemsOf([row]) })
  const fetch: GitRequest = { verb: 'git_fetch', folder }, pull: GitRequest = { verb: 'git_pull', folder, head: repo?.head ?? '' }
  const askPush = () => void askAfter('git_push', readServer(folder), (server) => {
    if (!server.first && !server.commits) repository.failed('git_push', server.behind ? `${server.remote} has ${plural(server.behind, 'commit')} that you do not have, and you have none to send.` : `${server.name} on ${server.remote} already has all of this branch, as last fetched.`)
    else if (server.behind) repository.failed('git_push', `${server.remote} has ${plural(server.behind, 'commit')} that your branch does not have. Pull first. Square never pushes by force.`)
    else setDialog({ kind: 'push', server })
  })
  pushNow.current = askPush
  // What the branch and its server do not share, one click away; the menu has them all the same.
  const apart = off || !repo?.branch || !repo.head || repo.operation ? null
    : !upstream ? publishable === unpublished && publishable ? menuless('Publish branch…', null, askPush) : null
      : ahead ? menuless(`Push ↑${ahead}${behind ? ` ↓${behind}` : ''}`, null, askPush, `${plural(ahead, 'commit')} to push to ${upstream}. Square shows where before it sends`)
        : behind ? menuless(`Pull ↓${behind}`, pull, () => void act(pull), `${plural(behind, 'commit')} to pull from ${upstream}`) : null
  // What the commit would take and the reader has not looked at. It does not hold the commit back.
  const unread = [...new Set((direct ? [...staged, ...outside] : stageable).map(({ path }) => path))].filter((path) => marked?.has(path) && !made?.has(path))
  const asked = dialog?.kind === 'branch' ? <Modal title="Create a branch" icon={<BranchIcon size={18} />} onClose={closeDialog}>
      <p>It starts at the {repo?.head ? 'current' : 'first'} commit. Your changes stay as they are.</p>
      <input className="git-name" data-square-git-branch value={typed} aria-label="Name of the branch" placeholder="Name" autoComplete="off" autoCapitalize="off" spellCheck={false}
        onChange={(event) => setTyped(event.target.value.replace(/\s/g, '-'))}
        onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); if (typed && !off && !event.repeat) void act(createBranch) } }} />
      <div className="modal-actions"><button type="button" className="btn" onClick={closeDialog}>Cancel</button>{answer('Create branch', createBranch, !typed)}</div>
    </Modal>
    : dialog?.kind === 'amend' ? <Modal title="Replace the last commit?" icon={<BranchIcon size={18} />} onClose={closeDialog}>
      <p>{taken ? `The ${taken === 1 ? 'staged file goes' : `${taken} staged files go`} into it.` : 'Nothing is staged: only its message changes.'}</p>
      <textarea className="git-message git-amended" data-square-git-message aria-label="Message of the last commit" rows={4} value={amended}
        onChange={(event) => { repository.amending = { oid: last!.oid, text: event.target.value }; setTypedAgain((n) => n + 1) }}
        onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) { event.preventDefault(); if (amended.trim() && !off && !event.repeat) void act(amend) } }} />
      {warned}
      <div className="modal-actions"><button type="button" className="btn" onClick={closeDialog}>Cancel</button>{answer('Replace commit', amend, !amended.trim())}</div>
    </Modal>
    : dialog?.kind === 'uncommit' ? <Modal title="Undo the last commit?" icon={<UndoIcon size={18} />} onClose={closeDialog}>
      <p>“<b>{last!.subject}</b>” leaves the branch. All it held stays staged, and your files do not change.</p>
      {warned}
      <div className="modal-actions"><button type="button" className="btn" onClick={closeDialog}>Cancel</button>{answer('Undo commit', undoLast)}</div>
    </Modal>
    : dialog?.kind === 'abandon' ? <Modal title="Abandon the merge?" icon={<UndoIcon size={18} />} onClose={closeDialog}>
      <p>{touched.length === 1 ? 'This file goes' : `These ${touched.length} files go`} back to your last commit, without what the merge brought or what you changed in {touched.length === 1 ? 'it' : 'them'} since:</p>
      <ul className="git-names">{touched.map((path) => <li key={path}>{path}</li>)}</ul>
      <p>Square first keeps a copy of them in Git’s stash, and then says how to bring it back.</p>
      <div className="modal-actions"><button type="button" className="btn" onClick={closeDialog}>Cancel</button>{answer('Abandon the merge', { verb: 'git_abort', folder, index: status.index })}</div>
    </Modal>
    : dialog?.kind === 'side' && sided?.sides ? <Modal title={`Which version of ${nameOf(sided.path)}?`} icon={<SideBySideIcon size={18} />} onClose={closeDialog}>
      <p>It replaces the whole file, and the conflict is resolved. {sided.kind === 'text' ? 'What the file holds now is given back by Undo, or goes to the Trash if Undo cannot.' : 'What the file holds now goes to the Trash if it is another version.'}</p>
      <div className="modal-actions"><button type="button" className="btn" onClick={closeDialog}>Cancel</button>
        {(['theirs', 'ours'] as const).map((side) => <button key={side} type="button" className="btn" disabled={off} data-square-git={off ? undefined : carried(takes(side, sided))} onClick={() => void act(takes(side, sided))}>
          {side === 'ours' ? 'Mine' : 'Theirs'}{sided.sides![side] ? '' : ' (delete the file)'}</button>)}</div>
    </Modal>
    : dialog?.kind === 'push' ? <Modal title={dialog.server.first ? `Publish the branch ${dialog.server.branch}?` : `Push ${plural(dialog.server.commits, 'commit')}?`} icon={<BranchIcon size={18} />} onClose={closeDialog}>
      <p>{dialog.server.first ? <>This creates the branch <b>{dialog.server.name}</b> on <b>{dialog.server.remote}</b>, where Square has not seen it yet, with {plural(dialog.server.commits, 'commit')} that {dialog.server.commits === 1 ? 'is' : 'are'} on none of its branches.{dialog.server.follow && ' Your branch then follows it.'}</>
        : <>From your branch <b>{dialog.server.branch}</b> to the branch <b>{dialog.server.name}</b> on <b>{dialog.server.remote}</b>.</>} Whoever can read this server will see {dialog.server.commits === 1 ? 'it' : 'them'}.</p>
      <ul className="git-names">{dialog.server.addresses.map((address, i) => <li key={i}>{address}</li>)}</ul>
      <p>Nothing is ever pushed by force: if the server has commits that you do not have, it refuses.</p>
      <div className="modal-actions"><button type="button" className="btn" onClick={closeDialog}>Cancel</button>
        {answer(dialog.server.first ? 'Publish' : 'Push', { verb: 'git_push', folder, remote: dialog.server.remote, to: dialog.server.to, addresses: dialog.server.addresses, seal: dialog.server.seal, head: dialog.server.head })}</div>
    </Modal> : null
  const branchName = <strong title={repo?.detached ? 'Detached HEAD' : 'Branch ' + (repo?.branch ?? '')}>{repo?.branch ?? (repo?.head ? 'Detached at ' + repo.head.slice(0, 7) : 'No branch')}</strong>
  return <div ref={root} className="git-panel" data-square-git-panel>
    {review}
    <div className="git-branch">
      <BranchIcon size={16} />
      {write ? <button type="button" className="git-branch-name" disabled={committing} aria-label={`Branch ${repo?.branch ?? 'none'}: change it`} aria-haspopup="menu" aria-expanded={menu?.kind === 'branches'}
        onClick={(event) => openBranches(event.currentTarget)}>{branchName}<ChevronIcon size={12} /></button> : branchName}
      <small title={far ? distance : undefined}>{repo?.head ? far : 'no commit yet'}</small>
      {write && <button type="button" className="git-tool" aria-label="More Git actions" title="More Git actions" aria-haspopup="menu" aria-expanded={menu?.kind === 'more'}
        onClick={(event) => { const from = event.currentTarget; setMenu(menu ? null : { kind: 'more', from }) }}><MoreIcon size={16} /></button>}
    </div>
    {now.error && <div className="git-note git-note-bad" role="alert"><p>{now.error}</p><button type="button" className="git-link" onClick={() => void repository.load()}>Try again</button></div>}
    {status.state === 'untrusted' && <div className="git-note git-trust">
      <strong>Turn on Git for this folder?</strong>
      {status.changed && <p><b>It was on, but the settings or the programs of this repository changed since.</b></p>}
      <p>You will be able to stage and commit here, with your own Git settings. Git may then run programs that this repository chose, such as a check before each commit: turn it on only if you trust it.</p>
      <p>Square asks again when its settings or its hooks change, not when a script that they call does. What a hook leaves running in the background is stopped when Git ends.</p>
      <p>Until then, this list can only be read.</p>
      {trust ? <button type="button" className="btn btn-small btn-primary" disabled={!!now.error} data-square-git={carried(trust)} onClick={() => void act(trust)}>Turn on Git</button>
        : <p><b>Git cannot be turned on here.</b> {status.note}</p>}</div>}
    <Situation status={status} committing={committing} onBranch={write ? newBranch : undefined} onAbandon={write ? () => setDialog({ kind: 'abandon' }) : undefined} />
    {status.problems.length > 0 && <details className="git-note"><summary>{plural(status.problems.length, 'item')} could not be read</summary>
      {status.problems.map((problem, i) => <p key={i}>{typeof problem === 'string' ? problem : <>{problem.path && <b>{problem.path}: </b>}{problem.note}</>}</p>)}</details>}
    {now.outcome && <Outcome outcome={now.outcome} folder={folder} busy={!write || committing} act={(request) => void act(request)} onClose={repository.dismiss} />}
    {status.state === 'ready' && <>
      <textarea ref={field} className="git-message" data-square-git-message data-square-git={!barred && spoken && direct ? carried(commit) : undefined} value={message} readOnly={committing} rows={2}
        aria-label="Commit message" aria-invalid={empty || undefined} aria-describedby={empty ? 'git-message-empty' : undefined}
        placeholder={`Message (${MAC ? '⌘Enter' : 'Ctrl+Enter'} to commit${repo?.branch ? ` on “${repo.branch}”` : ''})`} onChange={(event) => repository.write(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || !event.metaKey && !event.ctrlKey || event.nativeEvent.isComposing) return
          event.preventDefault(); event.stopPropagation()
          if (!event.repeat) send()
        }} />
      {empty && <p id="git-message-empty" className="git-missing" role="alert">Write a message first.</p>}
      {unread.length > 0 && !committing && <p className="git-unread" role="status">{plural(unread.length, 'file')} not reviewed yet{onReview && <> · <button type="button" className="git-link" title={unread.join('\n')} onClick={() => does.review!(unread[0])}>Review</button></>}</p>}
      <div className="git-commit">
        <button type="button" className="git-commit-main" disabled={barred && !committing} aria-disabled={committing || undefined} data-square-git={!barred && spoken && direct ? carried(commit) : undefined} onClick={send}>{committing ? now.doing && RUNNING[now.doing] || 'Committing…' : label}</button>
        {committing ? <button type="button" className="git-commit-stop" disabled={now.stopping} data-square-git={carried(stop)} onClick={() => void act(stop)}>{now.stopping ? 'Stopping…' : 'Stop'}</button>
          : <button type="button" className="git-commit-more" disabled={off} aria-label="More commit actions" title="More commit actions" aria-haspopup="menu" aria-expanded={menu?.kind === 'commit'}
            onClick={(event) => { const from = event.currentTarget; setMenu(menu ? null : { kind: 'commit', from }) }}><ChevronIcon size={14} /></button>}
        {!committing && apart}
      </div>
      {committing && <p className="git-running" role="status">{now.doing && ON_LINE.includes(now.doing) ? 'Waiting for the server.' : 'A check of this repository may be running.'} What it prints is shown when it ends.</p>}
    </>}
    {lines.length > 0 ? <Lines lines={lines} folder={folder} write={write} busy={now.busy} frozen={committing} marked={marked} does={does} onEmpty={() => field.current?.focus()}
      front={front} />
      : <p className="git-empty">{repo?.head ? 'Everything is committed.' : 'There is nothing to commit yet.'}</p>}
    {discardedTexts(false)}
    {graph}
    {question}
    {asked}
    {reading}
    {menu && <Menu from={menu.from} label={menu.kind === 'more' ? 'More Git actions' : menu.kind === 'branches' ? 'Branches' : 'More commit actions'} onClose={(focus) => { setMenu(null); if (focus) menu.from.focus() }}>
      {menu.kind === 'more' ? <>
        {doing('Stage all changes', { verb: 'git_stage', folder, items: itemsOf(stageable) }, stageable)}
        {doing('Unstage all changes', { verb: 'git_unstage', folder, items: itemsOf(movable) }, movable)}
        {menuItem('Fetch', fetch, () => void act(fetch), off)}
        {menuItem('Pull', pull, () => void act(pull), off || !upstream || !repo?.head || !!repo.operation)}
        {menuItem(upstream || !repo?.branch ? 'Push…' : 'Publish branch…', null, askPush, off || !repo?.branch || !repo.head)}
      </> : menu.kind === 'branches' ? <>
        {menu.error && <p className="git-menu-note" role="alert">{menu.error}</p>}
        <div className="git-branches">{menu.branches?.map(({ name, elsewhere }) => {
          const current = !repo?.detached && name === repo?.branch, request: GitRequest = { verb: 'git_switch', folder, branch: name }
          return <button key={name} type="button" role="menuitemradio" tabIndex={-1} aria-checked={current} title={elsewhere ? `${name}, open in ${elsewhere}` : name}
            data-square-git={current || off ? undefined : carried(request)} onClick={() => { if (current) { setMenu(null); menu.from.focus() } else if (!off) void act(request) }}>
            <span>{name}</span>{' '}{current ? <small>current</small> : elsewhere && <small>open in {nameOf(elsewhere)}</small>}</button>
        })}</div>
        {menuItem('Create branch…', null, newBranch, off || !!repo?.operation)}
      </> : <>
        {menuItem('Commit', spoken && direct ? commit : null, () => { setMenu(null); send() }, barred, MAC ? '⌘Enter' : 'Ctrl+Enter')}
        {menuItem('Commit and push…', spoken && direct ? commit : null, () => { if (!spoken) wordless(); else { thenPush.current = commit; if (direct) void act(commit); else { setMenu(null); setAsking('push') } } }, barred || !repo?.branch)}
        {menuItem('Stage all and commit', spoken ? everything() : null, () => { if (spoken) void act(everything()); else wordless() }, barred || !stageable.length)}
        {menuItem('Amend last commit…', null, () => askLast('amend'), off || !repo?.head || !!repo.operation)}
        {menuItem('Undo last commit…', null, () => askLast('uncommit'), off || !repo?.head || !!repo.operation)}
      </>}
    </Menu>}
  </div>
}

/** Nothing announces a change on the disk. While the panel is on screen it looks at the metadata of the repository and of
 * the folders whose files are listed, and reads the state again only when they changed. */
function useFollow(folder: string, repository: Repository | null, status: GitStatus | null) {
  const seen = useRef('')
  const look = useEffectEvent(async () => {
    if (!repository) return
    const paths = status ? [...status.staged, ...status.changes, ...status.conflicts].map(({ path }) => folderOf(path)) : []
    let stamp = ''
    try { const { levels, git } = await folderStamp([...new Set(['', ...paths])], folder); stamp = JSON.stringify([levels, git]) } catch { /* reading says what is wrong */ }
    // Taken before the state is read: what changes in between is seen next time.
    const other = stamp !== seen.current || !stamp
    seen.current = stamp
    if (other) await repository.load()
  })
  useEffect(() => {
    if (!repository) return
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
  }, [repository])
}
