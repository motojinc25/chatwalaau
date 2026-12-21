/**
 * Chat sharing client (CTR-0301 over CTR-0300, PRP-0288, UDR-0268).
 *
 * Management calls go to /api/shares with the page's own credential. The shared view reads /api/shared with
 * `credentials: 'omit'`: the link token, and for a Key share the X-Share-Key header, is all it sends.
 */

export type ShareMode = 'public' | 'key'

export interface ShareStatus {
  enabled: boolean
  can_share: boolean
  public_allowed: boolean
  days: number[]
  default_days: number
}

export interface ShareMeta {
  id: string
  thread_id: string
  title: string
  mode: ShareMode
  created_at: string
  expires_at: string
  state: 'active' | 'expired'
  views: number
  last_viewed_at: string | null
  message_count: number
  image_count: number
  created_by: { id: string; name: string } | null
}

export interface CreatedShare {
  share: ShareMeta
  url_path: string
  key?: string
}

export interface SharedMessage {
  role: 'user' | 'assistant'
  text: string
  attachments: { name: string }[]
  images: { name: string }[]
  tools: string[]
  speaker?: string
}

export interface SharedChat {
  title: string
  mode: ShareMode
  created_at: string
  expires_at: string
  messages: SharedMessage[]
}

export class ShareError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfter: number | null = null,
  ) {
    super(message)
  }
}

async function failure(res: Response): Promise<ShareError> {
  let code = ''
  let message = `Request failed (${res.status})`
  try {
    const body = await res.json()
    const detail = body?.detail
    if (detail && typeof detail === 'object') {
      if (typeof detail.error === 'string') code = detail.error
      if (typeof detail.message === 'string') message = detail.message
    } else if (typeof detail === 'string') {
      message = detail
    } else if (Array.isArray(detail)) {
      message = 'The request was not valid.'
    }
  } catch {
    // keep the generic message
  }
  const retry = Number(res.headers.get('Retry-After'))
  return new ShareError(res.status, code, message, Number.isFinite(retry) && retry > 0 ? retry : null)
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw await failure(res)
  return (await res.json()) as T
}

export async function fetchShareStatus(): Promise<ShareStatus> {
  return json(await fetch('/api/shares/status', { credentials: 'same-origin' }))
}

export async function fetchThreadShare(threadId: string): Promise<ShareMeta | null> {
  const body = await json<{ share: ShareMeta | null }>(
    await fetch(`/api/shares/thread/${encodeURIComponent(threadId)}`, { credentials: 'same-origin' }),
  )
  return body.share
}

export async function createShare(threadId: string, mode: ShareMode, days: number): Promise<CreatedShare> {
  return json(
    await fetch('/api/shares', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thread_id: threadId, mode, days }),
    }),
  )
}

export async function revokeShare(id: string): Promise<void> {
  await json(await fetch(`/api/shares/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'same-origin' }))
}

export async function listShares(): Promise<ShareMeta[]> {
  return (await json<{ shares: ShareMeta[] }>(await fetch('/api/shares', { credentials: 'same-origin' }))).shares
}

export async function revokeShares(request: { ids: string[] } | { all: true }): Promise<number> {
  const body = await json<{ revoked: number }>(
    await fetch('/api/shares/revoke', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    }),
  )
  return body.revoked
}

function keyHeaders(key: string | null): HeadersInit {
  return key ? { 'X-Share-Key': key } : {}
}

export async function fetchSharedChat(token: string, key: string | null): Promise<SharedChat> {
  return json(
    await fetch(`/api/shared/${encodeURIComponent(token)}`, {
      credentials: 'omit',
      cache: 'no-store',
      headers: keyHeaders(key),
    }),
  )
}

export async function fetchSharedImage(token: string, name: string, key: string | null): Promise<Blob> {
  const res = await fetch(`/api/shared/${encodeURIComponent(token)}/images/${encodeURIComponent(name)}`, {
    credentials: 'omit',
    cache: 'no-store',
    headers: keyHeaders(key),
  })
  if (!res.ok) throw await failure(res)
  return res.blob()
}

export function shareUrl(urlPath: string): string {
  return `${window.location.origin}${urlPath}`
}

export function periodLabel(days: number): string {
  return days === 1 ? '1 day' : `${days} days`
}
