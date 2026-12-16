"""Turns out of context (CTR-0014 v12, CTR-0015 v11, PRP-0283, UDR-0263).

A turn is a question (a user message) and every stored message after it up to the next user message: the answer,
tool calls, tool results. The turns that stay in the chat but are not read by the model are recorded by their
question only, at the top level (D1)::

    context_excluded: ["<question message_id>", ...]

So a question and its answer can never disagree and a tool call never loses its result. Messages before the first
question belong to no turn and are always read. The write helpers mutate the record they are given and are meant to
run inside a locked read-modify-write (``update_session_json``).
"""

from __future__ import annotations

from typing import Any

from app.session import versions

#: The top-level key (D1).
KEY = "context_excluded"

#: The per-message key of a message written by an AI discussion (CTR-0271): such a turn cannot be excluded (D7).
_DISCUSSION_KEY = "discussion"


class ContextConflict(Exception):
    """The tab's question is not the stored one (409 history_changed)."""


class NotAQuestion(Exception):
    """The position is not a question (422 not_a_question)."""


class DiscussionTurn(Exception):
    """The turn holds a message of an AI discussion (422 discussion_turn)."""


def _is_question(message: Any) -> bool:
    return isinstance(message, dict) and message.get("role") == "user"


def _visible(message: Any) -> bool:
    return isinstance(message, dict) and message.get("role") in ("user", "assistant")


def excluded_ids(data: dict[str, Any]) -> set[str]:
    """The questions whose turns are out of context (empty when the key is absent or malformed)."""
    raw = data.get(KEY)
    if not isinstance(raw, list):
        return set()
    return {i for i in raw if isinstance(i, str) and i}


def _store(data: dict[str, Any], ids: list[str]) -> None:
    if ids:
        data[KEY] = ids
    else:
        data.pop(KEY, None)


def is_well_formed(data: dict[str, Any]) -> bool:
    """True when the key is absent or a list of non-empty strings (an imported record is not trusted)."""
    raw = data.get(KEY)
    if raw is None:
        return True
    return isinstance(raw, list) and all(isinstance(i, str) and i for i in raw)


def _turn_end(messages: list[Any], start: int) -> int:
    for position in range(start + 1, len(messages)):
        if _is_question(messages[position]):
            return position
    return len(messages)


def filter_history(raw_messages: list[Any], excluded: set[str]) -> list[Any]:
    """The history without the turns whose question is in ``excluded`` (D2).

    The turn being answered is always kept: the last question when no assistant message follows it (a regenerate or
    a retry runs on it, and the model reads that question from the file).
    """
    if not excluded:
        return raw_messages
    last_question = next((p for p in range(len(raw_messages) - 1, -1, -1) if _is_question(raw_messages[p])), None)
    answering: int | None = None
    if last_question is not None:
        after = raw_messages[last_question + 1 :]
        if not any(isinstance(m, dict) and m.get("role") == "assistant" for m in after):
            answering = last_question
    kept: list[Any] = []
    skipping = False
    for position, message in enumerate(raw_messages):
        if _is_question(message):
            skipping = position != answering and message.get("message_id") in excluded
        if not skipping:
            kept.append(message)
    return kept


def in_context(data: dict[str, Any]) -> list[Any]:
    """The stored ``messages`` without the turns out of context (for readers other than the model, e.g. titles)."""
    messages = data.get("messages")
    if not isinstance(messages, list):
        return []
    excluded = excluded_ids(data)
    if not excluded:
        return messages
    kept: list[Any] = []
    skipping = False
    for message in messages:
        if _is_question(message):
            skipping = message.get("message_id") in excluded
        if not skipping:
            kept.append(message)
    return kept


def set_turn(data: dict[str, Any], index: int, expected_id: str, excluded: bool) -> bool:
    """Exclude or include the turn of the question at the SPA position ``index`` (D4); False when nothing changed.

    Raises :class:`ContextConflict` when the stored question is another one, :class:`NotAQuestion` when the position
    is not a question and :class:`DiscussionTurn` when the turn holds a discussion message.
    """
    messages = data.get("messages")
    if not isinstance(messages, list):
        raise ContextConflict
    visible = [position for position, message in enumerate(messages) if _visible(message)]
    if index < 0 or index >= len(visible):
        raise ContextConflict
    position = visible[index]
    question = messages[position]
    if not _is_question(question):
        raise NotAQuestion
    stored = question.get("message_id")
    if isinstance(stored, str) and stored:
        if stored != expected_id:
            raise ContextConflict
    else:
        # An older chat: the tab's id becomes the stored one, so both agree from now on.
        question["message_id"] = expected_id
    if any(isinstance(m, dict) and m.get(_DISCUSSION_KEY) for m in messages[position : _turn_end(messages, position)]):
        raise DiscussionTurn
    raw = data.get(KEY)
    ids = [i for i in raw if isinstance(i, str) and i] if isinstance(raw, list) else []
    if excluded == (expected_id in ids):
        return False
    if excluded:
        ids.append(expected_id)
    else:
        ids = [i for i in ids if i != expected_id]
    _store(data, ids)
    return True


def mark_first_question(data: dict[str, Any], fresh: list[dict[str, Any]]) -> str | None:
    """Exclude the turn of the first question among the messages a save just appended (D5); its id or None."""
    question = next((m for m in fresh if _is_question(m) and m.get("message_id")), None)
    if question is None:
        return None
    question_id = question["message_id"]
    raw = data.get(KEY)
    ids = [i for i in raw if isinstance(i, str) and i] if isinstance(raw, list) else []
    if question_id not in ids:
        ids.append(question_id)
    _store(data, ids)
    return question_id


def prune(data: dict[str, Any]) -> None:
    """Remove every id that is no longer a question in any version (D1); an empty list is removed."""
    raw = data.get(KEY)
    if raw is None:
        return
    if not isinstance(raw, list):
        data.pop(KEY, None)
        return
    questions = {m.get("message_id") for m in versions.all_messages(data) if _is_question(m)}
    kept: list[str] = []
    for i in raw:
        if isinstance(i, str) and i in questions and i not in kept:
            kept.append(i)
    _store(data, kept)


def for_copy(data: dict[str, Any], copied: list[Any]) -> list[str]:
    """The marks of the questions in ``copied`` (a branch copies them with its messages, D7)."""
    excluded = excluded_ids(data)
    return [m["message_id"] for m in copied if _is_question(m) and m.get("message_id") in excluded]
