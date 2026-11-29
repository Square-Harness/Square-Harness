// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

import { useEffect, useState, type FormEvent } from 'react'
import { api, type ReviewVariant } from '../api'
import { WorkspaceSwitch } from '../components/Shell'
import { Collapse, ErrorNote, FilePicker, NumberField, OptionalNumberField } from '../components/common'
import { describeLimits, effortLimits } from '../effort'
import { useDropTarget } from '../drop'
import { go } from '../router'
import { Glyph } from '../components/Glyph'
import { useApp } from '../store'
import { capacityFull } from '../concurrency'
import { FIXED_VARIANTS, VARIANT_COVERS, VARIANT_NAMES, VARIANTS } from '../review'
import { BusyNote, queuedMessage } from './shared'

type Kind = 'literature' | 'referee'
type Copy = { title: string; lede: string; placeholder: string; pinHint: string; field: string; files: string; noun: string }

const LITERATURE: Copy = {
  title: 'Write a literature review',
  lede: 'Trace a mathematical question through its main results, proofs and remaining questions. The review links each cited work and indicates where it could consult the paper itself.',
  placeholder: 'Observability and null controllability of the heat equation: the main results, from the classical Carleman estimates to recent work.',
  pinHint: 'Optional. A pinned manuscript helps define the topic. Public searches use mathematical terms.',
  field: 'Scope and request', files: 'Pinned sources', noun: 'literature review',
}

// The Review notebook holds four kinds of review; the engine kind stays 'referee'.
const REVIEW: Record<ReviewVariant, Copy> = {
  quick: {
    title: 'Check a proof',
    lede: 'Paste a statement and its proof, or pin a file and say which result. Independent passes read the proof line by line, adversarially and against the results it uses; each alleged error is re-checked, and every objection points to the proof lines. The proof is never rewritten.',
    placeholder: 'Lemma. Let (u_n) be a bounded sequence in H^1(0,1). Then a subsequence converges strongly in L^2(0,1).\nProof. …',
    pinHint: 'Optional: instead of pasting, pin a TeX, Markdown, text or PDF file and name the result below.',
    field: 'Statement and proof', files: 'Or pin a file', noun: 'proof check',
  },
  review: {
    title: 'Review a manuscript',
    lede: 'Two readers independently examine the manuscript. You can read the first report while the final reviewer checks their findings against the paper. Specify a focus or a target journal if you have one.',
    placeholder: 'Paste the paper’s URL here. You can add a focus, such as the proof of Theorem 1.4.',
    pinHint: 'TeX, PDF, Markdown and text files are supported.',
    field: 'Paper link or review instructions', files: 'Or pin a manuscript', noun: 'review',
  },
  typos: {
    title: 'Check the typos of a manuscript',
    lede: 'Pin the manuscript. The harness proofreads the whole paper part by part for typos, misprinted formulas, undefined symbols, wrong cross-references and unclear sentences, then checks every suggested correction against the paper. No proof is checked: ask for a Review for that.',
    placeholder: 'Optional focus, e.g. only Sections 3 and 4.',
    pinHint: 'Pin the manuscript (a TeX source gives the best typo check; PDF, Markdown and text work too).',
    field: 'Focus of the typo check (optional)', files: 'Manuscript', noun: 'typo check',
  },
  journal: {
    title: 'Review a manuscript',
    lede: 'The former detailed review, now the review.',
    placeholder: '', pinHint: '', field: 'Focus of the review (optional)', files: 'Manuscript', noun: 'review',
  },
  explain: {
    title: 'Explain a result',
    lede: 'Paste a lemma or theorem with its proof, or pin a file and say which result. You get what it says, the idea, a line-by-line walkthrough for short proofs, the standard facts used and where each hypothesis matters: precise, for a mathematician from another field.',
    placeholder: 'Lemma. …\nProof. …',
    pinHint: 'Optional: instead of pasting, pin a file and name the result below.',
    field: 'Result and proof', files: 'Or pin a file', noun: 'explanation',
  },
}

const VARIANT_KEY = 'square.review.variant'

function savedVariant(): ReviewVariant {
  try {
    const value = window.localStorage.getItem(VARIANT_KEY)
    return VARIANTS.includes(value as ReviewVariant) ? (value as ReviewVariant) : 'quick'
  } catch {
    return 'quick'
  }
}

export function ResearchNew({ kind }: { kind: Kind }) {
  const { status, snapshot } = useApp()
  const d = status?.defaults
  const [variant, setVariant] = useState<ReviewVariant>(savedVariant)
  const review = kind === 'referee'
  const copy = review ? REVIEW[variant] : LITERATURE
  const manuscript = review && FIXED_VARIANTS.includes(variant)
  const pasted = review && !manuscript
  const [goal, setGoal] = useState('')
  const [target, setTarget] = useState('')
  const [files, setFiles] = useState<string[]>([])
  const [rounds, setRounds] = useState(5)
  const [tokens, setTokens] = useState<number | null>(null)
  const [minutes, setMinutes] = useState(30)
  const [inputTokens, setInputTokens] = useState<number | null>(null)
  const [requests, setRequests] = useState<number | null>(null)
  const [chars, setChars] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [queuedNote, setQueuedNote] = useState('')

  const uploading = useDropTarget(!review ? 'Pinned as sources for the report' : manuscript ? 'Pinned as the manuscript' : 'Pinned as the source',
    (paths) => setFiles((items) => [...new Set([...items, ...paths])]))

  const applyLimits = (kind: ReviewVariant) => {
    if (!d) return
    const limits = effortLimits(review ? 'research' : 'literature', d, review && FIXED_VARIANTS.includes(kind))
    setRounds(limits.rounds!)
    setTokens(limits.tokens)
    setMinutes(limits.seconds / 60)
    setInputTokens(limits.input_tokens!)
    setRequests(limits.requests ?? null)
    setChars(limits.chars ?? null)
  }
  useEffect(() => {
    if (!d) return
    applyLimits(variant)
    // Only when the launch defaults arrive.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d])
  const chooseVariant = (next: ReviewVariant) => {
    setVariant(next)
    applyLimits(next)
    setError('')
    try { window.localStorage.setItem(VARIANT_KEY, next) } catch { /* a convenience only */ }
  }
  const paperReview = manuscript && variant !== 'typos'

  const running = capacityFull(snapshot, status)
  const noun = copy.noun
  const fileNamed = /\.(tex|md|txt|pdf)\b/.test(goal.replace(/https?:\/\/\S+/gi, ''))
  const paperLinked = paperReview && /\bhttps?:\/\/[^\s<>]+/i.test(goal)
  const hasManuscript = files.length > 0 || fileNamed || paperLinked
  const ready = !!d && (!review ? !!goal.trim()
    : manuscript ? hasManuscript
      : files.length ? !!(goal.trim() || target.trim()) : !!goal.trim())
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (uploading) return
    setBusy(true)
    setError('')
    setQueuedNote('')
    const request = goal.trim() || (variant === 'typos' && review ? 'Check the typos and the presentation of this manuscript.'
      : manuscript ? 'Please review the proofs in this paper for errors, gaps and typos.'
      : `${variant === 'quick' ? 'Check the proof of' : 'Explain'} ${target.trim()}.`)
    try {
      const result = await api.startResearch({
        kind, goal: request, source_files: files, rounds, tokens, seconds: minutes * 60,
        input_tokens: inputTokens, requests, chars, queue: true,
        ...(review ? { variant, target: files.length ? target.trim() : '' } : {}),
      })
      if (result.task.state === 'queued') {
        setQueuedNote(queuedMessage(result.task.title))
        setGoal('')
        setTarget('')
        setFiles([])
      } else if (result.id) go(kind, result.id)
      else setError(result.task.error || `The ${noun} did not start.`)
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="sheet paper">
      <form className="sheet-inner compose" onSubmit={submit} noValidate>
        <div className="entry"><span className="in-margin" /><WorkspaceSwitch /></div>
        <div className="entry">
          <span className="in-margin margin-glyph" aria-hidden="true"><Glyph mode={review ? VARIANT_COVERS[variant] : kind} /></span>
          <div>
            {review && (
              <div className="segmented" role="group" aria-label="Kind of review">
                {VARIANTS.map((item) => (
                  <button key={item} type="button" aria-pressed={variant === item} onClick={() => chooseVariant(item)}>
                    <span className="segmented-mark" aria-hidden="true"><Glyph mode={VARIANT_COVERS[item]} /></span>{VARIANT_NAMES[item]}
                  </button>
                ))}
              </div>
            )}
            <h1 className="page-title">{copy.title}</h1>
            <p className="lede">{copy.lede}</p>
            {(!review || paperReview) && (
              <p className="network-note network-online">
                {paperReview
                  ? 'The reviewer can search for and open cited works. Public search services receive bibliographic queries.'
                  : 'Public search services receive short topic queries. The review can download papers to check their results.'}
              </p>
            )}
          </div>
        </div>
        <div className="entry">
          <span className="in-margin" />
          <label className="field">
            <span className="field-label">{copy.field}</span>
            <textarea className="goal-input" rows={pasted ? 9 : 5} value={goal} onChange={(event) => setGoal(event.target.value)}
              placeholder={copy.placeholder} required={!manuscript} />
          </label>
        </div>
        <div className="entry">
          <span className="in-margin" />
          <div className="field">
            <span className="field-label">{copy.files}</span>
            <FilePicker selected={files} onChange={setFiles} allowPdf allowImages />
            <span className="field-hint">{copy.pinHint}</span>
          </div>
        </div>
        {pasted && files.length > 0 && (
          <div className="entry">
            <span className="in-margin" />
            <label className="field">
              <span className="field-label">Which result</span>
              <span className="field-input"><input type="text" value={target} onChange={(event) => setTarget(event.target.value)}
                placeholder="Lemma 3.2, Theorem 1.4, or a label such as lem:compact" /></span>
              <span className="field-hint">The harness finds the statement, its proof and the results it cites in the pinned file.</span>
            </label>
          </div>
        )}
        <div className="entry">
          <span className="in-margin" />
          <div>
            {d && !review && <div className="effort">
              <span className="field-label">High effort</span>
              <p className="field-hint effort-summary">{describeLimits('literature', { seconds: minutes * 60, requests, tokens })}.</p>
            </div>}
            {manuscript && <p className="field-hint">{variant === 'typos' ? 'A typo check' : 'A review'} has a fixed checking depth.</p>}
            <Collapse summary="Advanced limits">
              <div className="field-grid">
                {pasted && <NumberField label="Tries (sets passes and depth)" value={rounds} onChange={setRounds} min={1} />}
                <OptionalNumberField label="Total output token limit" value={tokens} onChange={setTokens} hint="Optional. Leave blank for no cumulative limit." />
                <NumberField label="Time" value={minutes} onChange={setMinutes} min={0.001} step={0.001} suffix="min" />
                <OptionalNumberField label="Total input token limit" value={inputTokens} onChange={setInputTokens} step={10000} hint="Optional. Repeated input counts again; this is not the context size." />
                {paperReview && <OptionalNumberField label="Evidence characters" value={chars} onChange={setChars} step={1000} hint="Returned by literature tools" />}
                {(!review || paperReview) && <OptionalNumberField label="Web requests" value={requests} onChange={setRequests} min={0} step={1} hint="External retrievals" />}
              </div>
            </Collapse>
          </div>
        </div>
        <div className="entry">
          <span className="in-margin" />
          <div className="form-actions">
            <ErrorNote>{error}</ErrorNote>
            {queuedNote && <p className="queued-note" role="status">{queuedNote}</p>}
            {running && <BusyNote queue />}
            <button type="submit" className="btn btn-primary btn-large" disabled={busy || !!uploading || !ready}>
              {uploading ? 'Uploading…' : busy ? 'Starting…' : running ? `Add ${noun} to the queue` : `Start ${noun}`}
            </button>
            {manuscript && !hasManuscript && <p className="field-hint">{paperReview
              ? 'Paste a paper link, pin a manuscript, or name its workspace file.'
              : 'Pin the manuscript, or name its file in the request.'}</p>}
            {pasted && files.length > 0 && !goal.trim() && !target.trim() && <p className="field-hint">Name the result to {variant === 'quick' ? 'check' : 'explain'}.</p>}
          </div>
        </div>
      </form>
    </div>
  )
}
