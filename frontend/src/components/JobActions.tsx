// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Job page actions that change a saved job: resuming with an explicit extra allowance, and deletion.
// Both are explicit user actions; the server records an addition in the job's state and report.
// StopTurn ends the Assistant turn that is running the job.
import { useContext, useState } from 'react'
import { api, type AllowanceAdditions, type Budget, type Chat, type TaskSummary } from '../api'
import { count, duration } from '../format'
import { closeGoneTabs, go } from '../router'
import { KeptTab } from '../keptTabs'
import { applyConversationState, conversationAction, getState, refreshLists, useApp } from '../store'
import { ErrorNote, Modal, NumberField } from './common'
import { PauseIcon, PlayIcon, StopIcon, TrashIcon } from './Icons'

type Usage = {
  tokens: Budget; seconds: Budget; rounds?: Budget; input_tokens?: Budget
  exhausted?: 'tokens' | 'input_tokens' | 'seconds' | null; serverInputLimit?: number | null
}

const nearLimit = (budget: Budget) => budget.limit !== null && budget.limit > 0
  && budget.used + (budget.reserved ?? 0) + (budget.uncertain ?? 0) >= 0.8 * budget.limit

// The server's bounds for one addition (proof.py, research.py).
const MAX_TOKENS = Number.MAX_SAFE_INTEGER, MAX_MINUTES = Math.floor(Number.MAX_SAFE_INTEGER / 60), MAX_ROUNDS = Number.MAX_SAFE_INTEGER

/** Only suggest an addition for the exhausted resource. A proof can request one more solve and review. */
function proposal(kind: 'proof' | 'research', usage: Usage, tokenStep: number) {
  const roundUp = (value: number) => Math.min(MAX_TOKENS, Math.max(1000, Math.ceil(value / 1000) * 1000))
  return {
    tokens: usage.tokens.limit === null ? 0 : kind === 'proof' ? roundUp(tokenStep)
      : usage.exhausted === 'tokens' ? usage.tokens.limit : 0,
    minutes: usage.seconds.limit !== null && (kind === 'proof' ? nearLimit(usage.seconds) : usage.exhausted === 'seconds') ? 30 : 0,
    rounds: kind === 'proof' && usage.rounds && usage.rounds.limit !== null && usage.rounds.used >= usage.rounds.limit ? 1 : 0,
  }
}

/** `tokenStep`: what one solve and its review can take, for a proof. */
export function ResumeMore({ kind, id, usage, tokenStep = 0, disabled, run }: {
  kind: 'proof' | 'research'; id: string; usage: Usage; tokenStep?: number; disabled?: boolean
  /** A job a conversation owns: offered only once its run has ended and it can continue; resumes in that conversation. */
  run?: { chat: string; version: number; actions: { continue: boolean } } | null
}) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="btn" disabled={disabled || (!!run && !run.actions.continue)} onClick={() => setOpen(true)}
      title={run && !run.actions.continue ? 'Available once this job has ended, or after Stop all'
        : 'Continue the saved work with a larger allowance that you choose'}>
      <PlayIcon size={16} /> {usage.exhausted === 'input_tokens' ? 'Review input limit…' : 'Resume with more budget…'}
    </button>
    {open && <ResumeMoreDialog kind={kind} id={id} usage={usage} tokenStep={tokenStep} run={run} onClose={() => setOpen(false)} />}
  </>
}

function ResumeMoreDialog({ kind, id, usage, tokenStep, run, onClose }: {
  kind: 'proof' | 'research'; id: string; usage: Usage; tokenStep: number; run?: { chat: string; version: number } | null; onClose: () => void
}) {
  const initial = proposal(kind, usage, tokenStep)
  const input = usage.input_tokens
  const inputStopped = usage.exhausted === 'input_tokens'
  const extraRoom = Math.max(0, (usage.serverInputLimit ?? MAX_TOKENS) - (input?.limit ?? MAX_TOKENS))
  const [extraInput, setExtraInput] = useState(inputStopped ? Math.min(extraRoom, input?.limit ?? 0) : 0)
  const [tokens, setTokens] = useState(initial.tokens)
  const [minutes, setMinutes] = useState(initial.minutes)
  const [rounds, setRounds] = useState(initial.rounds)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const whole = (value: number, max: number) => Number.isInteger(value) && value >= 0 && value <= max
  const ceiling = usage.tokens.limit !== null
  const valid = whole(tokens, ceiling ? MAX_TOKENS : 0) && whole(minutes, MAX_MINUTES) && whole(rounds, MAX_ROUNDS)
    && whole(extraInput, extraRoom) && (!inputStopped || extraInput > 0) && tokens + minutes + rounds + extraInput > 0
  const canRemove = inputStopped && input?.limit != null && usage.serverInputLimit == null
  const additions: AllowanceAdditions = {
    ...(tokens > 0 ? { add_tokens: tokens } : {}),
    ...(extraInput > 0 ? { add_input_tokens: extraInput } : {}),
    ...(minutes > 0 ? { add_seconds: minutes * 60 } : {}),
    ...(kind === 'proof' && rounds > 0 ? { add_rounds: rounds } : {}),
  }
  const parts = [
    extraInput > 0 && `${count(extraInput)} input tokens`,
    tokens > 0 && `${count(tokens)} output tokens`,
    minutes > 0 && `${duration(minutes * 60)} of working time`,
    kind === 'proof' && rounds > 0 && `${rounds} ${rounds === 1 ? 'attempt' : 'attempts'}`,
  ].filter(Boolean) as string[]
  const limit = (budget: Budget | undefined, show: (value: number) => string) =>
    budget ? `${show(budget.used)} used${budget.limit === null ? '' : ` of ${show(budget.limit)}`}` : ''
  async function resume(removeInputLimit = false) {
    if (saving || (removeInputLimit ? !canRemove : !valid)) return
    setSaving(true); setError('')
    try {
      const options = run ? { version: getState().conversationStates[run.chat]?.version ?? run.version, chat: run.chat } : {}
      const result = await (kind === 'proof' ? api.resumeProof(id, true, additions, options)
        : api.resumeResearch(id, true, 0, removeInputLimit ? { remove_input_limit: true } : additions, options))
      applyConversationState(result.conversation_state)
      refreshLists()
      onClose()
    } catch (reason) { setError((reason as Error).message); setSaving(false) }
  }
  return <Modal title={inputStopped ? 'Resume after an input limit' : 'Resume with more budget'} icon={<PlayIcon />} onClose={saving ? undefined : onClose}>
    <form onSubmit={(event) => { event.preventDefault(); void resume() }}>
      <p className="modal-lede">{inputStopped
        ? 'The next call needed more input than the job had left. Each call counts the conversation and sources sent to the model.'
        : 'Continue this saved job with the extra allowance you choose below.'}</p>
      {input?.limit != null && usage.serverInputLimit != null && <p className="muted small">
        The server allows up to {count(usage.serverInputLimit)} input tokens for this job.
        {!extraRoom && inputStopped && ' The server limit needs to be raised before this job can continue.'}
      </p>}
      <div className="field-grid">
        {input?.limit != null && <NumberField label="Extra input tokens" value={extraInput} onChange={setExtraInput}
          min={0} max={extraRoom} hint={limit(input, count) + '.'} />}
        {!inputStopped && ceiling && <NumberField label="Extra output tokens" value={tokens} onChange={setTokens} min={0} max={MAX_TOKENS}
          hint={limit(usage.tokens, count) + (kind === 'proof' ? `. One solve and review take up to ${count(tokenStep)}.` : '.')} />}
        {!inputStopped && usage.seconds.limit !== null && <NumberField label="Extra working time" suffix="min" value={minutes}
          onChange={setMinutes} min={0} max={MAX_MINUTES} hint={limit(usage.seconds, duration) + '.'} />}
        {kind === 'proof' && <NumberField label="Extra attempts" value={rounds} onChange={setRounds} min={0} max={MAX_ROUNDS}
          hint={limit(usage.rounds, (value) => String(value)) + (usage.rounds && usage.rounds.limit !== null && usage.rounds.used >= usage.rounds.limit ? '. All attempts are used: add at least one.' : '.')} />}
      </div>
      <p className="muted small" role="status">{parts.length
        ? `Adds ${parts.join(', ')} to this ${kind === 'proof' ? 'proof' : 'job'}'s allowance. The addition is recorded in its saved state and report.`
        : extraRoom || !inputStopped ? 'Choose at least one addition.' : ''}</p>
      {canRemove && <p className="muted small">You can also remove this job’s cumulative input limit. Account and model limits still apply.</p>}
      <ErrorNote>{error}</ErrorNote>
      <div className="modal-actions">
        <button type="button" className="btn" disabled={saving} onClick={onClose}>Cancel</button>
        {canRemove && <button type="button" className="btn" disabled={saving} onClick={() => void resume(true)}>Resume without input limit</button>}
        <button type="submit" className="btn btn-primary" disabled={!valid || saving}>{saving ? 'Resuming…' : 'Resume with this budget'}</button>
      </div>
    </form>
  </Modal>
}

// Pause all and Stop all act on the whole conversation: every page that has them says how far they reach.
export const pauseAllTitle = (conversation: string) => `Pauses every job of ${conversation} at its next checkpoint. The work is saved and can be resumed.`
const stopAllTitle = (conversation: string) => `Stops everything in ${conversation} for good, scheduled work included. Saved work is kept.`

/** Pause all or Resume all, and Stop all, in the head of a worker's page while its work is open: they act on the whole
 * conversation, as the buttons beside its message box do. `stopNote`: what else Stop does here. */
export function ConversationControls({ chat, paused, title, stopNote = '', onError }: {
  chat: Chat; paused: boolean; title: string; stopNote?: string; onError: (message: string) => void
}) {
  const state = useApp().conversationStates[chat.id] ?? chat.conversation_state
  if (!state) return null
  const { pause_all, resume_all, stop_all } = state.controls
  const act = (action: 'pause' | 'resume' | 'stop') => {
    onError('')
    conversationAction(chat.id, action, state.version).catch((reason: Error) => onError(reason.message))
  }
  return <>
    {paused ? resume_all && <button type="button" className="btn btn-primary" title={`Resumes every paused job of ${title}`} onClick={() => act('resume')}>
      <PlayIcon size={16} /> Resume all</button>
      : <button type="button" className="btn" disabled={!pause_all} title={pauseAllTitle(title)} onClick={() => act('pause')}><PauseIcon size={16} /> Pause all</button>}
    {(!paused || stop_all) && <button type="button" className="btn btn-delete" disabled={!stop_all} title={stopAllTitle(title) + stopNote} onClick={() => act('stop')}>
      <StopIcon size={16} /> Stop all</button>}
  </>
}

/** Beside Pause on the page of a job the Assistant is running: stop the Assistant's turn for good.
    A job started on its own page has no turn to close, so it only pauses. A job a conversation owns: Stop all of that
    conversation (`onStop`). */
export function StopTurn({ task, onError, conversation, stopping = false, onStop }: {
  task?: TaskSummary; onError?: (message: string) => void; conversation?: string; stopping?: boolean; onStop?: () => void
}) {
  if (onStop) {
    return <button type="button" className="btn btn-delete" disabled={stopping}
      title={stopAllTitle(conversation || 'this conversation')} onClick={onStop}>
      <StopIcon size={16} /> Stop all
    </button>
  }
  if (task?.kind !== 'chat') return null
  return <button type="button" className="btn btn-delete" disabled={!!task.killed}
    title="Stop the Assistant's turn for good: it cannot be resumed. This job keeps its saved work."
    onClick={() => { onError?.(''); api.kill(task.id).catch((reason: Error) => onError?.(reason.message)) }}>
    <StopIcon size={16} /> {task.killed ? 'Stopping…' : 'Stop'}
  </button>
}

export function DeleteProof({ id, disabled }: { id: string; disabled?: boolean }) {
  const tab = useContext(KeptTab)
  const [open, setOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  async function remove() {
    setDeleting(true); setError('')
    try {
      await api.deleteProof(id)
      refreshLists()
      // In a notebook tab, the tab closes and the conversation stays; on its own page, the proofs' page follows.
      if (tab) closeGoneTabs([tab]); else go('prove')
    } catch (reason) { setError((reason as Error).message); setDeleting(false) }
  }
  return <>
    <button type="button" className="btn btn-quiet btn-delete" disabled={disabled}
      title={disabled ? 'Pause the proof before deleting it' : 'Move this proof to the trash'} onClick={() => setOpen(true)}>
      <TrashIcon size={15} /> Delete…
    </button>
    {open && <Modal title="Delete this proof?" icon={<TrashIcon />} tone="danger" onClose={deleting ? undefined : () => setOpen(false)}>
      <p>The proof leaves the proof history and its saved files move to this workspace's trash, where they can still be recovered by hand. Conversations that started it keep their messages.</p>
      <ErrorNote>{error}</ErrorNote>
      <div className="modal-actions">
        <button type="button" className="btn" disabled={deleting} onClick={() => setOpen(false)}>Cancel</button>
        <button type="button" className="btn btn-delete" disabled={deleting} onClick={() => void remove()}>
          <TrashIcon size={16} /> {deleting ? 'Deleting…' : 'Delete proof'}
        </button>
      </div>
    </Modal>}
  </>
}
