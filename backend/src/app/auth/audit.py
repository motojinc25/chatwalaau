"""Sign-in audit log (CTR-0297, PRP-0276, UDR-0256 D8).

One JSON line per sign-in, refusal, sign-out, revocation and, for a signed-in person, every write request
(PRP-0277, UDR-0257 D5: who did what) in ``AUTH_AUDIT_FILE``. A line never holds a token,
an authorization code, a password or a secret. Writing never raises: a full or read-only disk must not stop anyone
from signing in.
"""

from __future__ import annotations

from datetime import UTC, datetime
import json
import logging
from pathlib import Path
import threading
from typing import Any

_logger = logging.getLogger(__name__)
_LOCK = threading.Lock()

#: Events written to the log.
EVENTS = frozenset(
    {
        "sign_in",
        "sign_in_refused",
        "sign_out",
        "revoke_all",
        "password_throttled",
        "request",
        # Chat sharing (PRP-0288, CTR-0300): never the link token or the access key.
        "share_created",
        "share_revoked",
        # A visual answer's Query (PRP-0294, CTR-0303): the tool and the outcome, never the arguments or result.
        "openui_query",
    }
)


def _path() -> Path | None:
    from app.core.config import settings

    raw = (getattr(settings, "auth_audit_file", "") or "").strip()
    return Path(raw) if raw else None


def record(event: str, *, method: str, client: str | None = None, **fields: Any) -> None:
    """Append one audit line. ``fields`` must not contain secrets; unknown events are refused."""
    if event not in EVENTS:
        msg = f"unknown audit event: {event}"
        raise ValueError(msg)
    path = _path()
    if path is None:
        return
    line = {"at": datetime.now(UTC).isoformat(), "event": event, "method": method, "client": client or "", **fields}
    try:
        with _LOCK:
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(line, ensure_ascii=False) + "\n")
    except OSError as exc:
        _logger.warning("auth audit log write failed: %s", exc)


__all__ = ["EVENTS", "record"]
