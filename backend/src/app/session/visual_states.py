"""Visual states sent with questions (CTR-0014, CTR-0015, PRP-0299, UDR-0279 D3).

When a question was sent with the state of the latest visual answer (``app.openui.visual_state``), the save records
that text beside the messages, keyed by the question, at the top level (never inside a message, UDR-0254 D1)::

    visual_states: {"<question message_id>": "<text>"}

It is shown on the question and is never sent to the model again. The helpers mutate the record they are given and
are meant to run inside a locked read-modify-write (``update_session_json``).
"""

from __future__ import annotations

from typing import Any

from app.session import versions

#: The top-level key.
KEY = "visual_states"
#: The longest stored text, in characters (the same bound as the AG-UI entry).
MAX_CHARS = 4_000


def _is_question(message: Any) -> bool:
    return isinstance(message, dict) and message.get("role") == "user"


def stored(data: dict[str, Any]) -> dict[str, str]:
    """The well-formed entries (an import is not trusted)."""
    raw = data.get(KEY)
    if not isinstance(raw, dict):
        return {}
    return {k: v for k, v in raw.items() if isinstance(k, str) and k and isinstance(v, str) and v}


def _store(data: dict[str, Any], states: dict[str, str]) -> None:
    if states:
        data[KEY] = states
    else:
        data.pop(KEY, None)


def is_well_formed(data: dict[str, Any]) -> bool:
    """True when the key is absent or a mapping of non-empty strings to non-empty strings."""
    raw = data.get(KEY)
    if raw is None:
        return True
    return isinstance(raw, dict) and len(stored(data)) == len(raw)


def mark_first_question(data: dict[str, Any], fresh: list[dict[str, Any]], text: str) -> str | None:
    """Record ``text`` for the first question among the messages a save just appended; its id or None."""
    text = text.strip()[:MAX_CHARS]
    question = next((m for m in fresh if _is_question(m) and m.get("message_id")), None)
    if question is None or not text:
        return None
    states = stored(data)
    states[question["message_id"]] = text
    _store(data, states)
    return question["message_id"]


def for_messages(data: dict[str, Any], messages: list[Any]) -> dict[str, str]:
    """The states of the questions in ``messages``."""
    ids = {m.get("message_id") for m in messages if _is_question(m)}
    return {k: v for k, v in stored(data).items() if k in ids}


def prune(data: dict[str, Any]) -> None:
    """Drop the states of questions that are in no version of the chat any more; an empty mapping is removed."""
    if KEY not in data:
        return
    _store(data, for_messages(data, list(versions.all_messages(data))))
