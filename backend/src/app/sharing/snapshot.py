"""The snapshot projection of a shared chat (CTR-0300, UDR-0268 D2).

A shared link is read without a credential, so what it returns is an ALLOW-LIST built here, never the session
record: the title and, per user / assistant message of the version shown (top-level ``messages``), its text, the
names of its attachments, its generated images, the names of the tools an answer used and the speaker of an AI
discussion turn. Reasoning, tool arguments and results, usage, activity logs, MCP App views, run records, attachment
files, upload URLs, translations, other versions, memory and profile data and ``created_by`` never leave this
function.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote

from app.image_gen.names import IMAGE_RESULT_TOOL_NAMES

if TYPE_CHECKING:
    from pathlib import Path

#: Characters allowed in a copied image's name (the upload store's own generated names fit).
_SAFE_NAME = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
_TEXT_TYPES = ("text", "text_content")
_ROLES = ("user", "assistant")


def _attachment_name(uri: str) -> str:
    """The file name a reader sees for an attachment; never its path or URL."""
    if uri.startswith("data:"):
        return "image"
    name = unquote(uri.rsplit("/", 1)[-1].split("?", 1)[0]).strip()
    return name or "attachment"


def safe_image_name(name: str) -> bool:
    """Whether ``name`` may be a file name inside a share's images folder."""
    return bool(name) and len(name) <= 200 and name not in {".", ".."} and set(name) <= _SAFE_NAME


def _image_urls(result: Any) -> list[str]:
    if not isinstance(result, str):
        return []
    try:
        parsed = json.loads(result)
    except (json.JSONDecodeError, TypeError):
        return []
    images = parsed.get("images") if isinstance(parsed, dict) else None
    if not isinstance(images, list):
        return []
    return [item["url"] for item in images if isinstance(item, dict) and isinstance(item.get("url"), str)]


def _local_upload(url: str, thread_id: str, upload_root: Path) -> Path | None:
    """The upload file a generated image URL of THIS chat points at, or None."""
    prefix = f"/api/uploads/{thread_id}/"
    path = unquote(url.split("?", 1)[0])
    if not path.startswith(prefix):
        return None
    name = path[len(prefix) :]
    if not safe_image_name(name):
        return None
    folder = (upload_root / thread_id).resolve()
    candidate = (folder / name).resolve()
    if candidate.parent != folder or not candidate.is_file():
        return None
    return candidate


def build_snapshot(data: dict[str, Any], thread_id: str, upload_root: Path) -> tuple[dict[str, Any], dict[str, Path]]:
    """Project a session record into ``({title, messages}, {image name: source file})``."""
    messages: list[dict[str, Any]] = []
    images: dict[str, Path] = {}
    for raw in data.get("messages") or []:
        if not isinstance(raw, dict) or raw.get("role") not in _ROLES:
            continue
        contents = [c for c in raw.get("contents") or [] if isinstance(c, dict)]
        text = "".join(c["text"] for c in contents if c.get("type") in _TEXT_TYPES and isinstance(c.get("text"), str))
        attachments = [
            {"name": _attachment_name(c["uri"])}
            for c in contents
            if c.get("type") == "image_url" and isinstance(c.get("uri"), str)
        ]
        shown: list[dict[str, str]] = []
        tools: list[str] = []
        for call in raw.get("tool_calls") or []:
            if not isinstance(call, dict):
                continue
            name = call.get("name")
            if name in IMAGE_RESULT_TOOL_NAMES:
                for url in _image_urls(call.get("result")):
                    source = _local_upload(url, thread_id, upload_root)
                    if source is not None and source.name not in images:
                        images[source.name] = source
                        shown.append({"name": source.name})
            elif isinstance(name, str) and name and name not in tools:
                tools.append(name)
        if not (text.strip() or attachments or shown or tools):
            continue
        entry: dict[str, Any] = {
            "role": raw["role"],
            "text": text,
            "attachments": attachments,
            "images": shown,
            "tools": tools,
        }
        discussion = raw.get("discussion")
        if isinstance(discussion, dict) and isinstance(discussion.get("display_name"), str):
            entry["speaker"] = discussion["display_name"]
        messages.append(entry)
    title = data.get("title") if isinstance(data.get("title"), str) else ""
    return {"title": title, "messages": messages}, images


__all__ = ["build_snapshot", "safe_image_name"]
