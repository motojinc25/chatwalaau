import { AlertTriangle, Loader2, Menu } from 'lucide-react'
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ChatPanel } from '@/components/ChatPanel'
import { ConversationZoomControl } from '@/components/ConversationZoomControl'
import { CronManager } from '@/components/CronManager'
import { DeclarativeAgentManager } from '@/components/DeclarativeAgentManager'
import { DiscussionSetupDialog } from '@/components/DiscussionSetupDialog'
import { ExportStatus } from '@/components/ExportStatus'
import { FolderBadge, FolderGlow } from '@/components/FolderCue'
import { PipelineManager } from '@/components/PipelineManager'
import { PrivacyScreenToggle } from '@/components/PrivacyScreenToggle'
import { RunTargetSheet } from '@/components/RunTargetSheet'
import { SessionSidebar } from '@/components/SessionSidebar'
import { ShareChatButton } from '@/components/ShareChatDialog'
import { TemporaryChatToggle } from '@/components/TemporaryChatToggle'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent } from '@/components/ui/sheet'
import { WebhookManager } from '@/components/WebhookManager'
import { type WorkspaceLinkContextValue, WorkspaceLinkProvider } from '@/components/WorkspaceFileLink'
import { ConversationZoomContext, useConversationZoomState } from '@/hooks/useConversationZoom'
import { useCronAvailable } from '@/hooks/useCronAvailable'
import { useFileExplorerProbe } from '@/hooks/useFileExplorerAvailable'
import { useFolderCueSettings } from '@/hooks/useFolderCueSettings'
import { useOntologyAvailable } from '@/hooks/useOntologyAvailable'
import { usePipelineAvailable } from '@/hooks/usePipelineAvailable'
import { usePrivacyScreen } from '@/hooks/usePrivacyScreen'
import { useSession } from '@/hooks/useSession'
import { useTemporaryChat } from '@/hooks/useTemporaryChat'
import { useViewportTier, useVisibleViewportHeight } from '@/hooks/useViewportTier'
import { useWebhookAvailable } from '@/hooks/useWebhookAvailable'
import { lazyWithReload } from '@/lib/lazy-with-reload'
import { type ChatSurfaceTier, ChatSurfaceTierContext, isEntryVisible } from '@/lib/narrowSurface'
import { cn } from '@/lib/utils'

// Lazy-loaded so the heavy monaco-editor bundle is fetched only when the File
// Explorer is enabled and first opened (CTR-0137, UDR-0069 D5). lazyWithReload recovers
// from a stale chunk hash after a rebuild/redeploy (PRP-0097 fix) instead of throwing
// "Failed to fetch dynamically imported module".
const FileExplorer = lazyWithReload(() =>
  import('@/components/FileExplorer').then((m) => ({ default: m.FileExplorer })),
)

// Memory Management portal (CTR-0167, PRP-0101). Lazy-loaded because it reuses the
// heavy monaco editor bundle; opened from the sidebar-footer Brain icon.
const MemoryManager = lazyWithReload(() =>
  import('@/components/MemoryManager').then((m) => ({ default: m.MemoryManager })),
)

// Ontology Manager portal (CTR-0173, PRP-0105). Lazy-loaded because it pulls in the
// React Flow + elkjs + monaco bundles; opened from the sidebar-footer Network icon.
const OntologyManager = lazyWithReload(() =>
  import('@/components/OntologyManager').then((m) => ({ default: m.OntologyManager })),
)

// Token Usage Dashboard (CTR-0215, PRP-0173). Lazy-loaded because it pulls in
// recharts; opened from the sidebar-footer ChartColumn icon next to Ontology.
const UsageDashboard = lazyWithReload(() =>
  import('@/components/UsageDashboard').then((m) => ({ default: m.UsageDashboard })),
)

export function ChatPage() {
  const navigate = useNavigate()
  const {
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
    loadFailed,
    retryLoadSession,
    sidebarOpen,
    setSidebarOpen,
    isCreatingFolder,
    deletingFolderId,
    updatingFolderId,
    movingSessionId,
    isImporting,
    createSession,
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
    // Session list pagination (PRP-0112 Part 4, CTR-0016 v6).
    loadMoreSessions,
    loadFolderSessions,
    isLoadingMoreSessions,
    hasMoreSessions,
    // Folder-aware chat (PRP-0196, UDR-0178).
    currentFolderId,
    currentChatStored,
    currentHarnessProject,
    pendingFolderId,
    confirmSessionFolder,
    clearPendingFolder,
  } = useSession()
  // A sidebar switch or a chat opened by its link (PRP-0259) shows the loading view.
  const loadingChat = isSwitching || openingLink
  const { redact } = usePrivacyScreen()

  // Temporary Chat (CTR-0107, PRP-0076). When active, the panel runs against a
  // fresh temp_ thread held in React state only; entering never modifies an
  // existing chat (UDR-0052 D11), and picking a sidebar session / new chat exits
  // temporary first.
  const temp = useTemporaryChat()
  const effectiveThreadId = temp.isTemporary && temp.tempThreadId ? temp.tempThreadId : threadId

  // Chat surface tier (PRP-0171, UDR-0153 D1/D2). This page is the ONLY provider.
  const { narrow, touchPrimary } = useViewportTier()
  // The page is sized to what the browser actually shows, at every width (v0.155.1):
  // iPad / iPhone Safari's 100vh includes its tab bar and toolbar.
  useVisibleViewportHeight()
  const surface = useMemo<ChatSurfaceTier>(() => ({ managed: true, narrow, touchPrimary }), [narrow, touchPrimary])
  // Conversation zoom (PRP-0285, CTR-0299): wide screens only; ChatPanel reports the chat area's width.
  const conversationZoom = useConversationZoomState(narrow)

  // Cron Scheduler portal (CTR-0135, PRP-0089). State is lifted here so both the
  // sidebar-footer launcher icon and the /cron slash command open the same modal.
  const cronAvailable = useCronAvailable()
  const [cronOpen, setCronOpen] = useState(false)

  // Pipeline Jobs portal (CTR-0148, PRP-0096). Lifted here so the sidebar-footer
  // launcher icon (next to Declarative Agents) opens the same modal instance.
  const pipelineAvailable = usePipelineAvailable()
  const [pipelineOpen, setPipelineOpen] = useState(false)

  // Webhook Gateway portal (CTR-0157, PRP-0097). Lifted here so the sidebar-footer
  // launcher icon (next to Declarative Agents) opens the same modal instance.
  const webhookAvailable = useWebhookAvailable()
  const [webhookOpen, setWebhookOpen] = useState(false)

  // File Explorer overlay (CTR-0137, PRP-0091). Lifted here so both the sidebar-footer
  // launcher icon and the /files slash command open the same overlay instance.
  const fileExplorerProbe = useFileExplorerProbe()
  const fileExplorerAvailable = fileExplorerProbe === true
  const [filesOpen, setFilesOpen] = useState(false)
  // Workspace file references in chat (CTR-0207, PRP-0166, UDR-0150 D8): "Open" on a
  // PDF / image reference asks the File Explorer to open that path in its existing
  // viewer. The nonce makes a repeat request for the same path observable.
  const [fileOpenRequest, setFileOpenRequest] = useState<{ path: string; nonce: number } | null>(null)
  const workspaceLinks = useMemo<WorkspaceLinkContextValue>(
    () => ({
      available: fileExplorerProbe,
      // Narrow viewport: no "Open" (the File Explorer is wide-only); Download stays.
      onOpen:
        fileExplorerAvailable && isEntryVisible(surface, 'fileLink.open')
          ? (path: string) => setFileOpenRequest((prev) => ({ path, nonce: (prev?.nonce ?? 0) + 1 }))
          : undefined,
    }),
    [fileExplorerProbe, fileExplorerAvailable, surface],
  )
  // Bridge a File Explorer image/PDF attach into the composer (PRP-0116, CTR-0137).
  // The File is handed up here; ChatPanel (which owns the thread id) consumes it.
  const [attachFile, setAttachFile] = useState<File | null>(null)

  // Memory Management portal (CTR-0167, PRP-0101). Lifted here so the sidebar-footer
  // launcher icon opens the modal. Always available (identity always exists).
  const [memoryOpen, setMemoryOpen] = useState(false)

  // Ontology Manager portal (CTR-0173, PRP-0105). Lifted here so the sidebar-footer
  // launcher icon (next to Declarative Agents) opens the same overlay instance.
  const ontologyAvailable = useOntologyAvailable()
  const [ontologyOpen, setOntologyOpen] = useState(false)

  // Token Usage Dashboard (CTR-0215, PRP-0173). Always available: the usage API is
  // always mounted, so the launcher needs no probe.
  const [usageOpen, setUsageOpen] = useState(false)

  // New AI discussion (CTR-0276, PRP-0232, operator Q6): opened from the sidebar's New menu.
  // The dialog creates the discussion chat on the server; the page then opens it, and the
  // panel starts its opening phase.
  const [discussionSetupOpen, setDiscussionSetupOpen] = useState(false)

  const handleStreamComplete = useCallback(() => {
    // Temporary chats are never listed and never exposed in the URL (UDR-0052
    // D5): skip the history refresh + ?session= navigation entirely.
    if (temp.isTemporary) return
    refreshSessions()
    navigate(`/chat?session=${threadId}`, { replace: true })
  }, [temp.isTemporary, refreshSessions, navigate, threadId])

  // Immediate sidebar entry (PRP-0077, CTR-0016): show a brand-new chat as soon
  // as the first message is sent -- the session was just created server-side
  // (truncate title + pending flag), so a refresh surfaces it instantly without
  // waiting for the AI answer. The LLM title (when SESSION_TITLE_MODE=llm) then
  // arrives in real time via the CTR-0110 WebSocket push (handled in useSession).
  const handleSessionCreated = useCallback(
    (info: { threadId: string; folderId: string | null }) => {
      if (temp.isTemporary) return
      // "New chat in folder" (PRP-0196): adopt the folder the server actually stored
      // and make it a loaded scope, so the refresh below shows the row inside it.
      confirmSessionFolder(info.threadId, info.folderId)
      refreshSessions()
    },
    [temp.isTemporary, refreshSessions, confirmSessionFolder],
  )

  // Folder-aware chat (PRP-0196, UDR-0178). The open chat's folder comes from its own
  // record or the pending "New chat in folder" (D1), resolved in the live folder list so
  // rename / recolor / delete apply at once. No cue in a Temporary Chat or on a chat that
  // failed to load (D2).
  const folderCue = useFolderCueSettings()
  const cueFolder = useMemo(
    () =>
      temp.isTemporary || loadFailed || !currentFolderId
        ? null
        : (folders.find((folder) => folder.id === currentFolderId) ?? null),
    [temp.isTemporary, loadFailed, currentFolderId, folders],
  )
  // A pending folder is dropped when a Temporary Chat starts (UDR-0178 D7).
  useEffect(() => {
    if (temp.isTemporary) clearPendingFolder()
  }, [temp.isTemporary, clearPendingFolder])
  // Badge click (operator answer Q2): open the sidebar and reveal the folder in it.
  const [revealFolderRequest, setRevealFolderRequest] = useState<{ folderId: string; nonce: number } | null>(null)
  const revealCueFolder = useCallback(() => {
    if (!cueFolder) return
    setSidebarOpen(true)
    setRevealFolderRequest((prev) => ({ folderId: cueFolder.id, nonce: (prev?.nonce ?? 0) + 1 }))
  }, [cueFolder, setSidebarOpen])
  const clearRevealRequest = useCallback(() => setRevealFolderRequest(null), [])
  // The open chat the sidebar scrolls to (PRP-0272, UDR-0253 D1): only a stored chat, never a
  // temporary one, a new one without a record, or one whose load failed.
  const revealChat = useMemo(
    () => (temp.isTemporary || loadFailed || !currentChatStored ? null : { threadId, folderId: currentFolderId }),
    [temp.isTemporary, loadFailed, currentChatStored, threadId, currentFolderId],
  )
  const folderBadge =
    folderCue.badge && cueFolder && !loadingChat ? <FolderBadge folder={cueFolder} onReveal={revealCueFolder} /> : null

  const handleBranch = useCallback(
    (messageIndex: number) => {
      forkSession(threadId, messageIndex)
    },
    [forkSession, threadId],
  )

  const handleSwitch = useCallback(
    (id: string) => {
      temp.exit()
      switchSession(id)
    },
    [temp, switchSession],
  )

  const handleCreate = useCallback(() => {
    temp.exit()
    createSession()
  }, [temp, createSession])

  const handleDiscussionCreated = useCallback(
    async (createdThreadId: string) => {
      temp.exit()
      await refreshSessions()
      await switchSession(createdThreadId)
    },
    [temp, refreshSessions, switchSession],
  )

  // "New chat in folder" (PRP-0196). The menu item is disabled during a Temporary Chat
  // (UDR-0178 D8), so this never has to exit one.
  const handleCreateInFolder = useCallback(
    (folderId: string) => {
      if (temp.isTemporary) return
      createSession(folderId)
    },
    [temp.isTemporary, createSession],
  )

  const sessionSidebar = (
    <SessionSidebar
      sessions={sessions}
      folders={folders}
      currentThreadId={temp.isTemporary ? '' : threadId}
      creatingFolder={isCreatingFolder}
      deletingFolderId={deletingFolderId}
      updatingFolderId={updatingFolderId}
      movingSessionId={movingSessionId}
      exportingThreadId={exportState && !exportState.error ? exportState.threadId : null}
      importing={isImporting}
      onSwitch={handleSwitch}
      onDelete={deleteSession}
      onExport={exportSession}
      onImport={importSession}
      onDeleteFolder={deleteFolder}
      onCreateFolder={createFolder}
      onRenameFolder={renameFolder}
      onUpdateFolderColor={updateFolderColor}
      onReorderFolders={reorderFolders}
      onMoveToFolder={moveSessionToFolder}
      onRename={renameSession}
      onRegenerateTitle={regenerateTitle}
      onArchive={archiveSession}
      onPin={pinSession}
      onCreate={handleCreate}
      onCreateDiscussion={() => setDiscussionSetupOpen(true)}
      onCreateInFolder={handleCreateInFolder}
      temporaryActive={temp.isTemporary}
      revealFolderRequest={revealFolderRequest}
      onRevealHandled={clearRevealRequest}
      revealChat={revealChat}
      onClose={() => setSidebarOpen(false)}
      hasMoreSessions={hasMoreSessions}
      isLoadingMoreSessions={isLoadingMoreSessions}
      onLoadMoreSessions={loadMoreSessions}
      onLoadFolderSessions={loadFolderSessions}
      cronAvailable={cronAvailable}
      onOpenCron={() => setCronOpen(true)}
      fileExplorerAvailable={fileExplorerAvailable}
      onOpenFiles={() => setFilesOpen(true)}
      pipelineAvailable={pipelineAvailable}
      onOpenPipeline={() => setPipelineOpen(true)}
      webhookAvailable={webhookAvailable}
      onOpenWebhook={() => setWebhookOpen(true)}
      onOpenMemory={() => setMemoryOpen(true)}
      ontologyAvailable={ontologyAvailable}
      onOpenOntology={() => setOntologyOpen(true)}
      onOpenUsage={() => setUsageOpen(true)}
    />
  )

  const topRightToggles = (
    <>
      {/* Share chat (CTR-0301, PRP-0288): left of Conversation size, every tier, a stored chat only. */}
      {isEntryVisible(surface, 'header.share') && (
        <ShareChatButton threadId={threadId} stored={!temp.isTemporary && !loadFailed && Boolean(currentChatStored)} />
      )}
      <ConversationZoomControl />
      <PrivacyScreenToggle />
      <TemporaryChatToggle isTemporary={temp.isTemporary} onEnter={temp.enter} onExit={temp.exit} />
    </>
  )

  return (
    <ChatSurfaceTierContext.Provider value={surface}>
      <ConversationZoomContext.Provider value={conversationZoom}>
        <WorkspaceLinkProvider value={workspaceLinks}>
          {/* Pinned to the visible viewport (v0.155.2): when the iOS keyboard opens the page
            is scrolled by the browser, and an in-flow root would scroll out of view. */}
          <div className="fixed inset-x-0 top-[var(--app-visible-top,0px)] flex h-[var(--app-visible-height,100dvh)]">
            {narrow ? (
              // Narrow viewport: the sidebar is an overlay drawer (PRP-0171, CTR-0016).
              <Sheet open={sidebarOpen} onOpenChange={setSidebarOpen}>
                <SheetContent title="Chats" className="w-[85vw] max-w-[307px]">
                  {sessionSidebar}
                </SheetContent>
              </Sheet>
            ) : (
              sidebarOpen && sessionSidebar
            )}

            {cronAvailable && <CronManager open={cronOpen} onOpenChange={setCronOpen} />}

            {pipelineAvailable && <PipelineManager open={pipelineOpen} onOpenChange={setPipelineOpen} />}

            {webhookAvailable && <WebhookManager open={webhookOpen} onOpenChange={setWebhookOpen} />}

            {fileExplorerAvailable && (
              <Suspense fallback={null}>
                <FileExplorer
                  open={filesOpen}
                  onOpenChange={setFilesOpen}
                  onAttach={setAttachFile}
                  openRequest={fileOpenRequest}
                />
              </Suspense>
            )}

            {memoryOpen && (
              <Suspense fallback={null}>
                <MemoryManager open={memoryOpen} onOpenChange={setMemoryOpen} />
              </Suspense>
            )}

            {ontologyAvailable && ontologyOpen && (
              <Suspense fallback={null}>
                <OntologyManager open={ontologyOpen} onOpenChange={setOntologyOpen} />
              </Suspense>
            )}

            {usageOpen && (
              <Suspense fallback={null}>
                {/* The dashboard checks the chat still exists before calling this (UDR-0155 D6). */}
                <UsageDashboard open={usageOpen} onOpenChange={setUsageOpen} onOpenChat={handleSwitch} />
              </Suspense>
            )}

            <div className={cn('relative flex flex-1 flex-col', narrow && 'min-h-0 min-w-0')}>
              {narrow ? (
                // Narrow viewport: one header row instead of controls floating over the
                // first message (PRP-0171, CTR-0004). The toggles are unchanged components.
                <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b px-2">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-10 w-10"
                    onClick={() => setSidebarOpen(true)}
                    aria-label="Open sessions"
                    title="Open sidebar">
                    <Menu className="h-5 w-5" />
                  </Button>
                  {/* Folder badge (PRP-0196): between the sidebar button and the toggles. */}
                  <div className="flex min-w-0 flex-1 items-center">{folderBadge}</div>
                  <div className="flex items-center gap-1">{topRightToggles}</div>
                </div>
              ) : (
                <>
                  {!sidebarOpen && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="absolute left-3 top-3 z-10 h-8 w-8"
                      onClick={() => setSidebarOpen(true)}
                      aria-label="Open sessions"
                      title="Open sidebar">
                      <Menu className="h-4 w-4" />
                    </Button>
                  )}

                  {/*
              Top-right controls. Conversation size (CTR-0299, PRP-0285) sits to the LEFT of
              Privacy Screen (CTR-0190, PRP-0124), which sits to the LEFT of Temporary Chat (CTR-0107, PRP-0076); both are the full-page /chat
              surface only, and both may be active at once (their active pills use
              distinct colors so they stay distinguishable -- UDR-0107 D11).
            */}
                  <div className="absolute right-3 top-3 z-20 flex items-center gap-1">{topRightToggles}</div>
                  {/* Folder badge (PRP-0196): top-left, on the toggles' row, right of the
                    sidebar button when that is shown. */}
                  {folderBadge && (
                    <div className={cn('absolute top-3 z-20 flex max-w-[40%]', sidebarOpen ? 'left-3' : 'left-14')}>
                      {folderBadge}
                    </div>
                  )}
                </>
              )}

              {/* Folder glow (PRP-0196, UDR-0178 D3): edge-only, pointer-events-none. */}
              {folderCue.glow && <FolderGlow folder={loadingChat ? null : cueFolder} />}

              {loadingChat ? (
                // PRP-0259 (UDR-0240 D6/D7): a chat opened by its link shows this view from the
                // first render -- never the empty start screen -- and offers Cancel (a new chat).
                <div
                  className="flex flex-1 flex-col items-center justify-center gap-3"
                  role="status"
                  data-testid="chat-loading">
                  <div className="flex items-center">
                    <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                    <span className="ml-2 text-sm text-muted-foreground">Loading session...</span>
                  </div>
                  {openingLink && (
                    <Button variant="outline" size="sm" onClick={cancelLinkLoad}>
                      Cancel
                    </Button>
                  )}
                </div>
              ) : loadFailed && !temp.isTemporary ? (
                // PRP-0174 / UDR-0156 D8: never render an unreadable chat as an empty one --
                // a message sent there would be the only thing the user sees of it.
                <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
                  <AlertTriangle className="h-6 w-6 text-amber-500" aria-hidden="true" />
                  <p className="text-sm font-medium">This chat could not be loaded.</p>
                  <p className="max-w-sm text-xs text-muted-foreground">
                    Its history is still saved. The server could not read it just now.
                  </p>
                  <Button variant="outline" size="sm" onClick={() => void retryLoadSession()}>
                    Retry
                  </Button>
                </div>
              ) : (
                <ChatPanel
                  key={effectiveThreadId}
                  threadId={effectiveThreadId}
                  initialMessages={temp.isTemporary ? [] : initialMessages}
                  initialVersionPoints={temp.isTemporary ? undefined : initialVersionPoints}
                  onStreamComplete={handleStreamComplete}
                  onSessionCreated={handleSessionCreated}
                  initFolderId={temp.isTemporary ? null : pendingFolderId}
                  onBranchFromMessage={temp.isTemporary ? undefined : handleBranch}
                  // Narrow viewport: /cron and /files are consumed and open nothing (UDR-0153 D4).
                  onSlashCron={isEntryVisible(surface, 'slash.cron') ? () => setCronOpen(true) : undefined}
                  onSlashFiles={isEntryVisible(surface, 'slash.files') ? () => setFilesOpen(true) : undefined}
                  attachFile={attachFile}
                  onAttachConsumed={() => setAttachFile(null)}
                  temporary={temp.isTemporary}
                  // Harness project folder (PRP-0244).
                  savedHarnessProject={temp.isTemporary ? undefined : currentHarnessProject}
                />
              )}
            </div>

            {/* Declarative Agents & Workflows modal + its open-request listener (CTR-0144).
          Mounted HERE, outside every conditional, because the request arrives on a
          window event (UDR-0111 D6) and a window event has no failure signal: while
          this lived inside the collapsible sidebar, closing the sidebar deleted the
          listener and the composer's run-target button silently did nothing
          (PRP-0134 / UDR-0115 D1/D3). Renders null until it is opened or its
          availability probe succeeds, so an unconfigured deployment costs nothing. */}
            <DeclarativeAgentManager />
            {/* The narrow switching surface (CTR-0216). Mounted beside the manager, outside
            every conditional, so no layout state can unmount its open listener
            (UDR-0115 D1, UDR-0158 D7). */}
            <RunTargetSheet />
            <DiscussionSetupDialog
              open={discussionSetupOpen}
              onOpenChange={setDiscussionSetupOpen}
              onCreated={(id) => void handleDiscussionCreated(id)}
            />
            {/* Chat export status (PRP-0259, UDR-0240 D4): page-level, so it shows with the
            sidebar closed (operator Q2). */}
            {exportState && (
              <ExportStatus
                state={exportState}
                onCancel={cancelExport}
                onDismiss={dismissExportError}
                redactTitle={(title) => redact(title, `session:${exportState.threadId}`)}
              />
            )}
          </div>
        </WorkspaceLinkProvider>
      </ConversationZoomContext.Provider>
    </ChatSurfaceTierContext.Provider>
  )
}
