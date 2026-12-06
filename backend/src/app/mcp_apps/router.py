"""MCP Apps router (CTR-0067, PRP-0034).

Provides RPC proxy endpoint for View-to-Server communication
and HTML serving endpoint for stored UI Resource files.
"""

import logging
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import HTMLResponse
from pydantic import BaseModel

from app.auth import verify_api_key
from app.mcp import connection
from app.mcp_apps.manager import is_app_callable, read_app_html

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/mcp-apps", tags=["MCP Apps"])


class RpcRequest(BaseModel):
    """JSON-RPC request from a View."""

    method: str
    params: dict[str, Any] = {}


@router.post("/{server_name}/rpc", dependencies=[Depends(verify_api_key)])
async def rpc_proxy(server_name: str, request: RpcRequest):
    """Proxy JSON-RPC requests from Views to MCP servers.

    Supports:
    - tools/call: Call an MCP server tool (403 when its visibility excludes "app")
    - resources/read: Read an MCP server resource
    """
    from app.mcp.lifecycle import _mcp_server_status, _mcp_tools

    # Find the MCP tool instance for this server
    tool = None
    for i, status in enumerate(_mcp_server_status):
        if status["name"] == server_name and status["status"] == "connected":
            if i < len(_mcp_tools):
                tool = _mcp_tools[i]
            break

    if tool is None:
        raise HTTPException(status_code=404, detail=f"MCP server not found: {server_name}")

    # Direct server communication through the MCP connection adapter (UDR-0221 D3):
    # MAF's function layer has no read_resource() and returns parsed contents, while a
    # View needs the protocol result. to_wire() emits the protocol's camelCase keys.
    try:
        if request.method == "tools/call":
            name = request.params.get("name", "")
            arguments = request.params.get("arguments", {})
            # A View may call only tools whose visibility includes "app" (UDR-0019 D11).
            if not is_app_callable(server_name, name):
                logger.warning("MCP App on %s called %s, which is not visible to apps; rejected", server_name, name)
                raise HTTPException(status_code=403, detail=f"Tool not available to apps: {name}")
            result = await connection.call_tool(tool, name, arguments)
            return {"result": connection.to_wire(result)}

        elif request.method == "resources/read":
            uri = request.params.get("uri", "")
            result = await connection.read_resource(tool, uri)
            return {"result": connection.to_wire(result)}

        else:
            raise HTTPException(status_code=400, detail=f"Unsupported RPC method: {request.method}")

    except HTTPException:
        raise
    except connection.McpConnectionUnavailable as e:
        raise HTTPException(status_code=502, detail=f"MCP server not connected: {server_name}") from e
    except Exception as e:
        logger.exception("RPC proxy error for %s", server_name)
        raise HTTPException(status_code=502, detail=f"MCP server error: {e!s}") from e


@router.get("/html/{thread_id}/{filename}", dependencies=[Depends(verify_api_key)])
async def serve_app_html(thread_id: str, filename: str):
    """Serve stored MCP App HTML for iframe loading."""
    html = read_app_html(thread_id, filename)
    if html is None:
        raise HTTPException(status_code=404, detail="HTML file not found")
    return HTMLResponse(content=html)
