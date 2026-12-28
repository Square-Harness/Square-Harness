// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Questions the Assistant put under its reply with ask_user (mathagent/questions.py). The open card shows one
// question at a time, whatever their number, with a numbered square for each (filled once answered); the user picks
// options by their lettered squares, or their letters on the keyboard, and writes in the field every question has.
// Next leads to the following question and Send is on the last one only, so a card is
// never sent from its first question with the others unseen; questions may be left unanswered. What they gave goes
// to the server as data (option indices and their own text). The answers being given are kept per card in the tab
// (drafts.ts), so a reload does not lose them, and the card opens on the first question still to answer. A card
// that is closed (answered, or passed by a typed message) is a list to unfold.
// When the reply to the answers stops or fails before saving any work, the card reopens with what the user gave.
import { useEffect, useId, useState, type KeyboardEvent } from 'react'
import type { AskedQuestion, CardAnswers, QuestionAnswer } from '../api'
import { loadDraftAnswers, saveDraftAnswers } from '../drafts'
import { saveUnsaved, useUnsavedHere, type NotSaved } from '../fileDrafts'
import { literalUnderscores } from '../mathtext'
import { Collapse, ErrorNote } from './common'
import { PencilIcon } from './Icons'
import { Inline, Markdown } from './Markdown'
import { UnsavedHold } from './UnsavedHold'

const given = (answer: QuestionAnswer) => answer.choices.length > 0 || !!answer.text.trim()

/** The answers kept for this card in the tab, else those of a discarded send (`returned`), fitted to its questions;
 * empty ones otherwise. */
function restored(draft: string, questions: AskedQuestion[], returned?: QuestionAnswer[]): QuestionAnswer[] {
  const saved = loadDraftAnswers(draft) ?? returned
  return questions.map((question, index) => {
    const item = (Array.isArray(saved) ? saved[index] : null) as Partial<QuestionAnswer> | null
    const choices = (Array.isArray(item?.choices) ? item.choices : [])
      .filter((choice) => Number.isInteger(choice) && choice >= 0 && choice < question.options.length)
    return { choices: question.type === 'single_choice' ? choices.slice(0, 1) : choices, text: typeof item?.text === 'string' ? item.text : '' }
  })
}

/** A description can be what distinguishes two options with the same label. Keep it after the card closes. */
function Option({ option, chosen, unlinked }: { option: AskedQuestion['options'][number]; chosen?: boolean; unlinked?: boolean }) {
  return <span className="question-option-body">
    <span className="question-option-label"><Inline unlinked={unlinked}>{option.label}</Inline>
      {!chosen && option.recommended && <span className="question-recommended">Recommended</span>}</span>
    {option.description && <span className="question-option-description"><Inline unlinked={unlinked}>{option.description}</Inline></span>}
  </span>
}

/** An option's letter on its square, and the key that picks it. */
const letter = (index: number) => String.fromCharCode(97 + index)

/** The open card of `chat`. `onSend` resolves to an error to show, to null once the answers are saved, or to the files that
 * `saving` did not save: nothing is sent then. */
export function QuestionCard({ chat, draft, reply, questions, returned, onSend }: {
  chat: string; draft: string; reply: number; questions: AskedQuestion[]; returned?: QuestionAnswer[]
  onSend: (answers: CardAnswers, saving?: Promise<NotSaved[]>) => Promise<string | null | NotSaved[]>
}) {
  const [answers, setAnswers] = useState(() => restored(draft, questions, returned))
  const [at, setAt] = useState(() => {
    const open = answers.findIndex((item) => !given(item))
    return open < 0 ? questions.length - 1 : open
  })
  // The furthest question shown. A numbered square goes back to any question up to it, never past it, so that the
  // last question, and Send with it, is reached only through the ones before.
  const [reached, setReached] = useState(() => answers.reduce((far, item, index) => given(item) ? Math.max(far, index) : far, at))
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const label = useId()
  const done = answers.filter(given).length
  const reopened = !!returned
  const last = at === questions.length - 1
  // An empty draft on a reopened card means the user cleared the returned answers.
  useEffect(() => { saveDraftAnswers(draft, done ? answers : reopened ? [] : null) }, [draft, answers, done, reopened])
  const question = questions[at], answer = answers[at]
  const single = question.type === 'single_choice'
  const change = (next: QuestionAnswer) => setAnswers((now) => now.map((item, index) => index === at ? next : item))
  const pick = (option: number) => {
    const chosen = answer.choices.includes(option)
    change({ ...answer, choices: chosen ? answer.choices.filter((choice) => choice !== option)
      : single ? [option] : [...answer.choices, option].sort((a, b) => a - b) })
  }
  const response = { reply, items: answers.map((item) => ({ choices: item.choices, text: item.text.trim() })) }
  const signed = 'squareDesktopAnswer' in window ? { 'data-square-answers': JSON.stringify(response) } : undefined
  // Files with unsaved text hold the answers until the user chooses.
  const unsaved = useUnsavedHere(chat)
  const [held, setHeld] = useState<NotSaved[] | null>(null)
  const next = () => { setAt(at + 1); setReached((far) => Math.max(far, at + 1)) }
  // An option's letter picks it while the card has the focus outside its text field.
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (sending || event.ctrlKey || event.metaKey || event.altKey || (event.target as HTMLElement).closest('textarea, input')) return
    const option = event.key.length === 1 ? event.key.toLowerCase().charCodeAt(0) - 97 : -1
    if (option >= 0 && option < question.options.length) { event.preventDefault(); pick(option) }
  }
  const send = (save?: string[]) => {
    setSending(true)
    setError('')
    // Both in the click itself: the desktop bridge takes the answers and the files from it.
    const saved = save && saveUnsaved(save)
    void onSend(response, saved).then((failure) => {
      if (Array.isArray(failure)) { setHeld(failure); setSending(false); return }
      // Once saved, the conversation closes this card; it stays as sent until then.
      if (failure === null) saveDraftAnswers(draft, null)
      else { setError(failure); setSending(false) }
    })
  }
  const own = question.options.length ? 'Your own answer, or a note on your choice' : 'Your answer'
  const field = <textarea className="text-input question-field" rows={question.options.length ? 1 : 3} value={answer.text} disabled={sending}
    aria-label={own} placeholder={own} onChange={(event) => change({ ...answer, text: event.target.value })} />
  return (
    <div className="question-card" role="group" aria-label="Questions" onKeyDown={keys}>
      {questions.length > 1 && <div className="question-head">
        <span className="question-squares" role="group" aria-label="Go to a question">
          {questions.map((_, index) => <button key={index} type="button" disabled={sending || index > reached}
            className={'question-key question-square' + (given(answers[index]) ? ' question-key-on' : '')}
            aria-current={index === at ? 'step' : undefined}
            aria-label={`Question ${index + 1}${given(answers[index]) ? ', answered' : ''}`} onClick={() => setAt(index)}>{index + 1}</button>)}
        </span>
        <span className="question-count">{done} of {questions.length} answered</span>
      </div>}
      <div className="question" role="group" aria-labelledby={label}>
        <div className="question-text" id={label}><Markdown>{question.question}</Markdown></div>
        {question.options.length > 0 ? <>
          <p className="question-how">{single ? 'Choose one with a click or its letter' : 'Choose any with a click or their letters'}, or answer in your own words.</p>
          <ol className="question-options" role={single ? 'radiogroup' : 'group'} aria-labelledby={label}>
            {question.options.map((option, index) => {
              const on = answer.choices.includes(index)
              return <li key={index}>
                <button type="button" role={single ? 'radio' : 'checkbox'} aria-checked={on} aria-keyshortcuts={letter(index)} disabled={sending}
                  className={'question-option' + (on ? ' question-option-on' : '')} onClick={() => pick(index)}>
                  <span className={'question-key' + (on ? ' question-key-on' : '')} aria-hidden="true">{letter(index)}</span>
                  <Option option={option} unlinked />
                </button>
              </li>
            })}
            <li className="question-own">
              <span className="question-key question-key-own" aria-hidden="true"><PencilIcon size={13} /></span>
              {field}
            </li>
          </ol>
        </> : field}
      </div>
      <div className="question-send">
        {/* Keep Next in place. A double click or held Enter must never activate Send. */}
        {questions.length > 1 && <>
          <button type="button" className="btn" disabled={at === 0 || sending} onClick={() => setAt(at - 1)}>Previous</button>
          <button type="button" className={last ? 'btn' : 'btn btn-primary'} disabled={last} onClick={next}>Next question</button>
        </>}
        {last && <button type="button" className="btn btn-primary question-send-button" disabled={sending || !done} onClick={() => unsaved.length ? setHeld([]) : send()} {...signed}>Send answers</button>}
        {error && <ErrorNote>{error}</ErrorNote>}
        {last && held && done > 0 && <UnsavedHold files={unsaved} failed={held} busy={sending} attributes={signed} onSend={(save) => send(save ? unsaved : undefined)} onCancel={() => setHeld(null)} />}
      </div>
    </div>
  )
}

/** A closed card: its questions and their options, to unfold. */
export function AskedQuestions({ questions }: { questions: AskedQuestion[] }) {
  return (
    <Collapse className="question-card-closed" summary={<span>{questions.length === 1 ? '1 question' : `${questions.length} questions`}</span>}>
      <ol className="question-list">{questions.map((question, index) => <li key={index}>
        <Markdown>{question.question}</Markdown>
        {question.options.length > 0 && <ul>{question.options.map((option, n) => <li key={n}><Option option={option} /></li>)}</ul>}
      </li>)}</ol>
    </Collapse>
  )
}

/** In the user's message: each question they answered, with the options they chose and what they wrote. */
export function GivenAnswers({ questions, answers }: { questions: AskedQuestion[]; answers: CardAnswers }) {
  return (
    <dl className="given-answers">{questions.map((question, index) => {
      const item = answers.items[index]
      if (!item || !given(item)) return null
      return <div key={index} className="given-answer">
        <dt><Markdown quiet>{question.question}</Markdown></dt>
        <dd>
          {item.choices.map((choice) => question.options[choice] && <Option key={choice} option={question.options[choice]} chosen />)}
          {item.text && <Markdown quiet>{literalUnderscores(item.text)}</Markdown>}
        </dd>
      </div>
    })}</dl>
  )
}
