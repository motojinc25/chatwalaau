import { Laptop, Loader2, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { detailMessage } from './McpServerForm'

/**
 * The PC Bridge panel of the MCP modal (CTR-0122 v4, CTR-0291, PRP-0269, UDR-0250).
 *
 * A PC running WeDX MCP Bridge pairs by showing a code; an administrator types it here
 * and approves it. The device list shows which PCs are online and which MCP servers each
 * one shares. Revoking a PC closes its connection at once. The hub is off unless the
 * backend sets MCP_BRIDGE_ENABLED=true.
 */

export interface BridgeDevice {
  id: string
  name: string
  online: boolean
  servers: { id: string; title: string }[]
  client_name?: string
  client_version?: string
  os?: string
  created_at?: string
  last_seen_at?: string
}

export interface BridgeDevicesView {
  enabled: boolean
  devices: BridgeDevice[]
  pending: { user_code: string; client_name: string; os: string; expires_in: number }[]
}

export async function fetchBridgeDevices(): Promise<BridgeDevicesView | null> {
  try {
    const res = await fetch('/api/mcp/bridge/devices')
    if (!res.ok) return null
    return (await res.json()) as BridgeDevicesView
  } catch {
    return null
  }
}

export function McpBridgePanel({ onBack }: { onBack: () => void }) {
  const uid = useId()
  const [view, setView] = useState<BridgeDevicesView | null>(null)
  const [loading, setLoading] = useState(true)
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const v = await fetchBridgeDevices()
    setView(v)
    setLoading(false)
    if (!v) setError('The PC Bridge list could not be loaded')
  }, [])

  useEffect(() => {
    void refresh()
    // Presence changes while the panel is open (a PC comes online after approval).
    const timer = window.setInterval(() => void refresh(), 3000)
    return () => window.clearInterval(timer)
  }, [refresh])

  const post = async (path: string, body: unknown, ok: string) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        const detail = detailMessage(json, 'The request failed')
        throw new Error(
          detail === 'code_not_found' ? 'No pending code matches. Check the code shown on the PC.' : detail,
        )
      }
      setView(json as BridgeDevicesView)
      setCode('')
      setName('')
      setNotice(ok)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The request failed')
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (id: string) => {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/mcp/bridge/devices/${encodeURIComponent(id)}`, { method: 'DELETE' })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(detailMessage(json, 'Revoking failed'))
      setView(json as BridgeDevicesView)
      setConfirmRevoke(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Revoking failed')
    } finally {
      setBusy(false)
    }
  }

  const codeOk = code.replace(/[-\s]/g, '').length === 8

  return (
    <div className="space-y-4" data-testid="mcp-bridge-panel">
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Laptop className="h-4 w-4" /> PC Bridge
        </h3>
        <Button variant="outline" size="sm" onClick={onBack}>
          Back to servers
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        WeDX MCP Bridge runs on a PC and lets this ChatWalaau use the MCP servers there (for example Blender). The PC
        connects out; it opens no port. Tools run without asking, so the PC owner decides on the PC which servers and
        tools are shared.
      </p>

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading...
        </div>
      ) : view && !view.enabled ? (
        <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs" data-testid="mcp-bridge-off">
          The PC Bridge is off. Set <code className="font-mono">MCP_BRIDGE_ENABLED=true</code> in the backend .env and
          restart to pair PCs.
        </p>
      ) : (
        <div className="space-y-2 rounded-md border p-3">
          <div className="text-xs font-medium">Approve a PC</div>
          <p className="text-[11px] text-muted-foreground">
            In WeDX MCP Bridge on the PC, add this ChatWalaau's address under Hubs and choose Pair. Type the code it
            shows.
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <label htmlFor={`${uid}-code`} className="text-[11px]">
                Code
              </label>
              <Input
                id={`${uid}-code`}
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase())}
                placeholder="ABCD-EFGH"
                className="w-36 font-mono"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor={`${uid}-name`} className="text-[11px]">
                PC name (optional)
              </label>
              <Input
                id={`${uid}-name`}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Studio PC"
                className="w-48"
              />
            </div>
            <Button
              size="sm"
              disabled={!codeOk || busy}
              onClick={() =>
                post(
                  '/api/mcp/bridge/approve',
                  { user_code: code, name },
                  'Approved. The PC connects in a few seconds.',
                )
              }>
              Approve
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!codeOk || busy}
              onClick={() => post('/api/mcp/bridge/deny', { user_code: code }, 'Denied.')}>
              Deny
            </Button>
          </div>
          {view && view.pending.length > 0 && (
            <p className="text-[11px] text-muted-foreground">
              Waiting:{' '}
              {view.pending.map((p) => `${p.user_code} (${p.client_name || 'a bridge'}, ${p.os || '?'})`).join(', ')}
            </p>
          )}
        </div>
      )}

      {notice && <p className="text-xs text-emerald-600">{notice}</p>}
      {error && <p className="text-xs text-destructive">{error}</p>}

      <div className="space-y-2">
        <div className="text-xs font-medium">Paired PCs</div>
        {!view || view.devices.length === 0 ? (
          <p className="text-xs text-muted-foreground">No PC is paired yet.</p>
        ) : (
          <ul className="space-y-2" data-testid="mcp-bridge-devices">
            {view.devices.map((d) => (
              <li key={d.id} className="rounded-md border p-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-medium">{d.name}</span>{' '}
                    <span
                      className={cn(
                        'ml-1 rounded px-1.5 py-0.5 text-[10px]',
                        d.online ? 'bg-emerald-500/15 text-emerald-700' : 'bg-muted text-muted-foreground',
                      )}>
                      {d.online ? 'online' : 'offline'}
                    </span>
                    <div className="text-[11px] text-muted-foreground">
                      {[d.client_name, d.client_version, d.os].filter(Boolean).join(' / ')}
                      {d.last_seen_at ? ` - last seen ${d.last_seen_at}` : ''}
                    </div>
                    <div className="text-[11px]">
                      Shared servers:{' '}
                      {d.servers.length ? (
                        d.servers.map((s) => (
                          <code key={s.id} className="mr-1 font-mono">
                            {s.id}
                          </code>
                        ))
                      ) : (
                        <span className="text-muted-foreground">
                          {d.online ? 'none yet (choose them on the PC)' : '-'}
                        </span>
                      )}
                    </div>
                  </div>
                  {confirmRevoke === d.id ? (
                    <div className="flex shrink-0 gap-1">
                      <Button variant="destructive" size="sm" disabled={busy} onClick={() => revoke(d.id)}>
                        Revoke
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => setConfirmRevoke(null)}>
                        Keep
                      </Button>
                    </div>
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setConfirmRevoke(d.id)}
                      aria-label={`Revoke ${d.name}`}>
                      <Trash2 className="mr-1 h-3.5 w-3.5" /> Revoke
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="text-[11px] text-muted-foreground">
          To use a shared server in chat, Add server and choose the kind PC (WeDX MCP Bridge).
        </p>
      </div>
    </div>
  )
}
