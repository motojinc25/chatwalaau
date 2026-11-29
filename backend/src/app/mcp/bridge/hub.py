"""Connected devices, channels and presence (CTR-0290, UDR-0250 D1, D6, D8).

One process holds every bridge socket in memory (D8). A device has at most one
connection; a newer one replaces the older (close 4409). A channel is one MCP
session: :class:`~app.mcp.bridge.tool.BridgeMCPTool` opens it, the socket loop
routes ``mcp`` frames to it, and a closed socket ends every channel of that device.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field
import logging
import secrets
import time
from typing import Any

from starlette.websockets import WebSocket, WebSocketDisconnect

from app.mcp.bridge import protocol as p

logger = logging.getLogger(__name__)


class ChannelError(ConnectionError):
    """A channel could not be opened (device offline, not exposed, start failed, timeout)."""


@dataclass
class Channel:
    id: str
    server: str
    #: Called with each MCP message object from the bridge, then with ``None`` when the channel ends.
    deliver: Callable[[dict[str, Any] | None], None]
    opened: asyncio.Future = field(default_factory=lambda: asyncio.get_running_loop().create_future())
    closed: bool = False


@dataclass
class DeviceConn:
    device_id: str
    name: str
    websocket: WebSocket
    servers: list[dict[str, str]]
    bridge: dict[str, Any]
    channels: dict[str, Channel] = field(default_factory=dict)
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    connected_at: float = field(default_factory=time.time)

    async def send(self, frame: dict[str, Any]) -> None:
        text = p.dumps(frame)
        if len(text.encode("utf-8")) > p.MAX_FRAME_BYTES:
            # Section 7: the hub never sends a frame over the limit.
            channel = frame.get("channel")
            text = p.dumps(p.error(p.FRAME_TOO_LARGE, "message too large for the hub", channel))
        async with self.send_lock:
            await self.websocket.send_text(text)


#: A presence listener gets (device_id, event) with event "online" | "offline" | "servers".
PresenceListener = Callable[[str, str], None]


class BridgeHub:
    def __init__(self) -> None:
        self.devices: dict[str, DeviceConn] = {}
        self._listeners: list[PresenceListener] = []

    # ------------------------------------------------------------- presence

    def add_listener(self, listener: PresenceListener) -> None:
        if listener not in self._listeners:
            self._listeners.append(listener)

    def remove_listener(self, listener: PresenceListener) -> None:
        if listener in self._listeners:
            self._listeners.remove(listener)

    def _notify(self, device_id: str, event: str) -> None:
        for listener in list(self._listeners):
            try:
                listener(device_id, event)
            except Exception:
                logger.exception("MCP Bridge presence listener failed")

    def is_online(self, device_id: str) -> bool:
        return device_id in self.devices

    def servers_of(self, device_id: str) -> list[dict[str, str]]:
        conn = self.devices.get(device_id)
        return list(conn.servers) if conn else []

    def announces(self, device_id: str, server: str) -> bool:
        return any(s["id"] == server for s in self.servers_of(device_id))

    # ------------------------------------------------------------- channels

    async def open_channel(
        self, device_id: str, server: str, deliver: Callable[[dict[str, Any] | None], None]
    ) -> Channel:
        conn = self.devices.get(device_id)
        if conn is None:
            raise ChannelError(f"the PC '{device_id}' is not connected")
        channel = Channel(id="c" + secrets.token_hex(4), server=server, deliver=deliver)
        conn.channels[channel.id] = channel
        try:
            await conn.send({"type": "open", "channel": channel.id, "server": server})
            await asyncio.wait_for(asyncio.shield(channel.opened), timeout=p.OPEN_TIMEOUT_SEC)
        except TimeoutError:
            conn.channels.pop(channel.id, None)
            raise ChannelError(f"the PC did not open '{server}' within {p.OPEN_TIMEOUT_SEC} s") from None
        except ChannelError:
            conn.channels.pop(channel.id, None)
            raise
        except Exception as exc:
            conn.channels.pop(channel.id, None)
            raise ChannelError(f"the PC connection failed: {exc}") from exc
        return channel

    async def send_mcp(self, device_id: str, channel_id: str, message: dict[str, Any]) -> None:
        conn = self.devices.get(device_id)
        if conn is None or channel_id not in conn.channels:
            raise ChannelError("the PC connection is closed")
        await conn.send({"type": "mcp", "channel": channel_id, "message": message})

    async def close_channel(self, device_id: str, channel_id: str) -> None:
        conn = self.devices.get(device_id)
        if conn is None:
            return
        channel = conn.channels.pop(channel_id, None)
        if channel is None:
            return
        channel.closed = True
        try:
            await conn.send({"type": "close", "channel": channel_id, "reason": "closed by the hub"})
        except Exception:
            logger.debug("MCP Bridge close frame not sent", exc_info=True)

    @staticmethod
    def _end(channel: Channel) -> None:
        if not channel.opened.done():
            channel.opened.set_exception(ChannelError("the PC closed the channel"))
            # Retrieved here so an unawaited failure is not reported as a leak.
            channel.opened.exception()
        if not channel.closed:
            channel.closed = True
            channel.deliver(None)

    # ------------------------------------------------------------- the socket

    async def serve(self, websocket: WebSocket, device_id: str, device_name: str, on_seen: Callable[[], None]) -> None:
        """Run one accepted, authenticated socket until it closes (CTR-0290)."""
        try:
            text = await asyncio.wait_for(websocket.receive_text(), timeout=p.HELLO_TIMEOUT_SEC)
            hello = p.parse(text)
        except (TimeoutError, p.BadFrame):
            await websocket.close(code=p.CLOSE_PROTOCOL_ERROR)
            return
        except WebSocketDisconnect:
            return
        if not hello or hello.get("type") != "hello":
            await websocket.close(code=p.CLOSE_PROTOCOL_ERROR)
            return
        conn = DeviceConn(
            device_id=device_id,
            name=device_name,
            websocket=websocket,
            servers=p.servers_of(hello),
            bridge=hello.get("bridge") if isinstance(hello.get("bridge"), dict) else {},
        )
        old = self.devices.get(device_id)
        self.devices[device_id] = conn
        if old is not None:
            logger.info("MCP Bridge: device %s reconnected; closing its older connection (4409)", device_id)
            for channel in list(old.channels.values()):
                self._end(channel)
            old.channels.clear()
            try:
                await old.websocket.close(code=p.CLOSE_REPLACED)
            except Exception:
                logger.debug("closing the replaced bridge socket failed", exc_info=True)
        from app.core.version import get_app_version

        await conn.send(
            {
                "type": "welcome",
                "protocol": p.PROTOCOL,
                "hub": {"name": "ChatWalaau", "version": get_app_version()},
                "device_id": device_id,
                "ping_interval_sec": p.PING_INTERVAL_SEC,
                "max_frame_bytes": p.MAX_FRAME_BYTES,
            }
        )
        logger.info("MCP Bridge: device %s (%s) online with %d server(s)", device_id, device_name, len(conn.servers))
        on_seen()
        self._notify(device_id, "online")
        try:
            await self._loop(conn, on_seen)
        finally:
            for channel in list(conn.channels.values()):
                self._end(channel)
            conn.channels.clear()
            if self.devices.get(device_id) is conn:
                del self.devices[device_id]
                logger.info("MCP Bridge: device %s offline", device_id)
                self._notify(device_id, "offline")

    async def _loop(self, conn: DeviceConn, on_seen: Callable[[], None]) -> None:
        ws = conn.websocket
        while True:
            try:
                text = await asyncio.wait_for(ws.receive_text(), timeout=p.SILENCE_LIMIT_SEC)
            except TimeoutError:
                await _close_quietly(ws, p.CLOSE_GOING_AWAY)
                return
            except (WebSocketDisconnect, RuntimeError):
                return
            try:
                frame = p.parse(text)
            except p.BadFrame:
                await _close_quietly(ws, p.CLOSE_PROTOCOL_ERROR)
                return
            if frame is None:
                continue
            on_seen()
            await self._on_frame(conn, frame)

    async def _on_frame(self, conn: DeviceConn, frame: dict[str, Any]) -> None:
        kind = frame["type"]
        if kind == "ping":
            await conn.send({"type": "pong", "seq": frame.get("seq")})
        elif kind == "servers":
            conn.servers = p.servers_of(frame)
            gone = [c for c in conn.channels.values() if not any(s["id"] == c.server for s in conn.servers)]
            for channel in gone:
                conn.channels.pop(channel.id, None)
                self._end(channel)
            self._notify(conn.device_id, "servers")
        elif kind == "opened":
            channel = conn.channels.get(str(frame.get("channel")))
            if channel is not None and not channel.opened.done():
                channel.opened.set_result(True)
        elif kind == "mcp":
            channel_id = str(frame.get("channel"))
            channel = conn.channels.get(channel_id)
            message = frame.get("message")
            if channel is None:
                await conn.send(p.error(p.UNKNOWN_CHANNEL, "unknown channel", channel_id))
            elif isinstance(message, dict):
                channel.deliver(message)
        elif kind == "close":
            channel = conn.channels.pop(str(frame.get("channel")), None)
            if channel is not None:
                self._end(channel)
        elif kind == "error":
            channel_id = frame.get("channel")
            channel = conn.channels.get(str(channel_id)) if channel_id is not None else None
            if channel is not None and not channel.opened.done():
                conn.channels.pop(channel.id, None)
                code = frame.get("code") or "error"
                reason = frame.get("message") or code
                channel.opened.set_exception(ChannelError(f"the PC refused '{channel.server}': {code} ({reason})"))
            else:
                logger.info("MCP Bridge: device %s reported %s", conn.device_id, frame.get("code"))
        # hello again, welcome, open and pong are not for a hub: ignored.

    async def disconnect(self, device_id: str, code: int) -> None:
        conn = self.devices.get(device_id)
        if conn is not None:
            await _close_quietly(conn.websocket, code)

    def snapshot(self) -> dict[str, dict[str, Any]]:
        return {
            d: {"servers": list(c.servers), "bridge": dict(c.bridge), "connected_at": c.connected_at}
            for d, c in self.devices.items()
        }


async def _close_quietly(ws: WebSocket, code: int) -> None:
    try:
        await ws.close(code=code)
    except Exception:
        logger.debug("closing a bridge socket failed", exc_info=True)


bridge_hub = BridgeHub()
