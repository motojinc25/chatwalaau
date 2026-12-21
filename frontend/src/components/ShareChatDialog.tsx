import { Check, Copy, Loader2, Share2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useShareStatus } from '@/hooks/useShareStatus'
import {
  type CreatedShare,
  createShare,
  fetchThreadShare,
  periodLabel,
  revokeShare,
  type ShareMeta,
  type ShareMode,
  shareUrl,
} from '@/lib/shareApi'

/**
 * Share chat (CTR-0301, FEAT-0098, PRP-0288, UDR-0268).
 *
 * The button sits top-right on /chat, immediately left of Conversation size, on every tier. It is rendered only
 * while sharing is on for this person and the open chat is stored. The dialog shares a SNAPSHOT of the version shown:
 * Public (the link alone) or Key (the link and an access key), for a fixed period. The link and key are shown once;
 * a new link replaces the old one.
 */

function formatDate(value: string | null): string {
  if (!value) return ''
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString()
}

function CopyField({ label, value, testId }: { label: string; value: string; testId: string }) {
  const [copied, setCopied] = useState(false)
  const copy = useCallback(() => {
    void navigator.clipboard?.writeText(value).then(
      () => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1500)
      },
      () => undefined,
    )
  }, [value])
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="flex items-center gap-2">
        <code
          data-testid={testId}
          className="min-w-0 flex-1 break-all rounded-md border bg-muted/40 px-2 py-1.5 text-xs">
          {value}
        </code>
        <Button type="button" variant="outline" size="sm" onClick={copy} aria-label={`Copy ${label.toLowerCase()}`}>
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          <span className="ml-1">{copied ? 'Copied' : 'Copy'}</span>
        </Button>
      </div>
    </div>
  )
}

interface ShareChatDialogProps {
  threadId: string
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function ShareChatDialog({ threadId, open, onOpenChange }: ShareChatDialogProps) {
  const status = useShareStatus()
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [current, setCurrent] = useState<ShareMeta | null>(null)
  const [created, setCreated] = useState<CreatedShare | null>(null)
  const [replacing, setReplacing] = useState(false)
  const [mode, setMode] = useState<ShareMode>('public')
  const [days, setDays] = useState(30)

  const publicAllowed = status?.public_allowed ?? true

  useEffect(() => {
    if (!open) return
    setCreated(null)
    setReplacing(false)
    setError(null)
    setMode(publicAllowed ? 'public' : 'key')
    setDays(status?.default_days ?? 30)
    setLoading(true)
    let alive = true
    fetchThreadShare(threadId)
      .then((share) => {
        if (alive) setCurrent(share)
      })
      .catch((e: Error) => {
        if (alive) setError(e.message)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [open, threadId, publicAllowed, status?.default_days])

  const create = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const result = await createShare(threadId, mode, days)
      setCreated(result)
      setCurrent(result.share)
      setReplacing(false)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }, [threadId, mode, days])

  const stop = useCallback(async () => {
    if (!current) return
    setBusy(true)
    setError(null)
    try {
      await revokeShare(current.id)
      setCurrent(null)
      setCreated(null)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }, [current])

  const showForm = !loading && !created && (!current || current.state === 'expired' || replacing)

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="max-w-lg" data-testid="share-dialog">
        <DialogHeader>
          <DialogTitle>Share chat</DialogTitle>
          <DialogDescription>
            Anyone with the link can read this chat as it is now. They cannot write in it, and later messages are not
            added. Reasoning, tool results and attached files are not shared; attachments show by name only.
          </DialogDescription>
        </DialogHeader>

        {loading && (
          <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading...
          </div>
        )}

        {created && (
          <div className="space-y-3" data-testid="share-created">
            <CopyField label="Link" value={shareUrl(created.url_path)} testId="share-link" />
            {created.key && <CopyField label="Access key" value={created.key} testId="share-key" />}
            <p className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
              {created.key ? 'The link and key are shown only now.' : 'The link is shown only now.'} Copy{' '}
              {created.key ? 'them' : 'it'} before closing. Until {formatDate(created.share.expires_at)}.
            </p>
            {created.key && <p className="text-xs text-muted-foreground">Send the key separately from the link.</p>}
          </div>
        )}

        {!loading && !created && current && current.state === 'active' && !replacing && (
          <div className="space-y-3" data-testid="share-current">
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted-foreground">Kind</dt>
              <dd>{current.mode === 'key' ? 'With access key' : 'Public'}</dd>
              <dt className="text-muted-foreground">Created</dt>
              <dd>{formatDate(current.created_at)}</dd>
              <dt className="text-muted-foreground">Expires</dt>
              <dd>{formatDate(current.expires_at)}</dd>
              <dt className="text-muted-foreground">Views</dt>
              <dd>{current.views}</dd>
            </dl>
            <p className="text-xs text-muted-foreground">
              This chat is shared. The link cannot be shown again; create a new link if it was lost.
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" disabled={busy} onClick={() => setReplacing(true)}>
                Create new link
              </Button>
              <Button variant="destructive" disabled={busy} onClick={() => void stop()}>
                {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
                Stop sharing
              </Button>
            </div>
          </div>
        )}

        {showForm && (
          <div className="space-y-4" data-testid="share-form">
            {replacing && (
              <p className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                The current link stops working when the new one is created.
              </p>
            )}
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">Kind</legend>
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name="share-mode"
                  value="public"
                  checked={mode === 'public'}
                  disabled={!publicAllowed || busy}
                  onChange={() => setMode('public')}
                  className="mt-1"
                />
                <span>
                  Public
                  <span className="block text-xs text-muted-foreground">
                    {publicAllowed
                      ? 'Anyone who has the link can read it.'
                      : 'Public links are turned off by your administrator.'}
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name="share-mode"
                  value="key"
                  checked={mode === 'key'}
                  disabled={busy}
                  onChange={() => setMode('key')}
                  className="mt-1"
                />
                <span>
                  With access key
                  <span className="block text-xs text-muted-foreground">
                    The link asks for a key that you send separately.
                  </span>
                </span>
              </label>
            </fieldset>
            <label className="flex items-center gap-3 text-sm">
              <span className="font-medium">Period</span>
              <select
                aria-label="Period"
                className="h-9 rounded-md border bg-background px-2 text-sm"
                value={days}
                disabled={busy}
                onChange={(e) => setDays(Number(e.target.value))}>
                {(status?.days ?? [1, 7, 30, 90]).map((d) => (
                  <option key={d} value={d}>
                    {periodLabel(d)}
                  </option>
                ))}
              </select>
            </label>
            <div className="flex justify-end gap-2">
              {replacing && (
                <Button variant="ghost" disabled={busy} onClick={() => setReplacing(false)}>
                  Cancel
                </Button>
              )}
              <Button disabled={busy} onClick={() => void create()}>
                {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
                Create link
              </Button>
            </div>
          </div>
        )}

        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </DialogContent>
    </Dialog>
  )
}

interface ShareChatButtonProps {
  threadId: string
  /** The open chat is stored: not temporary, not new without a record, not failed to load. */
  stored: boolean
}

export function ShareChatButton({ threadId, stored }: ShareChatButtonProps) {
  const status = useShareStatus()
  const [open, setOpen] = useState(false)
  if (!status?.enabled || !status.can_share || !stored || !threadId) return null
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8 text-muted-foreground hover:text-foreground"
        onClick={() => setOpen(true)}
        title="Share chat"
        aria-label="Share chat">
        <Share2 className="h-4 w-4" />
      </Button>
      <ShareChatDialog threadId={threadId} open={open} onOpenChange={setOpen} />
    </>
  )
}
