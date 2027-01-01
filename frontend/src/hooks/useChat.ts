import { useCallback, useEffect, useRef, useState } from 'react'
import type { LiveDelegationEvent } from '@/hooks/useLiveVoice'
import { convertMafMessages, fetchSessionMessages, parseVersionPoints } from '@/hooks/useSession'
import { finalizeHarnessProgress, parseHarnessProgress } from '@/lib/harnessProgress'
import { takeViewModelContext } from '@/lib/mcp-app-host'
import { OPENUI_VISUAL_CONTEXT_PREFIX, takeVisualState } from '@/openui/visualState'
import type {
  ChatMessage,
  HarnessProgress,
  ImageRef,
  LiveMeta,
  LostReplyRetry,
  McpAppEvent,
  PersistedWorkflowRun,
  ToolCall,
  UsageInfo,
  VersionPoint,
} from '@/types/chat'

/** Shown on a delegation marker still pending when Live ended (step 3). */
const LIVE_ENDED_TEXT =
  '(Live ended before this task finished. If it was already running, its answer is saved to this chat -- reload to see it.)'

/** One CTR-0224 `live.message` payload (PRP-0188). */
export interface LiveMessageUpdate {
  message_id: string
  role: 'user' | 'assistant'
  text: string
  final: boolean
  live: LiveMeta
  tool_calls?: Pick<ToolCall, 'id' | 'name' | 'args' | 'result'>[]
  activity_log?: ChatMessage['activityLog']
  usage?: { model?: string } & Record<string, unknown>
}

/**
 * AG-UI protocol event types (CTR-0009).
 * @see https://docs.ag-ui.com/concepts/events
 */
interface AguiEvent {
  type: string
  messageId?: string
  delta?: string
  message?: string
  content?: string
  role?: string
  toolCallId?: string
  toolCallName?: string
  name?: string
  value?: Record<string, unknown>
  // RUN_ERROR.code (PRP-0268, CTR-0009 v28): `stream_interrupted` for a cut provider stream.
  code?: string | null
  // Standard AG-UI workflow-run events (PRP-0123, CTR-0009 v19, UDR-0106 D2).
  stepName?: string
  activityType?: string
  outcome?: { type?: string; interrupts?: WorkflowInterrupt[] }
}

/** One pending human-in-the-loop request carried by RUN_FINISHED (UDR-0106 D5). */
export interface WorkflowInterrupt {
  id: string
  reason?: string
  message?: string | null
  metadata?: {
    request_id?: string
    node?: string | null
    label?: string | null
    prompt?: string | null
    request_type?: string | null
    variable?: string | null
    choices?: Array<{ value: string; label: string }> | null
    allow_free_text?: boolean
    default?: unknown
    required_fields?: string[] | null
  }
}

/** The per-node activity payload carried by ACTIVITY_SNAPSHOT (UDR-0106 D2/D9). */
export interface WorkflowNodeActivity {
  node?: string
  label?: string
  status?: 'running' | 'completed' | 'skipped' | 'failed' | 'awaiting_input'
  /**
   * Where the executor came from (v0.117.1). `action` = an id the author wrote,
   * `derived` = a framework executor attributed to an authored action (an `If`'s
   * condition evaluator), `unmapped` = real work whose id is absent from the document.
   * Framework plumbing (`internal`) never reaches this channel at all.
   */
  origin?: 'action' | 'derived' | 'unmapped' | 'internal'
  /** The raw executor id, present only when it differs from `node`. */
  executor?: string
  iteration?: number | null
  data?: unknown
  details?: unknown
  message?: string
  prompt?: string
  truncated?: boolean
}

/**
 * A standard AG-UI event from a WORKFLOW run, normalized for the run canvas
 * (CTR-0187) and the in-message indicator (CTR-0185). Emitted only by the workflow
 * branch of CTR-0009 (UDR-0106 D1).
 */
export type WorkflowStreamEvent =
  | { kind: 'run_started'; runId: string }
  | { kind: 'step_started'; step: string }
  | { kind: 'step_finished'; step: string }
  | { kind: 'node'; activity: WorkflowNodeActivity }
  | { kind: 'state'; snapshot: Record<string, unknown> }
  | { kind: 'run_finished'; interrupts: WorkflowInterrupt[] }
  | { kind: 'run_error'; message: string }

interface UseChatOptions {
  threadId?: string
  initialMessages?: ChatMessage[]
  /** The loaded chat's version points (PRP-0282, UDR-0262 D7). */
  initialVersionPoints?: VersionPoint[]
  onStreamComplete?: () => void
  /**
   * Fired right after a NEW session is created server-side (the init call
   * returned status "created"), before the agent stream begins, so the SPA can
   * show the new chat in the sidebar immediately instead of waiting for the AI
   * answer (PRP-0077, CTR-0016). Not fired for resumed / regenerate sends or
   * temporary chats.
   */
  onSessionCreated?: (info: { threadId: string; title: string; folderId: string | null }) => void
  /**
   * The folder a "New chat in folder" starts in (PRP-0196, UDR-0178 D6/D7). Sent on the
   * init call and on the turn save; the server applies it only on the write that CREATES
   * the record, so it never moves an existing chat. Only /chat passes it.
   */
  initFolderId?: string | null
  /*
   * PRP-0184 (UDR-0166 D1/D10): `selectedModel`, `selectedModelOptions`,
   * `selectedOutputFormat` and `selectedOutputSchema` are GONE. Generation options
   * belong to the run-target definition and reach the provider as the Agent's
   * default_options, so the request carries none of them; the backend accepts and
   * ignores the corresponding `state.*` keys (D2), which is why nothing here has to
   * keep sending them for compatibility.
   */
  /**
   * Temporary Chat (CTR-0107 / CTR-0106, PRP-0076). When true the run is sent
   * with AG-UI state.temporary=true (de-personalized, quarantine-routed) and the
   * sidebar-creating session init call is skipped so it never appears in history.
   */
  temporary?: boolean
  /**
   * Declarative Workflow run-target (CTR-0185, PRP-0118, UDR-0101 D3/D5). When set, the
   * run is sent with AG-UI state.workflow_id so the endpoint streams the compiled
   * workflow (its own RUN_STARTED/RUN_FINISHED + additive workflow_* CUSTOM events)
   * instead of the active Prompt agent. Per-conversation, not a persona.
   */
  selectedWorkflowId?: string
  /**
   * Harness Agent run-target (CTR-0197, PRP-0135, UDR-0119 D3). When set, the run is
   * sent with AG-UI state.harness_id so the endpoint streams the cached
   * per-conversation harness agent (its todo / mode / file / shell activity rides the
   * existing TOOL_CALL grammar) instead of the active Prompt agent.
   * Mutually exclusive with selectedWorkflowId (one effective run-target axis).
   */
  selectedHarnessId?: string
  /**
   * The conversation's harness project folder (PRP-0244, UDR-0225 D1): workspace-relative,
   * "" for the workspace root. Sent as AG-UI state.harness_project with every harness turn.
   * Undefined in a Temporary Chat: nothing is sent and
   * the backend keeps the folder stored on the chat.
   */
  harnessProject?: string
  /**
   * PRP-0118: label of the run-target (a workflow name, or a non-default active agent
   * name) stamped onto the assistant message so the action bar shows which agent /
   * workflow produced the turn.
   */
  runTargetLabel?: string
  /**
   * Receives AG-UI CUSTOM events that useChat does not itself act on (today the
   * workflow_* progress events, PRP-0118). ChatPanel supplies this callback.
   */
  onCustomEvent?: (name: string | undefined, value: Record<string, unknown> | undefined) => void
  /**
   * Standard AG-UI workflow-run events (PRP-0123, CTR-0009 v19, UDR-0106 D2). Receives
   * STEP_STARTED / STEP_FINISHED / ACTIVITY_SNAPSHOT and the RUN_FINISHED interrupt
   * outcome for a workflow run, so the run canvas (CTR-0187) and the in-message
   * indicator (CTR-0185) can paint node state without duplicating SSE parsing. Only
   * the workflow branch of CTR-0009 emits these (UDR-0106 D1).
   */
  onWorkflowEvent?: (event: WorkflowStreamEvent) => void
  /**
   * Snapshot of the workflow run that just finished, saved with the assistant message so a
   * reloaded chat can rebuild the indicator and the diagram (v0.117.1). Returns null when
   * the turn was not a workflow run. Supplied by the canvas host, which owns the run model.
   */
  getWorkflowRunSnapshot?: () => PersistedWorkflowRun | null
  /**
   * v0.77.1 (CTR-0009): transient/informational status during a run, e.g. a
   * `run_retry` event when the backend auto-resends after a temporary upstream
   * 5xx. Shown to the user as a brief notice; not persisted.
   */
  onNotice?: (message: string) => void
  /**
   * PRP-0110 / UDR-0088 D7: fired once when a send succeeds after a previous send
   * failed before committing -- i.e. the server came back. Rendered as a transient
   * "connection recovered" notice. There is NO proactive liveness monitor: the
   * signal is the user-initiated request itself (UDR-0088 D5).
   */
  onConnectionRecovered?: () => void
  /**
   * PRP-0174 / UDR-0156 D4: a change to the saved conversation (a reply, an edit, a
   * delete) could not be persisted. Shown as an error; the message says what is lost.
   */
  onPersistError?: (message: string) => void
}

/**
 * Delays between the attempts to save a finished turn (PRP-0174, UDR-0156 D4): three
 * retries after the first attempt. Safe because the server stores a message id once.
 */
export const SAVE_RETRY_DELAYS_MS = [1000, 2000, 4000] as const

/**
 * A workflow turn whose stream ended before the run's own end event (PRP-0195, UDR-0177
 * D5). A lost connection cancels the run on the server, so the message says it stopped.
 */
export const WORKFLOW_CONNECTION_LOST_MESSAGE =
  'Connection to the server was lost before the workflow finished. The run was stopped on the server'
export const WORKFLOW_STOPPED_MESSAGE = 'Stopped.'
/**
 * Any turn whose stream ended before RUN_FINISHED / RUN_ERROR (PRP-0231, UDR-0214 D3/D4):
 * the server cancelled the run with the connection and nothing of the turn was saved.
 */
export const CONNECTION_LOST_MESSAGE =
  'Connection to the server was lost before the reply finished. The run was stopped on the server and this reply was not saved.'
/**
 * A turn the model itself refused (PRP-0237, UDR-0220 D4): the model's safety system stopped
 * the reply. The refusal is quoted in the notice, never added to the answer, and the turn is
 * not saved, so neither the cut answer nor the refusal is sent back to the model next turn.
 */
export const MODEL_REFUSAL_MESSAGE =
  "The model's safety system stopped this reply, and this reply was not saved. The model said:"
// PRP-0255 (UDR-0236 D6): the same refusal, written by the model as answer text.
export const MODEL_TEXT_REFUSAL_MESSAGE = 'The model declined to answer, and this reply was not saved. The model said:'

/** Remove `tail` from the end of `content` (ignoring trailing whitespace), when it is there. */
function withoutTrailing(content: string, tail: string): string {
  const trimmed = content.trimEnd()
  return trimmed.endsWith(tail) ? trimmed.slice(0, trimmed.length - tail.length).trimEnd() : content
}
const NOT_SAVED_SUFFIX = ' and this reply was not saved.'
/**
 * PRP-0268 (UDR-0249 D4): RUN_ERROR.code of a turn whose stream the model provider cut and
 * that was not started again. Shown as the lost-reply notice with Retry; not saved.
 */
export const STREAM_INTERRUPTED_CODE = 'stream_interrupted'
export const STREAM_INTERRUPTED_SUFFIX = ' This reply was not saved.'
/** PRP-0268 (UDR-0249 D2): the status while the backend starts the turn again. */
export const STREAM_RESTART_NOTICE = 'The connection to the model dropped -- starting this answer again...'
const STREAM_ENDED_EARLY = 'the stream ended before the run finished'

/** A save that is being retried: which retry is running, out of how many. */
export interface SaveRetryStatus {
  attempt: number
  total: number
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

/**
 * Hook that communicates with the AG-UI endpoint directly via SSE.
 * When threadId is provided, sends only the new message (provider loads history).
 * When threadId is not provided, sends full message history (ephemeral mode).
 */
const HISTORY_CHANGED_MESSAGE =
  'This chat changed in another tab or window, so nothing was removed. The latest chat is now shown. Please try again.'

/**
 * A new version says what this tab holds, so the server can refuse one computed from a list that
 * no longer matches the chat (PRP-0282, UDR-0262 D2; the check of UDR-0226 D6).
 */
function versionBody(current: ChatMessage[], idx: number) {
  return {
    index: idx,
    previous_id: idx > 0 ? current[idx - 1].id : null,
    known_ids: current.slice(idx).map((m) => m.id),
  }
}

/** The CTR-0015 v10 `point` of a new version: its first message is not on screen yet. */
function parseNewPoint(raw: unknown): VersionPoint | null {
  if (!raw || typeof raw !== 'object') return null
  const [point] = parseVersionPoints([{ ...(raw as Record<string, unknown>), anchor_id: null }])
  return point ?? null
}

export function useChat(options?: UseChatOptions) {
  const [messages, setMessages] = useState<ChatMessage[]>(options?.initialMessages ?? [])
  const [isLoading, setIsLoading] = useState(false)
  // Where versions of the conversation part (PRP-0282, UDR-0262 D7): the Versions bars.
  const [versionPoints, setVersionPoints] = useState<VersionPoint[]>(options?.initialVersionPoints ?? [])
  const versionPointsRef = useRef<VersionPoint[]>(versionPoints)
  useEffect(() => {
    versionPointsRef.current = versionPoints
  }, [versionPoints])
  const abortRef = useRef<AbortController | null>(null)
  const threadIdRef = useRef(options?.threadId ?? crypto.randomUUID())
  const onStreamCompleteRef = useRef(options?.onStreamComplete)
  const onSessionCreatedRef = useRef(options?.onSessionCreated)
  const initFolderIdRef = useRef(options?.initFolderId ?? null)

  const temporaryRef = useRef(options?.temporary ?? false)
  const selectedWorkflowIdRef = useRef(options?.selectedWorkflowId ?? '')
  const selectedHarnessIdRef = useRef(options?.selectedHarnessId ?? '')
  const harnessProjectRef = useRef<string | undefined>(options?.harnessProject)
  const runTargetLabelRef = useRef(options?.runTargetLabel ?? '')
  const onCustomEventRef = useRef(options?.onCustomEvent)
  const onWorkflowEventRef = useRef(options?.onWorkflowEvent)
  const getWorkflowRunSnapshotRef = useRef(options?.getWorkflowRunSnapshot)
  const onNoticeRef = useRef(options?.onNotice)
  const onConnectionRecoveredRef = useRef(options?.onConnectionRecovered)

  useEffect(() => {
    onConnectionRecoveredRef.current = options?.onConnectionRecovered
  }, [options?.onConnectionRecovered])

  useEffect(() => {
    if (options?.threadId) {
      threadIdRef.current = options.threadId
    }
  }, [options?.threadId])

  // Accept initial messages only when conversation is empty (async session load on page visit).
  // ThreadId changes cause ChatPanel remount via key prop, so this only handles
  // the case where initialMessages arrive after mount (e.g., /chat?session=xxx).
  useEffect(() => {
    const initialPoints = options?.initialVersionPoints ?? []
    // A chat whose shown version is still empty (its first question was edited and the run saved nothing) has no
    // messages but a point: its Versions bar must still show (PRP-0282).
    if (options?.initialMessages && (options.initialMessages.length > 0 || initialPoints.length > 0)) {
      setMessages((prev) => {
        if (prev.length > 0) return prev
        setVersionPoints(initialPoints)
        return options.initialMessages ?? []
      })
    }
  }, [options?.initialMessages, options?.initialVersionPoints])

  useEffect(() => {
    onStreamCompleteRef.current = options?.onStreamComplete
  }, [options?.onStreamComplete])

  useEffect(() => {
    onSessionCreatedRef.current = options?.onSessionCreated
  }, [options?.onSessionCreated])

  useEffect(() => {
    initFolderIdRef.current = options?.initFolderId ?? null
  }, [options?.initFolderId])

  useEffect(() => {
    temporaryRef.current = options?.temporary ?? false
  }, [options?.temporary])

  useEffect(() => {
    selectedWorkflowIdRef.current = options?.selectedWorkflowId ?? ''
  }, [options?.selectedWorkflowId])

  useEffect(() => {
    selectedHarnessIdRef.current = options?.selectedHarnessId ?? ''
  }, [options?.selectedHarnessId])

  useEffect(() => {
    harnessProjectRef.current = options?.harnessProject
  }, [options?.harnessProject])

  useEffect(() => {
    runTargetLabelRef.current = options?.runTargetLabel ?? ''
  }, [options?.runTargetLabel])

  useEffect(() => {
    onCustomEventRef.current = options?.onCustomEvent
  }, [options?.onCustomEvent])

  useEffect(() => {
    onWorkflowEventRef.current = options?.onWorkflowEvent
  }, [options?.onWorkflowEvent])

  useEffect(() => {
    getWorkflowRunSnapshotRef.current = options?.getWorkflowRunSnapshot
  }, [options?.getWorkflowRunSnapshot])

  useEffect(() => {
    onNoticeRef.current = options?.onNotice
  }, [options?.onNotice])

  const onPersistErrorRef = useRef(options?.onPersistError)
  useEffect(() => {
    onPersistErrorRef.current = options?.onPersistError
  }, [options?.onPersistError])

  // Save retry state (PRP-0174, UDR-0156 D4). While a save is being retried the chat is
  // locked: the panel shows a centered indicator and every conversation action is refused,
  // so nothing can be sent against a history the server does not have yet.
  const [saveRetry, setSaveRetry] = useState<SaveRetryStatus | null>(null)
  const savingRef = useRef(false)

  /**
   * Persist a finished turn. Retries a 5xx / network failure with SAVE_RETRY_DELAYS_MS;
   * a 4xx is final. Always reports completion so the session list refreshes.
   */
  const persistTurn = useCallback(
    async (
      threadId: string,
      saveMessages: Record<string, unknown>[],
      excludeFromContext = false,
      visualState?: string,
    ) => {
      // The pending folder rides along only while it is pending (PRP-0196): it matters
      // when this save creates the record because the init call failed; an append to an
      // existing record ignores it server-side (UDR-0178 D6).
      const folderId = initFolderIdRef.current
      const body = JSON.stringify({
        messages: saveMessages,
        ...(folderId ? { folder_id: folderId } : {}),
        // A side question (PRP-0283, UDR-0263 D5): the saved question's turn is out of context.
        ...(excludeFromContext ? { exclude_from_context: true } : {}),
        // The state of the latest visual answer the question was sent with (PRP-0299, UDR-0279 D3).
        ...(visualState ? { visual_state: visualState } : {}),
      })
      const url = `/api/sessions/${threadId}/messages`
      let saved = false
      try {
        for (let attempt = 0; ; attempt++) {
          let retryable = true
          try {
            const res = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body,
            })
            if (res.ok) {
              saved = true
              break
            }
            retryable = res.status >= 500
          } catch {
            // network error -> retryable
          }
          if (!retryable || attempt >= SAVE_RETRY_DELAYS_MS.length) break
          if (!savingRef.current) {
            savingRef.current = true
            // Nothing keeps focus under the lock (the composer would still take Enter).
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
          }
          setSaveRetry({ attempt: attempt + 1, total: SAVE_RETRY_DELAYS_MS.length })
          await sleep(SAVE_RETRY_DELAYS_MS[attempt])
        }
      } finally {
        savingRef.current = false
        setSaveRetry(null)
      }
      if (!saved) {
        onPersistErrorRef.current?.('This reply could not be saved. It will be missing after a reload.')
      }
      onStreamCompleteRef.current?.()
    },
    [],
  )

  /**
   * Answer to 409 history_changed (PRP-0245, UDR-0226 D6): this tab's list no longer matches the
   * chat, usually because another tab added or rewound turns. Nothing was changed on the server.
   * The saved chat replaces this tab's list, so the next try is computed from what is stored.
   */
  const recoverIfHistoryChanged = useCallback(async (res: Response): Promise<boolean> => {
    if (res.status !== 409) return false
    const body = await res.json().catch(() => null)
    if (body?.detail?.error !== 'history_changed') return false
    const threadId = threadIdRef.current
    const loaded = await fetchSessionMessages(threadId)
    if (loaded.status === 'ok' && threadIdRef.current === threadId) {
      setMessages(loaded.messages)
      setVersionPoints(loaded.versionPoints)
    }
    onPersistErrorRef.current?.(HISTORY_CHANGED_MESSAGE)
    return true
  }, [])

  /**
   * Keep the conversation from position `idx` on as a version and start a new, empty one there (PRP-0282,
   * UDR-0262 D2). Awaited before the run, so the run's history ends at the point on every lane. The screen keeps
   * the messages before `idx` and the bars whose first message is among them, plus the new point. Returns false
   * (and reports) when the server refused; nothing was changed then.
   */
  const startVersion = useCallback(
    async (idx: number): Promise<boolean> => {
      const current = messagesRef.current
      let point: VersionPoint | null = null
      try {
        const res = await fetch(`/api/sessions/${threadIdRef.current}/versions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(versionBody(current, idx)),
        })
        if (res.ok) {
          const body = (await res.json().catch(() => null)) as { point?: unknown } | null
          point = parseNewPoint(body?.point)
        } else if (res.status !== 404) {
          // 404: nothing saved yet, so there is nothing to keep.
          if (!(await recoverIfHistoryChanged(res))) {
            onPersistErrorRef.current?.('The conversation could not be updated. Please try again.')
          }
          return false
        }
      } catch {
        onPersistErrorRef.current?.('The conversation could not be updated. Please try again.')
        return false
      }
      const kept = new Set(current.slice(0, idx).map((m) => m.id))
      setVersionPoints((prev) => {
        const next = prev.filter((p) => p.anchorId !== null && kept.has(p.anchorId) && p.parentId !== point?.parentId)
        return point ? [...next, point] : next
      })
      return true
    },
    [recoverIfHistoryChanged],
  )

  /**
   * Show another version of a point, older or newer (PRP-0282, UDR-0262 D4). The server swaps it in one write and
   * returns the chat, which replaces the screen's list.
   */
  const selectVersion = useCallback(
    async (parentId: string, versionId: string) => {
      if (savingRef.current || abortRef.current) return
      const threadId = threadIdRef.current
      const current = messagesRef.current
      const point = versionPointsRef.current.find((p) => p.parentId === parentId)
      const start = point?.anchorId ? current.findIndex((m) => m.id === point.anchorId) : -1
      const known = start === -1 ? [] : current.slice(start).map((m) => m.id)
      try {
        const res = await fetch(`/api/sessions/${threadId}/versions/select`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parent_id: parentId, version_id: versionId, known_ids: known }),
        })
        if (res.ok) {
          const data = (await res.json()) as Record<string, unknown>
          if (threadIdRef.current !== threadId) return
          setMessages(
            convertMafMessages(
              (data.messages as Record<string, unknown>[]) ?? [],
              data.translations,
              data.context_excluded,
              data.visual_states,
            ),
          )
          setVersionPoints(parseVersionPoints(data.version_points))
          onStreamCompleteRef.current?.()
          return
        }
        if (await recoverIfHistoryChanged(res)) return
      } catch {
        // fall through
      }
      onPersistErrorRef.current?.('The version could not be shown. Please try again.')
    },
    [recoverIfHistoryChanged],
  )

  /**
   * Show a version anywhere in the version tree in one write (PRP-0284, UDR-0264 D3): every version on the path to
   * it becomes current. The tab sends its whole shown list. Returns true when the chat now shows that version.
   */
  const selectVersionPath = useCallback(
    async (parentId: string, versionId: string): Promise<boolean> => {
      if (savingRef.current || abortRef.current) return false
      const threadId = threadIdRef.current
      const known = messagesRef.current.map((m) => m.id)
      try {
        const res = await fetch(`/api/sessions/${threadId}/versions/select-path`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ parent_id: parentId, version_id: versionId, known_ids: known }),
        })
        if (res.ok) {
          const data = (await res.json()) as Record<string, unknown>
          if (threadIdRef.current !== threadId) return false
          setMessages(
            convertMafMessages(
              (data.messages as Record<string, unknown>[]) ?? [],
              data.translations,
              data.context_excluded,
              data.visual_states,
            ),
          )
          setVersionPoints(parseVersionPoints(data.version_points))
          onStreamCompleteRef.current?.()
          return true
        }
        if (await recoverIfHistoryChanged(res)) return false
      } catch {
        // fall through
      }
      onPersistErrorRef.current?.('The version could not be shown. Please try again.')
      return false
    },
    [recoverIfHistoryChanged],
  )

  /**
   * Put a turn -- a question and its answer -- out of the context, or back in (PRP-0283, UDR-0263 D4). Either
   * message of the turn may be given; the server records the question. The chat keeps the turn either way.
   */
  const setTurnContext = useCallback(
    async (messageId: string, excluded: boolean) => {
      if (savingRef.current || abortRef.current) return
      const threadId = threadIdRef.current
      const current = messagesRef.current
      let idx = current.findIndex((m) => m.id === messageId)
      while (idx >= 0 && current[idx].role !== 'user') idx--
      if (idx < 0) return
      const question = current[idx]
      try {
        const res = await fetch(`/api/sessions/${threadId}/context`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ index: idx, expected_id: question.id, excluded }),
        })
        if (res.ok) {
          if (threadIdRef.current !== threadId) return
          setMessages((prev) =>
            prev.map((m) =>
              m.id === question.id ? { ...m, outOfContext: excluded || undefined, localId: undefined } : m,
            ),
          )
          return
        }
        if (await recoverIfHistoryChanged(res)) return
      } catch {
        // fall through
      }
      onPersistErrorRef.current?.(
        excluded
          ? 'This turn could not be excluded from the context. Please try again.'
          : 'This turn could not be included in the context. Please try again.',
      )
    },
    [recoverIfHistoryChanged],
  )

  const streamResponse = useCallback(
    async (
      userContent: string,
      currentMessages: ChatMessage[],
      options?: {
        skipUserMessage?: boolean
        images?: ImageRef[]
        // PRP-0073: async preparation that runs AFTER the optimistic user
        // bubble + assistant placeholder render (so the user sees their
        // message instantly) but BEFORE the agent dispatch. Used by mask-edit
        // to upload images in the background. Returns the durable image refs
        // to swap into the optimistic message (replacing local object URLs),
        // or null to abort the send with an error.
        prepare?: () => Promise<{ images?: ImageRef[] } | null>
        /**
         * Declarative Workflow human-in-the-loop resume (PRP-0123, CTR-0009 v19,
         * UDR-0106 D5). Maps a pending request id to the operator's answer. Sent as
         * AG-UI `state.workflow_resume`; such a turn carries no new user message and
         * continues the workflow that paused, rather than starting a new run.
         */
        workflowResume?: Record<string, unknown>
        /** Tool name of the MCP App View whose `ui/message` sent this turn (PRP-0240). */
        mcpAppSource?: string
        /** Sent by an action in an OpenUI visual answer (PRP-0292): a marker on the user bubble, not stored. */
        visualAction?: boolean
        /**
         * Retry without web search (PRP-0260, UDR-0241 D5): sends AG-UI `state.web_search: false`,
         * which withholds the hosted web search tool for this one run.
         */
        withoutWebSearch?: boolean
        /**
         * The Versions bar that waits for this turn's first message (PRP-0282): the point whose `anchorId` is this
         * value (null: the new, still empty version) is anchored on the question, or on the answer of a regenerate.
         */
        versionAnchorFrom?: string | null
        /**
         * A turn out of context (PRP-0283, UDR-0263 D5): the run is sent with AG-UI `state.exclude_from_context`
         * (no memory extraction, no automatic title) and saved with `exclude_from_context`. A side question, and a
         * regenerate, a retry or an edit of a turn that is out of context.
         */
        excludeFromContext?: boolean
        /**
         * The visual state a retry or a regenerate sends again (PRP-0299, UDR-0279 D2): the one its question was sent
         * with. A new question takes the chat's pending state instead.
         */
        visualState?: string
      },
      // `committed` is true once the AG-UI stream emitted its first event (the turn
      // is live server-side); `success` is the pre-PRP-0110 stream-completed flag.
      // Only `committed` decides whether the composer keeps or restores the text.
    ): Promise<{ committed: boolean; success: boolean }> => {
      // PRP-0299 (UDR-0279 D1 / D2): what the latest visual answer shows now goes with a new question, once (never in
      // a Temporary Chat). A retry or a regenerate sends the state its question was sent with.
      const visualState =
        options?.visualState ??
        (options?.skipUserMessage || temporaryRef.current ? undefined : takeVisualState(threadIdRef.current)?.text)
      const userMessage: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'user',
        content: userContent,
        createdAt: new Date().toISOString(),
        ...(options?.images && options.images.length > 0 ? { images: options.images } : {}),
        ...(options?.mcpAppSource ? { mcpAppSource: options.mcpAppSource } : {}),
        ...(options?.visualAction ? { visualAction: true } : {}),
        ...(options?.excludeFromContext ? { outOfContext: true } : {}),
        ...(visualState && !options?.skipUserMessage ? { visualState } : {}),
      }

      // A human-in-the-loop answer CONTINUES the run that paused (v0.117.1), so it continues
      // the SAME assistant turn: its id is reused, its text is kept, and the actions that run
      // after the answer append to it. Otherwise one workflow's output is split across a
      // bubble per question -- the part before the question in one, the part after in
      // another -- when it is a single run producing a single reply.
      const resumeTarget = options?.workflowResume ? currentMessages.at(-1) : undefined
      const continued = resumeTarget?.role === 'assistant' ? resumeTarget : undefined
      const assistantId = continued?.id ?? crypto.randomUUID()
      const assistantMessage: ChatMessage = continued ?? {
        id: assistantId,
        role: 'assistant',
        content: '',
        createdAt: new Date().toISOString(),
        // Run-target label (PRP-0118): which agent / workflow produced this turn. Known
        // client-side at send time (the modal decides it); shown in the action bar.
        ...(runTargetLabelRef.current ? { runTarget: runTargetLabelRef.current } : {}),
      }

      // PRP-0110 / UDR-0088 D3: the send is COMMITTED once the AG-UI SSE stream
      // has emitted its first event. Before that the turn is not durable
      // server-side, so a failure must hand the text back to the composer
      // instead of leaving it destroyed.
      let committed = false

      if (continued) {
        // The paused turn's message stays exactly where it is; the stream appends to it.
        setMessages(currentMessages)
      } else if (options?.skipUserMessage) {
        setMessages([...currentMessages, assistantMessage])
      } else {
        setMessages([...currentMessages, userMessage, assistantMessage])
      }
      if (options && 'versionAnchorFrom' in options) {
        // The version's first message: the question, or the answer of a regenerate (UDR-0262 D7).
        const from = options.versionAnchorFrom
        const anchorId = options.skipUserMessage ? assistantId : userMessage.id
        setVersionPoints((prev) => prev.map((p) => (p.anchorId === from ? { ...p, anchorId } : p)))
      }
      setIsLoading(true)

      abortRef.current = new AbortController()
      let streamSuccess = true
      // PRP-0195 / UDR-0177 D5: a workflow turn whose stream ends before the run's own end
      // event -- a front end's idle cut, a sleeping laptop, a network change, Stop -- never
      // receives workflow_completed / workflow_failed / RUN_FINISHED / RUN_ERROR, so the
      // indicator and the run canvas would keep showing a running step. The turn ends it
      // here with the two notices the server sends on a failure. No new event kind, no
      // retry (UDR-0088 D6), no watchdog (UDR-0088 D5).
      // PRP-0231 / UDR-0214 D3: `runEnded` is lane-neutral -- any committed turn whose
      // stream ends before RUN_FINISHED / RUN_ERROR is a lost reply, not only a workflow's.
      let workflowTurn = false
      let runEnded = false
      // How the lost reply's Retry re-sends this turn (UDR-0214 D4): a workflow resume
      // cannot be retried (the paused run was cancelled with the connection).
      const retryMode: LostReplyRetry = options?.workflowResume
        ? null
        : options?.skipUserMessage
          ? 'regenerate'
          : 'send'
      const endUnfinishedWorkflow = (message: string) => {
        if (!workflowTurn || runEnded) return
        runEnded = true
        onCustomEventRef.current?.('workflow_failed', { message })
        onWorkflowEventRef.current?.({ kind: 'run_error', message })
      }
      // Images dispatched to the agent + persisted. Starts as the optimistic
      // images and is replaced by prepare()'s durable refs when provided.
      let dispatchImages = options?.images

      try {
        // PRP-0073: run async preparation (e.g. mask-edit image uploads) now
        // that the optimistic user bubble is already on screen. On success,
        // swap the optimistic (local object URL) images for the durable
        // uploaded refs so dispatch, persistence, and reload all agree.
        if (options?.prepare) {
          const prepared = await options.prepare()
          if (!prepared) throw new Error('Failed to prepare message')
          dispatchImages = prepared.images
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === userMessage.id
                ? { ...msg, images: prepared.images && prepared.images.length > 0 ? prepared.images : undefined }
                : msg,
            ),
          )
        }

        // Initialize session file before agent processing (PRP-0025)
        // Creates the JSON file so the session ID is persisted early.
        // Temporary Chat (CTR-0107) skips init: init creates a sidebar-visible
        // .sessions entry, which a temporary chat must never have. The temp_
        // session is created lazily in the .temporary/ quarantine by save_messages.
        if (!options?.skipUserMessage && !temporaryRef.current) {
          const initTitle = userContent.slice(0, 100)
          // "New chat in folder" (PRP-0196): the folder travels on the creating write.
          const initFolderId = initFolderIdRef.current
          const initStatus = await fetch(`/api/sessions/${threadIdRef.current}/init`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(initFolderId ? { title: initTitle, folder_id: initFolderId } : { title: initTitle }),
          })
            .then((r) => (r.ok ? (r.json() as Promise<{ status?: string; folder_id?: string | null }>) : null))
            .catch(() => null)
          // Show the new chat in the sidebar immediately (PRP-0077, CTR-0016),
          // without waiting for the AI answer. Only on first creation. `folderId` is the
          // folder the server actually stored (null if the folder was deleted meanwhile).
          if (initStatus?.status === 'created') {
            onSessionCreatedRef.current?.({
              threadId: threadIdRef.current,
              title: initTitle,
              folderId: initStatus.folder_id ?? null,
            })
          }
        }

        // Build AG-UI request state (CTR-0009).
        //
        // PRP-0184 (UDR-0166 D1): no `model`, no `model_options`, no `output_schema` /
        // `output_format`. Which model answers and how hard it thinks is the
        // run-target's configuration, applied at agent construction; sending a
        // per-message copy was the second lane this release removed.
        //
        // No `image_options` either (PRP-0185; PRP-0187 / UDR-0169 D4): image output
        // defaults live only on the catalog image offering, and the backend accepts and
        // ignores the key, so nothing here has to keep sending it for compatibility.
        const aguiState: Record<string, unknown> = {}
        if (temporaryRef.current) aguiState.temporary = true
        if (options?.withoutWebSearch) aguiState.web_search = false
        if (options?.excludeFromContext) aguiState.exclude_from_context = true
        // Declarative Workflow run-target (PRP-0118, CTR-0009, UDR-0101 D5). When set,
        // the backend streams the compiled workflow instead of the active agent; each
        // node's model + options come from its referenced Prompt agent (UDR-0101 D7).
        if (selectedWorkflowIdRef.current) aguiState.workflow_id = selectedWorkflowIdRef.current
        // Harness Agent run-target (PRP-0135, CTR-0009 v-next, UDR-0119 D3). When set,
        // the backend runs the cached per-conversation harness agent; its model and
        // effort come from the harness YAML (CTR-0192 / CTR-0193, UDR-0166 D11).
        // Mutually exclusive with workflow_id.
        if (selectedHarnessIdRef.current) {
          aguiState.harness_id = selectedHarnessIdRef.current
          // PRP-0244 / UDR-0225 D1: the conversation's project folder ("" = workspace root).
          if (harnessProjectRef.current !== undefined) aguiState.harness_project = harnessProjectRef.current
        }
        // HITL resume (PRP-0123, UDR-0106 D5): the answers to the requests the previous
        // turn interrupted on. The backend routes them into workflow.run(responses=...).
        if (options?.workflowResume && Object.keys(options.workflowResume).length > 0)
          aguiState.workflow_resume = options.workflowResume

        // PRP-0069 follow-up: for regenerate / workflow-resume / similar flows
        // (skipUserMessage true), the user message we are responding to is
        // already in the truncated session and will be re-loaded by the
        // backend FileHistoryProvider.before_run on the next agent.run.
        // Sending it AGAIN in the request body causes the agent context to
        // contain the user message twice (history + iteration_messages),
        // which can stall reasoning models (e.g., gpt-5.5 + web_search) that
        // try to reconcile the apparent repetition. Send an empty messages
        // list instead and rely on the session history.
        const aguiMessages = options?.skipUserMessage
          ? []
          : [
              {
                id: userMessage.id,
                role: 'user',
                content: userContent,
                ...(dispatchImages && dispatchImages.length > 0 ? { images: dispatchImages } : {}),
              },
            ]
        // MCP App model context (PRP-0240, UDR-0019 D13): each open View's last
        // ui/update-model-context rides on the next user turn as AG-UI context, once.
        const viewContext = options?.skipUserMessage ? [] : takeViewModelContext(threadIdRef.current)
        if (visualState) viewContext.push({ description: OPENUI_VISUAL_CONTEXT_PREFIX, value: visualState })
        const response = await fetch('/ag-ui/', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            thread_id: threadIdRef.current,
            run_id: crypto.randomUUID(),
            messages: aguiMessages,
            ...(Object.keys(aguiState).length > 0 ? { state: aguiState } : {}),
            ...(viewContext.length > 0 ? { context: viewContext } : {}),
          }),
          signal: abortRef.current.signal,
        })

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`)
        }

        const reader = response.body?.getReader()
        if (!reader) throw new Error('No response body')

        const decoder = new TextDecoder()
        let buffer = ''
        let assistantContent = continued?.content ?? ''
        const completedReasoning: { id: string; content: string }[] = []
        const completedToolCalls: { id: string; name: string; status: string; args?: string; result?: string }[] = []
        const completedActivityLog: { type: string; id: string }[] = []
        let currentReasoningContent = ''
        let completedUsage: UsageInfo | undefined
        // Declarative workflow completion (v0.115.1): a workflow run surfaces its
        // completion via the workflow_completed CUSTOM event (steps count), NOT a body
        // message. Track it so a SILENT run (no SendActivity / agent reply) still saves
        // the turn -- rendered as a compact "Workflow complete" indicator, not an empty
        // bubble -- so history + the session-list refresh (and title) still happen.
        // Continue the paused turn's text rather than starting from empty, so the saved
        // message holds the WHOLE run's output and not just the part after the last answer.
        let pendingResumeSeparator = Boolean(continued?.content)
        let workflowCompleted = false
        let workflowSteps = 0
        // A workflow run that paused on a human-in-the-loop request (UDR-0106 D5). The
        // turn is a normal, successful end -- the run is not finished, but nothing failed.
        let workflowInterrupted = false
        // Harness run progress (PRP-0181, CTR-0197 v2): the latest full snapshot of the
        // turn's Todo list / mode / loop iteration. Kept on the message live, and the last
        // one is persisted as usage.harness_run (UDR-0163 D5).
        let harnessProgress: HarnessProgress | null = null
        // The model's own refusal (PRP-0237, CTR-0009 model_refusal, UDR-0220 D4): sent once,
        // after the run, never as answer text. A refused turn is shown with a notice and is
        // not saved.
        let refusalText = ''
        let refusalFromText = false
        // PRP-0260 (UDR-0241 D5): the refused attempt used the hosted web search.
        let refusalWebSearch = false
        // PRP-0268 (UDR-0249 D4): the provider cut the stream and the turn was not started
        // again. Holds the run-error message; the turn is shown with Retry and not saved.
        let streamInterrupted = ''
        // The turn's MCP App View (CTR-0068 v2): saved with the message so a reload rebuilds it.
        let completedMcpApp: McpAppEvent | undefined
        while (true) {
          const { done, value } = await reader.read()
          if (done) break

          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''

          let eventType = ''

          for (const line of lines) {
            if (line.startsWith('event: ')) {
              eventType = line.slice(7).trim()
              continue
            }

            if (!line.startsWith('data: ')) continue
            const data = line.slice(6).trim()
            if (!data) continue

            try {
              const event = JSON.parse(data) as AguiEvent
              // First event observed -> the turn is live server-side (UDR-0088 D3).
              committed = true

              switch (eventType || event.type) {
                case 'TEXT_MESSAGE_CONTENT': {
                  // The backend already separates one node's output from the next with a
                  // blank line; do the same across the human-in-the-loop pause, which is a
                  // node boundary the backend cannot see (its stream restarts).
                  const delta = (pendingResumeSeparator ? '\n\n' : '') + (event.delta ?? '')
                  pendingResumeSeparator = false
                  assistantContent += delta
                  setMessages((prev) =>
                    prev.map((msg) => (msg.id === assistantId ? { ...msg, content: msg.content + delta } : msg)),
                  )
                  break
                }
                case 'REASONING_MESSAGE_START': {
                  currentReasoningContent = ''
                  const reasoningBlock = {
                    id: event.messageId ?? crypto.randomUUID(),
                    content: '',
                    status: 'thinking' as const,
                  }
                  completedActivityLog.push({ type: 'reasoning', id: reasoningBlock.id })
                  setMessages((prev) =>
                    prev.map((msg) =>
                      msg.id === assistantId
                        ? {
                            ...msg,
                            reasoningBlocks: [...(msg.reasoningBlocks ?? []), reasoningBlock],
                            activityLog: [
                              ...(msg.activityLog ?? []),
                              { type: 'reasoning' as const, id: reasoningBlock.id },
                            ],
                          }
                        : msg,
                    ),
                  )
                  break
                }
                case 'REASONING_MESSAGE_CONTENT': {
                  const rId = event.messageId
                  const rDelta = event.delta ?? ''
                  currentReasoningContent += rDelta
                  setMessages((prev) =>
                    prev.map((msg) =>
                      msg.id === assistantId
                        ? {
                            ...msg,
                            reasoningBlocks: msg.reasoningBlocks?.map((rb) =>
                              rb.id === rId ? { ...rb, content: rb.content + rDelta } : rb,
                            ),
                          }
                        : msg,
                    ),
                  )
                  break
                }
                case 'REASONING_MESSAGE_END': {
                  const rEndId = event.messageId
                  completedReasoning.push({ id: rEndId ?? '', content: currentReasoningContent })
                  currentReasoningContent = ''
                  setMessages((prev) =>
                    prev.map((msg) =>
                      msg.id === assistantId
                        ? {
                            ...msg,
                            reasoningBlocks: msg.reasoningBlocks?.map((rb) =>
                              rb.id === rEndId ? { ...rb, status: 'done' as const } : rb,
                            ),
                          }
                        : msg,
                    ),
                  )
                  break
                }
                case 'TOOL_CALL_START': {
                  const tcId = event.toolCallId ?? crypto.randomUUID()
                  const tcName = event.toolCallName ?? 'unknown'
                  const toolCall = {
                    id: tcId,
                    name: tcName,
                    status: 'running' as const,
                    args: '',
                  }
                  completedToolCalls.push({ id: tcId, name: tcName, status: 'completed' })
                  completedActivityLog.push({ type: 'toolCall', id: tcId })
                  setMessages((prev) =>
                    prev.map((msg) =>
                      msg.id === assistantId
                        ? {
                            ...msg,
                            toolCalls: [...(msg.toolCalls ?? []), toolCall],
                            activityLog: [...(msg.activityLog ?? []), { type: 'toolCall' as const, id: tcId }],
                          }
                        : msg,
                    ),
                  )
                  break
                }
                case 'TOOL_CALL_ARGS': {
                  const argsId = event.toolCallId
                  const argsDelta = event.delta ?? ''
                  if (argsId) {
                    const entry = completedToolCalls.find((tc) => tc.id === argsId)
                    if (entry) entry.args = (entry.args ?? '') + argsDelta
                    setMessages((prev) =>
                      prev.map((msg) =>
                        msg.id === assistantId
                          ? {
                              ...msg,
                              toolCalls: msg.toolCalls?.map((tc) =>
                                tc.id === argsId ? { ...tc, args: (tc.args ?? '') + argsDelta } : tc,
                              ),
                            }
                          : msg,
                      ),
                    )
                  }
                  break
                }
                case 'TOOL_CALL_END': {
                  const endId = event.toolCallId
                  setMessages((prev) =>
                    prev.map((msg) =>
                      msg.id === assistantId
                        ? {
                            ...msg,
                            toolCalls: msg.toolCalls?.map((tc) =>
                              tc.id === endId ? { ...tc, status: 'completed' as const } : tc,
                            ),
                          }
                        : msg,
                    ),
                  )
                  break
                }
                case 'TOOL_CALL_RESULT': {
                  const resultTcId = event.toolCallId
                  const resultContent = event.content ?? ''
                  if (resultTcId) {
                    const entry = completedToolCalls.find((tc) => tc.id === resultTcId)
                    if (entry) entry.result = resultContent
                    setMessages((prev) =>
                      prev.map((msg) =>
                        msg.id === assistantId
                          ? {
                              ...msg,
                              toolCalls: msg.toolCalls?.map((tc) =>
                                tc.id === resultTcId ? { ...tc, result: resultContent } : tc,
                              ),
                            }
                          : msg,
                      ),
                    )
                  }
                  break
                }
                // ---- Standard AG-UI workflow-run events (PRP-0123, CTR-0009 v19) ----
                // Workflow branch ONLY (UDR-0106 D1): a Prompt-agent turn never emits
                // these, so the handlers below are inert for every other run.
                case 'STEP_STARTED': {
                  workflowTurn = true
                  if (event.stepName) onWorkflowEventRef.current?.({ kind: 'step_started', step: event.stepName })
                  break
                }
                case 'STEP_FINISHED': {
                  workflowTurn = true
                  if (event.stepName) onWorkflowEventRef.current?.({ kind: 'step_finished', step: event.stepName })
                  break
                }
                case 'ACTIVITY_SNAPSHOT': {
                  const content = ((event as { content?: unknown }).content ?? {}) as unknown
                  if (event.activityType === 'workflow_node') {
                    workflowTurn = true
                    onWorkflowEventRef.current?.({ kind: 'node', activity: content as WorkflowNodeActivity })
                  } else if (event.activityType === 'workflow_state') {
                    workflowTurn = true
                    onWorkflowEventRef.current?.({ kind: 'state', snapshot: content as Record<string, unknown> })
                  }
                  break
                }
                case 'RUN_FINISHED': {
                  runEnded = true
                  // A workflow paused on human-in-the-loop ends the turn with an
                  // interrupt outcome (UDR-0106 D5); the canvas renders the input form
                  // and the answer is sent on the next request as state.workflow_resume.
                  const interrupts = event.outcome?.type === 'interrupt' ? (event.outcome.interrupts ?? []) : []
                  if (interrupts.length > 0) workflowInterrupted = true
                  onWorkflowEventRef.current?.({ kind: 'run_finished', interrupts })
                  break
                }
                case 'RUN_ERROR': {
                  runEnded = true
                  streamSuccess = false
                  onWorkflowEventRef.current?.({ kind: 'run_error', message: event.message ?? 'An error occurred' })
                  const errorMsg = event.message ?? 'An error occurred'
                  if (event.code === STREAM_INTERRUPTED_CODE) {
                    // The text that arrived stays; the notice and Retry come after the stream.
                    streamInterrupted = errorMsg
                    break
                  }
                  setMessages((prev) =>
                    prev.map((msg) =>
                      msg.id === assistantId
                        ? {
                            ...msg,
                            content: `Error: ${errorMsg}`,
                            // v0.117.5: drop the structured flag. It is set from the
                            // structured_output event, which fires BEFORE the model call,
                            // so a turn that then failed still rendered as a structured
                            // answer -- and CTR-0012 wraps a structured message in a ```json
                            // fence, so the error text was displayed as if it were the JSON
                            // result. A failed turn is not a structured answer.
                            structured: false,
                          }
                        : msg,
                    ),
                  )
                  break
                }
                case 'CUSTOM': {
                  // Forward every CUSTOM event to the optional handler before
                  // useChat acts on the ones it owns, so a consumer (the workflow
                  // run state) reacts without duplicating SSE parsing.
                  onCustomEventRef.current?.(event.name, event.value)
                  if (event.name?.startsWith('workflow_')) workflowTurn = true
                  if (event.name === 'workflow_completed' || event.name === 'workflow_failed') runEnded = true
                  if (event.name === 'run_retry' && event.value) {
                    // v0.77.1 (CTR-0009): the backend hit a transient upstream
                    // 5xx before any output and is auto-resending. Surface a
                    // brief status so the user knows the run is retrying, not
                    // stuck. The stream continues on the same assistant message.
                    const v = event.value as Record<string, unknown>
                    const attempt = typeof v.attempt === 'number' ? v.attempt : undefined
                    const max = typeof v.max_attempts === 'number' ? v.max_attempts : undefined
                    const counter = attempt && max ? ` (${attempt}/${max})` : ''
                    onNoticeRef.current?.(`Temporary server error -- retrying${counter}...`)
                  }
                  if (event.name === 'model_refusal' && event.value) {
                    const value = event.value as Record<string, unknown>
                    refusalText = typeof value.text === 'string' ? value.text : ''
                    // PRP-0255 (UDR-0236 D6): a refusal written as answer text was already
                    // streamed. An event without `source` is a refusal part (older backend).
                    refusalFromText = value.source === 'text'
                    refusalWebSearch = value.web_search === true
                  }
                  if (event.name === 'run_restart') {
                    // PRP-0268 (UDR-0249 D2): the provider cut the stream and the backend runs
                    // the turn again once. The cut attempt's text is dropped; its reasoning and
                    // tool calls stay. The note comes with the next usage event.
                    const base = continued?.content ?? ''
                    assistantContent = base
                    refusalText = ''
                    refusalFromText = false
                    setMessages((prev) => prev.map((msg) => (msg.id === assistantId ? { ...msg, content: base } : msg)))
                    onNoticeRef.current?.(STREAM_RESTART_NOTICE)
                  }
                  if (event.name === 'web_search_fallback') {
                    // PRP-0260 (UDR-0241 D4): the backend answers again without web search.
                    // The refused attempt's text is dropped; its tool calls stay. The note
                    // comes with the next usage event (usage.web_search_fallback).
                    const base = continued?.content ?? ''
                    assistantContent = base
                    refusalText = ''
                    refusalFromText = false
                    setMessages((prev) => prev.map((msg) => (msg.id === assistantId ? { ...msg, content: base } : msg)))
                  }
                  if (event.name === 'workflow_completed') {
                    workflowCompleted = true
                    const steps = (event.value as Record<string, unknown> | undefined)?.steps
                    if (typeof steps === 'number') workflowSteps = steps
                  }
                  if (event.name === 'structured_output' && event.value) {
                    // PRP-0082 (CTR-0009 v14): this turn is structured -> render the
                    // answer as a JSON code block as it streams (UDR-0058 D5).
                    setMessages((prev) =>
                      prev.map((msg) => (msg.id === assistantId ? { ...msg, structured: true } : msg)),
                    )
                  }
                  if (event.name === 'usage' && event.value) {
                    completedUsage = event.value as UsageInfo
                    const usageModel = (event.value as Record<string, unknown>).model as string | undefined
                    const usageReasoning = (event.value as Record<string, unknown>).reasoning as string | undefined
                    const usageVerbosity = (event.value as Record<string, unknown>).verbosity as string | undefined
                    const usageStructured = (event.value as Record<string, unknown>).structured === true
                    setMessages((prev) =>
                      prev.map((msg) =>
                        msg.id === assistantId
                          ? {
                              ...msg,
                              usage: event.value as UsageInfo,
                              ...(usageModel ? { model: usageModel } : {}),
                              ...(usageReasoning ? { reasoning: usageReasoning } : {}),
                              ...(usageVerbosity ? { verbosity: usageVerbosity } : {}),
                              ...(usageStructured ? { structured: true } : {}),
                            }
                          : msg,
                      ),
                    )
                  }
                  if (event.name === 'harness_progress' && event.value) {
                    // CTR-0219 / UDR-0163 D4: a full snapshot -- replace, never merge.
                    const progress = parseHarnessProgress(event.value)
                    if (progress) {
                      harnessProgress = progress
                      setMessages((prev) =>
                        prev.map((msg) => (msg.id === assistantId ? { ...msg, harnessRun: progress } : msg)),
                      )
                    }
                  }
                  if (event.name === 'citation_markers_stripped' && event.value) {
                    // CTR-0218 / UDR-0160 D3: the backend removed the model's private
                    // citation markup from this answer. Kept on the message for the note
                    // under it; deliberately NOT persisted (D4).
                    const stripped = event.value as Record<string, unknown>
                    setMessages((prev) =>
                      prev.map((msg) =>
                        msg.id === assistantId
                          ? {
                              ...msg,
                              citationMarkersStripped: {
                                count: Number(stripped.count ?? 0),
                                markers: Array.isArray(stripped.markers) ? (stripped.markers as string[]) : [],
                                annotationsPresent: stripped.annotations_present === true,
                                runId: String(stripped.run_id ?? ''),
                              },
                            }
                          : msg,
                      ),
                    )
                  }
                  if (event.name === 'mcp_app' && event.value) {
                    // MCP Apps: associate UI metadata with the current assistant message (CTR-0068)
                    const mcpAppEvent = event.value as unknown as McpAppEvent
                    completedMcpApp = mcpAppEvent
                    setMessages((prev) =>
                      prev.map((msg) => (msg.id === assistantId ? { ...msg, mcpApp: mcpAppEvent } : msg)),
                    )
                  }
                  break
                }
              }
            } catch {
              // skip malformed JSON
            }
          }
        }

        // A proxy can also close the stream CLEANLY: read() reports done, nothing throws, and
        // the run's end event never came. That is the same lost connection on EVERY lane
        // (UDR-0177 D5, UDR-0214 D3): a cut reply must not be saved as if it were complete.
        if (committed && !runEnded) throw new Error(STREAM_ENDED_EARLY)

        // A cut provider stream that was not started again (UDR-0249 D4): keep the text that
        // arrived, show the lost-reply notice with Retry, and do NOT save the turn -- a cut
        // answer saved as complete would be sent back to the model as if it had answered.
        if (streamInterrupted) {
          streamSuccess = false
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === assistantId
                ? {
                    ...msg,
                    streamLost: { message: `${streamInterrupted}${STREAM_INTERRUPTED_SUFFIX}`, retry: retryMode },
                  }
                : msg,
            ),
          )
          return { committed, success: streamSuccess }
        }

        // A refused turn (UDR-0220 D4) keeps the text answered before the refusal and shows
        // the refusal as a notice with the lost-reply Retry. It is NOT saved: a cut answer
        // saved as complete -- or the refusal saved as answer text -- would be replayed to
        // the model as if it had answered that way. Never retried automatically (D5).
        if (refusalText) {
          streamSuccess = false
          const notice = refusalFromText ? MODEL_TEXT_REFUSAL_MESSAGE : MODEL_REFUSAL_MESSAGE
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === assistantId
                ? {
                    ...msg,
                    // A text refusal (UDR-0236 D6) is taken back out of the answer: it is
                    // shown once, in the notice, never as the model's answer.
                    content: refusalFromText ? withoutTrailing(msg.content, refusalText) : msg.content,
                    modelRefusal: {
                      message: `${notice} ${refusalText}`,
                      retry: retryMode,
                      ...(refusalWebSearch ? { webSearch: true } : {}),
                    },
                  }
                : msg,
            ),
          )
          return { committed, success: streamSuccess }
        }

        // Save messages to session after stream completes. A declarative workflow that
        // produced no chat reply (workflowCompleted, no body) is ALSO saved so the turn
        // finalizes (history + session-list refresh + title); it persists as a compact
        // "Workflow complete" indicator, not an empty bubble (v0.115.1).
        const workflowEnded = workflowCompleted || workflowInterrupted
        const silentWorkflow = !assistantContent && workflowCompleted
        if (silentWorkflow) {
          // Render the live (empty) assistant bubble as the completion indicator.
          setMessages((prev) =>
            prev.map((msg) => (msg.id === assistantId ? { ...msg, workflowCompleted: { steps: workflowSteps } } : msg)),
          )
        }
        if (assistantContent || workflowEnded) {
          // Persist the message ids so identity is STABLE across reload (the
          // backend stores them as `message_id`; the loader restores them). Keeps
          // id-keyed state such as the Agent Memory per-turn like (CTR-0165) intact.
          const assistantMsg: Record<string, unknown> = {
            role: 'assistant',
            content: assistantContent,
            id: assistantId,
          }
          if (completedReasoning.length > 0) {
            assistantMsg.reasoning = completedReasoning
          }
          if (completedToolCalls.length > 0) {
            assistantMsg.tool_calls = completedToolCalls
          }
          if (completedActivityLog.length > 0) {
            assistantMsg.activity_log = completedActivityLog
          }
          if (completedMcpApp) {
            assistantMsg.mcp_app = completedMcpApp
          }
          // Persist the run-target INSIDE the usage object (the established place for
          // per-message model / reasoning / verbosity), so a reloaded chat shows which
          // Built-in / Prompt agent or Workflow answered (v0.112.2). A workflow run emits
          // no usage event, so the object is created when only the label exists. A silent
          // workflow also stores its completion marker (steps) for reload rendering.
          // v0.117.1: persist the whole run, not just a completion count, so a reloaded
          // chat rebuilds the same step list and can re-open the diagram.
          const workflowSnapshot = workflowEnded ? (getWorkflowRunSnapshotRef.current?.() ?? null) : null
          // Keep the finished run ON THIS MESSAGE in memory, exactly as a reload restores it
          // (useSession). The live progress state follows only the LATEST assistant message,
          // so without this the next workflow turn took the indicator away from every
          // earlier one until the page was reloaded.
          if (workflowSnapshot) {
            setMessages((prev) =>
              prev.map((msg) => (msg.id === assistantId ? { ...msg, workflowRun: workflowSnapshot } : msg)),
            )
          }
          // The end-of-turn harness record (UDR-0163 D5). A stream that ended without its
          // final snapshot is recorded as stopped, never as still running.
          const harnessRecord = harnessProgress ? finalizeHarnessProgress(harnessProgress) : null
          if (completedUsage || runTargetLabelRef.current || workflowCompleted || workflowSnapshot || harnessRecord) {
            assistantMsg.usage = {
              ...(completedUsage ?? {}),
              ...(runTargetLabelRef.current ? { run_target: runTargetLabelRef.current } : {}),
              ...(workflowCompleted ? { workflow_completed: { steps: workflowSteps } } : {}),
              ...(workflowSnapshot ? { workflow_run: workflowSnapshot } : {}),
              ...(harnessRecord ? { harness_run: harnessRecord } : {}),
            }
          }
          const userMsg: Record<string, unknown> = { role: 'user', content: userContent, id: userMessage.id }
          if (dispatchImages && dispatchImages.length > 0) {
            userMsg.images = dispatchImages
          }
          // A run PAUSED on human-in-the-loop (UDR-0106 D5) has NOT finished, so its assistant
          // turn is not saved AT ALL -- not even when it has already produced text. Saving it
          // wrote a partial message that the resume turn then saved AGAIN under the same id,
          // so a reloaded chat showed the run split in two; and the save fired the
          // stream-complete callback mid-run, whose session refresh reset the live progress
          // indicator back to zero steps. The user message is kept so history is correct, and
          // the turn that COMPLETES the run saves the whole reply and the whole run record.
          // A run abandoned unanswered leaves no assistant turn, which is truthful: the paused
          // workflow lives in server memory and cannot be resumed after a reload either.
          const runStillPaused = workflowInterrupted && !workflowCompleted
          const saveMessages: Record<string, unknown>[] = options?.skipUserMessage
            ? runStillPaused
              ? []
              : [assistantMsg]
            : runStillPaused
              ? [userMsg]
              : [userMsg, assistantMsg]
          if (saveMessages.length > 0) {
            // Awaited (PRP-0174): the next turn's history is read from this save, so the
            // chat stays busy -- and is locked while a failed save is retried -- until it
            // is on disk or has definitively failed.
            await persistTurn(
              threadIdRef.current,
              saveMessages,
              options?.excludeFromContext === true,
              options?.skipUserMessage ? undefined : visualState,
            )
          }
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          // The user pressed Stop. Treat as committed so the composer does not
          // resurrect a message the user deliberately cancelled (UDR-0088 D3).
          committed = true
          endUnfinishedWorkflow(WORKFLOW_STOPPED_MESSAGE)
        } else {
          streamSuccess = false
          const browserMessage = error instanceof Error ? error.message : 'An unexpected error occurred'
          // A committed turn without its run end lost its stream, on every lane (UDR-0214 D3).
          // A workflow turn also ends its indicator and canvas locally (UDR-0177 D5).
          const lost = committed && !runEnded
          if (lost) endUnfinishedWorkflow(WORKFLOW_CONNECTION_LOST_MESSAGE)
          if (lost) {
            // UDR-0214 D4: keep what was received, say it was lost and not saved, and offer
            // a Retry that re-sends the turn the way it was sent. In memory only -- the turn
            // is not saved, so a reload shows the saved history. Never retried automatically
            // (UDR-0088 D6).
            const notice = workflowTurn
              ? `${WORKFLOW_CONNECTION_LOST_MESSAGE}${NOT_SAVED_SUFFIX}`
              : CONNECTION_LOST_MESSAGE
            setMessages((prev) =>
              prev.map((msg) =>
                msg.id === assistantId
                  ? { ...msg, streamLost: { message: `${notice} (${browserMessage})`, retry: retryMode } }
                  : msg,
              ),
            )
          } else if (!committed && !options?.skipUserMessage) {
            // Pre-commit failure (server down / restarting / 401 before the first
            // event). The turn never reached the agent, so drop the empty assistant
            // placeholder and flag the USER turn instead: it carries the text, an
            // inline error, and a Retry affordance (CTR-0004 v2, UDR-0088 D3).
            // ChatInput restores the same text into the composer.
            setMessages((prev) =>
              prev
                .filter((msg) => msg.id !== assistantId)
                .map((msg) => (msg.id === userMessage.id ? { ...msg, failed: true } : msg)),
            )
          } else {
            setMessages((prev) =>
              prev.map((msg) => (msg.id === assistantId ? { ...msg, content: `Error: ${browserMessage}` } : msg)),
            )
          }
        }
      } finally {
        // Close any reasoning blocks still in 'thinking' state (defensive:
        // handles abort/stop, stream errors, and missing REASONING_MESSAGE_END)
        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === assistantId && msg.reasoningBlocks?.some((rb) => rb.status === 'thinking')
              ? {
                  ...msg,
                  reasoningBlocks: msg.reasoningBlocks?.map((rb) =>
                    rb.status === 'thinking' ? { ...rb, status: 'done' as const } : rb,
                  ),
                }
              : msg,
          ),
        )
        // A harness turn stopped by the user (or a dropped stream) never receives its
        // final snapshot: its indicator must not keep saying "Working" (PRP-0181).
        setMessages((prev) =>
          prev.map((msg) =>
            msg.id === assistantId && msg.harnessRun?.state === 'running'
              ? { ...msg, harnessRun: finalizeHarnessProgress(msg.harnessRun) }
              : msg,
          ),
        )

        setIsLoading(false)
        abortRef.current = null
      }

      return { committed, success: streamSuccess }
    },
    [persistTurn],
  )

  const messagesRef = useRef<ChatMessage[]>(options?.initialMessages ?? [])
  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  /**
   * PRP-0110 / UDR-0088 D3+D7: true while the last send failed before it
   * committed, so a subsequent success can announce "connection recovered".
   */
  const hadPrecommitFailureRef = useRef(false)

  const sendMessage = useCallback(
    async (
      content: string,
      images?: ImageRef[],
      opts?: {
        prepare?: () => Promise<{ images?: ImageRef[] } | null>
        /** Workflow HITL resume (PRP-0123, UDR-0106 D5): continue a paused run. */
        skipUserMessage?: boolean
        workflowResume?: Record<string, unknown>
        /** A View's `ui/message` (PRP-0240): the tool name shown on the user bubble. */
        mcpAppSource?: string
        /** An action in an OpenUI visual answer (PRP-0292). */
        visualAction?: boolean
        /** A side question (PRP-0283): kept in the chat, out of the context of later turns. */
        excludeFromContext?: boolean
      },
    ): Promise<boolean> => {
      // Nothing to send -> report "committed" so the composer does not try to
      // restore an empty string. A workflow resume legitimately carries no text.
      if (!content.trim() && (!images || images.length === 0) && !opts?.prepare && !opts?.workflowResume) return true
      // Locked while a failed save is retried (UDR-0156 D4): not committed, so the
      // composer keeps the text.
      if (savingRef.current) return false
      const { committed } = await streamResponse(content.trim(), messagesRef.current, {
        images,
        prepare: opts?.prepare,
        skipUserMessage: opts?.skipUserMessage,
        workflowResume: opts?.workflowResume,
        mcpAppSource: opts?.mcpAppSource,
        ...(opts?.visualAction ? { visualAction: true } : {}),
        ...(opts?.excludeFromContext ? { excludeFromContext: true } : {}),
      })
      if (!committed) {
        hadPrecommitFailureRef.current = true
      } else if (hadPrecommitFailureRef.current) {
        hadPrecommitFailureRef.current = false
        onConnectionRecoveredRef.current?.()
      }
      return committed
    },
    [streamResponse],
  )

  /**
   * Re-send a user turn that failed before it committed (CTR-0004 v2). The turn
   * was never persisted server-side, so we simply drop the failed bubble and
   * stream it again -- no truncate call, no replay of a request the server may
   * have already accepted (UDR-0088 D6).
   */
  const retryTurn = useCallback(
    async (messageId: string) => {
      if (savingRef.current) return
      const current = messagesRef.current
      const idx = current.findIndex((m) => m.id === messageId)
      if (idx === -1) return
      const failed = current[idx]
      if (failed.role !== 'user' || !failed.failed) return
      const truncated = current.slice(0, idx)
      setMessages(truncated)
      const { committed } = await streamResponse(failed.content, truncated, {
        images: failed.images,
        // A failed first question of a version keeps its Versions bar (PRP-0282).
        versionAnchorFrom: failed.id,
        ...(failed.outOfContext ? { excludeFromContext: true } : {}),
        ...(failed.visualState ? { visualState: failed.visualState } : {}),
      })
      if (!committed) {
        hadPrecommitFailureRef.current = true
      } else if (hadPrecommitFailureRef.current) {
        hadPrecommitFailureRef.current = false
        onConnectionRecoveredRef.current?.()
      }
    },
    [streamResponse],
  )

  const editUserMessage = useCallback(
    async (messageId: string, newContent: string) => {
      if (savingRef.current) return
      const current = messagesRef.current
      const idx = current.findIndex((m) => m.id === messageId)
      if (idx === -1) return

      const truncated = current.slice(0, idx)
      // Preserve any images attached to the original user message so editing the
      // text does not drop the attachments from the re-sent turn.
      const originalImages = current[idx].images
      const images = originalImages && originalImages.length > 0 ? { images: originalImages } : {}

      // PRP-0282 (UDR-0262 D2): the conversation from this question on is kept as a version, and a new one starts
      // here. Awaited so the server's file ends at the point BEFORE streamResponse triggers POST /ag-ui/ ->
      // before_run reads the file (otherwise the run could read the old turns). A refused request stops the edit.
      if (!(await startVersion(idx))) return

      // An edited question out of context stays out of context (UDR-0263 D5).
      await streamResponse(newContent, truncated, {
        ...images,
        versionAnchorFrom: null,
        ...(current[idx].outOfContext ? { excludeFromContext: true } : {}),
      })
    },
    [streamResponse, startVersion],
  )

  const regenerateAssistantMessage = useCallback(
    async (messageId: string, opts?: { withoutWebSearch?: boolean }) => {
      if (savingRef.current) return
      const current = messagesRef.current
      const idx = current.findIndex((m) => m.id === messageId)
      if (idx === -1) return

      // Find the preceding user message
      let userContent = ''
      let outOfContext = false
      let visualState: string | undefined
      for (let i = idx - 1; i >= 0; i--) {
        if (current[i].role === 'user') {
          userContent = current[i].content
          outOfContext = current[i].outOfContext === true
          visualState = current[i].visualState
          break
        }
      }
      if (!userContent) return

      // Keep messages up to (but not including) this assistant message
      const truncated = current.slice(0, idx)

      // PRP-0282 (UDR-0262 D2): this answer and everything after it are kept as a version, and a new one starts
      // here. Awaited for the same reason as an edit: before_run must read the file that ends at the point.
      if (!(await startVersion(idx))) return

      // Re-stream without adding a new user message (user message already in truncated)
      await streamResponse(userContent, truncated, {
        skipUserMessage: true,
        versionAnchorFrom: null,
        ...(opts?.withoutWebSearch ? { withoutWebSearch: true } : {}),
        ...(outOfContext ? { excludeFromContext: true } : {}),
        ...(visualState ? { visualState } : {}),
      })
    },
    [streamResponse, startVersion],
  )

  /**
   * Re-send a turn whose reply was lost after it committed (PRP-0231, UDR-0214 D4). Only
   * on the user's click -- never automatically (UDR-0088 D6). Nothing of the lost turn was
   * saved, so it is re-sent the way it was sent: a send or an edit sends the user text and
   * images again (and saves both); a regenerate runs the regenerate path again for the
   * user message that is still saved. A workflow resume has no Retry. A turn the model
   * refused is not saved either and takes the same Retry (PRP-0237, UDR-0220 D4).
   */
  const retryLostTurn = useCallback(
    async (assistantId: string, opts?: { withoutWebSearch?: boolean }) => {
      if (savingRef.current) return
      const current = messagesRef.current
      const idx = current.findIndex((m) => m.id === assistantId)
      const retry = idx === -1 ? null : (current[idx].streamLost?.retry ?? current[idx].modelRefusal?.retry ?? null)
      if (retry === 'regenerate') {
        await regenerateAssistantMessage(assistantId, opts)
        return
      }
      const user = current[idx - 1]
      if (retry !== 'send' || user?.role !== 'user') return
      await streamResponse(user.content, current.slice(0, idx - 1), {
        images: user.images,
        // The question of a version that was not saved keeps its Versions bar (PRP-0282).
        versionAnchorFrom: user.id,
        ...(opts?.withoutWebSearch ? { withoutWebSearch: true } : {}),
        ...(user.outOfContext ? { excludeFromContext: true } : {}),
        ...(user.visualState ? { visualState: user.visualState } : {}),
      })
    },
    [streamResponse, regenerateAssistantMessage],
  )

  /*
   * `regenerateWithModel` (CTR-0071, PRP-0035) was REMOVED by PRP-0184
   * (UDR-0166 D1/D2). It re-ran a turn under a DIFFERENT model by sending
   * `state.model`, a key the backend now accepts and ignores -- so the control would
   * have kept offering a choice that no longer changed anything, which is worse than
   * not offering it. To answer under another model, change the run-target's model.
   * Plain regenerate (`retryTurn` / `regenerateAssistantMessage`) is unaffected.
   */

  const deleteMessage = useCallback(
    (messageId: string) => {
      if (savingRef.current) return
      const current = messagesRef.current
      const idx = current.findIndex((m) => m.id === messageId)
      if (idx === -1) return

      setMessages((prev) => prev.filter((m) => m.id !== messageId))

      // Not retried: a delete is addressed by index and is not idempotent. A refusal
      // puts the message back so the screen matches what is saved (PRP-0174). The id
      // refuses a delete whose index points at another message now (UDR-0226 D6).
      const threadId = threadIdRef.current
      fetch(`/api/sessions/${threadId}/messages/${idx}?expected_id=${encodeURIComponent(messageId)}`, {
        method: 'DELETE',
      })
        .then(async (res) => {
          if (res.ok) {
            // A point can move to the message before (UDR-0262 D9): read the bars again.
            if (versionPointsRef.current.length > 0) {
              const loaded = await fetchSessionMessages(threadId)
              if (loaded.status === 'ok' && threadIdRef.current === threadId) setVersionPoints(loaded.versionPoints)
            }
            return
          }
          setMessages(current)
          if (await recoverIfHistoryChanged(res)) return
          throw new Error(`HTTP ${res.status}`)
        })
        .catch(() => {
          setMessages(current)
          onPersistErrorRef.current?.('The message could not be deleted. Please try again.')
        })
        .finally(() => onStreamCompleteRef.current?.())
    },
    [recoverIfHistoryChanged],
  )

  const editAssistantMessage = useCallback(
    (messageId: string, newContent: string) => {
      if (savingRef.current) return
      setMessages((prev) => prev.map((msg) => (msg.id === messageId ? { ...msg, content: newContent } : msg)))

      const current = messagesRef.current
      const idx = current.findIndex((m) => m.id === messageId)
      if (idx === -1) return

      // PRP-0278 (CTR-0015 v8, UDR-0258 D1): the answer's text is replaced IN PLACE, in one request.
      // This used to truncate the chat at the answer and save only the edited answer back, so every
      // message after it vanished from the saved chat when an earlier answer was edited. The server
      // keeps the answer's reasoning, tool calls, images, usage, MCP App and translations.
      const threadId = threadIdRef.current
      fetch(`/api/sessions/${threadId}/messages/${idx}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: newContent, expected_id: messageId }),
      })
        .then(async (res) => {
          if (await recoverIfHistoryChanged(res)) return
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
        })
        .catch(() => {
          onPersistErrorRef.current?.('The edit could not be saved. It will be missing after a reload.')
        })
    },
    [recoverIfHistoryChanged],
  )

  /**
   * A turn the SERVER persists (PRP-0187 / UDR-0169 D8): the image editor's direct
   * edit, which calls the Images API without an agent run. Both bubbles render at once
   * -- the user message and an assistant message with a running tool indicator -- and
   * `run` performs the request and returns the fields that finish the assistant
   * message (and optionally the user message, e.g. uploaded image URLs replacing local
   * previews). Nothing is saved from here: the endpoint appended both messages itself,
   * idempotently by these ids.
   */
  const runDirectTurn = useCallback(
    async (
      user: ChatMessage,
      assistant: ChatMessage,
      run: () => Promise<{ assistant: Partial<ChatMessage>; user?: Partial<ChatMessage> }>,
    ): Promise<boolean> => {
      if (savingRef.current) return false
      setMessages((prev) => [...prev, user, assistant])
      try {
        const patch = await run()
        setMessages((prev) =>
          prev.map((msg) => {
            if (msg.id === assistant.id) return { ...msg, ...patch.assistant }
            if (msg.id === user.id && patch.user) return { ...msg, ...patch.user }
            return msg
          }),
        )
      } finally {
        onStreamCompleteRef.current?.()
      }
      return true
    },
    [],
  )

  /**
   * A Live voice message (CTR-0224 `live.message`, PRP-0188). The backend groups and
   * persists Live turns itself (CTR-0227), so this only mirrors them on screen: it
   * inserts a new message or replaces the one with the same id (a provisional caption
   * becoming final). Nothing is saved from here.
   */
  const applyLiveMessage = useCallback((update: LiveMessageUpdate) => {
    const next: ChatMessage = {
      id: update.message_id,
      role: update.role,
      content: update.text,
      createdAt: new Date().toISOString(),
      source: 'live',
      live: { ...update.live, ...(update.final ? {} : { provisional: true }) },
      // Always set, so a final answer replaces the tool list a pending marker showed.
      toolCalls:
        update.tool_calls && update.tool_calls.length > 0
          ? update.tool_calls.map((tc) => ({ ...tc, status: 'completed' as const }))
          : undefined,
      activityLog: update.tool_calls && update.tool_calls.length > 0 ? update.activity_log : undefined,
      ...(update.usage ? { usage: update.usage as UsageInfo } : {}),
      ...(update.usage?.model ? { model: update.usage.model } : {}),
    }
    setMessages((prev) => {
      const index = prev.findIndex((m) => m.id === next.id)
      if (index === -1) return [...prev, next]
      const copy = prev.slice()
      copy[index] = { ...copy[index], ...next }
      return copy
    })
  }, [])

  /**
   * The in-chat marker of a Live delegation (step 3, CTR-0228). A queued or running
   * delegation shows as a pending assistant message under the id its final answer will
   * carry, with the streamed progress (text, tool calls) kept on it; the final
   * `live.message` replaces it. Terminal states are ignored here -- the answer is.
   */
  const applyLiveDelegation = useCallback((event: LiveDelegationEvent) => {
    if (!event.message_id) return
    if (event.state === 'completed' || event.state === 'failed' || event.state === 'cancelled') return
    setMessages((prev) => {
      const index = prev.findIndex((m) => m.id === event.message_id)
      const current = index === -1 ? undefined : prev[index]
      if (current && !current.live?.pending) return prev // the answer already arrived
      const base: ChatMessage = current ?? {
        id: event.message_id,
        role: 'assistant',
        content: '',
        createdAt: new Date().toISOString(),
        source: 'live',
        live: {
          session_id: '',
          kind: 'delegation',
          delegation_id: event.delegation_id,
          pending: true,
          state: 'queued',
        },
      }
      const next: ChatMessage = {
        ...base,
        live: {
          ...(base.live as LiveMeta),
          pending: true,
          ...(event.state ? { state: event.state as 'queued' | 'started' | 'cancelling' } : {}),
        },
        ...(event.text !== undefined ? { content: event.text } : {}),
        ...(event.tools
          ? {
              toolCalls: event.tools.map((t) => ({
                id: t.id,
                name: t.name,
                status: t.status === 'completed' ? ('completed' as const) : ('running' as const),
              })),
            }
          : {}),
      }
      if (index === -1) return [...prev, next]
      const copy = prev.slice()
      copy[index] = next
      return copy
    })
  }, [])

  /**
   * Live ended while delegations were still queued or running (step 3). Their markers
   * stop spinning and say so; a task that was already running still saves its answer
   * to the chat on the server, where a reload shows it.
   */
  const settleLiveDelegations = useCallback(() => {
    setMessages((prev) =>
      prev.some((m) => m.live?.pending)
        ? prev.map((m) =>
            m.live?.pending
              ? {
                  ...m,
                  content: LIVE_ENDED_TEXT,
                  toolCalls: undefined,
                  live: { ...m.live, pending: false, state: undefined, failed: true },
                }
              : m,
          )
        : prev,
    )
  }, [])

  const stopGeneration = useCallback(() => {
    abortRef.current?.abort()
  }, [])

  const clearMessages = useCallback(() => {
    setMessages([])
  }, [])

  /**
   * AI Discussion messages (CTR-0276, PRP-0232). The backend writes them; the SPA only shows
   * them, so this updates the list in place by id and never saves anything (UDR-0215 D4).
   */
  const upsertMessage = useCallback((id: string, update: (current: ChatMessage | undefined) => ChatMessage | null) => {
    setMessages((prev) => {
      const index = prev.findIndex((m) => m.id === id)
      const next = update(index === -1 ? undefined : prev[index])
      if (next === null) return index === -1 ? prev : prev.filter((m) => m.id !== id)
      if (index === -1) return [...prev, next]
      const copy = prev.slice()
      copy[index] = next
      return copy
    })
  }, [])

  return {
    messages,
    isLoading,
    /** Where versions of the conversation part (PRP-0282): one Versions bar each. */
    versionPoints,
    selectVersion,
    selectVersionPath,
    /** Put a turn out of the context or back in (PRP-0283). */
    setTurnContext,
    /** A failed save is being retried; the chat is locked meanwhile (UDR-0156 D4). */
    saveRetry,
    sendMessage,
    runDirectTurn,
    applyLiveMessage,
    applyLiveDelegation,
    settleLiveDelegations,
    retryTurn,
    retryLostTurn,
    stopGeneration,
    clearMessages,
    upsertMessage,
    editUserMessage,
    regenerateAssistantMessage,
    editAssistantMessage,
    deleteMessage,
  }
}
