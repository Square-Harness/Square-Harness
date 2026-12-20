// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useRef, useState, type DragEvent } from 'react'
import { api, ApiError, type FeedbackCategory, type FeedbackConfig, type FeedbackImage, type FeedbackPreview, type FeedbackPrefill, type FeedbackResult, type Thumb } from '../api'
import { useApp } from '../store'
import { bytes } from '../format'
import { ErrorNote, Modal } from './common'
import { CloseIcon, CommentIcon, PlusIcon, ThumbDownIcon, ThumbUpIcon } from './Icons'
import { captureScreenshot, ScreenshotCrop } from './ScreenshotCapture'
import { noteRating, ReasonPicker } from './AnswerFeedback'

type Image = FeedbackImage & { preview: string }

const readImage = (file: File) => new Promise<Image>((resolve, reject) => {
  const reader = new FileReader()
  reader.onerror = () => reject(new Error(`Could not read ${file.name}.`))
  reader.onload = () => {
    const preview = String(reader.result)
    resolve({ name: file.name, mime: file.type, data: preview.slice(preview.indexOf(',') + 1), preview })
  }
  reader.readAsDataURL(file)
})

export function FeedbackButton({ chatId, chatTitle }: { chatId: string | null; chatTitle?: string }) {
  const [context, setContext] = useState<{ id: string | null; title?: string; prefill?: FeedbackPrefill } | null>(null)
  useEffect(() => {
    // "Tell us more" (the survey's Bad, a thumb's panel) opens the form with its choices already made.
    const open = (event: Event) => {
      const prefill = (event as CustomEvent<FeedbackPrefill | undefined>).detail
      setContext((existing) => existing ?? { id: chatId, title: chatTitle, prefill })
    }
    window.addEventListener('square-feedback', open)
    return () => window.removeEventListener('square-feedback', open)
  }, [chatId, chatTitle])
  return <>
    <button type="button" className="feedback-open" aria-label="Feedback" title="Feedback" onClick={() => setContext((existing) => existing ?? { id: chatId, title: chatTitle })}>
      <CommentIcon size={15} /><span>Feedback</span>
    </button>
    {context && <FeedbackDialog chatId={context.id} chatTitle={context.title} prefill={context.prefill} onClose={() => setContext(null)} />}
  </>
}

const DOING = 'What I was doing:\n'
const HAPPENED = '\n\nWhat happened:\n'

const TOPICS: { id: FeedbackCategory; title: string; hint: string }[] = [
  { id: 'answer', title: 'An answer from the model', hint: 'Rate what the model wrote, good or bad, and say why' },
  { id: 'bug', title: 'Something is broken', hint: 'A problem with the interface: an error, the display, a button, a file. For what the model wrote, rate the answer.' },
  { id: 'math', title: 'A mathematical issue', hint: 'A false statement, a gap in a proof, a wrong computation' },
  { id: 'suggestion', title: 'An idea', hint: 'Something Square Harness could do or do better' },
  { id: 'other', title: 'Something else', hint: 'Anything you want to tell us' },
]

/** The full form, one page with everything on it: what it is about (the last answer by default, when there is one),
 * the details that topic needs, then screenshots, trace and Send.
 * "Tell us more" (a thumb's panel, the survey's Bad) opens it on that answer with its choices already made. */
function FeedbackDialog({ chatId, chatTitle, prefill = {}, onClose }: { chatId: string | null; chatTitle?: string; prefill?: FeedbackPrefill; onClose: () => void }) {
  const { auth } = useApp()
  const prefilled = prefill.thumb !== undefined
  const [config, setConfig] = useState<FeedbackConfig | null>(null)
  const [category, setCategory] = useState<FeedbackCategory | null>(prefilled ? 'answer' : null)
  const [description, setDescription] = useState(prefill.comment || '')
  const [doing, setDoing] = useState('')
  const [images, setImages] = useState<Image[]>([])
  const [traceChoice, setIncludeTrace] = useState<boolean>()
  const includeTrace = traceChoice ?? Boolean(config && !config.desktop && chatId)
  const [preview, setPreview] = useState<FeedbackPreview | null>(null)
  const [busy, setBusy] = useState<'images' | 'capture' | 'preview' | 'download' | 'send' | null>(null)
  const [result, setResult] = useState<FeedbackResult | null>(null)
  const [error, setError] = useState('')
  const [discard, setDiscard] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const capture = useRef<AbortController | null>(null)
  const [screenshot, setScreenshot] = useState<HTMLCanvasElement | null>(null)
  // The answer rated (the last one, or the one whose thumb opened the form) and the reasons its turn allows;
  // undefined while asked, null when the conversation has none.
  const [answer, setAnswer] = useState<{ index: number; context: string[] } | null | undefined>(chatId ? undefined : null)
  const [thumb, setThumb] = useState<Thumb | null>(prefill.thumb ?? null)
  const [reasons, setReasons] = useState<string[]>(prefill.reasons || [])
  // The kinds of bug or idea ticked (the topic's list from the server).
  const [tags, setTags] = useState<string[]>([])
  useEffect(() => () => capture.current?.abort(), [])
  useEffect(() => {
    if (auth !== 'ok' || config) return
    let current = true
    setError('')
    api.feedbackConfig().then((value) => { if (current) setConfig(value) }, (reason: Error) => {
      if (current) setError(reason instanceof ApiError && reason.status === 404 ? 'Feedback is unavailable on this server.' : reason.message)
    })
    return () => { current = false }
  }, [auth, config])
  useEffect(() => {
    if (!chatId || auth !== 'ok') return
    let current = true
    api.feedbackAnswer(chatId, prefill.answer).then((value) => {
      if (current) setAnswer(value.answer === null ? null : { index: value.answer, context: value.context })
    }, () => { if (current) setAnswer(null) })
    return () => { current = false }
  }, [chatId, auth, prefill.answer])
  const limit = config?.max_description_chars ?? 8000
  const other = reasons.includes('other')
  const text = category === 'bug' && doing.trim()
    ? DOING + doing.trim() + (description.trim() ? HAPPENED + description.trim() : '') : description.trim()
  // A bug's two fields share the limit with the labels that join them.
  const bugField = Math.floor((limit - DOING.length - HAPPENED.length) / 2)
  const topicTags = category ? config?.tags?.[category] : undefined
  // The details are complete: a thumb for an answer, a listed kind for a bug or an idea (words too with Other),
  // words for anything else.
  const detailed = category === 'answer' ? !!(answer && thumb && (!other || description.trim()))
    : !!text || (!!topicTags && tags.length > 0 && !tags.includes('other'))
  // Until the person picks a topic: the last answer when the conversation has one, otherwise a bug.
  useEffect(() => { if (answer !== undefined) setCategory((now) => now ?? (answer ? 'answer' : 'bug')) }, [answer])
  const close = () => {
    if (!result && (description.trim() || doing.trim() || images.length || reasons.length || thumb)) setDiscard(true)
    else onClose()
  }
  async function add(files: File[]) {
    if (!files.length || busy || result) return
    const maxImages = Math.min(3, config?.max_images ?? 3)
    const maxBytes = Math.min(3 * 1024 * 1024, config?.max_image_bytes ?? 3 * 1024 * 1024)
    if (files.length + images.length > maxImages) { setError(`Attach up to ${maxImages} screenshots.`); return }
    if (files.some((file) => !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > maxBytes)) {
      setError(`Use PNG, JPEG or WebP screenshots, no larger than ${bytes(maxBytes)} each.`); return
    }
    setBusy('images'); setError('')
    try { const added = await Promise.all(files.map(readImage)); setImages((existing) => [...existing, ...added]) }
    catch (reason) { setError((reason as Error).message) }
    finally { setBusy(null) }
  }
  async function takeScreenshot() {
    if (busy || images.length >= Math.min(3, config?.max_images ?? 3)) return
    const controller = new AbortController()
    capture.current = controller
    setBusy('capture'); setError('')
    try {
      const frame = await captureScreenshot(controller.signal)
      if (!controller.signal.aborted) setScreenshot(frame)
    } catch (reason) {
      if (!controller.signal.aborted) {
        const error = reason as Error
        setError(error.name === 'NotAllowedError' ? 'Screenshot capture was cancelled or denied. You can still paste or attach a screenshot.'
          : error.name === 'InvalidStateError' ? 'Bring this tab to the front and click Take screenshot again. You can also paste or attach a screenshot.' : error.message)
      }
    } finally {
      if (capture.current === controller) capture.current = null
      if (!controller.signal.aborted) setBusy(null)
    }
  }
  const stopDrop = (event: DragEvent) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.stopPropagation() } }
  async function inspect() {
    if (!chatId || busy) return
    setBusy('preview'); setError('')
    try { setPreview(await api.previewFeedbackTrace(chatId)) }
    catch (reason) { setError((reason as Error).message) }
    finally { setBusy(null) }
  }
  async function download() {
    if (!chatId || busy) return
    setBusy('download'); setError('')
    try {
      const blob = await api.exportFeedbackTrace(chatId)
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a'); link.href = url; link.download = 'square-harness-conversation.zip'; link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (reason) { setError((reason as Error).message) }
    finally { setBusy(null) }
  }
  async function send() {
    if (!category || !detailed || busy || !config?.enabled || (includeTrace && !chatId)) return
    setBusy('send'); setError('')
    const rating = category === 'answer' && chatId && answer && thumb ? { chat_id: chatId, answer: answer.index, value: thumb, reasons } : undefined
    try {
      setResult(await api.sendFeedback({ category, description: text, chat_id: includeTrace ? chatId : null, include_trace: includeTrace,
        images: images.map(({ name, mime, data }) => ({ name, mime, data })), ...(rating ? { rating } : {}), ...(topicTags && tags.length ? { tags } : {}) }))
      if (rating) noteRating(rating.chat_id, rating.answer, { value: rating.value, reasons, comment: text, event: null })
    }
    catch (reason) { setError((reason as Error).message) }
    finally { setBusy(null) }
  }
  if (screenshot) return <ScreenshotCrop source={screenshot} maxBytes={Math.min(3 * 1024 * 1024, config?.max_image_bytes ?? 3 * 1024 * 1024)}
    onCancel={() => setScreenshot(null)} onDone={async (file) => {
      const image = await readImage(file)
      setImages((existing) => [...existing, image]); setScreenshot(null)
    }} />
  if (busy === 'capture') return null
  const maxImages = Math.min(3, config?.max_images ?? 3)
  const choose = (topic: FeedbackCategory) => { if (topic !== category) setTags([]); setCategory(topic); setError('') }
  const answerUnavailable = !chatId ? 'Open a conversation to rate one of its answers.'
    : answer === null ? 'This conversation has no answer to rate yet.' : answer === undefined ? 'Looking for the last answer…' : ''
  return <Modal title="Feedback" icon={<CommentIcon />} onClose={busy ? undefined : close} wide>
    <div className="feedback-dialog" data-feedback-dialog onDragEnter={stopDrop} onDragLeave={stopDrop} onDragOver={stopDrop}
      onDrop={(event) => { stopDrop(event); void add([...event.dataTransfer.files]) }}
      onPaste={(event) => {
        const files = [...event.clipboardData.items].filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((file): file is File => !!file)
        if (files.length) { event.preventDefault(); event.stopPropagation(); void add(files) }
      }}>
      {result ? <div className="feedback-result" role="status">
        <h3>{result.status === 'delivered' ? 'Feedback sent' : 'Feedback saved'}</h3>
        <p>{config?.desktop ? 'Saved in this workspace. Download the ZIP to review it before sharing.' :
          result.status === 'delivered' ? 'Thank you. Your feedback was delivered.' : 'Your feedback is saved on the server. Delivery has not been confirmed.'}</p>
        {result.delivery_error && <p className="muted small">{result.delivery_error}</p>}
        <a className="btn" href={api.feedbackArchiveUrl(result.id)} download>{config?.desktop ? 'Download ZIP' : 'Download submitted feedback'}</a>
        <div className="modal-actions"><button type="button" className="btn btn-primary" onClick={onClose}>Done</button></div>
      </div> : <form onSubmit={(event) => { event.preventDefault(); void send() }}>
        <h3 className="feedback-heading">What is it about?</h3>
        <div className="feedback-topics" role="radiogroup" aria-label="What is it about?">
            {TOPICS.map((topic) => {
              const unavailable = topic.id === 'answer' ? answerUnavailable : ''
              return <button key={topic.id} type="button" role="radio" aria-checked={category === topic.id} title={unavailable || topic.hint}
                className={'feedback-topic' + (category === topic.id ? ' feedback-topic-on' : '')} disabled={!!unavailable} onClick={() => choose(topic.id)}>
                {topic.title}
              </button>
            })}
        </div>
        <p className="muted small feedback-topic-hint">{category ? TOPICS.find((topic) => topic.id === category)?.hint
          : answerUnavailable}</p>
        {category && <div className="feedback-section">
        {category === 'answer' && answer && config?.reasons && <>
          <h3 className="feedback-heading">{prefill.answer !== undefined ? 'How was this answer?' : 'How was the last answer?'}</h3>
          <div className="feedback-thumbs">
            {(['up', 'down'] as const).map((value) => <button key={value} type="button" aria-pressed={thumb === value}
              className={'btn feedback-thumb' + (thumb === value ? ' feedback-thumb-on' : '')}
              onClick={() => { if (thumb !== value) { setThumb(value); setReasons([]) } }}>
              {value === 'up' ? <ThumbUpIcon size={16} /> : <ThumbDownIcon size={16} />}<span>{value === 'up' ? 'Good' : 'Bad'}</span>
            </button>)}
          </div>
          {thumb && <>
            <p className="field-label">{thumb === 'up' ? 'What was good?' : 'What went wrong?'} <span className="muted">Choose any that apply</span></p>
            <ReasonPicker reasons={config.reasons[thumb]} context={answer.context} chosen={reasons} onChange={setReasons} />
            <label className="field feedback-comment"><span className="field-label">Comment {!other && <span className="muted">Optional</span>}</span>
              <textarea aria-label="Comment" rows={2} maxLength={limit} value={description} onChange={(event) => setDescription(event.target.value)}
                placeholder={other ? 'Tell us what happened (required for Other)' : thumb === 'up' ? 'What made it useful?' : 'What did you expect instead?'} /></label>
          </>}
        </>}
        {category === 'bug' && <>
          <h3 className="feedback-heading">What went wrong in the interface?</h3>
          {topicTags && <ReasonPicker reasons={topicTags} context={[]} chosen={tags} onChange={setTags} />}
          <label className="field"><span className="field-label">What happened? {topicTags && tags.length > 0 && !tags.includes('other') && <span className="muted">Optional</span>}</span>
            <textarea aria-label="What happened" rows={3} maxLength={bugField} value={description}
              placeholder="What did you see, and what did you expect?" onChange={(event) => setDescription(event.target.value)} /></label>
          <label className="field"><span className="field-label">What were you doing? <span className="muted">Optional</span></span>
            <textarea aria-label="What were you doing" rows={2} maxLength={bugField} value={doing}
              placeholder="For example: I asked for a review of my PDF, then clicked Pause." onChange={(event) => setDoing(event.target.value)} /></label>
        </>}
        {category === 'math' && <>
          <h3 className="feedback-heading">What is mathematically wrong?</h3>
          {topicTags && <ReasonPicker reasons={topicTags} context={[]} chosen={tags} onChange={setTags} />}
          <label className="field"><span className="field-label">The issue {topicTags && tags.length > 0 && !tags.includes('other') && <span className="muted">Optional</span>}</span>
            <textarea aria-label="Feedback description" rows={3} maxLength={limit} value={description}
              placeholder="Which statement, step or result is wrong, and why? Quote it if you can."
              onChange={(event) => setDescription(event.target.value)} /></label>
          <p className="muted small">The conversation’s trace, included by default below, lets us see the full answer.</p>
        </>}
        {(category === 'suggestion' || category === 'other') && <>
          <h3 className="feedback-heading">{category === 'suggestion' ? 'What is your idea?' : 'What would you like to tell us?'}</h3>
          {topicTags && <ReasonPicker reasons={topicTags} context={[]} chosen={tags} onChange={setTags} />}
          <label className="field"><span className="field-label">{category === 'suggestion' ? 'Your idea' : 'Your message'}
            {topicTags && tags.length > 0 && !tags.includes('other') && <span className="muted"> Optional</span>}</span>
            <textarea aria-label="Feedback description" rows={3} maxLength={limit} value={description}
              placeholder={category === 'suggestion' ? 'What should Square Harness do, and when would it help you?' : ''}
              onChange={(event) => setDescription(event.target.value)} /></label>
        </>}
        </div>}
        <div className="feedback-section">
          <h3 className="feedback-heading">Anything to show us?</h3>
          <p className="muted small">Optional. Screenshots can also be pasted or dropped here.</p>
          <div className="feedback-images">
            {images.map((image, index) => <figure key={index}><img src={image.preview} alt={`Attached screenshot: ${image.name}`} /><figcaption>{image.name}</figcaption>
              <button type="button" className="icon-btn" disabled={!!busy} aria-label={`Remove screenshot ${image.name}`} onClick={() => setImages((items) => items.filter((_, i) => i !== index))}><CloseIcon size={15} /></button>
            </figure>)}
          </div>
          <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden onChange={(event) => { void add([...(event.target.files || [])]); event.target.value = '' }} />
          <div className="feedback-screenshot-actions">
            {typeof navigator.mediaDevices?.getDisplayMedia === 'function' && <button type="button" className="btn btn-small" disabled={!!busy || images.length >= maxImages} onClick={() => void takeScreenshot()}>Take screenshot</button>}
            <button type="button" className="btn btn-small" disabled={!!busy || images.length >= maxImages} onClick={() => input.current?.click()}><PlusIcon size={15} /> Add screenshots</button>
          </div>
          <p className="muted small">Up to three PNG, JPEG or WebP images, 3 MB each.</p>
          <div className="feedback-trace">
            <label className="feedback-checkbox"><input type="checkbox" checked={includeTrace} disabled={!config || !chatId || !!busy} onChange={(event) => { setIncludeTrace(event.target.checked); setPreview(null) }} />
              <span>Include this conversation’s trace</span></label>
            {chatId ? <p className="muted small">{chatTitle || 'Current conversation'}. This can include messages, model thinking and tool activity. {config?.desktop ? 'You can review the trace before saving.' : 'You can optionally inspect or download the trace before sending.'}</p>
              : <p className="muted small">Open a conversation to include its trace. Other conversations are never attached.</p>}
            {config?.desktop && includeTrace && <p className="warning-note">Square removes direct command arguments and results. Messages, model thinking and screenshots may still contain private information.</p>}
            {includeTrace && <>
              <div className="feedback-trace-actions"><button type="button" className="btn btn-small" disabled={!!busy} onClick={() => void inspect()}>{busy === 'preview' ? 'Reading…' : 'Preview trace files'}</button>
                <button type="button" className="btn btn-small" disabled={!!busy} onClick={() => void download()}>{busy === 'download' ? 'Preparing ZIP…' : 'Download trace ZIP'}</button></div>
              {preview && <div className="feedback-manifest"><p className="small">{preview.files.length} files · {bytes(preview.size)}</p><ul>{preview.files.map((file) => <li key={file.name}><span>{file.name}</span><span>{bytes(file.size)}</span></li>)}</ul></div>}
              {preview?.scope && <p className="muted small">{preview.scope}{preview.redacted ? '. Recognized credentials are redacted.' : ''}</p>}
              {!!preview?.omissions?.length && <div className="feedback-omissions"><p className="muted small">Not included:</p><ul>{preview.omissions.map((item, index) => <li key={index}>{item.name}: {item.reason}</li>)}</ul></div>}
              {preview && <p className="muted small">A running conversation can still change. The ZIP captures its trace when downloaded or {config?.desktop ? 'saved' : 'sent'}.</p>}
            </>}
          </div>
          {config?.delivery_mode === 'slack_files' && <p className="muted small">Your feedback, screenshots and any selected trace are sent to the private Square Harness Slack channel.</p>}
          {config?.enabled && !config.delivery_configured && <p className="muted small">{config.desktop ? 'Your report stays in this workspace unless you share it.' : 'Delivery is not configured. Your feedback will be saved on this server.'}</p>}
        {config?.desktop && config.ratings && <p className="muted small">Your thumbs and survey answers stay on this computer too. <a className="link-btn"
          href={api.feedbackEventsExportUrl} download>Download them as a ZIP</a> to review and share them.</p>}
        </div>
        {config && !config.enabled && <p className="warning-note">Feedback is not enabled for this installation.</p>}
        <ErrorNote>{error}</ErrorNote>
        {discard ? <div className="warning-note" role="alert"><p>Discard this feedback draft?</p><div className="modal-actions">
          <button type="button" className="btn" onClick={() => setDiscard(false)}>Keep editing</button><button type="button" className="btn btn-delete" onClick={onClose}>Discard draft</button>
        </div></div> : <div className="modal-actions">
          <button type="button" className="btn" disabled={!!busy} onClick={close}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={!!busy || !config?.enabled || !category || !detailed || (includeTrace && !chatId)}>{config?.desktop ? (busy === 'send' ? 'Saving…' : 'Save feedback') : (busy === 'send' ? 'Sending…' : 'Send feedback')}</button>
        </div>}
      </form>}
    </div>
  </Modal>
}
