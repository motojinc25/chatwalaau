"""Presence changes -> refresh that PC's bridge tools -> rebuild the agents (UDR-0250 D6).

A device that connects, disconnects or announces a new server list schedules one
refresh, debounced 1 s per device. The refresh runs under the MCP reload lock
(``refresh_bridge_device``); only when a bridge tool's status changed are the agents
rebuilt and the harness cache cleared, as a saved MCP change does.
"""

from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING

from app.mcp.bridge.hub import bridge_hub

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

logger = logging.getLogger(__name__)

DEBOUNCE_SEC = 1.0

_tasks: dict[str, asyncio.Task] = {}
_rebuild: Callable[[], Awaitable[None]] | None = None
_clear: Callable[[str], Awaitable[None]] | None = None


async def _run(device_id: str) -> None:
    await asyncio.sleep(DEBOUNCE_SEC)
    from app.mcp.lifecycle import refresh_bridge_device

    try:
        changed = await refresh_bridge_device(device_id)
        if changed and _rebuild is not None:
            await _rebuild()
            if _clear is not None:
                await _clear("mcp_bridge_presence")
            logger.info("MCP Bridge: agents rebuilt after a presence change of %s", device_id)
    except Exception:
        logger.exception("MCP Bridge: refreshing the tools of %s failed", device_id)
    finally:
        if _tasks.get(device_id) is asyncio.current_task():
            _tasks.pop(device_id, None)


def on_presence(device_id: str, event: str) -> None:  # noqa: ARG001 - every event refreshes the same way
    """The hub's listener: always called on the event loop (from the socket task)."""
    previous = _tasks.get(device_id)
    if previous is not None and not previous.done():
        previous.cancel()
    _tasks[device_id] = asyncio.get_running_loop().create_task(_run(device_id))


def install(rebuild: Callable[[], Awaitable[None]], clear: Callable[[str], Awaitable[None]]) -> None:
    """Called once by the MCP management router, which owns the agent rebuild."""
    global _rebuild, _clear
    _rebuild, _clear = rebuild, clear
    bridge_hub.add_listener(on_presence)
