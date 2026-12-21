import { Link2, Loader2, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { listShares, revokeShares, type ShareMeta } from '@/lib/shareApi'

/**
 * Shared Links (CTR-0301, CTR-0220 v4, FEAT-0098, PRP-0288, UDR-0268 D5).
 *
 * The administrator's list of every shared chat link, launched from the sidebar footer (after Token Usage). The
 * caller renders it only on a wide screen, for a non-User, while sharing is on. A row shows the chat, who shared it,
 * the kind, the dates, the views and the state; Stop selected stops the checked links and Stop all stops every link
 * after `STOP ALL` is typed.
 */

const CONFIRM_ALL = 'STOP ALL'

function formatDate(value: string | null): string {
  if (!value) return ''
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString()
}

export function SharedLinksManager() {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [shares, setShares] = useState<ShareMeta[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [typed, setTyped] = useState('')

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const rows = await listShares()
      setShares(rows)
      setSelected((prev) => new Set([...prev].filter((id) => rows.some((r) => r.id === id))))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    setNotice(null)
    setConfirming(false)
    setTyped('')
    setSelected(new Set())
    void refresh()
  }, [open, refresh])

  const stop = useCallback(
    async (request: { ids: string[] } | { all: true }) => {
      setBusy(true)
      setError(null)
      try {
        const n = await revokeShares(request)
        setNotice(`Stopped ${n} link${n === 1 ? '' : 's'}.`)
        setConfirming(false)
        setTyped('')
        setSelected(new Set())
        await refresh()
      } catch (e) {
        setError((e as Error).message)
      } finally {
        setBusy(false)
      }
    },
    [refresh],
  )

  const allChecked = shares.length > 0 && selected.size === shares.length
  const toggleAll = useCallback(() => {
    setSelected(allChecked ? new Set() : new Set(shares.map((s) => s.id)))
  }, [allChecked, shares])
  const toggle = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])
  const activeCount = useMemo(() => shares.filter((s) => s.state === 'active').length, [shares])

  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="h-6 w-6 shrink-0 text-muted-foreground"
        onClick={() => setOpen(true)}
        aria-label="Shared Links"
        title="Shared Links">
        <Link2 className="h-4 w-4" />
      </Button>
      <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <DialogContent className="flex h-[80vh] w-[90vw] max-w-5xl flex-col gap-3" data-testid="shared-links">
          <DialogHeader>
            <DialogTitle>Shared Links</DialogTitle>
            <DialogDescription>
              Every read-only chat link on this server. {activeCount} active, {shares.length - activeCount} expired.
              Stopping a link makes it answer "does not exist" at once.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" disabled={loading || busy} onClick={() => void refresh()}>
              <RefreshCw className="mr-1 h-3.5 w-3.5" /> Refresh
            </Button>
            <div className="flex-1" />
            <Button
              variant="outline"
              size="sm"
              disabled={busy || selected.size === 0}
              onClick={() => void stop({ ids: [...selected] })}>
              Stop selected ({selected.size})
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={busy || shares.length === 0}
              onClick={() => setConfirming(true)}>
              Stop all
            </Button>
          </div>
          {confirming && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
              <span>
                Stop all {shares.length} links? Type <strong>{CONFIRM_ALL}</strong> to confirm.
              </span>
              <Input
                aria-label="Type STOP ALL to confirm"
                className="h-8 w-40"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
              />
              <Button
                variant="destructive"
                size="sm"
                disabled={busy || typed !== CONFIRM_ALL}
                onClick={() => void stop({ all: true })}>
                {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
                Stop all links
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </div>
          )}
          {notice && <p className="text-sm text-muted-foreground">{notice}</p>}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="min-h-0 flex-1 overflow-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-muted/60 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="w-8 px-2 py-2">
                    <input type="checkbox" aria-label="Select all" checked={allChecked} onChange={toggleAll} />
                  </th>
                  <th className="px-2 py-2">Chat</th>
                  <th className="px-2 py-2">Shared by</th>
                  <th className="px-2 py-2">Kind</th>
                  <th className="px-2 py-2">Created</th>
                  <th className="px-2 py-2">Expires</th>
                  <th className="px-2 py-2 text-right">Views</th>
                  <th className="px-2 py-2">State</th>
                </tr>
              </thead>
              <tbody>
                {shares.map((s) => (
                  <tr key={s.id} className="border-t" data-share-id={s.id}>
                    <td className="px-2 py-1.5">
                      <input
                        type="checkbox"
                        aria-label={`Select ${s.title || s.thread_id}`}
                        checked={selected.has(s.id)}
                        onChange={() => toggle(s.id)}
                      />
                    </td>
                    <td className="max-w-64 truncate px-2 py-1.5" title={s.thread_id}>
                      {s.title || '(untitled)'}
                    </td>
                    <td className="max-w-48 truncate px-2 py-1.5">{s.created_by?.name ?? 'This server'}</td>
                    <td className="px-2 py-1.5">{s.mode === 'key' ? 'Key' : 'Public'}</td>
                    <td className="whitespace-nowrap px-2 py-1.5">{formatDate(s.created_at)}</td>
                    <td className="whitespace-nowrap px-2 py-1.5">{formatDate(s.expires_at)}</td>
                    <td className="px-2 py-1.5 text-right">{s.views}</td>
                    <td className="px-2 py-1.5">{s.state === 'active' ? 'Active' : 'Expired'}</td>
                  </tr>
                ))}
                {!loading && shares.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-2 py-8 text-center text-muted-foreground">
                      No shared links.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
