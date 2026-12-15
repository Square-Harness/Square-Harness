// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Light feedback: a thumb under each final answer, with optional reasons, and the occasional survey above the
// composer. Both exist only where the server has a Slack bot (`ratings` in its feedback settings). Reasons are the
// server's ids; which contextual ones show is decided by the server from the rated turn's structure.
import { useEffect, useRef, useState } from 'react'
import { api, type FeedbackConfig, type FeedbackPrefill, type FeedbackReason, type SavedRating, type SurveySchedule, type Thumb } from '../api'
import { useApp } from '../store'
import { CloseIcon, ThumbDownIcon, ThumbUpIcon } from './Icons'

let loading: Promise<FeedbackConfig | null> | null = null

/** The server's feedback settings, asked once per tab. */
export function useFeedbackConfig() {
  const { auth } = useApp()
  const [config, setConfig] = useState<FeedbackConfig | null>(null)
  useEffect(() => {
    if (auth !== 'ok') return
    let current = true
    loading ??= api.feedbackConfig().catch(() => { loading = null; return null })
    void loading.then((value) => { if (current) setConfig(value) })
    return () => { current = false }
  }, [auth])
  return config
}

export function ReasonPicker({ reasons, context, chosen, onChange }: { reasons: FeedbackReason[]; context: string[]; chosen: string[]
  onChange: (chosen: string[]) => void }) {
  return <div className="feedback-reasons" role="group" aria-label="Reasons">
    {reasons.filter((reason) => !reason.needs || context.includes(reason.needs)).map((reason) =>
      <label key={reason.id} className={'feedback-reason' + (chosen.includes(reason.id) ? ' feedback-reason-on' : '')}>
        <input type="checkbox" checked={chosen.includes(reason.id)}
          onChange={(event) => onChange(event.target.checked ? [...chosen, reason.id] : chosen.filter((id) => id !== reason.id))} />
        <span>{reason.label}</span>
      </label>)}
  </div>
}

export function ThumbButtons({ value, onPick, size = 14 }: { value: Thumb | null; onPick: (value: Thumb) => void; size?: number }) {
  return <>
    <button type="button" className="btn btn-quiet btn-small copy-btn rate-btn" aria-pressed={value === 'up'} title="Good answer"
      aria-label="Good answer" onClick={() => onPick('up')}><ThumbUpIcon size={size} /></button>
    <button type="button" className="btn btn-quiet btn-small copy-btn rate-btn" aria-pressed={value === 'down'} title="Bad answer"
      aria-label="Bad answer" onClick={() => onPick('down')}><ThumbDownIcon size={size} /></button>
  </>
}

/** The thumbs already given in a conversation (one request per conversation and tab). */
const savedRatings = new Map<string, Promise<Record<string, SavedRating>>>()

function loadRatings(chatId: string) {
  let found = savedRatings.get(chatId)
  if (!found) {
    found = api.feedbackRatings(chatId).then((value) => value.ratings, () => { savedRatings.delete(chatId); return {} })
    savedRatings.set(chatId, found)
  }
  return found
}

/** Keep this tab's copy in step with a rating just sent (from a thumb or from the full form). */
export function noteRating(chatId: string, answer: number, rating: SavedRating) {
  void savedRatings.get(chatId)?.then((ratings) => { ratings[String(answer)] = rating })
  window.dispatchEvent(new CustomEvent('square-rating', { detail: { chatId, answer, rating } }))
}

/** Open the full Feedback form, optionally with a thumb, reasons and comment already chosen. */
export function openFeedback(prefill: FeedbackPrefill = {}) {
  window.dispatchEvent(new CustomEvent('square-feedback', { detail: prefill }))
}

/** Thumbs under one final answer. A click is recorded at once; the popover's Send adds reasons to that same event.
 * The last thumb is kept with the private feedback copies and shown again when the conversation is reopened. */
export function RateAnswer({ chatId, index }: { chatId: string; index: number }) {
  const config = useFeedbackConfig()
  const [thumb, setThumb] = useState<Thumb | null>(null)
  const [open, setOpen] = useState(false)
  const [context, setContext] = useState<string[] | null>(null)
  const [chosen, setChosen] = useState<string[]>([])
  const [comment, setComment] = useState('')
  const [include, setInclude] = useState(true)
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle')
  const recorded = useRef<Promise<string | null> | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const show = (rating: SavedRating) => {
    setThumb(rating.value); setChosen(rating.reasons); setComment(rating.comment)
    recorded.current = Promise.resolve(rating.event)
  }
  useEffect(() => {
    if (!config?.ratings) return
    let current = true
    void loadRatings(chatId).then((ratings) => { const rating = ratings[String(index)]; if (current && rating) show(rating) })
    const changed = (event: Event) => {
      const { detail } = event as CustomEvent<{ chatId: string; answer: number; rating: SavedRating }>
      if (detail.chatId === chatId && detail.answer === index) show(detail.rating)
    }
    window.addEventListener('square-rating', changed)
    return () => { current = false; window.removeEventListener('square-rating', changed) }
  }, [chatId, index, config?.ratings])
  useEffect(() => {
    if (!open) return
    // A thumb given in an earlier visit: the reasons its turn allows are asked when its panel opens.
    if (context === null) void api.feedbackAnswer(chatId, index).then((value) => setContext(value.context), () => setContext([]))
    const away = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', escape) }
  }, [open, context, chatId, index])
  if (!config?.ratings || !config.reasons) return null
  const pick = (value: Thumb) => {
    if (value === thumb) { setOpen((now) => !now); return }
    // Another thumb is a new event; the analysis keeps the last one for this answer.
    setThumb(value); setChosen([]); setComment(''); setInclude(true); setState('idle'); setOpen(true)
    recorded.current = api.feedbackEvent({ type: 'rating', chat_id: chatId, answer: index, value, trigger: 'answer' })
      .then((result) => {
        if (result.context) setContext(result.context)
        noteRating(chatId, index, { value, reasons: [], comment: '', event: result.id })
        return result.id
      }, () => null)
  }
  const other = chosen.includes('other')
  async function send() {
    if (!thumb || state === 'sending' || (other && !comment.trim())) return
    setState('sending')
    const id = await recorded.current
    try {
      const result = await api.feedbackEvent({ type: 'rating', chat_id: chatId, answer: index, value: thumb, reasons: chosen,
        comment: comment.trim(), include_answer: include, trigger: 'answer', ...(id ? { event: id } : {}) })
      noteRating(chatId, index, { value: thumb, reasons: chosen, comment: comment.trim(), event: result.id })
      setState('sent'); setOpen(false)
    } catch { setState('failed') }
  }
  return <div className="rate-answer" ref={box}>
    <ThumbButtons value={thumb} onPick={pick} />
    {state === 'sent' && !open && <span className="rate-thanks" role="status">Thanks</span>}
    {open && thumb && <form className="rate-popover" aria-label={thumb === 'up' ? 'What was good?' : 'What went wrong?'}
      onSubmit={(event) => { event.preventDefault(); void send() }}>
      <p className="rate-title">{thumb === 'up' ? 'What was good?' : 'What went wrong?'} <span className="muted">Optional</span></p>
      <ReasonPicker reasons={config.reasons[thumb]} context={context || []} chosen={chosen} onChange={setChosen} />
      <input className="rate-comment" aria-label="Comment" value={comment} maxLength={config.max_description_chars ?? 8000}
        placeholder={other ? 'Tell us what happened (required for Other)' : 'Add a comment (optional)'}
        onChange={(event) => setComment(event.target.value)} />
      <label className="feedback-checkbox rate-include"><input type="checkbox" checked={include} onChange={(event) => setInclude(event.target.checked)} />
        <span>Include this question and answer</span></label>
      <div className="rate-actions">
        <button type="button" className="link-btn rate-more" title="Open the full feedback form with these choices: add screenshots or the conversation's trace"
          onClick={() => { setOpen(false); openFeedback({ thumb, reasons: chosen, comment: comment.trim(), answer: index }) }}>Tell us more</button>
        {state === 'failed' && <span className="small" role="alert">Not sent. Try again.</span>}
        <button type="button" className="btn btn-small" onClick={() => setOpen(false)}>Close</button>
        <button type="submit" className="btn btn-small btn-primary" disabled={state === 'sending' || (other && !comment.trim())}>
          {state === 'sending' ? 'Sending…' : 'Send'}</button>
      </div>
    </form>}
  </div>
}

// In this browser, across conversations: how many times the survey appeared, and how many answers came since it last
// did (or since the first answer). Once seen, it becomes rare everywhere, not only in its conversation.
const SURVEY_KEY = 'square-survey-v2'
type SurveyRecord = { shown: number; since: number }

function surveyRecord(): SurveyRecord {
  try {
    const value = JSON.parse(localStorage.getItem(SURVEY_KEY) || '{}') as Partial<SurveyRecord>
    return { shown: Number(value.shown) || 0, since: Number(value.since) || 0 }
  } catch { return { shown: 0, since: 0 } }
}

function saveSurveyRecord(record: SurveyRecord) {
  try { localStorage.setItem(SURVEY_KEY, JSON.stringify(record)) } catch { /* private browsing: forgotten with the tab */ }
}

/** The chance of the survey after a new answer, `record.since` counting it (the schedule is in feedback_events.py). */
export function surveyChance(schedule: SurveySchedule, record: SurveyRecord) {
  const base = record.since <= schedule.early_answers ? schedule.early_chance : schedule.later_chance
  return base / schedule.shown_divisor ** record.shown
}

/** "How is Square Harness doing?" above the composer, now and then after a new answer (the server's schedule).
 * Never while the conversation works or a message is being typed. Bad offers the full form; ✕ sends nothing.
 * `answers`: the transcript indices of the conversation's final answers. Keyed by conversation by its parent. */
export function SurveyBanner({ chatId, answers, busy }: { chatId: string; answers: number[]; busy: boolean }) {
  const config = useFeedbackConfig()
  const [pending, setPending] = useState<number | null>(null)
  const [answered, setAnswered] = useState<'bad' | 'okay' | 'good' | null>(null)
  // Answers already there when the conversation opened draw nothing: only one written while it is open does.
  const seen = useRef<number | null>(null)
  const count = answers.length
  const schedule = config?.ratings ? config.survey : null
  useEffect(() => {
    if (seen.current === null) { seen.current = count; return }
    if (count <= seen.current) { seen.current = count; return }
    seen.current = count
    if (!schedule || pending !== null || answered) return
    const record = surveyRecord()
    record.since += 1
    if (Math.random() < surveyChance(schedule, record)) {
      saveSurveyRecord({ shown: record.shown + 1, since: 0 })
      setPending(answers[count - 1])
    } else saveSurveyRecord(record)
  }, [count, schedule, chatId, answers, pending, answered])
  useEffect(() => {
    if (answered !== 'okay' && answered !== 'good') return
    const timer = window.setTimeout(() => { setPending(null); setAnswered(null) }, 4000)
    return () => window.clearTimeout(timer)
  }, [answered])
  if (pending === null || (busy && !answered)) return null
  const answer = (value: 'bad' | 'okay' | 'good') => {
    setAnswered(value)
    void api.feedbackEvent({ type: 'survey', chat_id: chatId, answer: pending, value, trigger: 'survey' }).catch(() => undefined)
  }
  const close = () => { setPending(null); setAnswered(null) }
  return <div className="survey-banner" role="region" aria-label="Survey">
    {answered ? <p className="survey-thanks">Thanks!{answered === 'bad' && <> <button type="button" className="link-btn" onClick={() => {
      openFeedback({ thumb: 'down', answer: pending }); close()
    }}>Tell us more</button></>}</p> : <>
      <p className="survey-question">How is Square Harness doing?</p>
      <div className="survey-choices">
        {(['bad', 'okay', 'good'] as const).map((value) => <button key={value} type="button" className="btn btn-small"
          onClick={() => answer(value)}>{value === 'bad' ? 'Bad' : value === 'okay' ? 'Okay' : 'Good'}</button>)}
      </div>
    </>}
    <button type="button" className="icon-btn survey-close" aria-label="Close the survey" onClick={close}><CloseIcon size={14} /></button>
  </div>
}
