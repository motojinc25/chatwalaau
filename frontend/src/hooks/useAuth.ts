/**
 * Web SPA authentication hook (CTR-0096 v2, PRP-0057, PRP-0110).
 *
 * Wraps the CTR-0094 endpoints (GET /api/auth/status, POST /api/auth/login,
 * POST /api/auth/logout) and exposes a small React state shape. State is
 * NEVER persisted to localStorage / sessionStorage; full reload re-fetches
 * /api/auth/status. The session cookie is HttpOnly and managed by the
 * browser -- JavaScript cannot read it (by design).
 *
 * PRP-0110 / UDR-0088 D1+D2: subscribes to the AUTH_REQUIRED signal raised by
 * the 401 fetch interceptor and exposes `reauthRequired` so a modal dialog can
 * re-authenticate over the preserved application state. A mid-session 401 does
 * NOT flip `authenticated` -- flipping it would make AuthGuard unmount the
 * protected subtree through <Navigate>, destroying exactly the state we are
 * trying to keep. `hasEverAuthenticated` latches the boot-vs-mid-session
 * distinction for AuthGuard; an explicit logout resets it so the guard resumes
 * its normal redirect.
 *
 * PRP-0276 / CTR-0096 v5: Microsoft Entra ID. `signInWithMicrosoft` leaves the page for Microsoft (login page);
 * `reauthWithMicrosoft` opens a popup and waits for it over a BroadcastChannel, confirmed by polling
 * /api/auth/status, because Microsoft's COOP can cut `window.opener` and `closed`. When somebody else signs in,
 * the page reloads so one person's draft never goes to another (UDR-0256 D11).
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { subscribeAuthRequired } from '@/lib/auth-fetch'

export type AuthMode = 'open' | 'api-key-only' | 'login-required'

/** Browser sign-in methods the server offers (CTR-0094 v8). */
export interface SignInMethods {
  password: boolean
  entra: boolean
}

/** Outcome of a Microsoft sign-in in a popup. */
export type MicrosoftResult = { ok: true } | { ok: false; reason: 'blocked' | 'timeout' | string }

/** BroadcastChannel the popup posts to (backend `app.auth.entra.CHANNEL`). */
export const AUTH_CHANNEL = 'chatwalaau-auth'
const ENTRA_LOGIN_URL = '/api/auth/entra/login'
const ENTRA_LOGOUT_URL = '/api/auth/entra/logout'
const POPUP_POLL_MS = 2000
const POPUP_TIMEOUT_MS = 5 * 60 * 1000

export interface AuthState {
  mode: AuthMode | null
  authenticated: boolean
  username: string | null
  /** PRP-0068 / CTR-0094 v5: running backend app version. null when the backend omits it. */
  version: string | null
  loading: boolean
  /**
   * PRP-0110 / UDR-0088 D2: true once this page lifetime has observed an
   * authenticated session. AuthGuard redirects to /login only while false, so a
   * mid-session auth loss raises the dialog instead of unmounting the app.
   */
  hasEverAuthenticated: boolean
  /** PRP-0110 / UDR-0088 D1: a 401 was intercepted; render ReauthDialog. */
  reauthRequired: boolean
  /**
   * PRP-0112 / UDR-0092 D1: the last `GET /api/auth/status` could not reach the
   * server (network error, not an HTTP status). Distinct from every auth state --
   * "we could not reach the server" is NOT "the server says you are fine".
   */
  backendUnreachable: boolean
  /** PRP-0276: the offered sign-in methods (both false before the first status). */
  methods: SignInMethods
  /** PRP-0276: `password` or `entra` for the current (or last) session. */
  method: string | null
  /** PRP-0276: sign-out also leaves Entra (ENTRA_SIGN_OUT). */
  entraSignOut: boolean
  /** PRP-0277: `admin` or `user` for an Entra session; null otherwise (nothing is hidden). */
  role: string | null
  /** PRP-0277: `<tid>:<oid>` of the signed-in Entra person; compared with a chat's `created_by.id`. */
  userId: string | null
}

export type LoginResult = { ok: true } | { ok: false; reason: 'invalid-credentials' | 'disabled' | 'network' }

export interface AuthActions {
  login: (username: string, password: string) => Promise<LoginResult>
  /** Ends the session; resolves to the address to open next (`/login`, or Entra's sign-out). */
  logout: () => Promise<string>
  refresh: () => Promise<void>
  /** Leave for Microsoft and come back to `returnTo` (login page). */
  signInWithMicrosoft: (returnTo: string) => void
  /** Sign in with Microsoft in a popup, keeping this page (session expired). */
  reauthWithMicrosoft: () => Promise<MicrosoftResult>
}

/** The username to prefill in ReauthDialog: the last one we saw authenticated. */
export type ReauthUsername = string | null

interface StatusPayload {
  mode: AuthMode
  authenticated: boolean
  username: string | null
  /** Optional in older backend builds; null when absent (PRP-0068, CTR-0094 v5). */
  version?: string
  /** CTR-0094 v8 (PRP-0276); absent in older backend builds. */
  methods?: SignInMethods
  method?: string | null
  user_id?: string | null
  entra_sign_out?: boolean
  /** CTR-0094 v9 (PRP-0277). */
  role?: string | null
}

/** Who a status describes, to notice that somebody else signed in (UDR-0256 D11). */
function identityOf(payload: StatusPayload): string | null {
  if (!payload.authenticated) return null
  return `${payload.method ?? ''}:${payload.user_id ?? payload.username ?? ''}`
}

const STATUS_URL = '/api/auth/status'
const LOGIN_URL = '/api/auth/login'
const LOGOUT_URL = '/api/auth/logout'

async function fetchStatus(): Promise<StatusPayload | null> {
  try {
    const res = await fetch(STATUS_URL, { credentials: 'same-origin' })
    if (!res.ok) return null
    return (await res.json()) as StatusPayload
  } catch {
    return null
  }
}

export function useAuth(): AuthState & AuthActions {
  const [state, setState] = useState<AuthState>({
    mode: null,
    authenticated: false,
    username: null,
    version: null,
    loading: true,
    hasEverAuthenticated: false,
    reauthRequired: false,
    backendUnreachable: false,
    methods: { password: false, entra: false },
    method: null,
    entraSignOut: false,
    role: null,
    userId: null,
  })
  // The last signed-in identity seen by this page, kept across a session loss.
  const identityRef = useRef<string | null>(null)
  const stateRef = useRef(state)
  stateRef.current = state

  const refresh = useCallback(async () => {
    const payload = await fetchStatus()
    if (payload === null) {
      // PRP-0112 / UDR-0092 D1: an unreachable backend MUST NOT be reported as an
      // authenticated session.
      //
      // This branch used to synthesize `mode: 'open', authenticated: true` -- a
      // well-intentioned lie (it kept users off /login when the backend was down)
      // that made AuthGuard render the full chat UI against a dead server. The user
      // then saw an empty session list, no model selector, no settings icon, and
      // sends that silently failed, with nothing anywhere naming the real cause.
      //
      // The honest state is `backendUnreachable`. BootGate (CTR-0096 v3) holds the
      // app behind a readiness indicator while this is true at boot, so the /login
      // trap the old fallback guarded against is now unreachable by construction:
      // an unreachable backend never gets as far as AuthGuard.
      setState((prev) => ({
        ...prev,
        backendUnreachable: true,
        loading: false,
      }))
      return
    }
    const identity = identityOf(payload)
    if (identity !== null) identityRef.current = identity
    setState((prev) => ({
      ...prev,
      methods: payload.methods ?? { password: payload.mode === 'login-required', entra: false },
      method: payload.authenticated ? (payload.method ?? null) : prev.method,
      entraSignOut: payload.entra_sign_out === true,
      role: payload.authenticated ? (payload.role ?? null) : prev.role,
      userId: payload.authenticated ? (payload.user_id ?? null) : prev.userId,
      // The server answered, so whatever we thought before, it is reachable now.
      backendUnreachable: false,
      mode: payload.mode,
      authenticated: payload.authenticated,
      // /api/auth/status omits the username when the session is gone. Retain the
      // last known one so ReauthDialog can prefill it (PRP-0110).
      username: payload.authenticated ? payload.username : (payload.username ?? prev.username),
      version: payload.version && payload.version.length > 0 ? payload.version : null,
      loading: false,
      // Latch (UDR-0088 D2) and clear the dialog once the session is live again.
      hasEverAuthenticated: prev.hasEverAuthenticated || payload.authenticated,
      reauthRequired: payload.authenticated ? false : prev.reauthRequired,
    }))
  }, [])

  const login = useCallback(
    async (username: string, password: string): Promise<LoginResult> => {
      try {
        const res = await fetch(LOGIN_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password }),
        })
        if (res.status === 204) {
          await refresh()
          return { ok: true }
        }
        if (res.status === 401) return { ok: false, reason: 'invalid-credentials' }
        if (res.status === 503) return { ok: false, reason: 'disabled' }
        return { ok: false, reason: 'network' }
      } catch {
        return { ok: false, reason: 'network' }
      }
    },
    [refresh],
  )

  const logout = useCallback(async (): Promise<string> => {
    const leaveEntra = stateRef.current.entraSignOut && stateRef.current.method === 'entra'
    try {
      await fetch(LOGOUT_URL, { method: 'POST', credentials: 'same-origin' })
    } catch {
      // Best-effort logout; cookie may already be gone.
    }
    identityRef.current = null
    setState((prev) => ({
      ...prev,
      mode: 'login-required',
      authenticated: false,
      username: null,
      version: prev.version,
      loading: false,
      // An explicit sign-out returns the SPA to a boot-like state, so AuthGuard
      // resumes its normal /login redirect rather than raising the dialog.
      hasEverAuthenticated: false,
      reauthRequired: false,
      // A successful logout proves the backend answered.
      backendUnreachable: false,
    }))
    return leaveEntra ? ENTRA_LOGOUT_URL : '/login'
  }, [])

  const signInWithMicrosoft = useCallback((returnTo: string) => {
    window.location.assign(`${ENTRA_LOGIN_URL}?return_to=${encodeURIComponent(returnTo)}`)
  }, [])

  const reauthWithMicrosoft = useCallback((): Promise<MicrosoftResult> => {
    const previous = identityRef.current
    const popup = window.open(`${ENTRA_LOGIN_URL}?popup=true`, 'chatwalaau-signin', 'popup,width=520,height=700')
    if (!popup) return Promise.resolve({ ok: false, reason: 'blocked' })
    return new Promise((resolve) => {
      let finished = false
      let channel: BroadcastChannel | null = null
      const finish = (result: MicrosoftResult) => {
        if (finished) return
        finished = true
        window.clearInterval(poll)
        window.clearTimeout(timeout)
        channel?.close()
        resolve(result)
      }
      const check = async () => {
        const payload = await fetchStatus()
        if (finished || !payload?.authenticated) return
        const identity = identityOf(payload)
        if (previous !== null && identity !== previous) {
          // Somebody else signed in: never hand them this page's draft (UDR-0256 D11).
          window.location.reload()
          return
        }
        await refresh()
        finish({ ok: true })
      }
      try {
        channel = new BroadcastChannel(AUTH_CHANNEL)
        channel.onmessage = (event: MessageEvent<{ type?: string; reason?: string }>) => {
          if (event.data?.type === 'signed-in') void check()
          else if (event.data?.type === 'sign-in-failed') finish({ ok: false, reason: event.data.reason ?? 'failed' })
        }
      } catch {
        channel = null
      }
      const poll = window.setInterval(() => void check(), POPUP_POLL_MS)
      const timeout = window.setTimeout(() => finish({ ok: false, reason: 'timeout' }), POPUP_TIMEOUT_MS)
    })
  }, [refresh])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // PRP-0110 / UDR-0088 D1: a 401 raises the dialog. `authenticated` is left
  // untouched on purpose -- flipping it would unmount the protected subtree via
  // AuthGuard's <Navigate> and destroy the state the dialog exists to preserve.
  useEffect(
    () =>
      subscribeAuthRequired(() => {
        setState((prev) => (prev.reauthRequired ? prev : { ...prev, reauthRequired: true }))
      }),
    [],
  )

  return { ...state, login, logout, refresh, signInWithMicrosoft, reauthWithMicrosoft }
}
