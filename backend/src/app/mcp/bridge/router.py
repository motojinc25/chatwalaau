"""Discovery, pairing, administration and the bridge socket (CTR-0290, CTR-0291, UDR-0250 D2-D4).

Off unless ``MCP_BRIDGE_ENABLED=true``: discovery and every bridge endpoint answer
404 and the socket closes with 1008. The device-code and token endpoints are the
only pre-auth bridge endpoints (endpoint-level exemptions, like ``/api/auth/login``);
the administrator endpoints use ``verify_key_admin`` and refuse demo mode. A device
token reaches only the socket; it is never an API key.
"""

from __future__ import annotations

import logging
import time
from typing import Any

from fastapi import APIRouter, Depends, FastAPI, HTTPException, WebSocket
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app.auth import verify_key_admin
from app.core.config import settings
from app.mcp.bridge import protocol as p
from app.mcp.bridge.hub import bridge_hub
from app.mcp.bridge.pairing import EXPIRES_IN, TooMany, pairings
from app.mcp.bridge.store import get_device_store

logger = logging.getLogger(__name__)


def _enabled() -> bool:
    return bool(getattr(settings, "mcp_bridge_enabled", False))


def _require_enabled() -> None:
    if not _enabled():
        raise HTTPException(status_code=404, detail={"error": "mcp_bridge_disabled"})


def _refuse_demo() -> None:
    from app.demo import is_demo_mode

    if is_demo_mode():
        raise HTTPException(status_code=403, detail={"error": "demo_mode"})


class DeviceCodeRequest(BaseModel):
    client_name: str = Field(default="", max_length=100)
    client_version: str = Field(default="", max_length=40)
    os: str = Field(default="", max_length=40)
    arch: str = Field(default="", max_length=40)


class TokenRequest(BaseModel):
    device_code: str = Field(min_length=1, max_length=200)


class ApproveRequest(BaseModel):
    user_code: str = Field(min_length=8, max_length=20)
    name: str = Field(default="", max_length=80)


class DenyRequest(BaseModel):
    user_code: str = Field(min_length=8, max_length=20)


def discovery_body() -> dict[str, Any]:
    from app.core.version import get_app_version

    return {
        "name": "ChatWalaau",
        "version": get_app_version(),
        "protocols": [p.PROTOCOL],
        "device_authorization_endpoint": p.DEVICE_CODE_PATH,
        "token_endpoint": p.TOKEN_PATH,
        "websocket_endpoint": p.WEBSOCKET_PATH,
    }


def devices_view() -> dict[str, Any]:
    live = bridge_hub.snapshot()
    devices = []
    for d in get_device_store().list():
        row = d.public()
        conn = live.get(d.id)
        row["online"] = conn is not None
        row["servers"] = conn["servers"] if conn else []
        if conn and conn["bridge"].get("version"):
            row["client_version"] = str(conn["bridge"]["version"])
        devices.append(row)
    return {"enabled": _enabled(), "devices": devices, "pending": pairings.pending_view() if _enabled() else []}


def register_bridge(app: FastAPI) -> None:
    """Mount the hub (before the SPA fallback, which main registers last)."""

    @app.get(p.DISCOVERY_PATH, include_in_schema=False)
    async def bridge_discovery() -> dict[str, Any]:
        _require_enabled()
        return discovery_body()

    router = APIRouter(prefix="/api/mcp/bridge", tags=["mcp-bridge"])

    @router.post("/device/code")
    async def device_code(body: DeviceCodeRequest) -> JSONResponse:
        """Pre-auth (CTR-0291): a code is useless until an administrator approves it."""
        _require_enabled()
        try:
            pending = pairings.start(body.model_dump())
        except TooMany:
            return JSONResponse(status_code=429, content={"error": "too_many_pending"})
        logger.info("MCP Bridge: pairing requested by %s (%s)", body.client_name or "a bridge", body.os or "?")
        return JSONResponse(
            {
                "device_code": pending.device_code,
                "user_code": p.display_user_code(pending.user_code),
                "verification_uri": p.VERIFICATION_URI,
                "expires_in": EXPIRES_IN,
                "interval": pending.interval,
            }
        )

    @router.post("/device/token")
    async def device_token(body: TokenRequest) -> JSONResponse:
        """Pre-auth (CTR-0291): RFC 8628 errors until approved, then the token exactly once."""
        _require_enabled()
        status, answer = pairings.poll(body.device_code)
        return JSONResponse(status_code=status, content=answer)

    @router.get("/devices", dependencies=[Depends(verify_key_admin)])
    async def list_devices() -> dict[str, Any]:
        return devices_view()

    @router.post("/approve", dependencies=[Depends(verify_key_admin)])
    async def approve(body: ApproveRequest) -> dict[str, Any]:
        _require_enabled()
        _refuse_demo()

        def grant(pending) -> dict[str, Any]:
            name = body.name.strip() or pending.client.get("client_name") or "PC"
            device, token = get_device_store().add(name=name, client=pending.client)
            logger.info("MCP Bridge: device %s (%s) approved", device.id, name)
            return {"access_token": token, "token_type": "Bearer", "device_id": device.id, "device_name": device.name}

        if pairings.approve(body.user_code, body.name, grant) is None:
            raise HTTPException(status_code=404, detail={"error": "code_not_found"})
        return devices_view()

    @router.post("/deny", dependencies=[Depends(verify_key_admin)])
    async def deny(body: DenyRequest) -> dict[str, Any]:
        _require_enabled()
        _refuse_demo()
        if not pairings.deny(body.user_code):
            raise HTTPException(status_code=404, detail={"error": "code_not_found"})
        return devices_view()

    @router.delete("/devices/{device_id}", dependencies=[Depends(verify_key_admin)])
    async def revoke(device_id: str) -> dict[str, Any]:
        _refuse_demo()
        if not get_device_store().remove(device_id):
            raise HTTPException(status_code=404, detail={"error": "device_not_found"})
        await bridge_hub.disconnect(device_id, p.CLOSE_UNAUTHORIZED)
        logger.info("MCP Bridge: device %s revoked", device_id)
        return devices_view()

    @router.websocket("/connect")
    async def connect(websocket: WebSocket) -> None:
        """The bridge socket (CTR-0290). Authenticated by the device token only (UDR-0250 D4)."""
        if not _enabled():
            await websocket.close(code=p.CLOSE_NOT_OFFERED)
            return
        auth = websocket.headers.get("authorization") or ""
        token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
        device = get_device_store().by_token(token)
        requested = websocket.scope.get("subprotocols") or []
        await websocket.accept(subprotocol=p.SUBPROTOCOL if p.SUBPROTOCOL in requested else None)
        if device is None:
            # Accepted first so the bridge can read the code (spec section 4).
            await websocket.close(code=p.CLOSE_UNAUTHORIZED)
            return
        store = get_device_store()
        await bridge_hub.serve(websocket, device.id, device.name, lambda: store.touch(device.id, time.monotonic()))

    app.include_router(router)


__all__ = ["devices_view", "discovery_body", "register_bridge"]
