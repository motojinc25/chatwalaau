"""Chat Share API (CTR-0300, PRP-0288, UDR-0268).

Two routers:

- ``/api/shares`` -- management, behind CTR-0083 like every chat route. The role table (CTR-0298 v2) keeps the list
  of every share and the bulk stop for Admins; a User shares and stops only what is theirs.
- ``/api/shared`` -- the public read of a snapshot. No dependency, no cookie: the link token (and, for a Key share,
  the ``X-Share-Key`` header) is the credential. It never answers 401, so the SPA's re-sign-in dialog never reacts,
  and every answer carries ``no-store``, ``noindex`` and ``no-referrer`` (D3).
"""

from __future__ import annotations

import logging
import mimetypes
from pathlib import Path
import re
import time
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field, model_validator

from app.auth import Identity, audit, roles, verify_api_key
from app.core.config import settings
from app.session.storage import SessionUnavailableError, read_session_json
from app.sharing import store
from app.sharing.snapshot import build_snapshot

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/shares", tags=["Shares"])
public_router = APIRouter(prefix="/api/shared", tags=["Shared"])

#: Headers of every public answer (UDR-0268 D3).
PUBLIC_HEADERS = {
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
}
KEY_HEADER = "X-Share-Key"
_THREAD_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_TOKEN_MAX = 128


def _error(status: int, error: str, message: str, headers: dict[str, str] | None = None) -> HTTPException:
    return HTTPException(status_code=status, detail={"error": error, "message": message}, headers=headers)


def _enabled() -> bool:
    return bool(getattr(settings, "chat_sharing_enabled", True))


def _require_enabled() -> None:
    if not _enabled():
        raise _error(404, "sharing_disabled", "Chat sharing is turned off on this server.")


def _may_share(identity: Identity) -> bool:
    return identity.role != roles.USER or bool(getattr(settings, "share_users_allowed", True))


def _actor(identity: Identity) -> str:
    return identity.user_id or identity.subject


def _audit(event: str, identity: Identity | None, request: Request, record: dict[str, Any], **fields: Any) -> None:
    audit.record(
        event,
        method=(identity.method or identity.source) if identity else "system",
        client=request.client.host if request.client else None,
        actor=_actor(identity) if identity else "",
        share_id=record["id"],
        thread_id=record["thread_id"],
        mode=record["mode"],
        **fields,
    )


def _store_failure(exc: Exception) -> HTTPException:
    logger.warning("share store unavailable: %s", exc)
    return HTTPException(status_code=503, detail="The share store cannot be read right now. Try again.")


# ---- Management (/api/shares) ---------------------------------------------------------------------------------


class CreateShareRequest(BaseModel):
    thread_id: str = Field(min_length=1, max_length=128)
    mode: Literal["public", "key"]
    days: Literal[1, 7, 30, 90] = store.DEFAULT_DAYS


class RevokeRequest(BaseModel):
    ids: list[str] | None = Field(default=None, max_length=10_000)
    all: bool = False

    @model_validator(mode="after")
    def _one_of(self) -> RevokeRequest:
        if not self.all and not self.ids:
            msg = "send ids, or all: true"
            raise ValueError(msg)
        return self


@router.get("/status")
async def share_status(identity: Identity = Depends(verify_api_key)) -> dict[str, Any]:
    """Whether sharing is on and what this caller may create; the SPA's probe (always 200)."""
    enabled = _enabled()
    return {
        "enabled": enabled,
        "can_share": enabled and _may_share(identity),
        "public_allowed": bool(getattr(settings, "share_public_allowed", True)),
        "days": list(store.PERIOD_DAYS),
        "default_days": store.DEFAULT_DAYS,
    }


def _read_owned_chat(thread_id: str, identity: Identity) -> dict[str, Any] | None:
    if not _THREAD_ID.match(thread_id):
        return None
    try:
        data = read_session_json(thread_id)
    except SessionUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc), headers={"Retry-After": "1"}) from exc
    if data is not None and not roles.owns(identity, data):
        raise HTTPException(status_code=403, detail=roles.NOT_OWNER_DETAIL)
    return data


@router.post("", status_code=201)
async def create_share(
    body: CreateShareRequest, request: Request, identity: Identity = Depends(verify_api_key)
) -> dict[str, Any]:
    """Share a chat (replacing its share); the link and the key are returned this once."""
    _require_enabled()
    if not _may_share(identity):
        raise _error(403, "sharing_not_allowed", "Your administrator has turned off sharing for Users.")
    if body.mode == "public" and not getattr(settings, "share_public_allowed", True):
        raise _error(403, "public_not_allowed", "Public links are turned off. Create a link with an access key.")
    from app.agent.temporary import is_temporary

    if is_temporary(body.thread_id):
        raise _error(400, "temporary_chat", "A temporary chat cannot be shared.")
    data = await run_in_threadpool(_read_owned_chat, body.thread_id, identity)
    if data is None:
        raise HTTPException(status_code=404, detail="Session not found")
    snapshot, images = build_snapshot(data, body.thread_id, Path(settings.upload_dir))
    if not snapshot["messages"]:
        raise _error(400, "nothing_to_share", "This chat has no messages to share yet.")
    author = roles.author_of(identity)
    try:
        record, token, key, replaced = await run_in_threadpool(
            lambda: store.create(
                thread_id=body.thread_id,
                title=snapshot["title"],
                mode=body.mode,
                days=body.days,
                created_by=author,
                snapshot=snapshot,
                images=images,
            )
        )
    except (OSError, ValueError) as exc:
        raise _store_failure(exc) from exc
    for old in replaced:
        _audit("share_revoked", identity, request, old, reason="replaced")
    _audit("share_created", identity, request, record, days=body.days)
    result: dict[str, Any] = {"share": store.meta(record), "url_path": f"/share/{token}"}
    if key is not None:
        result["key"] = key
    return result


@router.get("/thread/{thread_id}")
async def thread_share(thread_id: str, identity: Identity = Depends(verify_api_key)) -> dict[str, Any]:
    """The chat's current share, or null."""
    _require_enabled()
    await run_in_threadpool(_read_owned_chat, thread_id, identity)
    try:
        record = await run_in_threadpool(store.for_thread, thread_id)
    except (OSError, ValueError) as exc:
        raise _store_failure(exc) from exc
    return {"share": store.meta(record) if record else None}


@router.get("")
async def list_shares(_identity: Identity = Depends(verify_api_key)) -> dict[str, Any]:
    """Every share, newest first (Admin, CTR-0298 v2)."""
    _require_enabled()
    try:
        records = await run_in_threadpool(store.list_all)
    except (OSError, ValueError) as exc:
        raise _store_failure(exc) from exc
    return {"shares": [store.meta(r) for r in records]}


@router.post("/revoke")
async def revoke_shares(
    body: RevokeRequest, request: Request, identity: Identity = Depends(verify_api_key)
) -> dict[str, int]:
    """Stop selected shares, or all of them (Admin, CTR-0298 v2)."""
    _require_enabled()
    try:
        removed = await run_in_threadpool(store.revoke_all if body.all else lambda: store.revoke(body.ids or []))
    except (OSError, ValueError) as exc:
        raise _store_failure(exc) from exc
    for record in removed:
        _audit("share_revoked", identity, request, record, reason="bulk" if body.all else "admin")
    return {"revoked": len(removed)}


@router.delete("/{share_id}")
async def revoke_share(share_id: str, request: Request, identity: Identity = Depends(verify_api_key)) -> dict[str, str]:
    """Stop one share: its creator, or anybody who is not a User."""
    _require_enabled()
    try:
        record = await run_in_threadpool(store.get, share_id)
    except (OSError, ValueError) as exc:
        raise _store_failure(exc) from exc
    if record is None:
        raise _error(404, "not_found", "There is no such share.")
    if identity.role == roles.USER:
        creator = record.get("created_by") or {}
        if not identity.user_id or creator.get("id") != identity.user_id:
            raise HTTPException(status_code=403, detail=roles.NOT_OWNER_DETAIL)
    await run_in_threadpool(store.revoke, [share_id])
    _audit("share_revoked", identity, request, record, reason="owner" if identity.role == roles.USER else "admin")
    return {"status": "revoked", "id": share_id}


def revoke_for_removed_chat(thread_id: str) -> None:
    """Stop a deleted or archived chat's share (CTR-0015 v13). Never raises."""
    try:
        for record in store.revoke_thread(thread_id):
            audit.record(
                "share_revoked",
                method="system",
                share_id=record["id"],
                thread_id=thread_id,
                mode=record["mode"],
                reason="chat_removed",
            )
    except Exception:
        logger.warning("Could not stop the share of removed chat %s", thread_id, exc_info=True)


# ---- Public read (/api/shared) --------------------------------------------------------------------------------


class _Throttle:
    """Wrong keys: the first ``free`` failures cost nothing, then the wait doubles up to 60 seconds."""

    MAX_WAIT = 60.0

    def __init__(self, free: int) -> None:
        self._free = free
        self._failures: dict[str, tuple[int, float]] = {}

    def wait(self, key: str, now: float) -> float:
        return max(0.0, self._failures.get(key, (0, 0.0))[1] - now)

    def fail(self, key: str, now: float) -> None:
        count = self._failures.get(key, (0, 0.0))[0] + 1
        over = count - self._free
        until = now + min(self.MAX_WAIT, 2.0 ** (over - 1)) if over > 0 else 0.0
        if len(self._failures) > 10_000:
            self._failures.clear()
        self._failures[key] = (count, until)

    def succeed(self, key: str) -> None:
        self._failures.pop(key, None)


_PER_CLIENT = _Throttle(free=5)
_PER_SHARE = _Throttle(free=50)


def reset_throttle_for_tests() -> None:
    _PER_CLIENT._failures.clear()
    _PER_SHARE._failures.clear()


def _not_found() -> HTTPException:
    return _error(404, "not_found", "This link does not exist or was stopped.", PUBLIC_HEADERS)


def _open(token: str, request: Request) -> dict[str, Any]:
    """The record a public request may read, after every check of UDR-0268 D3 / D4."""
    if not _enabled() or not token or len(token) > _TOKEN_MAX:
        raise _not_found()
    try:
        record = store.find_by_token(token)
    except (OSError, ValueError) as exc:
        raise _not_found() from exc
    if record is None:
        raise _not_found()
    if store.is_expired(record):
        raise _error(410, "expired", "This link has expired.", PUBLIC_HEADERS)
    if record["mode"] == "key":
        key = request.headers.get(KEY_HEADER, "")
        if not key.strip():
            raise _error(403, "key_required", "This link needs its access key.", PUBLIC_HEADERS)
        client = f"{record['id']}:{request.client.host if request.client else '-'}"
        whole = f"{record['id']}:*"
        now = time.monotonic()
        wait = max(_PER_CLIENT.wait(client, now), _PER_SHARE.wait(whole, now))
        if wait > 0:
            seconds = max(1, int(wait + 0.999))
            raise _error(
                429,
                "too_many_attempts",
                f"Too many attempts. Try again in {seconds} seconds.",
                {**PUBLIC_HEADERS, "Retry-After": str(seconds)},
            )
        if not store.key_matches(record, key):
            _PER_CLIENT.fail(client, now)
            _PER_SHARE.fail(whole, now)
            raise _error(403, "key_invalid", "That access key is not right.", PUBLIC_HEADERS)
        _PER_CLIENT.succeed(client)
    return record


@public_router.get("/{token}")
async def read_shared(token: str, request: Request) -> JSONResponse:
    """The snapshot of a share (public; ``X-Share-Key`` for a Key share)."""
    record = await run_in_threadpool(_open, token, request)
    snapshot = await run_in_threadpool(store.load_snapshot, record)
    if snapshot is None:
        raise _not_found()
    try:
        await run_in_threadpool(store.count_view, record["id"])
    except (OSError, ValueError):
        logger.warning("Could not count a view of share %s", record["id"], exc_info=True)
    body = {
        "title": snapshot.get("title", ""),
        "mode": record["mode"],
        "created_at": record["created_at"],
        "expires_at": record["expires_at"],
        "messages": snapshot.get("messages", []),
    }
    return JSONResponse(content=body, headers=PUBLIC_HEADERS)


@public_router.get("/{token}/images/{name}")
async def read_shared_image(token: str, name: str, request: Request) -> FileResponse:
    """One generated image of a share's snapshot (same checks as the snapshot)."""
    record = await run_in_threadpool(_open, token, request)
    path = store.image_path(record, name)
    media_type = mimetypes.guess_type(name)[0] or ""
    if path is None or not media_type.startswith("image/"):
        raise _not_found()
    return FileResponse(path, media_type=media_type, headers=PUBLIC_HEADERS)


__all__ = ["PUBLIC_HEADERS", "public_router", "reset_throttle_for_tests", "revoke_for_removed_chat", "router"]
