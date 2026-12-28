// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// A commit that the Assistant suggested, under its reply (square_commit.py), in the desktop app only. A message alone goes to
// the field of Changes, never over one that is there. With files it is a card: the reader's click on Commit makes the
// commit, by the same signed request as in Changes (git.ts), and nothing else does. The message is the reader's to edit.

import { useEffect, useState } from 'react'
import { hasFolder, placeNow } from '../folder'
import { plural } from '../format'
import { carried, itemsOf, useGit, type GitReply, type GitRequest, type GitRow } from '../git'
import { useInFront } from '../keptTabs'
import { Collapse, CopyButton } from './common'
import './CommitCard.css'

/** Kept while the page is open: a reply can leave the screen and come back. */
const typed = new Map<string, string>(), made = new Map<string, GitReply>(), given = new Map<string, string>()

export function CommitCard({ id, folder: from, message, error }: { id: string; folder: string; message: string; error: string }) {
  const { folder } = placeNow(from, ''), front = useInFront(), [, again] = useState(0)
  const [over, setOver] = useState(!id || !hasFolder())  // not the last suggestion any more, or never one
  const { repository, shown } = useGit(from ? folder : undefined, front && !over)
  const status = shown?.status, proposal = status?.proposal?.id === id ? status.proposal : null
  const subject = message.trim().split('\n')[0]
  useEffect(() => { if (status && !proposal) setOver(true) }, [status, proposal])
  useEffect(() => {
    if (!repository || over) return
    const look = () => { void repository.load() }
    window.addEventListener('square-command-changed', look)
    return () => window.removeEventListener('square-command-changed', look)
  }, [repository, over])
  const alone = !!proposal && !proposal.files
  useEffect(() => {
    if (!alone || given.has(id) || !repository || repository.shown.typed !== null) return
    given.set(id, '')
    repository.write(proposal.message)
    again((n) => n + 1)
  }, [alone, id, repository])

  if (error) return <p className="tool-step tool-line">No commit suggested · {error}</p>
  const reply = made.get(id), done = reply?.commit
  if (done) return <p className="tool-step tool-line" role="status">Committed{reply.status.repo?.branch ? ' on ' + reply.status.repo.branch : ''}: {done.subject}{done.differs && ' · It does not hold exactly what was shown. Read it before you share it.'}</p>
  if (!proposal || !repository || !status || !shown) return <Collapse className="tool-step" summary={<span className="tool-line">Commit suggested · {subject}</span>}>
    <pre className="plain">{message}</pre></Collapse>
  if (!proposal.files) {
    const before = given.get(id), swap = (text: string, kept: string | undefined) => { if (kept === undefined) given.delete(id); else given.set(id, kept); repository.write(text); again((n) => n + 1) }
    return <div className="commit-card">
      <strong>Suggested commit message</strong>
      <pre className="plain">{proposal.message}</pre>
      <p>{before === undefined ? 'You already have a message in Changes, so it was left as it is.' : 'It is in the message field of Changes.'}</p>
      <div className="commit-card-acts"><CopyButton text={proposal.message} label="Copy" />
        {before === undefined ? <button type="button" className="btn btn-small" onClick={() => swap(proposal.message, repository.message)}>Use this one instead</button>
          : before && <button type="button" className="btn btn-small" onClick={() => swap(before, undefined)}>Put mine back</button>}</div>
    </div>
  }
  const text = typed.get(id) ?? proposal.message, taken: Pick<GitRow, 'path' | 'status'>[] = [...status.staged, ...status.outside]
  const files = [...new Map([...taken, ...proposal.files].map((file) => [file.path, file])).values()]
  const parts = new Set(status.staged.map(({ path }) => path)), whole = new Set(proposal.files.map(({ path }) => path).filter((path) => parts.has(path)))
  const request: GitRequest = { verb: 'git_commit', folder, index: proposal.index, all: proposal.files.length ? itemsOf(proposal.files as GitRow[]) : null }
  const off = !!proposal.stale || shown.committing || !!shown.error || !text.trim()
  const send = async () => {
    if (off) return
    const reply = await repository.act(request, true)
    if (reply) made.set(id, reply)
    again((n) => n + 1)
  }
  return <div className="commit-card" role="group" aria-label="Suggested commit">
    <strong>Commit {plural(files.length, 'file')}{status.repo?.branch ? <> on <bdi>{status.repo.branch}</bdi></> : ''}?</strong>
    <ul>{files.map(({ path, status }) => <li key={path}><span>{path}{whole.has(path) && <strong> · with the changes you left unstaged</strong>}</span><em aria-hidden="true">{status}</em></li>)}</ul>
    <textarea data-square-git-message aria-label="Message of the suggested commit" rows={3} value={text} readOnly={shown.committing}
      onChange={(event) => { typed.set(id, event.target.value); again((n) => n + 1) }}
      onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) { event.preventDefault(); if (!event.repeat) void send() } }} />
    {reply?.refused.map(({ path, note }, i) => <p key={i} role="alert">{path && <b>{path}: </b>}{note}</p>)}
    {reply?.output && <pre className="plain" tabIndex={0}>{reply.output}</pre>}
    {/* A commit that a hook refused leaves its files staged: the card goes out by its own try, and says why. */}
    {proposal.stale && <p role="status">{proposal.stale} Nothing can be committed from this card any more: copy your message and finish in Changes.</p>}
    <div className="commit-card-acts"><button type="button" className="btn btn-small btn-primary" disabled={off} data-square-git={off ? undefined : carried(request)} onClick={() => void send()}>{shown.committing ? 'Committing…' : 'Commit'}</button>
      <CopyButton text={text} label="Copy the message" /></div>
  </div>
}
