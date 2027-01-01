import {
  AlertTriangle,
  AppWindow,
  AudioLines,
  Bot,
  Check,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileText as FileTextIcon,
  GitBranch,
  GlobeLock,
  Languages,
  LayoutDashboard,
  Loader2,
  Pencil,
  RefreshCw,
  Square,
  ThumbsUp,
  Trash2,
  User,
  Volume2,
} from 'lucide-react'
import { type KeyboardEvent, memo, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { AnswerPager, TRANSLATE_FROM_ORIGINAL, TranslateDialog, TranslateHint } from '@/components/AnswerTranslation'
import { AuthedImage } from '@/components/AuthedImage'
import { DecisionResults } from '@/components/DecisionResults'
import { DiscussionSpeakerTag, speakerColor } from '@/components/DiscussionParts'
import { HarnessProgressPanel } from '@/components/HarnessProgressPanel'
import { ImageGenerationResults } from '@/components/ImageGenerationResult'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { HeadingFoldContext, useHeadingFold } from '@/components/markdown/HeadingFold'
import { MIN_FOLD_HEADINGS } from '@/components/markdown/rehypeHeadingSections'
import { ReasoningIndicator, ThinkingBlock } from '@/components/ReasoningIndicator'
import { TokenUsageDialog } from '@/components/TokenUsageDialog'
import { ToolCallBlock, ToolCallIndicator } from '@/components/ToolCallIndicator'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { WeatherToolResults } from '@/components/WeatherCard'
import { WorkflowProgressPanel, type WorkflowRunState } from '@/components/WorkflowProgressPanel'
import { type UpdateTranslations, useAnswerTranslation } from '@/hooks/useAnswerTranslation'
import { usePrivacyScreen } from '@/hooks/usePrivacyScreen'
import { lazyWithReload } from '@/lib/lazy-with-reload'
import { useChatSurfaceTier } from '@/lib/narrowSurface'
import { type Language, languageKey, textDirection } from '@/lib/translation'
import { openUploadFullSize } from '@/lib/uploads'
import { splitUserFences, tidyTextSegment } from '@/lib/userFences'
import { cn } from '@/lib/utils'
import { OpenUIInteractiveContext, OpenUIMessageContext, OpenUIStreamingContext } from '@/openui/interaction'
import type { ChatMessage } from '@/types/chat'

// MCP App Views load the MCP Apps SDK only when a View is shown (CTR-0068 v2, PRP-0240).
const McpAppView = lazyWithReload(() => import('@/components/mcp-apps/McpAppView'))

/**
 * Wrap a structured (JSON) answer in a ```json code fence so MarkdownRenderer
 * renders it through CodeBlock (CTR-0012 v11, PRP-0082). Strips a fence the model
 * may already have emitted to avoid double-fencing. Pretty-prints when the content
 * is complete, valid JSON; otherwise (streaming / truncated) shows it verbatim.
 */
function toJsonCodeFence(content: string): string {
  let body = content.trim()
  if (body.startsWith('```')) {
    body = body
      .replace(/^```[a-zA-Z]*\n?/, '')
      .replace(/```$/, '')
      .trim()
  }
  try {
    body = JSON.stringify(JSON.parse(body), null, 2)
  } catch {
    // streaming / truncated / non-conforming: render the raw text as-is
  }
  return `\`\`\`json\n${body}\n\`\`\``
}

interface TTSControls {
  play: (text: string, messageId: string) => Promise<void>
  stop: () => void
  download: (text: string, messageId: string, filename: string) => Promise<void>
  ttsState: 'idle' | 'loading' | 'playing'
  downloadState: 'idle' | 'downloading'
  playingMessageId: string | null
  downloadingMessageId: string | null
}

interface ChatMessageItemProps {
  message: ChatMessage
  messageIndex?: number
  isLoading?: boolean
  tts?: TTSControls
  /** Saving an edited question makes a new version of the conversation and runs it (CTR-0018 v6, PRP-0282). */
  onEditUser?: (messageId: string, newContent: string) => void
  /** Re-send a user turn whose send failed before committing (CTR-0004 v2, PRP-0110). */
  onRetryTurn?: (messageId: string) => void
  /** Re-send a turn whose reply was lost after committing (CTR-0004, PRP-0231, UDR-0214 D4). */
  onRetryLostTurn?: (messageId: string, opts?: { withoutWebSearch?: boolean }) => void
  onEditAssistant?: (messageId: string, newContent: string) => void
  onRegenerateAssistant?: (messageId: string) => void
  onDelete?: (messageId: string) => void
  // PRP-0074: takes the row index so ChatPanel can pass a referentially
  // stable callback (no per-row inline closure) and keep React.memo effective.
  onBranch?: (messageIndex: number) => void
  onSaveAsTemplate?: (content: string) => void
  onMaskEdit?: (imageUrl: string) => void
  /** Re-edit a sent paint image in the Paint editor (CTR-0160/CTR-0161, PRP-0099). */
  onPaintEdit?: (imageUrl: string) => void
  /** Available models for regenerate-with-model dropdown (CTR-0071) */
  /** Regenerate with a specific model (CTR-0071) */
  /**
   * Agent Memory curation (CTR-0165, PRP-0100). When set, a thumbs-up "remember
   * this turn" action is shown on both the user and assistant message. Toggling
   * either curates the SAME turn (ChatPanel resolves the pair + turn_key).
   */
  onToggleMemoryLike?: (messageIndex: number) => void
  /** Curation status for this message's turn; undefined = not liked. */
  memoryLikeStatus?: 'pending' | 'curated' | 'failed'
  /**
   * Live declarative workflow run state (CTR-0185, v0.115.1). Passed to the LAST
   * assistant message while a workflow is the run-target so its node progress +
   * completion render INSIDE the message (the standalone panel was removed). On reload
   * this is absent and the persisted `message.workflowCompleted` marker is used instead.
   */
  workflowRun?: WorkflowRunState
  /** Opens the detached run canvas for this run (CTR-0187, PRP-0123). */
  onOpenWorkflowCanvas?: () => void
  /** The chat whose answers can be translated (CTR-0296, PRP-0274); absent = no Translate. */
  translateThreadId?: string
  onTranslations?: UpdateTranslations
  /** This message's turn is out of context (PRP-0283, CTR-0018 v7): drawn dimmed, its question badged. */
  outOfContext?: boolean
  /** Put this message's turn -- its question and answer -- out of the context or back in; absent = not offered. */
  onSetContext?: (messageId: string, excluded: boolean) => void
  /** The context action is shown but cannot be used now (a reply streams, a save is retried, a discussion runs). */
  contextDisabled?: boolean
  /**
   * The buttons and forms of an OpenUI visual answer can be used (PRP-0292, UDR-0272 D3): set by ChatPanel only for
   * the chat's last message when it is an assistant message and the chat is idle.
   */
  openuiInteractive?: boolean
  /** This message is the answer being streamed (PRP-0295, UDR-0275 D1): OpenUI visuals render it as streaming. */
  openuiStreaming?: boolean
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)

  const handleCopy = useCallback(async () => {
    await navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }, [text])

  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-6 w-6 text-muted-foreground hover:text-foreground"
      onClick={handleCopy}
      title={copied ? 'Copied' : 'Copy message'}
      aria-label="Copy message">
      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
    </Button>
  )
}

// Agent Memory "remember this turn" like (CTR-0165, PRP-0100). Placed in the
// message tool-icon row on both the user and assistant message; toggling either
// curates the same turn. Empty thumbs-up = not liked; filled = liked/curated;
// spinner = the background reconcile pass is running; amber = the pass failed.
function MemoryLikeButton({
  messageIndex,
  status,
  onToggle,
}: {
  messageIndex: number
  status?: 'pending' | 'curated' | 'failed'
  onToggle: (messageIndex: number) => void
}) {
  const liked = status !== undefined
  const label =
    status === 'pending'
      ? 'Saving to agent memory...'
      : status === 'failed'
        ? 'Memory update failed - click to retry'
        : liked
          ? 'Remembered - click to remove'
          : 'Remember this turn in agent memory'
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn(
        'h-6 w-6',
        status === 'failed'
          ? 'text-amber-600/80 hover:text-amber-600 dark:text-amber-500/80'
          : liked
            ? 'text-primary hover:text-primary'
            : 'text-muted-foreground hover:text-foreground',
      )}
      onClick={() => onToggle(messageIndex)}
      title={label}
      aria-label={label}
      aria-pressed={liked}>
      {status === 'pending' ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : (
        <ThumbsUp className={cn('h-3 w-3', liked && status !== 'failed' && 'fill-current')} />
      )}
    </Button>
  )
}

/**
 * The Live marker (CTR-0228 / CTR-0227, PRP-0188): says a message came from a Live
 * voice conversation, whether it was talked over, whether it is still being spoken
 * (a provisional caption), and whether a delegated run failed. Always visible -- not
 * hover-revealed -- because it changes how the text should be read.
 */
function LiveBadge({ message }: { message: ChatMessage }) {
  const live = message.live
  if (message.source !== 'live' || !live) return null
  const parts: string[] = []
  if (live.kind === 'delegation') parts.push('agent answer')
  if (live.kind === 'typed') parts.push('typed')
  if (live.provisional) parts.push('speaking...')
  if (live.interrupted) parts.push('(interrupted)')
  if (live.cancelled) parts.push('cancelled')
  else if (live.failed) parts.push('did not complete')
  return (
    <div className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground">
      <span
        className="inline-flex items-center gap-1 rounded-full border border-cyan-500/60 px-1.5 py-px text-cyan-600 dark:text-cyan-400"
        title={
          live.kind === 'delegation'
            ? 'The full answer of an agent run started from a Live conversation'
            : 'Transcribed from a Live conversation; transcripts can contain recognition errors'
        }>
        <AudioLines className="h-3 w-3" />
        Live
      </span>
      {parts.length > 0 && <span className={cn(live.failed && 'text-red-500')}>{parts.join(' ')}</span>}
    </div>
  )
}

function TTSPlayButton({ message, tts }: { message: ChatMessage; tts: TTSControls }) {
  const isThisPlaying = tts.playingMessageId === message.id && tts.ttsState === 'playing'
  const isThisLoading = tts.playingMessageId === message.id && tts.ttsState === 'loading'
  const [hovered, setHovered] = useState(false)

  const handleClick = useCallback(() => {
    if (isThisPlaying) {
      tts.stop()
    } else {
      tts.play(message.content, message.id)
    }
  }, [isThisPlaying, tts, message.content, message.id])

  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-6 w-6 text-muted-foreground hover:text-foreground"
      onClick={handleClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      title={isThisPlaying ? 'Stop playback' : 'Play message'}
      aria-label={isThisPlaying ? 'Stop playback' : 'Play message'}>
      {isThisLoading ? (
        <Loader2 className="h-3 w-3 animate-spin" />
      ) : isThisPlaying && hovered ? (
        <Square className="h-3 w-3" />
      ) : (
        <Volume2 className="h-3 w-3" />
      )}
    </Button>
  )
}

function TTSDownloadButton({
  message,
  messageIndex,
  tts,
}: {
  message: ChatMessage
  messageIndex: number
  tts: TTSControls
}) {
  const isThisDownloading = tts.downloadingMessageId === message.id && tts.downloadState === 'downloading'

  const handleClick = useCallback(() => {
    tts.download(message.content, message.id, `message-${messageIndex}.mp3`)
  }, [tts, message.content, message.id, messageIndex])

  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-6 w-6 text-muted-foreground hover:text-foreground"
      onClick={handleClick}
      disabled={isThisDownloading}
      title="Download audio (MP3)"
      aria-label="Download audio">
      {isThisDownloading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
    </Button>
  )
}

// Long user-message collapse (PRP-0085, FEAT-0001 / UDR-0063 D2). A user message
// whose RENDERED height exceeds ~5 lines is clamped with a soft fade and a
// Show more / Show less toggle. The threshold is judged by rendered height (so a
// single wrapped long line collapses too), not by counting newlines. Collapse
// applies to user messages only; the expanded/collapsed state is ephemeral
// (not persisted). A ResizeObserver re-measures when the column width changes.
const USER_MSG_COLLAPSED_MAX_PX = 120 // ~5 lines at text-sm leading-relaxed

// Fenced code blocks in a sent message (PRP-0267, UDR-0248, CTR-0004 v15). Only a
// CLOSED fence is shown as quiet code, without its fence lines; every other piece
// of the text stays plain (the body is not Markdown, CTR-0012 v2: no
// MarkdownRenderer here). Display only: Copy, Edit and saving use the stored text.
// `plain` is set while Privacy Screen is on: the redacted body is shown exactly as
// before, with no fence parsing and no blank-line rule (UDR-0248 D5).
function UserMessageBody({ content, plain }: { content: string; plain: boolean }) {
  if (plain) return <>{content}</>
  const segments = splitUserFences(content)
  return (
    <>
      {segments.map((segment, index) => {
        if (segment.kind === 'code') {
          return (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and re-derived from content
              key={index}
              data-testid="user-code-block"
              className="relative my-1.5 rounded-md border border-border/60 bg-foreground/5 first:mt-0 last:mb-0">
              {segment.info && (
                <span
                  data-testid="user-code-label"
                  className="pointer-events-none absolute top-0.5 right-2 select-none font-sans text-[10px] text-muted-foreground/80">
                  {segment.info}
                </span>
              )}
              <pre
                className={cn(
                  'overflow-x-auto whitespace-pre px-2.5 pb-1.5 font-mono text-[0.85em] leading-snug',
                  // The label sits above the first line, so a long first line never runs under it.
                  segment.info ? 'pt-4' : 'pt-1.5',
                )}>
                <code>{segment.value}</code>
              </pre>
            </div>
          )
        }
        const value = tidyTextSegment(
          segment.value,
          segments[index + 1]?.kind === 'code',
          segments[index - 1]?.kind === 'code',
        )
        if (value === '' && segments.length > 1) return null
        // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and re-derived from content
        return <span key={index}>{value}</span>
      })}
    </>
  )
}

function CollapsibleUserText({ content, plain = false }: { content: string; plain?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)

  // content is intentionally a dependency so the effect re-measures after the message
  // re-renders with new content (content drives the rendered height we measure).
  // biome-ignore lint/correctness/useExhaustiveDependencies: see comment above
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setOverflowing(el.scrollHeight > USER_MSG_COLLAPSED_MAX_PX + 4)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [content])

  const collapsed = overflowing && !expanded

  return (
    <div>
      <div className="relative">
        <div
          ref={ref}
          className="overflow-hidden whitespace-pre-wrap"
          style={collapsed ? { maxHeight: USER_MSG_COLLAPSED_MAX_PX } : undefined}>
          <UserMessageBody content={content} plain={plain} />
        </div>
        {collapsed && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-background to-transparent" />
        )}
      </div>
      {overflowing && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 text-xs font-medium text-muted-foreground hover:text-foreground">
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  )
}

function ChatMessageItemImpl({
  message,
  messageIndex = 0,
  isLoading,
  tts,
  onEditUser,
  onRetryTurn,
  onRetryLostTurn,
  onEditAssistant,
  onRegenerateAssistant,
  onDelete,
  onBranch,
  onSaveAsTemplate,
  onMaskEdit,
  onPaintEdit,
  onToggleMemoryLike,
  memoryLikeStatus,
  workflowRun,
  onOpenWorkflowCanvas,
  translateThreadId,
  onTranslations,
  outOfContext = false,
  onSetContext,
  contextDisabled = false,
  openuiInteractive = false,
  openuiStreaming = false,
}: ChatMessageItemProps) {
  const isUser = message.role === 'user'
  const hasTextContent = message.content != null && message.content.trim().length > 0
  // A touch-primary device has no hover, so hover-revealed controls are always
  // visible there (PRP-0171, UDR-0153 D7). Entry gating arrives as absent callbacks.
  const { touchPrimary } = useChatSurfaceTier()
  // Privacy Screen (CTR-0190, PRP-0124). Redacts the USER side only: the body,
  // the attached filenames, and (via AuthedImage) the attachments themselves.
  // Assistant output stays legible on purpose -- redacting it would leave nothing
  // to show on a shared screen, which is the point of the feature (UDR-0107 D9).
  const { enabled: redacted, redact } = usePrivacyScreen()
  // Collapsible heading sections (CTR-0012 v1.12 / CTR-0018 v1.5, PRP-0197,
  // UDR-0179). A view state of this message only: never persisted, and Copy /
  // TTS / Edit keep using `message.content`. Only a non-structured assistant body
  // folds (D3); the state reaches the sections through context (D7).
  const fold = useHeadingFold()
  const foldHeadings = !isUser && !message.structured
  // Translated pages of this answer (CTR-0296, PRP-0274). Copy and TTS use the shown page; the
  // conversation always uses the original.
  const translation = useAnswerTranslation(translateThreadId, message, onTranslations)
  const translatedPage = !isUser && translation.index > 0 ? translation.page : null
  const shownText = translatedPage ? translatedPage.text : message.content
  const shownMessage = translatedPage
    ? { ...message, id: `${message.id}:${translatedPage.stored?.id ?? translatedPage.key}`, content: shownText }
    : message
  const canTranslate =
    !isUser &&
    Boolean(translateThreadId && onTranslations) &&
    !message.localId &&
    !message.structured &&
    !message.streamLost &&
    !message.modelRefusal &&
    !message.live?.provisional &&
    hasTextContent
  const [translateOpen, setTranslateOpen] = useState(false)
  // A translation is always made from the original, so it is asked for there only (UDR-0254 D8).
  const [translateHint, setTranslateHint] = useState(false)
  const shownPage = translation.page.key
  // biome-ignore lint/correctness/useExhaustiveDependencies: turning the page clears the hint
  useEffect(() => setTranslateHint(false), [shownPage])
  const handlePickLanguage = (language: Language) => {
    setTranslateOpen(false)
    const key = languageKey(language)
    if (translation.pages.some((p) => p.key === key)) translation.show(key)
    else void translation.start(language)
  }
  // Deleting a message does NOT delete its uploads -- the PNG and the editable
  // paint scene (CTR-0161) stay on disk. But the message is the ONLY route to
  // them: the re-edit affordance lives on it, so once it is gone the drawing is
  // unreachable from the app forever. Deleting the whole chat is a genuine
  // cascade delete of the files. Either way the user deserves to be told BEFORE
  // confirming, not after.
  const paintCount = (message.images ?? []).filter((img) =>
    (img.uri.split('/').pop() ?? '').startsWith('paint_'),
  ).length
  // Workflow run indicator (v0.115.1): the LIVE state during a run (prop), else the
  // persisted completion marker on reload. Rendered inside the message; the standalone
  // WorkflowProgressPanel above the composer was removed.
  const workflowState: WorkflowRunState | undefined =
    workflowRun && (workflowRun.active || workflowRun.completed || workflowRun.failed)
      ? workflowRun
      : message.workflowRun
        ? // v0.117.1: a reloaded chat rebuilds the SAME step list it showed live, from the
          // run persisted with the message -- not just a "complete (N steps)" line.
          {
            active: false,
            completed: message.workflowRun.status !== 'failed',
            failed: message.workflowRun.status === 'failed',
            ...(message.workflowRun.error ? { error: message.workflowRun.error } : {}),
            steps: message.workflowRun.steps,
            nodes: message.workflowRun.nodes.map((n, index) => ({
              node: n.node,
              label: n.label,
              status:
                n.status === 'completed'
                  ? ('done' as const)
                  : n.status === 'skipped'
                    ? ('skipped' as const)
                    : n.status === 'failed'
                      ? ('failed' as const)
                      : ('done' as const),
              index,
            })),
          }
        : message.workflowCompleted
          ? { active: false, completed: true, nodes: [], steps: message.workflowCompleted.steps }
          : undefined
  const isWaiting = !isUser && isLoading && !hasTextContent && !workflowState
  const [editing, setEditing] = useState(false)
  const [editValue, setEditValue] = useState('')
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  // Per-turn token detail (CTR-0030, PRP-0157). Opened from the in/out label.
  const [usageDetailOpen, setUsageDetailOpen] = useState(false)
  const editRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (editing) editRef.current?.focus()
  }, [editing])

  const handleStartEdit = useCallback(() => {
    setEditValue(message.content)
    setEditing(true)
  }, [message.content])

  const handleSubmitEdit = useCallback(() => {
    const trimmed = editValue.trim()
    if (!trimmed || trimmed === message.content) {
      setEditing(false)
      return
    }
    // PRP-0282 (UDR-0262 D2): nothing is removed -- the turns from this question on stay as a version.
    if (isUser && onEditUser) {
      onEditUser(message.id, trimmed)
    } else if (!isUser && onEditAssistant) {
      onEditAssistant(message.id, trimmed)
    }
    setEditing(false)
  }, [editValue, message.content, message.id, isUser, onEditUser, onEditAssistant])

  const handleEditKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      // Full-screen modal editor (PRP-0084, CTR-0018 v1.3): Enter inserts a
      // newline; Cmd/Ctrl+Enter submits. Skip while an IME composition is in
      // progress (CJK conversion).
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
        e.preventDefault()
        handleSubmitEdit()
      }
      if (e.key === 'Escape') {
        setEditing(false)
      }
    },
    [handleSubmitEdit],
  )

  const handleRegenerate = useCallback(() => {
    onRegenerateAssistant?.(message.id)
  }, [onRegenerateAssistant, message.id])

  // Message edit modal (PRP-0084, CTR-0018 v1.3, UDR-0062 D6). The editor is
  // relocated from a cramped inline textarea into an ~80% modal so long messages
  // are comfortable to edit. The edit DATA FLOW is unchanged: a user-message
  // edit truncates + re-requests; an assistant edit updates in place.
  // The `!(isUser && redacted)` term also covers the RACE: if the modal is already
  // open on a user message and Privacy Screen is switched on, the dialog closes
  // rather than keeping the plaintext textarea on a now-shared screen (UDR-0107 D6).
  const renderEditForm = () => (
    <Dialog open={editing && !(isUser && redacted)} onOpenChange={(open) => !open && setEditing(false)}>
      <DialogContent className="flex h-[80vh] w-[80vw] max-w-[80vw] flex-col gap-3 sm:max-w-[80vw]">
        <DialogHeader>
          <DialogTitle>{isUser ? 'Edit message' : 'Edit response'}</DialogTitle>
          <DialogDescription className="sr-only">
            Revise the message text. Saving a question makes a new version of the conversation from it, and the earlier
            version stays available; saving an answer updates it in place.
          </DialogDescription>
        </DialogHeader>
        <textarea
          ref={editRef}
          value={editValue}
          onChange={(e) => setEditValue(e.target.value)}
          onKeyDown={handleEditKeyDown}
          className="min-h-0 flex-1 resize-none rounded-lg border bg-background px-3 py-2 text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        />
        <DialogFooter>
          <span className="mr-auto self-center text-xs text-muted-foreground">
            Cmd/Ctrl+Enter to save, Esc to cancel
          </span>
          <Button variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
          <Button onClick={handleSubmitEdit}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )

  return (
    // CTR-0103: data attributes let the Message Navigator resolve user-turn
    // nodes for scrollspy and jump-to-turn.
    <div
      data-message-id={message.id}
      data-message-role={message.role}
      data-out-of-context={outOfContext ? 'true' : undefined}
      className={cn('group/msg flex gap-3 px-4 py-1', outOfContext && 'opacity-60')}>
      <Avatar className="mt-0.5 h-7 w-7 shrink-0">
        <AvatarFallback
          className={cn(
            isUser ? 'bg-primary text-primary-foreground' : 'bg-muted',
            // An AI Discussion speaker wears its colour and initial (CTR-0276, PRP-0232).
            !isUser &&
              message.discussion &&
              cn(speakerColor(message.discussion.color).soft, 'border', speakerColor(message.discussion.color).ring),
          )}>
          {!isUser && message.discussion ? (
            <span className={cn('text-[11px] font-semibold', speakerColor(message.discussion.color).text)}>
              {message.discussion.display_name.slice(0, 1).toUpperCase()}
            </span>
          ) : isUser ? (
            <User className="h-3.5 w-3.5" />
          ) : (
            <Bot className="h-3.5 w-3.5" />
          )}
        </AvatarFallback>
      </Avatar>
      <div className={cn('min-w-0 flex-1 text-sm leading-relaxed')}>
        {message.discussion && <DiscussionSpeakerTag meta={message.discussion} />}
        {isUser && outOfContext && (
          <span
            data-testid="not-in-context-badge"
            className="mb-1 inline-flex items-center gap-1 rounded border border-amber-500/40 px-1.5 text-[11px] text-amber-700 dark:text-amber-400"
            title="Kept in the chat, not read by the model. Later answers may still mention it.">
            <EyeOff className="h-3 w-3" />
            Not in context
          </span>
        )}
        {isUser ? (
          <div>
            {message.images && message.images.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-2">
                {message.images.map((img) => {
                  const isPdf = img.uri.endsWith('.pdf') || img.media_type === 'application/pdf'
                  if (isPdf) {
                    const filename = img.uri.split('/').pop() || 'document.pdf'
                    return (
                      <div key={img.uri} className="flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs">
                        <FileTextIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                        {/* A filename is often more revealing than the body it came
                            with, so it redacts as text; the file-type icon stays
                            (CTR-0190, PRP-0124 FACT 2). */}
                        <span className="truncate font-medium">
                          {redact(filename, `msg-file:${message.id}:${img.uri}`)}
                        </span>
                      </div>
                    )
                  }
                  const isGenerated = img.uri.includes('/generated_')
                  // Paint-origin images (CTR-0160/CTR-0161, PRP-0099) carry a
                  // re-edit affordance; a sent image is immutable, so editing
                  // opens the scene and produces a NEW composer attachment.
                  const isPaint = (img.uri.split('/').pop() ?? '').startsWith('paint_')
                  const imgEl = (
                    <AuthedImage
                      uri={img.uri}
                      alt="Attached"
                      className={
                        isGenerated
                          ? 'max-w-full rounded-lg border border-border/50 shadow-xs transition-shadow hover:shadow-md'
                          : 'max-h-48 max-w-xs rounded-lg border object-contain'
                      }
                    />
                  )
                  // Privacy Screen (CTR-0190 / UDR-0107 D5): the placeholder is
                  // NOT clickable. Every wrapper below opens the real asset --
                  // openUploadFullSize puts it in a new tab, onPaintEdit loads it
                  // into the editor -- so a stray click on a shared screen would
                  // undo the redaction. Suppressing the fetch is not enough on its
                  // own; the affordances have to go with it.
                  if (redacted) {
                    return (
                      <span key={img.uri} className="inline-block">
                        {imgEl}
                      </span>
                    )
                  }
                  if (isPaint && onPaintEdit) {
                    return (
                      <div key={img.uri} className="group/paint relative inline-block">
                        <button
                          type="button"
                          onClick={() => openUploadFullSize(img.uri)}
                          className="block cursor-zoom-in"
                          aria-label="Open full size">
                          {imgEl}
                        </button>
                        <button
                          type="button"
                          onClick={() => onPaintEdit(img.uri)}
                          className={cn(
                            'absolute right-1.5 top-1.5 flex h-7 items-center gap-1 rounded-md bg-foreground/70 px-2 text-xs text-background transition-opacity',
                            touchPrimary ? 'opacity-100' : 'opacity-0 group-hover/paint:opacity-100',
                          )}
                          aria-label="Edit paint">
                          <Pencil className="h-3.5 w-3.5" />
                          Edit
                        </button>
                      </div>
                    )
                  }
                  return (
                    <button
                      key={img.uri}
                      type="button"
                      onClick={() => openUploadFullSize(img.uri)}
                      className="block cursor-zoom-in"
                      aria-label="Open full size">
                      {imgEl}
                    </button>
                  )
                })}
              </div>
            )}
            {/*
              Redaction preserves newlines and glyph width (UDR-0107 D3), so the
              collapse threshold, the ResizeObserver measurement, and Show more /
              Show less all behave identically on scrambled text.
            */}
            <div className={cn(message.live?.provisional && 'opacity-60')}>
              <CollapsibleUserText content={redact(message.content, `msg:${message.id}`)} plain={redacted} />
            </div>
            <LiveBadge message={message} />
            {/* A turn sent by an MCP App View's ui/message (PRP-0240, UDR-0019 D13). */}
            {message.mcpAppSource && (
              <div
                className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground"
                data-testid="mcp-app-source">
                <AppWindow className="h-3 w-3" />
                Sent from the {message.mcpAppSource} app
              </div>
            )}
            {/* A turn sent by a button or form of a visual answer (PRP-0292, UDR-0272 D2); not stored. */}
            {message.visualAction && (
              <div
                className="mt-1 flex items-center gap-1 text-[11px] text-muted-foreground"
                data-testid="visual-action-source">
                <LayoutDashboard className="h-3 w-3" />
                Sent from a visual answer
              </div>
            )}
            {/* Sent with the state of the latest visual answer (PRP-0299, UDR-0279 D3); stored beside the question. */}
            {message.visualState && (
              <details className="mt-1 text-[11px] text-muted-foreground" data-testid="visual-state-attached">
                <summary className="flex cursor-pointer list-none items-center gap-1">
                  <LayoutDashboard className="h-3 w-3" />
                  Visual state attached
                </summary>
                <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 p-2 font-mono">
                  {redact(message.visualState, `visual:${message.id}`)}
                </pre>
              </details>
            )}
            {/*
              Pre-commit send failure (CTR-0004 v2, PRP-0110 / UDR-0088 D3). The turn
              never reached the agent, so it is safe to re-send: nothing was persisted
              and nothing can double-execute (UDR-0088 D6). The text also went back
              into the composer, so the user can copy it or retry from here.
            */}
            {message.failed && (
              <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-600">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>Could not reach the server. This message was not sent.</span>
                {onRetryTurn && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    onClick={() => onRetryTurn(message.id)}>
                    <RefreshCw className="mr-1 h-3 w-3" />
                    Retry
                  </Button>
                )}
              </div>
            )}
          </div>
        ) : (
          <>
            {message.activityLog && message.activityLog.length > 0 ? (
              message.activityLog.map((entry) => {
                if (entry.type === 'reasoning') {
                  const block = message.reasoningBlocks?.find((rb) => rb.id === entry.id)
                  return block ? <ThinkingBlock key={entry.id} block={block} /> : null
                }
                const tc = message.toolCalls?.find((t) => t.id === entry.id)
                return tc ? <ToolCallBlock key={entry.id} toolCall={tc} /> : null
              })
            ) : (
              <>
                {message.reasoningBlocks && message.reasoningBlocks.length > 0 && (
                  <ReasoningIndicator reasoningBlocks={message.reasoningBlocks} />
                )}
                <ToolCallIndicator toolCalls={message.toolCalls} />
              </>
            )}
            {isWaiting && (
              <div className="mb-2 flex items-center text-sm text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              </div>
            )}
            {/* MCP App View (CTR-0068 v2) */}
            {!isUser && message.mcpApp && (
              <Suspense fallback={null}>
                <McpAppView
                  key={message.mcpApp.call_id}
                  event={message.mcpApp}
                  toolResult={message.toolCalls?.find((tc) => tc.id === message.mcpApp?.call_id)?.result}
                  toolArgs={message.toolCalls?.find((tc) => tc.id === message.mcpApp?.call_id)?.args}
                />
              </Suspense>
            )}
            {message.toolCalls && message.toolCalls.length > 0 && <WeatherToolResults toolCalls={message.toolCalls} />}
            {message.toolCalls && message.toolCalls.length > 0 && (
              <ImageGenerationResults toolCalls={message.toolCalls} onMaskEdit={onMaskEdit} />
            )}
            {/* PRP-0219 (CTR-0248): decision_evaluate answers as a table. */}
            {message.toolCalls && message.toolCalls.length > 0 && <DecisionResults toolCalls={message.toolCalls} />}
            {/* Declarative workflow run: node progress (live) + completion indicator,
                rendered inside the message (the standalone panel was removed, v0.115.1). */}
            {workflowState && (
              <WorkflowProgressPanel state={workflowState} className="mb-1" onOpenCanvas={onOpenWorkflowCanvas} />
            )}
            {/* Harness run: tasks + automatic continuation (PRP-0181, CTR-0197 v2). Live from
                harness_progress, restored from usage.harness_run on reload. */}
            {!isUser && message.harnessRun && (
              <HarnessProgressPanel
                progress={message.harnessRun}
                live={Boolean(isLoading) && message.harnessRun.state === 'running'}
                agentName={message.runTarget}
                className="mb-1"
              />
            )}
            {message.content ? (
              // Structured output (CTR-0012 v11, PRP-0082, UDR-0058 D5): render the
              // JSON answer as a `json` code block (reuses CodeBlock copy/download)
              // instead of Markdown. Streaming partial JSON shows as it arrives.
              <div
                className={cn(
                  message.live?.provisional && 'opacity-60',
                  // The moderator's points and summary read as a card (CTR-0276).
                  message.discussion?.kind === 'moderator' &&
                    cn(
                      'rounded-lg border px-3 py-2',
                      speakerColor(message.discussion.color).ring,
                      speakerColor(message.discussion.color).soft,
                    ),
                  message.discussion?.status === 'interrupted' && 'opacity-60',
                )}>
                <OpenUIInteractiveContext.Provider value={openuiInteractive}>
                  <OpenUIStreamingContext.Provider value={openuiStreaming}>
                    <OpenUIMessageContext.Provider value={message.id}>
                      <HeadingFoldContext.Provider value={foldHeadings ? fold : null}>
                        {translatedPage ? (
                          <div
                            key={translatedPage.key}
                            dir={textDirection(translatedPage.lang)}
                            lang={translatedPage.lang.startsWith('x:') ? undefined : translatedPage.lang}
                            data-testid="translated-answer">
                            {shownText ? (
                              <MarkdownRenderer content={shownText} foldHeadings={foldHeadings} />
                            ) : (
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                            )}
                          </div>
                        ) : (
                          <MarkdownRenderer
                            content={message.structured ? toJsonCodeFence(message.content) : message.content}
                            foldHeadings={foldHeadings}
                          />
                        )}
                      </HeadingFoldContext.Provider>
                    </OpenUIMessageContext.Provider>
                  </OpenUIStreamingContext.Provider>
                </OpenUIInteractiveContext.Provider>
              </div>
            ) : (
              !isWaiting &&
              !workflowState &&
              !message.streamLost &&
              !message.modelRefusal && <span className="inline-block h-4 w-1 animate-pulse bg-current" />
            )}
            {/*
              Lost reply (CTR-0004, PRP-0231 / UDR-0214 D4). The stream ended after the turn
              committed but before the run ended: the server cancelled the run and nothing
              of the turn was saved. The text above is what arrived; Retry re-sends the
              turn the way it was sent, only when the user clicks (UDR-0088 D6).
            */}
            {!isUser && message.streamLost && (
              <div
                className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-600"
                data-testid="stream-lost-notice">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>{message.streamLost.message}</span>
                {onRetryLostTurn && message.streamLost.retry && !isLoading && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    onClick={() => onRetryLostTurn(message.id)}>
                    <RefreshCw className="mr-1 h-3 w-3" />
                    Retry
                  </Button>
                )}
              </div>
            )}
            {/*
              Refused reply (CTR-0004, PRP-0237 / UDR-0220 D4). The run ended with the model's
              own refusal: the text above is what it answered before, the refusal is quoted
              here and is not answer text, and the turn was not saved. Retry is the lost-reply
              Retry, only when the user clicks (UDR-0220 D5).
            */}
            {!isUser && message.modelRefusal && (
              <div
                className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400"
                data-testid="model-refusal-notice">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>{message.modelRefusal.message}</span>
                {onRetryLostTurn && message.modelRefusal.retry && !isLoading && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    onClick={() => onRetryLostTurn(message.id)}>
                    <RefreshCw className="mr-1 h-3 w-3" />
                    Retry
                  </Button>
                )}
                {/* PRP-0260 (UDR-0241 D5): the refused attempt searched the web and no
                    automatic fallback ran -- offer the same Retry with web search withheld. */}
                {onRetryLostTurn && message.modelRefusal.retry && message.modelRefusal.webSearch && !isLoading && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-xs"
                    data-testid="retry-without-web-search"
                    onClick={() => onRetryLostTurn(message.id, { withoutWebSearch: true })}>
                    <GlobeLock className="mr-1 h-3 w-3" />
                    Retry without web search
                  </Button>
                )}
              </div>
            )}
            {/* PRP-0260 (UDR-0241 D4): answered again without web search after a refusal
                that followed the hosted web search. Saved in usage, so it survives a reload. */}
            {!isUser && message.usage?.web_search_fallback && (
              <div
                className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground"
                data-testid="web-search-fallback-note">
                <GlobeLock className="h-3.5 w-3.5 shrink-0" />
                <span>Web search results could not be used for this answer, so it was written without web search.</span>
              </div>
            )}
            {/* PRP-0268 (UDR-0249 D2): the provider cut the stream and the turn was started
                again once. Saved in usage, so it survives a reload. */}
            {!isUser && message.usage?.stream_restart && (
              <div
                className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground"
                data-testid="stream-restart-note">
                <RefreshCw className="h-3.5 w-3.5 shrink-0" />
                <span>Started again after the connection to the model dropped.</span>
              </div>
            )}
            {/* Unified in-progress indicator (PRP-0118 follow-up): while the turn is
                still running -- and text has already arrived, so the top isWaiting
                spinner is gone -- keep an animated "processing" cue at the tail until
                the run fully completes. Common to Prompt agents and Workflows (a
                workflow may pause between nodes / while an agent node thinks, which
                would otherwise look finished). */}
            {!isUser && <LiveBadge message={message} />}
            <AnswerPager state={translation} original={message.content} />
            {translateHint && translatedPage && (
              <TranslateHint onShowOriginal={() => translation.show(translation.pages[0].key)} />
            )}
            {!isUser && isLoading && hasTextContent && (
              <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-muted-foreground/70">
                <Loader2 className="h-3 w-3 animate-spin" />
                <span>{message.runTarget?.startsWith('⧉') ? 'Running workflow…' : 'Working…'}</span>
              </div>
            )}
          </>
        )}

        {!isLoading && !editing && message.content && (
          <div
            className={cn(
              'mt-0.5 flex gap-0.5 transition-opacity',
              touchPrimary ? 'flex-wrap opacity-100' : 'opacity-0 group-hover/msg:opacity-100',
            )}>
            {/*
              Copy what is DISPLAYED, not what is stored (CTR-0190 / UDR-0107 D2).
              With Privacy Screen on, a user message on screen is scrambled, so
              copying it must yield the scramble -- otherwise the plaintext lands
              on the clipboard and reappears at the next paste, on the same shared
              screen. Assistant messages are not redacted and copy unchanged.
            */}
            <CopyButton text={isUser ? redact(message.content, `msg:${message.id}`) : shownText} />
            {/*
              Collapse all / Expand all (CTR-0018 v1.5, PRP-0197, UDR-0179 D6). Shown
              only when the answer has enough fold sections. Collapse all folds every
              level, so expanding one section reveals its sub-headings as an outline.
            */}
            {foldHeadings && fold.sectionCount >= MIN_FOLD_HEADINGS && (
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-muted-foreground hover:text-foreground"
                onClick={fold.allCollapsed ? fold.expandAll : fold.collapseAll}
                title={fold.allCollapsed ? 'Expand all sections' : 'Collapse all sections'}
                aria-label={fold.allCollapsed ? 'Expand all sections' : 'Collapse all sections'}>
                {fold.allCollapsed ? <ChevronsUpDown className="h-3 w-3" /> : <ChevronsDownUp className="h-3 w-3" />}
              </Button>
            )}
            {onToggleMemoryLike && (
              <MemoryLikeButton messageIndex={messageIndex} status={memoryLikeStatus} onToggle={onToggleMemoryLike} />
            )}
            {canTranslate && (
              <Button
                variant="ghost"
                size="icon"
                className={cn(
                  'h-6 w-6 text-muted-foreground hover:text-foreground',
                  translatedPage && 'cursor-not-allowed opacity-40 hover:text-muted-foreground',
                )}
                disabled={translation.isRunning && !translatedPage}
                // Not `disabled` on a translated page: the button still says why (UDR-0254 D8).
                aria-disabled={translatedPage ? true : undefined}
                onClick={() => (translatedPage ? setTranslateHint(true) : setTranslateOpen(true))}
                title={translatedPage ? TRANSLATE_FROM_ORIGINAL : 'Translate'}
                aria-label="Translate">
                <Languages className="h-3 w-3" />
              </Button>
            )}
            {tts && <TTSPlayButton message={shownMessage} tts={tts} />}
            {tts && <TTSDownloadButton message={shownMessage} messageIndex={messageIndex} tts={tts} />}
            {/*
              The edit modal is DISABLED, not redacted, for a user message while
              Privacy Screen is on (CTR-0190 / UDR-0107 D6). Redacting an editable
              textarea would let the user save the scramble over their own message;
              showing the plaintext would defeat the mode. Neither is acceptable, so
              the affordance goes away for as long as the mode is on. An assistant
              message is not redacted and stays editable.
            */}
            {/* Edit, Regenerate and Delete act on the original, so they are offered on its page only. */}
            {(isUser ? onEditUser && !redacted : onEditAssistant && !translatedPage) && (
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-muted-foreground hover:text-foreground"
                onClick={handleStartEdit}
                title="Edit message"
                aria-label="Edit message">
                <Pencil className="h-3 w-3" />
              </Button>
            )}
            {isUser && onSaveAsTemplate && (
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-muted-foreground hover:text-foreground"
                onClick={() => onSaveAsTemplate(message.content)}
                title="Save as template"
                aria-label="Save as template">
                <FileTextIcon className="h-3 w-3" />
              </Button>
            )}
            {/* Not on a lost or refused reply: its turn is unsaved, so a regenerate would save
                the new reply without its user message (UDR-0214 D4, UDR-0220 D4) -- the
                notice's Retry is used. */}
            {!isUser && onRegenerateAssistant && !translatedPage && !message.streamLost && !message.modelRefusal && (
              <div className="relative flex items-center">
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 text-muted-foreground hover:text-foreground"
                  onClick={handleRegenerate}
                  title="Regenerate response"
                  aria-label="Regenerate response">
                  <RefreshCw className="h-3 w-3" />
                </Button>
              </div>
            )}
            {!isUser && onBranch && (
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-muted-foreground hover:text-foreground"
                onClick={() => onBranch(messageIndex)}
                title="Branch into a new chat from here"
                aria-label="Branch in new chat">
                <GitBranch className="h-3 w-3" />
              </Button>
            )}
            {/* A question and its answer are one set: either message changes the whole turn (UDR-0263 D1). */}
            {onSetContext && !translatedPage && (
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-muted-foreground hover:text-foreground"
                disabled={contextDisabled}
                onClick={() => onSetContext(message.id, !outOfContext)}
                title={
                  outOfContext
                    ? 'Include in context: the model reads this question and its answer again'
                    : 'Exclude from context: keep this question and its answer in the chat, not in what the model reads'
                }
                aria-label={outOfContext ? 'Include in context' : 'Exclude from context'}>
                {outOfContext ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
              </Button>
            )}
            {onDelete && !translatedPage && (
              <Button
                variant="ghost"
                size="icon"
                className="h-6 w-6 text-muted-foreground hover:text-destructive"
                onClick={() => setDeleteConfirmOpen(true)}
                title="Delete message"
                aria-label="Delete message">
                <Trash2 className="h-3 w-3" />
              </Button>
            )}
            {!isUser && message.runTarget && (
              <span
                className="ml-1 rounded bg-primary/10 px-1 text-[11px] text-primary"
                title="Agent / workflow that produced this turn">
                {message.runTarget}
              </span>
            )}
            {/* CTR-0218 / UDR-0160 D3: say what was removed, so an affected turn can be
                recognised and matched to its log line by run id. Render-time only (D4). */}
            {!isUser && message.citationMarkersStripped && (
              <span
                className="ml-1 text-[11px] text-muted-foreground/60"
                title={`The model wrote its private citation markup instead of links. It was removed from this answer. Run ${message.citationMarkersStripped.runId} -- see the backend log (annotations ${message.citationMarkersStripped.annotationsPresent ? 'present' : 'absent'}).`}>
                Citation markers removed: {message.citationMarkersStripped.markers.join(', ') || '-'} (
                {message.citationMarkersStripped.count})
              </span>
            )}
            {!isUser && message.model && (
              <span className="ml-1 text-[11px] text-muted-foreground/50">{message.model}</span>
            )}
            {!isUser && message.reasoning && (
              <span className="ml-1 text-[11px] text-muted-foreground/50 capitalize" title="Reasoning effort">
                {message.reasoning}
              </span>
            )}
            {!isUser && message.verbosity && (
              <span className="ml-1 text-[11px] text-muted-foreground/50 capitalize" title="Verbosity">
                {message.verbosity}
              </span>
            )}
            {!isUser && message.structured && (
              <span
                className={cn(
                  'ml-1 text-[11px]',
                  message.usage?.output_status && !message.usage.output_status.parsed
                    ? 'text-amber-600/70 dark:text-amber-500/70'
                    : 'text-muted-foreground/50',
                )}
                title={
                  message.usage?.output_status && !message.usage.output_status.parsed
                    ? `Structured output (${message.usage.output_status.reason ?? 'not valid JSON'})`
                    : 'Structured output (JSON)'
                }>
                JSON
              </span>
            )}
            {/* Token label (CTR-0030). The rendered text is unchanged; with a turn
                breakdown available (PRP-0157) it additionally opens the detail
                dialog. A legacy message carries no `turn`, so it stays the plain
                span it has always been rather than an affordance that opens
                nothing. */}
            {!isUser && message.usage && !message.usage.turn && (
              <span className="ml-1 text-[11px] tabular-nums text-muted-foreground/60">
                {message.usage.input_token_count?.toLocaleString() ?? '?'}in /{' '}
                {message.usage.output_token_count?.toLocaleString() ?? '?'}out
              </span>
            )}
            {/* A workflow message labels the RUN total (PRP-0170): the "last call" of a
                multi-node graph is not a number anyone asked for. Prompt / Harness
                messages keep the last-call label byte-for-byte. */}
            {!isUser && message.usage?.turn && (
              <button
                type="button"
                className="ml-1 text-[11px] tabular-nums text-muted-foreground/60 hover:text-foreground hover:underline"
                onClick={() => setUsageDetailOpen(true)}
                title="Show token usage detail for this turn"
                aria-label="Show token usage detail for this turn">
                {(message.usage.workflow_nodes
                  ? message.usage.turn.input_token_count
                  : message.usage.input_token_count
                )?.toLocaleString() ?? '?'}
                in /{' '}
                {(message.usage.workflow_nodes
                  ? message.usage.turn.output_token_count
                  : message.usage.output_token_count
                )?.toLocaleString() ?? '?'}
                out
              </button>
            )}
          </div>
        )}

        {!isUser && message.usage?.turn && (
          <TokenUsageDialog usage={message.usage} open={usageDetailOpen} onOpenChange={setUsageDetailOpen} />
        )}

        {canTranslate && (
          <TranslateDialog
            open={translateOpen}
            onOpenChange={setTranslateOpen}
            existing={translation.pages.slice(1).map((p) => p.key)}
            onPick={handlePickLanguage}
          />
        )}

        <AlertDialog open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete this message?</AlertDialogTitle>
              <AlertDialogDescription>
                {paintCount > 0 ? (
                  <>
                    This message carries {paintCount === 1 ? 'a drawing' : `${paintCount} drawings`} you can still
                    re-open and edit. Deleting the message removes the only way back to{' '}
                    {paintCount === 1 ? 'it' : 'them'}. Attach {paintCount === 1 ? 'it' : 'them'} to a new message first
                    if you want to keep editing. This action cannot be undone.
                  </>
                ) : (
                  'This action cannot be undone.'
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                onClick={() => onDelete?.(message.id)}>
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* Full-screen message edit modal (PRP-0084, CTR-0018 v1.3). Portaled,
            so its placement here is cosmetic; open is driven by `editing`. */}
        {renderEditForm()}
      </div>
    </div>
  )
}

// PRP-0074 (UDR-0050, Tier 1): memoize each row so a streaming tail-message
// delta -- which recreates the messages array on every CTR-0009 token -- only
// re-renders the changed message instead of all messages. Every prop passed by
// ChatPanel is referentially stable (useCallback-bound handlers + the stable
// onBranch reference), so the default shallow comparison is sufficient.
export const ChatMessageItem = memo(ChatMessageItemImpl)
