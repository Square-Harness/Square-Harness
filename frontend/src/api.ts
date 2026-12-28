// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// Typed client for the harness's local /api. Shapes mirror mathagent/gui/store.py.
import type { EffortLevel } from './effort'
import { chatTitle } from './format.ts'

export type Budget = { used: number; limit: number | null; reserved?: number; uncertain?: number }

export type WorkProgress = {
  phase: string
  completed: number
  total: number
  unit: string
  scope: string
  partial: boolean
  resumable?: boolean
}

export type AssistantBudget = {
  tokens: Budget
  input_tokens?: { used: number; limit: number | null }
  seconds: Budget
  context?: Budget
}

export type Defaults = {
  api_profile?: string
  literature_presets?: Partial<Record<EffortLevel, { seconds: number; requests: number }>>
  budget_profile?: string
  effort_presets?: Partial<Record<EffortLevel, {
    tries: number; minutes: number; tokens: number | null; research_tokens: number | null; input: number | null
    requests: number; chars: number; solve_tokens: number; verify_tokens: number
    repair_tokens?: number; proof_seconds?: number; proof_call_seconds?: number
  }>> | null
  ctx: number
  predict: number
  think: boolean
  proof_rounds: number
  proof_tokens: number | null
  proof_seconds: number
  proof_call_seconds?: number | null
  proof_solve_tokens: number
  proof_verify_tokens: number
  proof_repair_tokens: number | null
  proof_min_solve_tokens: number | null
  research_rounds: number
  research_tokens: number | null
  research_input_tokens: number | null
  research_seconds: number
  research_requests: number | null
  research_chars: number
}

export type TesterAllowance = {
  limit_nanos: number
  charged_nanos: number
  input_tokens: number
  output_tokens: number
  input_per_million: string
  output_per_million: string
}

export type Account = {
  email: string
  logout_url: string
  sharing_enabled?: boolean
}

export type ChatShare = { url: string | null; shared_at: string | null }

export type MemoryType = 'user' | 'feedback' | 'project' | 'reference'
/** One note of the Assistant's memory, as listed: `name` has no `.md`; `sources` marks a note written in a turn that
 * had read files or web pages. */
export type MemoryNote = { name: string; description: string; type: MemoryType; created: string; modified: string; chat: string; sources: boolean; chars: number; revision: string
  /** Who wrote its current text; '' for a note older than the field. */
  by: '' | 'user' | 'assistant' | 'review' | 'import'
  /** A note of the user that the Assistant has changed since. */
  edited: boolean
  /** Why the note's file cannot be read (edited by hand, damaged): it can only be deleted here. */
  problem?: string }
/** A preference file that cannot be read: its path from `.mathagent`, and what that means, said to the user. */
export type PreferenceProblem = { file: string; text: string }
export type MemoryRef = { scope: 'user' | 'project'; project: string | null; name: string }
/** What a "Saved to memory" line of a conversation carries: the note, and the version that change left. With
 * `read`, the line says that the Assistant read the notes of another project (`project`), which it can show, or
 * an earlier conversation (`chat`, of kind `kind`), which it can open. */
export type MemoryChange = MemoryRef & { action: 'saved' | 'updated' | 'deleted' | 'read'; revision?: string; first?: boolean;
  chat?: string; kind?: 'critic' | 'explore' | 'free'
  /** `undone`: the user undid this change, or deleted the note since. `review`: written by the review after the reply.
   * `expired`: the text this Undo needed was erased (the conversation went on). */
  undone?: boolean; review?: boolean; expired?: boolean }
/** A note proposed from another assistant's memory, which the user ticks to keep. */
export type MemoryProposal = { description: string; type: MemoryType; text: string }
export type MemoryOverview = { enabled: boolean; projects_off: string[]; user: MemoryNote[]; projects: { id: string; name: string; notes: MemoryNote[] }[]
  /** The switches cannot be read: notes are paused until the user sets them again. */
  problem?: string }

export type Personalization = {
  instructions: string
  macros: string
  /** The typo check's words to keep: words accepted as written, and notes (sentences) its models follow. */
  typo_words: string
  revision: string
  /** What of the settings could not be read; each part takes its default meanwhile. */
  problems?: PreferenceProblem[]
}

export type Project = {
  id: string
  name: string
  notes: string
  revision: string
  folder: string
  created_at: string
  updated_at: string
}

export type FeedbackCategory = 'bug' | 'suggestion' | 'math'
export type FeedbackImage = { name: string; mime: string; data: string }
export type FeedbackConfig = { enabled: boolean; desktop?: boolean; delivery_configured: boolean; delivery_mode?: 'slack_files' | 'webhook' | 'saved'; max_images: number; max_image_bytes: number }
export type FeedbackPreview = { files: { name: string; size: number }[]; size: number; omissions?: { name: string; reason: string }[]; scope?: string; redacted?: boolean }
export type FeedbackResult = { id: string; status: 'delivered' | 'saved'; delivery_error?: string; archive_url: string }
export type FileUpload = { path: string; upload_id?: string; size?: number; image?: ImageRef; note?: string }
/** What one dropped file brought: itself, or the files of a ZIP and, in words, those it left out. */
export type Uploaded = { files: FileUpload[]; left_out: string }
export type ImageRef = { sha256: string; mime: string; name: string; width: number; height: number; bytes: number }

export type ThinkingLevel = 'low' | 'high' | 'max'
export type ModelChoice = {
  id: string
  name: string
  provider_label?: string
  required_tool_choice?: boolean
  named_tool_choice?: boolean
  image_support: boolean
  /** Word and Excel files can be shown as pages (the server has LibreOffice). */
  office_pages?: boolean
  /** Who makes the model and where, and a short comment on how it does here. */
  origin?: string
  note?: string
  caution?: boolean
  reasoning_efforts?: (ThinkingLevel | 'none')[]
  defaults?: Partial<Defaults>  // the limits the forms start from for this model
}

/** The button of the interface that sends a message, sent as data beside the text shown as the user's message: the
 * server acts on it, never on the words. */
export type TurnButton = 'write_slides' | 'write_poster'

type ChatSubmission = {
  model?: string
  content: string
  button?: TurnButton
  files: string[]
  /** Files supplied to locate quotations, without permission to share the whole file. */
  quote_only?: string[]
  upload_ids: string[]
  reasoning_effort?: ThinkingLevel | 'none'
  /** Passages of earlier replies quoted with the message (Reply, components/ReplyQuote.tsx; mathagent/quotes.py). */
  quotes?: (ReplyQuote | QuoteReceipt)[]
  /** In the conversation of Markdown notes: the block asked about (its lines, and its text as the viewer showed it). */
  notes?: NotesAnchor
}
/** A question the Assistant put on a card under its reply with ask_user (components/QuestionCard.tsx;
 * mathagent/questions.py): its form, and the options of a choice (none for an answer to write). */
export type AskedQuestion = {
  question: string
  type: 'single_choice' | 'multiple_choice' | 'text'
  options: { label: string; description: string; recommended: boolean }[]
}
/** What the user gave for one question of a card: the indices of the options chosen and their own words. */
export type QuestionAnswer = { choices: number[]; text: string }
/** The answers to a card, one per question in order, with the transcript index of the reply that holds the card. */
export type CardAnswers = { reply: number; items: QuestionAnswer[] }
/** A passage quoted in a message, with the user's comment on it (possibly empty): either a passage of a reply of the
 * Assistant (the reply's index in the transcript, the passage as the interface showed it, formulas as their TeX), or a
 * passage of a text file shown in the viewer (FileQuote). */
export type ReplyQuote = { reply: number; text: string; comment: string } | FileQuote
/** A passage of a text file quoted in a message: the file (its path as the viewer opens it), [line, column] bounds from
 * 1 (columns in characters, the end just after the last character) and its text when quoted. */
export type FileQuote = { file: string; start: [number, number]; end: [number, number]; text: string; comment: string
  /** From the linked folder (linkedFile.ts, desktop app only): the revision and the name of that folder. `file` is then a path in it. */
  folder?: string; folder_name?: string
  /** Of a version that Git has, not of the file on the disk: the side of Changes it was read in, and which of its two texts. */
  version?: GitVersion }
export type GitVersion = 'changes:before' | 'staged:before' | 'staged:after'
/** How a passage of the linked folder is sent: the app found it on the disk, and keeps it under this receipt. */
export type QuoteReceipt = { receipt: string; comment: string }
export const isFileQuote = (quote: ReplyQuote): quote is FileQuote => 'file' in quote
/** A file in no project, at its first question: what the user chooses from (store._settle_notes). */
export type PlacementChoice = { path: string; kind: 'notes'; name: string; sources: { id: string; title: string }[]; copied: boolean }
export type FilePlacement = { placement: 'new' } | { placement: 'existing'; project: string } | { placement: 'none' }
export type NotesAnchor = { start: number; end: number; text: string }

export type Status = {
  version: string
  instance: string
  seq: number
  workspace: string
  model: string
  model_choices?: ModelChoice[]
  /** The model is the built-in default: the user configured none. */
  model_default?: boolean
  host: string
  backend: 'ollama' | 'openai' | 'llamacpp'
  image_support?: boolean
  /** Word and Excel files can be shown as pages (the server has LibreOffice). */
  office_pages?: boolean
  allow_python: boolean
  lan: boolean
  defaults: Defaults
  concurrency?: Concurrency
  /** DS4 default reasoning effort for new work; null on backends without effort levels. */
  thinking?: ThinkingLevel | 'none' | null
  tester_allowance?: TesterAllowance | null
  ollama: { reachable: boolean; models: string[]; error?: string }
  pair_urls?: string[]
  root: string
  workspace_path: string
  latex: boolean
  recent: string[]
}

export type FolderProject = { id: string; name: string; deleted?: boolean }
export type FolderListing = {
  root: string
  path: string
  current: string
  recent: string[]
  /** How many files the folder holds directly, of any type. */
  files: number
  folders: { name: string; path: string; files: number; jobs: boolean
    /** A project's own file folder: shown by its name, never opened as a workspace. */
    project?: FolderProject | null }[]
  /** Set when the listed folder itself is a project's file folder. */
  project?: FolderProject | null
  /** The listed folder is a workspace's projects/ folder. */
  holds_projects?: boolean
}

export type Template = { name: string; files: string[] }

/** Which saved style write-ups use: chosen automatically, none, one style (its best domain), or one domain. */
export type StyleChoice = { mode: 'auto' | 'none' | 'style' | 'domain'; style?: string; domain?: string }

/** A saved writing style (mathagent/style.py): one JSON file per name, shared by every folder. */
/** How the author writes one kind of paper. Version 1 styles have `habits` instead of the explanation fields. */
export type StyleDescription = {
  audience?: string
  aim: string
  structure: string[]
  definitions?: string[]
  motivation?: string[]
  proof_motivation?: string[]
  proof_organisation?: string[]
  omissions?: string[]
  contribution?: string[]
  tone?: string[]
  names?: { term: string; note: string }[]
  typesetting?: { habit: string; example: string }[]
  habits?: string[]
  phrases: string[]
  /** Write-up rules the author does not follow: one article's (with its example), or a domain's (counted over its articles). */
  departures?: StyleDeparture[]
}
export type StyleDeparture = { rule: string; habit: string; example?: string; examples?: string[]; sheet?: string; rule_text?: string; articles?: number; of?: number }
export type DomainStyle = StyleDescription & { name: string; description: string; articles: string[] }
/** Corrections of one domain of a saved style (POST /api/styles/<name> with items): each field given replaces it;
 * departures and macros list what to keep. */
export type StyleEdit = Partial<Pick<StyleDescription, 'audience' | 'aim' | 'structure' | 'definitions' | 'motivation' | 'proof_motivation'
  | 'proof_organisation' | 'omissions' | 'contribution' | 'tone' | 'names' | 'typesetting' | 'phrases'>> & {
  domain?: string; description?: string; departures?: string[]; macros?: string[]
}
export type StyleProfile = {
  format: 'square-style'
  version: 1 | 2
  name: string
  created_at: string
  updated_at: string
  articles: { path: string; sha256: string; title: string; domain: string; source_archive?: string }[]
  packages?: { name: string; options: string; articles: string[] }[]
  macros: { name: string; definition: string; uses: number; articles: string[]; usage?: string; packages?: string[] }[]
  environments: { name: string; definition: string; uses: number }[]
  domains: DomainStyle[]
  /** The LaTeX template write-ups in this style build on: names and sizes when listed, contents in a job. */
  template?: { name: string; size?: number; content?: string }[]
}

export type TaskState = 'queued' | 'starting' | 'running' | 'pausing' | 'paused' | 'done' | 'error' | 'cancelled'

export type TaskSummary = {
  /** A reply controlled by its Assistant conversation, even before the chat list loads. */
  assistant_step?: boolean
  /** A message queued to run after its conversation's current turn. */
  followup?: boolean
  /** The user stopped this task for good: it pauses, then its Assistant turn is closed instead of awaiting Resume. */
  killed?: boolean
  waiting_model_calls?: number
  position?: number
  queued_at?: number | null
  slot?: boolean
  id: string
  /** `run`: the carrier of a piece of an Assistant conversation's work (its `origin_chat`). */
  kind: 'proof' | 'research' | 'chat' | 'run'
  target: string | null
  origin_chat?: string | null
  label: string
  /** The model this task runs on. */
  model?: string | null
  title: string
  state: TaskState
  error: string | null
  result_status: string | null
  started: number
  finished: number | null
  /** [conversation id, run id] when this task carries a run of an Assistant conversation. */
  run?: [string, string] | null
}

export type Approval = {
  id: string
  task: string
  task_kind: string
  target: string | null
  kind: 'write' | 'python' | 'sandbox' | 'confirm'
  preview: string
  /** [conversation id, run id] of the run that asks, when it is one. */
  run?: [string, string] | null
}

/** The state of one piece of an Assistant conversation's work (a run). */
export type RunState = 'proposed' | 'scheduled' | 'waiting' | 'running' | 'pausing' | 'paused' | 'finished' | 'failed'
  | 'stopped' | 'cancelled'
/** A run card's buttons (the run's `actions`): Start now, Start after the current work, Dismiss, Run now, Cancel. */
export type RunAction = 'start' | 'start_after' | 'dismiss' | 'run_now' | 'cancel'
export type RunError = { code?: string; message?: string; retryable?: boolean } | null
export type RunSummary = {
  id: string; kind: 'delegated' | 'card' | 'page' | 'investigation'; skill: string; state: RunState; reason: string | null
  error: RunError; stop_requested: boolean; for: string | null; job: { kind: string; id: string | null } | null
  started_at: string | null; ended_at: string | null; seconds: number
  /** A run waiting for a file another run writes (reason `file`). */
  target?: { path: string | null; holder: string | null } | null
  actions: { resume: boolean; continue: boolean }
  /** A planned run's buttons, and its version (sent with each button); the runs a scheduled run starts after. */
  run_actions?: RunAction[]; version?: number; after?: string[]; offer?: string | null
}
/** An Assistant conversation's page state: its live step (the Assistant writing a reply), its open chains (one per
 * message still at work), the runs not ended, its inbox, the controls allowed and its version. `turn` is kept for
 * older pages. */
export type ConversationState = {
  chat: string
  version: number
  step?: { live: boolean; task?: string | null; status: string | null; chain: string | null; kind: 'first' | 'wake' | 'resume' | null; started_at?: string | null }
  /** A message waits while a reply is being written: it is read as soon as that reply ends. */
  waiting_message?: boolean
  /** The chains of the messages whose turn has not come, held ones included. */
  queued_messages?: string[]
  /** `private`: it has read the linked folder. That permission ends with a pause, so it cannot be resumed. */
  chains?: { id: string; status: string; held: boolean; private?: boolean; runs: string[] }[]
  inbox?: { pending: number; held: number }
  turn: { id: string | null; status: string; resumable: boolean; live: boolean; investigation: boolean }
  runs: RunSummary[]
  finished_runs: number
  controls: { pause_all: boolean; resume_all: boolean; stop_all: boolean }
  busy: boolean
  /** Since when the conversation has had work going on (ISO time), or null. */
  busy_since?: string | null
}
/** The run of a conversation job, on its page (null for a standalone job). */
export type JobRun = {
  chat: string; chat_title: string; id: string; kind: 'delegated' | 'card' | 'page'; state: RunState
  reason: string | null; error: RunError; stop_requested: boolean; version: number; actions: { resume: boolean; continue: boolean }
}
export type CardRunState = {
  state: RunState; reason: string | null; error: RunError; stop_requested: boolean
  /** A run waiting (reason `file`) for another run to finish writing a file. */
  target?: { path: string | null; holder: string | null; holder_skill: string | null }
  /** The run's version (sent with each button), its buttons, the runs a scheduled run starts after, and its kind of
   * offer ('open_problem') or exact start. */
  version?: number; actions?: RunAction[]; after?: { id: string; skill: string | null; state: RunState; missing?: boolean }[]
  /** Extra timing waits chosen on the card. They supply no inputs. */
  wait_only?: CardRunState['after']
  offer?: string | null; exact?: boolean
}

export type FinishedStep = { call: ToolCall; result: TranscriptItem }
export type LiveStep =
  /** A model call, with the tools it has finished in the desktop app (`done`), as the conversation will keep them. */
  | { type: 'call'; thinking: string; text: string; done?: FinishedStep[] }
  | { type: 'tool' | 'result' | 'notice'; text: string; progress?: boolean; command_phase?: 'pending' | 'running' | 'reading' | 'changes'
      /** The reading of the linked folder under way: the arguments of its call. */
      reading?: Record<string, unknown> }
  | { type: 'experiment'; item: TranscriptItem }  // a sandbox run's files, shown as soon as they exist

export type LiveTurn = { chat: string; chain?: string; kind: 'message' | 'review'; user: string; steps: LiveStep[]; mode?: 'explore' | 'free' | 'check' }

export type AgentOrigin = {
  child_id?: string; card_index?: number; turn_id?: string; batch_id?: string
}
export type Activity = AgentOrigin & {
  tool?: string; document_step?: 'write' | 'compile' | 'repair'
  kind: 'notice' | 'tool' | 'result'; text: string; time: number; job?: string; id?: string | null
}
export type AgentStatus = 'scheduled' | 'waiting' | 'running' | 'finished' | 'failed' | 'stopped'
export type WebDiagnostics = {
  issues: { code: string; sources?: string[]; count?: number }[]
  limitations?: string[]
  retained?: number
}
/** A page a Web Search opened. `passage_read`: a passage of it came back, so it was read and not only opened. */
export type WebSource = { source_url: string; title?: string; passage_read?: boolean }
export type Agent = {
  id: string; turn_id: string; batch_id: string; mode: string; objective: string; effort: string
  status: AgentStatus; card_index: number | null; job_id: string | null; answer_id: string | null
  started_at: string | null; ended_at: string | null; progress: WorkProgress | null
  allowance: number | null; usage: { input_tokens?: number; output_tokens?: number; seconds?: number; requests?: number }
  /** `command`: what to run in a terminal to repair it, when one command is enough. */
  error: { code: string; scope?: string; retryable?: boolean; message?: string; command?: string } | null
  outcome: string; timeline: Activity[]
  /** What the worker's model is doing between its tool calls: thinking, or writing its answer. Never the text itself. */
  stage?: 'thinking' | 'writing' | null
  /** How many times the worker used each tool, over the whole run (the timeline keeps only the latest entries); null
   * when they were not counted. */
  tools?: Record<string, number> | null
  web_diagnostics?: WebDiagnostics
  /** The skill working for this agent right now: a Proof's reference check. */
  using?: { mode: string; role?: string | null } | null
  /** The run behind this lane (its effective state), when the conversation has runs. */
  run?: { id: string; state: RunState; reason: string | null; error: RunError; stop_requested: boolean
    /** Whether it ever ran: it can be paused, stopped or waiting without having begun. */
    started: boolean; after?: string[]
    /** Its working time, pauses and waits left out: `seconds`, and since `running_since` while it runs. */
    seconds: number; running_since: string | null } | null
  /** The model this worker's run was started with, and its Reasoning level. */
  model?: string | null
  reasoning?: ThinkingLevel | 'none' | null
}

export type Concurrency = { chats: number; requests: number; active: number }
export type TaskEntry = { task: TaskSummary; activity: Activity[]; live: LiveTurn | null }

export type TaskSnapshot = {
  seq: number
  task: TaskSummary | null
  activity: Activity[]
  live: LiveTurn | null
  approvals: Approval[]
  queue: TaskSummary[]
  routing: string[]
  tasks?: TaskEntry[]
  concurrency?: Concurrency
}

// Proof jobs (v0.5 engine): immutable candidates, whole-proof reviews, recorded calls.
export type ReviewStatus = 'unreviewed' | 'no_issue_found' | 'issues_found' | 'uncertain' | 'review_unavailable'

export type Candidate = {
  id: string
  attempt: number
  call: string
  artifact: string
  sha256: string
  parent: string | null
  kind: 'initial' | 'repair' | 'continue' | 'retry'
  transport_complete: boolean
  review_status: ReviewStatus
}

export type ReviewIssue = { kind: 'invalid_inference' | 'missing_justification' | 'uncertainty'; location: string; evidence: string }

export type ReviewResponse = {
  verdict: 'no_issue_found' | 'issues_found' | 'uncertain'
  explanation: string
  issues: ReviewIssue[]
  schema_version?: 2 | 3
  verdict_source?: 'controller_task_status_v3'
  task_status?: 'proved' | 'refuted' | 'incomplete' | 'uncertain'
  critical_dependencies?: { claim: string; provenance: 'given' | 'proved' | 'standard' | 'unverified'; check: string }[]
  notes?: string[]
}

export type Review = {
  id: string
  candidate: string
  candidate_sha256: string
  call: string
  response: ReviewResponse | null
  protocol_error: string | null
  /** The harness did not take the reader's verdict as it stands, and why (proof.py, _review). */
  controller_override?: { review_status: ReviewStatus; reason: string }
}

export type Pending = {
  phase: 'solve' | 'review' | 'continue' | 'repair'
  kind: Candidate['kind']
  parent: string | null
  review: string | null
  index: number
  review_attempt: number
  candidate?: string
  solver_cap?: number
  continuation_fallback?: string
  notes_chars_kept?: number
  notes_chars_total?: number
}

export type Selection = { previous: string | null; selected: string; reason: string; after_call_count: number }

export type Call = {
  key?: string
  role: string
  round: number
  status: string
  reserved_tokens: number
  charged_tokens?: number
  stream: string
  request: string
  seconds?: number
  stats?: { eval_count?: number; prompt_eval_count?: number; done_reason?: string }
  context?: { input_tokens: number; method: string }
}

/** The model call a running job is making. `seconds`: how long it had run when the job's record was read. */
export type Live = { file: string; role: string; round?: number; seconds: number } | null

/** What an answer its reader accepted does with the statement. `unclassified`: no answer passed, or its review does not say. */
export type ClaimOutcome = 'proved' | 'refuted' | 'unclassified'

export type ProofListItem = {
  id: string
  kind: 'proof'
  version: number
  status: string
  title: string
  updated_at: string
  created_at: string
  running: boolean
  sources: string[]
  rounds: Budget
  tokens: Budget
  /** The job's working time when the list was read, across pauses and resumes; `received` (set by the store) dates it. */
  seconds?: Budget
  received?: number
  reviews: Partial<Record<ReviewStatus, number>>
  /** The step under way or next: solving or reviewing, in which attempt. */
  pending?: { index: number; phase: string; kind: string } | null
  /** Each attempt's last answer: how the attempt began and what its review said. */
  attempts?: { index: number; kind: string; review_status: ReviewStatus; transport_complete: boolean }[]
  claim_outcome?: ClaimOutcome
  /** Whether a second reader read the answer it gives. */
  reviewed?: boolean
}

export type ProofDetail = {
  owner_task?: TaskSummary | null
  /** The run of the conversation that owns this job (null for a standalone job), and that conversation's state. */
  run?: JobRun | null
  conversation_state?: ConversationState | null
  id: string
  kind: 'proof'
  version: number
  // Made by the v0.4 engine: readable, never resumed.
  legacy: boolean
  goal: string
  status: string
  stop_reason: string | null
  recovery_notice: string | null
  evidence_request?: { question: string; role: string; kind?: string } | null
  created_at: string
  updated_at: string
  revision: number
  settings: Record<string, unknown> & {
    max_rounds: number; model: string; ctx: number; max_predict?: number; verify_tokens?: number
    specialist_output_cap?: number | null
    repair_tokens?: number; verify_temperature?: number; harness_version?: string
    reasoning_effort?: ThinkingLevel | 'none' | null
  }
  budget: { rounds: Budget; tokens: Budget; seconds: Budget; context?: Budget }
  progress?: WorkProgress | null
  sources: { path: string; sha256?: string; lines: number }[]
  candidates: Candidate[]
  reviews: Review[]
  calls: Call[]
  pending: Pending | null
  selected_candidate: string | null
  claim_outcome?: ClaimOutcome
  initial_candidate: string | null
  selection_history: Selection[]
  // The selected candidate's exact text (for a legacy job, its audited proof.md).
  answer: string | null
  running: boolean
  live: Live
  artifacts: { name: string; size: number }[]
  /** The saved work can continue with an explicit extra allowance (unfinished, or stopped on a budget). */
  can_add_allowance?: boolean
  allowance_additions?: { time: string; tokens?: number; seconds?: number; rounds?: number }[]
}

export type Evidence = {
  id: string
  tool: string
  arguments: Record<string, unknown>
  artifact: string
  result: string
  round: number
}

export type ResearchListItem = {
  id: string
  kind: 'literature' | 'referee' | 'writeup' | 'style'
  status: string
  phase: string
  title: string
  updated_at: string
  created_at: string
  running: boolean
  sources: string[]
  tokens: Budget
  seconds?: Budget
  received?: number
  progress?: WorkProgress | null
  pipeline?: string | null
  /** The effort of a proof check. */
  level?: string | null
  /** A proof check's objections not weighed (absent from older jobs). */
  unweighed?: number
  independent_check?: ResearchDetail['independent_check']
  /** A write-up's: what its steps are read from. */
  conversion_source?: string | null
  review_round?: number
  revisions?: number | null
  compile?: { available: boolean; ok: boolean } | null
  variant?: ReviewVariant | null
  verdict?: string | null
  /** Literature jobs can have a readable draft that predates downloadable files. */
  has_review?: boolean
  has_preliminary?: boolean
  /** A delivered write-up asks whether its review should run: 'offered' until the author answers. */
  review_offer?: 'pending' | 'offered' | 'accepted' | 'declined' | null
  /** Whether a model read the mathematics of the write-up as it was delivered. */
  reviewed?: boolean
  /** A write-up's saved style (its label), once chosen (`style_checked`); null: the usual style of the field. */
  style?: string | null
  style_checked?: boolean
  /** How many of the person's LaTeX macros (Memory) the write-up was given. */
  personal_macros?: number
  /** A write-up: it was given the person's standing instructions. */
  personal_instructions?: boolean
  outputs?: TranscriptItem['outputs']
}

/** The kinds of review behind the Review notebook (engine kind 'referee'); 'journal' is the former detailed review. */
export type ReviewVariant = 'quick' | 'review' | 'journal' | 'typos' | 'explain'

export type WriteupSection = { title: string; sources: string[]; goal: string; latex: string; complete: boolean; truncated: boolean }
// The outline call's plan, as the controller settled it (writeup.WriteupRunner._settle_outline).
export type WriteupPlan = {
  kind: string; scope: 'document' | 'part'; language: string; title: string; instruction: string
  requirements: string[]; inventory: { id: string; type: string; text: string; status: string }[]
  problems: { inventory_id: string; what: string }[]; notation: { object: string; symbol: string; also_written: string }[]
  sections: { heading: string; role: string; source: 'material' | 'composed'; covers: string[]; parts: string[]; requested_by: string; purpose: string }[]
  needs: { type: string; what: string; concerns: string[]; blocking: boolean }[]
  dropped_sections?: string[]; unassigned_parts?: string[]
}

export type CompileResult = {
  available: boolean
  ok: boolean
  pdf_too_large?: boolean
  figure_inputs?: Record<string, string> | null
  errors: { file: string | null; line: number | null; message: string }[]
  log: string | null
  failing_sections: number[]
  pdf: boolean
}

/** Literature jobs by pipeline: reviews, and the reading lists that older jobs built. */
export const REVIEW_PIPELINE = 'literature-review-v2'
export const LIST_PIPELINE = 'reading-list-v1'

/** Reference [k] of a literature review: pool record n, and how far the review read it. */
export type ReviewReference = {
  k: number
  n: number
  title: string
  authors: string[]
  year?: number | string | null
  venue?: string | null
  doi?: string | null
  arxiv?: string | null
  zbl?: string | null
  url?: string | null
  preprint: boolean
  read: 'full_text' | 'abstract' | 'metadata'
}

export type ReviewEvidence = Pick<ReviewReference, 'n' | 'title' | 'doi' | 'arxiv' | 'zbl'> & {
  k: number | null
  s2?: string | null
  abstract: string
  review?: string
  passages: { lines: string; locator: string; text: string }[]
}

/** What a literature review searched (queries asked and answered per source) and kept. */
export type ReviewCoverage = {
  sources: Record<string, { asked: number; answered: number; errors: string[] }>
  candidates: number
  screened: number
  selected: number
  cited: number
  full_text: number
}

export type ResearchDetail = {
  owner_task?: TaskSummary | null
  budget_resource?: 'tokens' | 'input_tokens' | 'seconds' | null
  server_input_limit?: number | null
  /** The run of the conversation that owns this job (null for a standalone job), and that conversation's state. */
  run?: JobRun | null
  conversation_state?: ConversationState | null
  id: string
  kind: 'literature' | 'referee' | 'writeup' | 'style'
  goal: string
  status: string
  phase: string
  stop_reason: string | null
  created_at: string
  updated_at: string
  settings: Record<string, unknown> & { model: string; reasoning_effort?: ThinkingLevel | 'none' | null }
  budget: { rounds: Budget; tokens: Budget; input_tokens: Budget; seconds: Budget; requests: Budget; chars: Budget; context?: Budget }
  progress?: WorkProgress | null
  sources: { id: string; path: string; sha256: string; lines: number }[]
  plan: string
  notes: { round: number; title?: string; text: string; complete: boolean }[]
  pipeline?: string | null
  variant?: ReviewVariant | null
  verdict?: string | null
  level?: string | null
  unit?: string | null
  evidence: Evidence[]
  draft: string
  preliminary?: string | null
  review: string
  draft_complete?: boolean
  review_complete?: boolean
  warnings: string[]
  citation_issues: string[]
  review_context_issues: string[]
  /** Files of the paper could not be included in what was read. */
  source_incomplete?: boolean
  manuscript_ranges: Record<string, [number, number][]>
  calls: Call[]
  report: string
  running: boolean
  live: Live
  artifacts: { name: string; size: number }[]
  outline?: { title: string; sections: { title: string; sources: string[]; goal: string }[] } | WriteupPlan | null
  sections?: WriteupSection[]
  document?: string
  conversion_source?: string | null
  deliver?: 'folder' | 'download'
  review_pending?: boolean
  review_delivered?: boolean
  unverified_figures?: boolean
  section_lines?: [number, number][]
  compile?: CompileResult | null
  outputs?: { tex?: string; pdf?: string | boolean; download?: string; source?: string; body?: string; review?: string; bib?: string }
  // Write-ups: the controller's gate, the outline's needs and the review rounds.
  readiness?: 'ready' | 'draft' | null
  review_offer?: 'pending' | 'offered' | 'accepted' | 'declined' | null
  reviewed?: boolean
  gates?: { gate: string; message: string }[]
  needs?: { type: string; what: string; concerns: string[]; blocking: boolean }[]
  /** `layers`: what each part of the review came to: done, or why it did not run. `calls`: the model calls it made. */
  reviews?: { round: number; issues: { severity: string }[]; dropped: number; complete: boolean; calls?: number; layers?: Record<string, string> }[]
  review_round?: number
  /** The review rounds that changed something (absent from older jobs). */
  revisions?: number | null
  candidates?: { round: number; score: number[]; readiness: string | null; compile_ok: boolean; selected: boolean }[]
  // Literature reviews (pipeline literature-review-v2) only.
  references?: ReviewReference[]
  survey?: boolean
  /** What came of a survey's independent check (literature_explore.py); `not_planned`: it has none to run. */
  independent_check?: 'not_planned' | 'author_only' | 'incomplete' | 'unchanged' | 'amended' | 'declined' | null
  /** A proof check's objections not weighed, a typo check's corrections not looked at again (absent from older jobs). */
  unweighed?: number
  unjudged?: number
  /** A typo check's report: its lines that hold a correction to tick. */
  typo_rows?: import('./tickTables').TickRows
  review_evidence_count?: number
  coverage?: ReviewCoverage | null
  macros?: string[]
  theorems?: string[]
  output_name?: string
  style_name?: string
  title?: string
  style_checked?: boolean
  parts?: { complete: boolean; characters: number }[]
  style?: { label: string; profile: string; domain: string } | null
  articles?: { id: string; path: string; title: string; abstract: string; headings: string[]; environments: Record<string, number>; inputs: string[]; lines: number; source_archive?: string; source_kind?: 'pdf_text' }[]
  domains?: { name: string; description: string; articles: string[]; complete: boolean }[]
  observations?: Record<string, StyleDescription & { complete: boolean }>
  profile?: StyleProfile | null
  saved_to?: string | null
}

/** An Assistant conversation's work on its chat-list row: the skills running, and how many runs wait, are paused,
 * are scheduled (and due). Null when nothing is open. */
export type ChatWork = { running: string[]; waiting: number; paused: number; scheduled: number; due: number }
export type ChatListItem = {
  agent_statuses?: Pick<Agent, 'id' | 'mode' | 'status'>[]
  work?: ChatWork | null
  project_id?: string | null
  /** The conversation of Markdown notes: their path in the open folder. */
  notes?: string
  id: string
  kind: 'critic' | 'explore' | 'free'
  title: string
  updated_at: string
  created_at: string
  messages: number
  preview: string
  /** Its last reply is a card of questions without an answer yet. */
  asks?: boolean
  /** How the last turn stopped, when it did not end. */
  ended?: 'paused' | 'failed'
  math_macros?: Record<string, string>
  /** With a search (`GET /api/chats?q=`): a short excerpt around the first match. */
  match?: string
}

/** A row of a revision's diff: an unchanged line, a removed or an added one (with its changed words as character
 * ranges, and the number of its changed block), or a run of unchanged lines folded into one row (with the lines while
 * they fit, to unfold them; only in a document too long to show whole). */
export type DiffRow = { type: 'context' | 'del' | 'add'; old: number | null; new: number | null; text: string; spans?: [number, number][]; block?: number }
  | { type: 'skip'; old: number; new: number; count: number; lines?: string[] }
/** A file a Revise worker changed: `current` says where the file stands now (still as the revision left it, changed
 * since, back to the version before, or gone). The diff (`compared` 'now') goes from the version before the revision
 * to the file as it is now, edits made since included; `digest` is that file's, which a block revert names. Once the
 * file is gone or back to the version before, it is the change as the revision saved it (`compared` 'saved'). */
export type Revision = {
  id: string; path: string; format: string; created: string; request: string; summary: string | null
  added: number; removed: number; reverted: string | null; partly_reverted?: boolean; pdf: string | null; diff: boolean
  current: 'after' | 'changed' | 'before' | 'missing'; rows?: DiffRow[]; truncated?: boolean
  compared: 'now' | 'saved'; digest?: string
}
/** The revert refusal's words when the file changed after the revision. */
export const REVISION_CHANGED = 'changed since these changes were made'

export type ToolCall = { id?: string; function: { name: string; arguments: Record<string, unknown> | string } }

export type RouteMode = 'investigate' | 'prove' | 'explore' | 'check' | 'literature' | 'referee' | 'detailed_review' | 'typo_check' | 'quick_review' | 'explain' | 'writeup' | 'summarize' | 'document' | 'revise' | 'tikz'
  | 'python_lab' | 'sanity_check' | 'web_research'
  /** The writer of a notes conversation (notes.py): never offered as an @mode. */
  | 'notes'

export type TranscriptItem = AgentOrigin & {
  /** Exact corrections indexed by the line of the saved Assistant reply. */
  typo_rows?: import('./tickTables').TickRows
  /** A message of the user: the passages of earlier replies it quoted (Reply). */
  quotes?: ReplyQuote[]
  /** A reply that put questions to the user: its card. */
  questions?: AskedQuestion[]
  /** A message of the user that answered a card: what they gave; `content` holds the labels chosen and their words. */
  answers?: CardAnswers
  /** A message asked from Markdown notes: the notes, and the lines of the block it is about (`quoted`: that block was
   * no longer in the notes when the turn started). A message saved when passages of any text file could be asked
   * about holds those passages instead, [line, column] bounds: shown as where it was asked, nothing more. */
  notes?: { path: string; start?: number; end?: number; quoted?: boolean; selections?: { start: [number, number]; end: [number, number] }[] }
  investigation_id?: string
  synthesis?: string
  synthesis_steps?: string[]
  status_time?: string
  started_at?: string
  ended_at?: string
  error_code?: string
  native_status?: string
  interpreted?: boolean
  web_diagnostics?: WebDiagnostics
  role: 'user' | 'assistant' | 'tool' | 'review' | 'notice' | 'route' | 'experiment'
  /** In an Assistant conversation: the chain (the message at work) this item belongs to. */
  chain?: string
  /** The live task this saved Assistant step replaces. A chain can contain several steps. */
  stream_task?: string
  /** Desktop app, on a user's message: the revision of the folder linked when it was sent (linkedFile.ts). */
  desktop_folder_revision?: string | null
  /** A message sent while another reply of the conversation was being written. */
  during_step?: boolean
  /** A tool item that brought a run's end to its chain (a work update): the run's id. */
  work_update?: string
  /** The worker whose result this message shows as written, beside the turn's reply. */
  worker?: string
  /** On a notice: the Assistant changed this note of its memory. */
  memory?: MemoryChange
  content: string
  time: string
  thinking?: string
  stats?: { eval_count?: number; prompt_eval_count?: number; done_reason?: string }
  tool_calls?: ToolCall[]
  code_event?: unknown
  tool_name?: string
  tool_call_id?: string
  discarded?: boolean
  files?: string[]
  attached_files?: string[]
  /** Those of them that came only with a passage quoted from the viewer. */
  quote_only?: string[]
  images?: ImageRef[]
  mode?: RouteMode | 'critic' | 'clarify' | 'free'
  request?: string
  reason?: string
  question?: string
  status?: 'proposed' | 'scheduled' | 'starting' | 'queued' | 'started' | 'done' | 'failed' | 'cancelled' | 'stopped' | 'paused' | 'dismissed'
  job_id?: string
  answer_id?: string
  /** A Document's or a Revision's `document` (and `pdf`, for LaTeX) are paths relative to the open folder; a write-up's
   * `pdf` is a flag. A Revision also names its kept versions (`revision`), whether its changes are shown line by line
   * (`diff`), how many lines it added and removed, and when the user reverted it. */
  outputs?: { download?: string; pdf?: boolean | string; tex?: string; source?: string; body?: string; review?: string; bib?: string; document?: string; format?: string
    revision?: string; diff?: boolean; added?: number; removed?: number; reverted?: string; partly_reverted?: boolean
    /** The corrections of a typo check no longer in the file since part of the revision was put back. */
    put_back?: import('./tickTables').TickRow[]
    /** Changed by the notes worker of a notes conversation: shown again in the viewer, without a list of changes. */
    notes?: boolean }
  task?: string
  /** On a user item: the planned run this start message started (drawn as a short line, not as the user's words). */
  starts?: string
  /** How a start message started its run: 'card' (Start now) or 'scheduled' (due work with no message at work). */
  start_kind?: 'card' | 'scheduled'
  required_mode?: string
  required_effort?: string
  /** The person sent the skill's @ alone: `content` is the harness's own request, never shown as their words. */
  bare_call?: boolean
  /** A card created as a proposal or a scheduled run (stage 3). */
  planned?: boolean
  /** On a card: the run that carries its work (its state is in the chat's `run_states`). On a reply saying that a
   * requested proof is a famous open problem: the Proof offered anyway (a proposed run with `offer`). */
  run?: string
  error?: string | null
  missing?: string[]
  effort?: string
  orchestrated?: boolean
  /** An Explore card whose reading designed a talk: the slides are written on the user's answer to that design. */
  talk_design?: boolean
  /** What that reading designed: the slides of a talk (also when absent) or a research poster. */
  talk_kind?: 'slides' | 'poster'
  outcome?: string
  // A sandbox run's files (role 'experiment'), served by /api/artifacts/<id>/<name>.
  experiment?: string
  run_status?: string
  purpose?: string
  artifacts?: import('./artifacts.ts').Artifact[]
}

export type RecordEntry = {
  id: string; job_id: string; chat_id: string | null; scope: string; folder: string
  mode: string; kind: string; status: string; direction: string | null; qualifiers: string[]
  task: { text: string; text_truncated?: boolean }
  summary: string; created_at: string; evidence: Record<string, unknown>
  documents?: { document_id: string; title?: string; passages?: { range: string; label?: string }[] }[]
}
export type ResearchIndex = { revision?: string; scope: string; entries: RecordEntry[]; scopes: { key: string; count: number }[] }
export type OfficeFormat = 'docx' | 'xlsx' | 'pdf'
export type OfficeCell = string | number | boolean | null
export type OfficeTable = {
  headers?: string[]; rows: OfficeCell[][]; range?: string; start_row?: number; block?: number; merges?: string[]; source?: string
}
export type OfficePage = { sheet?: string; offset: number; column_offset?: number }
export type OfficePreview = {
  kind?: OfficeFormat
  preview_shortened?: boolean
  next_offset?: number | null
  column_offset?: number
  next_column_offset?: number | null
  row_count?: number
  total_label?: string
  chart?: boolean
  warnings?: string[]
  sheets?: (OfficeTable & { name: string })[]
  sheet_names?: string[]
  totals?: { label: string; value: string | number; cell?: string; formula?: string }[]
  formulas?: { cell: string; formula: string; cached_value: OfficeCell }[]
  paragraphs?: string[]
  paragraph_styles?: string[]
  paragraph_blocks?: number[]
  placeholders?: { name: string; count: number; fillable?: boolean; fillable_count?: number }[]
  tables?: OfficeTable[]
  fields?: { name: string; value: OfficeCell; type?: string }[]
  pages?: { number: number; text: string; method: 'native' | 'ocr' | 'missing' }[]
  page_count?: number
}
export type OfficeSource = { path: string; page?: number; sheet?: string; range?: string }
export type OfficeOutput = {
  id: string; name: string; format: OfficeFormat; url: string; version?: number
  message_index?: number; created_at?: string; status?: 'ready' | 'draft'
  preview?: OfficePreview; preview_url?: string; warnings?: string[]; sources?: OfficeSource[]
}
export type Chat = {
  agents?: Agent[]
  office_outputs?: OfficeOutput[]
  waiting_for_results?: { mode: string; objective: string }[]
  agent_concurrency?: number | null
  images?: ImageRef[]
  title_source?: string | null
  project_id?: string | null
  /** The conversation of Markdown notes (notes.py): their path in the open folder. */
  notes?: { path: string; origin?: string }
  id: string
  mode: 'critic' | 'explore' | 'free'
  title: string
  settings: { think: boolean; model: string }
  created_at: string
  updated_at: string
  transcript: TranscriptItem[]
  context_messages: number
  math_macros?: Record<string, string>
  assistant_status?: 'queued' | 'running' | 'paused' | 'complete' | 'incomplete' | 'budget_exhausted' | 'failed'
  investigation?: { id: string; phase: string; statement: string; reading?: string; approved: boolean; can_stop: boolean; current: boolean; usage?: AssistantBudget | null
    synthesis?: string; synthesis_steps?: string[]; target_reviews?: string[]
    corrections?: { id: string; statement: string; review: string | null }[]
    related?: { id: string; statement: string; review: string }[]
    ceiling: { tokens?: number; input_tokens?: number; seconds?: number; requests?: number; chars?: number } | null
    tasks: { id: string; mode: string; objective: string; after: string[]; status: string
      effort?: string; claim?: string; child_id?: string | null; job_id?: string | null; reason?: string | null }[]
  } | null
  assistant_resumable?: boolean
  assistant_budget?: AssistantBudget
  assistant_progress?: WorkProgress | null
  /** A message waiting to run after the current turn (`POST /route` with `queue: true`). */
  queued_followup?: { task: string; content: string } | null
  /** Usage over every turn of the conversation, provider-reported where available. */
  usage_total?: { input_tokens: number; output_tokens: number; seconds: number } | null
  /** Assistant conversations: the page state (turn, open runs, controls, version). */
  conversation_state?: ConversationState
  /** The state of every run a transcript card names. */
  run_states?: Record<string, CardRunState>
  /** Desktop app: what each reply that is not saved did (paused, waiting for a command, stopped or failed), by the chain of its message. */
  unsaved_replies?: Record<string, LiveStep[]>
}

export type StreamChunk = {
  file: string
  start: number
  end: number
  reset: boolean
  text: string
  thinking: string
  tool_calls: ToolCall[]
  done: boolean
  stats: Record<string, unknown>
}

export type Artifact = {
  name: string
  size: number
  text: string
  json?: unknown
  stream?: { text: string; thinking: string; tool_calls: ToolCall[]; done: boolean; stats: Record<string, unknown> }
}

export type WorkspaceFile = { path: string; size: number; kind: 'text' | 'image' | OfficeFormat; updated_at?: string; needs_attachment?: boolean }
/** One folder of the workspace for the file explorer: its subfolders and the files the model can be given. */
/** A file as the viewer shows it; text and digest only for text kinds (the digest guards a save). */
export type CitedDocument = {
  id: string; title: string; text: string; syntax?: 'latex' | 'paper'; workspace_path?: string; sha256?: string
}
export type DocumentCitation = Pick<CitedDocument, 'id' | 'title'> & {
  source?: { path: string; start: number; end: number; sha256: string }
}
export const REFRESH_CITATIONS = 'square-refresh-citations'
export type ViewedFile = { path: string; name: string; kind: OfficeFormat | 'markdown' | 'text' | 'image' | 'unsupported' | 'too_large'
  size: number; updated_at: string; text?: string; encoding?: string; sha256?: string; editable?: boolean; note?: string; office?: OfficePreview
  /** A file of the linked folder (linkedFile.ts): the folder's name, and the bytes of an image or a PDF. */
  folderName?: string; blob?: Blob; quotable?: boolean; line_breaks?: string | null
  /** There is no such file in the linked folder any more. */
  gone?: boolean
  /** Source and PDF linked by a recorded build. A name match alone is offered separately. */
  pair?: string
  existing_pdf?: string
  /** A LaTeX source that starts a document: it compiles to the PDF of the same name beside it, created if missing. */
  compilable?: boolean
  /** It starts no document: it is compiled in the one it is a part of. `main`: that document, once it was compiled in it. */
  chapter?: boolean; main?: string
  /** A PDF built here is older than this source, or than a file it reads. */
  outdated?: string }
/** `detail`: what LaTeX said, when `message` says it in plain words. */
export type CompileError = { file: string | null; line: number | null; message: string; detail?: string }
/** The documents a LaTeX file can be compiled in, the one that is (null: the reader chooses), and the files it reads. */
export type TexMains = { main: string | null; chosen: boolean; mains: string[]; document: string[] }
/** `ok`: the PDF is now a build of the saved source; `needs_rebuild`: a PDF not compiled here awaits confirmation. */
export type FileCompile = { pdf: string; tex?: string; ok: boolean; compiled: boolean; errors: CompileError[]; note: string; needs_rebuild: boolean; pdf_sha?: string
  /** Nothing was compiled: the reader chooses among these documents. */
  mains?: string[]; main?: string
  no_latex?: boolean
  /** To say even when it worked. */
  hint?: string }
/** Where a line of a LaTeX source is in its PDF (SyncTeX: page, point and box in PDF points from the page's top left),
 * or an estimate (`fraction` of the document); `compiled` when the source was compiled first. */
export type ForwardSync = { pdf: string; pdf_sha?: string; ok: boolean; compiled: boolean; needs_rebuild: boolean; note: string; page?: number; x?: number; y?: number
  h?: number; v?: number; W?: number; H?: number; fraction?: number }
/** `generated`: the suffix of the file LaTeX wrote itself that this part of the PDF comes from (a table of contents). */
export type InverseSync = { tex: string; line: number; approximate: boolean; generated?: string }
export type WorkspaceFolder = { name: string; path: string; project: boolean; items: number }
export type FolderFiles = { path: string; crumbs: { name: string; path: string }[]; folders: WorkspaceFolder[]; files: WorkspaceFile[]; truncated: boolean }
export type ProjectFile = { path: string; name: string; size: number; updated_at: string }
/** An explicit extra allowance for resuming a job: recorded in its state and report. */
export type AllowanceAdditions = { add_tokens?: number; add_input_tokens?: number; remove_input_limit?: boolean; add_seconds?: number; add_rounds?: number }
export type JobResumeOptions = { version?: number; chat?: string }
/** `task` is null when a conversation job's Resume only resumed its conversation's turn later or waits for it. */
export type JobResumeResult = { task: TaskSummary | null; id: string; conversation_state?: ConversationState | null }

export class ApiError extends Error {
  status: number
  /** The parsed error body (a conversation action's 409 carries the current `state`). */
  data: Record<string, unknown> | null
  constructor(status: number, message: string, data: Record<string, unknown> | null = null) {
    super(message)
    this.status = status
    this.data = data
  }
}

type AuthFailure = 'needed' | 'expired'
const authListeners = new Set<(reason: AuthFailure) => void>()
export function onUnauthorized(listener: (reason: AuthFailure) => void) {
  authListeners.add(listener)
  return () => authListeners.delete(listener)
}

let hosted: boolean | undefined
let expired = false
let generation = 0
let checking: Promise<boolean> | undefined
const ACCOUNT = '/api/account'

// A browser hides the Location of a manual redirect. Only the account endpoint has
// an unambiguous contract: JSON on success, a sign-in redirect at the Access boundary.
function signInRequired() {
  return checking ??= fetch(ACCOUNT, {
    credentials: 'same-origin', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(5000),
  }).then(response => response.type === 'opaqueredirect', () => false).finally(() => { checking = undefined })
}

export function resumeRequests() {
  ++generation
  expired = false
}

const unreachable = () => new ApiError(0, hosted === false
  ? 'The harness is not reachable. Check that square-harness --gui is still running.'
  : 'Could not reach Square Harness. Check your connection and try again.')

export class SessionExpired extends ApiError {
  constructor() { super(0, 'Could not confirm the request. Check whether it went through before trying again.') }
}

/** Never follow a sign-in redirect with a request body or replay a failed write. */
export async function apiFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const account = path === ACCOUNT
  if (expired && !account) throw new SessionExpired()
  const started = generation
  let response: Response
  try {
    response = await fetch(path, { ...options, credentials: 'same-origin', redirect: 'manual',
      ...(account && { cache: 'no-store', signal: AbortSignal.timeout(8000) }) })
  } catch (error) {
    if (options.signal?.aborted) throw error
    // Access answers an expired session with a redirect, so a network failure is only a network failure.
    throw unreachable()
  }
  if (response.type === 'opaqueredirect') {
    // Private requests never redirect otherwise; the account endpoint confirms the Access boundary.
    const login = account || hosted !== false && await signInRequired()
    if (login && started === generation) {
      if (!expired) {
        expired = true
        authListeners.forEach(listener => listener('expired'))
      }
      throw new SessionExpired()
    }
    throw unreachable()
  }
  if (response.status === 401 && !hosted && !expired && started === generation) {
    authListeners.forEach(listener => listener('needed'))
  }
  return response
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await apiFetch(path, {
    method,
    headers: body === undefined || body instanceof Blob ? {} : { 'Content-Type': 'application/json' },
    body: body instanceof Blob ? body : body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new ApiError(response.status, (data && data.error) || response.statusText, data && typeof data === 'object' ? data : null)
  }
  return data as T
}

/** A GET answered with its data and the number of characters of the response: what a kept copy of it weighs. */
async function getSized<T>(path: string): Promise<{ data: T; chars: number }> {
  const response = await apiFetch(path, { method: 'GET', headers: {} })
  const text = await response.text().catch(() => '')
  let data: any = {}
  try { data = JSON.parse(text) } catch { data = {} }
  if (!response.ok) {
    throw new ApiError(response.status, (data && data.error) || response.statusText, data && typeof data === 'object' ? data : null)
  }
  return { data: data as T, chars: text.length }
}

/** The findings record is large and mostly unchanged between two events: an unchanged revision answers 304. */
const indexPages = new Map<string, ResearchIndex>()
async function indexPage(path: string): Promise<ResearchIndex> {
  const known = indexPages.get(path)
  const response = await apiFetch(path, { headers: known?.revision ? { 'If-None-Match': '"' + known.revision + '"' } : {} })
  if (response.status === 304 && known) return known
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new ApiError(response.status, (data && data.error) || response.statusText)
  }
  indexPages.set(path, data as ResearchIndex)
  if (indexPages.size > 12) indexPages.delete(indexPages.keys().next().value!)
  return data as ResearchIndex
}

const get = <T,>(path: string) => request<T>('GET', path)
const post = <T,>(path: string, body: unknown = {}) => request<T>('POST', path, body)

async function saveFile(path: string, content: string, sha256: string) {
  let body = new Blob([content], { type: 'text/plain;charset=utf-8' })
  // Text that fits on disk in a legacy encoding can expand beyond the gateway's 32 MiB request limit in UTF-8.
  if (body.size > 32 * 1024 * 1024) {
    const compressed = await new Response(body.stream().pipeThrough(new CompressionStream('gzip'))).blob()
    body = new Blob([compressed], { type: 'application/gzip' })
  }
  return request<{ sha256: string; size: number }>('PUT', '/api/files/save?' + new URLSearchParams({ path, sha256 }), body)
}

async function zip(path: string, body: unknown): Promise<Blob> {
  const response = await apiFetch(path, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    throw new ApiError(response.status, data.error || 'Could not download the archive.')
  }
  return response.blob()
}

/** The names a LaTeX document defines (mathagent/texproject.py). `mains`: the documents the file is part of; `missing`: what was not read;
 * `document`: the files LaTeX reads when this one is compiled. */
export type TexNames = {
  mains: string[]; document: string[]; bibliography: 'document' | 'folder'
  citations: { key: string; title: string; authors: string[]; year: string; file: string; damaged?: boolean }[]
  labels: { name: string; kind: string; text: string; file: string; line: number }[]
  missing: { name: string; why: string; file: string; kind: 'tex' | 'bib' }[]
}

export type StartResult = { task: TaskSummary; id: string | null }

function officeWindow({ sheet, offset, column_offset }: OfficePage) {
  return { offset: String(offset), ...(sheet && { sheet }), ...(column_offset !== undefined && { column_offset: String(column_offset) }) }
}

export const api = {
  status: () => get<Status>('/api/status'),
  setThinking: (level: ThinkingLevel) => post<{ thinking: ThinkingLevel }>('/api/thinking', { level }),
  account: async (): Promise<Account | null> => {
    try {
      const account = await get<Account>(ACCOUNT)
      if (typeof account.email === 'string' && account.email && typeof account.logout_url === 'string') {
        hosted = true
        return account
      }
      if (hosted === undefined) hosted = false
      return null
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null
      throw error
    }
  },
  chatShare: (id: string) => get<ChatShare>(`/api/chats/${encodeURIComponent(id)}/share`),
  publishChat: (id: string, previousUrl: string | null) =>
    post<ChatShare>(`/api/chats/${encodeURIComponent(id)}/share`, { previous_url: previousUrl }),
  revokeChat: (id: string, previousUrl: string) =>
    request<ChatShare>('DELETE', `/api/chats/${encodeURIComponent(id)}/share`, { previous_url: previousUrl }),
  login: (token: string) => post<{ ok: boolean }>('/api/login', { token }),
  task: () => get<TaskSnapshot>('/api/task'),
  pause: (task: string, investigationId?: string, chatId?: string) => post<{ task: TaskSummary }>('/api/task/pause', { task, investigation_id: investigationId, chat_id: chatId }),
  kill: (task: string) => post<{ task: TaskSummary }>('/api/task/kill', { task }),
  decide: (id: string, approve: boolean) => post<{ ok: boolean }>(`/api/approvals/${id}`, { approve }),
  files: () => get<{ files: WorkspaceFile[]; truncated?: boolean }>('/api/files'),
  /** Picker search includes files that still need explicit attachment. Paths are relative to the interface root. */
  filesEverywhere: () => get<{ files: WorkspaceFile[]; truncated?: boolean }>('/api/files?scope=root&picker=1'),
  /** Attach the current version. Files outside the workspace are copied into it or its project folder. */
  copyFiles: (paths: string[], workspace_path: string, project_id?: string) =>
    post<{ files: { source: string; path?: string; copied?: boolean; error?: string }[] }>('/api/files/copy', { paths, workspace_path, project_id }),
  /** Delete files the file explorer lists (paths relative to the interface root); each one says whether it was deleted. */
  deleteFiles: (paths: string[]) => post<{ files: { path: string; deleted: boolean; error?: string }[] }>('/api/files/delete', { paths }),
  /** One folder below the interface root; paths are relative to the root, not to the open folder. */
  browse: (path = '') => get<FolderFiles>('/api/files/browse?picker=1&path=' + encodeURIComponent(path)),
  /** One file for the viewer, by its path relative to the interface root. */
  document: (id: string, chat?: string | null, lines?: { start: number; end: number }) => {
    const query = chat && lines ? '?' + new URLSearchParams({ chat, start: String(lines.start), end: String(lines.end) }) : ''
    return get<DocumentCitation>('/api/documents/' + encodeURIComponent(id) + query)
  },
  documentContent: (id: string) => get<CitedDocument>('/api/documents/' + encodeURIComponent(id) + '?content=1'),
  /** Where a place that a report links to is now (`jobs`: those whose report it is). */
  reportPlace: (path: string, jobs: string[], lines?: { start: number; end: number }) => get<{ path: string; start?: number; end?: number; state: 'same' | 'edited' | 'removed' }>(
    '/api/files/place?' + new URLSearchParams([['path', path], ...jobs.map((job) => ['job', job]), ...(lines ? [['start', String(lines.start)], ['end', String(lines.end)]] : [])])),
  viewFile: (path: string, page?: OfficePage) => get<ViewedFile>(
    '/api/files/view?' + new URLSearchParams({ path, ...(page && officeWindow(page)) })),
  /** More of a Word or Excel deliverable than the preview kept with it: the rows (or paragraphs) after `offset`. */
  officeView: (url: string, page: OfficePage) => get<{ office: OfficePreview }>(
    url + '/view?' + new URLSearchParams(officeWindow(page))),
  /** A replacement confirmation names the exact PDF shown when the viewer asked. */
  compileFile: (path: string, pdf_sha?: string, copy = false, main?: string, chosen = false) =>
    post<FileCompile>('/api/files/compile', { path, rebuild: !!pdf_sha, pdf_sha, copy, ...(main && { main, chosen }) }),
  /** `main`: the document the reader has just chosen. */
  texMains: (path: string, drafts: Record<string, string>, main?: string) => post<TexMains>('/api/files/tex-mains', { path, drafts, main }),
  /** Only an ok result identifies a PDF of the saved source. */
  syncForward: (path: string, line: number, unsaved: boolean) =>
    post<ForwardSync>('/api/files/sync/forward', { path, line, unsaved }),
  /** The copy of a write-up in the folder, while it is still there: its .tex, the PDF beside it, and whether the
   * write-up has a newer version than the copy. */
  writeupCopy: (job: string) => get<{ tex: string | null; pdf: string | null; outdated: boolean }>(`/api/research/${job}/to-folder`),
  /** Copy a write-up into the folder (the copy already there is returned as it is). With `update`, the write-up's
   * newer version replaces a copy left unchanged, or goes to a new file (`kept`: the edited copy, left as it was).
   * `text`: the user's edit of the write-up in the viewer, saved over the copy. */
  writeupToFolder: (job: string, chat?: string | null, options: { update?: boolean; text?: string } = {}) =>
    post<{ tex: string; pdf: string | null; compiled: boolean; replaced: boolean; kept: string | null }>(
      `/api/research/${job}/to-folder`, { chat: chat || null, update: !!options.update, ...(options.text !== undefined && { text: options.text }) }),
  /** Create file: a code block of a reply saved as a new file of the conversation's folder (`path`: relative to the
   * interface root; a name taken gets -2, -3...). */
  blockFile: (chat: string, name: string, text: string) => post<{ path: string }>(`/api/chats/${chat}/block-file`, { name, text }),
  /** The source line at a point of a PDF's page; `fraction` (the point's place in the document) when no SyncTeX data. */
  syncInverse: (path: string, page: number, x: number, y: number, fraction: number) =>
    post<InverseSync>('/api/files/sync/inverse', { path, page, x, y, fraction }),
  /** Save a text file edited in the viewer; refused (409) if it changed since `sha256` was read. */
  saveFile,
  /** The file on the disk beside `text`, as the changes from the first to the second. */
  compareFile: (path: string, text: string) => post<{ sha256: string; rows: DiffRow[]; truncated: boolean }>('/api/files/compare', { path, text }),
  /** What \ref and \cite can name in a LaTeX file, read with the unsaved texts of the page (`drafts`, by path). */
  texNames: (path: string, drafts: Record<string, string>) => post<TexNames>('/api/files/tex-names', { path, drafts }),
  /** One entry per file, in order: its snapshot, or null when it was refused (`errors` then says why, naming it). */
  previewImages: (files: string[]) => post<{ images: (ImageRef | null)[]; errors?: string[] }>('/api/images/preview', { files }),
  imageUrl: (sha256: string) => `/api/images/${encodeURIComponent(sha256)}`,

  proofs: () => get<{ jobs: ProofListItem[] }>('/api/proofs'),
  /** `chat`: the conversation the page was opened from, a hint to find the job's run. */
  proof: (id: string, chat?: string | null) => get<ProofDetail>(`/api/proofs/${id}` + (chat ? '?chat=' + encodeURIComponent(chat) : '')),
  proofReport: (id: string) => get<{ report: string; ledger: string }>(`/api/proofs/${id}/report`),
  proofSources: (id: string) => get<{ sources: { path: string; sha256?: string; content: string }[] }>(`/api/proofs/${id}/sources`),
  proofArtifact: (id: string, name: string) => get<Artifact>(`/api/proofs/${id}/artifacts/${name}`),
  proofStream: (id: string, name: string, from = 0) => get<StreamChunk>(`/api/proofs/${id}/stream/${name}?from=${from}`),
  startProof: (body: Record<string, unknown>) => post<StartResult>('/api/proofs', body),
  /** `run`: for a conversation job, the conversation's version and id (its Resume follows the conversation). */
  resumeProof: (id: string, queue = false, additions: AllowanceAdditions = {}, run: JobResumeOptions = {}) =>
    post<JobResumeResult>(`/api/proofs/${id}/resume`, { queue, ...additions, ...run }),
  deleteProof: (id: string) => request<{ ok: boolean }>('DELETE', `/api/proofs/${id}`),

  researches: () => get<{ jobs: ResearchListItem[] }>('/api/research'),
  research: (id: string, chat?: string | null) => get<ResearchDetail>(`/api/research/${id}?compact=1` + (chat ? '&chat=' + encodeURIComponent(chat) : '')),
  // A passage can still be shown from the full tool journal if its original document is unavailable.
  researchJournal: async (id: string) => (await get<ResearchDetail>(`/api/research/${id}`)).evidence,
  reviewEvidence: (id: string) => get<{ items: ReviewEvidence[] }>(`/api/research/${id}/review-evidence`),
  researchSources: (id: string) => get<{ sources: { id: string; path: string; sha256: string; content: string }[] }>(`/api/research/${id}/sources`),
  researchArtifact: (id: string, name: string) => get<Artifact>(`/api/research/${id}/artifacts/${name}`),
  researchStream: (id: string, name: string, from = 0) => get<StreamChunk>(`/api/research/${id}/stream/${name}?from=${from}`),
  startResearch: (body: Record<string, unknown>) => post<StartResult>('/api/research', body),
  resumeResearch: (id: string, queue = false, additionalSeconds = 0, additions: AllowanceAdditions = {}, run: JobResumeOptions = {}) =>
    post<JobResumeResult>(`/api/research/${id}/resume`, { queue, ...(additionalSeconds > 0 ? { additional_seconds: additionalSeconds } : {}), ...additions, ...run }),

  folders: (path = '') => get<FolderListing>('/api/folders?path=' + encodeURIComponent(path)),
  createFolder: (path: string, name: string) => post<{ path: string }>('/api/folders', { path, name }),
  openFolder: (path: string) => post<{ workspace: string }>('/api/workspace', { path }),
  personalization: () => get<Personalization>('/api/personalization'),
  savePersonalization: (value: Personalization) => post<Personalization>('/api/personalization', value),
  memory: () => get<MemoryOverview>('/api/memory'),
  memoryProblems: () => get<{ problems: PreferenceProblem[] }>('/api/memory/problems'),
  memorySettings: (value: { enabled: boolean; projects_off: string[] }) => post<{ enabled: boolean; projects_off: string[] }>('/api/memory/settings', value),
  memoryRead: (note: MemoryRef) => post<MemoryNote & { text: string }>('/api/memory/read', note),
  memorySave: (note: MemoryRef & { description: string; type: MemoryType; text: string; revision: string }) => post<MemoryNote & { text: string }>('/api/memory/save', note),
  memoryDelete: (note: MemoryRef & { revision: string }) => post<{ deleted: boolean }>('/api/memory/delete', note),
  /** The user moves a note into their own file: their instructions, or the project notebook. */
  memoryPromote: (note: MemoryRef & { revision: string }) => post<{ moved: boolean }>('/api/memory/promote', note),
  /** `chat`: the conversation whose line is undone, which then records it. */
  memoryUndo: (note: MemoryRef & { revision: string; chat?: string }) => post<{ exists: boolean }>('/api/memory/undo', note),
  memoryImportPropose: (text: string, model?: string) => post<{ proposals: MemoryProposal[]; refused: number; redacted: boolean;
    usage: { input_tokens: number; output_tokens: number; seconds: number } }>('/api/memory/import/propose', { text, model }),
  memoryImportSave: (target: { scope: 'user' | 'project'; project: string | null; notes: MemoryProposal[] }) =>
    post<{ saved: number }>('/api/memory/import/save', target),
  memoryExport: () => zip('/api/memory/export', {}),
  /** `pending`: dropped on a message box, so the file stays only once that message is sent. `name`: the name the
   * user typed after the server refused the file's own (NameDialog); a stray UTF-16 half, which cannot be sent,
   * goes as U+FFFD, which the server refuses with its reason. */
  upload: async (file: File, project_id?: string | null, pending = false, name = file.name): Promise<Uploaded> => {
    const sendable = name.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
    const response = await apiFetch('/api/files/upload?name=' + encodeURIComponent(sendable) + (project_id ? '&project_id=' + encodeURIComponent(project_id) : '') + (pending ? '&pending=1' : ''), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      throw new ApiError(response.status, data.error || response.statusText, data && typeof data === 'object' ? data : null)
    }
    return Array.isArray(data.files) ? data as Uploaded : { files: [data as FileUpload], left_out: '' }
  },
  /** Release private draft bytes. An accepted send has already consumed its upload IDs. */
  discardUploads: (upload_ids: string[]) => {
    if (expired || !upload_ids.length) return
    void fetch('/api/files/discard', { redirect: 'manual', method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ upload_ids }) }).catch(() => {})
  },
  renewUploads: (upload_ids: string[]) => {
    if (upload_ids.length) void post('/api/files/pending/renew', { upload_ids }).catch(() => {})
  },
  pendingUploadUrl: (id: string) => '/api/files/pending/' + encodeURIComponent(id),
  templates: () => get<{ templates: Template[] }>('/api/templates'),
  startWriteup: (body: Record<string, unknown>) => post<StartResult>('/api/writeup', body),
  styles: () => get<{ styles: StyleProfile[]; choice: StyleChoice }>('/api/styles'),
  setStyleChoice: (choice: StyleChoice) => post<{ choice: StyleChoice }>('/api/styles/choice', choice),
  startStyle: (body: Record<string, unknown>) => post<StartResult>('/api/style', body),
  setStyleTemplate: (name: string, files: string[]) => post<{ style: StyleProfile }>('/api/styles/template', { name, template_files: files }),
  renameStyle: (name: string, rename: string) => post<{ style: StyleProfile }>(`/api/styles/${encodeURIComponent(name)}`, { rename }),
  editStyle: (name: string, items: StyleEdit) => post<{ style: StyleProfile }>(`/api/styles/${encodeURIComponent(name)}`, { items }),
  deleteStyle: (name: string) => request<{ ok: true }>('DELETE', `/api/styles/${encodeURIComponent(name)}`),
  researchPdfUrl: (id: string) => `/api/research/${id}/pdf`,
  researchPdfDownloadUrl: (id: string) => `/api/research/${id}/pdf?download=1`,
  researchTexUrl: (id: string) => `/api/research/${id}/tex`,
  /** The line of a write-up's LaTeX at a point of its compiled PDF; `fraction` (the point's place in the document)
   * when the PDF has no SyncTeX map (compiled before write-ups kept one). */
  researchInverse: (id: string, page: number, x: number, y: number, fraction: number) =>
    post<{ line: number; approximate: boolean }>(`/api/research/${id}/sync/inverse`, { page, x, y, fraction }),
  /** Where a line of a write-up's LaTeX is in its compiled PDF (page, point and box as ForwardSync), or the same
   * `fraction` of the document when the PDF has no SyncTeX map. */
  researchForward: (id: string, line: number) =>
    post<{ approximate: boolean; page?: number; y?: number; h?: number; v?: number; W?: number; H?: number; fraction?: number }>(
      `/api/research/${id}/sync/forward`, { line }),
  researchSourceUrl: (id: string) => `/api/research/${id}/source`,
  researchBodyUrl: (id: string) => `/api/research/${id}/body`,
  writeupReview: (id: string, action: 'run' | 'skip') => post<{ task: TaskSummary | null; id: string }>(`/api/research/${id}/review-offer`, { action }),
  writeupNeeds: (id: string, action: 'waive' | 'stop') => post<{ task: TaskSummary | null; id: string }>(`/api/research/${id}/needs`, { action }),
  researchReviewDownloadUrl: (id: string) => `/api/research/${id}/review?download=1`,
  researchBibDownloadUrl: (id: string) => `/api/research/${id}/bib?download=1`,
  // Clean standalone files for use outside the app: Markdown with a numbered reference list, BibTeX of the cited works.
  reviewMarkdownUrl: (id: string) => `/api/research/${id}/download.md`,
  reviewBibtexUrl: (id: string) => `/api/research/${id}/download.bib`,
  cancelQueued: (task: string) => post<{ task: TaskSummary }>(`/api/queue/${task}/cancel`),
  /** Send a message to an Assistant conversation: saved at once and read by the conversation's next step, never
   * refused because work is going on. */
  route: (id: string, message: ChatSubmission, mode_call?: { mode: RouteMode; start: number; effort?: EffortLevel }, desktop_submission?: string) =>
    post<{ ok: boolean; task?: TaskSummary | null; chain?: string; waiting_for_reply?: boolean }>(`/api/chats/${id}/${'desktop_inspection' in message ? 'route-code' : 'route'}`, { ...message, mode_call, desktop_submission }),
  repositoryPassage: (id: string, ref: string) =>
    post<{ path: string; first_line: number; last_line: number; digest: string; text: string; view: string }>(
      `/api/chats/${id}/repository-passage`, { ref }),
  /** Send what the user gave on the open card of questions of an Assistant conversation: it is the whole message. */
  answer: (id: string, answers: CardAnswers, settings: { model?: string; reasoning_effort?: ThinkingLevel | 'none' }, desktop_submission?: string) =>
    post<{ ok: boolean; task?: TaskSummary | null; chain?: string; waiting_for_reply?: boolean }>(`/api/chats/${id}/route`, { answers, ...settings, desktop_submission }),
  index: (scope: { chat?: string; project?: string }) => indexPage('/api/index?' + new URLSearchParams(scope).toString()),
  chatExperiment: (chat: string, job: string) => get<{ answer: string; status: string; run_status?: string; error?: unknown; stop_reason?: string; limits?: unknown; stdout_tail?: string; seconds?: number }>(`/api/chats/${chat}/experiments/${job}`),
  /** `answer`: the whole report, with the record of the search; `reading`: the answer alone. */
  chatCheck: (chat: string, job: string) => get<{ answer: string; reading?: string | null; status: string }>(`/api/chats/${chat}/checks/${job}`),
  savedChatAnswer: (chat: string, answer: string) => get<{ answer: string; status: string; web_diagnostics?: WebDiagnostics; web_sources?: WebSource[] }>(`/api/chats/${chat}/answers/${answer}`),
  revision: (chat: string, revision: string) => get<Revision>(`/api/chats/${chat}/revisions/${revision}`),
  /** Refused (409, REVISION_CHANGED in the message) when the file changed since, unless `force`. With `block` and
   * `expected` (the Revision's digest), only that changed block is put back, refused (409) when the file changed since
   * the diff was read; `note` says when a LaTeX file's PDF could not be recompiled after it. */
  revertRevision: (chat: string, revision: string, force = false, block?: number, expected?: string) =>
    post<{ id: string; path: string; reverted: string | null; note?: string }>(
      `/api/chats/${chat}/revisions/${revision}/revert`, block === undefined ? { force } : { force, block, expected }),
  stopInvestigation: (id: string, expectedId?: string) => post<{ status: string; answer: string }>(
    `/api/chats/${id}/investigation/stop`, expectedId ? { investigation_id: expectedId } : {}),
  resumeAssistant: (id: string) => post<{ task: TaskSummary | null; state: ConversationState }>(`/api/chats/${id}/assistant/resume`),
  /** An Assistant conversation's page state, and its three actions. Each sends the version the page shows: a stale
   * Stop all is refused (409 with the current `state`); Pause all and Resume all act if still allowed. */
  conversationState: (id: string) => get<ConversationState>(`/api/chats/${id}/state`),
  pauseAll: (id: string, version?: number) => post<{ state: ConversationState }>(`/api/chats/${id}/pause-all`, version === undefined ? {} : { version }),
  resumeAll: (id: string, version?: number) =>
    post<{ state: ConversationState; task: TaskSummary | null }>(`/api/chats/${id}/resume-all`, version === undefined ? {} : { version }),
  stopAll: (id: string, version: number) => post<{ state: ConversationState }>(`/api/chats/${id}/stop-all`, { version }),
  /** Stop the reply being written (the live step); 409 with the current state when none is. */
  stopStep: (id: string) => post<{ state: ConversationState }>(`/api/chats/${id}/step/stop`),
  stopAssistant: (id: string) => post<{ status: string; state: ConversationState }>(`/api/chats/${id}/assistant/stop`),
  startRoute: (id: string, index: number, body: { model?: string; mode: string; request: string; files: string[]; limits?: Record<string, number | null> }) =>
    post<{ task: TaskSummary }>(`/api/chats/${id}/routes/${index}/start`, body),
  cancelRoute: (id: string, index: number) => post<{ task: TaskSummary }>(`/api/chats/${id}/routes/${index}/cancel`),
  /** A run card's button, with the run's version: 409 with the current `state` and `run_states` when it no longer
   * applies. */
  runAction: (id: string, run: string, action: RunAction, version: number, options: { model?: string; reasoning_effort?: string } = {}) =>
    post<{ state: ConversationState; run_states: Record<string, CardRunState>; task?: TaskSummary }>(
      `/api/chats/${id}/runs/${run}`, { action, version, ...options }),
  dismissRoute: (id: string, index: number) => post<{ item: TranscriptItem }>(`/api/chats/${id}/routes/${index}/dismiss`),
  chats: (query = '') => get<{ chats: ChatListItem[]; truncated?: boolean }>('/api/chats' + (query ? '?q=' + encodeURIComponent(query) : ''))
    .then((value) => ({ ...value, chats: value.chats.map((chat) => ({ ...chat, title: chatTitle(chat.title) })) })),
  projects: () => get<{ projects: Project[] }>('/api/projects'),
  project: (id: string) => get<{ project: Project }>(`/api/projects/${id}`),
  createProject: (name: string, notes = '') => post<{ project: Project }>('/api/projects', { name, notes }),
  saveProject: (id: string, value: { name?: string; notes?: string; revision: string }) => post<{ project: Project }>(`/api/projects/${id}`, value),
  projectFiles: (id: string) => get<{ files: ProjectFile[]; truncated?: boolean }>(`/api/projects/${id}/files`),
  /** Deletes the project with its conversations (`kept`: those that could not be deleted, moved to no project). */
  deleteProject: (id: string) => request<{ ok: boolean; deleted: number; kept: number }>('DELETE', `/api/projects/${id}`),
  /** A conversation, with the size of the response it was read from (chatAhead.ts bounds its copies by it). */
  chat: (id: string) => getSized<Chat>(`/api/chats/${id}`).then(({ data, chars }) => ({ chat: { ...data, title: chatTitle(data.title) }, chars })),
  chatTitle: (id: string, title: string) => post<Chat>(`/api/chats/${id}/title`, { title }),
  chatProject: (id: string, project_id: string | null) => post<Chat>(`/api/chats/${id}/project`, { project_id }),
  deleteChat: (id: string) => request<{ deleted: string }>('DELETE', `/api/chats/${id}`),
  createChat: (mode: string, think?: boolean, project_id: string | null = null, model?: string) => post<Chat>('/api/chats', { mode, think, project_id, model }),
  /** The conversation of Markdown notes (`path` relative to the open folder), created on first use. */
  /** The conversation of a file of the folder; for a file in no project, first what the user must choose
   * (`choose`), then the conversation where they chose (`placement`). */
  notesChat: (path: string, placement?: FilePlacement) => post<Chat | { choose: PlacementChoice }>('/api/notes/chat', { path, ...placement }),
  chatSettings: (id: string, settings: { think: boolean }) => post<Chat>(`/api/chats/${id}/settings`, settings),
  send: (id: string, message: ChatSubmission) =>
    post<{ task: TaskSummary }>(`/api/chats/${id}/messages`, { ...message, queue: true }),
  review: (id: string, model?: string) => post<{ task: TaskSummary }>(`/api/chats/${id}/review`, { queue: true, model }),
  feedbackConfig: () => get<FeedbackConfig>('/api/feedback/config'),
  previewFeedbackTrace: (chat_id: string) => post<FeedbackPreview>('/api/feedback/preview', { chat_id }),
  exportFeedbackTrace: (chat_id: string) => zip('/api/feedback/export', { chat_id }),
  sendFeedback: (value: { category: FeedbackCategory; description: string; chat_id: string | null; include_trace: boolean; images: FeedbackImage[] }) =>
    post<FeedbackResult>('/api/feedback', { ...value, chat_id: value.include_trace ? value.chat_id : null }),
  feedbackArchiveUrl: (id: string) => `/api/feedback/${encodeURIComponent(id)}/archive`,
}

/** The address of a PDF or an image for the browser to display (path relative to the interface root). */
/** Opens a PDF frame fitted to its width (refitting when resized), without the thumbnail column: Chrome reads view
 * and navpanes, Firefox zoom and pagemode; each ignores the others. */
export const PDF_FIT = '#view=FitH&navpanes=0&pagemode=none&zoom=page-width'
export const fileRawUrl = (path: string, sha256?: string) =>
  '/api/files/raw?path=' + encodeURIComponent(path) + (sha256 ? '&sha256=' + encodeURIComponent(sha256) : '')
/** A Word or Excel file of the folder as its printed pages (a PDF the server makes with LibreOffice). */
export const filePagesUrl = (path: string) => '/api/files/pages?path=' + encodeURIComponent(path)
/** The file as it is on disk, as a download. */
export const fileDownloadUrl = (path: string, sha256?: string) => fileRawUrl(path, sha256) + '&download=1'
