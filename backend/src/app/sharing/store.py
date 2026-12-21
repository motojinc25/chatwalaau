"""The share store (CTR-0300, PRP-0288, UDR-0268).

Layout under ``SHARES_DIR`` (default ``.shares``)::

    index.json                 {"shares": [record, ...]}
    <share id>/snapshot.json   the projection (app.sharing.snapshot)
    <share id>/images/<name>   generated images copied from the chat

A record never holds the link token or the access key in clear: ``token_hash`` is the SHA-256 of the token and
``key_hash`` a salted SHA-256 of the normalized key (D3). Every change runs under one process lock and replaces the
index atomically. Expired snapshots lose their files at the first access after expiry and their record 30 days
later (D4).
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
import hashlib
import hmac
import json
import logging
from pathlib import Path
import secrets
import shutil
import threading
from typing import Any
import uuid

from app.core.config import settings
from app.session.storage import write_json_atomic

logger = logging.getLogger(__name__)

PERIOD_DAYS: tuple[int, ...] = (1, 7, 30, 90)
DEFAULT_DAYS = 30
EXPIRED_KEPT_DAYS = 30
MODES: tuple[str, ...] = ("public", "key")
#: No look-alike characters (I, O, 0, 1); 32 symbols x 12 = 60 bits.
KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
KEY_LENGTH = 12
TOKEN_BYTES = 32

_LOCK = threading.RLock()


def shares_dir() -> Path:
    return Path(settings.shares_dir)


def _index_path() -> Path:
    return shares_dir() / "index.json"


def _share_folder(share_id: str) -> Path:
    return shares_dir() / share_id


def _now() -> datetime:
    return datetime.now(UTC)


def _when(value: str) -> datetime:
    return datetime.fromisoformat(value)


# ---- Secrets (UDR-0268 D3) ---------------------------------------------------------------------------------


def new_token() -> str:
    return secrets.token_urlsafe(TOKEN_BYTES)


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def new_key() -> str:
    raw = "".join(secrets.choice(KEY_ALPHABET) for _ in range(KEY_LENGTH))
    return "-".join(raw[i : i + 4] for i in range(0, KEY_LENGTH, 4))


def normalize_key(value: str) -> str:
    """Case, spaces and dashes do not matter when a key is typed."""
    return "".join(ch for ch in value.upper() if ch.isalnum())


def key_hash(salt: str, key: str) -> str:
    return hashlib.sha256(f"{salt}:{normalize_key(key)}".encode()).hexdigest()


def key_matches(record: dict[str, Any], key: str) -> bool:
    salt, expected = record.get("key_salt") or "", record.get("key_hash") or ""
    return bool(salt and expected) and hmac.compare_digest(key_hash(salt, key), expected)


# ---- Records ---------------------------------------------------------------------------------------------------


def is_expired(record: dict[str, Any], now: datetime | None = None) -> bool:
    return _when(record["expires_at"]) <= (now or _now())


def meta(record: dict[str, Any], now: datetime | None = None) -> dict[str, Any]:
    """What the management routes show: never a hash or salt."""
    return {
        "id": record["id"],
        "thread_id": record["thread_id"],
        "title": record.get("title", ""),
        "mode": record["mode"],
        "created_at": record["created_at"],
        "expires_at": record["expires_at"],
        "state": "expired" if is_expired(record, now) else "active",
        "views": int(record.get("views", 0)),
        "last_viewed_at": record.get("last_viewed_at"),
        "message_count": int(record.get("message_count", 0)),
        "image_count": int(record.get("image_count", 0)),
        "created_by": record.get("created_by"),
    }


def _read() -> list[dict[str, Any]]:
    path = _index_path()
    if not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        logger.warning("The share index %s cannot be read; every link answers 404 until it is fixed", path)
        raise
    rows = data.get("shares") if isinstance(data, dict) else None
    return [row for row in rows or [] if isinstance(row, dict) and isinstance(row.get("id"), str)]


def _write(records: list[dict[str, Any]]) -> None:
    write_json_atomic(_index_path(), {"schema_version": 1, "shares": records})


def _remove_folder(share_id: str) -> None:
    folder = _share_folder(share_id)
    if folder.is_dir():
        shutil.rmtree(folder, ignore_errors=True)


def _sweep(records: list[dict[str, Any]], now: datetime) -> bool:
    """Delete expired snapshot files and drop records expired for 30 days. True when the index changed."""
    changed = False
    keep: list[dict[str, Any]] = []
    for record in records:
        if is_expired(record, now):
            if not record.get("files_removed"):
                _remove_folder(record["id"])
                record["files_removed"] = True
                changed = True
            if _when(record["expires_at"]) + timedelta(days=EXPIRED_KEPT_DAYS) <= now:
                changed = True
                continue
        keep.append(record)
    records[:] = keep
    return changed


def _load() -> list[dict[str, Any]]:
    """The index with the sweep applied (written back when it changed). Caller holds the lock."""
    records = _read()
    if _sweep(records, _now()):
        _write(records)
    return records


# ---- Operations --------------------------------------------------------------------------------------------


def create(
    *,
    thread_id: str,
    title: str,
    mode: str,
    days: int,
    created_by: dict[str, str] | None,
    snapshot: dict[str, Any],
    images: dict[str, Path],
) -> tuple[dict[str, Any], str, str | None, list[dict[str, Any]]]:
    """Store a new share for ``thread_id``; returns ``(record, token, key or None, replaced records)``."""
    if mode not in MODES or days not in PERIOD_DAYS:
        msg = f"invalid share: mode={mode} days={days}"
        raise ValueError(msg)
    now = _now()
    share_id = f"shr_{uuid.uuid4().hex[:20]}"
    token = new_token()
    key = new_key() if mode == "key" else None
    salt = secrets.token_hex(16) if key else None
    record: dict[str, Any] = {
        "id": share_id,
        "thread_id": thread_id,
        "title": title,
        "mode": mode,
        "token_hash": token_hash(token),
        "key_salt": salt,
        "key_hash": key_hash(salt, key) if key and salt else None,
        "created_at": now.isoformat(),
        "expires_at": (now + timedelta(days=days)).isoformat(),
        "created_by": created_by,
        "views": 0,
        "last_viewed_at": None,
        "message_count": len(snapshot.get("messages", [])),
        "image_count": len(images),
        "images": sorted(images),
    }
    folder = _share_folder(share_id)
    with _LOCK:
        records = _load()
        try:
            (folder / "images").mkdir(parents=True, exist_ok=True)
            for name, source in images.items():
                shutil.copyfile(source, folder / "images" / name)
            write_json_atomic(folder / "snapshot.json", snapshot)
        except OSError:
            shutil.rmtree(folder, ignore_errors=True)
            raise
        replaced = [r for r in records if r["thread_id"] == thread_id]
        records = [r for r in records if r["thread_id"] != thread_id]
        records.append(record)
        _write(records)
    for old in replaced:
        _remove_folder(old["id"])
    return record, token, key, replaced


def find_by_token(token: str) -> dict[str, Any] | None:
    digest = token_hash(token)
    with _LOCK:
        return next((r for r in _load() if hmac.compare_digest(r.get("token_hash", ""), digest)), None)


def get(share_id: str) -> dict[str, Any] | None:
    with _LOCK:
        return next((r for r in _load() if r["id"] == share_id), None)


def for_thread(thread_id: str) -> dict[str, Any] | None:
    with _LOCK:
        return next((r for r in _load() if r["thread_id"] == thread_id), None)


def list_all() -> list[dict[str, Any]]:
    with _LOCK:
        records = _load()
    return sorted(records, key=lambda r: r["created_at"], reverse=True)


def _revoke_where(match: Any) -> list[dict[str, Any]]:
    with _LOCK:
        records = _load()
        removed = [r for r in records if match(r)]
        if not removed:
            return []
        _write([r for r in records if not match(r)])
    for record in removed:
        _remove_folder(record["id"])
    return removed


def revoke(ids: list[str]) -> list[dict[str, Any]]:
    wanted = set(ids)
    return _revoke_where(lambda r: r["id"] in wanted)


def revoke_all() -> list[dict[str, Any]]:
    return _revoke_where(lambda _r: True)


def revoke_thread(thread_id: str) -> list[dict[str, Any]]:
    """Stop a chat's share; called when the chat is deleted or archived (CTR-0015 v13)."""
    if not _index_path().is_file():
        return []
    return _revoke_where(lambda r: r["thread_id"] == thread_id)


def count_view(share_id: str) -> None:
    with _LOCK:
        records = _read()
        for record in records:
            if record["id"] == share_id:
                record["views"] = int(record.get("views", 0)) + 1
                record["last_viewed_at"] = _now().isoformat()
                _write(records)
                return


def load_snapshot(record: dict[str, Any]) -> dict[str, Any] | None:
    path = _share_folder(record["id"]) / "snapshot.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def image_path(record: dict[str, Any], name: str) -> Path | None:
    if name not in (record.get("images") or []):
        return None
    path = _share_folder(record["id"]) / "images" / name
    return path if path.is_file() else None


__all__ = [
    "DEFAULT_DAYS",
    "MODES",
    "PERIOD_DAYS",
    "count_view",
    "create",
    "find_by_token",
    "for_thread",
    "get",
    "image_path",
    "is_expired",
    "key_matches",
    "list_all",
    "load_snapshot",
    "meta",
    "normalize_key",
    "revoke",
    "revoke_all",
    "revoke_thread",
    "shares_dir",
]
