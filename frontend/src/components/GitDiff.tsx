// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// The changes of one file of the linked folder, staged or not, to read in a tab of the notebook (ResultPanel). Opened
// from GitPanel.tsx, in the desktop app only. The two versions come from Git (git.ts); the diff is that of the changes
// edited in place (editor/DiffEditor.tsx), here read only.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FOLDER_RELINKED, placeNow } from '../folder'
import { busyKey, carried, parseGitDiff, readGitDiff, useGit, type GitDiff, type GitRequest } from '../git'
import { loadDiffEditor } from '../editor/FileEditor'
import type { Block, Compared, DiffHandle, Fold } from '../editor/DiffEditor'
import { useInFront } from '../keptTabs'
import { closeFile, openViewer } from '../router'
import { ViewerHead, ViewerPanel } from '../views/FileView'
import { chosenLayout, LAYOUT, useSplit, type Layout } from './Changes'
import { ErrorNote, Loading } from './common'
import { followGitDiff } from './GitPanel'

/** Unchanged lines shown on each side of a change, as in the other diffs (revisions.py). */
const AROUND = 3

/** The two versions as the diff editor takes them. */
async function compare(before: string, now: string): Promise<Compared> {
  const [{ Chunk }, { Text }] = await Promise.all([import('@codemirror/merge'), import('@codemirror/state')])
  const A = Text.of(before.split('\n')), B = Text.of(now.split('\n'))
  const lines = (doc: typeof A, from: number, to: number) => {
    const first = doc.lineAt(Math.min(from, doc.length)).number - 1
    return { from: first, to: from === to ? first : doc.lineAt(Math.min(to - 1, doc.length)).number }
  }
  // The precision of the diff editor's own comparison (DiffEditor.tsx).
  const blocks: Block[] = Chunk.build(A, B, { scanLimit: 500 }).map((chunk) => ({ a: lines(A, chunk.fromA, chunk.toA), b: lines(B, chunk.fromB, chunk.toB) }))
  const folds: Fold[] = []
  const between = (a: number, b: number, end: number, first: boolean, last: boolean) => {
    const from = first ? 0 : AROUND, count = end - a - from - (last ? 0 : AROUND)
    if (count > 1) folds.push({ a: a + from, b: b + from, count })
  }
  blocks.forEach((block, i) => between(blocks[i - 1]?.a.to ?? 0, blocks[i - 1]?.b.to ?? 0, block.a.from, !i, false))
  const last = blocks.at(-1)
  if (last) between(last.a.to, last.b.to, A.lines, false, true)
  return { before, now, blocks, folds }
}
const plain = (text: string | null) => (text ?? '').replace(/\r\n?/g, '\n')  // as the editor holds it

type Read = GitDiff & { compared: Compared | null; Editor: Awaited<ReturnType<typeof loadDiffEditor>> }
export function GitDiffPanel({ id }: { id: string }) {
  const asked = parseGitDiff(id), { side } = asked
  // The folder may have been linked again since.
  const [, again] = useState(0)
  useEffect(() => { const tell = () => again((n) => n + 1); window.addEventListener(FOLDER_RELINKED, tell); return () => window.removeEventListener(FOLDER_RELINKED, tell) }, [])
  const { folder, path } = placeNow(asked.folder, asked.path), name = path.split('/').pop()!
  const front = useInFront(), { repository, shown } = useGit(folder, front)
  const status = shown?.status ?? null, row = status?.[side].find((item) => item.path === path)
  const [read, setRead] = useState<Read | null>(null)
  const [error, setError] = useState('')
  const [round, setRound] = useState(0)
  const wanted = !status ? null : row ? row.digest : ''  // null: not known yet; '': no change on this side
  useEffect(() => {
    if (!front || !wanted || read?.digest === wanted && read.folder === folder && !round) return
    let mine = true
    const ask = async () => {
      const got = await readGitDiff(folder, path, side).catch(() => readGitDiff(folder, path, side))
      const before = plain(got.before), after = plain(got.after)
      const [compared, Editor] = got.note !== null || before === after ? [null, undefined] : await Promise.all([compare(before, after), loadDiffEditor()])
      if (mine) { setRead({ ...got, compared, Editor }); setError(''); setRound(0) }
    }
    ask().catch((reason) => { if (mine) setError(typeof reason === 'string' ? reason : (reason as Error).message) })
    return () => { mine = false }
  }, [front, wanted, folder, path, side, round])

  const box = useRef<HTMLDivElement>(null), editor = useRef<DiffHandle>(null), top = useRef(0)
  const [layout, setLayout] = useState(chosenLayout), split = useSplit(box, null, layout)
  const choose = (value: Layout) => { setLayout(value); try { localStorage.setItem(LAYOUT, value) } catch { /* for this file only */ } }
  const [blocks, setBlocks] = useState<Block[]>([])
  // Another version of the file: read on from the same place.
  useLayoutEffect(() => { if (box.current) box.current.scrollTop = top.current }, [read])
  const added = blocks.reduce((sum, { b }) => sum + b.to - b.from, 0), removed = blocks.reduce((sum, { a }) => sum + a.to - a.from, 0)
  const gone = wanted === '', shownDiff = !gone && read?.compared && read.Editor
  const between = side === 'staged' ? 'Last commit ↔ staged' : status?.staged.some((item) => item.path === path) ? 'Staged ↔ on disk' : 'Last commit ↔ on disk'
  // What is staged is what is shown.
  const back = side === 'staged', can = status?.state === 'ready' && !shown?.error && !shown?.committing && !!row && (back ? row.can_unstage : row.can_stage) && read?.digest === row.digest
  const request: GitRequest = { verb: back ? 'git_unstage' : 'git_stage', folder, items: [{ path, digest: read?.digest ?? '' }] }
  const busy = !!shown?.busy.has(busyKey(side, path))
  const opens = !gone && !!row && row.status !== 'D' && ['text', 'binary', 'large'].includes(row.kind)
  const { Editor, compared } = read ?? {}
  return <ViewerPanel label={'Changes in ' + name}>
    <ViewerHead name={name} title={path} onClose={closeFile}
      meta={<>{between}{shownDiff && <>{' · '}<span className="changes-added">+{added}</span> <span className="changes-removed">−{removed}</span></>}</>} tools={<>
        <span className="segmented changes-layout" role="group" aria-label="Layout of the changes">
          <button type="button" aria-pressed={!split} onClick={() => choose('inline')}>Inline</button>
          <button type="button" aria-pressed={split} onClick={() => choose('split')}>Side by side</button>
        </span>
        {opens && <button type="button" className="btn btn-small" title="Open the file in its own tab" onClick={() => openViewer({ kind: 'folder', path, folder })}>Open file</button>}
        {can && <button type="button" className="btn btn-small" aria-disabled={busy || undefined} data-square-git={busy ? undefined : carried(request)}
          onClick={() => { if (!busy) void repository!.act(request).then(followGitDiff) }}>{back ? 'Unstage' : 'Stage'}</button>}
      </>} />
    <div ref={box} className="file-view changes-view git-diff" role="region" tabIndex={0} aria-label="The file with its changes" onScroll={(event) => { top.current = event.currentTarget.scrollTop }}>
      <ErrorNote>{error || shown?.error}</ErrorNote>
      {gone ? <p className="git-diff-none">Nothing left to show for {name}.<br />Choose another file in Changes.</p>
        : !read ? !error && !shown?.error && <Loading />
        : read.note !== null ? <p className="changes-state">{read.note}</p>
        : !compared ? <p className="changes-state">The text is the same. Only its line breaks, its name or its permissions changed.</p>
        : Editor ? <Editor key={read.digest} split={split} name={name} value={compared.now} readOnly onChange={() => {}} compared={compared} server={compared.blocks} onBlocks={setBlocks} diff={editor} />
        : <ErrorNote>The changes could not be drawn. Reload the page to try again.</ErrorNote>}
      {error && <button type="button" className="btn btn-small" onClick={() => { setError(''); setRound((n) => n + 1) }}>Try again</button>}
    </div>
  </ViewerPanel>
}
