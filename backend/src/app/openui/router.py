"""``POST /api/openui/query``: a visual answer's Query runs one read-only tool (CTR-0303, PRP-0294, UDR-0274 D4).

The browser never reaches a tool directly. This route resolves the chat's agent (the Prompt lane AgentRegistry agent,
or the conversation's harness agent), accepts only a Query tool of that agent for this requester
(``app.openui.query``), runs it with the requester's role through the agent's own tool object, and returns the
result as JSON. Limits: 8 KB of arguments, 30 calls a minute per identity, 30 s, 256 KB of result. One log line and
one audit line per call, never with the arguments or the result.
"""

from __future__ import annotations

import asyncio
from collections import deque
import json
import logging
import threading
import time
from typing import Any

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from pydantic import BaseModel, Field

from app.auth import Identity, verify_api_key

logger = logging.getLogger(__name__)

MAX_ARGUMENTS_BYTES = 8 * 1024
MAX_RESULT_BYTES = 256 * 1024
TIMEOUT_SECONDS = 30.0
RATE_LIMIT = 30
RATE_WINDOW_SECONDS = 60.0

_calls: dict[str, deque[float]] = {}
_calls_lock = threading.Lock()


class QueryRequest(BaseModel):
    thread_id: str = Field(default="", max_length=200)
    harness_id: str | None = Field(default=None, max_length=200)
    tool: str = Field(default="", max_length=200)
    arguments: Any = None


def _refuse(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"error": code, "message": message})


def _identity_key(identity: Identity) -> str:
    return f"{identity.source}:{identity.user_id or identity.key_id or identity.subject}"


def _rate_ok(key: str, now: float | None = None) -> bool:
    """Count this call; False when the identity made RATE_LIMIT calls in the last window (refused calls count)."""
    now = time.monotonic() if now is None else now
    with _calls_lock:
        window = _calls.setdefault(key, deque())
        while window and now - window[0] >= RATE_WINDOW_SECONDS:
            window.popleft()
        window.append(now)
        return len(window) <= RATE_LIMIT


def reset_rate_limits() -> None:
    """Forget every counted call (tests)."""
    with _calls_lock:
        _calls.clear()


def _audit(request: Request, identity: Identity, tool: str, outcome: str, started: float) -> None:
    millis = int((time.monotonic() - started) * 1000)
    logger.info("openui query tool=%s outcome=%s ms=%d by=%s", tool or "-", outcome, millis, identity.source)
    if identity.source != "session":
        return
    from app.auth import audit

    audit.record(
        "openui_query",
        method=identity.method or "password",
        client=request.client.host if request.client else None,
        user=identity.user_id or identity.subject,
        tool=tool,
        outcome=outcome,
        ms=millis,
    )


def _chat_record(thread_id: str) -> dict[str, Any] | None:
    """The stored chat, or None (an unreadable record counts as absent)."""
    from app.session.storage import read_session_json

    try:
        record = read_session_json(thread_id)
    except Exception:
        return None
    return record if isinstance(record, dict) else None


async def _chat_agent(
    body: QueryRequest, role: str | None, agent_registry: Any, record: dict[str, Any]
) -> tuple[Any, str]:
    """The chat's agent and its lane ("prompt" / "harness"), after the switch and role checks."""
    from app.auth.roles import harness_allowed
    from app.core.config import settings

    if not body.harness_id:
        if not getattr(settings, "openui_enabled", False):
            raise _refuse(404, "visual_answers_off", "Visual answers are turned off.")
        try:
            return agent_registry.get(None), "prompt"
        except ValueError as exc:
            raise _refuse(404, "no_agent", str(exc)) from exc

    if not harness_allowed(role):
        raise _refuse(403, "admin_only", "Harness agents need the Admin role.")
    from app.agent.harness.loader import resolve_spec
    from app.agent.harness.runtime import agent_for_thread
    from app.agent.harness.spec import HarnessAgentError

    try:
        spec = resolve_spec(body.harness_id)
    except HarnessAgentError as exc:
        raise _refuse(404, "harness_not_found", str(exc)) from exc
    if not getattr(spec, "openui_enabled", False):
        raise _refuse(404, "visual_answers_off", "Visual answers are turned off for this harness agent.")
    try:
        agent, _session, _model = await agent_for_thread(body.harness_id, body.thread_id, project=_project_of(record))
    except HarnessAgentError as exc:
        raise _refuse(404, "harness_not_found", str(exc)) from exc
    return agent, "harness"


def _project_of(record: dict[str, Any]) -> str:
    """The harness project folder stored on the chat ("" = the workspace root, UDR-0225 D1)."""
    value = record.get("harness_project")
    return value if isinstance(value, str) else ""


def register_openui(app: FastAPI, *, agent_registry: Any) -> None:
    """Mount ``POST /api/openui/query`` over the live AgentRegistry (UDR-0064 D2: shared by reference)."""
    router = APIRouter(prefix="/api/openui", tags=["OpenUI"])

    @router.post("/query")
    async def openui_query(body: QueryRequest, request: Request, identity: Identity = Depends(verify_api_key)):
        from app.auth.roles import NOT_OWNER_DETAIL, begin_run_role, owns
        from app.openui.query import (
            QueryArgumentError,
            QueryToolError,
            agent_tools,
            call_query_tool,
            first_line,
            query_tools,
        )

        started = time.monotonic()
        role = identity.role if identity.source == "session" else None
        tool_name = body.tool.strip()
        try:
            if not _rate_ok(_identity_key(identity)):
                raise _refuse(429, "rate_limited", "Too many live-data requests. Try again in a minute.")
            if not tool_name or not body.thread_id.strip():
                raise _refuse(400, "bad_arguments", "A tool and a chat are required.")
            arguments = {} if body.arguments is None else body.arguments
            if not isinstance(arguments, dict):
                raise _refuse(400, "bad_arguments", "The arguments must be an object.")
            if len(json.dumps(arguments, ensure_ascii=False).encode("utf-8")) > MAX_ARGUMENTS_BYTES:
                raise _refuse(400, "bad_arguments", "The arguments are too large.")
            record = _chat_record(body.thread_id)
            if record is None:
                raise _refuse(404, "chat_not_found", "This chat is not stored.")
            if not owns(identity, record):
                raise HTTPException(status_code=403, detail=NOT_OWNER_DETAIL)

            agent, _lane = await _chat_agent(body, role, agent_registry, record)
            allowed = {t.name: t for t in query_tools(agent_tools(agent), role=role)}
            tool = allowed.get(tool_name)
            if tool is None:
                raise _refuse(403, "tool_not_allowed", f"{tool_name} cannot be used by a visual in this chat.")

            begin_run_role(role)
            try:
                data = await asyncio.wait_for(call_query_tool(tool, arguments), timeout=TIMEOUT_SECONDS)
            except TimeoutError as exc:
                raise _refuse(504, "timeout", f"{tool_name} did not answer in time.") from exc
            except QueryArgumentError as exc:
                # PRP-0295 (UDR-0275 D4): a missing / null required argument or a validation error is the caller's.
                raise _refuse(400, "bad_arguments", f"{tool_name}: {exc}") from exc
            except QueryToolError as exc:
                raise _refuse(502, "tool_error", f"{tool_name} failed: {first_line(str(exc))}") from exc
            payload = {"data": data}
            if len(json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")) > MAX_RESULT_BYTES:
                raise _refuse(502, "result_too_large", f"{tool_name} returned too much data for a visual.")
        except HTTPException as exc:
            detail = exc.detail if isinstance(exc.detail, dict) else {}
            _audit(request, identity, tool_name, str(detail.get("error") or exc.status_code), started)
            raise
        _audit(request, identity, tool_name, "ok", started)
        return payload

    app.include_router(router)
    logger.info("OpenUI query endpoint registered at /api/openui/query")


__all__ = ["register_openui", "reset_rate_limits"]
