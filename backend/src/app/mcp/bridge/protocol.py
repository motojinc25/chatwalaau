"""Constants and frames of ``wedx.mcp-bridge/1`` (the bridge project's spec/protocol.md). No I/O."""

from __future__ import annotations

import json
from typing import Any

PROTOCOL = "wedx.mcp-bridge/1"
SUBPROTOCOL = "wedx.mcp-bridge.v1"
DISCOVERY_PATH = "/.well-known/wedx-mcp-bridge"

DEVICE_CODE_PATH = "/api/mcp/bridge/device/code"
TOKEN_PATH = "/api/mcp/bridge/device/token"
WEBSOCKET_PATH = "/api/mcp/bridge/connect"
VERIFICATION_URI = "/?mcpBridge=pair"

MAX_FRAME_BYTES = 16 * 1024 * 1024
PING_INTERVAL_SEC = 25
#: A connection silent for three intervals is closed (section 5.3).
SILENCE_LIMIT_SEC = 3 * PING_INTERVAL_SEC
HELLO_TIMEOUT_SEC = 10
OPEN_TIMEOUT_SEC = 10

CLOSE_GOING_AWAY = 1001
CLOSE_NOT_OFFERED = 1008
CLOSE_PROTOCOL_ERROR = 4400
CLOSE_UNAUTHORIZED = 4401
CLOSE_REPLACED = 4409

NOT_EXPOSED = "not_exposed"
START_FAILED = "start_failed"
UNKNOWN_CHANNEL = "unknown_channel"
FRAME_TOO_LARGE = "frame_too_large"
BAD_FRAME = "bad_frame"

KNOWN_TYPES = frozenset({"hello", "welcome", "servers", "open", "opened", "mcp", "close", "ping", "pong", "error"})

#: The user-code alphabet (RFC 8628 section 6.1: no vowels, no look-alikes).
USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ"


class BadFrame(ValueError):
    """Not a JSON object with a string ``type``, or a known type with missing fields: close 4400."""


_REQUIRED: dict[str, tuple[str, ...]] = {
    "hello": ("protocol", "bridge", "servers"),
    "servers": ("servers",),
    "opened": ("channel",),
    "mcp": ("channel", "message"),
    "close": ("channel",),
    "ping": ("seq",),
    "error": ("code",),
}


def parse(text: str) -> dict[str, Any] | None:
    """The frame, or ``None`` for an unknown type (ignored, section 5). Raises :class:`BadFrame`."""
    try:
        frame = json.loads(text)
    except (TypeError, ValueError) as exc:
        raise BadFrame("not JSON") from exc
    if not isinstance(frame, dict) or not isinstance(frame.get("type"), str):
        raise BadFrame("not an object with a string type")
    kind = frame["type"]
    if kind not in KNOWN_TYPES:
        return None
    missing = [f for f in _REQUIRED.get(kind, ()) if f not in frame]
    if missing:
        raise BadFrame(f"{kind} without {', '.join(missing)}")
    return frame


def servers_of(frame: dict[str, Any]) -> list[dict[str, str]]:
    """The ``servers`` list of a hello / servers frame, cleaned to ``{id, title}``."""
    out: list[dict[str, str]] = []
    for s in frame.get("servers") or []:
        if isinstance(s, dict) and isinstance(s.get("id"), str):
            title = s.get("title") if isinstance(s.get("title"), str) else s["id"]
            out.append({"id": s["id"], "title": title})
    return out


def dumps(frame: dict[str, Any]) -> str:
    return json.dumps(frame, ensure_ascii=False, separators=(",", ":"))


def error(code: str, message: str, channel: str | None = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "error", "code": code, "message": message}
    if channel is not None:
        frame["channel"] = channel
    return frame


def normalize_user_code(code: str) -> str:
    return "".join(c for c in code.upper() if c not in "- ")


def display_user_code(code: str) -> str:
    n = normalize_user_code(code)
    return f"{n[:4]}-{n[4:]}" if len(n) == 8 else n
