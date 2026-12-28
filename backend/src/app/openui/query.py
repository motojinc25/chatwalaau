"""Query tools: the read-only tools a visual answer may call from the browser (CTR-0303, PRP-0294, UDR-0274).

A tool is a Query tool of a chat only when BOTH hold (D2):

1. the chat's agent has it right now -- the Prompt lane's AgentRegistry agent or the conversation's harness agent;
   for an MCP server: attached to the agent and in its ``allowed_tools`` -- and the requester's role may call it
   (``roles.tool_allowed``);
2. it is read-only: a built-in tool in :data:`BUILTIN_QUERY_TOOLS` / :data:`BUILTIN_QUERY_PREFIXES` (a subset of
   the web-search gate's read-only list (``web_search_gate``); file and skill tools are agent internals and never Query tools), or an MCP
   tool whose ``tools/list`` entry says ``annotations.readOnlyHint: true`` (recorded at discovery).

The same list feeds the guide ("Tools for Query", :func:`render_query_tools`) and the browser path
(``app.openui.router``), so the model is never offered a tool the server would refuse.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import logging
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from collections.abc import Iterable, Sequence

logger = logging.getLogger(__name__)

BUILTIN_QUERY_TOOLS: frozenset[str] = frozenset({"rag_search", "ontology_query"})
BUILTIN_QUERY_PREFIXES: tuple[str, ...] = ("weather_",)

#: The guide lists at most this many tools, each description cut at MAX_DESCRIPTION characters (D3).
MAX_LISTED_TOOLS = 24
MAX_DESCRIPTION = 200


@dataclass(frozen=True)
class QueryTool:
    """One Query tool of a chat: the exposed name the model writes, and how the server calls it."""

    name: str
    description: str
    parameters: dict[str, Any]
    kind: str  # "function" | "mcp"
    target: Any  # the FunctionTool, or the MCP tool object
    mcp_name: str = ""  # the original MCP tool name (kind "mcp")


def is_builtin_query_tool(name: str) -> bool:
    return name in BUILTIN_QUERY_TOOLS or name.startswith(BUILTIN_QUERY_PREFIXES)


def agent_tools(agent: Any) -> list[Any]:
    """Every tool an agent holds: its function tools and its MCP tools (MAF keeps MCP tools apart)."""
    options = getattr(agent, "default_options", None) or {}
    return [*(options.get("tools") or []), *(getattr(agent, "mcp_tools", None) or [])]


def _function_tool(tool: Any) -> Any | None:
    """A FunctionTool for a function tool or a plain callable (the harness factory passes callables)."""
    from agent_framework import FunctionTool

    if isinstance(tool, FunctionTool):
        return tool
    if callable(tool) and getattr(tool, "__name__", ""):
        from agent_framework import normalize_tools

        normalized = normalize_tools(tool)
        return normalized[0] if normalized and isinstance(normalized[0], FunctionTool) else None
    return None


def _schema(fn: Any) -> dict[str, Any]:
    try:
        schema = fn.parameters()
    except Exception:  # a tool without a readable schema is listed without arguments
        return {}
    return schema if isinstance(schema, dict) else {}


def _mcp_entries(tool: Any) -> list[QueryTool]:
    from app.mcp_apps.manager import read_only_mcp_tool

    server = getattr(tool, "name", "") or ""
    allowed = getattr(tool, "allowed_tools", None)
    out: list[QueryTool] = []
    for fn in getattr(tool, "_functions", None) or []:
        name = getattr(fn, "name", "") or ""
        if not name or (allowed is not None and name not in allowed):
            continue
        original = read_only_mcp_tool(server, name)
        if original is None:
            continue
        out.append(QueryTool(name, getattr(fn, "description", "") or "", _schema(fn), "mcp", tool, mcp_name=original))
    return out


def _is_mcp_tool(tool: Any) -> bool:
    try:
        from agent_framework import MCPStdioTool, MCPStreamableHTTPTool, MCPWebsocketTool
    except ImportError:  # pragma: no cover - the MCP extras are part of the product install
        return hasattr(tool, "_functions") and hasattr(tool, "allowed_tools")
    return isinstance(tool, (MCPStdioTool, MCPStreamableHTTPTool, MCPWebsocketTool)) or (
        hasattr(tool, "_functions") and hasattr(tool, "allowed_tools")
    )


def query_tools(tools: Iterable[Any], *, role: str | None = None) -> list[QueryTool]:
    """The Query tools among ``tools`` for a requester of ``role`` (D2), in the agent's order, names unique."""
    from app.auth.roles import tool_allowed

    out: list[QueryTool] = []
    seen: set[str] = set()
    for tool in tools:
        if isinstance(tool, dict):  # a hosted tool (web search): never a Query tool
            continue
        if _is_mcp_tool(tool):
            entries = _mcp_entries(tool)
        else:
            fn = _function_tool(tool)
            if fn is None or not is_builtin_query_tool(getattr(fn, "name", "") or ""):
                continue
            entries = [QueryTool(fn.name, getattr(fn, "description", "") or "", _schema(fn), "function", fn)]
        for entry in entries:
            if entry.name in seen or not tool_allowed(entry.name, role):
                continue
            seen.add(entry.name)
            out.append(entry)
    return out


def _type_of(schema: Any) -> str:
    if not isinstance(schema, dict):
        return "any"
    if "enum" in schema and isinstance(schema["enum"], list):
        return " | ".join(json.dumps(v, ensure_ascii=False) for v in schema["enum"][:8])
    kind = schema.get("type")
    if kind == "array":
        return f"{_type_of(schema.get('items'))}[]"
    if isinstance(kind, list):
        return " | ".join(str(k) for k in kind)
    if "anyOf" in schema and isinstance(schema["anyOf"], list):
        return " | ".join(_type_of(s) for s in schema["anyOf"][:4])
    return str(kind or "any")


def _signature(tool: QueryTool) -> str:
    props = tool.parameters.get("properties") if isinstance(tool.parameters, dict) else None
    required = set(tool.parameters.get("required") or []) if isinstance(tool.parameters, dict) else set()
    args = []
    for key, spec in (props or {}).items():
        args.append(f"{key}{'' if key in required else '?'}: {_type_of(spec)}")
    return f"{tool.name}({', '.join(args)})"


def render_query_tools(tools: Sequence[QueryTool]) -> str:
    """The run-time "Tools for Query" section of the query guide (D3)."""
    lines = ["## Tools for Query", ""]
    for tool in list(tools)[:MAX_LISTED_TOOLS]:
        description = " ".join(tool.description.split())
        if len(description) > MAX_DESCRIPTION:
            description = description[: MAX_DESCRIPTION - 3].rstrip() + "..."
        lines.append(f"- {_signature(tool)}" + (f" -- {description}" if description else ""))
    lines += ["", "These tools only read. Use no other tool name in Query."]
    return "\n".join(lines)


class QueryToolError(Exception):
    """The tool raised or reported an error."""


class QueryArgumentError(Exception):
    """The arguments do not fit the tool: a required one is missing or null, or validation failed (PRP-0295)."""


def first_line(text: str, limit: int = 300, *, lines: int = 1) -> str:
    """The first ``lines`` non-empty lines of a message on one line, cut at ``limit`` characters (UDR-0275 D4)."""
    parts = [part.strip() for part in str(text).splitlines() if part.strip()][:lines]
    line = " ".join(parts)
    return line if len(line) <= limit else line[: limit - 3].rstrip() + "..."


def missing_required(tool: QueryTool, arguments: dict[str, Any]) -> list[str]:
    """Required arguments of the tool's schema that are absent or null (UDR-0275 D4)."""
    required = tool.parameters.get("required") if isinstance(tool.parameters, dict) else None
    return [name for name in (required or []) if arguments.get(name) is None]


def _from_text(text: str) -> Any:
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return text


def _plain(value: Any) -> Any:
    """A JSON-able value from a tool result (a JSON string is parsed; Content lists give their text)."""
    if isinstance(value, str):
        return _from_text(value)
    if isinstance(value, (dict, int, float, bool)) or value is None:
        return value
    if isinstance(value, list):
        texts = [getattr(item, "text", None) for item in value]
        if value and all(isinstance(t, str) for t in texts):
            return _from_text("".join(texts))  # type: ignore[arg-type]
        return [_plain(item) for item in value]
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        return dump(mode="json")
    return str(value)


async def call_query_tool(tool: QueryTool, arguments: dict[str, Any]) -> Any:
    """Run one Query tool and return its result as JSON data (CTR-0303)."""
    if tool.kind == "mcp":
        from app.mcp import connection

        missing = missing_required(tool, arguments)
        if missing:
            raise QueryArgumentError(", ".join(missing) + (" are required" if len(missing) > 1 else " is required"))
        result = await connection.call_tool(tool.target, tool.mcp_name, arguments)
        if connection.is_error(result):
            texts = [getattr(c, "text", "") for c in getattr(result, "content", None) or []]
            raise QueryToolError(" ".join(t for t in texts if t) or "the MCP tool reported an error")
        structured = connection.structured_content(result)
        if structured is not None:
            return structured
        texts = [getattr(c, "text", None) for c in getattr(result, "content", None) or []]
        return _from_text("".join(t for t in texts if isinstance(t, str)))
    missing = missing_required(tool, arguments)
    if missing:
        raise QueryArgumentError(", ".join(missing) + (" are required" if len(missing) > 1 else " is required"))
    try:
        result = await tool.target.invoke(arguments=arguments)
    except Exception as exc:
        if type(exc).__name__ == "_FunctionArgumentValidationError" or "Invalid arguments" in str(exc):
            # "Invalid arguments ...: N validation errors" + the first field and its problem.
            raise QueryArgumentError(first_line(str(exc), lines=3)) from exc
        raise QueryToolError(str(exc) or type(exc).__name__) from exc
    return _plain(result)


__all__ = [
    "BUILTIN_QUERY_PREFIXES",
    "BUILTIN_QUERY_TOOLS",
    "MAX_DESCRIPTION",
    "MAX_LISTED_TOOLS",
    "QueryArgumentError",
    "QueryTool",
    "QueryToolError",
    "agent_tools",
    "call_query_tool",
    "first_line",
    "is_builtin_query_tool",
    "missing_required",
    "query_tools",
    "render_query_tools",
]
