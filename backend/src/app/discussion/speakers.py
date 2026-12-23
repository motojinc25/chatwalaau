"""One AI Discussion model turn (CTR-0275, PRP-0232, UDR-0215 D1/D7/D9).

A turn is ONE stateless MAF ``Agent.run`` over messages the context builder made: no context
providers, no history provider, no Identity (D7), and no tools unless the seat has research tools
from the ``app.discussion.tools`` allowlist (PRP-0234, UDR-0217 D1); the moderator never has any. The client comes from the provider
factory (CTR-0102), the same seam every lane uses. Streamed content is folded by CTR-0266, so a
``replace`` update never doubles the text or the usage.

The controller describes every turn as one ``TurnRequest`` and runs it through ``speak``, the
single seam between a discussion and its model.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import logging
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

logger = logging.getLogger(__name__)

#: Extra output room for a reasoning model, on top of the reply length, by effort (PRP-0232 2.9).
#: The providers' ``max_tokens`` counts reasoning AND visible text, so a cap equal to the reply
#: length would leave a reasoning model with nothing to say; a higher effort reasons longer.
REASONING_HEADROOM_TOKENS: dict[str, int] = {
    "low": 4_000,
    "medium": 8_000,
    "high": 16_000,
    "xhigh": 24_000,
    "max": 32_000,
}
#: The moderator (and a turn with no effort given) thinks briefly: the lowest shared level.
TURN_EFFORT = "low"


@dataclass
class TurnResult:
    text: str = ""
    #: The normalized ``turn`` summary (CTR-0009 shape); None when nothing was measured.
    usage: dict[str, Any] | None = None
    model_calls: int = 0
    extra: dict[str, Any] = field(default_factory=dict)

    @property
    def tokens(self) -> int:
        """The tokens the turn used: its input (as the provider reported it) plus its output."""
        if not self.usage:
            return 0
        raw_input = self.usage.get("input_token_count")
        if raw_input is None:
            raw_input = self.usage.get("uncached_input_token_count")
        return int(raw_input or 0) + int(self.usage.get("output_token_count") or 0)


@dataclass
class TurnRequest:
    """One turn: what its model is sent, and which turn of the discussion it is."""

    model: str
    messages: list[tuple[str, str]]
    max_output_tokens: int
    schema: dict[str, Any] | None = None
    effort: str | None = None
    #: A ``tools.TurnTools`` with the seat's research tools, or None.
    turn_tools: Any = None
    #: The seat that speaks; None for the moderator.
    participant: dict[str, Any] | None = None
    phase: str = ""
    log: list[dict[str, str]] = field(default_factory=list)
    final: bool = False
    report: bool = False
    code_folder: str | None = None


def speak(request: TurnRequest, result: TurnResult) -> AsyncIterator[str]:
    """Stream the turn's text deltas; ``result`` holds the whole text and usage at the end."""
    return model_turn(
        model=request.model,
        messages=request.messages,
        max_output_tokens=request.max_output_tokens,
        result=result,
        schema=request.schema,
        effort=request.effort,
        turn_tools=request.turn_tools,
    )


def estimate_tokens(messages: list[tuple[str, str]], max_output_tokens: int) -> int:
    """A deliberately generous pre-call estimate for the budget check (D9)."""
    chars = sum(len(text) for _, text in messages)
    return chars // 3 + max_output_tokens


def _options(model: str, max_output_tokens: int, schema: dict[str, Any] | None, effort: str | None) -> dict[str, Any]:
    from app import providers

    level = effort or TURN_EFFORT
    options = dict(providers.build_model_options(model, {"effort": level}) or {})
    if "max_tokens" in options:
        # A reasoning family: the reply length plus room for its reasoning, never more than the
        # tier the provider already chose.
        headroom = REASONING_HEADROOM_TOKENS.get(level, REASONING_HEADROOM_TOKENS["low"])
        options["max_tokens"] = min(int(options["max_tokens"]), max_output_tokens + headroom)
    else:
        options["max_tokens"] = max_output_tokens
    if providers.stores_responses_server_side(model):
        options.setdefault("store", False)
    if schema is not None:
        try:
            if providers.structured_output_support(model).get("supported", True):
                options = providers.merge_generation_options(
                    options, providers.build_structured_output(model, schema, "json_schema")
                )
        except Exception:
            logger.debug("structured output probe failed for %s", model, exc_info=True)
    return options


async def model_turn(
    *,
    model: str,
    messages: list[tuple[str, str]],
    max_output_tokens: int,
    result: TurnResult,
    schema: dict[str, Any] | None = None,
    effort: str | None = None,
    turn_tools: Any = None,
) -> AsyncIterator[str]:
    """Stream one turn's text deltas; ``result`` holds the whole text and usage at the end.

    ``turn_tools`` (a ``tools.TurnTools``) mounts the seat's research tools; MAF runs the tool
    loop inside this one ``Agent.run``, and every model call of it is in the folded usage.
    """
    from agent_framework import Agent, Message

    from app import providers
    from app.agent.stream_merge import TextFold, UsageFold, is_refusal, merge_mode, stream_part
    from app.agui.token_usage import turn_summary

    client = providers.build_chat_client(model)
    mounted = turn_tools.build() if turn_tools is not None else []
    agent = Agent(
        name="ChatWalaau-Discussion",
        client=client,
        tools=mounted or None,
        context_providers=None,
        default_options=_options(model, max_output_tokens, schema, effort) or None,
    )
    maf_messages = [Message(role=role, contents=[text]) for role, text in messages]
    text_fold = TextFold("text")
    usage_fold = UsageFold()
    parts: list[str] = []
    async for update in agent.run(maf_messages, stream=True):
        for content in getattr(update, "contents", None) or []:
            kind = getattr(content, "type", None)
            if kind == "text":
                delta = text_fold.feed(
                    getattr(content, "text", None),
                    merge_mode(content),
                    refusal=is_refusal(content),
                    part=stream_part(content),
                )
                if delta:
                    parts.append(delta)
                    yield delta
            elif kind == "usage":
                usage_fold.observe(getattr(content, "usage_details", None), merge_mode(content))
            elif kind == "function_call" and turn_tools is not None and getattr(content, "name", "") == "web_search":
                turn_tools.note_hosted("web_search", str(getattr(content, "call_id", "") or ""))
    result.text = "".join(parts)
    result.model_calls = usage_fold.calls
    if usage_fold.turn:
        result.usage = turn_summary(
            usage_fold.turn,
            model_calls=max(usage_fold.calls, 1),
            includes_cache_read=providers.input_tokens_include_cache_read(model),
        )


# ---------------------------------------------------------------------------
# Advisory signals (PRP-0232 2.6) -- the Decision model only ADVISES (UDR-0215 D8)
# ---------------------------------------------------------------------------

ADVISORY_QUESTIONS: dict[str, dict[str, Any]] = {
    "repeating": {
        "type": "noul",
        "instructions": "Do the latest contributions mostly repeat points that were already made?",
    },
    "sufficient": {
        "type": "noul",
        "instructions": "Is the wanted outcome already covered well enough to write the final summary?",
    },
}


def decision_available() -> bool:
    """True when a decision offering answers: speaker selection is offered."""
    try:
        from app.decision import client

        return client.resolve_target() is not None
    except Exception:  # an unreadable catalog: no selection, never an error
        return False


async def advisory(state_text: str, seats: list[dict[str, Any]] | None = None) -> dict[str, Any] | None:
    """``{repeating, sufficient, source}`` probabilities, or None when no decision model answers.

    PRP-0235 (UDR-0218 D4): with ``seats`` the same call also scores each seat for the next
    round; the scores come back as ``seat_scores`` ``{seat_id: probability | None}``.
    """
    from app.decision import client
    from app.decision.schema import read_answers, read_usage
    from app.discussion import selection

    target = client.resolve_target()
    if target is None:
        return None
    questions = dict(ADVISORY_QUESTIONS)
    if seats:
        questions.update(selection.seat_questions(seats))
    try:
        data = await client.evaluate(target, state_text[:90_000], questions)
    except Exception as exc:  # advisory only: never fail a phase
        logger.info("discussion advisory skipped: %s", getattr(exc, "code", type(exc).__name__))
        return None
    answers = read_answers(data.get("answers"), questions)
    usage = read_usage(data.get("usage"))
    out = {"source": "decision", "offering": target.offering_id}
    for name in ADVISORY_QUESTIONS:
        p = answers.get(name, {}).get("probability")
        out[name] = float(p) if isinstance(p, (int, float)) else None
    if seats:
        out["seat_scores"] = selection.scores_from_answers(seats, answers)
    out["usage"] = {
        "uncached_input_token_count": usage.get("input_tokens"),
        "output_token_count": usage.get("output_tokens"),
    }
    return out


__all__ = [
    "REASONING_HEADROOM_TOKENS",
    "TurnRequest",
    "TurnResult",
    "advisory",
    "decision_available",
    "estimate_tokens",
    "model_turn",
    "speak",
]
