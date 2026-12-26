// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { Fragment, useState, type ReactNode } from 'react'
import { Collapse } from '../components/common'
import { Glyph } from '../components/Glyph'
import { loadDraft, saveDraft } from '../drafts'
import { callName, coverOf, LISTED_CALLS, workerName } from '../modeCalls'
import { CloseIcon, MenuIcon, SearchIcon } from '../components/Icons'
import { ScrollThumb } from '../components/ScrollThumb'
import { Square, type Variant } from '../components/Square'
import { goStart, href } from '../router'
import { useApp } from '../store'
import { guideOf } from '../workerGuide'
import { givesWay, partName, SEVERAL, TASKS, type Doer, type Task } from '../whatItCanDo'

/** Who does a task: each worker by its one name and, when it can be called, its @; the other parts by name. */
export function DoneBy({ by }: { by: Doer[] }) {
  const callable = (doer: Doer) => LISTED_CALLS.some((call) => call.mode === doer)
  return <>Done by {by.map((doer, index) => <Fragment key={doer}>{index > 0 && ', '}
    {partName(doer) || <>{workerName(doer)}{callable(doer) && <> <code>@{callName(doer)}</code></>}</>}
  </Fragment>)}</>
}

/** The marks of the cards, the pages, the lists and the lines of a reply (Square.tsx), each with what it says. */
const SQUARES: [Variant, string][] = [
  ['running', 'At work'], ['waiting', 'Waiting for its turn'], ['paused', 'Paused: Resume continues it'], ['ready', 'Not started'],
  ['complete', 'Finished'], ['reviewed', 'Checked by a model, which found nothing wrong'], ['gap', 'Checked: a gap or an objection was found'],
  ['refuted', 'The statement is refuted'], ['uncertain', 'Checked, and not settled'], ['partial', 'Finished in part: the page says what is missing'], ['limited', 'A partial result'],
  ['spent', 'Stopped, or not needed'], ['read', 'Only read by the Assistant'], ['error', 'Stopped by an error'], ['halted', 'A calculation that failed, or a search that could not verify its report'],
]

/** The words of a search, each to be found in an example (or in what is said of the workers of its task). */
const words = (query: string) => query.toLocaleLowerCase().split(' ').filter(Boolean)
const holds = (text: string, query: string[]) => query.every((word) => text.toLocaleLowerCase().includes(word))
const doers = (task: Task) => task.by.map((doer) => partName(doer) || [workerName(doer), callName(doer), guideOf(doer)?.does, guideOf(doer)?.get, guideOf(doer)?.how].join(' ')).join(' ')

/** Tips: what Square Harness can do, by task: the start page's tasks, each with its examples and the workers that do it, then
 * requests that join several. Each example can be tried: it goes into a new conversation's message box, to be changed
 * before it is sent. A search looks through every example; a task whose workers match shows whole. Laid out as a
 * conversation: the same title bar (title on the column's edge, Feedback without a frame) and the same centred column. */
export function AboutView({ actions, onMenu }: { actions?: ReactNode; onMenu?: () => void }) {
  const app = useApp()
  const build = (window as Window & { squareDesktopBuild?: string }).squareDesktopBuild
  const [query, setQuery] = useState('')
  const search = words(query)
  const shown = [...TASKS, SEVERAL].map((task) => {
    const examples = search.length ? task.examples.filter((example) => holds(example + ' ' + task.name, search)) : task.examples
    return { task, examples: examples.length || !search.length ? examples : holds(doers(task), search) ? task.examples : [] }
  }).filter(({ examples }) => examples.length)
  // A new conversation in the project open in the list, as New conversation starts it.
  const project = app.projects?.some((item) => item.id === app.projectFilter) ? app.projectFilter : null
  const tryIt = (example: string) => {
    // A new conversation has one message box: what was written there and not sent is replaced only once agreed.
    if (!givesWay(loadDraft(null))) return
    saveDraft(null, example)
    goStart(project)
  }
  return (
    <div className="chat about-page">
      <header className="chat-titlebar">
        {onMenu && <button type="button" className="icon-btn chat-menu" aria-label="Open navigation" onClick={onMenu}><MenuIcon /></button>}
        <h1 className="chat-title">Tips</h1>
        <span className="chat-titlebar-space" />
        <div className="chat-actions">{actions}</div>
      </header>
      <div className="chat-scroll sheet paper">
      <ScrollThumb />
      <div className="sheet-inner chat-inner about-inner">
        {build && <p className="lede"><small>{build}</small></p>}
        <p className="lede">
          Ask in your own words, in any language. The Assistant chooses how to do it: it answers itself or starts
          workers for the parts of the task, and brings their results back to the conversation. <strong>Try</strong> puts
          an example in the message box of a new conversation. Change it, attach the file it mentions if there is one,
          then send it.
        </p>
        <label className="side-search about-search">
          <SearchIcon size={16} />
          <input className="side-search-input" type="search" value={query} onChange={(event) => setQuery(event.target.value)}
            placeholder="Find a task: slides, bibliography, Excel, French…" aria-label="Find a task" />
          {query && <button type="button" className="icon-btn side-search-clear" aria-label="Clear the search" onClick={() => setQuery('')}><CloseIcon size={14} /></button>}
        </label>
        {shown.map(({ task, examples }) => <section key={task.id} className="about-group" aria-labelledby={'about-' + task.id}>
          <div className="about-task-head">
            <span className={'agent-cover mode-' + task.cover} aria-hidden="true"><Glyph mode={task.cover} /></span>
            <h2 id={'about-' + task.id}>{task.name}</h2>
          </div>
          <ul className="about-examples">{examples.map((example) => <li key={example}>
            <q>{example}</q>
            <button type="button" className="btn btn-small" onClick={() => tryIt(example)}
              aria-label={`Try: ${example}`} title="Put it in a new conversation's message box">Try</button>
          </li>)}</ul>
          {task.by.length > 0 && <p className="about-by"><DoneBy by={task.by} /></p>}
        </section>)}
        {search.length > 0 && !shown.length && <p className="about-none" role="status">Nothing listed matches. Ask the Assistant anyway.</p>}
        <Collapse className="about-workers" summary="What the squares mean">
          <ul className="about-squares">{SQUARES.map(([variant, meaning]) => <li key={variant}><Square variant={variant} size={14} /> {meaning}</li>)}</ul>
        </Collapse>
        <Collapse className="about-workers" summary="Every worker: its name and its @">
          <p className="lede">
            Each worker is built to do one task well. When the Python sandbox is available, Exploration, Proof and
            Review can test a claim with short numerical checks on their own.
          </p>
          <p className="warning-note" role="note">
            You can call a worker yourself in a conversation by typing <code>@</code> followed by its name, for
            example <code>@writeup</code>. Python Lab starts a dedicated run. The Assistant is designed
            to handle complex tasks. A worker forced onto a task beyond its specific goal can fail in unexpected ways.
          </p>
          <ul className="about-skills" role="list">
            {LISTED_CALLS.map(({ mode, label, summary }) => {
              const cover = coverOf(mode)
              return (
                <li key={mode}>
                  <span className={`route-cover mode-${cover}`} aria-hidden="true"><Glyph mode={cover} /></span>
                  <div>
                    <strong>{label}</strong> <code>@{callName(mode)}</code>
                    <p>{summary}</p>
                  </div>
                </li>
              )
            })}
          </ul>
        </Collapse>
        <p className="about-style">
          <a href={href('style')}>Learn my writing style</a> uses your own articles to guide future write-ups.
        </p>
      </div>
      </div>
    </div>
  )
}
