"""Versions of a conversation (CTR-0014 v11, CTR-0015 v10, PRP-0282, UDR-0262).

``messages`` stays the conversation that is shown and the only list the model reads (D1). The other versions are
kept beside it, in the top-level ``versions``::

    versions: {<parent id>: [{id, created_at, is_current, messages?}, ...]}

The parent is the stored message right before the point where the versions part (``""`` = the start of the chat).
The versions of a point are in creation order; exactly one is current, and ITS messages are ``messages`` after the
parent -- they are not stored a second time. A version's own later points stay under their own parent ids; while
that version is not current they are simply not on the shown conversation. No tree is stored.

Every function here mutates the record it is given and is meant to run inside a locked read-modify-write
(``update_session_json``).
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any
import uuid

if TYPE_CHECKING:
    from collections.abc import Iterator

#: The parent key of a point at the start of the chat.
ROOT = ""


class VersionConflict(Exception):
    """The tab's list does not match the chat, or the point or version is not there (409 history_changed)."""


def _visible(message: Any) -> bool:
    """A message the SPA shows: its positions count user and assistant messages only (``convertMafMessages``)."""
    return isinstance(message, dict) and message.get("role") in ("user", "assistant")


def _messages(data: dict[str, Any]) -> list[Any]:
    messages = data.get("messages")
    return messages if isinstance(messages, list) else []


def _points(data: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    raw = data.get("versions")
    return raw if isinstance(raw, dict) else {}


def _store(data: dict[str, Any], points: dict[str, list[dict[str, Any]]]) -> None:
    if points:
        data["versions"] = points
    else:
        data.pop("versions", None)


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _new_version(*, current: bool, messages: list[Any] | None = None) -> dict[str, Any]:
    version: dict[str, Any] = {"id": uuid.uuid4().hex, "created_at": _now(), "is_current": current}
    if messages is not None:
        version["messages"] = messages
    return version


def _current(entry: list[dict[str, Any]]) -> dict[str, Any]:
    return next(v for v in entry if v.get("is_current"))


def _ensure_id(message: dict[str, Any]) -> str:
    """The message's id; a message without one (written before ids were kept, or by another client) gets one."""
    message_id = message.get("message_id")
    if not isinstance(message_id, str) or not message_id:
        message_id = str(uuid.uuid4())
        message["message_id"] = message_id
    return message_id


def _cut_of(messages: list[Any], parent_id: str) -> int | None:
    """The position right after the parent in the shown conversation; None when it is not there."""
    if parent_id == ROOT:
        return 0
    for position, message in enumerate(messages):
        if isinstance(message, dict) and message.get("message_id") == parent_id:
            return position + 1
    return None


def _check_known(tail: list[Any], known_ids: list[str]) -> None:
    """Refuse when the tail holds a stored message the tab has never seen (the truncate check of UDR-0226 D6)."""
    known = set(known_ids)
    if sum(1 for m in tail if _visible(m)) > len(known_ids):
        raise VersionConflict
    if any(isinstance(m, dict) and m.get("message_id") and m["message_id"] not in known for m in tail):
        raise VersionConflict


def is_well_formed(data: dict[str, Any]) -> bool:
    """True when ``versions`` is absent or has the shape of D1 (an imported record is not trusted)."""
    raw = data.get("versions")
    if raw is None:
        return True
    if not isinstance(raw, dict):
        return False
    for key, entry in raw.items():
        if not isinstance(key, str) or not isinstance(entry, list) or not entry:
            return False
        ids: set[str] = set()
        current = 0
        for version in entry:
            if not isinstance(version, dict) or not isinstance(version.get("id"), str) or not version["id"]:
                return False
            if version["id"] in ids or not isinstance(version.get("is_current"), bool):
                return False
            ids.add(version["id"])
            if version["is_current"]:
                current += 1
                continue
            stored = version.get("messages")
            if not isinstance(stored, list) or not all(isinstance(m, dict) and "role" in m for m in stored):
                return False
        if current != 1:
            return False
    return True


def all_messages(data: dict[str, Any]) -> Iterator[dict[str, Any]]:
    """Every stored message of every version: the shown conversation first, then the versions kept beside it."""
    for message in _messages(data):
        if isinstance(message, dict):
            yield message
    for entry in _points(data).values():
        for version in entry:
            for message in version.get("messages") or []:
                if isinstance(message, dict):
                    yield message


def create(data: dict[str, Any], index: int, previous_id: str | None, known_ids: list[str]) -> dict[str, Any] | None:
    """Make a new, empty, current version at the SPA position ``index`` (D2).

    The stored messages from there to the end become a version that is not current and ``messages`` ends at the
    point. Returns the point's summary, or None when there was nothing to keep (no messages after the point and no
    versions yet). Raises :class:`VersionConflict` when the tab's list does not match.
    """
    messages = _messages(data)
    visible = [position for position, message in enumerate(messages) if _visible(message)]
    if index < 0 or index > len(visible):
        raise VersionConflict
    cut = visible[index] if index < len(visible) else len(messages)
    if index == 0:
        if previous_id is not None:
            raise VersionConflict
    else:
        stored = messages[visible[index - 1]].get("message_id")
        if previous_id is not None and stored and stored != previous_id:
            raise VersionConflict
    tail = messages[cut:]
    _check_known(tail, known_ids)

    points = _points(data)
    parent_id = ROOT if cut == 0 else _ensure_id(messages[cut - 1])
    entry = points.get(parent_id)
    if not entry:
        if not tail:
            return None
        entry = [_new_version(current=False, messages=tail)]
    else:
        # An empty version is never kept (D3).
        current = _current(entry)
        if tail:
            current["messages"] = tail
            current["is_current"] = False
        else:
            entry.remove(current)
    entry.append(_new_version(current=True))
    points[parent_id] = entry
    data["messages"] = messages[:cut]
    _store(data, points)
    return summary(data, parent_id)


def select(data: dict[str, Any], parent_id: str, version_id: str, known_ids: list[str]) -> bool:
    """Make ``version_id`` the current version of the point after ``parent_id`` (D4); False when it already is."""
    messages = _messages(data)
    points = _points(data)
    entry = points.get(parent_id)
    cut = _cut_of(messages, parent_id)
    if not entry or cut is None:
        raise VersionConflict
    target = next((v for v in entry if v.get("id") == version_id), None)
    if target is None:
        raise VersionConflict
    tail = messages[cut:]
    _check_known(tail, known_ids)
    current = _current(entry)
    if target is current:
        return False
    if tail:
        current["messages"] = tail
        current["is_current"] = False
    else:
        entry.remove(current)
    restored = target.pop("messages", None) or []
    target["is_current"] = True
    data["messages"] = messages[:cut] + restored
    if len(entry) < 2:
        points.pop(parent_id)
    _store(data, points)
    return True


def before_delete(data: dict[str, Any], position: int) -> None:
    """Move the point that hangs from the message at ``position`` to the message before it (D9).

    Call before the message is removed. When the message before already has a point, the moved versions are
    added to it as not current: they followed the deleted message and now follow that one.
    """
    messages = _messages(data)
    points = _points(data)
    if not points or not 0 <= position < len(messages) or not isinstance(messages[position], dict):
        return
    key = messages[position].get("message_id")
    if not isinstance(key, str) or key not in points:
        return
    moved = points.pop(key)
    new_key = ROOT if position == 0 else _ensure_id(messages[position - 1])
    existing = points.get(new_key)
    if existing:
        existing.extend(v for v in moved if not v.get("is_current"))
    else:
        points[new_key] = moved
    _store(data, points)


def prune(data: dict[str, Any]) -> None:
    """Remove every point that the shown conversation cannot reach any more, and points with one version (D3, D9).

    A point is reached when its parent is on the shown conversation, or in a version of a point that is reached.
    """
    points = _points(data)
    if not points:
        data.pop("versions", None)
        return
    reached_ids = {m.get("message_id") for m in _messages(data) if isinstance(m, dict) and m.get("message_id")}
    reached: set[str] = set()
    grew = True
    while grew:
        grew = False
        for key, entry in points.items():
            if key in reached or not (key == ROOT or key in reached_ids):
                continue
            reached.add(key)
            grew = True
            for version in entry:
                for message in version.get("messages") or []:
                    if isinstance(message, dict) and message.get("message_id"):
                        reached_ids.add(message["message_id"])
    kept = {key: entry for key, entry in points.items() if key in reached and len(entry) >= 2}
    _store(data, kept)


def summary(data: dict[str, Any], parent_id: str) -> dict[str, Any]:
    """The point after ``parent_id`` as the SPA reads it: version ids in creation order and the current one."""
    entry = _points(data).get(parent_id) or []
    ids = [v["id"] for v in entry]
    current = next((i for i, v in enumerate(entry) if v.get("is_current")), 0)
    return {"parent_id": parent_id, "ids": ids, "current": current}


def version_points(data: dict[str, Any]) -> list[dict[str, Any]]:
    """The points on the shown conversation, in order, for ``GET`` (D7); computed, never stored.

    ``anchor_id`` is the first message the SPA shows in the current version (None when it is empty).
    """
    messages = _messages(data)
    points = _points(data)
    if not points:
        return []
    cuts: list[tuple[int, str]] = []
    if ROOT in points:
        cuts.append((0, ROOT))
    for position, message in enumerate(messages):
        key = message.get("message_id") if isinstance(message, dict) else None
        if isinstance(key, str) and key and key in points:
            cuts.append((position + 1, key))
    out: list[dict[str, Any]] = []
    for cut, key in cuts:
        anchor = next((m for m in messages[cut:] if _visible(m)), None)
        anchor_id = anchor.get("message_id") if anchor is not None else None
        out.append({**summary(data, key), "anchor_id": anchor_id if isinstance(anchor_id, str) else None})
    return out
