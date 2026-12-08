"""Web Authentication REST API (CTR-0094, PRP-0057).

Provides four endpoints for the SPA web auth lane:

- ``POST /api/auth/login``  (unauth) -- exchange ID/PW for an opaque session cookie
- ``POST /api/auth/logout`` (auth via CTR-0083) -- revoke the current session
- ``GET  /api/auth/me``     (auth via CTR-0083) -- inspect the current session
- ``GET  /api/auth/status`` (unauth) -- SPA bootstrap mode discovery

``POST /api/auth/login`` is the only mutating endpoint on the backend
that does NOT consume CTR-0083. Documented exception per CTR-0063 v4.
The contract itself still consumes CTR-0083 (for logout / me), so the
contract-level invariant remains green.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
import logging
import time
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field

from app.auth import Identity, audit, is_client_loopback, verify_api_key, verify_key_admin
from app.auth.password import (
    ParsedPasswordHash,
    parse_password_hash,
    verify_password,
)
from app.auth.session_store import PASSWORD, get_session_store
from app.core.config import settings
from app.core.version import get_app_version

_logger = logging.getLogger(__name__)

# PRP-0068 / CTR-0094 v5 / UDR-0044 D2: the running app version is resolved
# once at import time from the single shared helper and reported on
# /api/auth/status so the SPA sidebar footer can display it.
_APP_VERSION = get_app_version()

router = APIRouter(prefix="/api/auth", tags=["Web Auth"])


# ---- Module-level parsed-hash cache (CTR-0093 startup-time parse) ----


@dataclass
class _CachedHash:
    raw: str
    parsed: ParsedPasswordHash | None


_CACHED_HASH: _CachedHash | None = None
_CACHED_HASH_LOCK = asyncio.Lock()


async def _get_parsed_password_hash() -> ParsedPasswordHash | None:
    """Parse ``AUTH_PASSWORD_HASH`` lazily and memoise.

    Re-parses if the raw setting value changed (test suites mutate
    settings during the run). Returns ``None`` when the lane is
    disabled OR when the hash is empty.
    """
    raw = settings.auth_password_hash.strip()
    if not raw:
        return None
    global _CACHED_HASH
    async with _CACHED_HASH_LOCK:
        if _CACHED_HASH is not None and _CACHED_HASH.raw == raw:
            return _CACHED_HASH.parsed
        try:
            parsed = parse_password_hash(raw)
        except ValueError as exc:
            # The startup validator in CTR-0093 should have already
            # caught this; log once and treat the lane as disabled.
            _logger.error("AUTH_PASSWORD_HASH parse failed: %s", exc)
            _CACHED_HASH = _CachedHash(raw=raw, parsed=None)
            return None
        _CACHED_HASH = _CachedHash(raw=raw, parsed=parsed)
        return parsed


def _reset_password_hash_cache_for_tests() -> None:
    """Drop the cached parse. Test-only helper."""
    global _CACHED_HASH
    _CACHED_HASH = None


# ---- Cookie helpers ----


def _request_scheme(request: Request) -> str:
    """The effective client-facing scheme, honoring a TLS-terminating proxy.

    Behind a reverse proxy / tunnel (e.g. Microsoft Dev Tunnels) the backend serves
    plain HTTP while the browser is on HTTPS; the proxy advertises the real scheme via
    ``X-Forwarded-Proto``. Trusting it keeps the cookie's Secure attribute correct even
    when uvicorn proxy-header handling is not configured.
    """
    forwarded = request.headers.get("x-forwarded-proto", "")
    if forwarded:
        return forwarded.split(",")[0].strip().lower()
    return request.url.scheme


def _cookie_secure_for_request(request: Request) -> bool:
    """Resolve the Secure attribute for the response cookie."""
    # SameSite=None is only honored by browsers on a Secure cookie -- force it.
    if settings.auth_cookie_samesite == "none":
        return True
    mode = settings.auth_cookie_secure
    if mode == "true":
        return True
    if mode == "false":
        return False
    # "auto"
    return _request_scheme(request) == "https"


def _cookie_samesite() -> Literal["lax", "strict", "none"]:
    value = settings.auth_cookie_samesite
    if value in ("lax", "strict", "none"):
        return value  # type: ignore[return-value]
    return "lax"


def _set_session_cookie(response: Response, token: str, request: Request) -> None:
    response.set_cookie(
        key=settings.auth_cookie_name,
        value=token,
        max_age=settings.auth_session_ttl_seconds,
        path="/",
        httponly=True,
        secure=_cookie_secure_for_request(request),
        samesite=_cookie_samesite(),
    )


def _clear_session_cookie(response: Response, request: Request) -> None:
    # ``set_cookie`` with max_age=0 expires the cookie immediately;
    # browsers match on (name, path, domain) so all three attributes
    # match the issued cookie's identity.
    response.set_cookie(
        key=settings.auth_cookie_name,
        value="",
        max_age=0,
        path="/",
        httponly=True,
        secure=_cookie_secure_for_request(request),
        samesite=_cookie_samesite(),
    )


# ---- Request / response models ----


# ---- Password throttle while Entra is on (UDR-0256 D7) ----


class _Throttle:
    """Growing wait after failed ID/password sign-ins, per client and in total.

    The first ``free`` failures cost nothing; after that each failure doubles the wait, up to 60 seconds.
    """

    MAX_WAIT = 60.0

    def __init__(self, free: int) -> None:
        self._free = free
        self._failures: dict[str, tuple[int, float]] = {}

    def wait(self, key: str, now: float) -> float:
        _count, until = self._failures.get(key, (0, 0.0))
        return max(0.0, until - now)

    def fail(self, key: str, now: float) -> None:
        count = self._failures.get(key, (0, 0.0))[0] + 1
        over = count - self._free
        until = now + min(self.MAX_WAIT, 2.0 ** (over - 1)) if over > 0 else 0.0
        if len(self._failures) > 10_000:
            self._failures.clear()
        self._failures[key] = (count, until)

    def succeed(self, key: str) -> None:
        self._failures.pop(key, None)


_PER_CLIENT = _Throttle(free=3)
_IN_TOTAL = _Throttle(free=20)
_TOTAL = "*"


def _reset_throttle_for_tests() -> None:
    _PER_CLIENT._failures.clear()
    _IN_TOTAL._failures.clear()


def _client(request: Request) -> str:
    return request.client.host if request.client else ""


class LoginRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=256)
    password: str = Field(..., min_length=1, max_length=4096)


class SignInMethods(BaseModel):
    """Which browser sign-in methods this server offers (CTR-0094 v8)."""

    password: bool = False
    entra: bool = False


class StatusResponse(BaseModel):
    mode: Literal["open", "api-key-only", "login-required"]
    authenticated: bool
    username: str | None = None
    # CTR-0094 v8 (PRP-0276): the offered sign-in methods, the method of the current session, the Entra person
    # (``<tid>:<oid>``, so the SPA can tell that someone else signed in) and whether sign-out also leaves Entra.
    methods: SignInMethods = SignInMethods()
    method: str | None = None
    user_id: str | None = None
    entra_sign_out: bool = False
    # CTR-0094 v9 (PRP-0277): ``admin`` or ``user``; the SPA hides what a User may not do.
    role: str | None = None
    # PRP-0068 / CTR-0094 v5 / UDR-0044 D1: running app version (equals
    # backend/pyproject.toml [project].version). Always serialised; v4
    # clients that ignore the field see no behaviour change. The SPA
    # sidebar footer renders "v{version}" when non-empty.
    version: str = _APP_VERSION
    # PRP-0077 / CTR-0094 v6 / UDR-0053: the active Auto Session Title mode
    # ("truncate" | "llm"). The SPA uses it as a hint; the per-session
    # auto_title_pending flag (CTR-0014) is the authoritative spinner driver.
    session_title_mode: str = "truncate"


class MeResponse(BaseModel):
    authenticated: Literal[True]
    username: str
    source: Literal["loopback", "api-key", "session"]
    method: str | None = None
    role: str = "admin"


# ---- Endpoints ----


@router.post("/login", status_code=204)
async def login(body: LoginRequest, request: Request, response: Response) -> Response:
    """Exchange ID/PW for an HttpOnly session cookie.

    503 when ``AUTH_USERNAME`` is unset. 401 on bad credentials
    (constant-time, no user enumeration). While Entra is on, failures make the next attempt wait (429 with
    Retry-After, UDR-0256 D7).
    """
    if not settings.password_auth_enabled:
        raise HTTPException(
            status_code=503,
            detail="Login is not configured. Set AUTH_USERNAME and AUTH_PASSWORD_HASH in .env.",
        )

    parsed = await _get_parsed_password_hash()
    if parsed is None:
        # Either the hash is empty (caught above via web_auth_enabled +
        # validator) or the parse failed at runtime. Either way the
        # lane cannot complete a login; report 503 not 401 so operators
        # see a config problem distinct from bad credentials.
        raise HTTPException(
            status_code=503,
            detail="Login is not configured (AUTH_PASSWORD_HASH invalid). "
            "Regenerate the hash using assets/docs/guides/web-auth.md.",
        )

    throttled = bool(getattr(settings, "entra_enabled", False))
    client = _client(request)
    now = time.monotonic()
    if throttled:
        wait = max(_PER_CLIENT.wait(client, now), _IN_TOTAL.wait(_TOTAL, now))
        if wait > 0:
            audit.record("password_throttled", method=PASSWORD, client=client)
            raise HTTPException(
                status_code=429,
                detail="Too many failed sign-ins. Wait and try again.",
                headers={"Retry-After": str(int(wait) + 1)},
            )

    # Always run scrypt verification, even when the username is wrong,
    # so wall-clock response time does not leak which side failed.
    username_match = body.username == settings.auth_username
    password_match = verify_password(body.password, parsed)

    if not (username_match and password_match):
        if throttled:
            _PER_CLIENT.fail(client, now)
            _IN_TOTAL.fail(_TOTAL, now)
        audit.record("sign_in_refused", method=PASSWORD, client=client, reason="invalid_credentials")
        raise HTTPException(status_code=401, detail="Invalid username or password.")

    _PER_CLIENT.succeed(client)
    _IN_TOTAL.succeed(_TOTAL)
    store = get_session_store()
    session = await store.create(settings.auth_username, method=PASSWORD)
    audit.record("sign_in", method=PASSWORD, client=client, username=settings.auth_username)
    _set_session_cookie(response, session.token, request)
    response.status_code = 204
    return response


@router.post("/logout", status_code=204, dependencies=[Depends(verify_api_key)])
async def logout(request: Request, response: Response) -> Response:
    """Revoke the current session token (if any) and clear the cookie.

    Idempotent: callers without an active session still receive 204
    (after passing the CTR-0083 dependency check).
    """
    token_value = request.cookies.get(settings.auth_cookie_name, "")
    if token_value:
        store = get_session_store()
        record = await store.lookup(token_value)
        await store.revoke(token_value)
        if record is not None:
            audit.record(
                "sign_out",
                method=record.method,
                client=_client(request),
                username=record.username,
                user_id=record.user_id,
            )
    _clear_session_cookie(response, request)
    response.status_code = 204
    return response


@router.get("/me")
async def me(identity: Identity = Depends(verify_api_key)) -> MeResponse:
    """Return the current session principal."""
    return MeResponse(
        authenticated=True,
        username=identity.subject,
        source=identity.source,
        method=identity.method or None,
        role=identity.role,
    )


class RevokeAllResponse(BaseModel):
    revoked: int


@router.post("/sessions/revoke-all")
async def revoke_all_sessions(request: Request, identity: Identity = Depends(verify_key_admin)) -> RevokeAllResponse:
    """Sign every browser out, the caller included (CTR-0094 v8, UDR-0256 D3).

    Removing a person in Entra takes effect at their next sign-in; this ends the sessions that are open now.
    """
    revoked = await get_session_store().revoke_all()
    audit.record(
        "revoke_all",
        method=identity.method or identity.source,
        client=_client(request),
        by=identity.subject,
        count=revoked,
    )
    return RevokeAllResponse(revoked=revoked)


@router.get("/status")
async def status(request: Request) -> StatusResponse:
    """SPA bootstrap discovery -- never raises 4xx/5xx.

    Decision order (PRP-0057 follow-up, 2026-05-16):

    1. ``AUTH_USERNAME`` is set -> ``mode = "login-required"`` regardless
       of whether the request peer is loopback. The operator explicitly
       opted into the ID/PW lane; the SPA UX MUST show the login page on
       localhost too. (The CLI-facing loopback bypass in ``verify_api_key``
       is preserved separately so ``curl localhost`` and ``chatwalaau``
       CLI continue to work without credentials.)
    2. Loopback peer or ``APP_REQUIRE_AUTH_ON_LAN=false`` -> ``mode = "open"``.
       Same as the pre-PRP-0057 behavior.
    3. Otherwise -> ``mode = "api-key-only"``.
    """
    # PRP-0077 / CTR-0094 v6: normalize the title mode to a known value.
    title_mode = "llm" if settings.session_title_mode == "llm" else "truncate"
    if settings.web_auth_enabled:
        methods = SignInMethods(
            password=settings.password_auth_enabled, entra=bool(getattr(settings, "entra_enabled", False))
        )
        sign_out = methods.entra and bool(getattr(settings, "entra_sign_out", False))
        token_value = request.cookies.get(settings.auth_cookie_name, "")
        if token_value:
            store = get_session_store()
            record = await store.lookup(token_value)
            if record is not None:
                return StatusResponse(
                    mode="login-required",
                    authenticated=True,
                    username=record.username,
                    session_title_mode=title_mode,
                    methods=methods,
                    method=record.method,
                    user_id=record.user_id or None,
                    entra_sign_out=sign_out,
                    role=record.role,
                )
        return StatusResponse(
            mode="login-required",
            authenticated=False,
            methods=methods,
            entra_sign_out=sign_out,
        )

    client_host = request.client.host if request.client else None
    is_loopback = is_client_loopback(client_host)

    if is_loopback or not settings.app_require_auth_on_lan:
        return StatusResponse(
            mode="open",
            authenticated=True,
            username=None,
        )

    # No web auth lane; a Bearer API key (managed, PRP-0253) required for non-loopback callers.
    return StatusResponse(
        mode="api-key-only",
        authenticated=False,
    )


__all__ = ["router"]
