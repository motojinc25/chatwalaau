import { Eye, KeyRound, Loader2, Paperclip, Wrench } from 'lucide-react'
import { type FormEvent, useCallback, useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { WorkspaceLinkProvider } from '@/components/WorkspaceFileLink'
import { fetchSharedChat, fetchSharedImage, type SharedChat, type SharedMessage, ShareError } from '@/lib/shareApi'

/**
 * A shared chat, read only (CTR-0301, FEAT-0098, PRP-0288, UDR-0268).
 *
 * Outside AuthGuard: whoever has the link reads the snapshot without signing in. Nothing here sends cookies or calls
 * a credentialed API; a Key link asks for its access key and sends it in X-Share-Key. There is no composer, no
 * action and no sidebar. While mounted the page asks the browser not to send its address as a Referer.
 */

type View =
  | { kind: 'loading' }
  | { kind: 'key'; error: string | null }
  | { kind: 'ready'; chat: SharedChat }
  | { kind: 'error'; title: string; message: string }

/** Workspace links cannot open here: no explorer, no credential. */
const NO_WORKSPACE = { available: false }

function useNoReferrer() {
  useEffect(() => {
    const meta = document.createElement('meta')
    meta.name = 'referrer'
    meta.content = 'no-referrer'
    document.head.appendChild(meta)
    const robots = document.createElement('meta')
    robots.name = 'robots'
    robots.content = 'noindex, nofollow'
    document.head.appendChild(robots)
    return () => {
      meta.remove()
      robots.remove()
    }
  }, [])
}

function errorView(e: unknown): View {
  if (e instanceof ShareError) {
    if (e.status === 410)
      return { kind: 'error', title: 'This link has expired', message: 'Ask the person who shared it for a new link.' }
    if (e.status === 429) {
      const wait = e.retryAfter ?? 60
      return { kind: 'key', error: `Too many attempts. Try again in ${wait} seconds.` }
    }
    if (e.code === 'key_required') return { kind: 'key', error: null }
    if (e.code === 'key_invalid') return { kind: 'key', error: 'That key is not right.' }
    if (e.status === 404)
      return {
        kind: 'error',
        title: 'This link does not exist or was stopped',
        message: 'Check the link, or ask for a new one.',
      }
  }
  return { kind: 'error', title: 'The shared chat could not be loaded', message: 'Try again in a moment.' }
}

function SharedImage({ token, name, accessKey }: { token: string; name: string; accessKey: string | null }) {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let created: string | null = null
    let alive = true
    fetchSharedImage(token, name, accessKey)
      .then((blob) => {
        if (!alive) return
        created = URL.createObjectURL(blob)
        setUrl(created)
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
      if (created) URL.revokeObjectURL(created)
    }
  }, [token, name, accessKey])
  if (failed) return <div className="text-xs text-muted-foreground">Image unavailable</div>
  if (!url) return <div className="h-40 w-40 animate-pulse rounded-md bg-muted" />
  return (
    <a href={url} target="_blank" rel="noreferrer noopener">
      <img src={url} alt={name} className="max-h-80 max-w-full rounded-md border" />
    </a>
  )
}

function Chip({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-full border bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground">
      {icon}
      <span className="truncate">{children}</span>
    </span>
  )
}

function SharedMessageView({
  message,
  token,
  accessKey,
}: {
  message: SharedMessage
  token: string
  accessKey: string | null
}) {
  const user = message.role === 'user'
  return (
    <div data-shared-role={message.role} className={user ? 'flex flex-col items-end gap-1' : 'flex flex-col gap-2'}>
      {message.speaker && <div className="text-xs font-medium text-muted-foreground">{message.speaker}</div>}
      {message.attachments.length > 0 && (
        <div className="flex flex-wrap justify-end gap-1">
          {message.attachments.map((a, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: two attachments may share a name; a snapshot never reorders
            <Chip key={`${a.name}-${i}`} icon={<Paperclip className="h-3 w-3" />}>
              {a.name}
            </Chip>
          ))}
        </div>
      )}
      {message.tools.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {message.tools.map((t) => (
            <Chip key={t} icon={<Wrench className="h-3 w-3" />}>
              {t}
            </Chip>
          ))}
        </div>
      )}
      {message.text.trim() &&
        (user ? (
          <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-muted px-4 py-2 text-sm">
            {message.text}
          </div>
        ) : (
          <div className="min-w-0 text-sm">
            <MarkdownRenderer content={message.text} />
          </div>
        ))}
      {message.images.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {message.images.map((img) => (
            <SharedImage key={img.name} token={token} name={img.name} accessKey={accessKey} />
          ))}
        </div>
      )}
    </div>
  )
}

export function SharedChatPage() {
  const { token = '' } = useParams()
  const [view, setView] = useState<View>({ kind: 'loading' })
  const [accessKey, setAccessKey] = useState<string | null>(null)
  const [typed, setTyped] = useState('')
  const [opening, setOpening] = useState(false)
  useNoReferrer()

  const load = useCallback(
    async (key: string | null) => {
      try {
        const chat = await fetchSharedChat(token, key)
        setAccessKey(key)
        setView({ kind: 'ready', chat })
      } catch (e) {
        setView(errorView(e))
      }
    },
    [token],
  )

  useEffect(() => {
    document.title = 'Shared chat - ChatWalaʻau'
    void load(null)
  }, [load])

  const submit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault()
      if (!typed.trim()) return
      setOpening(true)
      await load(typed.trim())
      setOpening(false)
    },
    [typed, load],
  )

  if (view.kind === 'loading') {
    return (
      <div className="flex h-screen items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading shared chat...
      </div>
    )
  }

  if (view.kind === 'error') {
    return (
      <div
        className="flex h-screen flex-col items-center justify-center gap-2 px-6 text-center"
        data-testid="shared-error">
        <h1 className="text-xl font-semibold">{view.title}</h1>
        <p className="text-sm text-muted-foreground">{view.message}</p>
      </div>
    )
  }

  if (view.kind === 'key') {
    return (
      <div className="flex h-screen items-center justify-center px-6">
        <form onSubmit={(e) => void submit(e)} className="w-full max-w-sm space-y-3" data-testid="shared-key-form">
          <div className="flex items-center gap-2">
            <KeyRound className="h-5 w-5 text-muted-foreground" />
            <h1 className="text-lg font-semibold">This shared chat needs an access key</h1>
          </div>
          <p className="text-sm text-muted-foreground">Enter the key you received with the link.</p>
          <Input
            aria-label="Access key"
            placeholder="XXXX-XXXX-XXXX"
            autoComplete="off"
            spellCheck={false}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoFocus
          />
          {view.error && (
            <p role="alert" className="text-sm text-destructive">
              {view.error}
            </p>
          )}
          <Button type="submit" className="w-full" disabled={opening || !typed.trim()}>
            {opening ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
            Open
          </Button>
        </form>
      </div>
    )
  }

  const { chat } = view
  return (
    <WorkspaceLinkProvider value={NO_WORKSPACE}>
      <div className="h-screen overflow-y-auto" data-testid="shared-chat">
        <header className="sticky top-0 z-10 border-b bg-background/95 backdrop-blur">
          <div className="mx-auto flex max-w-3xl flex-col gap-0.5 px-4 py-3">
            <h1 className="truncate text-base font-semibold">{chat.title || 'Shared chat'}</h1>
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <Eye className="h-3.5 w-3.5" />
              <span>Shared chat (read only) - until {new Date(chat.expires_at).toLocaleDateString()}</span>
            </div>
          </div>
        </header>
        <main className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-6">
          {chat.messages.map((m, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a snapshot never reorders
            <SharedMessageView key={i} message={m} token={token} accessKey={accessKey} />
          ))}
        </main>
        <footer className="mx-auto max-w-3xl px-4 pb-8 text-center text-xs text-muted-foreground">
          Shared from ChatWalaʻau. This is a copy of the chat at the time it was shared.
        </footer>
      </div>
    </WorkspaceLinkProvider>
  )
}

export default SharedChatPage
