// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

/** Clickable questions (mathagent/questions.py): the card under a reply of the Assistant that asked with ask_user,
 * the same card once a typed message left it unanswered, and the answers as the user's message shows them. What the
 * user picks is sent as data (indices and flags); what they write is sent as written. The card shows one question at
 * a time; its own labels follow the language code the Assistant gave with the questions. */
import { useEffect, useId, useState, type KeyboardEvent } from 'react'
import type { AskedQuestion, GivenAnswer, QuestionAnswer } from '../api'
import { Markdown } from './Markdown'

const LABELS = {
  en: { other: 'Other', own: 'Your own answer', write: 'Your answer', recommended: 'Recommended', several: 'Several answers possible',
    unclear: 'Not precise enough', unclearTitle: 'The Assistant will ask this question again, more precisely',
    context: 'Add context (optional)', contextHint: 'Anything the Assistant should know about your answer',
    unclearHint: 'What is unclear, or what is missing?', previous: 'Previous', next: 'Next', send: 'Send answers',
    sending: 'Sending…', missing: 'Answer every question to send.', closed: 'Not answered with the card',
    of: (n: number, total: number) => `Question ${n} of ${total}` },
  fr: { other: 'Autre', own: 'Votre propre réponse', write: 'Votre réponse', recommended: 'Recommandé', several: 'Plusieurs réponses possibles',
    unclear: 'Pas assez précise', unclearTitle: 'L’Assistant reposera cette question plus précisément',
    context: 'Ajouter du contexte (facultatif)', contextHint: 'Ce que l’Assistant devrait savoir sur votre réponse',
    unclearHint: 'Qu’est-ce qui n’est pas clair, ou qui manque ?', previous: 'Précédente', next: 'Suivante', send: 'Envoyer les réponses',
    sending: 'Envoi…', missing: 'Répondez à toutes les questions pour envoyer.', closed: 'Pas de réponse avec la carte',
    of: (n: number, total: number) => `Question ${n} sur ${total}` },
  es: { other: 'Otra', own: 'Tu propia respuesta', write: 'Tu respuesta', recommended: 'Recomendada', several: 'Varias respuestas posibles',
    unclear: 'No es bastante precisa', unclearTitle: 'El Asistente volverá a hacer esta pregunta con más precisión',
    context: 'Añadir contexto (opcional)', contextHint: 'Lo que el Asistente debería saber sobre tu respuesta',
    unclearHint: '¿Qué no está claro o qué falta?', previous: 'Anterior', next: 'Siguiente', send: 'Enviar respuestas',
    sending: 'Enviando…', missing: 'Responde a todas las preguntas para enviar.', closed: 'Sin respuesta en la tarjeta',
    of: (n: number, total: number) => `Pregunta ${n} de ${total}` },
  de: { other: 'Andere', own: 'Eigene Antwort', write: 'Ihre Antwort', recommended: 'Empfohlen', several: 'Mehrere Antworten möglich',
    unclear: 'Nicht präzise genug', unclearTitle: 'Der Assistent stellt diese Frage noch einmal genauer',
    context: 'Kontext hinzufügen (optional)', contextHint: 'Was der Assistent über Ihre Antwort wissen sollte',
    unclearHint: 'Was ist unklar oder fehlt?', previous: 'Zurück', next: 'Weiter', send: 'Antworten senden',
    sending: 'Wird gesendet…', missing: 'Beantworten Sie alle Fragen, um zu senden.', closed: 'Nicht mit der Karte beantwortet',
    of: (n: number, total: number) => `Frage ${n} von ${total}` },
  it: { other: 'Altro', own: 'La tua risposta', write: 'La tua risposta', recommended: 'Consigliata', several: 'Più risposte possibili',
    unclear: 'Non abbastanza precisa', unclearTitle: 'L’Assistente riformulerà questa domanda in modo più preciso',
    context: 'Aggiungi contesto (facoltativo)', contextHint: 'Ciò che l’Assistente dovrebbe sapere sulla tua risposta',
    unclearHint: 'Cosa non è chiaro o cosa manca?', previous: 'Precedente', next: 'Successiva', send: 'Invia le risposte',
    sending: 'Invio…', missing: 'Rispondi a tutte le domande per inviare.', closed: 'Nessuna risposta con la scheda',
    of: (n: number, total: number) => `Domanda ${n} di ${total}` },
  pt: { other: 'Outra', own: 'A sua própria resposta', write: 'A sua resposta', recommended: 'Recomendada', several: 'Várias respostas possíveis',
    unclear: 'Não é suficientemente precisa', unclearTitle: 'O Assistente voltará a fazer esta pergunta com mais precisão',
    context: 'Adicionar contexto (opcional)', contextHint: 'O que o Assistente deve saber sobre a sua resposta',
    unclearHint: 'O que não está claro ou o que falta?', previous: 'Anterior', next: 'Seguinte', send: 'Enviar respostas',
    sending: 'A enviar…', missing: 'Responda a todas as perguntas para enviar.', closed: 'Sem resposta no cartão',
    of: (n: number, total: number) => `Pergunta ${n} de ${total}` },
}
type Labels = typeof LABELS.en
/** The card's labels for a language code (its primary subtag). Without one, the browser's language; English for a
 * language the table does not have. */
export const cardLabels = (language?: string): Labels =>
  LABELS[(language || navigator.language || '').toLowerCase().split('-')[0] as keyof typeof LABELS] || LABELS.en

const blank = (): QuestionAnswer => ({ choices: [], other: '', context: '', unclear: false })
/** Whether a question shows its context box (and so sends its context): after a choice, or for a question marked
 * not precise enough with nothing chosen; never with "Other" alone, nor for a text question. */
const contextShown = (question: AskedQuestion, answer: QuestionAnswer, otherOn: boolean) =>
  !!question.options.length && (answer.choices.length > 0 || (!otherOn && answer.unclear))
const OTHER = -1

/** Whether a text shows anything: not only spaces, control characters or invisible format characters (as the server
 * checks, mathagent/questions.py _blank). */
const visible = (text: string) => !!text.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()

/** A question has an answer once an option is chosen, "Other" holds text, or it is marked not precise enough. */
const answered = (answer: QuestionAnswer, otherOn: boolean) =>
  answer.choices.length > 0 || (otherOn && visible(answer.other)) || answer.unclear

/** The mark on the left of an option or a step: a circle (one answer) or a square (several), ticked when chosen. */
function Tick({ on, multi }: { on: boolean; multi: boolean }) {
  return <span className={'question-tick' + (multi ? ' question-tick-multi' : '') + (on ? ' question-tick-on' : '')} aria-hidden="true">
    {on && <svg viewBox="0 0 16 16" width="12" height="12"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>}
  </span>
}

/** Answers being written, kept in this tab until sent (a reload or another conversation does not lose them). */
type Draft = { answers: QuestionAnswer[]; others: boolean[]; at: number }
const draftKey = (key: string) => 'square-card-' + key

function readDraft(key: string | undefined, count: number): Draft | null {
  if (!key) return null
  try {
    const draft = JSON.parse(sessionStorage.getItem(draftKey(key)) || 'null') as Draft | null
    return draft && Array.isArray(draft.answers) && draft.answers.length === count && Array.isArray(draft.others)
      && draft.others.length === count && typeof draft.at === 'number' && draft.at >= 0 && draft.at < count ? draft : null
  } catch { return null }
}

export function QuestionCard({ questions, language, onSend, storageKey }: {
  questions: AskedQuestion[]
  /** The language code the Assistant gave with the questions: the card's own labels. */
  language?: string
  /** Sends the answers; absent while the card cannot be answered (a message being sent). */
  onSend?: (answers: QuestionAnswer[]) => Promise<void>
  /** Where this tab keeps the answers being written (the conversation and the reply's index). */
  storageKey?: string
}) {
  const t = cardLabels(language)
  const [draft] = useState(() => readDraft(storageKey, questions.length))
  const [answers, setAnswers] = useState<QuestionAnswer[]>(() => draft?.answers || questions.map(blank))
  // Whether "Other" is chosen, per question: its text is the answer only while it is. A question with no options
  // asks for a text: its field is always there.
  const [others, setOthers] = useState<boolean[]>(() => draft?.others || questions.map((question) => !question.options.length))
  // The option clicked last, per question: the context box opens under it (OTHER: under the own answer).
  const [last, setLast] = useState<(number | null)[]>(() => questions.map(() => null))
  const [at, setAt] = useState(draft?.at || 0)
  useEffect(() => {
    if (!storageKey) return
    try { sessionStorage.setItem(draftKey(storageKey), JSON.stringify({ answers, others, at })) } catch { /* storage full or off */ }
  }, [storageKey, answers, others, at])
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const id = useId()
  const change = (index: number, next: Partial<QuestionAnswer>) =>
    setAnswers((now) => now.map((answer, n) => n === index ? { ...answer, ...next } : answer))
  const question = questions[at], answer = answers[at]
  const pick = (option: number) => {
    setLast((now) => now.map((value, n) => n === at ? option : value))
    if (option === OTHER) {
      const on = !others[at]
      setOthers((now) => now.map((value, n) => n === at ? on : value))
      if (!question.multi_select && on) change(at, { choices: [] })
      return
    }
    const chosen = answer.choices.includes(option)
    if (question.multi_select) change(at, { choices: chosen ? answer.choices.filter((c) => c !== option) : [...answer.choices, option] })
    else {
      change(at, { choices: chosen ? [] : [option] })
      if (!chosen) setOthers((now) => now.map((value, n) => n === at ? false : value))
    }
  }
  const done = answers.map((value, n) => answered(value, others[n]))
  const ready = done.every(Boolean)
  const send = async () => {
    if (!onSend || !ready || sending) return
    setSending(true)
    setError('')
    try {
      await onSend(answers.map((value, n) => ({ ...value, other: others[n] ? value.other.trim() : '',
        context: contextShown(questions[n], value, others[n]) ? value.context.trim() : '' })))
      if (storageKey) try { sessionStorage.removeItem(draftKey(storageKey)) } catch { /* storage off */ }
    } catch (reason) {
      setError((reason as Error).message)
      setSending(false)
    }
  }
  const disabled = !onSend || sending
  const multi = question.multi_select
  // Enter goes to the next question, or sends from the last one; Shift+Enter starts a new line in a text box.
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || disabled) return
    const target = event.target as HTMLElement
    if (target.closest('.question-steps') || (target.tagName === 'BUTTON' && !target.closest('.question-options'))) return
    // On an option not chosen yet, Enter chooses it (the button's own click), as Space does.
    if (target.tagName === 'BUTTON' && target.getAttribute('aria-checked') === 'false') return
    event.preventDefault()
    if (!done[at]) return
    if (at < questions.length - 1) setAt(at + 1)
    else void send()
  }
  // The context box, under the option clicked last while it is chosen (else the last chosen one); at the end of the
  // list for a question marked not precise enough with nothing chosen. Never with "Other" alone, nor for a text
  // question: their own field already holds what the user writes.
  const clicked = last[at]
  const contextAt: number | 'end' | null = !question.options.length ? null
    : clicked !== null && clicked !== OTHER && answer.choices.includes(clicked) ? clicked
    : answer.choices.length ? answer.choices[answer.choices.length - 1] : !others[at] && answer.unclear ? 'end' : null
  const context = <div className="question-context">
    <label className="question-context-label" htmlFor={`${id}-context`}>{t.context}</label>
    <textarea id={`${id}-context`} className="question-field" rows={2} placeholder={answer.unclear ? t.unclearHint : t.contextHint}
      value={answer.context} onChange={(event) => change(at, { context: event.target.value })} />
  </div>
  const ownField = <textarea className="question-field" rows={2} aria-label={t.own} placeholder={t.write}
    value={answer.other} onChange={(event) => change(at, { other: event.target.value })} autoFocus={!!question.options.length} />
  return <div className="question-card" role="group" aria-label="Questions" onKeyDown={keys}>
    {questions.length > 1 && <div className="question-steps" role="tablist">
      {questions.map((item, n) => <button key={n} type="button" role="tab" aria-selected={n === at}
        className={'question-step' + (n === at ? ' question-step-on' : '') + (done[n] ? ' question-step-done' : '')}
        onClick={() => setAt(n)}>
        <Tick on={done[n]} multi /><span>{item.header}</span>
      </button>)}
    </div>}
    <fieldset key={at} className="question" disabled={disabled}>
      <legend className="question-legend">{questions.length > 1 ? t.of(at + 1, questions.length) : question.header}</legend>
      <div className="question-head">
        <Markdown className="question-text" quiet>{question.question}</Markdown>
        <button type="button" className={'question-unclear' + (answer.unclear ? ' question-unclear-on' : '')}
          aria-pressed={answer.unclear} title={t.unclearTitle} onClick={() => change(at, { unclear: !answer.unclear })}>
          <svg className="question-unclear-mark" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <circle cx="8" cy="8" r="7" />
            <path d="M6.1 6.2a1.95 1.95 0 1 1 2.6 1.85c-.45.17-.7.5-.7.95v.5" />
            <circle className="question-unclear-dot" cx="8" cy="11.6" r=".9" />
          </svg>{t.unclear}</button>
      </div>
      {multi && <p className="question-hint">{t.several}</p>}
      {question.options.length > 0 ? <div className="question-options" role={multi ? 'group' : 'radiogroup'} aria-label={question.header}>
        {question.options.map((option, n) => {
          const on = answer.choices.includes(n)
          return <div key={n} className="question-row">
            <button type="button" className={'question-option' + (on ? ' question-option-on' : '')}
              role={multi ? 'checkbox' : 'radio'} aria-checked={on} onClick={() => pick(n)}>
              <Tick on={on} multi={multi} />
              <span className="question-option-body">
                <span className="question-option-label">
                  <Markdown inline quiet>{option.label}</Markdown>
                  {option.recommended && <span className="question-recommended">{t.recommended}</span>}
                </span>
                {option.description && <Markdown className="question-option-description" inline quiet>{option.description}</Markdown>}
              </span>
            </button>
            {contextAt === n && context}
          </div>
        })}
        <div className="question-row">
          <button type="button" className={'question-option' + (others[at] ? ' question-option-on' : '')}
            role={multi ? 'checkbox' : 'radio'} aria-checked={others[at]} onClick={() => pick(OTHER)}>
            <Tick on={others[at]} multi={multi} />
            <span className="question-option-body"><span className="question-option-label">{t.other}</span>
              <span className="question-option-description">{t.own}</span></span>
          </button>
          {others[at] && ownField}
        </div>
        {contextAt === 'end' && context}
      </div> : ownField}
    </fieldset>
    <div className="question-send">
      {questions.length > 1 && at > 0 && <button type="button" className="btn btn-small" onClick={() => setAt(at - 1)}>{t.previous}</button>}
      {at < questions.length - 1
        ? <button type="button" className="btn btn-primary btn-small" disabled={!done[at]} onClick={() => setAt(at + 1)}>{t.next}</button>
        : <button type="button" className="btn btn-primary btn-small" disabled={disabled || !ready} onClick={() => void send()}>
          {sending ? t.sending : t.send}</button>}
      {at === questions.length - 1 && !ready && !disabled && <span className="muted small">{t.missing}</span>}
      {error && <span className="error-note" role="alert">{error}</span>}
    </div>
  </div>
}

/** A card a typed message answered instead: its questions, no longer clickable. */
export function UnansweredQuestions({ questions, language }: { questions: AskedQuestion[]; language?: string }) {
  return <div className="question-card question-card-closed" role="group" aria-label="Questions">
    <p className="muted small">{cardLabels(language).closed}</p>
    <ul className="question-list">
      {questions.map((question, at) => <li key={at}><Markdown inline quiet>{question.question}</Markdown></li>)}
    </ul>
  </div>
}

/** The user's message that answered a card: each question with only what they gave. */
export function GivenAnswers({ items, language }: { items: GivenAnswer[]; language?: string }) {
  const t = cardLabels(language)
  return <dl className="given-answers">
    {items.map((item, at) => <div key={at} className="given-answer">
      <dt><Markdown inline quiet>{item.question}</Markdown></dt>
      <dd>
        {[...item.chosen, ...(item.other ? [item.other] : [])].map((text, n) =>
          <span key={n} className="given-choice"><Markdown inline quiet>{text}</Markdown></span>)}
        {item.unclear && <span className="given-unclear">{t.unclear}</span>}
        {item.context && <span className="given-context"><Markdown inline quiet>{item.context}</Markdown></span>}
      </dd>
    </div>)}
  </dl>
}
