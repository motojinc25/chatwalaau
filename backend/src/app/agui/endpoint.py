"""AG-UI endpoint with reasoning event support (CTR-0009, PRP-0009).

Custom AG-UI streaming endpoint that replaces add_agent_framework_fastapi_endpoint()
to emit REASONING_* events for text_reasoning content. The upstream library's
_emit_content() skips text_reasoning; this endpoint handles it directly.

Session management is enabled via FileHistoryProvider (CTR-0014).
Agent selection is done via AgentRegistry using state.model (CTR-0070, PRP-0035).
Background Responses support via CTR-0045 (PRP-0025).

PRP-0179 / UDR-0161: a turn is ONE agent run. No tool is approval-gated, so the
former tool-approval loop (PRP-0067 -- park on a ``function_approval_request``,
wait for ``POST /api/tool-approval``, rebuild the conversation, run again) is
gone; a residual approval request ends the turn with a named error (D3).
"""

import asyncio
from collections.abc import AsyncGenerator, AsyncIterable
import json
import logging
from pathlib import Path
import sys
import time
from typing import Any, get_args
import uuid

from ag_ui.core import (
    CustomEvent,
    EventType,
    ReasoningMessageContentEvent,
    ReasoningMessageEndEvent,
    ReasoningMessageStartEvent,
    RunErrorEvent,
    RunFinishedEvent,
    RunStartedEvent,
    TextMessageContentEvent,
    TextMessageEndEvent,
    TextMessageStartEvent,
    ToolCallArgsEvent,
    ToolCallEndEvent,
    ToolCallResultEvent,
    ToolCallStartEvent,
)
from ag_ui.encoder import EventEncoder
from agent_framework import AgentSession, Content
from agent_framework.exceptions import ChatClientException
from agent_framework_ag_ui._agent_run import _normalize_response_stream
from agent_framework_ag_ui._message_adapters import normalize_agui_input_messages
from fastapi import Depends, FastAPI, Request
from fastapi.responses import StreamingResponse
from openai import NotFoundError as OpenAINotFoundError
from pydantic import AliasChoices, BaseModel, Field

from app import providers
from app.agent import wire_trace
from app.agent.agent_memory import session_agent_memory_snapshot
from app.agent.declarative import active_spec
from app.agent.harness.progress import HARNESS_PROGRESS_EVENT, HarnessRunTracker, is_progress_tool
from app.agent.identity import load_identity
from app.agent.prompt_dump import dump_prompt
from app.agent.stream_merge import (
    REASONING_PART_SEPARATOR,
    ArgumentFold,
    TextFold,
    UsageFold,
    is_refusal,
    merge_mode,
    stream_part,
)
from app.agent.temporary import schedule_sweep, set_temporary_run, temporary_path
from app.agent.user_memory import session_user_profile_snapshot
from app.agent.web_search_gate import (
    FALLBACK_INSTRUCTION,
    HOSTED_WEB_SEARCH_TOOL,
    is_read_only_tool,
    release,
    search_action,
    search_log_fields,
    withhold_for_run,
)
from app.agui.agent_registry import AgentRegistry
from app.agui.refusal_text import split_text_refusal
from app.agui.sanitize import TextSanitizer
from app.agui.token_usage import context_base_tokens, turn_summary
from app.auth import Identity, is_client_loopback, verify_api_key
from app.auth.roles import begin_run_role, harness_allowed
from app.computer_use.glow import end_run as end_computer_use_run
from app.computer_use.state import begin_run as begin_computer_use_run
from app.core import provider_errors
from app.core.config import settings
from app.image_gen.tools import current_thread_id as _image_gen_thread_id
from app.openui import openui_guidance
from app.openui.query import agent_tools as openui_agent_tools
from app.openui.query import query_tools as openui_query_tools
from app.providers.structured import soft_validate

logger = logging.getLogger(__name__)

# How many marker payloads travel in the report (UDR-0160 D3); the count is exact.
CITATION_MARKER_REPORT_LIMIT = 10

# The model's own refusal, reported once per turn after the run (CTR-0009, UDR-0220 D2).
MODEL_REFUSAL_EVENT = "model_refusal"
# PRP-0260 (UDR-0241 D3): the turn is answered again without hosted web search.
WEB_SEARCH_FALLBACK_EVENT = "web_search_fallback"
# PRP-0268 (UDR-0249 D2): the turn starts again once after the provider cut its stream.
STREAM_RESTART_EVENT = "run_restart"
# PRP-0268 (UDR-0249 D4): RUN_ERROR.code of a cut stream that was not started again.
STREAM_INTERRUPTED_CODE = "stream_interrupted"

# ag-ui-protocol changed ReasoningMessageStartEvent.role from
# Literal["assistant"] (<= 0.1.13) to Literal["reasoning"] (newer releases).
# Reasoning models such as gpt-5.5 stream text_reasoning content, which hits
# this event; hardcoding either value breaks on the other version. Derive the
# accepted literal from the installed schema so the event always validates.
_REASONING_MESSAGE_ROLE = get_args(ReasoningMessageStartEvent.model_fields["role"].annotation)[0]


class AGUIRequest(BaseModel):
    """AG-UI protocol request (mirrors agent_framework_ag_ui._types.AGUIRequest)."""

    messages: list[dict[str, Any]] = []
    run_id: str | None = Field(default=None, validation_alias=AliasChoices("run_id", "runId"))
    thread_id: str | None = Field(default=None, validation_alias=AliasChoices("thread_id", "threadId"))
    state: dict[str, Any] | None = None
    tools: list[dict[str, Any]] | None = None
    context: list[dict[str, Any]] | None = None
    forwarded_props: dict[str, Any] | None = None


def _generate_id() -> str:
    return str(uuid.uuid4())


def _latest_user_text(messages: list[dict[str, Any]]) -> str:
    """Return the text of the most recent user message (workflow input, PRP-0118).

    Content may be a plain string or an AG-UI content-part list; text parts are
    concatenated. Returns "" when there is no user text.
    """
    for msg in reversed(messages or []):
        if (msg.get("role") if isinstance(msg, dict) else None) != "user":
            continue
        content = msg.get("content")
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            parts = [p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text"]
            return "".join(parts)
        return ""
    return ""


def _is_previous_response_not_found(exc: BaseException) -> bool:
    """Detect an Azure/OpenAI 400 ``previous_response_not_found`` in the chain.

    The Responses API raises this when a ``previous_response_id`` points at a
    response the service can no longer find -- e.g. an interrupted response that
    was never committed server-side, server-side eviction, or a
    cross-resource reference. agent-framework wraps it in ChatClientException,
    so inspect the whole ``__cause__`` / ``__context__`` chain by error code
    and message text.
    """
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if getattr(cur, "code", None) == "previous_response_not_found":
            return True
        text = str(cur).lower()
        if "previous_response_not_found" in text or "previous response with id" in text:
            return True
        cur = cur.__cause__ or cur.__context__
    return False


def _is_rate_limit_error(exc: BaseException) -> bool:
    """Detect an Azure/OpenAI 429 (rate limit) anywhere in the exception chain.

    A 429 may arrive at request start (typed openai.RateLimitError) or
    mid-stream (a plain openai.APIError carrying "Too Many Requests"), and
    agent-framework wraps it in ChatClientException, so inspect the whole
    __cause__ / __context__ chain by type name, status code, and message.
    """
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if type(cur).__name__ == "RateLimitError" or getattr(cur, "status_code", None) == 429:
            return True
        text = str(cur).lower()
        if "too many requests" in text or "rate limit" in text or "error code: 429" in text:
            return True
        cur = cur.__cause__ or cur.__context__
    return False


def _is_transient_upstream_error(exc: BaseException) -> bool:
    """Detect a transient upstream 5xx anywhere in the exception chain.

    Azure/OpenAI may return a generic server error mid-stream ("The server had
    an error processing your request ... You can retry your request"). The
    mid-stream variant is raised as a plain ``openai.APIError`` with no
    ``status_code``, so match by type name and message text as well as by code.
    agent-framework wraps it in ChatClientException, hence the chain walk.
    """
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        status = getattr(cur, "status_code", None)
        if isinstance(status, int) and 500 <= status < 600:
            return True
        if type(cur).__name__ in {"InternalServerError", "APITimeoutError", "APIConnectionError"}:
            return True
        text = str(cur).lower()
        if "the server had an error processing your request" in text or "internal server error" in text:
            return True
        cur = cur.__cause__ or cur.__context__
    return False


# --- Run-error classification (CTR-0009) -------------------------------------
# Map an exception raised mid-stream to a clear, actionable RUN_ERROR message.
# Applied to BOTH the typed and the generic except blocks so a RAW provider error
# gets the same actionable treatment as a wrapped one. Since MAF 1.18.0 (#7855) the
# Anthropic connector wraps its SDK failures in ChatClientException too, with the
# provider's status / code / message on the CAUSE -- which is why every _is_*
# detector below MUST walk the __cause__ / __context__ chain rather than inspect
# the head exception (UDR-0162 D4, PRP-0180 M9).

_MSG_PREV_RESPONSE = (
    "The conversation's server-side response reference expired or "
    "was not found. Please resend your message to continue."
)
_MSG_BILLING = (
    "The model provider rejected the request because the account is out of "
    "credits or quota (a billing issue, not a transient error -- retrying will "
    "not help). Add credits or upgrade the plan for the active provider "
    "(e.g. OpenAI Billing, Anthropic Plans & Billing, or raise the Azure "
    "OpenAI quota), or switch to another configured model, then resend."
)
_MSG_RATE_LIMIT = (
    "Rate limited by the model provider (429 Too Many Requests). "
    "A high reasoning effort generates many tokens quickly and is the "
    "most common trigger for the Azure OpenAI per-minute (TPM) limit. "
    "Please wait a moment and retry, lower the reasoning effort, or "
    "raise the deployment quota."
)
_MSG_CAPACITY = (
    "The model provider is out of shared capacity right now. Azure OpenAI "
    "rejected this turn under peak load because the request was too large for "
    "the deployment's standard (pay-as-you-go) capacity pool -- it is a "
    "provider-side condition, not a defect in the conversation. Wait a moment "
    "and resend, start a new chat or remove a large attachment so the request "
    "carries less input, switch to another configured model, or have the "
    "operator move the deployment to Provisioned Throughput (PTU)."
)
_MSG_STREAM_INTERRUPTED = (
    "The connection to the model provider dropped part-way through the answer. "
    "The request itself was accepted (the provider returned 200 and started "
    "streaming), so this is a network interruption rather than a problem with "
    "the conversation -- nothing was charged for a completed answer, and no tool "
    "ran twice. A turn that only read things is started again once by itself; "
    "this one could not be (for example because it changed something, or it was "
    "already started again). Use Retry to send it again -- it repeats the turn as "
    "it was sent, including any tool that changes something. If it keeps happening "
    "at roughly the same point each time, ask the operator to check for an idle "
    "timeout on the path to the provider."
)
_MSG_TRANSIENT = (
    "The model provider returned a temporary server error (HTTP 5xx) "
    "while generating the response. This is usually transient -- "
    "please resend your message. On a very long conversation it can "
    "also help to start a new chat."
)
_MSG_CONTEXT_LENGTH = (
    "The request exceeded the model's context window. This turn carried more "
    "input than the model accepts -- a long conversation, a large attached "
    "document, or a big tool result (e.g. many rag_search chunks) are the usual "
    "causes. Start a new chat, remove a large attachment, or lower RAG_TOP_K / "
    "RAG_CHUNK_SIZE so the search result is smaller, then resend."
)
# PRP-0144 / UDR-0125 D6: a run-error message must name only actions reachable in
# the failing run's lane. A harness run has no attachment surface and no
# rag_search chunk budget, so the advice above was inapplicable in every clause
# for the operator who reported this failure.
_MSG_CONTEXT_LENGTH_HARNESS = (
    "The request exceeded the model's context window. A harness conversation "
    "keeps its history in memory for the whole conversation, so a long "
    "tool-heavy session can outgrow the window. Start a new chat with this "
    "harness agent to reset its history, or lower "
    "`compaction.maxOutputTokens` / set `compaction.maxContextWindowTokens` in "
    "the agent's YAML so compaction trims earlier, then resend."
)
_MSG_CONTENT_FILTER = (
    "The model provider's content filter rejected this turn. When it fires right "
    "after a document search, the trigger is usually the retrieved document text "
    "sent back to the model, not your question. Rephrase the question so it "
    "matches different passages, narrow the search, or have the operator adjust "
    "the content-filter policy for the deployment."
)
# Fallback for a cause we do not recognize. The exception TYPE is appended by
# _classify_run_error (v0.117.2) so an operator can correlate the chat message
# with the `AG-UI stream error` traceback in the server log; the message text
# itself is never echoed (it can carry request content).
_MSG_INVALID_SCHEMA_PREFIX = "The JSON Schema set for Structured Output was rejected by the model provider"
_MSG_INVALID_SCHEMA_HELP = (
    "Fix it in the JSON Schema editor next to the composer, or turn Structured Output "
    "off. An explicit schema is sent in STRICT mode, which requires: every array "
    "declares `items`; every object declares `properties` and `additionalProperties: "
    "false`; and every key in `properties` is listed in `required`."
)
_MSG_GENERIC = "An internal error occurred during agent execution."

# PRP-0130 / UDR-0112 D8. A deployment can refuse a FEATURE the request used, which
# is neither a bug nor anything the user can change from the chat. The motivating
# case: a Claude deployment created in Microsoft Foundry with the "Hosted on Azure"
# hosting option supports neither server-side tools (hosted web search) nor native
# structured outputs, and such requests are rejected 400 BY DESIGN. Before this
# message the turn failed with the generic text, so the operator had to read vendor
# documentation to discover the cause -- which is the failure this classification
# exists to prevent.
_MSG_DEPLOYMENT_FEATURE = (
    "This model deployment does not support a feature this turn used. Claude "
    'deployments created in Microsoft Foundry with the "Hosted on Azure" hosting '
    "option do not support server-side tools (hosted web search) or native structured "
    "outputs; those requests are rejected by design. Either recreate the deployment "
    'with the "Hosted on Anthropic" hosting option and point the offering\'s '
    "model_ref at the new deployment name, or turn the affected capability off for "
    "this offering in Model Settings (Hosted web search / Native structured output)."
)

# Markers that identify a DEPLOYMENT-level feature refusal. Deliberately narrow: a
# miss degrades to the previous generic message, whereas a false positive would
# mislabel an unrelated 400 as a configuration problem and suppress its traceback.
_DEPLOYMENT_FEATURE_MARKERS = (
    "not supported in your workspace",
    "not supported for this deployment",
    "hosted on azure",
)


# Markers that identify an Azure OpenAI PEAK-LOAD capacity refusal (v0.131.5).
# Distinct from a 429 rate limit (the per-minute token budget) and from a 5xx: the
# deployment's shared standard capacity cannot take a request of this size right now.
_CAPACITY_MARKERS = (
    "currently experiencing high demand",
    "maximum usage size allowed during peak load",
    "switching to provisioned throughput",
)


# Markers that identify a TRANSPORT termination of an already-accepted response
# (PRP-0155 / UDR-0133 C1). The status line arrived (200) and the body did not
# finish. Distinct from every status-carrying condition above, and from an
# APITimeoutError, which the transient detector already names.
_STREAM_INTERRUPTED_MARKERS = (
    "peer closed connection",
    "incomplete chunked read",
)
# Exception type names of the same condition (UDR-0133 C1, UDR-0249 D6). ReadError is
# raised by httpx and httpcore alike when the peer resets the connection mid-body;
# ConnectionResetError is the OS-level form of the same reset.
_STREAM_INTERRUPTED_TYPES = frozenset({"RemoteProtocolError", "IncompleteRead", "ReadError", "ConnectionResetError"})


# Markers that identify an out-of-credits / quota-exhausted condition (as
# opposed to a transient 429). Anthropic: "Your credit balance is too low ...
# Plans & Billing ... purchase credits". OpenAI: code "insufficient_quota" /
# "exceeded your current quota".
_BILLING_MARKERS = (
    "credit balance is too low",
    "purchase credits",
    "plans & billing",
    "insufficient_quota",
    "exceeded your current quota",
    "billing",
    "payment required",
)


def _is_billing_or_quota_error(exc: BaseException) -> bool:
    """Detect a provider billing / credit / quota-exhausted error in the chain.

    Anthropic raises a 400 invalid_request_error ("Your credit balance is too
    low ...") and OpenAI a 429 with code "insufficient_quota"; both mean the
    account is out of funds/quota and a retry will NOT help -- distinct from a
    transient 429 rate limit. agent-framework may wrap them, so walk the chain.
    """
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if getattr(cur, "status_code", None) == 402:
            return True
        if getattr(cur, "code", None) == "insufficient_quota":
            return True
        text = str(cur).lower()
        if any(marker in text for marker in _BILLING_MARKERS):
            return True
        cur = cur.__cause__ or cur.__context__
    return False


def _is_deployment_feature_unsupported(exc: BaseException) -> bool:
    """Detect a DEPLOYMENT-level feature refusal anywhere in the chain (UDR-0112 D8).

    A deployment can support the model but not a feature the request used. Anthropic
    on Microsoft Foundry is the known case: a "Hosted on Azure" deployment rejects
    server-side tools and structured outputs with a 400 by design. Retrying will not
    help and no chat-surface control can fix it -- the remedy is the deployment or the
    offering's capability declaration, so the message must say so.
    """
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        text = str(cur).lower()
        if any(marker in text for marker in _DEPLOYMENT_FEATURE_MARKERS):
            return True
        cur = cur.__cause__ or cur.__context__
    return False


def _is_stream_interrupted_error(exc: BaseException) -> bool:
    """Detect a transport termination of an ALREADY-ACCEPTED response (UDR-0133 C1).

    The provider returned 200 and began streaming; the connection carrying the
    body was then closed by the far end without its terminating chunk::

        httpcore.RemoteProtocolError: peer closed connection without sending
          complete message body (incomplete chunked read)

    Nothing in this codebase erred and nothing internal happened, but the
    condition matched no detector: there IS a status and it is 200 (so the 5xx
    branch cannot fire), ``RemoteProtocolError`` is absent from the transient
    type set, and its message is unlike either transient marker. It therefore
    reached the terminal branch of :func:`_classify_run_error`, which returns
    ``is_known=False`` -- the contract for "unexpected, log a traceback" -- and
    a routine network event was reported as an internal defect.

    Note that ``APIConnectionError`` is ALREADY in the transient type set: that is
    this same condition on the other side of the response, a connection that fails
    BEFORE the status line. Its mid-stream sibling was missing only because it had
    not yet been observed. This predicate is written against the TRANSPORT rather
    than against a provider, so it holds on every lane.

    Markers are deliberately narrow, matching the discipline of
    :func:`_is_capacity_overload_error`: a miss degrades to the generic message,
    while a false positive would both mislabel an unrelated failure AND suppress
    its traceback.
    """
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        # httpx and httpcore both name it RemoteProtocolError; http.client calls
        # the same condition IncompleteRead. A connection RESET while the body is
        # read is httpx / httpcore ReadError, which carries an empty message, so
        # only its type names it (PRP-0268 v0.228.1, UDR-0249 D6).
        if type(cur).__name__ in _STREAM_INTERRUPTED_TYPES:
            return True
        text = str(cur).lower()
        if any(marker in text for marker in _STREAM_INTERRUPTED_MARKERS):
            return True
        cur = cur.__cause__ or cur.__context__
    return False


def _is_capacity_overload_error(exc: BaseException) -> bool:
    """Detect an Azure OpenAI peak-load capacity refusal in the chain (v0.131.5).

    A standard (pay-as-you-go) Azure OpenAI deployment can refuse a LARGE request
    while the shared pool is saturated: "The system is currently experiencing high
    demand and cannot process your request. Your request exceeds the maximum usage
    size allowed during peak load. For improved capacity reliability, consider
    switching to Provisioned Throughput."

    It arrives MID-STREAM, after the POST already returned 200, so it is a plain
    ``openai.APIError`` with no ``status_code`` and no ``code`` -- it matched no
    detector and collapsed to the generic message. It is neither a 429 (no
    "Too Many Requests" / rate-limit text) nor a 5xx, so neither existing branch
    could name it. Markers are deliberately narrow: a miss degrades to the generic
    message, whereas a false positive would mislabel an unrelated failure as a
    provider capacity problem AND suppress its traceback.
    """
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        text = str(cur).lower()
        if any(marker in text for marker in _CAPACITY_MARKERS):
            return True
        cur = cur.__cause__ or cur.__context__
    return False


def _is_context_length_error(exc: BaseException) -> bool:
    """Detect a context-window overflow anywhere in the exception chain (v0.117.2).

    A turn that calls ``rag_search`` (CTR-0077) feeds the retrieved chunks back
    to the model on the FOLLOW-UP request, so a conversation that fit before the
    tool call can exceed the window right after it -- which surfaced as the
    unclassified generic error. OpenAI / Azure OpenAI report it as a 400 with
    code ``context_length_exceeded`` (Responses API: ``string_above_max_length``
    on the input), Anthropic as a 400 "prompt is too long". agent-framework wraps
    them in ChatClientException, hence the chain walk.
    """
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if getattr(cur, "code", None) in {"context_length_exceeded", "string_above_max_length"}:
            return True
        text = str(cur).lower()
        if (
            "context_length_exceeded" in text
            or "maximum context length" in text
            or "prompt is too long" in text
            or "reduce the length of the messages" in text
        ):
            return True
        cur = cur.__cause__ or cur.__context__
    return False


def _is_content_filter_error(exc: BaseException) -> bool:
    """Detect an Azure OpenAI content-filter rejection in the exception chain (v0.117.2).

    Azure raises a 400 with code ``content_filter`` /
    ``ResponsibleAIPolicyViolation`` when the PROMPT trips the policy. On a
    ``rag_search`` turn the prompt includes the retrieved document text, so a
    corpus passage -- not the user's question -- can trip it; the operator needs
    to be told that, rather than shown the generic message.
    """
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if getattr(cur, "code", None) in {"content_filter", "ResponsibleAIPolicyViolation"}:
            return True
        text = str(cur).lower()
        if "content_filter" in text or "responsibleaipolicyviolation" in text or "content management policy" in text:
            return True
        cur = cur.__cause__ or cur.__context__
    return False


def _provider_error_message(exc: BaseException) -> str | None:
    """Pull the provider's own ``error.message`` out of the exception chain (v0.117.5).

    For a schema rejection the provider's message holds the single most useful fact
    there is -- the exact path at fault, e.g. "In context=('properties', 'steps'),
    array schema missing items." Echoing it is safe for THIS class of error only: it
    describes the schema the operator authored, never the conversation content.

    v0.117.6: delegated to ``app.core.provider_errors``. This used to read
    ``exc.body["error"]["message"]``, but the OpenAI SDK unwraps the ``error`` key
    before constructing the exception, so the lookup always missed and the actionable
    message lost the provider's diagnosis.
    """
    return provider_errors.error_message(exc)


def _is_invalid_schema_error(exc: BaseException) -> bool:
    """Detect a provider rejection of the structured-output JSON Schema (v0.117.5).

    An explicit schema (CTR-0118) is forwarded verbatim and sent with
    ``strict: true``, whose requirements are stricter than plain JSON Schema -- an
    array without ``items``, or an object whose ``required`` omits a declared
    property, is rejected with a 400 ``invalid_json_schema`` on ``text.format.schema``
    (OpenAI / Azure OpenAI). This is a CONFIGURATION error the operator can fix, not
    a defect, and it previously collapsed to the generic "internal error".
    """
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        # The SDK exposes `.code` directly; provider_errors additionally covers the
        # body in either the wrapped or the unwrapped shape (v0.117.6).
        if getattr(cur, "code", None) == "invalid_json_schema":
            return True
        detail = provider_errors.error_detail(cur)
        if detail is not None and detail.get("code") == "invalid_json_schema":
            return True
        text = str(cur).lower()
        if "invalid_json_schema" in text or "invalid schema for response_format" in text:
            return True
        # PRP-0131: the ANTHROPIC shape. It reports `invalid_request_error` with the
        # offending path in the message ("output_config.format.schema: For 'object'
        # type, 'additionalProperties: true' is not supported"), so none of the
        # OpenAI-shaped matches above fire and the turn fell through to the generic
        # message -- the third Anthropic path to do so. The existing help text (strict
        # mode needs `additionalProperties: false` and a complete `required`) is
        # exactly Anthropic's rule, so it is the right advice for both providers.
        if "output_config.format.schema" in text or "'additionalproperties' to false" in text:
            return True
        cur = cur.__cause__ or cur.__context__
    return False


def _classify_run_error(exc: BaseException, *, harness_run: bool = False) -> tuple[str, bool]:
    """Return (user-facing RUN_ERROR message, is_known) for a mid-stream error.

    ``is_known`` False means the cause is unexpected and the caller should log a
    full traceback (logger.exception); True means it is a recognized, actionable
    condition worth only a WARNING. Billing is checked BEFORE rate-limit so an
    OpenAI ``insufficient_quota`` 429 is reported as a billing issue, not as a
    transient rate limit.
    """
    if _is_previous_response_not_found(exc):
        return _MSG_PREV_RESPONSE, True
    if _is_billing_or_quota_error(exc):
        return _MSG_BILLING, True
    # Before context-length: a schema rejection is also a 400 and must not be
    # mistaken for one (v0.117.5).
    if _is_invalid_schema_error(exc):
        provider_reason = _provider_error_message(exc)
        detail = f": {provider_reason}" if provider_reason else "."
        return f"{_MSG_INVALID_SCHEMA_PREFIX}{detail} {_MSG_INVALID_SCHEMA_HELP}", True
    # After the schema check (both are 400s and a schema rejection is the more
    # specific diagnosis), before context length (PRP-0130, UDR-0112 D8).
    if _is_deployment_feature_unsupported(exc):
        return _MSG_DEPLOYMENT_FEATURE, True
    if _is_context_length_error(exc):
        # UDR-0125 D6: lane-aware remedy text; the classification is identical.
        return (_MSG_CONTEXT_LENGTH_HARNESS if harness_run else _MSG_CONTEXT_LENGTH), True
    if _is_content_filter_error(exc):
        return _MSG_CONTENT_FILTER, True
    # Before rate-limit and transient (v0.131.5): a peak-load capacity refusal is
    # neither a 429 nor a 5xx, but if Azure ever returns it with a 429 status the
    # capacity diagnosis is the more specific one and must win.
    if _is_capacity_overload_error(exc):
        return _MSG_CAPACITY, True
    if _is_rate_limit_error(exc):
        return _MSG_RATE_LIMIT, True
    # Before the transient 5xx branch (PRP-0155, UDR-0133 C1). The two cannot
    # collide -- a terminated stream carries a 200, not a 5xx -- but the more
    # specific diagnosis leads, the ordering rule v0.131.5 established. Reusing
    # _MSG_TRANSIENT here would tell the operator the provider returned an HTTP
    # 5xx, which the log disproves; a confidently wrong diagnosis costs more than
    # a generic one because it is acted upon.
    if _is_stream_interrupted_error(exc):
        return _MSG_STREAM_INTERRUPTED, True
    if _is_transient_upstream_error(exc):
        return _MSG_TRANSIENT, True
    # v0.117.2: name the exception TYPE so an opaque report ("the chat just says
    # an internal error") can be matched to the logged traceback without asking
    # the operator to reproduce. Type name only -- the message can echo request
    # content, which must not reach the chat surface.
    return f"{_MSG_GENERIC} ({type(exc).__name__})", False


# --- Transient upstream auto-retry (CTR-0009, v0.77.1) ------------------------
# A coding turn fans out into many sequential model calls; any one can hit a
# transient Azure/OpenAI 5xx ("The server had an error processing your request").
# When that happens BEFORE any output has been streamed for the attempt, retrying
# is safe -- nothing was sent to the client or committed server-side -- so the
# model simply restarts the turn. A failure AFTER the first update is NOT retried
# (it would duplicate streamed output); billing / rate-limit / not-found causes
# are never retried (a retry will not help). Fixed small bound, no env var.
_MAX_TRANSIENT_RETRIES = 2
_RETRY_BACKOFF_BASE_SEC = 0.8


class _RetryNotice:
    """Sentinel yielded by ``_resilient_run`` to signal a pending auto-retry.

    The endpoint translates it into a CUSTOM ``run_retry`` event so the SPA can
    show that a transient error is being retried (the run continues; no
    RUN_ERROR is emitted).
    """

    __slots__ = ("attempt", "delay_ms", "max_attempts")

    def __init__(self, attempt: int, max_attempts: int, delay_ms: int) -> None:
        self.attempt = attempt
        self.max_attempts = max_attempts
        self.delay_ms = delay_ms


class _RunStats:
    """The two facts a failed run must be able to report (PRP-0155, UDR-0133 C3).

    ``updates`` is how many updates the CURRENT attempt yielded, and it is the
    fact that decides whether the retry in :func:`_resilient_run` was reachable
    at all -- the gate only opens when an attempt produced nothing. Without it a
    mid-stream failure cannot be told apart from a pre-output one after the fact,
    which is the position that made three prior corrections on this path
    unattributable (UDR-0127).

    ``started`` is reset at the start of every attempt, so the elapsed time
    reported is the failing attempt's, not the whole run's. A drop that lands
    near the same interval every time points at an idle timeout in the network
    path; a scattered one does not.
    """

    __slots__ = ("attempt", "started", "updates")

    def __init__(self) -> None:
        self.attempt = 0
        self.started = time.monotonic()
        self.updates = 0

    @property
    def elapsed(self) -> float:
        return time.monotonic() - self.started


def _build_harness_tracker(agent: Any, session: Any, harness_id: Any, run_id: str, thread_id: str = "") -> Any:
    """The CTR-0219 tracker for a harness turn, or None when it has no Todo list.

    Never raises: progress reporting must not fail a run.
    """
    try:
        from app.agent.harness.loader import resolve_spec
        from app.agent.harness.mapping import HARNESS_MAX_ITERATIONS, effective_loop_max_iterations
        from app.agent.harness.runtime import project_report

        try:
            max_iterations = effective_loop_max_iterations(resolve_spec(str(harness_id)))
        except Exception:
            max_iterations = HARNESS_MAX_ITERATIONS
        tracker = HarnessRunTracker(
            agent=agent,
            session=session,
            harness_id=str(harness_id),
            run_id=run_id,
            max_iterations=max_iterations,
            # PRP-0244 / UDR-0225 D8: the project folder and the rules files that apply.
            project=project_report(str(harness_id), thread_id) if thread_id else None,
        )
        return tracker if tracker.enabled else None
    except Exception:
        logger.warning("Harness progress tracker unavailable for %s", harness_id, exc_info=True)
        return None


def _harness_project_of(state: dict[str, Any] | None) -> str | None:
    """``state.harness_project`` (CTR-0009 v25): a string, or None when the turn sends none."""
    raw = (state or {}).get("harness_project")
    return raw if isinstance(raw, str) else None


def _stored_harness_project(thread_id: str) -> str:
    """The project folder stored on the session record ("" when none; never raises).

    Used when a turn sends no ``state.harness_project`` (an API client without the
    project picker), so it keeps the conversation's folder.
    """
    from app.session.storage import read_session_json

    try:
        data = read_session_json(thread_id) or {}
    except Exception:
        return ""
    value = data.get("harness_project")
    return value if isinstance(value, str) else ""


def _remember_harness_project(thread_id: str, project: str | None) -> None:
    """Store the conversation's project folder on its session record (UDR-0225 D1).

    Only a value the turn SENT, only on an EXISTING record (the SPA creates it before the
    turn), and only when it changes. Never raises: remembering the folder must not fail
    the turn.
    """
    if project is None:
        return
    from app.coding.folders import posix
    from app.session.storage import update_session_json

    value = posix(project)

    def mutate(data: dict[str, Any]) -> bool:
        if data.get("harness_project") == value:
            return False
        data["harness_project"] = value
        return True

    try:
        update_session_json(thread_id, mutate)
    except Exception:
        logger.warning("Could not store the harness project folder of %s", thread_id, exc_info=True)


def _harness_run_target(harness_id: Any) -> str | None:
    """The harness agent's NAME for the ledger's ``run_target`` (PRP-0159 C3).

    Recorded as a name rather than an id so "which agent costs the most" reads as
    agent names instead of a column of identifiers. Resolved once per TURN, never
    per model call, and only on the harness lane.

    Falls back to the id when the spec cannot be read -- an unreadable spec is not a
    reason to lose the record, and the id is still a true answer to "which agent".
    """
    if not harness_id:
        return None
    try:
        from app.agent.harness.loader import resolve_spec

        spec = resolve_spec(str(harness_id))
        return spec.display_name or spec.name or str(harness_id)
    except Exception:
        return str(harness_id)


def _record_turn_usage(
    *,
    harness_run: bool,
    turn_usage: dict[str, Any] | None,
    model_calls: int,
    effective_model: str,
    thread_id: str,
    temporary: bool,
    harness_id: Any,
    outcome: str,
) -> None:
    """Append this turn to the CTR-0200 ledger (PRP-0158, UDR-0136 D5).

    Writes the SUMMARY, not the raw accumulator: `turn_summary` applies the CTR-0102
    provider convention, so the ledger stores the same normalized price points the
    CTR-0009 event publishes and no consumer has to re-apply it. A turn that
    measured nothing writes nothing rather than a record of zeros.

    Self-silencing by contract (UDR-0136 D6) -- `append_turn_usage` swallows its own
    failures, and the guard here covers the summary computation as well.
    """
    if not turn_usage or model_calls <= 0:
        return
    try:
        from app.usage.ledger import append_turn_usage

        summary = turn_summary(
            turn_usage,
            model_calls=model_calls,
            includes_cache_read=providers.input_tokens_include_cache_read(effective_model),
        )
        append_turn_usage(
            lane="spa-harness" if harness_run else "spa-prompt",
            turn=summary,
            model=effective_model,
            thread_id=thread_id,
            temporary=temporary,
            run_target=_harness_run_target(harness_id) if harness_run else None,
            outcome=outcome,
        )
    except Exception:
        logger.warning("usage ledger turn append failed for thread %s", thread_id, exc_info=True)


async def _resilient_run(
    agent: Any, messages: Any, session: Any, run_options: dict[str, Any], stats: _RunStats | None = None
) -> AsyncGenerator[Any, None]:
    """Yield MAF updates, auto-retrying a TRANSIENT upstream 5xx that fails before
    any update is produced (v0.77.1).

    ``produced`` flips True on the first update; once output exists the attempt is
    never retried (mid-stream failures fall through to the caller's classifier and
    surface the normal transient RUN_ERROR). Non-transient, billing, rate-limit,
    and previous-response-not-found errors propagate immediately. Before each
    retry the (uncommitted) server-side response id is cleared so the retry relies
    on explicit context, and a ``_RetryNotice`` is yielded so the caller can inform
    the SPA. ``asyncio.CancelledError`` is not an ``Exception`` subclass, so a
    client disconnect propagates untouched.
    """
    attempt = 0
    while True:
        produced = False
        if stats is not None:
            # Per ATTEMPT, not per run (UDR-0133 C3): a retry starts a new clock
            # and a new count, so what a failure reports is the failing attempt's.
            stats.attempt = attempt
            stats.started = time.monotonic()
            stats.updates = 0
        try:
            response_stream = agent.run(messages, stream=True, session=session, options=run_options or None)
            stream = await _normalize_response_stream(response_stream)
            async for update in stream:
                produced = True
                if stats is not None:
                    stats.updates += 1
                yield update
            return
        except Exception as exc:
            retryable = (
                not produced
                and attempt < _MAX_TRANSIENT_RETRIES
                # UDR-0133 C2: a terminated response stream joins the retry set.
                # Every completed tool result is already in the request body, so a
                # re-POST re-sends finished work rather than repeating it. The
                # `not produced` gate above is NOT relaxed for it -- retrying after
                # output would duplicate streamed text on the client, the same
                # commit boundary UDR-0088 D3 drew on the SPA side.
                and (_is_transient_upstream_error(exc) or _is_stream_interrupted_error(exc))
                and not _is_billing_or_quota_error(exc)
                and not _is_rate_limit_error(exc)
                and not _is_previous_response_not_found(exc)
            )
            if not retryable:
                raise
            attempt += 1
            delay = _RETRY_BACKOFF_BASE_SEC * (2 ** (attempt - 1))
            logger.warning(
                "AG-UI transient upstream error before output; auto-retry %d/%d after %.1fs: %s",
                attempt,
                _MAX_TRANSIENT_RETRIES,
                delay,
                exc,
            )
            # Clear any uncommitted server-side response id so the retry relies on
            # the explicit context.
            session.service_session_id = None
            yield _RetryNotice(attempt, _MAX_TRANSIENT_RETRIES, int(delay * 1000))
            await asyncio.sleep(delay)


_STREAM_RESTART_DELAY_SEC = 1.0


class _StreamCut:
    """Where :func:`_stop_on_stream_cut` leaves a cut stream (PRP-0268, UDR-0249 D1)."""

    __slots__ = ("exc",)

    def __init__(self) -> None:
        self.exc: BaseException | None = None


async def _stop_on_stream_cut(stream: AsyncGenerator[Any, None], cut: _StreamCut) -> AsyncGenerator[Any, None]:
    """Yield ``stream``; a cut stream AFTER output ends it quietly and lands in ``cut``.

    UDR-0249 D1. ``_resilient_run`` already retries a cut before any output (UDR-0133 C2),
    so only a cut after output is held here, for the attempt loop to decide: start the
    turn again once, or re-raise it to the run-error classifier. Every other error, and a
    cut before any output, propagates unchanged.
    """
    produced = False
    try:
        async for update in stream:
            if not isinstance(update, _RetryNotice):
                produced = True
            yield update
    except Exception as exc:
        if produced and _is_stream_interrupted_error(exc):
            cut.exc = exc
            return
        raise


def _stream_restart_blocked(*, enabled: bool, harness_run: bool, restart_ran: bool, tools: list[str]) -> str | None:
    """Why a cut turn must NOT start again (UDR-0249 D1), or None when it may.

    The first condition that fails is named, for the INFO log line (D2).
    """
    if not enabled:
        return "the App Setting stream_interrupted_restart is off"
    if harness_run:
        return "a harness turn is not started again"
    if restart_ran:
        return "the turn was already started again once"
    for name in tools:
        if not is_read_only_tool(name):
            return f"tool={name} is not read-only"
    return None


def _strip_pdf_content(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Remove PDF image_url entries from message content arrays.

    When session history includes messages with PDF attachments stored as
    image_url content entries, normalize_agui_input_messages would convert
    them to MAF Content objects. Azure OpenAI Responses API rejects non-image
    content types, causing 400 errors. This function strips PDF entries before
    normalization. PDF references are injected as text by _inject_image_content.
    """
    cleaned: list[dict[str, Any]] = []
    for msg in messages:
        content = msg.get("content")
        if isinstance(content, list):
            # Filter out PDF image_url entries from content array
            filtered = []
            for item in content:
                if isinstance(item, dict) and item.get("type") == "image_url":
                    url_info = item.get("image_url", {})
                    url = url_info.get("url", "") if isinstance(url_info, dict) else ""
                    if url.endswith(".pdf") or "application/pdf" in str(url_info):
                        continue  # Skip PDF entries
                filtered.append(item)
            if filtered != content:
                msg = {**msg, "content": filtered or msg.get("content", "")}
                # If content is now empty list or has only empty items, convert to empty string
                if isinstance(msg["content"], list) and not msg["content"]:
                    msg["content"] = ""
        cleaned.append(msg)
    return cleaned


# Providers whose MAF connector accepts a native PDF document (sent as a Responses
# `input_file`). The anthropic connector currently drops non-image data, so its PDFs
# take the text-extraction path (PRP-0116, UDR-0099 D1).
_NATIVE_PDF_PROVIDERS = frozenset({"azure-openai", "openai", "foundry"})


def _pdf_wants_native(model: str | None) -> bool:
    """Decide whether an attached PDF is sent to the model natively (like an image)
    or extracted to text (PRP-0116, UDR-0099 D1). Controlled by PDF_ATTACH_MODE:
    ``text`` -> never native; ``native`` -> always native; ``auto`` (default) ->
    native only for a provider whose connector supports it."""
    mode = (settings.pdf_attach_mode or "auto").strip().lower()
    if mode == "text":
        return False
    if mode == "native":
        return True
    try:
        provider_name = providers.provider_for(model or "").name
    except Exception:
        provider_name = ""
    return provider_name in _NATIVE_PDF_PROVIDERS


def _extract_pdf_inline(file_path: Path, name: str) -> str:
    """Extract an attached PDF's text for inline injection (PRP-0116, UDR-0099).

    Returns a ``<pdf-content>`` block capped at ``PDF_INLINE_MAX_CHARS`` so the
    agent can analyze the PDF directly. A scanned / image-only PDF (no extractable
    text) or a parse failure degrades to a short note pointing at the RAG pipeline
    (UDR-0099 D3) -- never raises.
    """
    rag_note = (
        f"[Attached PDF: {name} -- no extractable text (likely a scanned/image PDF). "
        f"Ingest it with the RAG pipeline to search it.]"
    )
    if not file_path.is_file():
        return f"[Attached PDF: {name} -- file not found on disk.]"
    try:
        from app.pipeline.rag.pdf_parser import extract_pages

        pages = extract_pages(file_path)
    except Exception:  # corrupt / unreadable PDF -- degrade, never fail the chat
        logger.warning("inline PDF extraction failed for %s", name, exc_info=True)
        return rag_note
    if not pages:
        return rag_note

    cap = max(0, int(settings.pdf_inline_max_chars))
    text = "\n\n".join(f"--- page {p['page']} ---\n{p['text'].strip()}" for p in pages)
    truncated = len(text) > cap
    if truncated:
        text = text[:cap]
    return (
        f"[Attached PDF: {name}]\n"
        f'<pdf-content name="{name}" pages="{len(pages)}" truncated="{str(truncated).lower()}">\n'
        f"{text}\n"
        f"</pdf-content>"
    )


def _inject_image_content(
    maf_messages: list[Any],
    raw_messages: list[dict[str, Any]],
    *,
    pdf_native: bool = False,
) -> None:
    """Inject image Content into MAF Messages from AG-UI request.

    The frontend sends images as ``{"images": [{"uri": "...", "media_type": "..."}]}``
    alongside the text content. ``normalize_agui_input_messages`` only handles text,
    so we resolve image references here and append to the MAF Message's contents.

    Local uploads (``/api/uploads/...``) are read from disk via ``Content.from_data()``.
    External URLs are passed via ``Content.from_uri()``.
    """
    upload_dir = Path(settings.upload_dir)
    for raw_msg in raw_messages:
        images = raw_msg.get("images")
        if not images or raw_msg.get("role") != "user":
            continue
        # Find the matching MAF user message (last user message)
        target = None
        for maf_msg in reversed(maf_messages):
            if getattr(maf_msg, "role", None) == "user":
                target = maf_msg
                break
        if target is None:
            continue
        pdf_refs: list[str] = []
        for img in images:
            uri = img.get("uri", "")
            media_type = img.get("media_type", "")
            # PDF files: given to the LLM as context, like an image (PRP-0116,
            # UDR-0099). NATIVE mode attaches the raw PDF as document content (the
            # Responses connector emits an `input_file`); the TEXT path extracts the
            # PDF text and injects it inline (for a provider whose connector drops
            # non-image data, or when PDF_ATTACH_MODE=text).
            if media_type == "application/pdf" or uri.endswith(".pdf"):
                if uri.startswith("/api/uploads/"):
                    parts = uri.split("/")  # ["", "api", "uploads", thread_id, filename]
                    if len(parts) >= 5:
                        name = parts[4]
                        pdf_path = upload_dir / parts[3] / name
                        if pdf_native and pdf_path.is_file():
                            # `filename` is REQUIRED by the OpenAI Responses `input_file`
                            # block when `file_data` is used; the connector reads it from
                            # additional_properties (a bare Content has no filename), so
                            # omitting it yields a 400 "missing required parameter".
                            target.contents.append(
                                Content.from_data(
                                    data=pdf_path.read_bytes(),
                                    media_type="application/pdf",
                                    additional_properties={"filename": name},
                                )
                            )
                            # A short marker so the model also sees the file's name in text.
                            pdf_refs.append(f"[Attached PDF: {name}]")
                        else:
                            pdf_refs.append(_extract_pdf_inline(pdf_path, name))
                continue
            if uri.startswith("/api/uploads/"):
                parts = uri.split("/")  # ["", "api", "uploads", thread_id, filename]
                if len(parts) >= 5:
                    file_path = upload_dir / parts[3] / parts[4]
                    if file_path.is_file():
                        target.contents.append(Content.from_data(data=file_path.read_bytes(), media_type=media_type))
            elif uri.startswith(("http://", "https://")):
                target.contents.append(Content.from_uri(uri=uri, media_type=media_type))

        # Append the extracted PDF text (or fallback note) to the user message
        if pdf_refs and target is not None:
            existing_text = ""
            for c in target.contents:
                if getattr(c, "type", None) == "text":
                    existing_text = getattr(c, "text", "")
                    break
            pdf_info = "\n".join(pdf_refs)
            if existing_text:
                # Replace the text content to include PDF references
                for i, c in enumerate(target.contents):
                    if getattr(c, "type", None) == "text":
                        target.contents[i] = Content.from_text(text=f"{existing_text}\n\n{pdf_info}")
                        break
            else:
                target.contents.append(Content.from_text(text=pdf_info))


def _is_first_assistant_turn(thread_id: str) -> bool:
    """True when the PERSISTED session holds no assistant message yet (CTR-0109).

    The conversation's first turn is the only one that triggers Auto Session Title,
    so a failed first attempt is not retried (UDR-0053 D5/D9).

    PRP-0174 / UDR-0156 D5: decided from the session file, not from the request. The
    SPA sends only the NEW user message (the history provider loads the rest), so a
    request-based check was true on EVERY turn and dispatched a title task -- an LLM
    call plus a session write -- after each one. Must be evaluated BEFORE the run:
    the SPA saves this turn's reply only after the stream ends. An unreadable file
    counts as "not first", so nothing is dispatched and the existing title stays.
    """
    from app.session.storage import read_session_json

    try:
        data = read_session_json(thread_id)
    except OSError:
        return False
    if data is None:
        return True
    messages = data.get("messages")
    if not isinstance(messages, list):
        return True
    return not any(isinstance(m, dict) and m.get("role") == "assistant" for m in messages)


def _first_user_text(messages: list[dict[str, Any]]) -> str:
    """Return the first user message's text (AG-UI content may be str or list)."""
    for m in messages:
        if m.get("role") != "user":
            continue
        content = m.get("content")
        if isinstance(content, str):
            return content.strip()
        if isinstance(content, list):
            parts: list[str] = []
            for item in content:
                if isinstance(item, dict) and item.get("type") == "text":
                    parts.append(item.get("text", ""))
                elif isinstance(item, str):
                    parts.append(item)
            return " ".join(parts).strip()
    return ""


def _provider_name(model: str | None) -> str:
    """The provider lane of ``model`` (Computer Use image clamp, PRP-0189). Never raises."""
    if not model:
        return ""
    try:
        return providers.provider_for(model).name
    except Exception:  # pragma: no cover - defensive; a lookup must not fail a run
        return ""


def _replace_turn_refusal(request_body: AGUIRequest, thread_id: str) -> tuple[str, str] | None:
    """Start a ``state.replace_turn`` run, or say why it is refused (PRP-0279, UDR-0259 D2, D3).

    Always sets the run's history cut (None for an ordinary run), so a cut never leaks into a later run.
    """
    from app.session.provider import begin_replace_turn

    begin_replace_turn(None)
    state = request_body.state if isinstance(request_body.state, dict) else {}
    raw = state.get("replace_turn")
    if raw is None:
        return None
    question_id = raw.get("question_id") if isinstance(raw, dict) else None
    if not isinstance(question_id, str) or not question_id:
        return "replace_unsupported", "replace_turn needs a question_id."
    if state.get("workflow_id") or state.get("harness_id"):
        return (
            "replace_unsupported",
            "Only a chat with the Prompt agent can replace one answer. Remove the later turns instead.",
        )
    from app.session.storage import read_session_json

    try:
        data = read_session_json(thread_id) or {}
    except Exception:
        data = {}
    messages = data.get("messages") if isinstance(data.get("messages"), list) else []
    if not any(
        isinstance(m, dict) and m.get("role") == "user" and m.get("message_id") == question_id for m in messages
    ):
        return "history_changed", "This chat changed in another tab or window. Nothing was changed."
    begin_replace_turn(question_id)
    return None


async def _stream_with_reasoning(
    agent_registry: AgentRegistry,
    request_body: AGUIRequest,
    *,
    local_origin: bool = False,
    role: str | None = None,
) -> AsyncGenerator[str, None]:
    """Stream AG-UI events including REASONING_* for text_reasoning content.

    Iterates the MAF agent response stream directly to emit reasoning events
    that agent-framework-ag-ui's _emit_content() would otherwise skip.
    Selects the Agent from the registry based on state.model (CTR-0070).

    One run per turn (PRP-0179, UDR-0161 D2); a ``function_approval_request`` is a
    named defect that ends the turn (D3).
    """
    encoder = EventEncoder()
    thread_id = request_body.thread_id or _generate_id()
    run_id = request_body.run_id or _generate_id()
    # PRP-0277 (UDR-0257 D2): the role of the person who started this run, read by role_tool_guard on every
    # lane below (workflow nodes, the Prompt agent). None: not a signed-in person, no limit.
    begin_run_role(role)
    # PRP-0232 / UDR-0215 D11: while a phase of this chat's AI discussion runs, a turn on the
    # thread is refused before any model call, on every lane -- the phase and the turn would
    # both write the chat and the turn's history would miss the phase's messages.
    from app.discussion.controller import phase_running

    if request_body.thread_id and phase_running(thread_id):
        yield encoder.encode(RunStartedEvent(type=EventType.RUN_STARTED, run_id=run_id, thread_id=thread_id))
        yield encoder.encode(
            RunErrorEvent(
                type=EventType.RUN_ERROR,
                message="An AI discussion is running in this chat. Pause it or wait until it waits for you.",
                code="discussion_active",
            )
        )
        yield encoder.encode(RunFinishedEvent(type=EventType.RUN_FINISHED, run_id=run_id, thread_id=thread_id))
        return

    # PRP-0279 (UDR-0259 D2, D3): an edited question that replaces only its own turn. The run reads the history
    # before that question; refused before any model call when the chat does not hold it, or on a lane whose own
    # history or progress follows the last turn (a workflow, a harness agent).
    replace_refusal = _replace_turn_refusal(request_body, thread_id)
    if replace_refusal:
        code, message = replace_refusal
        yield encoder.encode(RunStartedEvent(type=EventType.RUN_STARTED, run_id=run_id, thread_id=thread_id))
        yield encoder.encode(RunErrorEvent(type=EventType.RUN_ERROR, message=message, code=code))
        yield encoder.encode(RunFinishedEvent(type=EventType.RUN_FINISHED, run_id=run_id, thread_id=thread_id))
        return

    # Auto Session Title gate (CTR-0109, PRP-0174 D5): read once, before anything runs.
    is_first_turn = _is_first_assistant_turn(thread_id)

    # Declarative Workflow run-target (PRP-0118, CTR-0181, UDR-0101 D5). When the AG-UI
    # request selects a workflow (state.workflow_id), stream the compiled workflow graph
    # instead of the active Prompt agent; stream_workflow emits its own RUN_STARTED /
    # RUN_FINISHED lifecycle and the additive workflow_* CUSTOM events. Absent the flag
    # the endpoint runs the active agent exactly as before (byte-for-byte, UDR-0101 D5).
    _workflow_id = (request_body.state or {}).get("workflow_id") if request_body.state else None
    if _workflow_id:
        from app.workflow.runtime import stream_workflow, workflow_run_target

        # PRP-0123 / UDR-0106 D5: a human-in-the-loop answer arrives as `state.workflow_resume`
        # ({request_id: answer}) on the NEXT request rather than over a held connection. Such a
        # request carries no new user message and must not be treated as one.
        _wf_resume_raw = (request_body.state or {}).get("workflow_resume")
        _wf_resume = _wf_resume_raw if isinstance(_wf_resume_raw, dict) and _wf_resume_raw else None
        _wf_input = "" if _wf_resume else _latest_user_text(request_body.messages)
        _wf_result: dict[str, Any] = {}
        _wf_temporary = bool((request_body.state or {}).get("temporary"))
        # PRP-0195 / UDR-0177 D1: a workflow node can be silent for many minutes (UDR-0176
        # D4 forwards no model deltas). The SSE keep-alive that covers that silence now wraps
        # the WHOLE response in register_agui_endpoints (PRP-0231, UDR-0214 D1), so this
        # branch is not wrapped a second time.
        async for _chunk in stream_workflow(
            str(_workflow_id),
            _wf_input,
            encoder,
            thread_id=thread_id,
            result=_wf_result,
            resume=_wf_resume,
            temporary=_wf_temporary,
        ):
            yield _chunk
        # Auto Session Title (PRP-0077, CTR-0109, UDR-0053 D17): the workflow branch
        # returns before the shared post-turn block, so it must drive titling itself --
        # otherwise a FIRST-turn workflow run leaves auto_title_pending set and the
        # sidebar spinner animates forever (v0.115.1). Generate a title from the
        # workflow's output when it produced text; otherwise clear the pending spinner.
        if settings.session_title_mode == "llm" and not _wf_temporary and is_first_turn:
            _wf_assistant = str(_wf_result.get("assistant_text") or "")
            _wf_user = _first_user_text(request_body.messages)
            try:
                from app.background import dispatch as _dispatch_background

                if _wf_user and _wf_assistant:
                    _dispatch_background(
                        "session-title",
                        dedup_key=thread_id,
                        ctx={
                            "thread_id": thread_id,
                            "user_text": _wf_user,
                            "assistant_text": _wf_assistant,
                            "model": "",
                            # PRP-0170 / UDR-0152 D9: the title spend is attributed to the
                            # workflow that produced the reply, not only to the chat.
                            "run_target": workflow_run_target(str(_workflow_id)),
                        },
                    )
                else:
                    _dispatch_background("session-title-clear", dedup_key=thread_id, ctx={"thread_id": thread_id})
            except Exception:
                logger.warning("failed to dispatch workflow session title for %s", thread_id, exc_info=True)
        return

    # Harness Agent run-target (PRP-0135, CTR-0009 v-next, UDR-0119 D3/D4). When the
    # request selects a harness agent (state.harness_id), the run streams the cached
    # per-conversation harness agent through the SAME loop below -- the harness returns
    # a standard MAF Agent, so the existing TEXT/REASONING/TOOL_CALL translation
    # applies unchanged. Absent the flag (and absent
    # state.workflow_id above) the endpoint runs the active Prompt agent byte-for-byte.
    _harness_id = (request_body.state or {}).get("harness_id") if request_body.state else None
    _harness_ctx: tuple[Any, Any, str] | None = None
    if _harness_id and not harness_allowed(role):
        # PRP-0277 (UDR-0257 D2): a harness agent brings its own shell.
        yield encoder.encode(RunStartedEvent(type=EventType.RUN_STARTED, run_id=run_id, thread_id=thread_id))
        yield encoder.encode(
            RunErrorEvent(type=EventType.RUN_ERROR, message="Harness agents need the Admin role.", code="admin_only")
        )
        yield encoder.encode(RunFinishedEvent(type=EventType.RUN_FINISHED, run_id=run_id, thread_id=thread_id))
        return
    if _harness_id:
        from app.agent.harness.runtime import agent_for_thread as _harness_agent_for_thread
        from app.agent.harness.spec import HarnessAgentError as _HarnessAgentError

        # PRP-0244 / UDR-0225 D1: the conversation's project folder rides each message
        # (workspace-relative; "" or absent = the workspace root). The runtime validates it
        # (D2) and a refused folder is a clean RUN_ERROR below.
        _harness_project = _harness_project_of(request_body.state)
        try:
            _harness_ctx = await _harness_agent_for_thread(
                str(_harness_id),
                thread_id,
                project=_harness_project if _harness_project is not None else _stored_harness_project(thread_id),
            )
            _remember_harness_project(thread_id, _harness_project)
        except _HarnessAgentError as exc:
            # Unknown id / blocking warnings: a clean RUN_ERROR run.
            yield encoder.encode(RunStartedEvent(type=EventType.RUN_STARTED, run_id=run_id, thread_id=thread_id))
            yield encoder.encode(RunErrorEvent(type=EventType.RUN_ERROR, message=str(exc)))
            yield encoder.encode(RunFinishedEvent(type=EventType.RUN_FINISHED, run_id=run_id, thread_id=thread_id))
            return
        except Exception:
            logger.exception("Harness agent %s failed to build", _harness_id)
            yield encoder.encode(RunStartedEvent(type=EventType.RUN_STARTED, run_id=run_id, thread_id=thread_id))
            yield encoder.encode(
                RunErrorEvent(type=EventType.RUN_ERROR, message="The harness agent could not be built.")
            )
            yield encoder.encode(RunFinishedEvent(type=EventType.RUN_FINISHED, run_id=run_id, thread_id=thread_id))
            return
    harness_run = _harness_ctx is not None

    yield encoder.encode(
        RunStartedEvent(
            type=EventType.RUN_STARTED,
            run_id=run_id,
            thread_id=thread_id,
        )
    )

    msg_id: str | None = None
    reasoning_msg_id: str | None = None
    tool_call_id: str | None = None
    tc_name_current: str | None = None
    run_error = False
    error_message = ""
    run_error_code: str | None = None
    # Auto Session Title (PRP-0077, CTR-0109): accumulate the visible assistant
    # text so the post-turn background task can summarize it without re-reading
    # the (frontend-saved) session file. Pre-initialized here so they are always
    # bound on the normal-completion path below.
    assistant_text_parts: list[str] = []
    # The parts of the CURRENT (last) AG-UI text message -- always the tail of
    # assistant_text_parts. A new text message starts after every tool result, so
    # at the end of the run this is the final answer (PRP-0255, UDR-0236 D6).
    final_text_parts: list[str] = []
    # Model-private citation markup (CTR-0218, PRP-0178, UDR-0160 D1/D2). A GPT-family
    # model writes U+E200 cite U+E202 turn0search0 U+E201 instead of the Markdown link the
    # prompt asks for; the characters have no glyph, so the reader sees boxes around
    # "citeturn0search0". The filter is stateful because a marker is regularly split
    # across deltas. `annotations_seen` records whether the turn ALSO carried real
    # url_citation annotations -- the number that decides whether resolving them into
    # links is worth building (D5).
    text_sanitizer = TextSanitizer()
    annotations_seen = False
    temporary = False
    effective_model = ""
    # Auto Session Title spinner reconciliation (UDR-0053 D17). `auto_title_pending`
    # is set at session init (CTR-0014) and is normally cleared by the generation
    # task. If that task never runs for the FIRST turn -- a run error, a user abort /
    # client disconnect, or a first turn with no assistant text -- the spinner would
    # animate forever, so we dispatch a lightweight clear task in those cases.
    title_dispatched = False

    def _dispatch_title_clear() -> None:
        # No-op unless llm titling could have left this non-temporary session's first
        # turn pending and the generation task was not dispatched. Sync (fire-and-
        # forget) so it is safe to call during GeneratorExit / cancellation.
        if title_dispatched or temporary or not is_first_turn:
            return
        if settings.session_title_mode != "llm":
            return
        try:
            from app.background import dispatch as _dispatch_background

            _dispatch_background("session-title-clear", dedup_key=thread_id, ctx={"thread_id": thread_id})
        except Exception:
            logger.warning("failed to dispatch session-title-clear for %s", thread_id, exc_info=True)

    # PRP-0155 / UDR-0133 C3: declared BEFORE the try so the failure log below can
    # read it on any path, including one that fails before the run loop is reached.
    run_stats = _RunStats()

    # Two-axis token measurement (PRP-0157, UDR-0135 D1/D2). A turn emits one MAF
    # usage content per MODEL CALL (the run below makes as many calls as its tool
    # loop needs), so these are declared HERE, once per turn, and are never reset
    # mid-turn. `turn_usage` accumulates the billing axis at this seam, NOT via
    # `ResponseStream.get_final_response()`, which
    # covers a single round and, on a stream that was not fully consumed, drains the
    # remainder -- resuming and billing a run the operator stopped (UDR-0135 D2).
    # `last_usage` keeps the most recent call for the context axis, which is a
    # different quantity and cannot be recovered from the cumulative.
    #
    # PRP-0229 (UDR-0212 D3): since MAF 1.22.0 the stream carries `merge_mode`. The
    # usage of every call after the first of a tool loop arrives as the loop's
    # CUMULATIVE total (`replace`), and the OpenAI connector re-sends every finished
    # text, reasoning summary and argument string in full (`replace`). The three
    # values below are therefore READ from the CTR-0266 fold, which owns that rule;
    # this endpoint never interprets `merge_mode` itself.
    usage_fold = UsageFold()
    text_fold = TextFold("text")
    reasoning_fold = TextFold("reasoning", part_separator=REASONING_PART_SEPARATOR)
    argument_fold = ArgumentFold()
    turn_usage: dict[str, Any] | None = None
    last_usage: dict[str, Any] | None = None
    model_calls = 0

    # Harness Run Progress (CTR-0219, PRP-0181, UDR-0163 D3/D4). Declared BEFORE the
    # try so the end-of-turn value is sent on the error path too. None off the harness
    # lane: only a harness run has an agent loop.
    harness_tracker: Any = None
    # call_id -> tool name, so a function_result can tell whether it changed the
    # task list or the mode (parallel calls make `tc_name_current` unreliable).
    harness_tool_names: dict[str, str] = {}

    # Hosted web search and the fallback after a refusal (PRP-0260, UDR-0241). Declared
    # before the try so the refusal block after it can read them on every path.
    fallback_ran = False
    turn_hosted_searches = 0
    turn_tools: list[str] = []
    last_attempt_hosted = 0
    web_search_tokens: list[Any] = []
    # PRP-0268 (UDR-0249 D1): at most one restart after a cut stream per turn.
    restart_ran = False

    try:
        # Pre-process: strip PDF image_url entries from messages before normalization.
        # normalize_agui_input_messages converts image_url content to MAF Content,
        # but Azure OpenAI Responses API rejects non-image content types (e.g., PDF).
        # PDF references are injected as text by _inject_image_content instead.
        sanitized_messages = _strip_pdf_content(request_body.messages)

        # Convert AG-UI messages to MAF Message objects
        messages, _ = normalize_agui_input_messages(sanitized_messages)

        # The EFFECTIVE model is the run-target's own: the YAML-bound offering for a
        # harness run, otherwise the registry default that the active Prompt agent's
        # `model_filter` selected (PRP-0184, UDR-0166 D1). Resolved HERE, before the
        # first per-model decision below, and reused for the usage event.
        effective_model = _harness_ctx[2] if harness_run else agent_registry.default_model

        # Inject image + PDF content from the request into MAF messages (CTR-0022).
        # A PDF is attached natively (like an image) for providers that support it,
        # else its text is extracted (PRP-0116, UDR-0099); resolve the mode from the
        # provider of the model that will ANSWER. Before PRP-0184 this read
        # `state.model`, which is now accepted and ignored (UDR-0166 D2) -- so the
        # decision would have been made from a value the rest of the turn discards.
        _inject_image_content(messages, request_body.messages, pdf_native=_pdf_wants_native(effective_model))

        # MCP App model context (CTR-0067, PRP-0240, UDR-0019 D13): the last
        # ui/update-model-context of each open View rides on this turn's
        # RunAgentInput.context and reaches the model for this run only.
        from app.mcp_apps.context import inject_view_context

        inject_view_context(messages, request_body.context)

        # Create session with metadata (same as _agent_run.py:685-691). A harness
        # run reuses the per-conversation CACHED session instead, so its in-memory
        # history / todo / mode / loop state survives across turns (UDR-0119 D4).
        session = _harness_ctx[1] if harness_run else AgentSession()
        session.metadata = {
            "ag_ui_thread_id": thread_id,
            "ag_ui_run_id": run_id,
        }

        # Read the per-run AG-UI state (CTR-0009).
        #
        # PRP-0184 / UDR-0166 D1/D2: the GENERATION keys are no longer read on ANY
        # run-target. `state.model`, `state.model_options`, `state.reasoning`,
        # `state.output_schema` and `state.output_format` are ACCEPTED AND IGNORED --
        # never rejected -- so a stale SPA or a third-party AG-UI client keeps working
        # and simply gets the run-target's own configuration. This is the same posture
        # PRP-0172 / UDR-0154 D2 took for the retired Background Responses keys
        # (`state.background` / `state.continuation_token`), and it generalizes what
        # UDR-0119 D3 already did for the Harness run-target to all four.
        #
        # What the state still carries is per-run context that is NOT a generation
        # option: the Temporary Chat flag.
        temporary = False
        # `state.image_options` is ACCEPTED AND IGNORED (the UDR-0154 D2 posture). Since
        # PRP-0187 (UDR-0169 D4) image output defaults live ONLY on the catalog image
        # offering and the model's own argument outranks them; there is no per-run or
        # per-agent image tier left for this endpoint to deliver.
        if request_body.state:
            # Temporary Chat (PRP-0076, CTR-0106, UDR-0052). When the SPA marks
            # the run temporary the thread_id is temp_-prefixed and routes to the
            # .temporary/ quarantine (CTR-0014); below we skip the Memory snapshot
            # and no-op the memory tool for a de-personalized, Identity-only run.
            temporary = bool(request_body.state.get("temporary", False))
            # PRP-0260 (UDR-0241 D5): Retry without web search sends web_search: false,
            # which withholds the hosted tool for this one run. Any other value is ignored.
            if request_body.state.get("web_search") is False:
                web_search_tokens.append(withhold_for_run(True))

        # PRP-0299 (UDR-0279 D2, CTR-0009): the state of the latest visual answer rides on this turn's
        # RunAgentInput.context and reaches the model for this run only -- where visual answers are on: the Prompt lane
        # while openui_enabled, a harness agent whose YAML enables openUI; never a Temporary Chat.
        if not temporary and _visual_answers_on(_harness_id if harness_run else None):
            from app.openui.visual_state import inject_visual_state

            inject_visual_state(messages, request_body.context)

        # Select agent: the harness run-target's cached agent (CTR-0193, UDR-0119
        # D3) or the registry's DEFAULT agent (CTR-0070). Since PRP-0184 there is no
        # per-message model: the registry default is the run-target's own model --
        # the Built-in agent's persisted `core_agent_model` or the active custom
        # agent's `model.id`, both arriving through `spec.model_filter` (UDR-0166 D1).
        agent = _harness_ctx[0] if harness_run else agent_registry.get(None)

        # Resolve the run-target's option selection against the owning provider's
        # catalog, for the USAGE ECHO only (UDR-0166 D13). The request itself no
        # longer carries generation options: they were built once, at agent
        # construction, from this same selection (agent_registry / harness factory /
        # workflow builder), so rebuilding them here would be a second lane -- the
        # one PRP-0184 removed.
        #
        # A harness run echoes nothing: its effort lives in the harness YAML and is
        # reported by the CTR-0192 policy summary instead.
        spec = active_spec()
        resolved_options = (
            {} if harness_run else providers.resolve_options(effective_model, spec.model_options_override)
        )

        # Structured output (PRP-0082, CTR-0009 v14, UDR-0058) now comes from the
        # run-target definition ALONE (UDR-0166 D10): the active Prompt agent's
        # `outputSchema`. The per-message `state.output_schema` / `state.output_format`
        # keys are ignored (D2), and a harness run never takes the active Prompt
        # agent's defaults -- they are not its own.
        output_schema: dict | None = None
        output_format = "none"
        if not harness_run and spec.structured_output is not None:
            output_schema = spec.structured_output.get("schema")
            output_format = spec.structured_output.get("mode", "json_schema")
        structured_active = output_format != "none"

        # SECOND GATE (PRP-0185 step 2, UDR-0167 D17). The run-target's declaration is
        # only one of two conditions; the model's offering is the other. An offering
        # that declares `native_structured_output: false` makes
        # `structured_output_support(...)["supported"]` false, and since PRP-0131
        # removed the forced-tool-use fallback (UDR-0058 D10) `build_structured_output`
        # then returns `{}` -- nothing constrains the answer.
        #
        # Without this gate the two sides disagreed and the WRONG one was believed: the
        # marker event still fired, so the SPA rendered a plain prose answer inside a
        # JSON code fence under a "Structured output" badge, while no format had been
        # sent at all. Claiming a guarantee the request never made is worse than not
        # offering the feature -- an operator can work around a missing capability and
        # cannot work around a false one. It is the failure UDR-0102 exists to prevent,
        # one layer up, and it is the two-gate shape image generation already carries
        # (an image OFFERING must exist AND the capability must not be withheld).
        #
        # Resolved to OFF, never to an error (UDR-0058 D2's posture): a withheld
        # capability is a deployment fact, not a request defect.
        if structured_active:
            try:
                supported = bool(providers.structured_output_support(effective_model).get("supported", True))
            except Exception:
                # Best-effort, like every other capability probe: a lookup that cannot
                # be made must not withdraw a feature the operator did configure.
                logger.debug("Structured-output probe failed for %s", effective_model, exc_info=True)
                supported = True
            if not supported:
                logger.info(
                    "Structured output is configured on %s but model '%s' withholds "
                    "native_structured_output; resolved OFF for this turn.",
                    getattr(spec, "id", "?"),
                    effective_model,
                )
                structured_active = False
                output_format = "none"
                output_schema = None

        # PRP-0131 / UDR-0058 D9 removed the PRP-0131 pre-run guard: a request with no
        # schema is no longer unsatisfiable, because each provider now supplies its own
        # DEFAULT output schema (open where it can express one, a valid closed object
        # where it cannot). There is nothing left to refuse.

        resolved_reasoning = (
            resolved_options.get("effort")
            if harness_run
            else resolved_options.get("effort", providers.resolve_effort(effective_model, None))
        )

        # Run options carry NO generation options (UDR-0166 D1). Everything the model
        # is told about how to think -- effort, the derived verbosity and output
        # budget, the thinking block, the structured-output format -- is already in the
        # Agent's `default_options`, built from the run-target's definition. What still
        # goes per-run is the prompt remainder (`instructions`, below).
        #
        # Never a background run, and never a per-request `store` override: the Prompt
        # lane stays CLIENT-MANAGED (default_options store=False, PRP-0142) on every
        # turn (PRP-0172, UDR-0154 D1).
        run_options: dict[str, Any] = {}

        # Temporary Chat (PRP-0076, CTR-0106, UDR-0052) vs normal run.
        # Temporary: de-personalized. No User Profile snapshot is captured or
        # injected; the memory tool no-ops via the temporary contextvar; the
        # effective system prompt is the Identity block alone
        # (run_instructions(temporary=True) -> None, UDR-0052 D6). The temp_
        # thread id already routes history to the .temporary/ quarantine.
        # Normal: User Preference Memory (PRP-0075, CTR-0105, UDR-0051 D3/D4) --
        # capture the per-session FROZEN snapshot (once at session start; reused
        # on reload) and merge the per-run remainder (Memory Block slot #2 +
        # capability guidance) so the prompt is Identity -> Memory -> capabilities.
        set_temporary_run(temporary)
        # Computer Use run state (PRP-0189, UDR-0171 D1 H7 / D11): whether this request
        # came from a loopback peer, and the provider lane for the image-size clamp. A
        # fresh state per run also clears a previous turn's abort. Lanes that never
        # reach here (Teams, OpenAI-compatible API, Live, workflows) have no state, so
        # every computer_* call there answers origin_not_local.
        begin_computer_use_run(
            thread_id=thread_id,
            local_origin=local_origin,
            model=effective_model or "",
            provider=_provider_name(effective_model),
        )
        profile_snapshot = None
        memory_snapshot = None
        extra_instructions: str | None = None
        if temporary:
            # Opportunistic retention sweep when this temporary thread is new
            # (UDR-0052 D4). Fire-and-forget so the stream is never blocked.
            if not temporary_path(thread_id).exists():
                schedule_sweep()
        elif not harness_run:
            profile_snapshot = session_user_profile_snapshot(thread_id)
            # Agent Curated Memory (PRP-0100, CTR-0162, UDR-0079 D6). Capture the
            # per-session FROZEN <agent-memory> snapshot (once at session start;
            # reused on reload; None when disabled or the memory is empty) and inject
            # it at slot #2b, after the User Profile.
            memory_snapshot = session_agent_memory_snapshot(thread_id)
        # A harness run never receives the Identity / Memory / capability-guidance
        # instructions: the harness OWNS its prompt assembly (UDR-0119 D2), and its
        # own file memory + skills providers fill the equivalent roles.
        if not harness_run:
            extra_instructions = agent_registry.run_instructions(
                effective_model,
                user_profile_block=profile_snapshot,
                agent_memory_block=memory_snapshot,
                temporary=temporary,
            )
        # OpenUI visual answers (CTR-0302, PRP-0291, UDR-0271 D5): the guide goes to Prompt lane runs of the SPA
        # only, after the remainder. Never to a harness run (it owns its prompt; its YAML decides) or a Temporary
        # Chat run (Identity only, UDR-0052 D6). run_instructions() is untouched, so the lanes that share it
        # (/v1/responses, Teams, Live) never see it.
        if not harness_run and not temporary and settings.openui_enabled:
            # PRP-0294 (UDR-0274 D2, D3): the Query variant and its tool list when this agent has Query tools
            # for this person; the base guide otherwise.
            openui_guide = openui_guidance(openui_query_tools(openui_agent_tools(agent), role=role))
            if openui_guide:
                extra_instructions = f"{extra_instructions}\n\n{openui_guide}" if extra_instructions else openui_guide
        if extra_instructions:
            run_options["instructions"] = extra_instructions

        # Observe the assembled system prompt -- the Identity (slot #1), the User
        # Profile (slot #2a), the Agent Memory (slot #2b, PRP-0100/CTR-0162), and the
        # capability guidance. The effective prompt is the baked Identity plus the
        # per-run remainder (MAF concatenates run instructions after the baked
        # Identity). Logs carry METADATA ONLY (sizes / injection flags); the full
        # prompt CONTENT is written to a per-run file under PROMPT_DUMP_DIR when
        # PROMPT_DUMP_ENABLED (default off), so it is inspectable without flooding logs.
        # A harness run's system prompt is MAF-assembled inside the agent (UDR-0119
        # D2), so the Identity-based observability below reports the ChatWalaʻau-
        # injected remainder only (empty for harness; the dump is skipped too).
        _identity_text = "" if harness_run else load_identity()
        _effective_system_prompt = (
            _identity_text if not extra_instructions else f"{_identity_text}\n\n{extra_instructions}"
        )
        logger.info(
            "System prompt assembled: thread=%s model=%s first_turn=%s temporary=%s "
            "user_profile=%s agent_memory=%s (chars=%d)",
            thread_id,
            effective_model,
            is_first_turn,
            temporary,
            profile_snapshot is not None,
            memory_snapshot is not None,
            len(_effective_system_prompt),
        )
        if settings.prompt_dump_enabled and not harness_run:
            # The SPA sends only the NEW message; prior turns live in the session
            # store and are injected by FileHistoryProvider. To make the dump show
            # the FULL flowing prompt (past history + the new message), read the
            # persisted history and prepend it. First turn ("session start") is
            # judged by whether any prior assistant turn exists; only then is the
            # (frozen) system prompt written -- later turns dump the flowing
            # conversation only, since the system prompt is unchanged.
            _history_msgs: list[dict[str, Any]] = []
            if not temporary:
                from app.session.storage import read_session_json

                try:
                    _sess = read_session_json(thread_id)
                except (OSError, ValueError):
                    _sess = None
                if isinstance(_sess, dict):
                    _raw = _sess.get("messages")
                    if isinstance(_raw, list):
                        _history_msgs = _raw
            _dump_first_turn = not any(isinstance(m, dict) and m.get("role") == "assistant" for m in _history_msgs)
            _flowing = [*_history_msgs, *request_body.messages]
            # Tool surface (PRP-0119, CTR-0009 v18, UDR-0102). Read from the BUILT
            # agent -- the object about to run -- not from the authoring inventory
            # (CTR-0178), so a configuration-vs-build divergence is visible rather
            # than restated (UDR-0102 D1). Read-only and best-effort: returns None on
            # any failure and the dump proceeds without the section.
            from app.agent.tool_surface import describe_tool_surface

            _tool_surface = await describe_tool_surface(agent, spec=spec, model=effective_model)
            _dump_path = dump_prompt(
                thread_id=thread_id,
                run_id=run_id,
                model=effective_model,
                system_prompt=_effective_system_prompt,
                messages=_flowing,
                include_system_prompt=_dump_first_turn,
                tool_surface=_tool_surface,
                meta={
                    "first_turn": _dump_first_turn,
                    "temporary": temporary,
                    "user_profile_injected": profile_snapshot is not None,
                    "agent_memory_injected": memory_snapshot is not None,
                    "history_messages": len(_history_msgs),
                    "new_messages": len(request_body.messages),
                },
            )
            if _dump_path is not None:
                logger.info(
                    "Prompt dump written: %s (first_turn=%s, system_prompt_chars=%d, "
                    "history_messages=%d, new_messages=%d, tool_surface=%s)",
                    _dump_path,
                    _dump_first_turn,
                    len(_effective_system_prompt),
                    len(_history_msgs),
                    len(request_body.messages),
                    (
                        f"{_tool_surface.digest} {_tool_surface.counts()}"
                        if _tool_surface is not None
                        else "unavailable"
                    ),
                )

        # Set thread_id for image generation tools (CTR-0050, PRP-0027)
        _image_gen_thread_id.set(thread_id)

        # ONE run per turn (PRP-0179, UDR-0161 D2). No tool is approval-gated, so
        # there is no outer re-run loop: the turn is bounded by the framework's own
        # caps (function-invocation max_iterations; the harness loop cap on a harness
        # run, UDR-0161 D8). A residual approval request is a named defect (D3).
        unexpected_approval_tool: str | None = None
        logger.info(
            "AG-UI run start: thread=%s model=%s harness=%s input_msgs=%d",
            thread_id,
            effective_model or "<default>",
            _harness_id or "-",
            len(messages),
        )
        # PRP-0148 Section 4.3: did this turn START polluted? A harness conversation
        # keeps its history in a cached MAF session the operator cannot see, and an
        # aborted earlier run can leave orphaned tool calls in it (RES-0003 F3). An
        # operator reporting "it failed again" can now say whether the agent began the
        # turn already carrying debris, instead of that only being deducible from the
        # request dump after the fact.
        if harness_run:
            from app.agent.harness import history_debug as _history_debug

            _history_debug.log_run_start(
                thread_id=thread_id,
                harness_id=str(_harness_id or "-"),
                session=session,
                cached=True,
            )
            harness_tracker = _build_harness_tracker(agent, session, _harness_id, run_id, thread_id)
            if harness_tracker is not None:
                progress_value = await harness_tracker.snapshot(at_start=True)
                if progress_value is not None:
                    yield encoder.encode(
                        CustomEvent(type=EventType.CUSTOM, name=HARNESS_PROGRESS_EVENT, value=progress_value)
                    )
        # Structured output marker (PRP-0082, CTR-0009 v14, UDR-0058 D5). Tell the
        # SPA early that this turn is structured so it renders the answer as a JSON
        # code block. Additive CUSTOM event; no new SSE event TYPE.
        if structured_active:
            so_support = providers.structured_output_support(effective_model)
            yield encoder.encode(
                CustomEvent(
                    type=EventType.CUSTOM,
                    name="structured_output",
                    value={
                        "enabled": True,
                        "mode": output_format,
                        "strategy": "native" if so_support.get("native") else so_support.get("fallback", "none"),
                        "schema_present": output_schema is not None,
                    },
                )
            )
        # PRP-0260 (UDR-0241 D3): at most two attempts. The second runs only after a refused
        # Prompt-agent attempt that used the hosted web search and read-only tools, with the
        # hosted tool withheld and one extra instruction.
        while True:
            attempt_hosted = 0
            attempt_tools: list[str] = []
            hosted_started: dict[str, bool] = {}
            hosted_ended: set[str] = set()
            cut = _StreamCut()
            async for update in _stop_on_stream_cut(
                _resilient_run(agent, messages, session, run_options, stats=run_stats), cut
            ):
                # v0.77.1: a transient upstream 5xx before any output triggers an
                # automatic retry. The helper yields a _RetryNotice so we can tell
                # the SPA a retry is happening (the run continues; no RUN_ERROR).
                if isinstance(update, _RetryNotice):
                    # A retry is a fresh run: its usage starts a new segment (UDR-0212 D3.3).
                    usage_fold.new_segment()
                    yield encoder.encode(
                        CustomEvent(
                            type=EventType.CUSTOM,
                            name="run_retry",
                            value={
                                "attempt": update.attempt,
                                "max_attempts": update.max_attempts,
                                "delay_ms": update.delay_ms,
                                "reason": "transient_upstream_error",
                            },
                        )
                    )
                    continue

                # UDR-0163 D3: a message MAF's loop injected between iterations ("Progress
                # so far: ...", "Continue working on the task ...") is NOT answer text. It
                # ends the open text message -- the next iteration starts a new paragraph --
                # and becomes a harness_progress event. The model's history keeps it.
                if harness_tracker is not None and harness_tracker.observe(update):
                    # MAF 1.28 keeps one usage cumulative per run: a nudge only ends a
                    # model call (UDR-0269 D2; a new segment double-counted, PRP-0289 M3).
                    usage_fold.call_boundary()
                    text_fold.reset()
                    if msg_id is not None:
                        yield encoder.encode(TextMessageEndEvent(type=EventType.TEXT_MESSAGE_END, message_id=msg_id))
                        msg_id = None
                    progress_value = await harness_tracker.snapshot()
                    if progress_value is not None:
                        yield encoder.encode(
                            CustomEvent(type=EventType.CUSTOM, name=HARNESS_PROGRESS_EVENT, value=progress_value)
                        )
                    continue

                contents = getattr(update, "contents", None) or []
                for content in contents:
                    content_type = getattr(content, "type", None)

                    if content_type == "text_reasoning":
                        # UDR-0212 D3.1: a `replace` re-send of the summary emits only
                        # what was not streamed yet (usually nothing).
                        if reasoning_msg_id is None:
                            reasoning_fold.reset()
                        text = reasoning_fold.feed(
                            getattr(content, "text", None), merge_mode(content), part=stream_part(content)
                        )
                        if not text:
                            continue
                        if reasoning_msg_id is None:
                            reasoning_msg_id = _generate_id()
                            yield encoder.encode(
                                ReasoningMessageStartEvent(
                                    type=EventType.REASONING_MESSAGE_START,
                                    message_id=reasoning_msg_id,
                                    role=_REASONING_MESSAGE_ROLE,
                                )
                            )
                        yield encoder.encode(
                            ReasoningMessageContentEvent(
                                type=EventType.REASONING_MESSAGE_CONTENT,
                                message_id=reasoning_msg_id,
                                delta=text,
                            )
                        )

                    elif content_type == "text":
                        text = getattr(content, "text", None)
                        if not text:
                            # MAF delivers url_citation annotations as a text content with
                            # an EMPTY text. Stage 1 does not consume them (UDR-0160 D5);
                            # it only records that they arrived.
                            if getattr(content, "annotations", None):
                                annotations_seen = True
                            continue
                        # PRP-0237 (UDR-0220 D2): the model's refusal part is NOT answer text. It
                        # folds in its own run (D1) and reaches the SPA once, after the run, as
                        # the model_refusal event -- never as TEXT_MESSAGE_CONTENT, so it is not
                        # shown, saved or replayed as if the model had answered with it.
                        if is_refusal(content):
                            text_fold.feed(text, merge_mode(content), refusal=True, part=stream_part(content))
                            continue
                        # UDR-0212 D3.1: fold BEFORE the sanitizer, whose state must only
                        # ever see each character once. A new message starts a new run.
                        if msg_id is None:
                            text_fold.reset()
                        text = text_fold.feed(text, merge_mode(content), part=stream_part(content))
                        if not text:
                            continue
                        # UDR-0160 D1/D2: the markup never leaves the backend, so the SPA,
                        # the session file, the search index, the export and the title /
                        # memory tasks are all clean without touching their own code.
                        text, _stripped = text_sanitizer.feed(text)
                        if not text:
                            continue
                        # Accumulate visible assistant text for Auto Session
                        # Title (PRP-0077, CTR-0109).
                        assistant_text_parts.append(text)
                        if msg_id is None:
                            final_text_parts.clear()
                        final_text_parts.append(text)
                        # Close any open reasoning block before text
                        if reasoning_msg_id is not None:
                            yield encoder.encode(
                                ReasoningMessageEndEvent(
                                    type=EventType.REASONING_MESSAGE_END,
                                    message_id=reasoning_msg_id,
                                )
                            )
                            reasoning_msg_id = None
                        if msg_id is None:
                            msg_id = _generate_id()
                            yield encoder.encode(
                                TextMessageStartEvent(
                                    type=EventType.TEXT_MESSAGE_START,
                                    message_id=msg_id,
                                    role="assistant",
                                )
                            )
                        yield encoder.encode(
                            TextMessageContentEvent(
                                type=EventType.TEXT_MESSAGE_CONTENT,
                                message_id=msg_id,
                                delta=text,
                            )
                        )

                    elif content_type == "function_call":
                        # A tool call ends the text run: the next call's text is a new run
                        # for the `replace` comparison (UDR-0212 D3.1), even inside one
                        # AG-UI message.
                        text_fold.reset()
                        # Close reasoning block before tool call
                        if reasoning_msg_id is not None:
                            yield encoder.encode(
                                ReasoningMessageEndEvent(
                                    type=EventType.REASONING_MESSAGE_END,
                                    message_id=reasoning_msg_id,
                                )
                            )
                            reasoning_msg_id = None

                        tc_id = getattr(content, "call_id", None) or _generate_id()
                        tc_name = getattr(content, "name", None)
                        if harness_tracker is not None and tc_name:
                            harness_tool_names[tc_id] = tc_name
                        if tc_name and tc_id != tool_call_id:
                            # PRP-0260 (UDR-0241 D3): what this attempt called, for the fallback
                            # gate. A hosted call (Anthropic's server web_search) is not local.
                            if getattr(content, "hosted", False) or getattr(content, "informational_only", False):
                                if tc_name == HOSTED_WEB_SEARCH_TOOL:
                                    attempt_hosted += 1
                            else:
                                attempt_tools.append(tc_name)
                            tool_call_id = tc_id
                            tc_name_current = tc_name
                            yield encoder.encode(
                                ToolCallStartEvent(
                                    type=EventType.TOOL_CALL_START,
                                    tool_call_id=tc_id,
                                    tool_call_name=tc_name,
                                    parent_message_id=msg_id,
                                )
                            )
                        # UDR-0212 D3.2: the full-argument `replace` the OpenAI connector
                        # sends after the deltas adds nothing to the card.
                        delta = argument_fold.feed(tc_id, getattr(content, "arguments", None), merge_mode(content))
                        if delta:
                            yield encoder.encode(
                                ToolCallArgsEvent(
                                    type=EventType.TOOL_CALL_ARGS,
                                    tool_call_id=tc_id,
                                    delta=delta,
                                )
                            )

                    elif (
                        content_type in ("search_tool_call", "search_tool_result")
                        and getattr(content, "tool_name", None) == HOSTED_WEB_SEARCH_TOOL
                    ):
                        # PRP-0260 (UDR-0241 D1): the provider's own web search is never
                        # invisible. One tool call per search, display only (nothing is added
                        # to the model's history), and one log line without query text.
                        if reasoning_msg_id is not None:
                            yield encoder.encode(
                                ReasoningMessageEndEvent(
                                    type=EventType.REASONING_MESSAGE_END,
                                    message_id=reasoning_msg_id,
                                )
                            )
                            reasoning_msg_id = None
                        hs_id = getattr(content, "call_id", None) or _generate_id()
                        payload = (
                            getattr(content, "arguments", None)
                            if content_type == "search_tool_call"
                            else getattr(content, "result", None)
                        )
                        action = search_action(payload)
                        if hs_id not in hosted_started:
                            hosted_started[hs_id] = False
                            attempt_hosted += 1
                            yield encoder.encode(
                                ToolCallStartEvent(
                                    type=EventType.TOOL_CALL_START,
                                    tool_call_id=hs_id,
                                    tool_call_name=HOSTED_WEB_SEARCH_TOOL,
                                    parent_message_id=msg_id,
                                )
                            )
                        if action and not hosted_started[hs_id]:
                            hosted_started[hs_id] = True
                            yield encoder.encode(
                                ToolCallArgsEvent(
                                    type=EventType.TOOL_CALL_ARGS,
                                    tool_call_id=hs_id,
                                    delta=json.dumps(action, ensure_ascii=False, default=str),
                                )
                            )
                        if content_type == "search_tool_result" and hs_id not in hosted_ended:
                            hosted_ended.add(hs_id)
                            status = str(getattr(content, "status", None) or "completed")
                            kind, n_queries, host = search_log_fields(payload)
                            logger.info(
                                "Hosted web search: thread=%s run=%s model=%s action=%s queries=%d host=%s "
                                "status=%s (UDR-0241 D1)",
                                thread_id,
                                run_id,
                                effective_model,
                                kind,
                                n_queries,
                                host,
                                status,
                            )
                            yield encoder.encode(ToolCallEndEvent(type=EventType.TOOL_CALL_END, tool_call_id=hs_id))
                            yield encoder.encode(
                                ToolCallResultEvent(
                                    type=EventType.TOOL_CALL_RESULT,
                                    message_id=_generate_id(),
                                    tool_call_id=hs_id,
                                    content=json.dumps({"status": status}),
                                    role="tool",
                                )
                            )
                            # Like a tool result: the text after the search is a new message
                            # and a new run for the `replace` comparison (UDR-0212 D3.1).
                            text_fold.reset()
                            if msg_id is not None:
                                yield encoder.encode(
                                    TextMessageEndEvent(type=EventType.TEXT_MESSAGE_END, message_id=msg_id)
                                )
                                msg_id = None

                    elif content_type == "shell_tool_call":
                        # UDR-0164 D5 (PRP-0182): since MAF 1.19.0 (#8294) the OpenAI
                        # connector keeps a Responses `shell_call` LOCAL only when the item
                        # says environment.type == "local"; anything else arrives here as a
                        # HOSTED shell call. ChatWalaʻau never executes a hosted call, but it
                        # must never be invisible either: render it as the harness shell's
                        # tool call ("Ran command") and say that it was not run locally.
                        if reasoning_msg_id is not None:
                            yield encoder.encode(
                                ReasoningMessageEndEvent(
                                    type=EventType.REASONING_MESSAGE_END,
                                    message_id=reasoning_msg_id,
                                )
                            )
                            reasoning_msg_id = None
                        tc_id = getattr(content, "call_id", None) or _generate_id()
                        commands = [c for c in (getattr(content, "commands", None) or []) if isinstance(c, str)]
                        logger.warning(
                            "Hosted shell call reached the AG-UI stream (call_id=%s, thread=%s); it is "
                            "NOT executed by ChatWalaʻau. A local harness shell call should arrive as "
                            "a function_call (UDR-0164 D5).",
                            tc_id,
                            thread_id,
                        )
                        if tc_id != tool_call_id:
                            tool_call_id = tc_id
                            tc_name_current = "run_shell"
                            yield encoder.encode(
                                ToolCallStartEvent(
                                    type=EventType.TOOL_CALL_START,
                                    tool_call_id=tc_id,
                                    tool_call_name="run_shell",
                                    parent_message_id=msg_id,
                                )
                            )
                            yield encoder.encode(
                                ToolCallArgsEvent(
                                    type=EventType.TOOL_CALL_ARGS,
                                    tool_call_id=tc_id,
                                    delta=json.dumps({"command": "\n".join(commands)}),
                                )
                            )

                    elif content_type == "shell_tool_result":
                        tc_id = getattr(content, "call_id", None)
                        if tc_id:
                            yield encoder.encode(ToolCallEndEvent(type=EventType.TOOL_CALL_END, tool_call_id=tc_id))
                            outputs = getattr(content, "outputs", None) or []
                            result_str = "\n".join(
                                part
                                for out in outputs
                                for part in (getattr(out, "stdout", None), getattr(out, "stderr", None))
                                if isinstance(part, str) and part
                            )
                            yield encoder.encode(
                                ToolCallResultEvent(
                                    type=EventType.TOOL_CALL_RESULT,
                                    message_id=_generate_id(),
                                    tool_call_id=tc_id,
                                    content=result_str,
                                    role="tool",
                                )
                            )

                    elif content_type == "function_approval_request":
                        # UDR-0161 D3: no tool is built approval-gated (D1), so a request
                        # reaching here is a construction defect -- an upstream default
                        # that changed, or a tool added with the framework default. It is
                        # NOT parked, auto-approved, denied or dropped: the turn ends with
                        # an error that names the tool.
                        fn_call = getattr(content, "function_call", None)
                        unexpected_approval_tool = getattr(fn_call, "name", "") or "<unknown>"
                        logger.error(
                            "Tool %r asked for approval (call_id=%s, thread=%s), but no tool is "
                            "approval-gated since PRP-0179; ending the turn (UDR-0161 D3).",
                            unexpected_approval_tool,
                            getattr(fn_call, "call_id", None),
                            thread_id,
                        )
                        break

                    elif content_type == "function_result":
                        # The model call that asked for this tool is over (UDR-0212 D3.4).
                        usage_fold.call_boundary()
                        text_fold.reset()
                        tc_id = getattr(content, "call_id", None)
                        if tc_id:
                            yield encoder.encode(
                                ToolCallEndEvent(
                                    type=EventType.TOOL_CALL_END,
                                    tool_call_id=tc_id,
                                )
                            )
                            raw_result = getattr(content, "result", "") or ""
                            result_str = raw_result if isinstance(raw_result, str) else json.dumps(raw_result)
                            yield encoder.encode(
                                ToolCallResultEvent(
                                    type=EventType.TOOL_CALL_RESULT,
                                    message_id=_generate_id(),
                                    tool_call_id=tc_id,
                                    content=result_str,
                                    role="tool",
                                )
                            )
                            # MCP Apps: check if this tool has UI resource (CTR-0067, PRP-0034)
                            from app.mcp_apps.manager import (
                                fetch_ui_resource,
                                get_ui_tool_metadata,
                                host_payload,
                                store_app_html,
                            )

                            ui_meta = get_ui_tool_metadata(tc_name_current)
                            if ui_meta:
                                try:
                                    # Find the MCP tool instance
                                    from app.mcp.lifecycle import _mcp_server_status, _mcp_tools

                                    mcp_tool = None
                                    for idx, status in enumerate(_mcp_server_status):
                                        if status["name"] == ui_meta.server_name and idx < len(_mcp_tools):
                                            mcp_tool = _mcp_tools[idx]
                                            break

                                    if mcp_tool:
                                        ui_resource = await fetch_ui_resource(
                                            mcp_tool, ui_meta.resource_uri, ui_meta.server_name
                                        )
                                        if ui_resource:
                                            ref_id = tc_id or _generate_id()
                                            html_filename = store_app_html(thread_id, ref_id, ui_resource.html)
                                            yield encoder.encode(
                                                CustomEvent(
                                                    type=EventType.CUSTOM,
                                                    name="mcp_app",
                                                    value={
                                                        "server_name": ui_meta.server_name,
                                                        "tool_name": ui_meta.tool_name,
                                                        "resource_uri": ui_meta.resource_uri,
                                                        "html_ref": f"/api/mcp-apps/html/{thread_id}/{html_filename}",
                                                        "csp": ui_resource.csp,
                                                        "permissions": ui_resource.permissions,
                                                        "call_id": ref_id,
                                                        # The full CallToolResult for the View
                                                        # (UDR-0019 D12); absent -> the SPA sends
                                                        # the text result instead.
                                                        "tool_result": host_payload(content),
                                                    },
                                                )
                                            )
                                except Exception:
                                    logger.warning("Failed to fetch MCP App UI for %s", tc_name_current, exc_info=True)

                            # A todo / mode tool changed the picture: send a fresh snapshot
                            # (CTR-0219, UDR-0163 D4).
                            if harness_tracker is not None and is_progress_tool(harness_tool_names.get(tc_id)):
                                progress_value = await harness_tracker.snapshot()
                                if progress_value is not None:
                                    yield encoder.encode(
                                        CustomEvent(
                                            type=EventType.CUSTOM, name=HARNESS_PROGRESS_EVENT, value=progress_value
                                        )
                                    )

                            tool_call_id = None
                            # Reset text message after tool result (allows new text block)
                            if msg_id is not None:
                                yield encoder.encode(
                                    TextMessageEndEvent(
                                        type=EventType.TEXT_MESSAGE_END,
                                        message_id=msg_id,
                                    )
                                )
                                msg_id = None

                    elif content_type == "usage":
                        usage_fold.observe(getattr(content, "usage_details", None), merge_mode(content))
                        turn_usage = usage_fold.turn
                        last_usage = usage_fold.last_call
                        model_calls = usage_fold.calls
                        usage_value = dict(last_usage or {})
                        # Two-axis accumulation (PRP-0157, UDR-0135 D1/D2), folded by
                        # CTR-0266 (PRP-0229, UDR-0212 D3.3-D3.5): the billing axis is
                        # the turn total (segment totals summed, `replace` setting a
                        # segment's cumulative), the context axis -- and every base key
                        # of this event -- is the LAST model call, and `model_calls`
                        # counts calls, not usage contents. Equal to what
                        # `AgentResponse.from_updates` reports for one segment, without
                        # the finalizer's stream-draining behaviour.
                        # PRP-0144 / UDR-0125 D5: attribute usage to the offering
                        # that actually SERVED the turn. `effective_model` resolves to
                        # the harness run-target's bound offering for a harness run and
                        # to the active Prompt agent's model otherwise -- since PRP-0184
                        # there is no other candidate, because the model is the
                        # run-target's (UDR-0166 D1).
                        model_name = effective_model
                        # Catalog context window (CTR-0069, PRP-0113): an offering's
                        # declared context_window wins, else DEFAULT_CONTEXT_WINDOW.
                        usage_value["max_context_tokens"] = providers.get_max_context_tokens(model_name)
                        usage_value["model"] = model_name
                        # The turn's generation options (PRP-0071 / PRP-0081,
                        # CTR-0030), sourced since PRP-0184 from the RUN-TARGET's
                        # resolved selection rather than from the request
                        # (UDR-0166 D13). The effort keeps its back-compat field
                        # name `reasoning`; effort is the only advertised option
                        # now, so no extra key appears. Emitted for every provider
                        # so the SPA can label and persist it next to
                        # the model name. None = the model advertises no effort
                        # axis (a `family: bare` offering, UDR-0166 D3, or a harness
                        # run, whose effort the CTR-0192 policy summary reports);
                        # omit the key rather than echo null.
                        if resolved_reasoning is not None:
                            usage_value["reasoning"] = resolved_reasoning
                        usage_value.update({k: v for k, v in resolved_options.items() if k != "effort"})
                        # Structured output status (PRP-0082, CTR-0009 v14, UDR-0058
                        # D4/D9). Soft, non-blocking: parse the accumulated answer and
                        # surface a status; never reject / regenerate. Persisted by the
                        # SPA inside the usage object so the structured flag survives
                        # reload.
                        if structured_active:
                            usage_value["structured"] = True
                            usage_value["output_status"] = soft_validate("".join(assistant_text_parts))
                        # Provider-agnostic prompt-cache metrics (PRP-0080,
                        # CTR-0009 / FEAT-0038 / UDR-0056 D6). Normalize the
                        # provider-specific cache token keys to a stable
                        # cache_read_input_tokens / cache_write_input_tokens pair
                        # so the SPA / operator can see the savings regardless of
                        # provider. Anthropic reports anthropic.cache_read /
                        # cache_creation; OpenAI reports a *cached_tokens detail.
                        # Additive: absent when the provider reports no cache use.
                        cache_read = usage_value.get("anthropic.cache_read_input_tokens")
                        cache_write = usage_value.get("anthropic.cache_creation_input_tokens")
                        if cache_read is None:
                            cache_read = next(
                                (
                                    v
                                    for k, v in usage_value.items()
                                    if isinstance(k, str) and k.endswith("cached_tokens")
                                ),
                                None,
                            )
                        if cache_read is not None:
                            usage_value["cache_read_input_tokens"] = cache_read
                        if cache_write is not None:
                            usage_value["cache_write_input_tokens"] = cache_write
                        # Two-axis publication (PRP-0157, UDR-0135 D3/D4/D6/D7).
                        # ADDITIVE: every key above keeps the meaning it has always
                        # had -- the most recent model call -- because sessions
                        # persisted since v0.18.0 store them under that meaning and
                        # a stored key cannot be re-measured. `context_base_tokens`
                        # is the context axis, normalized here because the
                        # correction depends on the provider's reporting convention
                        # (CTR-0102), which does not belong in a React component.
                        # `turn` is the billing axis. Both are omitted when nothing
                        # was measured; zero never stands in for unknown.
                        # PRP-0260 (UDR-0241 D4): saved with the turn, so the note survives a reload.
                        if fallback_ran:
                            usage_value["web_search_fallback"] = True
                        # PRP-0268 (UDR-0249 D2): the note "started again" survives a reload.
                        if restart_ran:
                            usage_value["stream_restart"] = True
                        includes_cache_read = providers.input_tokens_include_cache_read(model_name)
                        base_tokens = context_base_tokens(last_usage, includes_cache_read=includes_cache_read)
                        if base_tokens is not None:
                            usage_value["context_base_tokens"] = base_tokens
                        turn_value = turn_summary(
                            turn_usage,
                            model_calls=model_calls,
                            includes_cache_read=includes_cache_read,
                        )
                        if turn_value is not None:
                            usage_value["turn"] = turn_value
                        yield encoder.encode(
                            CustomEvent(
                                type=EventType.CUSTOM,
                                name="usage",
                                value=usage_value,
                            )
                        )
                if unexpected_approval_tool is not None:
                    break

            last_attempt_hosted = attempt_hosted
            turn_hosted_searches += attempt_hosted
            turn_tools.extend(attempt_tools)
            if cut.exc is not None:
                # PRP-0268 (UDR-0249 D1): the provider cut the stream after output. Start the
                # turn again once when that is safe; otherwise the classifier reports it.
                blocked = _stream_restart_blocked(
                    enabled=bool(getattr(settings, "stream_interrupted_restart", True)),
                    harness_run=harness_run,
                    restart_ran=restart_ran,
                    tools=attempt_tools,
                )
                if blocked is not None:
                    logger.info(
                        "Stream interrupted: thread=%s run=%s; not started again: %s (UDR-0249 D1)",
                        thread_id,
                        run_id,
                        blocked,
                    )
                    raise cut.exc
                logger.warning(
                    "Stream interrupted: thread=%s run=%s model=%s attempt_seconds=%.1f updates=%d "
                    "hosted_searches=%d tools=%s; starting the turn again once (UDR-0249 D1)",
                    thread_id,
                    run_id,
                    effective_model,
                    run_stats.elapsed,
                    run_stats.updates,
                    attempt_hosted,
                    sorted(set(attempt_tools)),
                )
                # A call the cut left open ends here, so no card keeps spinning (D2).
                open_calls = [hs_id for hs_id in hosted_started if hs_id not in hosted_ended]
                if tool_call_id is not None:
                    open_calls.append(tool_call_id)
                for open_id in open_calls:
                    yield encoder.encode(ToolCallEndEvent(type=EventType.TOOL_CALL_END, tool_call_id=open_id))
                restart_event = CustomEvent(
                    type=EventType.CUSTOM,
                    name=STREAM_RESTART_EVENT,
                    value={
                        "run_id": run_id,
                        "reason": STREAM_INTERRUPTED_CODE,
                        "attempt_seconds": round(run_stats.elapsed, 1),
                        "attempt_updates": run_stats.updates,
                    },
                )
                restart_ran = True
            else:
                if unexpected_approval_tool is not None or fallback_ran or harness_run:
                    break
                if not (settings.web_search_refusal_fallback and attempt_hosted > 0):
                    break
                if not all(is_read_only_tool(name) for name in attempt_tools):
                    break
                attempt_refusal = text_fold.refusal or ((split_text_refusal("".join(final_text_parts)) or ("", ""))[1])
                if not attempt_refusal:
                    break
                logger.warning(
                    "Model refusal: thread=%s run=%s model=%s refusal_chars=%d answer_chars=%d "
                    "hosted_searches=%d tools=%s; falling back to an answer without web search (UDR-0241 D3)",
                    thread_id,
                    run_id,
                    effective_model,
                    len(attempt_refusal),
                    len("".join(assistant_text_parts)),
                    attempt_hosted,
                    sorted(set(attempt_tools)),
                )
                restart_event = CustomEvent(
                    type=EventType.CUSTOM,
                    name=WEB_SEARCH_FALLBACK_EVENT,
                    value={"run_id": run_id, "hosted_searches": attempt_hosted},
                )
                fallback_ran = True
                web_search_tokens.append(withhold_for_run(True))
                run_options = {
                    **run_options,
                    "instructions": "\n\n".join(
                        part for part in (run_options.get("instructions"), FALLBACK_INSTRUCTION) if part
                    ),
                }
            if reasoning_msg_id is not None:
                yield encoder.encode(
                    ReasoningMessageEndEvent(type=EventType.REASONING_MESSAGE_END, message_id=reasoning_msg_id)
                )
                reasoning_msg_id = None
            if msg_id is not None:
                yield encoder.encode(TextMessageEndEvent(type=EventType.TEXT_MESSAGE_END, message_id=msg_id))
                msg_id = None
            yield encoder.encode(restart_event)
            # The refused (UDR-0241 D3) or cut (UDR-0249 D2) attempt leaves nothing behind:
            # no answer text, no refusal, a new usage segment (UDR-0212 D3.3) and a fresh
            # session object (the history comes from the session file, which the attempt
            # never wrote).
            assistant_text_parts.clear()
            final_text_parts.clear()
            text_fold = TextFold("text")
            reasoning_fold = TextFold("reasoning", part_separator=REASONING_PART_SEPARATOR)
            argument_fold = ArgumentFold()
            text_sanitizer = TextSanitizer()
            tool_call_id = None
            usage_fold.new_segment()
            if not harness_run:
                session = AgentSession()
                session.metadata = {"ag_ui_thread_id": thread_id, "ag_ui_run_id": run_id}
            if cut.exc is not None:
                await asyncio.sleep(_STREAM_RESTART_DELAY_SEC)

        if unexpected_approval_tool is not None:
            run_error = True
            error_message = (
                f"Tool '{unexpected_approval_tool}' asked for approval, which this version no "
                "longer supports. This is a defect -- please report it."
            )

    except (OpenAINotFoundError, ChatClientException, TypeError) as exc:
        run_error = True
        error_message, known = _classify_run_error(exc, harness_run=harness_run)
        # PRP-0268 (UDR-0249 D4): the SPA offers Retry and does not save the turn.
        if _is_stream_interrupted_error(exc):
            run_error_code = STREAM_INTERRUPTED_CODE
        if known:
            logger.warning("AG-UI run error for thread %s: %s", thread_id, exc)
        else:
            logger.exception("AG-UI stream error")
        # The preceding "[wire]" line (app.agent.wire_trace) holds the request shape.
        wire_trace.logger.error(
            "[run failed] thread=%s error=%s attempt=%s elapsed=%.1fs updates=%d -- see the last [wire] line above",
            thread_id,
            type(exc).__name__,
            run_stats.attempt,
            run_stats.elapsed,
            run_stats.updates,
        )

    except Exception as exc:
        # A RAW provider error not wrapped in the typed exceptions above reaches
        # here; run it through the same classifier so billing / rate-limit /
        # transient causes still surface an actionable message instead of the
        # generic one. Anthropic errors take the typed branch since MAF 1.18.0
        # (#7855); this branch is retained for every provider or failure that is
        # not wrapped (UDR-0162 D4).
        run_error = True
        error_message, known = _classify_run_error(exc, harness_run=harness_run)
        if _is_stream_interrupted_error(exc):
            run_error_code = STREAM_INTERRUPTED_CODE
        if known:
            logger.warning("AG-UI run error for thread %s: %s", thread_id, exc)
        else:
            logger.exception("AG-UI stream error")
    finally:
        # Abort / client disconnect (UDR-0053 D17). On a user stop or a dropped
        # connection the stream is cancelled (CancelledError / GeneratorExit, a
        # BaseException not caught above), so the post-try finalization below --
        # including the title dispatch -- is skipped. Detect a propagating exception
        # here and reconcile the Auto Session Title spinner so it never animates
        # forever. Normal and caught-error completions leave no propagating
        # exception (the except consumed it) and are handled below, so this does not
        # double-dispatch. Sync dispatch only; never yields.
        if sys.exc_info()[0] is not None:
            _dispatch_title_clear()

        # Computer Use (PRP-0192, UDR-0174 D4): the run is over on EVERY exit, so the glow
        # around the window it controlled goes away. Fire-and-forget; never yields.
        end_computer_use_run()

        # PRP-0260 (UDR-0241 D3/D5): the per-run web search flag never outlives the run.
        for _token in reversed(web_search_tokens):
            release(_token)

        # Harness session snapshot (CTR-0279, PRP-0243, UDR-0224 D2): saved on EVERY exit
        # -- completed, failed or stopped -- so it mirrors the cached session and a
        # restart continues the conversation where it stood. Synchronous (no await
        # during GeneratorExit) and self-silencing; skipped when a truncate or delete
        # dropped the conversation during the turn.
        if _harness_ctx is not None:
            from app.agent.harness.runtime import save_if_current

            save_if_current(str(_harness_id), thread_id, _harness_ctx[1])

        # Token Usage Ledger (CTR-0200, PRP-0158, UDR-0136 D5/D6/D8). The turn is
        # recorded HERE, in the finally, because this is the only place that runs on
        # EVERY exit: normal completion, a classified error, and a user Stop or
        # dropped connection -- which cancels the generator and skips the post-try
        # block entirely. A billed turn must be recorded even when it did not finish
        # (D8), so the cancellation path is the one that matters most.
        #
        # The append is synchronous and self-silencing: an async generator may not
        # await during GeneratorExit, and statistics may never fail a turn (D6).
        _record_turn_usage(
            harness_run=harness_run,
            turn_usage=turn_usage,
            model_calls=model_calls,
            effective_model=effective_model,
            thread_id=thread_id,
            temporary=temporary,
            harness_id=_harness_id,
            outcome=("interrupted" if sys.exc_info()[0] is not None else ("error" if run_error else "completed")),
        )

    # Always finalize open blocks -- even after exceptions, so the frontend
    # can stop thinking indicators and display any error.
    if reasoning_msg_id is not None:
        yield encoder.encode(
            ReasoningMessageEndEvent(
                type=EventType.REASONING_MESSAGE_END,
                message_id=reasoning_msg_id,
            )
        )
    # Release anything the sanitiser held for a closer that never arrived (UDR-0160 D2).
    tail, _ = text_sanitizer.flush()
    if tail:
        assistant_text_parts.append(tail)
        if msg_id is None:
            final_text_parts.clear()
        final_text_parts.append(tail)
        if msg_id is None:
            msg_id = _generate_id()
            yield encoder.encode(
                TextMessageStartEvent(
                    type=EventType.TEXT_MESSAGE_START,
                    message_id=msg_id,
                    role="assistant",
                )
            )
        yield encoder.encode(
            TextMessageContentEvent(
                type=EventType.TEXT_MESSAGE_CONTENT,
                message_id=msg_id,
                delta=tail,
            )
        )
    if msg_id is not None:
        yield encoder.encode(
            TextMessageEndEvent(
                type=EventType.TEXT_MESSAGE_END,
                message_id=msg_id,
            )
        )

    # UDR-0160 D3: a removal is reported, never silent -- one additive CUSTOM event for
    # the SPA's note, and one log line carrying the same run_id so an operator who sees
    # the note can find the entry (and vice versa). Nothing is emitted for a clean turn.
    if text_sanitizer.removed:
        markers = text_sanitizer.removed[:CITATION_MARKER_REPORT_LIMIT]
        logger.warning(
            "Removed model-private citation markup: thread=%s run=%s model=%s count=%d "
            "markers=%s annotations_present=%s",
            thread_id,
            run_id,
            effective_model,
            len(text_sanitizer.removed),
            markers,
            annotations_seen,
        )
        yield encoder.encode(
            CustomEvent(
                type=EventType.CUSTOM,
                name="citation_markers_stripped",
                value={
                    "count": len(text_sanitizer.removed),
                    "markers": markers,
                    "annotations_present": annotations_seen,
                    "run_id": run_id,
                },
            )
        )

    # PRP-0237 (UDR-0220 D2/D3): a refusal is reported, never silent and never answer
    # text -- one additive CUSTOM event for the SPA's notice, and one log line with the
    # same run_id. Lengths only: the refusal can quote the request.
    # PRP-0255 (UDR-0236 D6): a final message that is nothing but the refusal
    # template is the same refusal written as text. It was already streamed, so the
    # event tells the SPA to take it back out; it leaves the title / memory text here.
    # A refusal part wins: a turn sends at most one model_refusal.
    # PRP-0260 (UDR-0241 D2): the sentence also counts at the END of the final message,
    # after a preamble. Only the sentence leaves the title / memory text; the preamble stays.
    refusal_text, refusal_source = text_fold.refusal, "part"
    if not refusal_text and not run_error:
        final_joined = "".join(final_text_parts)
        split = split_text_refusal(final_joined)
        if split is not None:
            preamble, sentence = split
            cut = len(final_joined) - len(preamble)
            answer_joined = "".join(assistant_text_parts)
            kept = answer_joined[: max(0, len(answer_joined) - cut)]
            assistant_text_parts[:] = [kept] if kept else []
            refusal_text, refusal_source = sentence, "text"
    if refusal_text:
        logger.warning(
            "Model refusal: thread=%s run=%s model=%s source=%s refusal_chars=%d answer_chars=%d "
            "hosted_searches=%d tools=%s fallback=%s; sent as model_refusal, not as answer text "
            "(UDR-0220 D2, UDR-0236 D6, UDR-0241 D1)",
            thread_id,
            run_id,
            effective_model,
            refusal_source,
            len(refusal_text),
            len("".join(assistant_text_parts)),
            turn_hosted_searches,
            sorted(set(turn_tools)),
            fallback_ran,
        )
        yield encoder.encode(
            CustomEvent(
                type=EventType.CUSTOM,
                name=MODEL_REFUSAL_EVENT,
                # PRP-0260 (UDR-0241 D5): web_search tells the SPA to offer Retry without
                # web search -- true only when the refused attempt searched (a fallback
                # attempt never does, so a refused fallback offers plain Retry).
                value={
                    "text": refusal_text,
                    "run_id": run_id,
                    "source": refusal_source,
                    "web_search": last_attempt_hosted > 0,
                },
            )
        )

    # End-of-turn harness progress (CTR-0219, UDR-0163 D4/D5): the value the SPA
    # persists with the message as usage.harness_run. Sent before RUN_ERROR so an
    # errored turn still records where it stopped.
    if harness_tracker is not None:
        try:
            progress_value = await harness_tracker.final(error=run_error)
        except Exception:
            logger.warning("Harness progress: end-of-turn snapshot failed", exc_info=True)
            progress_value = None
        if progress_value is not None:
            yield encoder.encode(CustomEvent(type=EventType.CUSTOM, name=HARNESS_PROGRESS_EVENT, value=progress_value))

    if run_error:
        logger.warning("AG-UI run finished with error: thread=%s message=%s", thread_id, error_message)
        yield encoder.encode(
            RunErrorEvent(
                type=EventType.RUN_ERROR,
                message=error_message,
                code=run_error_code,
            )
        )
        # The generation task will not run on an errored turn, so clear the
        # auto_title_pending spinner instead (UDR-0053 D17).
        _dispatch_title_clear()
    else:
        logger.info("AG-UI run finished normally: thread=%s", thread_id)
        # Auto Session Title (PRP-0077, CTR-0109, UDR-0053). On the FIRST
        # completed assistant turn of a NON-temporary session, dispatch a
        # background task (CTR-0108) to summarize the opening exchange into a
        # concise title. Fire-and-forget and error-isolated: it never blocks or
        # fails the turn. Gated by SESSION_TITLE_MODE=llm; the default "truncate"
        # dispatches nothing (byte-for-byte pre-PRP-0077 behavior). The SSE
        # grammar is unchanged -- no event is emitted for the title.
        # PRP-0283 (UDR-0263 D6): a side question stays out of the title and the user memory.
        out_of_context = _excluded_from_context(request_body)
        if settings.session_title_mode == "llm" and not temporary and is_first_turn and not out_of_context:
            assistant_text = "".join(assistant_text_parts).strip()
            user_text = _first_user_text(request_body.messages)
            if user_text and assistant_text:
                from app.background import dispatch as _dispatch_background

                _dispatch_background(
                    "session-title",
                    dedup_key=thread_id,
                    ctx={
                        "thread_id": thread_id,
                        "user_text": user_text,
                        "assistant_text": assistant_text,
                        "model": effective_model,
                    },
                )
                title_dispatched = True
        # First turn completed but produced no text to summarize (e.g. a tool-only
        # turn): the generation task was not dispatched, so clear the pending
        # spinner instead (UDR-0053 D17). No-op on later turns / non-llm mode.
        if not title_dispatched:
            _dispatch_title_clear()
        # User Memory Background Extraction (PRP-0079, CTR-0117, UDR-0051 Phase 2,
        # resolving D5). On EVERY completed turn of a NON-temporary session, when
        # enabled, dispatch the extraction task (CTR-0108). The cadence cursor
        # inside the task throttles the actual LLM pass; below the threshold it is
        # a cheap no-op. Fire-and-forget and error-isolated, like the title task.
        # Default OFF (USER_MEMORY_EXTRACTION=false) dispatches nothing --
        # byte-for-byte Phase 1 behavior.
        if settings.user_profile_enabled and settings.user_memory_extraction and not temporary and not out_of_context:
            from app.background import dispatch as _dispatch_background

            _dispatch_background(
                "user-memory-extract",
                dedup_key=thread_id,
                ctx={
                    "thread_id": thread_id,
                    "messages": request_body.messages,
                    "assistant_text": "".join(assistant_text_parts).strip(),
                    "model": effective_model,
                },
            )
    yield encoder.encode(
        RunFinishedEvent(
            type=EventType.RUN_FINISHED,
            run_id=run_id,
            thread_id=thread_id,
        )
    )


def _visual_answers_on(harness_id: Any) -> bool:
    """True when this run's lane shows visual answers (PRP-0299, UDR-0279 D2): the harness YAML's openUI.enabled for
    a harness run, the App Setting openui_enabled otherwise."""
    if not harness_id:
        return bool(getattr(settings, "openui_enabled", False))
    try:
        from app.agent.harness.loader import resolve_spec

        return bool(resolve_spec(str(harness_id)).openui_enabled)
    except Exception:
        return False


def _excluded_from_context(request_body: AGUIRequest) -> bool:
    """True for a run sent as a side question: ``state.exclude_from_context`` (CTR-0009 v32, UDR-0263 D5)."""
    return (request_body.state or {}).get("exclude_from_context") is True


def _stream_lane(request_body: AGUIRequest) -> str:
    """The lane a request runs on, for the dropped-stream log line (UDR-0214 D2)."""
    state = request_body.state or {}
    if state.get("workflow_id"):
        return "workflow"
    if state.get("harness_id"):
        return "harness"
    return "prompt"


async def _log_dropped_stream(
    source: AsyncIterable[Any],
    *,
    thread_id: str,
    run_id: str,
    lane: str,
) -> AsyncGenerator[Any, None]:
    """Pass ``source`` through; log ONE line when the client closes it early (UDR-0214 D2).

    A dropped stream used to leave no trace: Starlette cancels the response on a disconnect,
    the run's ``finally`` records usage as ``interrupted`` and logs nothing. This wrapper is
    the one place that knows when the last real event left and how many keep-alives followed
    -- the two numbers that tell a front end's idle cut (long ``silent_for``, no keep-alives)
    from a Stop, a reload or a network change. The server cannot tell those apart, so the
    line says only that the client closed the stream. Ids, lane and timings only: never
    message text, prompts or tool data. Logged synchronously, so it also runs on
    ``GeneratorExit``.
    """
    from app.agui.keepalive import KEEPALIVE_COMMENT

    started = time.monotonic()
    last_event = started
    keepalives = 0
    try:
        async for chunk in source:
            if chunk == KEEPALIVE_COMMENT:
                keepalives += 1
            else:
                last_event = time.monotonic()
            yield chunk
    except (asyncio.CancelledError, GeneratorExit):
        now = time.monotonic()
        logger.warning(
            "AG-UI stream closed by the client before the run ended: "
            "thread=%s run=%s lane=%s elapsed=%.1fs silent_for=%.1fs keepalives=%d",
            thread_id,
            run_id,
            lane,
            now - started,
            now - last_event,
            keepalives,
        )
        raise


def register_agui_endpoints(app: FastAPI, *, agent_registry: AgentRegistry) -> None:
    """Register custom AG-UI endpoint with reasoning support (CTR-0009).

    Replaces add_agent_framework_fastapi_endpoint() to handle text_reasoning
    content that the upstream library skips. CORS is handled at app level.
    AgentRegistry is created by agent_factory (CTR-0070).
    """

    @app.post("/ag-ui/", tags=["AG-UI"])
    async def agui_endpoint(request_body: AGUIRequest, request: Request, identity: Identity = Depends(verify_api_key)):
        # H7 (PRP-0189, UDR-0171 D1): the one place the caller's address is known.
        local_origin = is_client_loopback(request.client.host if request.client else None)
        # PRP-0231 / UDR-0214 D1: the WHOLE response keeps itself alive -- every lane sends
        # an SSE comment after each silent 15 s, so a turn busy on a slow tool or a long
        # reasoning pass outlives the production front ends' ~4-minute idle cut (UDR-0177
        # D2-D4 unchanged). D2: a stream the client closes early is logged once.
        from app.agui.keepalive import with_keepalive

        # PRP-0277 (UDR-0257 D2): the role of a signed-in person; None for keys and the same machine.
        role = identity.role if identity.source == "session" else None
        stream = with_keepalive(
            _stream_with_reasoning(agent_registry, request_body, local_origin=local_origin, role=role)
        )
        return StreamingResponse(
            _log_dropped_stream(
                stream,
                thread_id=request_body.thread_id or "-",
                run_id=request_body.run_id or "-",
                lane=_stream_lane(request_body),
            ),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    logger.info("AG-UI endpoint registered at /ag-ui/ (reasoning + session management)")
