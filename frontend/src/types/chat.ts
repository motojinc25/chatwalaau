import type { HarnessProjectReport } from '@/lib/harnessProject'

export interface ToolCall {
  id: string
  name: string
  status: 'running' | 'completed'
  args?: string
  result?: string
}

export interface ReasoningBlock {
  id: string
  content: string
  status: 'thinking' | 'done'
}

export interface ImageRef {
  uri: string
  media_type: string
}

/**
 * The BILLING axis of a turn (PRP-0157, UDR-0135 D1): every model call of the
 * turn, summed. Distinct from the sibling fields on `UsageInfo`, which
 * describe the LAST model call only. Price points are kept separate because cache
 * reads and writes are billed at different rates from ordinary input; no
 * `total_token_count` is published because the Anthropic client reports none and a
 * computed total would mean different things per provider (UDR-0135 D6).
 * A key the provider did not report is ABSENT, never 0 (UDR-0135 D7).
 */
export interface TurnUsage {
  /** Raw sum of the reported input counts, kept for traceability. */
  input_token_count?: number
  output_token_count?: number
  /** Full-price input: reported input minus cache reads where the provider includes them. */
  uncached_input_token_count?: number
  cache_read_input_token_count?: number
  cache_creation_input_token_count?: number
  /** Subset of `output_token_count`. */
  reasoning_output_token_count?: number
  /** How many model calls this turn made. */
  model_calls?: number
}

/**
 * One Declarative Workflow node execution's consumption (PRP-0170, UDR-0152 D7).
 * `turn` is that node's own normalized summary; a node executed in a loop appears once
 * per execution. `node` / `label` are absent when the backend could not attribute the
 * execution to an authored action.
 */
export interface WorkflowNodeUsage {
  node?: string
  label?: string
  agent?: string
  model?: string
  turn?: TurnUsage
  context_base_tokens?: number
  /**
   * The node's output reached the chat message. That text is saved with the session and
   * carried as history by the next Prompt turn, so the context indicator adds it up.
   * Absent on rows persisted before the flag existed (all rows are then counted).
   */
  sent_to_chat?: boolean
}

export interface UsageInfo {
  input_token_count?: number
  output_token_count?: number
  total_token_count?: number
  max_context_tokens?: number
  /**
   * Context occupancy the NEXT message starts from (PRP-0157, UDR-0135 D4).
   * Backend-computed and provider-normalized: cache tokens occupy the window even
   * where the provider excludes them from `input_token_count`. Absent on messages
   * persisted before v0.144.0 -- CTR-0041 then falls back to input + output.
   */
  context_base_tokens?: number
  /**
   * PRP-0260 (UDR-0241 D4): the answer was written without web search after the model
   * refused following its hosted web search. Saved with the turn; shown as a note.
   */
  web_search_fallback?: boolean
  /**
   * PRP-0268 (UDR-0249 D2): the model provider cut the stream and the turn was started
   * again once. Saved with the turn; shown as a note.
   */
  stream_restart?: boolean
  /** Cumulative consumption of the whole turn (PRP-0157). Absent on legacy messages. */
  turn?: TurnUsage
  /** Model that produced this turn (CTR-0009 usage event). */
  model?: string
  /** Reasoning effort used for this turn (CTR-0030, PRP-0071). */
  reasoning?: string
  /** Text verbosity used for this turn (gpt-5.x only; CTR-0030, PRP-0081). */
  verbosity?: string
  /** Structured output active for this turn (CTR-0009 v14, PRP-0082). */
  structured?: boolean
  /** Run-target that produced this turn -- the Built-in / Prompt agent name, or the
   * workflow name (v0.112.2). Persisted here (like `model`) so a reloaded chat still
   * shows which agent / workflow answered. */
  run_target?: string
  /** Declarative workflow completion marker (v0.115.1). A workflow run that produced no
   * chat reply persists this so the turn reloads as a compact "Workflow complete"
   * indicator instead of an empty bubble; `steps` is the completed-node count. */
  workflow_completed?: { steps: number }
  /**
   * Full declarative workflow run record (v0.117.1). Persists what the run indicator and
   * the run canvas need to be REBUILT when an old chat is reloaded: the workflow's identity
   * and every step's final state. Per-action payload logs are deliberately NOT persisted --
   * they are unbounded in aggregate and belong to the live run.
   */
  workflow_run?: PersistedWorkflowRun
  /**
   * End-of-turn harness progress record (PRP-0181, CTR-0219, UDR-0163 D5): the last
   * `harness_progress` value of the turn, so a reloaded chat still shows the task
   * indicator and dialog. A record of that turn only -- never fed back to the agent.
   */
  harness_run?: HarnessProgress
  /**
   * Per-node breakdown of a Declarative Workflow run (PRP-0170). Present only on a
   * workflow message; there `turn` is the RUN total across all nodes, and the top-level
   * last-call / context fields describe the node with the highest context occupancy.
   */
  workflow_nodes?: WorkflowNodeUsage[]
  /**
   * SPA-derived, never persisted: the indicator value is an ESTIMATE built from the last
   * measured context plus the chat output of later workflow turns (CTR-0041), not a
   * provider measurement.
   */
  context_estimated?: boolean
  /**
   * Soft, non-blocking validation status of the structured answer (UDR-0058 D4).
   * `parsed` false means the JSON was empty (refusal) or unparseable (truncation /
   * a non-native fallback that did not conform); it never blocks the turn.
   */
  output_status?: { parsed: boolean; reason?: string }
}

/** One persisted entry of a step's processing log (v0.117.1). */
export interface PersistedWorkflowLogEntry {
  seq: number
  status: 'idle' | 'running' | 'completed' | 'skipped' | 'failed' | 'awaiting_input'
  message?: string
  payload?: unknown
  truncated?: boolean
  iteration?: number | null
}

/** End state of a harness turn (CTR-0219). `running` is the only non-final state. */
export type HarnessRunState = 'running' | 'completed' | 'waiting' | 'cap_reached' | 'stopped'

/** One task of a harness Todo list, as reported by `harness_progress` (CTR-0219). */
export interface HarnessTodo {
  id: number
  title: string
  done: boolean
}

/**
 * The `harness_progress` CUSTOM event value (CTR-0009 / CTR-0219, PRP-0181). Always a
 * FULL snapshot: the reducer replaces, never merges. The same shape is persisted as
 * `usage.harness_run`.
 */
export interface HarnessProgress {
  run_id: string
  harness_id: string
  mode: string | null
  iteration: number
  max_iterations: number
  state: HarnessRunState
  todos: HarnessTodo[]
  todos_truncated: boolean
  /** The project folder and the rules files that applied (PRP-0244, CTR-0219 v2). */
  project?: HarnessProjectReport
}

/** A workflow run as saved with its assistant message (v0.117.1). */
export interface PersistedWorkflowRun {
  workflow_id: string
  workflow_name: string
  status: 'running' | 'completed' | 'failed' | 'awaiting_input'
  steps: number
  skipped?: number
  error?: string
  /**
   * The last variable snapshot of the run (v0.117.1), so a reloaded chat can still show
   * what the workflow ended up holding. Already redacted and size-bounded by the backend
   * inspector (CTR-0189) before it ever reached the client.
   */
  snapshot?: {
    iteration: number | null
    namespaces: Record<string, Record<string, unknown>>
    truncated?: boolean
    redactedKeys?: number
  }
  /** True when per-step logs were dropped to stay within the persistence budget. */
  logs_truncated?: boolean
  nodes: Array<{
    node: string
    label: string
    status: 'idle' | 'running' | 'completed' | 'skipped' | 'failed' | 'awaiting_input'
    origin?: 'action' | 'derived' | 'unmapped' | 'internal'
    iteration?: number | null
    message?: string
    /** The step's processing log, most recent entries first-dropped under budget. */
    log?: PersistedWorkflowLogEntry[]
  }>
}

export type ActivityEntry = { type: 'reasoning'; id: string } | { type: 'toolCall'; id: string }

export interface McpAppEvent {
  server_name: string
  tool_name: string
  resource_uri: string
  html_ref: string
  csp?: Record<string, string[]>
  permissions?: Record<string, unknown>
  call_id: string
  /** The full MCP CallToolResult for the View (CTR-0067 v4, PRP-0240); absent or null ->
   *  the View gets the text result as one text block. Persisted with the message. */
  tool_result?: Record<string, unknown> | null
}

/**
 * How a lost reply's Retry re-sends its turn (UDR-0214 D4): `send` = the user text and
 * images again (a send or an edit), `regenerate` = the regenerate path for the saved user
 * message, `null` = no Retry (a workflow resume: the paused run was cancelled).
 */
export type LostReplyRetry = 'send' | 'regenerate' | null

/**
 * A point where versions of the conversation part (CTR-0015 v10, PRP-0282, UDR-0262 D7). `parentId` is the stored
 * message before the point (`''` = the start of the chat); `ids` are the version ids in creation order and `current`
 * is the index of the one shown. `anchorId` is the first message of the shown version, under which the Versions bar
 * sits; null when that version is empty (the bar sits at the end of the chat).
 */
export interface VersionPoint {
  parentId: string
  anchorId: string | null
  ids: string[]
  current: number
}

/** One version in the version tree (CTR-0015 v12 `GET /versions/tree`, PRP-0284, UDR-0264 D1). */
export interface VersionTreeVersion {
  id: string
  index: number
  created_at: string | null
  is_current: boolean
  /** On the conversation the chat shows now. */
  shown: boolean
  /** The first message the version shows: an edited question, a regenerated answer, or nothing yet. */
  kind: 'question' | 'answer' | 'empty'
  label: string
  /** Questions of the version up to its next point. */
  turns: number
  next: VersionTreePoint | null
}

/** A point of the version tree: the versions that part after `parent_id`, `turn` questions into the chat. */
export interface VersionTreePoint {
  parent_id: string
  turn: number
  versions: VersionTreeVersion[]
}

/** The whole version tree of a chat; computed by the server, never stored. */
export interface VersionTree {
  root: { turns: number; label: string; next: VersionTreePoint | null }
  version_count: number
}

/** A stored translation of an answer (CTR-0295, PRP-0274): shown only, never model context. */
export interface AnswerTranslation {
  id: string
  /** BCP 47 code, or `x:<name>` for a language the user typed. */
  lang: string
  name: string
  text: string
  model: string
  source_hash: string
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: string
  /** Translations of this answer (CTR-0295, PRP-0274). */
  translations?: AnswerTranslation[]
  /** The stored message has no id (Teams, the OpenAI API, old chats): `id` is this tab's own. */
  localId?: boolean
  /** Set on a QUESTION whose turn is out of context (PRP-0283, UDR-0263 D1): kept in the chat, not read by the
   *  model. The answer follows its question; stored beside the messages as `context_excluded`. */
  outOfContext?: boolean
  toolCalls?: ToolCall[]
  reasoningBlocks?: ReasoningBlock[]
  activityLog?: ActivityEntry[]
  images?: ImageRef[]
  usage?: UsageInfo
  /** MCP App View of this assistant turn (CTR-0068 v2); persisted as `mcp_app` (PRP-0240). */
  mcpApp?: McpAppEvent
  /** Set on a USER turn sent by an MCP App View's `ui/message` (PRP-0240, UDR-0019 D13):
   *  the tool name shown on the bubble. Render-time only, never persisted. */
  mcpAppSource?: string
  /** Sent by an action in a visual answer (PRP-0292, UDR-0272 D2). Shown as a marker; never stored. */
  visualAction?: boolean
  /** Set on a QUESTION sent with the state of the latest visual answer (PRP-0299, UDR-0279 D3): the text the model
   *  read with it. Stored beside the messages as `visual_states`; shown on the question, never sent again except by a
   *  regenerate or retry of this question. */
  visualState?: string
  /** Model that generated this assistant message (CTR-0071, PRP-0035) */
  model?: string
  /** Citation markup the backend removed from this turn (CTR-0218, PRP-0178, UDR-0160
   * D3/D4). RENDER-TIME only: it comes from the `citation_markers_stripped` CUSTOM event
   * and is never persisted, so a reloaded chat shows the clean answer without the note. */
  citationMarkersStripped?: { count: number; markers: string[]; annotationsPresent: boolean; runId: string }
  /** Run-target that produced this turn: a workflow name or a non-default agent name
   * (CTR-0185, PRP-0118). Shown in the action bar so the operator sees which agent /
   * workflow answered. */
  runTarget?: string
  /** v0.115.1: set when this assistant turn is a declarative workflow that produced no
   * chat reply. Rendered as a compact "Workflow complete" indicator instead of an empty
   * bubble; restored from `usage.workflow_completed` on reload. */
  workflowCompleted?: { steps: number }
  /** Restored workflow run (v0.117.1): rebuilds the indicator and the run canvas. */
  workflowRun?: PersistedWorkflowRun
  /**
   * Harness run progress (PRP-0181, CTR-0197 v2): live from `harness_progress` while
   * the turn streams, restored from `usage.harness_run` on reload.
   */
  harnessRun?: HarnessProgress
  /** Reasoning effort used for this assistant message (CTR-0030, PRP-0071) */
  reasoning?: string
  /** Text verbosity used for this assistant message (gpt-5.x only; CTR-0030, PRP-0081) */
  verbosity?: string
  /**
   * Structured output (CTR-0118 / CTR-0012 v11, PRP-0082). When true the content is
   * JSON Schema-constrained and is rendered as a JSON code block instead of Markdown.
   */
  structured?: boolean
  /**
   * PRP-0110 / CTR-0004 v2. Set on a USER message whose send failed before the
   * AG-UI stream committed (server down / restarting). The turn never reached the
   * agent and was never persisted, so it renders with an inline error and a Retry
   * affordance. Ephemeral: never written to the session file.
   */
  failed?: boolean
  /**
   * PRP-0231 / CTR-0004 (UDR-0214 D4). Set on an ASSISTANT message whose stream ended
   * after it committed but before RUN_FINISHED / RUN_ERROR (a front end's cut, sleep, a
   * network change). The server cancelled the run and the turn was not saved; the text
   * received so far stays, with an inline notice and a Retry that re-sends the turn the
   * way it was sent. Ephemeral: never written to the session file.
   */
  streamLost?: { message: string; retry: LostReplyRetry }
  /**
   * PRP-0237 / CTR-0004 (UDR-0220 D4). Set on an ASSISTANT message whose run ended with
   * the model's own refusal (the `model_refusal` event). The text answered before it
   * stays, the refusal is shown as a notice -- never as answer text -- with the same Retry
   * as a lost reply, and the turn is not saved. Ephemeral: never written to the session file.
   */
  modelRefusal?: {
    message: string
    retry: LostReplyRetry
    /** PRP-0260 (UDR-0241 D5): the refused attempt searched the web -> offer Retry without web search. */
    webSearch?: boolean
  }
  /**
   * Live voice conversation (CTR-0227, PRP-0188). `source: 'live'` marks a message that
   * came from a GPT-Live session: a transcribed user / assistant turn, or the full
   * answer of a delegated agent run. Persisted by the backend, restored on reload.
   */
  source?: 'live'
  live?: LiveMeta
  /**
   * AI Discussion attribution (CTR-0271, PRP-0232). Set on a message written by a discussion
   * run: who spoke, in which phase. Saved by the backend only -- the SPA never saves these.
   */
  discussion?: DiscussionMessageMeta
}

/** The `discussion` field of a discussion message (CTR-0271). */
export interface DiscussionMessageMeta {
  run_id: string
  speaker_id: string
  role: string
  display_name: string
  phase: string
  round: number
  sequence?: number
  kind: 'participant' | 'moderator' | 'human' | 'brief' | 'report'
  color?: string
  /** What a participant turn used (PRP-0234): tool name and query, never the result. */
  tools?: { name: string; query: string }[]
  /** `path:line` references of the reply checked against the code folder (PRP-0236, UDR-0219 D6). */
  citations?: DiscussionCitation[]
  /** Render-time only: 'generating' while it streams, 'interrupted' when the stream stopped. */
  status: 'generating' | 'completed' | 'interrupted'
}

export type DiscussionStatus =
  | 'created'
  | 'running'
  | 'waiting_human'
  | 'paused'
  | 'summarizing'
  | 'completed'
  | 'cancelled'
  | 'failed'

export interface DiscussionParticipant {
  id: string
  role: string
  display_name: string
  charter: string
  color: string
  model: string
  /** The reasoning effort the seat runs at; null for a model without reasoning. */
  effort: string | null
  source: 'preset' | 'agent'
  preset?: string
  agent_id?: string
  /** Research tools of the seat (PRP-0234); absent = none. */
  tools?: string[]
}

export interface DiscussionState {
  common: string[]
  conflicts: string[]
  missing: string[]
  questions_for_human: string[]
  suggest_finish: { value: boolean; reason: string }
}

export interface DiscussionFinal {
  recommendation: string
  agreements: string[]
  dissent: string[]
  open_issues: string[]
  next_actions: string[]
}

/** Who speaks in one round and why (CTR-0271 `selections[n]`, PRP-0235 / UDR-0218 D5). */
export interface DiscussionSelection {
  round: number
  source: 'decision' | 'person' | 'fallback'
  speakers: string[]
  skipped: string[]
  /** Seat id -> the decision model's score (null = unreadable). */
  scores: Record<string, number | null>
  forced: string[]
  filled: string[]
  unread?: string[]
  fallback_reason: string | null
  threshold_percent: number
  at: string
}

/** One checked code reference of a reply (PRP-0236): `ok` false = no such file or line. */
export interface DiscussionCitation {
  path: string
  line: number
  ok: boolean
}

/** The run's code map record (CTR-0271 `code`, PRP-0236 / UDR-0219 D7), without the map texts. */
export interface DiscussionCode {
  folder: string
  /** Render-time only: the map is being built (the `discussion_code_map` start event). */
  building?: boolean
  digest?: string | null
  files?: number
  symbols?: number
  languages?: Record<string, number>
  truncated?: boolean
  map_chars?: number
  summary_chars?: number
  built_at?: string | null
  changed_since_parent?: boolean | null
  error?: string | null
  read_chars?: number
}

/** One DiscussionRun (CTR-0271) as `/api/discussions` returns it. */
export interface DiscussionRun {
  id: string
  flow_version: number
  status: DiscussionStatus
  phase: string
  round: number
  rounds: number
  brief: { topic: string; goal: string; constraints: string }
  participants: DiscussionParticipant[]
  moderator: { id: string; display_name: string; color: string; model: string }
  context_revision: number
  pending_request: { id: string; phase: string; question: string; options: string[] } | null
  budget: {
    token_budget: number
    summary_reserve: number
    turn_max_output_tokens: number
    phase_timeout_seconds: number
    used_tokens: number
    /** PRP-0236: characters the Code tool may return in the run. */
    code_read_max_chars?: number
    /** PRP-0262 (UDR-0243 D1): the longest input the person may send; absent in a run made before. */
    input_max_chars?: number
  }
  state: DiscussionState | null
  advisory: { suggest?: boolean; reason?: string; source?: string } | null
  final: DiscussionFinal | null
  termination_reason: string | null
  pause_reason: string | null
  error: string | null
  human_decision: {
    verdict: 'adopt' | 'hold' | 'rediscuss'
    note: string
    decided_at: string
    decided_by: string
  } | null
  parent_run_id: string | null
  /** A continuation (PRP-0233): the previous conclusion every turn sees, the focus, and whether
   *  the run started with the mutual review. Absent on first runs and on v0.198.0 runs. */
  carried?: DiscussionState | null
  focus?: string
  skip_opening?: boolean
  /** PRP-0234: no wait after a round (the first check kept); why auto mode was turned off. */
  auto?: boolean
  auto_stopped?: 'paused' | null
  /** PRP-0234: the full report after the summary; why it was not written. */
  report?: boolean
  report_skipped?: 'budget' | 'failed' | null
  /** PRP-0235: who speaks in a round ('all' when absent) and each round's selection record. */
  speaker_selection?: 'all' | 'decision'
  selections?: Record<string, DiscussionSelection>
  /** PRP-0236: the workspace folder the run analyses (absent / null = none) and its code map. */
  code_folder?: string | null
  code?: DiscussionCode | null
  created_at: string
  updated_at: string
}

/** The `live` object of a Live message (CTR-0227). */
export interface LiveMeta {
  session_id: string
  /** `typed`: typed during Live (step 3). */
  kind: 'transcript' | 'delegation' | 'typed'
  start_ms?: number
  end_ms?: number
  /** An assistant turn that stopped because the user talked over it. */
  interrupted?: boolean
  delegation_id?: string
  /** A delegated run that timed out or failed. */
  failed?: boolean
  /** A delegated run the user cancelled (step 3). */
  cancelled?: boolean
  /**
   * Render-time only (step 3): the in-chat marker of a delegation still queued or
   * running. Replaced in place by the final answer (same id). Never stored.
   */
  pending?: boolean
  /** Render-time only (step 3): where the pending delegation is. */
  state?: 'queued' | 'started' | 'cancelling'
  /** Render-time only: a caption still being spoken, not yet committed. Never stored. */
  provisional?: boolean
}

export interface PromptTemplate {
  id: string
  name: string
  description: string
  category: string
  body: string
  /** Optional slash command token for /prompt (CTR-0047 v2, PRP-0088). */
  slash_command?: string
  created_at: string
  updated_at: string
}

// Preset folder palette tokens (UDR-0046 D2). The record stores the KEY; the
// sidebar maps it to theme-controlled classes. Keep in sync with the backend
// FOLDER_COLORS tuple in app/session/storage.py.
export const FOLDER_COLORS = ['neutral', 'red', 'orange', 'amber', 'green', 'blue', 'violet', 'pink'] as const

export type FolderColor = (typeof FOLDER_COLORS)[number]

export const DEFAULT_FOLDER_COLOR: FolderColor = 'neutral'

export interface SessionFolder {
  id: string
  name: string
  color: FolderColor
  order: number
  created_at: string
  updated_at: string
  /**
   * How many chats the folder holds, across the WHOLE store (CTR-0015, v0.106.2).
   *
   * Server-supplied on purpose. Since PRP-0112 a folder's sessions are fetched only when
   * it is expanded (UDR-0091 D4), so counting them client-side from the loaded `sessions`
   * yields 0 for every collapsed folder -- which is exactly the bug this field fixes.
   */
  session_count: number
}

export interface SessionSummary {
  thread_id: string
  title: string
  created_at: string
  updated_at: string
  message_count: number
  image_count: number
  pinned_at: string | null
  folder_id: string | null
  /** Who started the chat (PRP-0277, CTR-0015 v7); absent for chats made by a key, the CLI or before v0.234.0. */
  created_by?: { id: string; name: string } | null
  source?: 'ag-ui' | 'openai-api' | 'teams'
  /**
   * Auto Session Title pending state (PRP-0077, CTR-0109). True while the
   * background title task is running; drives the sidebar spinner. Cleared by
   * the CTR-0110 `session_title` WebSocket push or on the next list refresh.
   */
  auto_title_pending?: boolean
  /** The chat holds an AI discussion (PRP-0232, CTR-0016): the sidebar shows a Discussion tag. */
  has_discussion?: boolean
  /**
   * Non-fatal import notices (CTR-0015 v1.17). Present on an imported session
   * summary when some attachment was carried with a caveat or skipped; empty
   * on a clean import.
   */
  warnings?: string[]
}

/**
 * Result of a chat bundle import (CTR-0015 v1.17 / CTR-0016 v5). On failure
 * `error` holds the server's human-readable reason so the UI can surface it
 * (previously the failure was swallowed silently). On success `warnings` lists
 * any attachment that was skipped or carried with a caveat -- the import still
 * completed, but the operator is told it may not be perfectly faithful.
 */
export interface ImportResult {
  ok: boolean
  error?: string
  warnings?: string[]
}

/**
 * Result of a session-list action that can fail server-side (CTR-0015 / CTR-0016 v6,
 * v0.117.4). Archiving writes to a directory derived from SESSIONS_DIR, so it can
 * fail for reasons only the server knows (read-only or unmounted volume). `error`
 * carries the server's human-readable reason so the sidebar can show it -- the
 * failure used to be swallowed, leaving a bare 500 in the browser console as the
 * only sign that the click did nothing.
 */
export interface SessionActionResult {
  ok: boolean
  error?: string
}
