import { Laptop, Loader2, Lock, Pencil, Plug, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { McpBridgePanel } from '@/components/McpBridgePanel'
import { detailMessage, type McpServerConfigView, McpServerForm } from '@/components/McpServerForm'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { notifyMcpInventoryChanged } from '@/hooks/useMcpToolNames'
import { cn } from '@/lib/utils'

/**
 * MCP Tool Management modal (CTR-0122, FEAT-0045, PRP-0086/PRP-0090, UDR-0064/UDR-0068).
 *
 * An icon in the chat input controls row opens a ~90% modal that lets the
 * operator enable/disable MCP servers and individual MCP tools at runtime to
 * bound per-turn tool-schema token cost. Saving updates the backend in-memory
 * override store (CTR-0121) and rebuilds the per-model agents (CTR-0070); a
 * blocking "rebuilding" indicator shows until the rebuild completes.
 *
 * PRP-0090 (UDR-0068): a Reload action re-parses mcp_servers.jsonc, reconnects the
 * servers (new-before-teardown), and rebuilds the agents so out-of-band config edits
 * are picked up without a restart; it is guarded by a confirmation + the same
 * blocking indicator. A server/tool that is configured but not currently connected
 * (`loaded === false`) shows a disabled toggle with a "Reload to apply" hint. The
 * icon is ALWAYS shown when the endpoint is reachable, and an empty state (the MCP
 * config path + Reload) is rendered when no servers are configured (UDR-0068 D5).
 *
 * PRP-0242 (CTR-0122 v3, UDR-0223): servers are added, edited, tested and removed
 * here (McpServerForm, CTR-0278), and the enabled state is SAVED in the config file.
 * A server saved as disabled is not connected (status `disabled`); its toggle stays
 * usable so it can be turned back on, which reconnects it. A stdio server can be
 * added or edited only when the backend says this request may (`stdio_editable`).
 *
 * PRP-0269 (CTR-0122 v4, UDR-0250): a PC Bridge button in the header opens the panel that
 * approves WeDX MCP Bridge pairing codes and lists the paired PCs. The bridge's
 * verification link (`/?mcpBridge=pair`) opens the modal on that panel. A server of a PC
 * that is offline shows status `offline` and comes back by itself.
 */

// The bridge's verification link (`/?mcpBridge=pair`, CTR-0291). Read when the bundle loads:
// the router's "/" -> "/chat" redirect drops the query before this component mounts.
let pairLinkPending =
  typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('mcpBridge') === 'pair'

interface McpTool {
  name: string
  description?: string
  enabled: boolean
  loaded?: boolean
}

interface McpServer {
  name: string
  transport: string
  status: string
  enabled: boolean
  loaded?: boolean
  tools: McpTool[]
}

type ConfirmMode = 'save' | 'close' | 'reload' | 'remove' | null
type EditorState = { mode: 'add' } | { mode: 'edit'; name: string } | null

// A tool is toggleable only when its server is actually connected (UDR-0068 D4).
// `loaded` is optional for back-compat; treat absent as loaded.
function isLoaded(s: { loaded?: boolean }): boolean {
  return s.loaded !== false
}

function selectionKey(servers: McpServer[]): string {
  // Stable signature of the enabled state for dirty detection.
  return JSON.stringify(
    servers.map((s) => ({
      n: s.name,
      e: s.enabled,
      t: s.tools.map((t) => [t.name, t.enabled] as const),
    })),
  )
}

export function McpToolManager() {
  const [available, setAvailable] = useState(false)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [servers, setServers] = useState<McpServer[]>([])
  const [configPath, setConfigPath] = useState('')
  const [baseline, setBaseline] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [confirmMode, setConfirmMode] = useState<ConfirmMode>(null)
  const [config, setConfig] = useState<McpServerConfigView | null>(null)
  const [editor, setEditor] = useState<EditorState>(null)
  const [bridgeOpen, setBridgeOpen] = useState(false)

  const dirty = servers.length > 0 && selectionKey(servers) !== baseline

  const adopt = useCallback((data: { servers?: McpServer[]; config_path?: string }) => {
    const next = (data.servers ?? []) as McpServer[]
    setServers(next)
    setConfigPath(data.config_path ?? '')
    setBaseline(selectionKey(next))
    setSelected((prev) => prev ?? next[0]?.name ?? null)
    // The chat's tool-activity labels verify their "MCP:" claim against this same
    // inventory (CTR-0013 v8, PRP-0145). Apply and Reload are the two operator
    // actions that can change it, and both land here, so one notice covers both.
    notifyMcpInventoryChanged()
  }, [])

  // Probe availability once on mount: show the icon whenever the endpoint is
  // reachable (UDR-0068 D5), even with zero servers, so Reload is reachable in the
  // bootstrap case. Hidden only when unreachable (e.g. unauthenticated on LAN).
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetch('/api/mcp/tools')
        if (!cancelled && res.ok) setAvailable(true)
      } catch {
        // Silent: MCP management is simply unavailable.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const fetchInventory = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [res, cfg] = await Promise.all([fetch('/api/mcp/tools'), fetch('/api/mcp/servers')])
      if (!res.ok) throw new Error('Failed to load MCP tools')
      adopt(await res.json())
      // The editor needs the server entries; without them the modal still gates tools.
      setConfig(cfg.ok ? ((await cfg.json()) as McpServerConfigView) : null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load MCP tools')
    } finally {
      setLoading(false)
    }
  }, [adopt])

  const openModal = useCallback(() => {
    setOpen(true)
    setConfirmMode(null)
    setEditor(null)
    setBridgeOpen(false)
    void fetchInventory()
  }, [fetchInventory])

  // The bridge's verification link (CTR-0291 verification_uri): open on the PC Bridge panel.
  useEffect(() => {
    if (!available || !pairLinkPending) return
    pairLinkPending = false
    const params = new URLSearchParams(window.location.search)
    if (params.has('mcpBridge')) {
      params.delete('mcpBridge')
      const rest = params.toString()
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`,
      )
    }
    openModal()
    setBridgeOpen(true)
  }, [available, openModal])

  const resetAndClose = useCallback(() => {
    setOpen(false)
    setConfirmMode(null)
    setEditor(null)
    setBridgeOpen(false)
    setError(null)
  }, [])

  // A server was added or replaced (the backend already reloaded): show it.
  const afterServerSaved = useCallback(
    async (name: string) => {
      setEditor(null)
      setSelected(name)
      await fetchInventory()
    },
    [fetchInventory],
  )

  const doRemove = useCallback(async () => {
    if (!selected) return
    setConfirmMode(null)
    setSaving(true)
    setError(null)
    try {
      const res = await fetch(
        `/api/mcp/servers/${encodeURIComponent(selected)}?revision=${encodeURIComponent(config?.revision ?? '')}`,
        { method: 'DELETE' },
      )
      if (!res.ok) throw new Error(detailMessage(await res.json().catch(() => null), 'Failed to remove the server'))
      setSelected(null)
      await fetchInventory()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove the server')
    } finally {
      setSaving(false)
    }
  }, [selected, config, fetchInventory])

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (next) {
        setOpen(true)
        return
      }
      // Closing: block while rebuilding; prompt when there are unsaved changes.
      if (saving) return
      if (dirty) {
        setConfirmMode('close')
        return
      }
      resetAndClose()
    },
    [saving, dirty, resetAndClose],
  )

  const toggleServer = useCallback((name: string) => {
    setServers((prev) => prev.map((s) => (s.name === name ? { ...s, enabled: !s.enabled } : s)))
  }, [])

  const toggleTool = useCallback((server: string, tool: string) => {
    setServers((prev) =>
      prev.map((s) =>
        s.name === server
          ? { ...s, tools: s.tools.map((t) => (t.name === tool ? { ...t, enabled: !t.enabled } : t)) }
          : s,
      ),
    )
  }, [])

  const doSave = useCallback(async () => {
    setConfirmMode(null)
    setSaving(true)
    setError(null)
    try {
      const res = await fetch('/api/mcp/tools', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          servers: servers.map((s) => ({
            name: s.name,
            enabled: s.enabled,
            tools: s.tools.map((t) => ({ name: t.name, enabled: t.enabled })),
          })),
        }),
      })
      if (!res.ok) throw new Error('Failed to apply MCP tool changes')
      adopt(await res.json())
      resetAndClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to apply MCP tool changes')
    } finally {
      setSaving(false)
    }
  }, [servers, adopt, resetAndClose])

  // Reload: re-parse the config, reconnect servers, and rebuild the agents
  // (UDR-0068 D1/D3). Keeps the modal open and refreshes the inventory.
  const doReload = useCallback(async () => {
    setConfirmMode(null)
    setSaving(true)
    setError(null)
    try {
      const res = await fetch('/api/mcp/reload', { method: 'POST' })
      if (!res.ok) throw new Error('Failed to reload MCP tools')
      adopt(await res.json())
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reload MCP tools')
    } finally {
      setSaving(false)
    }
  }, [adopt])

  if (!available) return null

  const current = servers.find((s) => s.name === selected) ?? null
  const currentLoaded = current ? isLoaded(current) : false
  const currentEntry = config?.servers.find((s) => s.name === current?.name)
  const canWrite = Boolean(config?.writable)
  // Editing needs a clean toggle state: a server save reloads and refreshes the toggles.
  const editBlocked = !canWrite || dirty || saving
  const editTitle = !canWrite
    ? (config?.error ?? 'The MCP config cannot be written (MCP_CONFIG_FILE is empty)')
    : dirty
      ? 'Save or discard the toggle changes first'
      : undefined
  const currentLocked = currentEntry?.transport === 'stdio' && !config?.stdio_editable
  const editorPane = editor && config && (
    <McpServerForm
      key={editor.mode === 'edit' ? `edit:${editor.name}` : 'add'}
      mode={editor.mode}
      initialName={editor.mode === 'edit' ? editor.name : undefined}
      initialEntry={editor.mode === 'edit' ? config.servers.find((s) => s.name === editor.name)?.entry : undefined}
      config={config}
      existingNames={config.servers.map((s) => s.name)}
      onSaved={afterServerSaved}
      onCancel={() => setEditor(null)}
    />
  )

  return (
    <>
      {/* Sidebar-footer launcher (CTR-0122 / CTR-0220, PRP-0185): ICON ONLY, sized and
          styled like every other entry in that row. It used to sit in the chat composer
          as an icon plus a VISIBLE "MCP" label; that is dropped -- the row is a strip
          of bare icons, and one entry carrying text would read as a different kind of
          control.

          The NAME is carried three ways, all the same string (v0.166.0, CTR-0220):
          `title` is the hover tooltip every other entry in the row has, `aria-label` is
          the button's only accessible name, and the caller repeats it as the label the
          "..." overflow menu shows. An earlier revision dropped the tooltip here while
          the neighbouring entries kept theirs, which made this one entry the only icon
          in the row that could not be identified by hovering. */}
      <button
        type="button"
        onClick={openModal}
        aria-label="MCP Servers"
        title="MCP Servers"
        className={cn(
          'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors',
          'text-muted-foreground hover:bg-accent hover:text-accent-foreground',
        )}>
        <Plug className="h-4 w-4 shrink-0" />
      </button>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="flex h-[90vh] w-[90vw] max-w-[90vw] flex-col gap-0 p-0">
          <DialogHeader className="border-b px-6 py-4">
            <div className="flex items-start justify-between gap-4 pr-8">
              <div>
                <DialogTitle>MCP Servers</DialogTitle>
                <DialogDescription>
                  Add, edit or remove MCP servers, and enable or disable servers and individual tools. Changes are saved
                  to the MCP config file; a disabled server is disconnected. Use Reload after editing the file by hand.
                </DialogDescription>
              </div>
              <Button
                variant={bridgeOpen ? 'secondary' : 'outline'}
                size="sm"
                className="shrink-0"
                onClick={() => {
                  setEditor(null)
                  setBridgeOpen((v) => !v)
                }}
                disabled={saving}
                data-testid="mcp-bridge-button">
                <Laptop className="mr-1 h-3.5 w-3.5" /> PC Bridge
              </Button>
            </div>
          </DialogHeader>

          <div className="relative flex min-h-0 flex-1">
            {bridgeOpen ? (
              <div className="min-w-0 flex-1 overflow-y-auto p-4">
                <McpBridgePanel onBack={() => setBridgeOpen(false)} />
              </div>
            ) : loading ? (
              <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading...
              </div>
            ) : servers.length === 0 && editor ? (
              <div className="min-w-0 flex-1 overflow-y-auto p-4">{editorPane}</div>
            ) : servers.length === 0 ? (
              /* Empty state (UDR-0068 D5): no MCP servers configured/connected yet. */
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <Plug className="h-8 w-8 text-muted-foreground" />
                <div className="text-sm font-medium">No MCP servers</div>
                <p className="max-w-md text-xs text-muted-foreground">
                  Add a server here, or add it to
                  {configPath ? <code className="mx-1 font-mono">{configPath}</code> : ' the MCP config '}
                  by hand and click Reload to connect it without restarting.
                </p>
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => setEditor({ mode: 'add' })} disabled={!canWrite} title={editTitle}>
                    <Plus className="mr-1 h-3.5 w-3.5" /> Add server
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => setConfirmMode('reload')}>
                    <RefreshCw className="mr-1 h-3.5 w-3.5" /> Reload
                  </Button>
                </div>
              </div>
            ) : (
              <>
                {/* Left: server list */}
                <div className="w-64 shrink-0 overflow-y-auto border-r">
                  <div className="border-b p-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full"
                      onClick={() => setEditor({ mode: 'add' })}
                      disabled={editBlocked}
                      title={editTitle}>
                      <Plus className="mr-1 h-3.5 w-3.5" /> Add server
                    </Button>
                  </div>
                  {servers.map((s) => {
                    const enabledCount = s.tools.filter((t) => t.enabled).length
                    return (
                      <div
                        key={s.name}
                        className={cn(
                          'flex items-center justify-between gap-2 border-b px-3 py-2',
                          selected === s.name && 'bg-accent',
                        )}>
                        <button
                          type="button"
                          onClick={() => {
                            setSelected(s.name)
                            setEditor(null)
                          }}
                          className="flex min-w-0 flex-1 flex-col items-start text-left">
                          <span className="truncate text-sm font-medium">{s.name}</span>
                          <span className="text-[11px] text-muted-foreground">
                            {s.status} - {enabledCount}/{s.tools.length} tools
                          </span>
                        </button>
                        <label className="flex shrink-0 cursor-pointer items-center" title="Enable server (saved)">
                          <input
                            type="checkbox"
                            aria-label={`Enable ${s.name}`}
                            checked={s.enabled}
                            onChange={() => toggleServer(s.name)}
                            className="h-4 w-4"
                          />
                        </label>
                      </div>
                    )
                  })}
                </div>

                {/* Right: selected server detail */}
                <div className="min-w-0 flex-1 overflow-y-auto p-4">
                  {editor ? (
                    editorPane
                  ) : current ? (
                    <>
                      <div className="mb-3 flex items-center justify-between">
                        <div className="min-w-0">
                          <h3 className="truncate text-sm font-semibold">{current.name}</h3>
                          <p className="text-[11px] text-muted-foreground">
                            {current.transport} - {current.status}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {currentEntry && (
                            <>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setEditor({ mode: 'edit', name: current.name })}
                                disabled={editBlocked}
                                title={
                                  currentLocked ? 'stdio servers can be edited only on the server machine' : editTitle
                                }>
                                {currentLocked ? (
                                  <Lock className="mr-1 h-3.5 w-3.5" />
                                ) : (
                                  <Pencil className="mr-1 h-3.5 w-3.5" />
                                )}
                                {currentLocked ? 'View' : 'Edit'}
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setConfirmMode('remove')}
                                disabled={editBlocked}
                                title={editTitle}>
                                <Trash2 className="mr-1 h-3.5 w-3.5" /> Remove
                              </Button>
                            </>
                          )}
                          <label className="flex cursor-pointer items-center gap-1.5 text-xs">
                            <input
                              type="checkbox"
                              checked={current.enabled}
                              onChange={() => toggleServer(current.name)}
                              className="h-4 w-4"
                            />
                            Server enabled
                          </label>
                        </div>
                      </div>
                      {current.status === 'disabled' ? (
                        <p className="text-sm text-muted-foreground">
                          This server is disabled and not connected. Turn it on and Save to connect it.
                        </p>
                      ) : current.status === 'offline' ? (
                        <p className="text-sm text-muted-foreground" data-testid="mcp-bridge-offline">
                          The PC of this server is offline (or does not share the server). It connects by itself when
                          WeDX MCP Bridge on that PC is online; until then chats run without it.
                        </p>
                      ) : !currentLoaded ? (
                        <p className="text-sm text-amber-600 dark:text-amber-500">
                          This server is configured but not connected. Click Reload to connect it.
                        </p>
                      ) : current.tools.length === 0 ? (
                        <p className="text-sm text-muted-foreground">
                          No tools reported (the server may not be connected).
                        </p>
                      ) : (
                        <ul className="space-y-1">
                          {current.tools.map((t) => (
                            <li
                              key={t.name}
                              className={cn(
                                'flex items-start gap-2 rounded-md border p-2',
                                !current.enabled && 'opacity-50',
                              )}>
                              <input
                                type="checkbox"
                                checked={t.enabled && current.enabled && isLoaded(t)}
                                disabled={!current.enabled || !isLoaded(t)}
                                onChange={() => toggleTool(current.name, t.name)}
                                className="mt-0.5 h-4 w-4 shrink-0"
                              />
                              <div className="min-w-0">
                                <div className="font-mono text-sm">{t.name}</div>
                                {t.description && (
                                  <div className="text-[11px] text-muted-foreground">{t.description}</div>
                                )}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  ) : (
                    <p className="text-sm text-muted-foreground">Select a server on the left.</p>
                  )}
                </div>
              </>
            )}

            {/* Save / reload / rebuild overlay + confirmation */}
            {(saving || confirmMode) && (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/80">
                {saving ? (
                  <div className="flex items-center gap-2 text-sm">
                    <Loader2 className="h-5 w-5 animate-spin" />
                    Rebuilding agents...
                  </div>
                ) : (
                  <div className="w-[340px] rounded-lg border bg-background p-4 shadow-lg">
                    <p className="text-sm font-medium">
                      {confirmMode === 'save'
                        ? 'Apply MCP tool changes?'
                        : confirmMode === 'reload'
                          ? 'Reload MCP servers?'
                          : confirmMode === 'remove'
                            ? `Remove ${selected}?`
                            : 'Discard unsaved changes?'}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {confirmMode === 'save'
                        ? 'The selection is saved to the MCP config file and the agents are rebuilt; turning a server on or off reconnects the servers.'
                        : confirmMode === 'reload'
                          ? 'Re-parses the config, reconnects servers, and rebuilds the agents. Unsaved changes are discarded.'
                          : confirmMode === 'remove'
                            ? 'The server is removed from the MCP config file and disconnected. Workflows that name it can no longer reach it.'
                            : 'Your changes have not been saved.'}
                    </p>
                    <div className="mt-3 flex justify-end gap-2">
                      <Button variant="outline" size="sm" onClick={() => setConfirmMode(null)}>
                        Cancel
                      </Button>
                      {confirmMode === 'save' ? (
                        <Button size="sm" onClick={doSave}>
                          Apply
                        </Button>
                      ) : confirmMode === 'reload' ? (
                        <Button size="sm" onClick={doReload}>
                          Reload
                        </Button>
                      ) : confirmMode === 'remove' ? (
                        <Button variant="destructive" size="sm" onClick={doRemove}>
                          Remove
                        </Button>
                      ) : (
                        <Button variant="destructive" size="sm" onClick={resetAndClose}>
                          Discard
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 border-t px-6 py-3">
            <span className="text-xs text-destructive">{error}</span>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={() => setConfirmMode('reload')} disabled={saving || loading}>
                <RefreshCw className="mr-1 h-3.5 w-3.5" /> Reload
              </Button>
              <Button variant="outline" size="sm" onClick={() => handleOpenChange(false)} disabled={saving}>
                Close
              </Button>
              <Button size="sm" onClick={() => setConfirmMode('save')} disabled={!dirty || saving || editor !== null}>
                Save
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
