"""File-based session history provider (CTR-0014).

Extends MAF's HistoryProvider to persist conversation history
as JSON files in the .sessions/ directory. Each session is keyed
by the AG-UI thread_id (accessed via session.metadata["ag_ui_thread_id"]).
"""

from collections.abc import Sequence
import contextvars
import logging
from pathlib import Path
from typing import Any

from agent_framework import (
    AgentSession,
    Content,
    HistoryProvider,
    Message,
    SessionContext,
    SupportsAgentRun,
)

from app.core.config import settings
from app.session import context_turns

logger = logging.getLogger(__name__)


def _current_message_type_id() -> str:
    """The serialization type id MAF's ``Message`` currently round-trips with.

    DERIVED from the installed framework, never hardcoded. MAF renamed it from
    ``chat_message`` to ``message`` between 1.10 and 1.13 (PRP-0126 field defect),
    and a literal in our writers meant every message we persisted was rejected by
    ``Message.from_dict()`` on the NEXT turn -- the first message of a chat saved
    fine and the second one failed, because only the second one replays history.

    Deriving it means the next rename costs nothing on the write side; the read
    side is covered by ``LEGACY_MESSAGE_TYPE_IDS`` below.
    """
    try:
        return str(Message(role="user", contents=[Content.from_text("")]).to_dict()["type"])
    except Exception:  # pragma: no cover - upstream shape change
        logger.warning("Could not derive the MAF Message type id; falling back to 'message'.")
        return "message"


MESSAGE_TYPE_ID = _current_message_type_id()

# Type ids written by EARLIER ChatWalaʻau releases. Sessions on disk outlive the
# framework version that wrote them, so every one of these must keep loading.
# `chat_message` is what v0.119.0 and earlier wrote (MAF <= 1.10).
LEGACY_MESSAGE_TYPE_IDS = frozenset({"chat_message"})

# PRP-0279 (UDR-0259 D3): a run that replaces one turn of the chat reads only the history BEFORE that turn's
# question. Set by the AG-UI endpoint for its run (like the run role of UDR-0257); None reads the whole chat.
_replace_turn_question: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "chatwalaau_replace_turn_question", default=None
)


def begin_replace_turn(question_id: str | None) -> None:
    """Record that this run replaces the turn of ``question_id`` (None: an ordinary run)."""
    _replace_turn_question.set(question_id)


def history_before(raw_messages: list[dict[str, Any]], question_id: str | None) -> list[dict[str, Any]]:
    """The stored messages before the question ``question_id`` (all of them for None or an unknown id)."""
    if not question_id:
        return raw_messages
    for position, message in enumerate(raw_messages):
        if isinstance(message, dict) and message.get("role") == "user" and message.get("message_id") == question_id:
            return raw_messages[:position]
    logger.warning("replace_turn: question %s is not in the chat; the whole history is used", question_id)
    return raw_messages


class FileHistoryProvider(HistoryProvider):
    """Persists conversation history to JSON files."""

    def __init__(self, sessions_dir: Path) -> None:
        super().__init__(source_id="file_history")
        self._sessions_dir = sessions_dir
        self._sessions_dir.mkdir(parents=True, exist_ok=True)

    def _get_thread_id(self, session: AgentSession) -> str | None:
        """Extract thread_id from AG-UI metadata injected by the protocol layer."""
        metadata = getattr(session, "metadata", None)
        if isinstance(metadata, dict):
            return metadata.get("ag_ui_thread_id")
        return None

    def _session_path(self, thread_id: str) -> Path:
        # Temporary Chat threads (temp_ prefix) read/write the .temporary/
        # quarantine directory so in-session multi-turn context is restored from
        # the same place the frontend saved it (CTR-0106 / CTR-0014, UDR-0052).
        from app.agent.temporary import is_temporary, temporary_path

        if is_temporary(thread_id):
            path = temporary_path(thread_id)
            path.parent.mkdir(parents=True, exist_ok=True)
            return path
        return self._sessions_dir / f"{thread_id}.json"

    def _read_session_data(self, thread_id: str) -> dict[str, Any] | None:
        # Through the storage reader so a transient sharing violation is retried and an
        # unreadable file raises instead of passing for an empty one (UDR-0156 D2/D3).
        # This provider never writes: saving is POST /api/sessions/{id}/messages.
        from app.session.storage import read_session_file

        return read_session_file(self._session_path(thread_id))

    @staticmethod
    def _extract_title(messages: list[dict[str, Any]]) -> str:
        """Extract title from first user message content."""
        for msg in messages:
            if msg.get("role") != "user":
                continue
            contents = msg.get("contents", [])
            if contents and isinstance(contents[0], dict):
                text = contents[0].get("text", "")
                return text[:100]
        return ""

    async def get_messages(
        self, session_id: str | None, *, state: dict[str, Any] | None = None, **kwargs: Any
    ) -> list[Message]:
        """Not called directly; before_run is overridden."""
        return []

    async def save_messages(
        self,
        session_id: str | None,
        messages: Sequence[Message],
        *,
        state: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> None:
        """Not called directly; after_run is overridden."""

    @staticmethod
    def _normalize_content_types(raw_messages: list[dict[str, Any]]) -> None:
        """Fix legacy MESSAGE and CONTENT type names in-place.

        Session files outlive the framework version that wrote them, so this is
        the one place that reconciles what is ON DISK with what the INSTALLED MAF
        will deserialize. Two migrations live here:

        - v0.11.0 stored ``text_content`` / ``reasoning_content``; MAF's ContentType
          expects ``text`` / ``text_reasoning``.
        - v0.119.0 and earlier stored messages as ``chat_message``; MAF renamed the
          Message type id to ``message`` (PRP-0126). Without this, EVERY session
          written before v0.120.0 fails to load with
          ``ValueError: Type mismatch: expected 'message', got 'chat_message'``.

        Normalizing here ensures ``Message.from_dict()`` succeeds and produces
        Content objects the provider clients can serialise correctly.
        """
        _TYPE_MAP = {"text_content": "text", "reasoning_content": "text_reasoning"}
        for msg in raw_messages:
            if msg.get("type") in LEGACY_MESSAGE_TYPE_IDS:
                msg["type"] = MESSAGE_TYPE_ID
            for content in msg.get("contents", []):
                if isinstance(content, dict) and content.get("type") in _TYPE_MAP:
                    content["type"] = _TYPE_MAP[content["type"]]

    async def before_run(
        self,
        *,
        agent: SupportsAgentRun,
        session: AgentSession,
        context: SessionContext,
        state: dict[str, Any],
    ) -> None:
        """Load conversation history from file and inject into context."""
        thread_id = self._get_thread_id(session)
        if not thread_id or not self.load_messages:
            return

        data = self._read_session_data(thread_id)
        if not data:
            return

        # PRP-0279 (UDR-0259 D3): replacing a turn, the model sees only what came before its question.
        raw_messages = history_before(data.get("messages", []), _replace_turn_question.get())
        # PRP-0283 (UDR-0263 D2): turns out of context stay in the chat but are not read; the turn being answered is.
        raw_messages = context_turns.filter_history(raw_messages, context_turns.excluded_ids(data))
        if not raw_messages:
            return

        self._normalize_content_types(raw_messages)
        # Strip frontend-only fields before Message.from_dict(); MAF Message doesn't accept them
        # `source` / `live` mark a Live voice turn (CTR-0227, PRP-0188); the model sees
        # only its text, like any other message.
        # `discussion` marks a message written by an AI discussion run (CTR-0271, PRP-0232): the
        # model sees it as text labelled with its speaker, so a later ordinary turn can refer to
        # the discussion (UDR-0215 D11) without mistaking the participants for itself.
        # `mcp_app` is an MCP App View record for the SPA's replay (CTR-0068 v2, PRP-0240).
        _frontend_keys = {"tool_calls", "usage", "activity_log", "mcp_app", "source", "live", "discussion"}
        messages = [
            Message.from_dict({k: v for k, v in self._project_discussion(m).items() if k not in _frontend_keys})
            for m in raw_messages
        ]
        self._resolve_image_contents(messages, raw_messages)
        # Reasoning is a per-turn scratchpad persisted only for frontend display
        # (UDR-0001); replaying it to the model as input history is never valid,
        # so strip text_reasoning from the model-bound history for EVERY provider
        # (the session JSON is untouched -- reasoning still renders in the SPA):
        #   - Anthropic rejects a `thinking` block replayed without its
        #     cryptographic signature, which we do not persist (HTTP 400
        #     messages.*.content.*.thinking.signature: Field required; PRP-0069).
        #   - OpenAI reasoning models (gpt-5.x Responses API) treat prior-turn
        #     reasoning summary items re-fed as standalone input as foreign /
        #     unpaired items. On long sessions and on edit / regenerate (where
        #     the full history is replayed instead of chaining via
        #     previous_response_id) this intermittently returns HTTP 5xx
        #     ("The server had an error processing your request"). v0.70.1
        #     defect fix -- generalizes the previously Anthropic-only strip.
        messages = self._strip_reasoning_contents(messages)
        context.extend_messages(self, messages)
        logger.info("Loaded %d messages from session %s", len(messages), thread_id)

    @staticmethod
    def _project_discussion(raw: dict[str, Any]) -> dict[str, Any]:
        """A discussion speaker's message with its speaker and phase in front (PRP-0232).

        Returns ``raw`` itself for every other message; never mutates the stored record.
        """
        meta = raw.get("discussion")
        if not isinstance(meta, dict) or raw.get("role") != "assistant":
            return raw
        phase = str(meta.get("phase") or "")
        label = phase.replace("round:", "Round ").replace("ask:", "Answer ").replace(":", " ").title()
        prefix = f"[AI discussion -- {meta.get('display_name') or meta.get('speaker_id') or 'participant'}, {label}] "
        contents = [dict(c) if isinstance(c, dict) else c for c in raw.get("contents") or []]
        for content in contents:
            if isinstance(content, dict) and content.get("type") in ("text", "text_content"):
                content["text"] = prefix + str(content.get("text") or "")
                break
        return {**raw, "contents": contents}

    @staticmethod
    def _strip_reasoning_contents(messages: list[Message]) -> list[Message]:
        """Drop text_reasoning content from history sent to the model.

        Messages left with no content after stripping are dropped so the
        request keeps a valid message sequence.
        """
        kept_messages: list[Message] = []
        for msg in messages:
            kept = [c for c in msg.contents if getattr(c, "type", None) != "text_reasoning"]
            if not kept:
                continue
            msg.contents = kept
            kept_messages.append(msg)
        return kept_messages

    @staticmethod
    def _resolve_image_contents(messages: list[Message], raw_messages: list[dict[str, Any]]) -> None:
        """Convert image_url content entries to MAF Content objects.

        Session JSON stores images as ``{"type": "image_url", "uri": "...", "media_type": "..."}``.
        ``Message.from_dict()`` does not recognise this custom type, so we resolve
        them here: local uploads become ``Content.from_data()`` (reads file bytes),
        external URLs become ``Content.from_uri()``.
        """
        upload_dir = Path(settings.upload_dir)
        for maf_msg, raw_msg in zip(messages, raw_messages, strict=False):
            for content_dict in raw_msg.get("contents", []):
                if not isinstance(content_dict, dict) or content_dict.get("type") != "image_url":
                    continue
                uri = content_dict.get("uri", "")
                media_type = content_dict.get("media_type", "")
                # Skip non-image files (e.g., PDFs uploaded for RAG ingestion).
                # Azure OpenAI Responses API only accepts image/* content types.
                if not media_type.startswith("image/"):
                    continue
                if uri.startswith("/api/uploads/"):
                    # Local upload: /api/uploads/{thread_id}/{filename}
                    parts = uri.split("/")  # ["", "api", "uploads", thread_id, filename]
                    if len(parts) >= 5:
                        file_path = upload_dir / parts[3] / parts[4]
                        if file_path.is_file():
                            maf_msg.contents.append(
                                Content.from_data(data=file_path.read_bytes(), media_type=media_type)
                            )
                elif uri.startswith(("http://", "https://")):
                    maf_msg.contents.append(Content.from_uri(uri=uri, media_type=media_type))

    async def after_run(
        self,
        *,
        agent: SupportsAgentRun,
        session: AgentSession,
        context: SessionContext,
        state: dict[str, Any],
    ) -> None:
        """No-op: saving is handled by POST /api/sessions/{thread_id}/messages.

        AG-UI's _normalize_response_stream() bypasses ResponseStream finalizers,
        so this method may not be called reliably. The frontend saves messages
        via the session API after stream completion instead.
        """
