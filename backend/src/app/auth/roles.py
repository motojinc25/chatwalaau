"""Admin and User roles (CTR-0298, PRP-0277, UDR-0257).

A person who signs in with Microsoft Entra ID holds the app role ``Admin`` or ``User``. Everybody else -- ID/password,
API keys, the same machine -- keeps today's rights (``admin``).

Two guarantees, both on the server:

1. **Operations.** :data:`RULES` classifies every operation as ``public``, ``user`` or ``admin``. A User session may
   call ``public`` and ``user`` operations only; an operation no rule matches is refused (fail closed), and the test
   of UDR-0255 D3 fails on it.
2. **Tools.** A run started by a User carries the role in a context variable. :func:`role_tool_guard`, a MAF function
   middleware on every agent built by the shared chokepoint, refuses the tools in :data:`USER_DENIED_TOOLS`. Harness
   agents (which bring their own shell) are refused to Users at the AG-UI endpoint. The App Setting
   ``user_coding_allowed`` lifts both for the coding tools and harness agents.
"""

from __future__ import annotations

import contextvars
from dataclasses import dataclass
import logging
from typing import TYPE_CHECKING, Any

from fastapi import HTTPException

if TYPE_CHECKING:
    from fastapi import Request

logger = logging.getLogger(__name__)

ADMIN = "admin"
USER = "user"
PUBLIC = "public"

#: Entra app role value -> ChatWalaau role (UDR-0257 D1). Admin wins when both are assigned.
ENTRA_ROLES: tuple[tuple[str, str], ...] = (("Admin", ADMIN), ("User", USER))


def role_from_claims(roles: list[str] | None) -> str | None:
    """The ChatWalaau role for an ID token's ``roles`` claim, or None when it grants neither."""
    granted = set(roles or [])
    for value, role in ENTRA_ROLES:
        if value in granted:
            return role
    return None


# ---- Operations (CTR-0298) -------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Rule:
    """Methods (``*`` = any) on a path template: ``exact`` matches it whole, otherwise it is a prefix."""

    methods: str
    path: str
    role: str
    exact: bool = False

    def matches(self, method: str, template: str) -> bool:
        if self.methods != "*" and method not in self.methods.split(","):
            return False
        if self.exact:
            return template == self.path
        return template == self.path or template.startswith(self.path.rstrip("/") + "/")


#: First match wins. ``user`` rules are the chat and what the chat page reads; everything else is ``admin``.
RULES: tuple[Rule, ...] = (
    # Sign-in (UDR-0255 D2, UDR-0256 D2).
    Rule("GET", "/api/auth/status", PUBLIC, exact=True),
    Rule("POST", "/api/auth/login", PUBLIC, exact=True),
    Rule("GET", "/api/auth/entra", PUBLIC),
    Rule("POST", "/api/auth/sessions/revoke-all", ADMIN, exact=True),
    Rule("*", "/api/auth", USER),
    # The chat.
    Rule("POST", "/ag-ui/", USER, exact=True),
    Rule("PATCH,PUT,DELETE", "/api/sessions/folders", ADMIN),
    Rule("*", "/api/sessions", USER),
    Rule("*", "/api/upload", USER),
    Rule("GET", "/api/uploads", USER),
    Rule("*", "/api/paint", USER),
    Rule("*", "/api/images", USER),
    Rule("POST", "/api/transcribe", USER, exact=True),
    Rule("POST", "/api/tts", USER, exact=True),
    Rule("*", "/api/mcp-apps", USER),
    # A visual answer's Query (CTR-0303): read-only tools of the chat's own agent, checked per call.
    Rule("POST", "/api/openui/query", USER, exact=True),
    Rule("GET", "/api/model", USER, exact=True),
    Rule("GET", "/api/commands", USER, exact=True),
    Rule("GET", "/api/templates", USER),
    Rule("GET", "/api/app-settings", USER, exact=True),
    Rule("GET", "/api/mcp/tools", USER, exact=True),
    Rule("GET", "/api/agents", USER, exact=True),
    Rule("GET", "/api/workflows", USER, exact=True),
    Rule("GET", "/api/workflows/{workflow_id}", USER, exact=True),
    # Choosing a workflow as this chat's run target validates it first (no change on the server).
    Rule("POST", "/api/workflows/{workflow_id}/validate", USER, exact=True),
    Rule("GET", "/api/harness-agents", USER, exact=True),
    Rule("GET", "/api/memory/status", USER, exact=True),
    Rule("GET", "/api/memory/liked/{thread_id}", USER, exact=True),
    Rule("GET", "/api/computer-use/status", USER, exact=True),
    Rule("GET", "/api/live/status", USER, exact=True),
    # AI discussions, except the coding workspace folders (UDR-0257 D3).
    Rule("GET", "/api/discussions/code/folders", ADMIN, exact=True),
    Rule("*", "/api/discussions", USER),
    # Ontologies are shared work, like chats (Q1).
    Rule("*", "/api/ontology", USER),
    # Chat shares (CTR-0298 v2, PRP-0288, UDR-0268 D5): the list of every share and the bulk stop are the Admins';
    # status, create, a chat's share and stopping one's own are the chat's. The snapshot read is public.
    Rule("GET", "/api/shares", ADMIN, exact=True),
    Rule("POST", "/api/shares/revoke", ADMIN, exact=True),
    Rule("*", "/api/shares", USER),
    Rule("GET", "/api/shared", PUBLIC),
    # Everything else -- keys, settings, models, MCP, skills, agents, harness and workflow authoring, cron,
    # pipelines, webhooks, memory files, the workspace, Live voice, usage -- is ADMIN by the fallback below.
)


def operation_role(method: str, template: str) -> str:
    """``public``, ``user`` or ``admin`` for one operation; unmatched is ``admin`` (fail closed)."""
    for rule in RULES:
        if rule.matches(method.upper(), template):
            return rule.role
    return ADMIN


def explicitly_classified(method: str, template: str) -> bool:
    """Whether a rule (not the fallback) classifies the operation."""
    return any(rule.matches(method.upper(), template) for rule in RULES)


def route_template(request: Request) -> str:
    route = request.scope.get("route")
    return getattr(route, "path_format", None) or getattr(route, "path", None) or request.url.path


ADMIN_ONLY_DETAIL = {"error": "admin_only", "message": "This needs the Admin role."}


def enforce_operation(request: Request, role: str) -> None:
    """Refuse a User an operation that is not ``public`` or ``user`` (403 ``admin_only``)."""
    if role != USER:
        return
    if operation_role(request.method, route_template(request)) == ADMIN:
        raise HTTPException(status_code=403, detail=ADMIN_ONLY_DETAIL)


# ---- Tools ------------------------------------------------------------------------------------------------------

#: Tools a User's run never gets (UDR-0257 D2): host access, automation and the shared memory.
CODING_TOOLS = frozenset({"file_read", "file_write", "bash_execute", "file_glob", "file_grep"})
USER_DENIED_TOOLS = CODING_TOOLS | frozenset(
    {
        "manage_cron",
        "manage_pipeline",
        "manage_webhook",
        "manage_memory",
        "manage_user_memory",
    }
)
COMPUTER_USE_PREFIX = "computer_"

_run_role: contextvars.ContextVar[str | None] = contextvars.ContextVar("chatwalaau_run_role", default=None)


def begin_run_role(role: str | None) -> None:
    """Record the role of the person who started this run (None: not a User session, no limit)."""
    _run_role.set(role)


def current_role() -> str | None:
    return _run_role.get()


def user_coding_allowed() -> bool:
    from app.core.config import settings

    return bool(getattr(settings, "user_coding_allowed", False))


def tool_allowed(name: str, role: str | None = None) -> bool:
    """Whether a run of ``role`` (default: this run's) may call tool ``name``."""
    role = current_role() if role is None else role
    if role != USER:
        return True
    if name in CODING_TOOLS and user_coding_allowed():
        return True
    return name not in USER_DENIED_TOOLS and not name.startswith(COMPUTER_USE_PREFIX)


TOOL_REFUSAL = "This tool is not available to you: it needs the Admin role in ChatWalaau."


async def role_tool_guard(context: Any, call_next: Any) -> None:
    """MAF function middleware: a User's run cannot call a denied tool (UDR-0257 D2)."""
    name = getattr(getattr(context, "function", None), "name", "") or ""
    if not tool_allowed(name):
        logger.info("tool %s refused for a User run", name)
        context.result = TOOL_REFUSAL
        return
    await call_next()


def _mark_function_middleware() -> None:
    """Mark the guard as MAF function middleware (MAF's decorator sets one attribute)."""
    try:
        from agent_framework import function_middleware
    except ImportError:  # pragma: no cover - MAF is a hard dependency of the product
        return
    function_middleware(role_tool_guard)


_mark_function_middleware()


def harness_allowed(role: str | None) -> bool:
    """Harness agents bring their own shell; a User runs them only with ``user_coding_allowed``."""
    return role != USER or user_coding_allowed()


# ---- Chat owner (UDR-0257 D4) -----------------------------------------------------------------------------------


def author_of(identity: Any) -> dict[str, str] | None:
    """``created_by`` for a chat made by a signed-in person; None for keys and the same machine."""
    if getattr(identity, "source", "") != "session":
        return None
    person = getattr(identity, "user_id", "") or f"{getattr(identity, 'method', '') or 'password'}:{identity.subject}"
    return {"id": person, "name": identity.subject}


def owns(identity: Any, record: dict[str, Any]) -> bool:
    """A User owns a chat whose ``created_by.id`` is theirs. Anybody else may act on any chat."""
    if getattr(identity, "role", ADMIN) != USER:
        return True
    created = record.get("created_by")
    return isinstance(created, dict) and bool(created.get("id")) and created.get("id") == identity.user_id


NOT_OWNER_DETAIL = {"error": "not_owner", "message": "Only the person who started this chat, or an Admin, may do this."}


__all__ = [
    "ADMIN",
    "ADMIN_ONLY_DETAIL",
    "NOT_OWNER_DETAIL",
    "PUBLIC",
    "RULES",
    "TOOL_REFUSAL",
    "USER",
    "USER_DENIED_TOOLS",
    "author_of",
    "begin_run_role",
    "current_role",
    "enforce_operation",
    "explicitly_classified",
    "harness_allowed",
    "operation_role",
    "owns",
    "role_from_claims",
    "role_tool_guard",
    "tool_allowed",
]
