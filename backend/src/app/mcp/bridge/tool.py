"""The MCP tool of a ``bridge`` entry (CTR-0060 v6, UDR-0250 D5).

``BridgeMCPTool`` subclasses MAF's PUBLIC ``MCPStdioTool`` and overrides only
``get_mcp_client()`` -- MAF's documented extension point -- so no private MAF name
is imported and every MCP gate that matches the public transport classes
(UDR-0221 D6) covers it. The client is one channel to (device, server): MCP
messages travel as ``mcp`` frames instead of stdio lines. No process starts here.
"""

from __future__ import annotations

import contextlib
from contextlib import asynccontextmanager
import logging
from typing import Any

from agent_framework import MCPStdioTool
import anyio

from app.mcp.bridge.hub import ChannelError, bridge_hub

logger = logging.getLogger(__name__)

#: The command MAF stores for a stdio tool; never executed for a bridge tool.
PLACEHOLDER_COMMAND = "wedx-mcp-bridge"


class BridgeMCPTool(MCPStdioTool):
    """An MCP tool whose transport is a WeDX MCP Bridge channel."""

    def __init__(self, *, name: str, device_id: str, server_id: str, **kwargs: Any) -> None:
        super().__init__(name=name, command=PLACEHOLDER_COMMAND, args=[], **kwargs)
        self.bridge_device_id = device_id
        self.bridge_server_id = server_id

    def get_mcp_client(self):  # type: ignore[override]
        return _channel_client(self.bridge_device_id, self.bridge_server_id)


def is_bridge_tool(obj: object) -> bool:
    return isinstance(obj, BridgeMCPTool)


@asynccontextmanager
async def _channel_client(device_id: str, server_id: str):
    """Yield (read_stream, write_stream) like ``mcp.client.stdio.stdio_client`` does."""
    from mcp import types
    from mcp.shared.message import SessionMessage

    read_writer, read_stream = anyio.create_memory_object_stream[SessionMessage | Exception](256)
    write_stream, write_reader = anyio.create_memory_object_stream[SessionMessage](256)

    def deliver(message: dict[str, Any] | None) -> None:
        if message is None:
            read_writer.close()
            return
        try:
            parsed: SessionMessage | Exception = SessionMessage(
                types.jsonrpc_message_adapter.validate_python(message, by_name=False)
            )
        except ValueError as exc:
            parsed = exc
        try:
            read_writer.send_nowait(parsed)
        except anyio.WouldBlock:
            logger.warning(
                "MCP Bridge: channel to %s/%s is not read fast enough; message dropped", device_id, server_id
            )
        except (anyio.ClosedResourceError, anyio.BrokenResourceError):
            pass

    try:
        channel = await bridge_hub.open_channel(device_id, server_id, deliver)
    except ChannelError:
        await _aclose(read_writer, read_stream, write_stream, write_reader)
        raise

    async def pump() -> None:
        try:
            async with write_reader:
                async for session_message in write_reader:
                    payload = session_message.message.model_dump(by_alias=True, mode="json", exclude_unset=True)
                    await bridge_hub.send_mcp(device_id, channel.id, payload)
        except (anyio.ClosedResourceError, anyio.BrokenResourceError, ChannelError):
            read_writer.close()

    async with anyio.create_task_group() as tg:
        tg.start_soon(pump)
        try:
            yield read_stream, write_stream
        finally:
            with anyio.CancelScope(shield=True):
                await bridge_hub.close_channel(device_id, channel.id)
                await _aclose(read_writer, read_stream, write_stream, write_reader)
            tg.cancel_scope.cancel()


async def _aclose(*streams: Any) -> None:
    for s in streams:
        with contextlib.suppress(Exception):
            await s.aclose()
