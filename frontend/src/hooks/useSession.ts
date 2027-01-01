import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { isNarrowViewport } from '@/hooks/useViewportTier'
import { parseTranslations } from '@/lib/translation'
import {
  type ActivityEntry,
  type ChatMessage,
  DEFAULT_FOLDER_COLOR,
  type DiscussionMessageMeta,
  FOLDER_COLORS,
  type FolderColor,
  type ImageRef,
  type ImportResult,
  type LiveMeta,
  type McpAppEvent,
  type ReasoningBlock,
  type SessionActionResult,
  type SessionFolder,
  type SessionSummary,
  type ToolCall,
  type UsageInfo,
  type VersionPoint,
} from '@/types/chat'

const STORAGE_KEY = 'chatwalaau-thread-id'

// Session list pagination (CTR-0015, PRP-0112 Part 4 / UDR-0091 D3+D13).
// A frontend constant on purpose: no operator decision depends on the page size,
// so it is deliberately NOT an environment variable.
const SESSION_PAGE_SIZE = 30

// Selects the sessions that belong to no folder. A bare empty `folder_id=` cannot
// express this (indistinguishable from "not supplied"), hence the sentinel; it
// matches ROOT_FOLDER_SENTINEL in app/session/router.py.
const ROOT_FOLDER = '__root__'

// PRP-0055 follow-up: keep the sidebar open after a session pick on
// desktop viewports. On narrow viewports the sidebar is an overlay
// (a Sheet since PRP-0171) covering most of the chat area, so auto-close
// is still the right behavior there. The breakpoint lives in ONE place,
// useViewportTier (UDR-0153 D1).
function shouldAutoCloseSidebar(): boolean {
  return isNarrowViewport()
}

function normalizeSessionSummaries(data: unknown): SessionSummary[] {
  if (!Array.isArray(data)) return []
  return data.map((session) => ({
    ...(session as SessionSummary),
    folder_id: (session as SessionSummary).folder_id ?? null,
    auto_title_pending: (session as SessionSummary).auto_title_pending === true,
  }))
}

function normalizeFolderColor(value: unknown): FolderColor {
  return typeof value === 'string' && (FOLDER_COLORS as readonly string[]).includes(value)
    ? (value as FolderColor)
    : DEFAULT_FOLDER_COLOR
}

function normalizeFolder(input: unknown): SessionFolder | null {
  if (!input || typeof input !== 'object') return null
  const candidate = input as Partial<SessionFolder>
  if (typeof candidate.id !== 'string' || typeof candidate.name !== 'string') return null
  return {
    id: candidate.id,
    name: candidate.name,
    color: normalizeFolderColor(candidate.color),
    order: typeof candidate.order === 'number' ? candidate.order : 0,
    created_at: typeof candidate.created_at === 'string' ? candidate.created_at : '',
    updated_at: typeof candidate.updated_at === 'string' ? candidate.updated_at : '',
    // Server-supplied (v0.106.2). Absent on an older backend -> 0, i.e. the pre-fix look.
    session_count: typeof candidate.session_count === 'number' ? candidate.session_count : 0,
  }
}

/**
 * Merge a single-folder response, keeping a known ``session_count`` when the payload
 * omits it (v0.118.3 fix).
 *
 * ``session_count`` is DERIVED state that the stored folder record does not carry, so
 * before v0.118.3 only ``GET /folders`` attached it -- every other folder endpoint
 * returned the raw record. ``normalizeFolder`` turns that absence into 0, so renaming,
 * recoloring, or reordering a folder made its chat count drop to zero while its chats
 * sat untouched inside it. Nothing threw; the number was simply wrong until the next
 * full refresh.
 *
 * The server now sends the count everywhere, and that value WINS when present (it is
 * fresher than ours). This fallback only covers an older backend, where none of these
 * operations can change membership anyway -- so the count we already hold is correct.
 */
function mergeFolderResponse(raw: unknown, known: SessionFolder | undefined): SessionFolder | null {
  const folder = normalizeFolder(raw)
  if (!folder) return null
  const servedCount = (raw as { session_count?: unknown } | null)?.session_count
  if (typeof servedCount === 'number' || !known) return folder
  return { ...folder, session_count: known.session_count }
}

function normalizeFolders(data: unknown): SessionFolder[] {
  const items = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { folders?: unknown[] }).folders)
      ? (data as { folders: unknown[] }).folders
      : []
  return items.map(normalizeFolder).filter((folder): folder is SessionFolder => folder !== null)
}

/**
 * Convert MAF Message format to ChatMessage for display.
 * MAF stores: { role, contents: [{ type: "text", text: "..." }] }
 * Legacy sessions may use "text_content" / "reasoning_content" type names.
 */
export function convertMafMessages(
  mafMessages: Record<string, unknown>[],
  translations?: unknown,
  contextExcluded?: unknown,
  visualStates?: unknown,
): ChatMessage[] {
  const result: ChatMessage[] = []
  // The questions whose turns are out of context, beside the messages (CTR-0014 v12, UDR-0263 D1).
  const outOfContext = new Set(
    Array.isArray(contextExcluded) ? contextExcluded.filter((id): id is string => typeof id === 'string') : [],
  )
  // The visual states the questions were sent with, beside the messages (PRP-0299, UDR-0279 D3).
  const statesById = (visualStates && typeof visualStates === 'object' ? visualStates : {}) as Record<string, unknown>
  // Beside the messages, keyed by message id (CTR-0295, UDR-0254 D1).
  const pagesById = (translations && typeof translations === 'object' ? translations : {}) as Record<string, unknown>
  for (const msg of mafMessages) {
    const role = msg.role as string
    if (role !== 'user' && role !== 'assistant') continue

    const contents = msg.contents as Record<string, unknown>[] | undefined
    let text = ''
    const reasoningBlocks: ReasoningBlock[] = []
    const images: ImageRef[] = []
    if (contents) {
      for (const c of contents) {
        if ((c.type === 'text' || c.type === 'text_content') && typeof c.text === 'string') {
          text += c.text
        } else if ((c.type === 'text_reasoning' || c.type === 'reasoning_content') && typeof c.text === 'string') {
          reasoningBlocks.push({
            id: (c.id as string) ?? crypto.randomUUID(),
            content: c.text,
            status: 'done',
          })
        } else if (c.type === 'image_url' && typeof c.uri === 'string') {
          images.push({ uri: c.uri as string, media_type: (c.media_type as string) || '' })
        }
      }
    }

    const rawToolCalls = msg.tool_calls as Record<string, unknown>[] | undefined
    const toolCalls: ToolCall[] = []
    if (rawToolCalls) {
      for (const tc of rawToolCalls) {
        toolCalls.push({
          id: (tc.id as string) ?? crypto.randomUUID(),
          name: (tc.name as string) ?? 'unknown',
          status: 'completed',
          ...(typeof tc.args === 'string' ? { args: tc.args } : {}),
          ...(typeof tc.result === 'string' ? { result: tc.result } : {}),
        })
      }
    }

    const rawUsage = msg.usage as Record<string, unknown> | undefined
    let usage: UsageInfo | undefined
    if (rawUsage && typeof rawUsage === 'object') {
      usage = rawUsage as UsageInfo
    }

    // Restore activity_log for correct rendering order (CTR-0060, PRP-0031)
    const rawActivityLog = msg.activity_log as Record<string, unknown>[] | undefined
    let activityLog: ActivityEntry[] | undefined
    if (rawActivityLog && rawActivityLog.length > 0) {
      activityLog = rawActivityLog.map((e) => ({
        type: e.type as 'reasoning' | 'toolCall',
        id: e.id as string,
      }))
    }

    const storedId = typeof msg.message_id === 'string' ? msg.message_id : undefined
    const pages = storedId && role === 'assistant' ? parseTranslations(pagesById[storedId]) : []

    result.push({
      id: (msg.message_id as string) ?? crypto.randomUUID(),
      role: role as 'user' | 'assistant',
      content: text,
      createdAt: new Date().toISOString(),
      ...(pages.length > 0 ? { translations: pages } : {}),
      ...(storedId ? {} : { localId: true }),
      ...(role === 'user' && storedId && outOfContext.has(storedId) ? { outOfContext: true } : {}),
      ...(role === 'user' && storedId && typeof statesById[storedId] === 'string' && statesById[storedId]
        ? { visualState: statesById[storedId] as string }
        : {}),
      ...(reasoningBlocks.length > 0 ? { reasoningBlocks } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(activityLog ? { activityLog } : {}),
      ...(usage ? { usage } : {}),
      // Restore per-message model / reasoning from the saved usage object so the
      // action-bar label survives reload (CTR-0030, PRP-0071). Absent -> omitted
      // (the label is simply not rendered for legacy messages, UDR-0047 D6).
      ...(usage?.model ? { model: usage.model } : {}),
      ...(usage?.reasoning ? { reasoning: usage.reasoning } : {}),
      ...(usage?.verbosity ? { verbosity: usage.verbosity } : {}),
      // Which agent / workflow produced the turn (v0.112.2), so a reloaded chat still
      // shows it in the action bar.
      ...(usage?.run_target ? { runTarget: usage.run_target } : {}),
      // Restore the silent-workflow completion marker so a reloaded turn renders as a
      // "Workflow complete" indicator, not an empty bubble (v0.115.1).
      ...(usage?.workflow_completed ? { workflowCompleted: usage.workflow_completed } : {}),
      // Restore the full workflow run (v0.117.1) so a reloaded chat shows the same step
      // list it showed live, and the diagram can be re-opened for it.
      ...(usage?.workflow_run ? { workflowRun: usage.workflow_run } : {}),
      // Restore the end-of-turn harness progress record (PRP-0181, UDR-0163 D5) so the
      // task indicator and dialog survive a reload. The dialog labels it as the state at
      // the end of that turn; it is never sent back to the agent.
      ...(usage?.harness_run ? { harnessRun: usage.harness_run } : {}),
      // Restore the structured-output flag so a reloaded JSON answer still renders
      // as a code block (CTR-0118 / CTR-0012 v11, PRP-0082, UDR-0058 D9).
      ...(usage?.structured ? { structured: true } : {}),
      // Live voice turns (CTR-0227, PRP-0188): keep the marker so the chip survives reload.
      ...(msg.source === 'live' ? { source: 'live' as const } : {}),
      ...(msg.live && typeof msg.live === 'object' ? { live: msg.live as LiveMeta } : {}),
      // The turn's MCP App View (CTR-0068 v2, PRP-0240): rebuilt from its stored HTML file
      // with its stored input and result.
      ...(msg.mcp_app && typeof msg.mcp_app === 'object' ? { mcpApp: msg.mcp_app as McpAppEvent } : {}),
      // AI Discussion attribution (CTR-0271, PRP-0232): who spoke, in which phase.
      ...(msg.discussion && typeof msg.discussion === 'object'
        ? { discussion: { ...(msg.discussion as DiscussionMessageMeta), status: 'completed' as const } }
        : {}),
    })
  }
  return result
}

/** The version points of a loaded chat (CTR-0015 v10 `version_points`, UDR-0262 D7); malformed rows are dropped. */
export function parseVersionPoints(raw: unknown): VersionPoint[] {
  if (!Array.isArray(raw)) return []
  const points: VersionPoint[] = []
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    const ids = Array.isArray(r.ids) ? r.ids.filter((id): id is string => typeof id === 'string') : []
    if (typeof r.parent_id !== 'string' || ids.length < 2 || typeof r.current !== 'number') continue
    points.push({
      parentId: r.parent_id,
      anchorId: typeof r.anchor_id === 'string' ? r.anchor_id : null,
      ids,
      current: Math.min(Math.max(0, r.current), ids.length - 1),
    })
  }
  return points
}

// A chat load that fails for a reason other than 404 is retried once after this delay
// before the failure is shown (PRP-0174, UDR-0156 D8).
const LOAD_RETRY_DELAY_MS = 1000

type SessionLoadResult =
  | {
      status: 'ok'
      messages: ChatMessage[]
      versionPoints: VersionPoint[]
      folderId: string | null
      harnessProject: string | null
    }
  | { status: 'not_found' }
  | { status: 'failed' }

/**
 * The folder of the open chat (PRP-0196, UDR-0178 D1). Keyed by thread id so a value
 * can never leak onto another chat. `pending` marks a "New chat in folder" whose record
 * does not exist yet: the folder is sent on its first send (D7).
 */
interface OpenChatFolder {
  threadId: string
  folderId: string | null
  pending: boolean
}

/**
 * Fetch a chat's history. `not_found` means a fresh chat; `failed` means the history
 * exists (or may exist) but could not be read, and must NOT be shown as an empty chat.
 */
export async function fetchSessionMessages(threadId: string, signal?: AbortSignal): Promise<SessionLoadResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`/api/sessions/${threadId}`, signal ? { signal } : undefined)
      if (res.ok) {
        const data = await res.json()
        // Keep the record's folder (PRP-0196, UDR-0178 D1): the sidebar list may not hold
        // this chat (a collapsed folder's rows are not loaded), the record always does.
        const folderId = typeof data.folder_id === 'string' && data.folder_id ? data.folder_id : null
        // The chat's harness project folder (PRP-0244, UDR-0225 D1); null when never chosen.
        const harnessProject = typeof data.harness_project === 'string' ? data.harness_project : null
        return {
          status: 'ok',
          messages: convertMafMessages(
            data.messages ?? [],
            data.translations,
            data.context_excluded,
            data.visual_states,
          ),
          versionPoints: parseVersionPoints(data.version_points),
          folderId,
          harnessProject,
        }
      }
      if (res.status === 404) return { status: 'not_found' }
    } catch {
      // network error -> retry once; an aborted load (PRP-0259 Cancel) never retries
      if (signal?.aborted) return { status: 'failed' }
    }
    if (signal?.aborted) return { status: 'failed' }
    if (attempt === 0) await new Promise((resolve) => window.setTimeout(resolve, LOAD_RETRY_DELAY_MS))
  }
  return { status: 'failed' }
}

/** A running or failed chat export (PRP-0259, UDR-0240 D4). */
export interface ExportState {
  threadId: string
  title: string
  /** 0..100 when the response has a Content-Length, else null (indeterminate). */
  progress: number | null
  /** The reason the export failed, shown until dismissed; null while running. */
  error: string | null
}

/** The server's reason for a failed export: a string detail, an object's message, or the status. */
async function exportFailureReason(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { detail?: unknown }
    const detail = body?.detail
    if (typeof detail === 'string' && detail) return detail
    if (detail && typeof detail === 'object' && typeof (detail as { message?: unknown }).message === 'string') {
      return (detail as { message: string }).message
    }
  } catch {
    // not JSON: fall back to the status
  }
  return `HTTP ${res.status}`
}

export function useSession() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const sessionParam = searchParams.get('session')

  // If URL has ?session=xxx, use it. Otherwise start fresh.
  const [threadId, setThreadId] = useState<string>(() => {
    if (sessionParam) return sessionParam
    const newId = crypto.randomUUID()
    localStorage.setItem(STORAGE_KEY, newId)
    return newId
  })
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [folders, setFolders] = useState<SessionFolder[]>([])
  const [initialMessages, setInitialMessages] = useState<ChatMessage[]>([])
  // The loaded chat's version points (PRP-0282), set together with its messages.
  const [initialVersionPoints, setInitialVersionPoints] = useState<VersionPoint[]>([])
  const [isSwitching, setIsSwitching] = useState(false)
  // A chat opened by its link (?session= on page load) is loading (PRP-0259, UDR-0240 D6).
  // Set in the INITIAL state so the first render already shows the loading view, never the
  // empty start screen with a live message box over a chat whose history is not loaded.
  const [openingLink, setOpeningLink] = useState<boolean>(() => Boolean(sessionParam))
  const initialLinkRef = useRef<string | null>(sessionParam)
  const linkAbortRef = useRef<AbortController | null>(null)
  // The running export (PRP-0259, UDR-0240 D4/D5): one at a time, cancellable.
  const [exportState, setExportState] = useState<ExportState | null>(null)
  const exportAbortRef = useRef<AbortController | null>(null)
  // The chat whose history could not be loaded (PRP-0174, UDR-0156 D8), or null.
  const [loadFailedThreadId, setLoadFailedThreadId] = useState<string | null>(null)
  const [openFolder, setOpenFolder] = useState<OpenChatFolder | null>(null)
  // The open chat's stored harness project folder (PRP-0244), keyed by thread id like the folder.
  const [openHarnessProject, setOpenHarnessProject] = useState<{ threadId: string; project: string | null } | null>(
    null,
  )
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [isCreatingFolder, setIsCreatingFolder] = useState(false)
  const [deletingFolderId, setDeletingFolderId] = useState<string | null>(null)
  const [updatingFolderId, setUpdatingFolderId] = useState<string | null>(null)
  const [movingSessionId, setMovingSessionId] = useState<string | null>(null)
  // Session Import in progress (PRP-0084, CTR-0016 v4). Drives the sidebar
  // animated indicator while a bundle uploads and the server validates it.
  const [isImporting, setIsImporting] = useState(false)
  // CTR-0110 WebSocket connection health (UDR-0053 D16). True only while the
  // /ws/notifications socket is open and authenticated; gates the Auto Session
  // Title list-refresh fallback so a healthy push channel performs no polling.
  const [wsConnected, setWsConnected] = useState(false)
  const abortRef = useRef<(() => void) | null>(null)
  const switchedRef = useRef(false)
  // Session list pagination state (PRP-0112 Part 4). Counts live in refs because
  // the loaders read them without wanting to be re-created on every change.
  const rootLoadedCountRef = useRef(0)
  const loadingMoreRef = useRef(false)
  const loadedFolderIdsRef = useRef<Set<string>>(new Set())
  const [rootTotal, setRootTotal] = useState(0)
  const [isLoadingMoreSessions, setIsLoadingMoreSessions] = useState(false)

  // Persist threadId to localStorage and sync URL
  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, threadId)
  }, [threadId])

  // ---- Session list loading (CTR-0015 / CTR-0016 v6, PRP-0112 Part 4) --------
  //
  // The list is now loaded INCREMENTALLY (UDR-0091 D3). `sessions` holds the
  // union of what has actually been loaded: the root ("Chats") pages fetched so
  // far, plus the sessions of every folder the user has expanded (UDR-0091 D4 --
  // a folder is fetched complete, never paginated, because a half-loaded folder
  // would silently misrepresent its contents).
  //
  // The server returns each list ALREADY SORTED (pinned first, then updated_at
  // desc -- UDR-0091 D1). Nothing here re-sorts: a client holding one page cannot
  // produce a globally correct order, which is exactly why the responsibility
  // moved to the server.

  /** Replace/merge a freshly fetched slice into the union, keyed by thread_id. */
  const mergeSessions = useCallback((incoming: SessionSummary[], replaceScope?: (s: SessionSummary) => boolean) => {
    setSessions((prev) => {
      const kept = replaceScope ? prev.filter((s) => !replaceScope(s)) : prev
      const byId = new Map(kept.map((s) => [s.thread_id, s]))
      for (const s of incoming) byId.set(s.thread_id, s)
      return [...byId.values()]
    })
  }, [])

  const fetchSessionPage = useCallback(async (params: { limit?: number; offset?: number; folderId?: string }) => {
    const qs = new URLSearchParams()
    if (params.limit !== undefined) qs.set('limit', String(params.limit))
    if (params.offset !== undefined) qs.set('offset', String(params.offset))
    if (params.folderId !== undefined) qs.set('folder_id', params.folderId)
    const query = qs.toString()
    const res = await fetch(`/api/sessions${query ? `?${query}` : ''}`)
    if (!res.ok) return null
    const items = normalizeSessionSummaries(await res.json())
    // Total count rides in a header so the response body stays a bare array
    // (UDR-0091 D3) and no existing consumer breaks.
    const totalRaw = res.headers.get('X-Total-Count')
    const total = totalRaw === null ? items.length : Number.parseInt(totalRaw, 10)
    return { items, total: Number.isNaN(total) ? items.length : total }
  }, [])

  /**
   * Reload the root ("Chats") list from the top.
   *
   * Refetches as many root sessions as are currently loaded (never fewer than one
   * page), so a refresh triggered by a rename / pin / delete does not yank a user
   * who has scrolled deep back up to page one.
   */
  const refreshRootSessions = useCallback(async () => {
    try {
      const loadedRoot = rootLoadedCountRef.current
      const limit = Math.max(SESSION_PAGE_SIZE, loadedRoot)
      const page = await fetchSessionPage({ limit, offset: 0, folderId: ROOT_FOLDER })
      if (!page) return
      rootLoadedCountRef.current = page.items.length
      setRootTotal(page.total)
      // Replace the whole root scope; folder-scoped entries are left untouched.
      mergeSessions(page.items, (s) => !s.folder_id)
    } catch {
      // ignore fetch errors
    }
  }, [fetchSessionPage, mergeSessions])

  /** Re-fetch every folder the client has already loaded, each one complete (UDR-0091 D4). */
  const refreshLoadedFolderSessions = useCallback(async () => {
    const folderIds = [...loadedFolderIdsRef.current]
    await Promise.all(
      folderIds.map(async (folderId) => {
        try {
          const page = await fetchSessionPage({ folderId })
          if (page) mergeSessions(page.items, (s) => s.folder_id === folderId)
        } catch {
          // ignore fetch errors -- the rows already shown stay
        }
      }),
    )
  }, [fetchSessionPage, mergeSessions])

  /** Append the next page of root chats (infinite scroll). */
  const loadMoreSessions = useCallback(async () => {
    if (loadingMoreRef.current) return
    loadingMoreRef.current = true
    setIsLoadingMoreSessions(true)
    try {
      const page = await fetchSessionPage({
        limit: SESSION_PAGE_SIZE,
        offset: rootLoadedCountRef.current,
        folderId: ROOT_FOLDER,
      })
      if (page) {
        rootLoadedCountRef.current += page.items.length
        setRootTotal(page.total)
        mergeSessions(page.items)
      }
    } catch {
      // ignore fetch errors
    } finally {
      loadingMoreRef.current = false
      setIsLoadingMoreSessions(false)
    }
  }, [fetchSessionPage, mergeSessions])

  /** Fetch one folder's sessions COMPLETE (UDR-0091 D4); called when it expands. */
  const loadFolderSessions = useCallback(
    async (folderId: string) => {
      if (loadedFolderIdsRef.current.has(folderId)) return
      loadedFolderIdsRef.current.add(folderId)
      try {
        const page = await fetchSessionPage({ folderId })
        if (page) mergeSessions(page.items, (s) => s.folder_id === folderId)
        else loadedFolderIdsRef.current.delete(folderId)
      } catch {
        loadedFolderIdsRef.current.delete(folderId)
      }
    },
    [fetchSessionPage, mergeSessions],
  )

  const refreshFolders = useCallback(async () => {
    try {
      const res = await fetch('/api/sessions/folders')
      if (res.ok) {
        setFolders(normalizeFolders(await res.json()))
      } else if (res.status === 404) {
        setFolders([])
      }
    } catch {
      // ignore fetch errors
    }
  }, [])

  /**
   * Refresh the session list (PRP-0174, UDR-0156 D7).
   *
   * Covers EVERY scope the client has loaded -- the root pages, each loaded folder,
   * and the folder records with their counts. Refreshing only the root left foldered
   * rows stale: a branch of a foldered chat never appeared, and message / image counts
   * kept their old values until a reload. Scopes never loaded stay unloaded (D3).
   */
  const refreshSessions = useCallback(async () => {
    await Promise.all([refreshRootSessions(), refreshLoadedFolderSessions(), refreshFolders()])
  }, [refreshRootSessions, refreshLoadedFolderSessions, refreshFolders])

  // Initial load: the root pages and the folder records (folders load on expand).
  useEffect(() => {
    refreshRootSessions()
  }, [refreshRootSessions])

  useEffect(() => {
    refreshFolders()
  }, [refreshFolders])

  // Server -> client notifications over WebSocket (CTR-0110, PRP-0077). The
  // Auto Session Title background task pushes a `session_title` event when it
  // finalizes a title, so the sidebar updates in real time without a refetch
  // (UDR-0053 D11, amended). Bounded reconnect: stops after a few failures so a
  // deployment where the WS cannot authenticate (API_KEY-only LAN) does not
  // reconnect forever -- titles still appear on the next list refresh / reload.
  useEffect(() => {
    let socket: WebSocket | null = null
    let closed = false
    let attempts = 0
    let timer: number | undefined

    const connect = () => {
      if (closed) return
      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
      socket = new WebSocket(`${proto}://${window.location.host}/ws/notifications`)
      socket.onopen = () => {
        attempts = 0
        // Primary path is live (UDR-0053 D16): the fallback poll stays off.
        setWsConnected(true)
      }
      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data) as { type?: string; thread_id?: string; title?: string }
          if (msg.type === 'session_title' && typeof msg.thread_id === 'string') {
            setSessions((prev) =>
              prev.map((s) =>
                s.thread_id === msg.thread_id
                  ? { ...s, title: typeof msg.title === 'string' ? msg.title : s.title, auto_title_pending: false }
                  : s,
              ),
            )
          }
        } catch {
          // ignore malformed frames
        }
      }
      socket.onerror = () => {
        socket?.close()
      }
      socket.onclose = () => {
        // The push channel is down (UDR-0053 D16): re-enable the fallback poll.
        setWsConnected(false)
        if (closed || attempts >= 5) return
        attempts += 1
        timer = window.setTimeout(connect, Math.min(1000 * attempts, 5000))
      }
    }

    connect()
    return () => {
      closed = true
      setWsConnected(false)
      if (timer) window.clearTimeout(timer)
      socket?.close()
    }
  }, [])

  // Self-healing fallback for the Auto Session Title spinner (PRP-0077,
  // CTR-0109, UDR-0053 D16). The CTR-0110 WebSocket push is the SOLE primary,
  // real-time path; when it is connected the `session_title` event clears the
  // pending row directly, so we do NOT poll. Only when the socket is NOT
  // connected (e.g. an API_KEY-only LAN deployment where the WS cannot
  // authenticate, or a dev proxy gap) would a pending row otherwise spin
  // forever -- so poll the list once every few seconds. The backend clears
  // `auto_title_pending` on finalize (always, even on failure), so this
  // terminates as soon as the title resolves and never loops indefinitely. When
  // the socket reconnects, `wsConnected` flips and this effect tears down the
  // timer, returning steady-state polling to zero.
  useEffect(() => {
    if (wsConnected) return
    if (!sessions.some((s) => s.auto_title_pending)) return
    const t = window.setTimeout(() => {
      refreshSessions()
    }, 4000)
    return () => window.clearTimeout(t)
  }, [wsConnected, sessions, refreshSessions])

  // Load initial messages when URL has ?session= parameter (page load only).
  // switchSession already loads data before navigating, so skip the re-fetch.
  // A load that fails for any reason other than 404 is reported, never rendered as an
  // empty chat (PRP-0174, UDR-0156 D8).
  useEffect(() => {
    if (!sessionParam) return
    if (switchedRef.current) {
      switchedRef.current = false
      return
    }
    let cancelled = false
    const controller = new AbortController()
    if (sessionParam === initialLinkRef.current) linkAbortRef.current = controller
    async function load(id: string) {
      const result = await fetchSessionMessages(id, controller.signal)
      if (cancelled) return
      if (result.status === 'ok') {
        setLoadFailedThreadId(null)
        setInitialMessages(result.messages)
        setInitialVersionPoints(result.versionPoints)
        setOpenFolder({ threadId: id, folderId: result.folderId, pending: false })
        setOpenHarnessProject({ threadId: id, project: result.harnessProject })
      } else if (result.status === 'failed') {
        setLoadFailedThreadId(id)
      }
      // The link's own load ended (loaded, failed or not found): leave the loading view.
      if (id === initialLinkRef.current) {
        initialLinkRef.current = null
        linkAbortRef.current = null
        setOpeningLink(false)
      }
    }
    load(sessionParam)
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [sessionParam])

  /** Retry loading the chat that could not be loaded (UDR-0156 D8). */
  const retryLoadSession = useCallback(async () => {
    const id = loadFailedThreadId
    if (!id) return
    setIsSwitching(true)
    const result = await fetchSessionMessages(id)
    if (result.status === 'ok') {
      setInitialMessages(result.messages)
      setInitialVersionPoints(result.versionPoints)
      setLoadFailedThreadId(null)
      setOpenFolder({ threadId: id, folderId: result.folderId, pending: false })
      setOpenHarnessProject({ threadId: id, project: result.harnessProject })
    } else if (result.status === 'not_found') {
      setInitialMessages([])
      setInitialVersionPoints([])
      setLoadFailedThreadId(null)
    }
    setIsSwitching(false)
  }, [loadFailedThreadId])

  const registerAbort = useCallback((abortFn: () => void) => {
    abortRef.current = abortFn
  }, [])

  /**
   * Start a new chat. With `folderId` ("New chat in folder", PRP-0196) nothing is written
   * yet (UDR-0178 D7): the folder is held as pending and sent on the first send, and the
   * folder cue shows on the still-empty chat.
   */
  const createSession = useCallback(
    (folderId?: string | null) => {
      abortRef.current?.()
      // A new chat ends a still-loading link (PRP-0259).
      linkAbortRef.current?.abort()
      linkAbortRef.current = null
      initialLinkRef.current = null
      setOpeningLink(false)
      const newId = crypto.randomUUID()
      setLoadFailedThreadId(null)
      setInitialMessages([])
      setInitialVersionPoints([])
      setThreadId(newId)
      setOpenFolder(folderId ? { threadId: newId, folderId, pending: true } : null)
      navigate('/chat', { replace: true })
      if (shouldAutoCloseSidebar()) setSidebarOpen(false)
    },
    [navigate],
  )

  /**
   * Cancel while a chat opened by its link is loading (PRP-0259, UDR-0240 D7): the fetch and
   * its retry are aborted, a late response is ignored, and a new chat starts (operator Q1).
   */
  const cancelLinkLoad = useCallback(() => {
    createSession()
  }, [createSession])

  /**
   * The init call created the record (PRP-0196). `folderId` is the folder the server
   * actually stored -- null when the chosen folder was deleted meanwhile (UDR-0178 D6).
   * The folder becomes a loaded scope so the refresh that follows fetches the new row.
   */
  const confirmSessionFolder = useCallback((createdThreadId: string, folderId: string | null) => {
    if (folderId) loadedFolderIdsRef.current.add(folderId)
    setOpenFolder((prev) =>
      prev && prev.threadId === createdThreadId ? { threadId: createdThreadId, folderId, pending: false } : prev,
    )
  }, [])

  /** Drop a pending folder that was never sent (UDR-0178 D7: e.g. entering Temporary Chat). */
  const clearPendingFolder = useCallback(() => {
    setOpenFolder((prev) => (prev?.pending ? null : prev))
  }, [])

  const switchSession = useCallback(
    async (targetThreadId: string) => {
      if (targetThreadId === threadId) {
        if (shouldAutoCloseSidebar()) setSidebarOpen(false)
        return
      }

      abortRef.current?.()
      // Opening another chat ends a still-loading link (PRP-0259).
      linkAbortRef.current?.abort()
      linkAbortRef.current = null
      initialLinkRef.current = null
      setOpeningLink(false)
      setIsSwitching(true)

      const result = await fetchSessionMessages(targetThreadId)
      setInitialMessages(result.status === 'ok' ? result.messages : [])
      setInitialVersionPoints(result.status === 'ok' ? result.versionPoints : [])
      setLoadFailedThreadId(result.status === 'failed' ? targetThreadId : null)
      setOpenFolder(
        result.status === 'ok' ? { threadId: targetThreadId, folderId: result.folderId, pending: false } : null,
      )
      setOpenHarnessProject(
        result.status === 'ok' ? { threadId: targetThreadId, project: result.harnessProject } : null,
      )

      setThreadId(targetThreadId)
      switchedRef.current = true
      navigate(`/chat?session=${targetThreadId}`, { replace: true })
      setIsSwitching(false)
      if (shouldAutoCloseSidebar()) setSidebarOpen(false)
    },
    [threadId, navigate],
  )

  const deleteSession = useCallback(
    async (targetThreadId: string) => {
      try {
        const res = await fetch(`/api/sessions/${targetThreadId}`, { method: 'DELETE' })
        if (res.ok) {
          const deleted = sessions.find((s) => s.thread_id === targetThreadId)
          setSessions((prev) => prev.filter((s) => s.thread_id !== targetThreadId))
          if (targetThreadId === threadId) {
            createSession()
          }
          // The folder's chat count is server-derived (UDR-0156 D7).
          if (deleted?.folder_id) void refreshFolders()
        }
      } catch {
        // ignore
      }
    },
    [threadId, createSession, sessions, refreshFolders],
  )

  const forkSession = useCallback(
    async (sourceThreadId: string, upToIndex: number): Promise<string | null> => {
      try {
        const res = await fetch(`/api/sessions/${sourceThreadId}/fork`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ up_to_index: upToIndex }),
        })
        if (!res.ok) {
          // Surface the failure instead of swallowing it so a branch click
          // never silently does nothing (CTR-0015 fork; v0.68.2).
          console.error(`Branch failed: POST /api/sessions/${sourceThreadId}/fork returned ${res.status}`)
          return null
        }
        const data = (await res.json()) as { new_thread_id: string; folder_id?: string | null }
        const newThreadId = data.new_thread_id
        // A branch of a foldered chat lands in the same folder (PRP-0174, UDR-0156 D7):
        // mark that folder as a loaded scope so the refresh below fetches its new row.
        if (data.folder_id) loadedFolderIdsRef.current.add(data.folder_id)
        await switchSession(newThreadId)
        await refreshSessions()
        return newThreadId
      } catch (err) {
        console.error('Branch failed:', err)
        return null
      }
    },
    [switchSession, refreshSessions],
  )

  const renameSession = useCallback(async (targetThreadId: string, title: string) => {
    try {
      const res = await fetch(`/api/sessions/${targetThreadId}/rename`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      })
      if (res.ok) {
        const data = await res.json()
        setSessions((prev) =>
          prev.map((s) => (s.thread_id === targetThreadId ? { ...s, title: data.title as string } : s)),
        )
      }
    } catch {
      // ignore
    }
  }, [])

  // Explicit title regeneration (CTR-0015 / CTR-0109 v2, PRP-0143 / UDR-0124).
  // ONE endpoint serves both title modes and the SPA deliberately does not read
  // `session_title_mode` to decide anything (D6) -- the response's `status`
  // discriminates:
  //   applied   -> truncate mode computed it inline; patch the row now.
  //   pending   -> llm mode dispatched the background task; raise the EXISTING
  //                `auto_title_pending` spinner and let the CTR-0110
  //                `session_title` listener above resolve it. No new WS handling.
  //   unchanged -> nothing was scheduled (a regeneration for this thread is
  //                already in flight). Deliberately NOT a spinner: raising one
  //                here is exactly the stuck-spinner failure UDR-0124 D7 exists
  //                to prevent.
  const regenerateTitle = useCallback(async (targetThreadId: string) => {
    try {
      const res = await fetch(`/api/sessions/${targetThreadId}/title/regenerate`, { method: 'POST' })
      if (!res.ok) return
      const data = (await res.json()) as { status?: string; title?: string }
      if (data.status === 'applied' && typeof data.title === 'string') {
        const nextTitle = data.title
        setSessions((prev) =>
          prev.map((s) => (s.thread_id === targetThreadId ? { ...s, title: nextTitle, auto_title_pending: false } : s)),
        )
      } else if (data.status === 'pending') {
        setSessions((prev) =>
          prev.map((s) => (s.thread_id === targetThreadId ? { ...s, auto_title_pending: true } : s)),
        )
      }
    } catch {
      // ignore -- the current title stays, exactly as on a failed generation
    }
  }, [])

  // Archive (CTR-0015 / CTR-0016 v6, v0.117.4). Surfaces the server's reason
  // instead of swallowing it: the archive directory follows SESSIONS_DIR, so a
  // deployment whose session store is read-only or unmounted fails here for a
  // reason the operator can fix -- but the UI used to do nothing at all, leaving
  // an unexplained 500 in the browser console as the only symptom.
  const archiveSession = useCallback(
    async (targetThreadId: string): Promise<SessionActionResult> => {
      try {
        const res = await fetch(`/api/sessions/${targetThreadId}/archive`, { method: 'POST' })
        if (!res.ok) {
          let error = `Archive failed (HTTP ${res.status}).`
          try {
            const body = (await res.json()) as { detail?: unknown }
            if (typeof body?.detail === 'string' && body.detail) error = body.detail
          } catch {
            // non-JSON error body -> keep the generic message
          }
          return { ok: false, error }
        }
        setSessions((prev) => prev.filter((s) => s.thread_id !== targetThreadId))
        if (targetThreadId === threadId) {
          createSession()
        }
        return { ok: true }
      } catch {
        return { ok: false, error: 'Archive failed (network error).' }
      }
    },
    [threadId, createSession],
  )

  const pinSession = useCallback(async (targetThreadId: string, pinned: boolean) => {
    try {
      const res = await fetch(`/api/sessions/${targetThreadId}/pin`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned }),
      })
      if (res.ok) {
        const data = await res.json()
        setSessions((prev) =>
          prev.map((s) =>
            s.thread_id === targetThreadId ? { ...s, pinned_at: (data.pinned_at as string | null) ?? null } : s,
          ),
        )
      }
    } catch {
      // ignore
    }
  }, [])

  const createFolder = useCallback(
    async (name: string, color: FolderColor = DEFAULT_FOLDER_COLOR) => {
      const trimmed = name.trim()
      if (!trimmed) return false

      const tempFolderId = `temp-${crypto.randomUUID()}`
      const now = new Date().toISOString()
      const optimisticFolder: SessionFolder = {
        id: tempFolderId,
        name: trimmed,
        color,
        // New folders append to the end of the order; the server assigns the
        // authoritative value and the refresh/replace below reconciles it.
        order: Number.MAX_SAFE_INTEGER,
        created_at: now,
        updated_at: now,
        // A folder is empty the instant it is created; the refresh below replaces this
        // record with the server's, which recomputes the count.
        session_count: 0,
      }

      setIsCreatingFolder(true)
      setFolders((prev) => [...prev, optimisticFolder])

      try {
        const res = await fetch('/api/sessions/folders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: trimmed, color }),
        })
        if (!res.ok) throw new Error('Failed to create folder')

        const payload = await res.json()
        const folder = normalizeFolder(payload) ?? normalizeFolder((payload as { folder?: unknown }).folder)
        if (folder) {
          setFolders((prev) => prev.map((item) => (item.id === tempFolderId ? folder : item)))
        } else {
          await refreshFolders()
        }
        return true
      } catch {
        setFolders((prev) => prev.filter((folder) => folder.id !== tempFolderId))
        return false
      } finally {
        setIsCreatingFolder(false)
      }
    },
    [refreshFolders],
  )

  /**
   * Rename a folder (CTR-0015 v1.12 -- the backend PATCH already accepted `name`;
   * only the UI was missing). Optimistic with rollback, mirroring
   * updateFolderColor: the sidebar shows the new name immediately and reverts if
   * the server rejects it, so a failed rename never leaves a name on screen that
   * is not the stored one.
   */
  const renameFolder = useCallback(
    async (folderId: string, name: string) => {
      const trimmed = name.trim()
      if (!trimmed) return false
      const previousFolders = folders
      setUpdatingFolderId(folderId)
      setFolders((prev) => prev.map((folder) => (folder.id === folderId ? { ...folder, name: trimmed } : folder)))

      try {
        const res = await fetch(`/api/sessions/folders/${folderId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: trimmed }),
        })
        if (!res.ok) throw new Error('Failed to rename folder')

        const payload = await res.json()
        setFolders((prev) =>
          prev.map((item) => {
            if (item.id !== folderId) return item
            return mergeFolderResponse(payload, item) ?? item
          }),
        )
        return true
      } catch {
        setFolders(previousFolders)
        return false
      } finally {
        setUpdatingFolderId(null)
      }
    },
    [folders],
  )

  const updateFolderColor = useCallback(
    async (folderId: string, color: FolderColor) => {
      const previousFolders = folders
      setUpdatingFolderId(folderId)
      setFolders((prev) => prev.map((folder) => (folder.id === folderId ? { ...folder, color } : folder)))

      try {
        const res = await fetch(`/api/sessions/folders/${folderId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ color }),
        })
        if (!res.ok) throw new Error('Failed to update folder color')

        const payload = await res.json()
        setFolders((prev) =>
          prev.map((item) => {
            if (item.id !== folderId) return item
            return mergeFolderResponse(payload, item) ?? item
          }),
        )
        return true
      } catch {
        setFolders(previousFolders)
        return false
      } finally {
        setUpdatingFolderId(null)
      }
    },
    [folders],
  )

  const reorderFolders = useCallback(
    async (orderedIds: string[]) => {
      const previousFolders = folders
      // Optimistically reflect the new order locally.
      const byId = new Map(previousFolders.map((folder) => [folder.id, folder]))
      const reordered = orderedIds
        .map((id) => byId.get(id))
        .filter((folder): folder is SessionFolder => folder !== undefined)
        .map((folder, index) => ({ ...folder, order: index }))
      setFolders(reordered)

      try {
        const res = await fetch('/api/sessions/folders/order', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folder_ids: orderedIds }),
        })
        if (!res.ok) throw new Error('Failed to reorder folders')

        const payload: unknown[] = await res.json()
        setFolders((prev) => {
          const known = new Map(prev.map((folder) => [folder.id, folder]))
          return payload
            .map((raw) => mergeFolderResponse(raw, known.get(normalizeFolder(raw)?.id ?? '')))
            .filter((folder): folder is SessionFolder => folder !== null)
        })
        return true
      } catch {
        setFolders(previousFolders)
        return false
      }
    },
    [folders],
  )

  const deleteFolder = useCallback(
    async (folderId: string) => {
      const previousFolders = folders
      const previousSessions = sessions

      setDeletingFolderId(folderId)
      setFolders((prev) => prev.filter((folder) => folder.id !== folderId))
      setSessions((prev) =>
        prev.map((session) => (session.folder_id === folderId ? { ...session, folder_id: null } : session)),
      )

      try {
        const res = await fetch(`/api/sessions/folders/${folderId}`, { method: 'DELETE' })
        if (!res.ok) throw new Error('Failed to delete folder')
        // The server cleared folder_id on the folder's chats, the open one included.
        setOpenFolder((prev) => (prev && prev.folderId === folderId ? { ...prev, folderId: null } : prev))

        await Promise.all([refreshFolders(), refreshSessions()])
        return true
      } catch {
        setFolders(previousFolders)
        setSessions(previousSessions)
        return false
      } finally {
        setDeletingFolderId(null)
      }
    },
    [folders, refreshFolders, refreshSessions, sessions],
  )

  const moveSessionToFolder = useCallback(
    async (targetThreadId: string, folderId: string | null) => {
      const previousSessions = sessions

      setMovingSessionId(targetThreadId)
      setSessions((prev) =>
        prev.map((session) => (session.thread_id === targetThreadId ? { ...session, folder_id: folderId } : session)),
      )

      try {
        const res = await fetch(`/api/sessions/${targetThreadId}/folder`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folder_id: folderId }),
        })
        if (!res.ok) throw new Error('Failed to move session')
        setOpenFolder((prev) =>
          prev && prev.threadId === targetThreadId ? { ...prev, folderId, pending: false } : prev,
        )

        await Promise.all([refreshFolders(), refreshSessions()])
        return true
      } catch {
        setSessions(previousSessions)
        return false
      } finally {
        setMovingSessionId(null)
      }
    },
    [refreshFolders, refreshSessions, sessions],
  )

  // Session Export (PRP-0084, CTR-0015 v1.15 / CTR-0016 v4). Downloads the chat
  // as a self-contained ZIP bundle (session JSON + its uploads). Read-only GET.
  // PRP-0259 (UDR-0240 D4/D5): a page-level status with progress (Content-Length) and Cancel;
  // one export at a time; a failure is shown with its reason, never swallowed.
  const exportSession = useCallback(
    async (targetThreadId: string) => {
      if (exportAbortRef.current) return
      const controller = new AbortController()
      exportAbortRef.current = controller
      const title = sessions.find((s) => s.thread_id === targetThreadId)?.title || 'this chat'
      setExportState({ threadId: targetThreadId, title, progress: null, error: null })
      const fail = (error: string) => setExportState((s) => (s ? { ...s, progress: null, error } : s))
      try {
        const res = await fetch(`/api/sessions/${targetThreadId}/export`, { signal: controller.signal })
        if (!res.ok) {
          fail(await exportFailureReason(res))
          return
        }
        const total = Number(res.headers.get('Content-Length')) || 0
        const chunks: BlobPart[] = []
        if (res.body) {
          const reader = res.body.getReader()
          let received = 0
          let shown = -1
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            chunks.push(value as BlobPart)
            received += value.byteLength
            if (total > 0) {
              const percent = Math.min(100, Math.floor((received * 100) / total))
              if (percent !== shown) {
                shown = percent
                setExportState((s) => (s ? { ...s, progress: percent } : s))
              }
            }
          }
        } else {
          chunks.push(await res.blob())
        }
        const blob = new Blob(chunks, { type: 'application/zip' })
        const disposition = res.headers.get('Content-Disposition') ?? ''
        const match = disposition.match(/filename="?([^"]+)"?/)
        const filename = match ? match[1] : `chatwalaau-chat-${targetThreadId}.zip`
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = filename
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
        URL.revokeObjectURL(url)
        setExportState(null)
      } catch (err) {
        if (controller.signal.aborted) setExportState(null)
        else fail(err instanceof Error && err.message ? err.message : 'Network error')
      } finally {
        exportAbortRef.current = null
      }
    },
    [sessions],
  )

  /** Stop the running export: the download is aborted and nothing is saved (UDR-0240 D5). */
  const cancelExport = useCallback(() => {
    exportAbortRef.current?.abort()
  }, [])

  const dismissExportError = useCallback(() => setExportState(null), [])

  // Session Import (PRP-0084, CTR-0015 v1.15 / CTR-0016 v4). Uploads a ZIP
  // bundle; the server validates it and creates a NEW session. On success the
  // list refreshes and we switch to the imported chat.
  const importSession = useCallback(
    async (file: File): Promise<ImportResult> => {
      setIsImporting(true)
      try {
        const form = new FormData()
        form.append('file', file)
        const res = await fetch('/api/sessions/import', { method: 'POST', body: form })
        if (!res.ok) {
          // Surface the server's reason (CTR-0016 v5); previously swallowed.
          let error = `Import failed (HTTP ${res.status}).`
          try {
            const body = (await res.json()) as { detail?: unknown }
            if (typeof body?.detail === 'string' && body.detail) error = body.detail
          } catch {
            // non-JSON error body -> keep the generic message
          }
          return { ok: false, error }
        }
        const summary = (await res.json()) as SessionSummary
        await refreshSessions()
        if (summary && typeof summary.thread_id === 'string') {
          await switchSession(summary.thread_id)
        }
        return { ok: true, warnings: Array.isArray(summary?.warnings) ? summary.warnings : [] }
      } catch {
        return { ok: false, error: 'Import failed (network error).' }
      } finally {
        setIsImporting(false)
      }
    },
    [refreshSessions, switchSession],
  )

  return {
    threadId,
    sessions,
    folders,
    initialMessages,
    initialVersionPoints,
    isSwitching,
    openingLink,
    cancelLinkLoad,
    exportState,
    cancelExport,
    dismissExportError,
    /** The open chat's history could not be loaded (UDR-0156 D8). */
    loadFailed: loadFailedThreadId !== null && loadFailedThreadId === threadId,
    retryLoadSession,
    sidebarOpen,
    setSidebarOpen,
    isCreatingFolder,
    deletingFolderId,
    updatingFolderId,
    movingSessionId,
    isImporting,
    createSession,
    /** The open chat's folder id (PRP-0196, UDR-0178 D1), or null. */
    currentFolderId: openFolder && openFolder.threadId === threadId ? openFolder.folderId : null,
    /** The open chat has a stored record (its history loaded, or its folder chat was created), PRP-0272 D1. */
    currentChatStored: openFolder !== null && openFolder.threadId === threadId && !openFolder.pending,
    // PRP-0244: the stored harness project folder of the open chat (null: never chosen).
    currentHarnessProject:
      openHarnessProject && openHarnessProject.threadId === threadId ? openHarnessProject.project : null,
    /** The folder a not-yet-created chat will start in (UDR-0178 D7), or null. */
    pendingFolderId: openFolder && openFolder.threadId === threadId && openFolder.pending ? openFolder.folderId : null,
    confirmSessionFolder,
    clearPendingFolder,
    exportSession,
    importSession,
    createFolder,
    switchSession,
    deleteSession,
    deleteFolder,
    renameFolder,
    updateFolderColor,
    reorderFolders,
    forkSession,
    moveSessionToFolder,
    renameSession,
    regenerateTitle,
    archiveSession,
    pinSession,
    refreshSessions,
    refreshFolders,
    registerAbort,
    // Session list pagination (PRP-0112 Part 4, CTR-0016 v6).
    loadMoreSessions,
    loadFolderSessions,
    isLoadingMoreSessions,
    /** More root chats exist on the server than are currently loaded. */
    hasMoreSessions: sessions.filter((s) => !s.folder_id).length < rootTotal,
  }
}
