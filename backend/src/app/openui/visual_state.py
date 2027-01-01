"""The state of the latest visual answer, for one turn (CTR-0302 v9, CTR-0009, PRP-0299, UDR-0279 D2).

The SPA keeps what the visual in the latest answer shows now -- the values of its ``$variables`` and the live data its
Queries read -- and sends it once with the next user turn in the AG-UI ``RunAgentInput.context`` list as
``{"description": "openui_visual:<answer message id>", "value": "<text>"}`` (the MCP App pattern, PRP-0240). This
module adds it to that turn's user message as one block. It reaches the model for this run only: the SPA saves the
user's own text as the question, and the state beside it at the record's top level (``app.session.visual_states``).
"""

from __future__ import annotations

import logging
from typing import Any

from agent_framework import Content

logger = logging.getLogger(__name__)

CONTEXT_PREFIX = "openui_visual:"
#: The longest state accepted, in characters (the SPA cuts at 2,000; a longer one is cut here).
MAX_CHARS = 4_000

INTRO = (
    "The visual in your previous answer, as the user sees it now: the choices made in it and the live data it "
    "read (not written by the user; use it when it is relevant, it replaces the values you wrote as defaults):"
)


def visual_state_text(context: list[dict[str, Any]] | None) -> str | None:
    """The text of the first visual-state entry, cut to MAX_CHARS; None when there is none."""
    for entry in context or []:
        if not isinstance(entry, dict):
            continue
        description = entry.get("description")
        value = entry.get("value")
        if not isinstance(description, str) or not description.startswith(CONTEXT_PREFIX):
            continue
        if not isinstance(value, str) or not value.strip():
            continue
        if len(value) > MAX_CHARS:
            logger.warning("Visual state cut to %d characters", MAX_CHARS)
            value = value[:MAX_CHARS]
        return value.strip()
    return None


def inject_visual_state(maf_messages: list[Any], context: list[dict[str, Any]] | None) -> bool:
    """Append the visual-state block to the turn's last user message; True when one was added."""
    text = visual_state_text(context)
    if text is None:
        return False
    target = next((m for m in reversed(maf_messages) if getattr(m, "role", None) == "user"), None)
    if target is None:
        return False
    target.contents.append(Content.from_text(text=f"{INTRO}\n<visual-state>\n{text}\n</visual-state>"))
    logger.info("Visual state added to the turn (%d characters)", len(text))
    return True
