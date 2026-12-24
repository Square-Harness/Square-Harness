// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Questions the Assistant put under its reply with ask_user (mathagent/questions.py). The open card shows one
// question at a time, whatever their number, with its place in the list; the user picks options and writes in the
// field every question has. Next leads to the following question and Send is on the last one only, so a card is
// never sent from its first question with the others unseen; questions may be left unanswered. What they gave goes
// to the server as data (option indices and their own text). The answers being given are kept per card in the tab
// (drafts.ts), so a reload does not lose them, and the card opens on the first question still to answer. A card
// that is closed (answered, or passed by a typed message) is a list to unfold.
// When the reply to the answers stops or fails before saving any work, the card reopens with what the user gave.
import { useEffect, useId, useState } from 'react'
import type { AskedQuestion, CardAnswers, QuestionAnswer } from '../api'
import { loadDraftAnswers, saveDraftAnswers } from '../drafts'
import { saveUnsaved, useUnsavedHere, type NotSaved } from '../fileDrafts'
import { literalUnderscores } from '../mathtext'
import { Collapse, ErrorNote } from './common'
import { CheckIcon } from './Icons'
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
function Option({ option, chosen }: { option: AskedQuestion['options'][number]; chosen?: boolean }) {
  return <span className="question-option-body">
    <span className="question-option-label"><Inline>{option.label}</Inline>
      {!chosen && option.recommended && <span className="question-recommended">Recommended</span>}</span>
    {option.description && <span className="question-option-description"><Inline>{option.description}</Inline></span>}
  </span>
}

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
  // Files of the linked folder with unsaved text hold the answers until the user chooses.
  const unsaved = useUnsavedHere(chat)
  const [held, setHeld] = useState<NotSaved[] | null>(null)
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
  return (
    <div className="question-card" role="group" aria-label="Questions">
      {questions.length > 1 && <div className="question-place">Question {at + 1} of {questions.length}</div>}
      <div className="question" role="group" aria-labelledby={label}>
        <div className="question-text" id={label}><Markdown>{question.question}</Markdown></div>
        {question.options.length > 0 && <div className="question-options" role={single ? 'radiogroup' : 'group'} aria-labelledby={label}>
          {question.options.map((option, index) => {
            const on = answer.choices.includes(index)
            return <button key={index} type="button" role={single ? 'radio' : 'checkbox'} aria-checked={on} disabled={sending}
              className={'question-option' + (on ? ' question-option-on' : '')} onClick={() => pick(index)}>
              <span className={'question-tick' + (single ? '' : ' question-tick-multi') + (on ? ' question-tick-on' : '')} aria-hidden="true">
                {on && <CheckIcon size={12} />}</span>
              <Option option={option} />
            </button>
          })}
        </div>}
        <textarea className="text-input question-field" rows={question.options.length ? 1 : 3} value={answer.text} disabled={sending}
          aria-label={question.options.length ? 'Your own answer, or a note on your choice' : 'Your answer'}
          placeholder={question.options.length ? 'Your own answer, or a note on your choice' : 'Your answer'}
          onChange={(event) => change({ ...answer, text: event.target.value })} />
      </div>
      <div className="question-send">
        {/* Keep Next in place. A double click or held Enter must never activate Send. */}
        {questions.length > 1 && <>
          <button type="button" className="btn" disabled={at === 0 || sending} onClick={() => setAt(at - 1)}>Previous</button>
          <button type="button" className={last ? 'btn' : 'btn btn-primary'} disabled={last} onClick={() => setAt(at + 1)}>Next</button>
          <span className="muted small">{done} of {questions.length} answered</span>
        </>}
        {last && <button type="button" className="btn btn-primary" disabled={sending || !done} onClick={() => unsaved.length ? setHeld([]) : send()} {...signed}>Send</button>}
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
