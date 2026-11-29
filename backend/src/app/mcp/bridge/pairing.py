"""Pending device codes (CTR-0291, UDR-0250 D3): RFC 8628 in shape, in memory only.

A code is useless until an administrator approves it; it expires after 10 minutes;
at most 20 are pending; a device code yields a token once.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import secrets
import threading
import time
from typing import Any

from app.mcp.bridge.protocol import USER_CODE_ALPHABET, display_user_code, normalize_user_code

EXPIRES_IN = 600
INTERVAL = 5
MAX_PENDING = 20


@dataclass
class Pending:
    device_code: str
    user_code: str
    client: dict[str, str]
    created: float
    expires: float
    status: str = "pending"  # pending | approved | denied | issued
    name: str = ""
    grant: dict[str, Any] | None = None
    last_poll: float = 0.0
    interval: int = INTERVAL
    meta: dict[str, Any] = field(default_factory=dict)


class TooMany(Exception):
    pass


class Pairings:
    def __init__(self, clock=time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._by_device: dict[str, Pending] = {}

    def _purge(self, now: float) -> None:
        for code in [c for c, p in self._by_device.items() if p.expires <= now and p.status != "issued"]:
            self._by_device.pop(code, None)
        for code in [c for c, p in self._by_device.items() if p.status == "issued"]:
            self._by_device.pop(code, None)

    def start(self, client: dict[str, str]) -> Pending:
        now = self._clock()
        with self._lock:
            self._purge(now)
            if sum(1 for p in self._by_device.values() if p.status == "pending") >= MAX_PENDING:
                raise TooMany()
            taken = {p.user_code for p in self._by_device.values()}
            user_code = "".join(secrets.choice(USER_CODE_ALPHABET) for _ in range(8))
            while user_code in taken:
                user_code = "".join(secrets.choice(USER_CODE_ALPHABET) for _ in range(8))
            pending = Pending(
                device_code=secrets.token_urlsafe(32),
                user_code=user_code,
                client=client,
                created=now,
                expires=now + EXPIRES_IN,
            )
            self._by_device[pending.device_code] = pending
            return pending

    def find_user_code(self, user_code: str) -> Pending | None:
        wanted = normalize_user_code(user_code)
        now = self._clock()
        with self._lock:
            self._purge(now)
            for p in self._by_device.values():
                if p.user_code == wanted and p.status == "pending":
                    return p
        return None

    def approve(self, user_code: str, name: str, grant_factory) -> Pending | None:
        """Mark the code approved; ``grant_factory(pending)`` creates the device and returns the token response."""
        pending = self.find_user_code(user_code)
        if pending is None:
            return None
        with self._lock:
            pending.status = "approved"
            pending.name = name
            pending.grant = grant_factory(pending)
        return pending

    def deny(self, user_code: str) -> bool:
        pending = self.find_user_code(user_code)
        if pending is None:
            return False
        with self._lock:
            pending.status = "denied"
        return True

    def poll(self, device_code: str) -> tuple[int, dict[str, Any]]:
        """The token endpoint's answer: (status, body)."""
        now = self._clock()
        with self._lock:
            pending = self._by_device.get(device_code)
            if pending is None or pending.status == "issued":
                return 400, {"error": "expired_token"}
            if pending.expires <= now:
                self._by_device.pop(device_code, None)
                return 400, {"error": "expired_token"}
            if pending.status == "denied":
                self._by_device.pop(device_code, None)
                return 400, {"error": "access_denied"}
            if pending.status == "approved" and pending.grant is not None:
                pending.status = "issued"
                grant = pending.grant
                pending.grant = None
                return 200, grant
            too_fast = pending.last_poll and now - pending.last_poll < pending.interval - 0.5
            pending.last_poll = now
            if too_fast:
                pending.interval += 5
                return 400, {"error": "slow_down"}
            return 400, {"error": "authorization_pending"}

    def pending_view(self) -> list[dict[str, Any]]:
        """Pending codes for the administrator (never the device code)."""
        now = self._clock()
        with self._lock:
            self._purge(now)
            return [
                {
                    "user_code": display_user_code(p.user_code),
                    "client_name": p.client.get("client_name", ""),
                    "os": p.client.get("os", ""),
                    "expires_in": int(p.expires - now),
                }
                for p in self._by_device.values()
                if p.status == "pending"
            ]

    def clear(self) -> None:
        with self._lock:
            self._by_device.clear()


pairings = Pairings()
