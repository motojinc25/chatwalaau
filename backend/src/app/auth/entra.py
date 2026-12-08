"""Microsoft Entra ID sign-in (CTR-0297, PRP-0276, UDR-0256).

The server runs the OpenID Connect authorization code flow with PKCE through ``msal`` and, on success, issues the
same opaque session cookie as ID/password (CTR-0095). The browser never sees an Entra token, and none is stored:
the ID token is read once to learn who signed in.

- ``GET /api/auth/entra/login?return_to=&popup=``: start. A one-time flow cookie (HttpOnly, always SameSite=Lax,
  because the browser comes back from Microsoft by a cross-site navigation) names the pending flow, which is kept
  in memory for 10 minutes and used once.
- ``GET /api/auth/entra/callback``: finish. ``msal`` checks state, nonce and PKCE. The tenant must be the configured
  one, and the person must hold the app role ``Admin`` or ``User`` (PRP-0277, UDR-0257 D1).
- ``GET /api/auth/entra/logout``: leave Entra too (only with ``ENTRA_SIGN_OUT=true``).

The redirect URI is ``ENTRA_REDIRECT_URI`` only; nothing is built from the Host header (UDR-0256 D2).
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import logging
import secrets
import time
from typing import Any
from urllib.parse import quote, urlsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse, Response

from app.auth import audit
from app.auth.roles import role_from_claims
from app.auth.session_store import ENTRA, get_session_store
from app.auth.web_auth import _cookie_secure_for_request, _set_session_cookie
from app.core.config import settings

_logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/auth/entra", tags=["Web Auth"])

#: App role values that may sign in: ``Admin`` and, since PRP-0277, ``User`` (UDR-0257 D1).
ADMIN_ROLE = "Admin"
USER_ROLE = "User"
#: Cookie that names the pending flow; scoped to this router's path.
FLOW_COOKIE = "chatwalaau_entra_flow"
FLOW_PATH = "/api/auth/entra"
FLOW_TTL_SECONDS = 600
MAX_PENDING_FLOWS = 1000
#: BroadcastChannel the popup page posts to when it is done (CTR-0096 v5).
CHANNEL = "chatwalaau-auth"
#: Reasons shown on the login page; anything else is ``failed``.
REASONS = frozenset({"not_assigned", "wrong_tenant", "expired", "failed", "cancelled"})


class _RedactCallbackQuery(logging.Filter):
    """Keep the authorization code out of the access log (UDR-0256 D9)."""

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and len(args) >= 3 and str(args[2]).startswith(f"{FLOW_PATH}/callback?"):
            record.args = (*args[:2], f"{FLOW_PATH}/callback?<redacted>", *args[3:])
        return True


logging.getLogger("uvicorn.access").addFilter(_RedactCallbackQuery())


@dataclass
class _Pending:
    flow: dict[str, Any]
    return_to: str
    popup: bool
    created: float


_PENDING: dict[str, _Pending] = {}


def _reset_for_tests() -> None:
    _PENDING.clear()


def _purge(now: float) -> None:
    for key in [k for k, p in _PENDING.items() if now - p.created > FLOW_TTL_SECONDS]:
        _PENDING.pop(key, None)


def safe_return_to(value: str | None) -> str:
    """An in-app path, or ``/chat`` (UDR-0256 D2). Never another origin, never a protocol-relative URL."""
    if not value or not value.startswith("/") or value.startswith(("//", "/\\")) or "\\" in value:
        return "/chat"
    parts = urlsplit(value)
    if parts.scheme or parts.netloc or parts.path.startswith("/api/"):
        return "/chat"
    return value


def _authority() -> str:
    return f"https://login.microsoftonline.com/{settings.entra_tenant_id.strip()}"


def _client_credential() -> Any:
    """A client secret, or a federated credential from the managed identity (UDR-0256 D9)."""
    secret = settings.entra_client_secret.strip()
    if secret:
        return secret
    import msal
    import requests

    identity_id = settings.entra_managed_identity_client_id.strip()
    managed = (
        msal.SystemAssignedManagedIdentity()
        if identity_id.lower() in {"", "system"}
        else msal.UserAssignedManagedIdentity(client_id=identity_id)
    )
    identity_client = msal.ManagedIdentityClient(managed, http_client=requests.Session())

    def assertion() -> str:
        result = identity_client.acquire_token_for_client(resource="api://AzureADTokenExchange")
        token = result.get("access_token")
        if not token:
            msg = f"managed identity gave no token: {result.get('error')}"
            raise RuntimeError(msg)
        return token

    return {"client_assertion": assertion}


def make_client() -> Any:
    """A new confidential client per flow step, so no token cache outlives the request (UDR-0256 D9).

    ``offline_access`` is excluded, so Entra issues no refresh token. A seam the tests replace.
    """
    import msal

    return msal.ConfidentialClientApplication(
        settings.entra_client_id.strip(),
        authority=_authority(),
        client_credential=_client_credential(),
        exclude_scopes=["offline_access"],
    )


def _require_enabled() -> None:
    if not settings.entra_enabled:
        raise HTTPException(status_code=404, detail="Microsoft sign-in is not configured.")


def _client_host(request: Request) -> str:
    return request.client.host if request.client else ""


def _set_flow_cookie(response: Response, request: Request, value: str, max_age: int) -> None:
    response.set_cookie(
        key=FLOW_COOKIE,
        value=value,
        max_age=max_age,
        path=FLOW_PATH,
        httponly=True,
        secure=_cookie_secure_for_request(request) if settings.auth_cookie_samesite != "none" else True,
        samesite="lax",
    )


@router.get("/login")
async def entra_login(request: Request, return_to: str | None = None, popup: bool = False) -> Response:
    """Send the browser to Microsoft (CTR-0297)."""
    _require_enabled()
    now = time.monotonic()
    _purge(now)
    if len(_PENDING) >= MAX_PENDING_FLOWS:
        raise HTTPException(status_code=503, detail="Too many sign-ins are in progress. Try again shortly.")
    flow = make_client().initiate_auth_code_flow(
        scopes=[],
        redirect_uri=settings.entra_redirect_uri.strip(),
        response_mode="query",
    )
    flow_id = secrets.token_urlsafe(32)
    _PENDING[flow_id] = _Pending(flow=flow, return_to=safe_return_to(return_to), popup=popup, created=now)
    response = RedirectResponse(flow["auth_uri"], status_code=302)
    _set_flow_cookie(response, request, flow_id, FLOW_TTL_SECONDS)
    response.headers["Cache-Control"] = "no-store"
    return response


def _popup_page(ok: bool, reason: str = "") -> HTMLResponse:
    """The popup tells the opener over a BroadcastChannel and closes itself (CTR-0096 v5).

    ``window.opener`` is not used: Microsoft's pages set COOP, which can cut it.
    """
    message = "Signed in. You can close this window." if ok else "Sign-in did not complete. You can close this window."
    payload = json.dumps({"type": "signed-in"} if ok else {"type": "sign-in-failed", "reason": reason})
    body = (
        "<!DOCTYPE html><html><head><meta charset='utf-8'><title>ChatWalaau sign-in</title></head><body>"
        f"<p>{message}</p><script>"
        f"try {{ const c = new BroadcastChannel('{CHANNEL}'); c.postMessage({payload}); c.close() }} catch (e) {{}}"
        "setTimeout(function () { window.close() }, 300)"
        "</script></body></html>"
    )
    return HTMLResponse(body, headers={"Cache-Control": "no-store"})


def _refuse(request: Request, pending: _Pending | None, reason: str) -> Response:
    reason = reason if reason in REASONS else "failed"
    audit.record("sign_in_refused", method=ENTRA, client=_client_host(request), reason=reason)
    response: Response
    if pending is not None and pending.popup:
        response = _popup_page(False, reason)
    else:
        response = RedirectResponse(f"/login?entra_error={quote(reason)}", status_code=302)
    _set_flow_cookie(response, request, "", 0)
    return response


@router.get("/callback")
async def entra_callback(request: Request) -> Response:
    """Finish the flow and issue the session cookie (CTR-0297, UDR-0256 D2, D5)."""
    _require_enabled()
    flow_id = request.cookies.get(FLOW_COOKIE, "")
    pending = _PENDING.pop(flow_id, None) if flow_id else None
    if pending is None or time.monotonic() - pending.created > FLOW_TTL_SECONDS:
        return _refuse(request, None, "expired")
    query = dict(request.query_params)
    if "error" in query:
        cancelled = query.get("error") == "access_denied"
        return _refuse(request, pending, "cancelled" if cancelled else "failed")
    try:
        result = make_client().acquire_token_by_auth_code_flow(pending.flow, query)
    except (ValueError, RuntimeError):
        # msal raises ValueError on a state mismatch (a forged or replayed callback) and an IdTokenError
        # (a RuntimeError) on a wrong nonce, issuer or audience.
        return _refuse(request, pending, "failed")
    if "error" in result or "id_token_claims" not in result:
        _logger.warning("Entra sign-in failed: %s", result.get("error"))
        return _refuse(request, pending, "failed")
    claims: dict[str, Any] = result["id_token_claims"]
    tenant = str(claims.get("tid", ""))
    oid = str(claims.get("oid", ""))
    if tenant.lower() != settings.entra_tenant_id.strip().lower() or not oid:
        return _refuse(request, pending, "wrong_tenant")
    role = role_from_claims(claims.get("roles") or [])
    if role is None:
        return _refuse(request, pending, "not_assigned")
    name = str(claims.get("preferred_username") or claims.get("name") or oid)
    user_id = f"{tenant.lower()}:{oid}"
    session = await get_session_store().create(
        name, method=ENTRA, user_id=user_id, max_age_seconds=settings.entra_session_max_seconds, role=role
    )
    audit.record("sign_in", method=ENTRA, client=_client_host(request), username=name, user_id=user_id, role=role)
    response = _popup_page(True) if pending.popup else RedirectResponse(pending.return_to, status_code=302)
    _set_session_cookie(response, session.token, request)
    _set_flow_cookie(response, request, "", 0)
    return response


@router.get("/logout")
async def entra_logout() -> Response:
    """Leave Entra as well, for shared PCs (``ENTRA_SIGN_OUT=true``, UDR-0256 D10).

    The ChatWalaau session is ended by ``POST /api/auth/logout`` first; this only sends the browser to Microsoft.
    """
    _require_enabled()
    if not settings.entra_sign_out:
        return RedirectResponse("/login", status_code=302)
    parts = urlsplit(settings.entra_redirect_uri.strip())
    back = quote(f"{parts.scheme}://{parts.netloc}/login", safe="")
    return RedirectResponse(f"{_authority()}/oauth2/v2.0/logout?post_logout_redirect_uri={back}", status_code=302)


__all__ = ["ADMIN_ROLE", "CHANNEL", "FLOW_COOKIE", "make_client", "router", "safe_return_to"]
