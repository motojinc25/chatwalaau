"""The device store (CTR-0292, UDR-0250 D4): paired devices with the SHA-256 digest of their token.

One JSON file at ``MCP_BRIDGE_STORE_PATH`` (never under ``SESSIONS_DIR``), written
atomically with LF line ends. A raw token is never stored, logged or returned.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
import hashlib
import hmac
import json
import logging
import os
from pathlib import Path
import secrets
import threading
from typing import Any

from app.core.config import settings

logger = logging.getLogger(__name__)

SCHEMA = 1
#: ``last_seen_at`` is written at most this often (seconds).
LAST_SEEN_WRITE_INTERVAL = 60


def _now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


@dataclass
class Device:
    id: str
    name: str
    token_sha256: str
    client_name: str = ""
    client_version: str = ""
    os: str = ""
    arch: str = ""
    created_at: str = field(default_factory=_now)
    last_seen_at: str = ""

    def public(self) -> dict[str, Any]:
        """Everything but the digest."""
        out = asdict(self)
        out.pop("token_sha256", None)
        return out


class DeviceStore:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()
        self._devices: dict[str, Device] = {}
        self._last_write: dict[str, float] = {}
        self._load()

    def _load(self) -> None:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return
        except (OSError, ValueError):
            logger.error("MCP Bridge device store %s is unreadable; no device is paired until it is fixed", self.path)
            return
        for row in raw.get("devices", []) if isinstance(raw, dict) else []:
            try:
                device = Device(**{k: row[k] for k in Device.__dataclass_fields__ if k in row})
            except (TypeError, KeyError):
                continue
            if device.id and device.token_sha256:
                self._devices[device.id] = device

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        data = {"schema": SCHEMA, "devices": [asdict(d) for d in self._devices.values()]}
        tmp = self.path.with_name(f"{self.path.name}.{os.getpid()}.tmp")
        tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
        tmp.replace(self.path)

    def list(self) -> list[Device]:
        with self._lock:
            return list(self._devices.values())

    def get(self, device_id: str) -> Device | None:
        with self._lock:
            return self._devices.get(device_id)

    def add(self, *, name: str, client: dict[str, str]) -> tuple[Device, str]:
        """Create a device and its token; returns the device and the raw token (shown to the bridge once)."""
        token = "wmb_" + secrets.token_urlsafe(32)
        device = Device(
            id="dev_" + secrets.token_hex(6),
            name=name,
            token_sha256=digest(token),
            client_name=client.get("client_name", "")[:100],
            client_version=client.get("client_version", "")[:40],
            os=client.get("os", "")[:40],
            arch=client.get("arch", "")[:40],
        )
        with self._lock:
            self._devices[device.id] = device
            self._save()
        return device, token

    def remove(self, device_id: str) -> bool:
        with self._lock:
            if self._devices.pop(device_id, None) is None:
                return False
            self._save()
            return True

    def by_token(self, token: str) -> Device | None:
        """The device whose digest matches, compared in constant time per entry."""
        if not token:
            return None
        wanted = digest(token)
        with self._lock:
            for device in self._devices.values():
                if hmac.compare_digest(device.token_sha256, wanted):
                    return device
        return None

    def touch(self, device_id: str, monotonic_now: float) -> None:
        """Record ``last_seen_at``, writing the file at most once a minute per device."""
        with self._lock:
            device = self._devices.get(device_id)
            if device is None:
                return
            device.last_seen_at = _now()
            if monotonic_now - self._last_write.get(device_id, -1e9) >= LAST_SEEN_WRITE_INTERVAL:
                self._last_write[device_id] = monotonic_now
                try:
                    self._save()
                except OSError:
                    logger.warning("MCP Bridge device store could not be written", exc_info=True)


_store: DeviceStore | None = None


def get_device_store() -> DeviceStore:
    global _store
    path = Path(settings.mcp_bridge_store_path or ".auth/bridge_devices.json")
    if not path.is_absolute():
        path = Path.cwd() / path
    if _store is None or _store.path != path:
        _store = DeviceStore(path)
    return _store


def reset_device_store() -> None:
    """Tests: forget the cached store."""
    global _store
    _store = None
