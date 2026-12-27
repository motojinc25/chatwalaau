"""Application Settings descriptor registry (CTR-0198, PRP-0136, UDR-0120).

The registry is the backend-owned description of every operator-tunable setting
that lives in ``app_settings.jsonc`` instead of ``.env``. The App Settings screen
(CTR-0176) renders purely from these descriptors, so adding a key in a later
release is a backend-only change (UDR-0120 D8) -- the property ``role_registry``
(UDR-0096 D6) already established for task-model rows.

Two rules govern what a descriptor may say (UDR-0120 D4):

1. A descriptor carries METADATA ONLY -- label, group, control type, enum,
   scope, help. It MUST NOT carry a ``default``. The default is DERIVED from
   ``Settings.model_fields[key].default`` at call time, so ``Settings`` stays the
   single source of truth for both defaults and types and there is no third copy
   to drift (the first two being the field definition and the ``.env.template``
   comment that UDR-0039 D1 owns).
2. ``env_name`` is likewise derived (``key.upper()``), not restated. It is
   presentation only -- a hint so an operator migrating from ``.env`` can find
   the row -- because the store keys by ``Settings`` field name.

Eligibility (UDR-0120 D1) is NOT re-litigated per key: a key may appear here only
if it is neither bootstrap, nor secret, nor a security boundary. Note in
particular that a feature GATE (``CODING_ENABLED``) stays in ``.env`` while that
feature's BOUND (``CODING_BASH_TIMEOUT``) appears here -- a bound narrows what an
already-enabled feature may do, a gate decides whether it exists at all, and only
the second is a security decision.

UDR-0149 replaced two of those three exclusions with CONDITIONS, and the Agent
Skills group at the bottom of this registry is the case that prompted it:

- a GATE may live here when the floor it protects is enforced somewhere this
  store cannot reach. ``skill_install_enabled`` qualifies because every write to
  this store is itself CTR-0083 gated (D1);
- a SECRET may live here only behind ``secret=True``, which is what makes the
  store able to keep one: the value is never returned by CTR-0199 GET and a PUT
  echoing the mask back leaves it untouched (D2).

The bootstrap exclusion is unchanged and still binding: ``SKILLS_DIR`` stays in
``.env`` because the two Skills paths below RESOLVE UNDER it, so a store that
owned the root would have to be found before it could be read.

``scope`` is three-valued (UDR-0120 D3) and each value was assigned by MEASURING
where the field is consumed, not by guessing:

- ``runtime``  -- the consumer dereferences ``settings.<field>`` at call time, so
                  assigning to the singleton is sufficient and the change applies
                  immediately.
- ``rebuild``  -- the value is baked into a tool or agent at construction, so the
                  apply path must additionally run the CTR-0070 agent rebuild.
- ``restart``  -- the value is injected into a service at ASGI construction, or
                  into a cached object that cannot be safely re-created in
                  flight; the apply path persists only and reports
                  ``restart_required``.

``parent`` / ``enabled_when`` (UDR-0142) declare that a key is only read when
another key holds a particular value -- ``compaction_enabled`` over the three
compaction bounds, say, which ``resolve_compaction_strategy()`` short-circuits
before dereferencing. The registry is the only place such a dependency is
written; the GUI greys the row out from these fields rather than knowing any key
name (D1). Inactivity is a RENDERING fact and nothing more: an inactive key is
still stored, still coerced, still bound-checked, and still spanned by
cross-field rules (D5), so turning a parent off and back on returns the
operator's tuning rather than a default.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from collections.abc import Mapping

from app.core.config import (
    COMPACTION_BOUND_MAX,
    COMPACTION_BOUND_MIN,
    SKILL_CONTEXT_MAX_MAX,
    SKILL_CONTEXT_MAX_MIN,
    Settings,
)

# ---- Scope values (UDR-0120 D3) ------------------------------------------

SCOPE_RUNTIME = "runtime"
SCOPE_REBUILD = "rebuild"
SCOPE_RESTART = "restart"

SCOPES: frozenset[str] = frozenset({SCOPE_RUNTIME, SCOPE_REBUILD, SCOPE_RESTART})

# What CTR-0199 GET sends in place of a secret that is SET, and the exact value a
# PUT may send back to mean "keep the stored one" (UDR-0149 D2). The mask is a
# constant on both sides of the wire so the GUI needs no protocol of its own: it
# renders what it was given, and returns it untouched unless the operator typed
# something. Clearing a secret is sending the empty string, which is also its
# default -- so the existing "reset to default" control is the clear control.
SECRET_MASK = "********"


@dataclass(frozen=True)
class SettingGroup:
    """A GUI section in the App Settings screen's settings-item list."""

    key: str
    label: str
    description: str


@dataclass(frozen=True)
class SettingDescriptor:
    """One operator-tunable setting. Metadata only -- no default (UDR-0120 D4)."""

    key: str
    label: str
    group: str
    type: str  # "bool" | "int" | "str" | "enum"
    scope: str
    help: str = ""
    enum: tuple[str, ...] | None = None
    # Inclusive bounds for an `int` key, enforced during coercion so the bound
    # reaches the path an operator writes through -- not only the validator that
    # runs at startup (UDR-0141 D4). Until PRP-0163 no descriptor could carry a
    # bound at all, so `Settings`'s declared ranges were enforced on boot and
    # silently ignored by every save.
    min: int | None = None
    max: int | None = None
    # Predecessor key absorbed ONCE at load and rewritten under `key` (D7). An
    # absorbed name is never reused for a different meaning.
    renamed_from: str | None = None
    # A key kept only so an existing file keeps loading; hidden from the main
    # composer and shown as deprecated.
    deprecated: bool = False
    # The descriptor whose value decides whether this row is ACTIVE -- that is,
    # whether the value is read at all (PRP-0164 / UDR-0142 D1). The registry is
    # the ONLY place a dependency between two settings is written; no consumer
    # may hard-code one, which extends to relationships the property UDR-0120 D8
    # established for keys.
    parent: str | None = None
    # The parent value that makes this row active. A single literal compared by
    # equality, never an expression (D2): conjunction, ranges, and multiple
    # parents are out of scope and are rejected by the invariant tests. Its type
    # MUST match the parent's declared `type` -- True/False for a `bool` parent,
    # a member of `enum` for an `enum` parent -- and it MUST be left at its
    # default when `parent` is None.
    enabled_when: Any = True
    # A credential. UDR-0120 D1 forbade secrets in this store outright, and
    # UDR-0149 D2 replaced that with a condition: a secret may live here only
    # behind this flag, which is what makes the store able to KEEP one. The value
    # is never returned by CTR-0199 GET (it is replaced by SECRET_MASK when set,
    # and by the empty string when not), and a PUT carrying the mask back means
    # "leave it alone" rather than "set it to eight asterisks". `type` stays
    # "str": coercion, bounds and validation are unchanged -- only the two
    # directions of the wire are.
    secret: bool = False

    @property
    def env_name(self) -> str:
        """The historical .env spelling. Presentation only -- the store keys by `key`."""
        return self.key.upper()


GROUPS: tuple[SettingGroup, ...] = (
    SettingGroup(
        "generation",
        "Generation & inference",
        "Token budgets, prompt caching, and hosted web search behaviour.",
    ),
    SettingGroup(
        "chat",
        "Chat & session",
        "Titling, attachment handling, import limits, history compaction, and folder cues.",
    ),
    SettingGroup(
        "memory",
        "Memory",
        "Identity, user profile, and agent-curated memory limits and toggles.",
    ),
    SettingGroup(
        "speech",
        "Speech",
        "Speech voices and audio rates; the speech models are Model Offering Catalog offerings.",
    ),
    SettingGroup(
        "rag",
        "RAG",
        "Vector collection and retrieval breadth for the rag_search tool.",
    ),
    SettingGroup(
        "limits",
        "Limits",
        "Upper bounds on coding tools, the file explorer, pipelines, and replies.",
    ),
    # PRP-0207 (CTR-0198, UDR-0189): the ontology keys, moved out of `limits`.
    SettingGroup(
        "ontology",
        "Ontology",
        "Ontology search, imports, history and limits.",
    ),
    SettingGroup(
        "schedule",
        "Schedule",
        "Cron tick cadence, run timeouts, grace window, and timezone.",
    ),
    SettingGroup(
        "skills",
        "Agent Skills",
        "Skill catalog and installation: the switch, its source table, and its bounds.",
    ),
    SettingGroup(
        "computer_use",
        "Computer Use",
        "Desktop automation tuning: window size, screenshot size, change and stability detection, and limits.",
    ),
    # PRP-0193 (CTR-0198, UDR-0175): the CodeAct compute sandbox.
    SettingGroup(
        "codeact",
        "CodeAct",
        "A Python compute sandbox the agent can use for exact calculation and data shaping. No files, no network.",
    ),
    # PRP-0219 (CTR-0198, UDR-0201 D5): the decision_evaluate tool's bounds.
    SettingGroup(
        "decision",
        "Decision",
        "Bounds for the decision_evaluate tool (Microsoft-Decision-1): questions, options, levels and input size.",
    ),
    # PRP-0232 (CTR-0198, UDR-0215 D9): the AI discussion's rounds, seats and budget.
    SettingGroup(
        "discussion",
        "AI Discussion",
        "Limits of a human-led AI discussion: rounds, participants, tokens and time. A run keeps the values it started with.",
    ),
    # PRP-0252 (CTR-0057 v5, CTR-0198, UDR-0233 D6): operator controls of POST /v1/responses only.
    SettingGroup(
        "openai_api",
        "OpenAI-compatible API",
        "Controls for POST /v1/responses only: an output cap, what tool output callers see, and which input roles are accepted.",
    ),
    # PRP-0254 (CTR-0285, CTR-0198, UDR-0235 D4): admission limits of POST /v1/responses only.
    SettingGroup(
        "openai_api_limits",
        "OpenAI-compatible API: limits",
        "Request, token and concurrency limits for POST /v1/responses only. 0 = no limit. Counted per server process.",
    ),
    # PRP-0288 (CTR-0198 v12, UDR-0268 D5): who may create read-only chat links.
    SettingGroup(
        "sharing",
        "Chat sharing",
        "Who may create read-only links to a chat.",
    ),
)


DESCRIPTORS: tuple[SettingDescriptor, ...] = (
    # ---- Generation / inference (runtime) --------------------------------
    # Built-in (CORE) Prompt agent selection (PRP-0184, UDR-0166 D8/D9). These two
    # are the persisted home of what used to be a per-message chat control. They are
    # REBUILD scope: a change re-derives the construction inputs and swaps every
    # per-model Agent atomically (CTR-0070), so it applies without a restart -- and
    # SERVER-WIDE, reaching chat, the Teams channel, the CLI channel, the
    # OpenAI-compatible API and every background lane at once (UDR-0166 D9).
    #
    # They are deliberately NOT hidden from this screen even though the agent card
    # and the narrow run-target picker are where an operator normally sets them: a
    # persisted setting that no settings screen shows is exactly the invisible state
    # that produced the UDR-0140 D2 defect.
    SettingDescriptor(
        "core_agent_model",
        "Built-in agent model",
        "generation",
        "str",
        SCOPE_REBUILD,
        help=(
            "Chat model the Built-in ChatWalaʻau Core agent answers with, as a Model "
            "Offering Catalog id. Empty uses the catalog's default offering. Applies "
            "server-wide: chat, Teams, CLI, the OpenAI-compatible API and the "
            "background lanes all follow it."
        ),
    ),
    SettingDescriptor(
        "core_agent_effort",
        "Built-in agent reasoning effort",
        "generation",
        "enum",
        SCOPE_REBUILD,
        enum=("", "low", "medium", "high", "xhigh", "max"),
        help=(
            "Reasoning effort for the Built-in ChatWalaʻau Core agent. Empty uses the "
            "model family's default (xhigh). Verbosity and the output budget follow the "
            "effort; a 'bare' family model ignores it. Applies server-wide."
        ),
    ),
    SettingDescriptor(
        "core_agent_output_format",
        "Built-in agent structured output",
        "generation",
        "enum",
        SCOPE_REBUILD,
        enum=("", "json_object", "json_schema"),
        help=(
            "Structured output for the Built-in ChatWalaʻau Core agent. Empty is off. "
            "json_object asks for any JSON object; json_schema constrains the answer to "
            "the schema below. Applies server-wide."
        ),
    ),
    SettingDescriptor(
        "core_agent_output_schema",
        "Built-in agent output schema",
        "generation",
        "str",
        SCOPE_REBUILD,
        parent="core_agent_output_format",
        enabled_when="json_schema",
        help=(
            "JSON Schema the Built-in agent's answer must conform to, as JSON text. "
            "Unparsable text falls back to the provider's default schema."
        ),
    ),
    # PRP-0187 / UDR-0169 D4: the Built-in agent image options (core_agent_image_*,
    # PRP-0185) are REMOVED. Image output defaults live only on the catalog image
    # offering. A value still stored under one of those keys lands in the preserved
    # unknown-key bag (UDR-0120 D5) and has no effect.
    SettingDescriptor(
        "prompt_cache_enabled",
        "Prompt caching",
        "generation",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "Mark the large stable prefix (system prompt + tool schemas) as cacheable. "
            "Output-transparent: only billing and latency change."
        ),
    ),
    SettingDescriptor(
        "anthropic_prompt_cache_ttl",
        "Anthropic cache TTL",
        "generation",
        "enum",
        SCOPE_RUNTIME,
        enum=("5m", "1h"),
        help="1h adds the extended-cache beta header. Only the anthropic provider reads this.",
    ),
    SettingDescriptor(
        "web_search_country",
        "Web search country",
        "generation",
        "str",
        SCOPE_RUNTIME,
        help="Two-letter country code used as the approximate user location for hosted web search.",
    ),
    # ---- Chat / session (runtime) ----------------------------------------
    SettingDescriptor(
        "session_title_mode",
        "Chat title mode",
        "chat",
        "enum",
        SCOPE_RUNTIME,
        enum=("truncate", "llm"),
        help=(
            "truncate keeps the leading characters of the first user message; llm "
            "summarizes it in the background using the session_title task model."
        ),
    ),
    SettingDescriptor(
        "pdf_attach_mode",
        "PDF attachment mode",
        "chat",
        "enum",
        SCOPE_RUNTIME,
        enum=("auto", "native", "text"),
        help=(
            "auto attaches the raw PDF where the provider supports it and extracts text "
            "elsewhere. text is the safe fallback if a deployment rejects input_file."
        ),
    ),
    SettingDescriptor(
        "pdf_inline_max_chars",
        "PDF text character cap",
        "chat",
        "int",
        SCOPE_RUNTIME,
        help="Cap on TEXT-extracted PDF content; beyond it the text is truncated with a marker.",
    ),
    SettingDescriptor(
        "web_search_refusal_fallback",
        "Answer without web search after a refusal",
        "chat",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "When the model refuses right after its hosted web search and the turn used only "
            "read-only tools, answer once more without web search (PRP-0260)."
        ),
    ),
    SettingDescriptor(
        "stream_interrupted_restart",
        "Start a turn again after the model connection drops",
        "chat",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "When the model provider cuts the answer's stream part-way and the turn so far only "
            "read things (skills, web search, read-only tools), start the turn again once. "
            "Otherwise the chat offers Retry (PRP-0268)."
        ),
    ),
    SettingDescriptor(
        "openui_enabled",
        "Visual answers (OpenUI)",
        "chat",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "Let chats answer with visuals -- tables, KPI tiles, charts, buttons and forms -- written as an "
            "openui-lang block; in the latest answer a visual can read live data from the chat's read-only tools "
            "(about 2,000 to 6,000 more prompt tokens a turn, mostly cached). Off: new answers are plain Markdown; "
            "stored visuals still show. Harness agents use openUI.enabled in their YAML (PRP-0291, PRP-0294)."
        ),
    ),
    SettingDescriptor(
        "session_import_max_bytes",
        "Chat import size cap (bytes)",
        "chat",
        "int",
        SCOPE_RUNTIME,
        help="Maximum accepted size of an uploaded chat import bundle (.zip).",
    ),
    SettingDescriptor(
        "temporary_chat_retention_days",
        "Temporary chat retention (days)",
        "chat",
        "int",
        SCOPE_RUNTIME,
        help="Quarantine retention for temporary chats. 0 or less disables the sweep.",
    ),
    # Folder-aware chat (PRP-0196, UDR-0178 D5). The first keys only the SPA reads:
    # `runtime` because a save applies at once -- the App Settings screen dispatches
    # APP_SETTINGS_CHANGED_EVENT and the chat page re-reads the two values.
    SettingDescriptor(
        "folder_glow_enabled",
        "Folder color glow",
        "chat",
        "bool",
        SCOPE_RUNTIME,
        help="Glow the edges of the chat area in the folder's color when the open chat is in a folder.",
    ),
    SettingDescriptor(
        "folder_badge_enabled",
        "Folder name badge",
        "chat",
        "bool",
        SCOPE_RUNTIME,
        help="Show the folder's name at the top of the chat area when the open chat is in a folder.",
    ),
    # Compaction (PRP-0163 / UDR-0141). All four are `rebuild`, NOT `runtime`:
    # resolve_compaction_strategy() runs when the AgentRegistry is built
    # (agent_factory.py -> Agent(compaction_strategy=...)), and the per-model
    # Agent objects are cached with the pipeline instance baked in -- so
    # assigning to the singleton cannot reach them. `rebuild` rather than
    # `restart` because rebuild_agent_registry() re-resolves the pipeline and
    # passes it to AgentRegistry.rebuild() as a REQUIRED keyword (UDR-0140 D2),
    # pinned behaviourally by
    # tests/integration/test_ctr0070_rebuild_applies_settings.py -- a scope is
    # justified by the apply path as implemented, never by this comment
    # (UDR-0140 D4).
    #
    # There is no strategy picker. PRP-0163 removed `compaction_strategy`
    # outright: the lane runs one fixed pipeline and the only operator decision
    # left is whether it runs at all.
    SettingDescriptor(
        "compaction_enabled",
        "History compaction",
        "chat",
        "bool",
        SCOPE_REBUILD,
        help=(
            "Run the two-stage history compaction pipeline (tool-call trimming, then a "
            "sliding window). In-memory only -- the on-disk session JSON is never mutated, "
            "so turning this off fully restores the model's view of history."
        ),
    ),
    SettingDescriptor(
        "compaction_keep_last_tool_call_groups",
        "Compaction: tool-call groups kept",
        "chat",
        "int",
        SCOPE_REBUILD,
        min=COMPACTION_BOUND_MIN,
        max=COMPACTION_BOUND_MAX,
        parent="compaction_enabled",
        enabled_when=True,
        help=(
            "Stage 1 (K). How many of the newest tool-call groups survive. Capping this is "
            "what keeps a long tool run from crowding the request out of the window, so it "
            "must stay well below the group budget below: 2 x K < N."
        ),
    ),
    SettingDescriptor(
        "compaction_keep_last_groups",
        "Compaction: message groups kept",
        "chat",
        "int",
        SCOPE_REBUILD,
        min=COMPACTION_BOUND_MIN,
        max=COMPACTION_BOUND_MAX,
        parent="compaction_enabled",
        enabled_when=True,
        help=(
            "Stage 2 (N). How many of the newest message groups survive, counted after "
            "stage 1 has trimmed the tool-call groups. Must satisfy 2 x K < N -- the margin "
            "is what guarantees the request being answered stays in view."
        ),
    ),
    SettingDescriptor(
        "compaction_preserve_system",
        "Compaction: keep the system prompt",
        "chat",
        "bool",
        SCOPE_REBUILD,
        parent="compaction_enabled",
        enabled_when=True,
        help="Exempt system-kind groups from the stage 2 sliding window.",
    ),
    # Skill-context pin pass (PRP-0255, UDR-0236 D1). `rebuild` for the same
    # reason as the bounds above: the pipeline instance is baked into the
    # cached agents and re-resolved by the CTR-0070 rebuild.
    SettingDescriptor(
        "compaction_keep_skill_context",
        "Compaction: keep skill instructions",
        "chat",
        "bool",
        SCOPE_REBUILD,
        parent="compaction_enabled",
        enabled_when=True,
        help=(
            "Keep the instructions of loaded skills when compaction trims older tool calls. "
            "Without them, a long turn can lose the skill it is following and reload it or refuse."
        ),
    ),
    SettingDescriptor(
        "compaction_skill_context_max",
        "Compaction: skills kept",
        "chat",
        "int",
        SCOPE_REBUILD,
        min=SKILL_CONTEXT_MAX_MIN,
        max=SKILL_CONTEXT_MAX_MAX,
        parent="compaction_keep_skill_context",
        enabled_when=True,
        help=(
            "How many loaded skills (newest first) keep their instructions. Each one is sent "
            "again on every model call of a long turn, so a large skill costs tokens."
        ),
    ),
    # ---- Memory ------------------------------------------------------------
    # NOTE (PRP-0140): `user_profile_enabled` and `agent_memory_enabled` are
    # `rebuild`, not `runtime`. Both gate TOOL REGISTRATION inside
    # _build_tools_and_instructions() (agent_factory.py:339 / :351), which runs at
    # AgentRegistry construction -- so toggling one by assignment leaves the
    # already-built agents with their old tool list. Found by the strengthened
    # UDR-0120 D3 guard, which follows main.py's module-level calls into app.*;
    # the original literal-only scan could not see them. The CTR-0070 rebuild
    # re-runs the factory, so `rebuild` is correct and `restart` unnecessary.
    SettingDescriptor(
        "identity_char_limit",
        "Identity character limit",
        "memory",
        "int",
        SCOPE_RUNTIME,
        help=".agent/IDENTITY.md cap. Identity is injected into every request, so this bounds prompt bloat.",
    ),
    SettingDescriptor(
        "user_profile_enabled",
        "User profile memory",
        "memory",
        "bool",
        SCOPE_REBUILD,
        help="Master toggle for the .agent/USER.md block, the inline memory tool, and snapshot capture.",
    ),
    SettingDescriptor(
        "user_char_limit",
        "User profile character limit",
        "memory",
        "int",
        SCOPE_RUNTIME,
        help="Bounds the curated user entries; an add that would exceed it is rejected with guidance.",
    ),
    SettingDescriptor(
        "user_memory_extraction",
        "User memory extraction",
        "memory",
        "bool",
        SCOPE_RUNTIME,
        help="Background pass that distills conversations into durable preferences. Also requires the user profile toggle.",
    ),
    SettingDescriptor(
        "user_memory_extraction_every_n_turns",
        "Extraction interval (turns)",
        "memory",
        "int",
        SCOPE_RUNTIME,
        help="The extraction runs at most once every N new user turns. Clamped to at least 1.",
    ),
    SettingDescriptor(
        "agent_memory_enabled",
        "Agent curated memory",
        "memory",
        "bool",
        SCOPE_REBUILD,
        help="Master toggle for .agent/MEMORY.md, the manage_memory tool, and the per-turn like UI.",
    ),
    SettingDescriptor(
        "memory_char_limit",
        "Agent memory character limit",
        "memory",
        "int",
        SCOPE_RUNTIME,
        help="Bounds the serialized agent memory body; an over-cap edit is rejected with guidance.",
    ),
    # ---- Speech (runtime -- read on each request) ---------------------------
    # PRP-0241 / UDR-0222 D5: the STT and TTS MODELS are the catalog's `transcription`
    # and `speech` offerings, so only how speech sounds is a setting here. The retired
    # model keys are in RETIRED_KEYS below (app.speech_migration names their successors).
    SettingDescriptor(
        "tts_voice",
        "TTS voice",
        "speech",
        "str",
        SCOPE_RUNTIME,
        help=(
            "The voice of the speech offering: an ElevenLabs voice id, or an Azure voice name such as "
            "alloy, marin, or cedar. Empty uses the provider default (alloy on Azure; ElevenLabs needs one)."
        ),
    ),
    SettingDescriptor(
        "tts_realtime_audio_rate",
        "Realtime TTS sample rate (Hz)",
        "speech",
        "enum",
        SCOPE_RUNTIME,
        enum=("16000", "24000"),
        help="Output PCM sample rate before MP3 encoding (azure-openai speech offering).",
    ),
    SettingDescriptor(
        "whisper_realtime_audio_rate",
        "Realtime STT sample rate (Hz)",
        "speech",
        "enum",
        SCOPE_RUNTIME,
        enum=("16000", "24000"),
        help="Input audio is resampled to this rate before being appended to the buffer (realtime transcription).",
    ),
    # ---- Speech: GPT-Live (runtime -- read at each session creation) -------
    # PRP-0188 / UDR-0170 D7 / D8. The Live model itself is a `live` offering in the
    # Model Offering Catalog (step 2, D11), so it has no setting here.
    SettingDescriptor(
        "gpt_live_voice",
        "Live voice",
        "speech",
        "enum",
        SCOPE_RUNTIME,
        enum=(
            "alloy",
            "ash",
            "ballad",
            "beacon",
            "bossa",
            "cedar",
            "cinder",
            "coral",
            "delta",
            "echo",
            "gleam",
            "marin",
            "meridian",
            "quartz",
            "ripple",
            "sage",
            "shimmer",
            "stone",
            "tempo",
            "verse",
            "vesper",
            "willow",
        ),
        help="The voice GPT-Live speaks with. Applies to the next Live conversation.",
    ),
    SettingDescriptor(
        "gpt_live_max_session_seconds",
        "Live session limit (seconds)",
        "speech",
        "int",
        SCOPE_RUNTIME,
        min=60,
        max=3600,
        help="A Live conversation is closed after this long; a warning appears one minute before.",
    ),
    SettingDescriptor(
        "gpt_live_idle_timeout_seconds",
        "Live silence timeout (seconds)",
        "speech",
        "int",
        SCOPE_RUNTIME,
        min=15,
        max=600,
        help="A Live conversation is closed after this much silence from both sides.",
    ),
    SettingDescriptor(
        "gpt_live_delegation_timeout_seconds",
        "Live delegation timeout (seconds)",
        "speech",
        "int",
        SCOPE_RUNTIME,
        min=10,
        max=600,
        help="Upper bound for one agent run started by the Live voice.",
    ),
    # ---- RAG (rebuild -- baked into tool construction) --------------------
    SettingDescriptor(
        "rag_collection_name",
        "Vector collection",
        "rag",
        "str",
        SCOPE_REBUILD,
        help="Collection the rag_search tool queries. Shared with the pipeline ingest job.",
    ),
    SettingDescriptor(
        "rag_top_k",
        "Search results (top K)",
        "rag",
        "int",
        SCOPE_REBUILD,
        help="Number of chunks the rag_search tool returns per query.",
    ),
    # Ingest chunking (PRP-0137 / UDR-0121 D3). `runtime` by measurement: the
    # rag-ingest job reads them inside the job coroutine, so an assignment
    # reaches the next job with no rebuild and no restart. Each is the operator
    # DEFAULT -- an explicit job.params value still wins.
    SettingDescriptor(
        "rag_chunk_size",
        "Ingest chunk size (characters)",
        "rag",
        "int",
        SCOPE_RUNTIME,
        help=(
            "Target size of each chunk the ingest job writes. Lower it when a rag_search "
            "result overflows the model context. A per-job chunk_size parameter overrides this."
        ),
    ),
    SettingDescriptor(
        "rag_chunk_overlap",
        "Ingest chunk overlap (characters)",
        "rag",
        "int",
        SCOPE_RUNTIME,
        help="How much text consecutive chunks share, so a fact spanning a boundary stays retrievable.",
    ),
    SettingDescriptor(
        "rag_chunk_min_size",
        "Ingest minimum chunk size (characters)",
        "rag",
        "int",
        SCOPE_RUNTIME,
        help="Trailing chunks below this size are merged into the previous one. 0 disables the merge.",
    ),
    # ---- Limits -----------------------------------------------------------
    SettingDescriptor(
        "coding_bash_timeout",
        "Shell timeout (seconds)",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Wall-clock cap on a single bash_execute call. Also bounds skill script execution.",
    ),
    SettingDescriptor(
        "coding_max_output_chars",
        "Shell output cap (characters)",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Captured stdout/stderr beyond this is truncated before it reaches the model.",
    ),
    SettingDescriptor(
        "user_coding_allowed",
        "Users may use coding tools",
        "limits",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "Let people with the Entra role User run the coding tools (file and shell) and harness agents. They act "
            "with the server's own rights, so leave this off unless every User may administer the server."
        ),
    ),
    SettingDescriptor(
        "coding_max_turns",
        "Coding agent max turns",
        "limits",
        "int",
        SCOPE_REBUILD,
        help="Bound on the coding tool loop. Baked into the agent, so applying it rebuilds the registry.",
    ),
    SettingDescriptor(
        "coding_file_read_max_bytes",
        "File read cap (bytes)",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Upper bound on bytes returned by a single file_read call.",
    ),
    SettingDescriptor(
        "file_explorer_max_file_bytes",
        "Explorer file size cap (bytes)",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Largest file the workspace explorer will open for viewing or editing.",
    ),
    SettingDescriptor(
        "file_explorer_max_tree_entries",
        "Explorer tree entry cap",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Maximum entries returned in one directory listing.",
    ),
    SettingDescriptor(
        "file_explorer_max_download_bytes",
        "Explorer download cap (bytes)",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Total uncompressed size cap on a workspace download.",
    ),
    SettingDescriptor(
        "file_explorer_max_download_entries",
        "Explorer download entry cap",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Maximum number of files included in one workspace download.",
    ),
    SettingDescriptor(
        "file_explorer_max_upload_bytes",
        "Explorer upload cap (bytes)",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Total size cap on one workspace upload.",
    ),
    SettingDescriptor(
        "file_explorer_max_upload_files",
        "Explorer upload file cap",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Maximum number of files accepted in one workspace upload.",
    ),
    SettingDescriptor(
        "pipeline_output_max_bytes",
        "Pipeline log cap (bytes)",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Cap per captured pipeline run log.",
    ),
    SettingDescriptor(
        "pipeline_max_concurrent_jobs",
        "Pipeline worker pool size",
        "limits",
        "int",
        SCOPE_RESTART,
        help=(
            "In-process worker bound. Restart-scope because the semaphore is created once "
            "and has no safe in-flight resize; re-creating it while workers hold permits "
            "would let the pool exceed its bound."
        ),
    ),
    SettingDescriptor(
        "workflow_max_iterations",
        "Workflow superstep cap",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Bound on declarative workflow supersteps. Clamped to at least 1 at use time.",
    ),
    SettingDescriptor(
        "workflow_http_timeout_ms",
        "Workflow HTTP timeout (ms)",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Per-request timeout for workflow HTTP actions. The host allowlist stays in .env.",
    ),
    SettingDescriptor(
        "teams_max_reply_chars",
        "Teams reply cap (characters)",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Longest reply posted back to a Teams conversation before truncation.",
    ),
    # Teams meeting summarization bounds (PRP-0140). `runtime` by measurement: the
    # meeting pipeline reads all three inside the job coroutine, so an assignment
    # reaches the next run with no rebuild and no restart. They live in `limits`
    # rather than an eighth group, next to teams_max_reply_chars.
    SettingDescriptor(
        "teams_meeting_output_dir",
        "Meeting summary folder",
        "limits",
        "str",
        SCOPE_RUNTIME,
        help=(
            "Folder for meeting summary JSON, RELATIVE to CODING_WORKSPACE_DIR. It is "
            "resolved through the CTR-0031 realpath jail, so a value that would escape "
            "the workspace fails the job rather than writing outside it."
        ),
    ),
    SettingDescriptor(
        "teams_meeting_transcript_max_wait_seconds",
        "Transcript wait limit (seconds)",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="How long to keep polling for a transcript before giving up. Graph publishes it minutes after a meeting ends.",
    ),
    SettingDescriptor(
        "teams_meeting_transcript_poll_seconds",
        "Transcript poll interval (seconds)",
        "limits",
        "int",
        SCOPE_RUNTIME,
        help="Delay between transcript polls. Clamped to a 5 second floor at use time.",
    ),
    SettingDescriptor(
        "ontology_max_file_bytes",
        "Ontology file cap (bytes)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help="Largest ontology document accepted.",
    ),
    SettingDescriptor(
        "ontology_tool_max_triples",
        "Ontology query triple cap",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help="CONSTRUCT results beyond this are truncated with a note to the model.",
    ),
    SettingDescriptor(
        "ontology_query_cache_mb",
        "Ontology query cache (MiB)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help=(
            "Memory kept for loaded ontologies so repeated searches answer at once. "
            "Least recently used ontologies are dropped first. 0 turns the cache off."
        ),
        min=0,
        max=16384,
    ),
    SettingDescriptor(
        "ontology_history_keep_recent",
        "Ontology history: recent versions kept",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help="How many of the newest backups of each ontology are always kept.",
        min=1,
        max=500,
    ),
    SettingDescriptor(
        "ontology_history_keep_days",
        "Ontology history: days kept",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help=(
            "One version per day is also kept for this many days. Deleted ontologies stay "
            "restorable for this many days."
        ),
        min=0,
        max=3650,
    ),
    SettingDescriptor(
        "ontology_history_max_mb",
        "Ontology history: size limit per ontology (MiB)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help="Oldest backups are removed while an ontology's history is larger. The newest is always kept. 0 = no limit.",
        min=0,
        max=65536,
    ),
    SettingDescriptor(
        "ontology_query_include_imports",
        "Ontology search includes imports",
        "ontology",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "Searches, natural-language questions and the agent tool also answer from the "
            "ontologies an ontology imports (owl:imports, resolved in the catalog). The Search "
            "pane's Include imports switch starts with this value."
        ),
    ),
    SettingDescriptor(
        "ontology_imports_max_ontologies",
        "Ontology imports: ontologies loaded",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help="Most imported ontologies followed for one ontology (the whole import closure).",
        min=1,
        max=200,
    ),
    SettingDescriptor(
        "ontology_imports_max_mb",
        "Ontology imports: total size (MiB)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help="Largest total size of the imported files followed for one ontology.",
        min=1,
        max=1024,
    ),
    # PRP-0209 (CTR-0198, UDR-0191 D8): RDFS entailment input bound.
    SettingDescriptor(
        "ontology_entailment_max_triples",
        "Ontology RDFS entailment: largest input (statements)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help=(
            "Largest number of stated statements (imports included) RDFS entailment accepts. It is "
            "computed in the background after each save: about 13 seconds for 100,000 statements "
            "(more with named graphs); larger ontologies are refused with a message."
        ),
        min=100,
        max=1_000_000,
    ),
    # PRP-0210 (CTR-0198, UDR-0192 D7 / D8): OWL 2 RL entailment input and output bounds.
    SettingDescriptor(
        "ontology_owl_rl_max_triples",
        "Ontology OWL 2 RL entailment: largest input (statements)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help=(
            "Largest number of stated statements (imports included) OWL 2 RL entailment accepts. It "
            "is computed in the background after each save: about 20-50 seconds for 10,000 "
            "statements (more with named graphs or owl:sameAs); larger ontologies are refused with "
            "a message."
        ),
        min=100,
        max=1_000_000,
    ),
    SettingDescriptor(
        "ontology_owl_rl_max_inferred_ratio",
        "Ontology OWL 2 RL entailment: largest output (inferred per stated statement)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help=(
            "A search with OWL 2 RL entailment is refused when the inferred statements exceed this "
            "many per stated statement -- usually because owl:sameAs copies every statement of one "
            "name to the other. The reasoner has run by then; the refusal keeps memory and answers "
            "small and is remembered until a file changes."
        ),
        min=2,
        max=10_000,
    ),
    # PRP-0211 (CTR-0198, UDR-0193 D3-D9): search workers and time limits, row bound,
    # entailment computed after every write.
    SettingDescriptor(
        "ontology_query_workers",
        "Ontology search worker processes",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help=(
            "Ontology searches (Ontology screen and agent) run in this many background processes, "
            "so a search that runs too long can be stopped. They share the query cache. 0 runs "
            "searches inside the server process as before, without time limits."
        ),
        min=0,
        max=8,
    ),
    SettingDescriptor(
        "ontology_query_timeout_seconds",
        "Ontology screen: search time limit (seconds)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help=(
            "A SPARQL or natural-language search from the Ontology screen is stopped after this "
            "many seconds (waiting included; the model's SPARQL generation is not counted). "
            "0 = no limit."
        ),
        min=0,
        max=600,
    ),
    SettingDescriptor(
        "ontology_tool_timeout_seconds",
        "Agent ontology_query tool: time limit (seconds)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help=(
            "A search the agent runs with the ontology_query tool is stopped after this many "
            "seconds and the agent is told to ask a narrower question. 0 = no limit."
        ),
        min=0,
        max=600,
    ),
    SettingDescriptor(
        "ontology_query_max_rows",
        "Ontology screen: largest search result (rows)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help="SELECT rows and CONSTRUCT triples shown by a search on the Ontology screen; the rest is cut off.",
        min=10,
        max=100_000,
    ),
    SettingDescriptor(
        "ontology_entailment_precompute",
        "Ontology: compute entailment after each save",
        "ontology",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "After every save, RDFS and OWL 2 RL entailment are computed in the background (a "
            "Pipeline Job), so searches with entailment answer at once. Off: they are computed "
            "when a search first asks for them."
        ),
    ),
    SettingDescriptor(
        "ontology_entailment_build_timeout_seconds",
        "Ontology: entailment computation time limit (seconds)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help="A background entailment computation that runs longer than this is stopped and reported.",
        min=10,
        max=3_600,
    ),
    # PRP-0212 (UDR-0194 D5, D8, D13): SHACL validation bounds.
    SettingDescriptor(
        "ontology_shacl_max_triples",
        "Ontology SHACL validation: largest data (statements)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help=(
            "Largest number of data statements (stated plus inferred, imports included) SHACL "
            "validation accepts. It runs in the background after each save: about 12 seconds for "
            "100,000 statements with simple shapes; larger data is reported as too large."
        ),
        min=1_000,
        max=1_000_000,
    ),
    SettingDescriptor(
        "ontology_shacl_max_results",
        "Ontology SHACL validation: results kept per version",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help="Validation results stored for each ontology version (the counts stay exact).",
        min=100,
        max=100_000,
    ),
    SettingDescriptor(
        "ontology_shacl_build_timeout_seconds",
        "Ontology SHACL validation: time limit (seconds)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help="A background SHACL validation that runs longer than this is stopped and reported.",
        min=10,
        max=3_600,
    ),
    SettingDescriptor(
        "ontology_shacl_strict_timeout_seconds",
        "Ontology SHACL strict mode: check time limit (seconds)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help=(
            "In strict mode a save is validated before it is written. A check that does not "
            "finish within this time lets the save through with a notice."
        ),
        min=5,
        max=600,
    ),
    SettingDescriptor(
        "ontology_table_max_rows",
        "Ontology table import: data rows (max)",
        "ontology",
        "int",
        SCOPE_RUNTIME,
        help=(
            "A CSV / TSV file imported into an ontology (Data view, Import table) may hold at most "
            "this many data rows; a larger file is refused with its row count."
        ),
        min=100,
        max=100_000,
    ),
    SettingDescriptor(
        "ontology_iri_base",
        "Ontology IRI base",
        "ontology",
        "str",
        SCOPE_RUNTIME,
        help=(
            "Namespace for NEW ontologies, for example https://kg.example.com/ (absolute http(s), ending "
            "with '/'). With your own base an ontology can get a short name: https://kg.example.com/plant, "
            "its terms .../plant#Pump, its individuals .../plant/id/P-101. Existing ontologies keep their "
            "IRIs. Use a domain your organization controls."
        ),
    ),
    # ---- Schedule (runtime) -----------------------------------------------
    SettingDescriptor(
        "cron_tick_seconds",
        "Scheduler tick (seconds)",
        "schedule",
        "int",
        SCOPE_RUNTIME,
        help="How often the scheduler wakes to check due jobs. Clamped to 5..3600 at use time.",
    ),
    SettingDescriptor(
        "cron_grace_window_seconds",
        "Missed-run grace window (seconds)",
        "schedule",
        "int",
        SCOPE_RUNTIME,
        help="How late a missed run may still fire after a restart or a paused loop.",
    ),
    SettingDescriptor(
        "cron_run_timeout_seconds",
        "Run timeout (seconds)",
        "schedule",
        "int",
        SCOPE_RUNTIME,
        help="Wall-clock cap on a single scheduled run's subprocess.",
    ),
    SettingDescriptor(
        "cron_timezone",
        "Scheduler timezone",
        "schedule",
        "str",
        SCOPE_RUNTIME,
        help="IANA timezone name for cron expressions. Empty uses the host's local timezone.",
    ),
    SettingDescriptor(
        "cron_output_max_bytes",
        "Run log cap (bytes)",
        "schedule",
        "int",
        SCOPE_RUNTIME,
        help="Cap per captured stdout/stderr log of a scheduled run.",
    ),
    # ---- Agent Skills (PRP-0165 amendment, UDR-0149) ------------------------
    # The parent/child links below are assigned by MEASUREMENT, not by topic
    # (UDR-0149 D4): a child is a key the backend stops READING when the switch
    # is off. The catalog file and the state file are deliberately NOT children
    # -- browsing the catalog and persisting the enable/disable selection both
    # keep working with installation switched off, so greying those rows out
    # would describe a dependency that does not exist.
    SettingDescriptor(
        "skill_install_enabled",
        "Skill installation",
        "skills",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "Master switch for the WRITE side of Agent Skills: catalog refresh, install, "
            "reinstall and uninstall. Browsing what is installed keeps working when it is "
            "off."
        ),
    ),
    SettingDescriptor(
        "skill_catalog_file",
        "Catalog file",
        "skills",
        "str",
        SCOPE_RUNTIME,
        help=(
            "Where the catalog snapshot is written. A relative path resolves under "
            "SKILLS_DIR, so mounting that one directory covers it. Read whether or not "
            "installation is enabled."
        ),
    ),
    SettingDescriptor(
        "skill_state_file",
        "Install ledger file",
        "skills",
        "str",
        SCOPE_RESTART,
        help=(
            "Where the install ledger and the enable/disable selection are written. A "
            "relative path resolves under SKILLS_DIR. Restart-scoped because the "
            "selection is applied ONCE, before the first agent is built: pointing at a "
            "different file changes where writes land, not what is in effect."
        ),
    ),
    SettingDescriptor(
        "skill_catalog_sources_file",
        "Source table file",
        "skills",
        "str",
        SCOPE_RUNTIME,
        parent="skill_install_enabled",
        help=(
            "Path to a JSON file REPLACING the built-in source table (openai, anthropic, "
            "huggingface, gstack, nvidia). Empty uses the built-in table. The file must "
            "already exist on the server: this names one, it does not carry one."
        ),
    ),
    SettingDescriptor(
        "skill_url_sources_enabled",
        "Sources added by URL",
        "skills",
        "bool",
        SCOPE_RUNTIME,
        parent="skill_install_enabled",
        help=(
            "Lets administrators add skill sources by URL (GitHub). Off keeps only the "
            "curated source table; sources already added are kept but neither refreshed "
            "nor installed from."
        ),
    ),
    SettingDescriptor(
        "skill_source_github_token",
        "GitHub token",
        "skills",
        "str",
        SCOPE_RUNTIME,
        parent="skill_install_enabled",
        secret=True,
        help=(
            "Optional token for the catalog refresh, raising GitHub's 60 requests/hour "
            "limit for anonymous callers. Never returned by this API once set; leave the "
            "masked value alone to keep it, or clear the field to remove it."
        ),
    ),
    SettingDescriptor(
        "skill_source_timeout_seconds",
        "Source request timeout (seconds)",
        "skills",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=300,
        parent="skill_install_enabled",
        help="Per-request timeout when listing or downloading from a source.",
    ),
    SettingDescriptor(
        "skill_install_max_bytes",
        "Install size cap (bytes)",
        "skills",
        "int",
        SCOPE_RUNTIME,
        min=65_536,
        max=1_073_741_824,
        parent="skill_install_enabled",
        help="Total extracted bytes allowed for ONE skill. An over-cap download is refused before anything is written.",
    ),
    SettingDescriptor(
        "skill_install_max_files",
        "Install file-count cap",
        "skills",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=100_000,
        parent="skill_install_enabled",
        help="Number of files allowed for ONE skill. An over-cap download is refused before anything is written.",
    ),
    # ---- Computer Use (PRP-0189, UDR-0171) ---------------------------------------
    # Tuning only. The gate COMPUTER_USE_ENABLED, the target allowlist and the secrets
    # file stay in .env (UDR-0120 D1) and deliberately have no descriptor. Every key is
    # read per tool call, so all are SCOPE_RUNTIME.
    SettingDescriptor(
        "computer_use_window_size",
        "Target window size",
        "computer_use",
        "enum",
        SCOPE_RUNTIME,
        enum=("1920x1080", "1600x900", "1440x900", "1366x768", "1280x800", "1280x720", "none"),
        help=(
            "computer_focus_window resizes the target to this (clamped to its monitor's work area), so screenshots "
            "have a stable geometry. 'none' leaves the window as it is."
        ),
    ),
    SettingDescriptor(
        "computer_use_image_max_edge",
        "Screenshot long edge sent to the model (px)",
        "computer_use",
        "int",
        SCOPE_RUNTIME,
        min=640,
        max=1920,
        help=(
            "Screenshots are downscaled to at most this long edge. On Anthropic models they are further limited to "
            "what the service accepts without resizing, so click coordinates stay exact."
        ),
    ),
    SettingDescriptor(
        "computer_use_ui_elements_max",
        "UI elements per screenshot",
        "computer_use",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=300,
        help="UI Automation elements listed with each screenshot as click targets. 0 turns the list off.",
    ),
    SettingDescriptor(
        "computer_use_change_threshold_bp",
        "Change threshold (basis points)",
        "computer_use",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=5000,
        help="Share of screen blocks that must change to count as 'changed', in 1/100 of a percent (20 = 0.2%).",
    ),
    SettingDescriptor(
        "computer_use_stable_ms",
        "Stable after (ms)",
        "computer_use",
        "int",
        SCOPE_RUNTIME,
        min=100,
        max=3000,
        help="The screen counts as settled once nothing changed for this long. No fixed sleep is used anywhere.",
    ),
    SettingDescriptor(
        "computer_use_change_timeout_ms",
        "Wait timeout (ms)",
        "computer_use",
        "int",
        SCOPE_RUNTIME,
        min=500,
        max=30000,
        help="Default upper bound of every wait. A timed-out wait returns the current screen and lets the model decide.",
    ),
    SettingDescriptor(
        "computer_use_max_steps_per_batch",
        "Steps per batch",
        "computer_use",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=100,
        help="Upper bound of executed steps in one computer_perform_actions call, repeats expanded.",
    ),
    SettingDescriptor(
        "computer_use_max_cycles_per_turn",
        "Computer calls per turn",
        "computer_use",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=38,
        help="Upper bound of computer_* calls in one reply (kept below the framework's 40 model round trips).",
    ),
    SettingDescriptor(
        "computer_use_keep_images",
        "Screenshots kept in context",
        "computer_use",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=3,
        help="Older screenshots of the same reply are replaced by a placeholder before each model call.",
    ),
    SettingDescriptor(
        "computer_use_overlay",
        "Glow around the controlled window",
        "computer_use",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "While the agent controls a window, a soft glow surrounds it so you can see which window is in use. "
            "It never appears in the agent's screenshots."
        ),
    ),
    # ---- CodeAct (runtime -- read by the provider's before_run) -------------
    # PRP-0193 / UDR-0175 D5: a GATE in this store, allowed by UDR-0149's condition --
    # the floor it protects is enforced where the store cannot reach: the sandbox has
    # no filesystem, network or OS in code, and every write here is CTR-0083 gated. `runtime`, not `rebuild`: the provider is
    # attached unconditionally and decides per run, which is also what reaches the
    # cached harness runtimes an App Settings apply does not rebuild.
    SettingDescriptor(
        "codeact_enabled",
        "CodeAct compute sandbox",
        "codeact",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "Offer every agent the execute_code tool: a Python sandbox for exact arithmetic, dates, "
            "data shaping and regular expressions. It has no files, no network and no other tools."
        ),
    ),
    SettingDescriptor(
        "codeact_max_duration_secs",
        "Time limit per execution (s)",
        "codeact",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=60,
        parent="codeact_enabled",
        enabled_when=True,
        help="A snippet that runs longer is stopped and the agent gets a time-limit error.",
    ),
    SettingDescriptor(
        "codeact_max_memory_mb",
        "Memory limit per execution (MB)",
        "codeact",
        "int",
        SCOPE_RUNTIME,
        min=32,
        max=1024,
        parent="codeact_enabled",
        enabled_when=True,
        help="A snippet that allocates more is stopped and the agent gets a memory error.",
    ),
    # ---- Decision (runtime) -------------------------------------------------
    # PRP-0219 / UDR-0201 D5: bounds the decision_evaluate tool checks BEFORE it sends a
    # request, so an oversized call becomes a list of problems the agent can fix rather
    # than a 400 from the service. `runtime`: the tool reads them on every call.
    SettingDescriptor(
        "decision_max_questions",
        "Questions per call (max)",
        "decision",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=100,
        help="One decision_evaluate call may ask at most this many questions about the same input.",
    ),
    SettingDescriptor(
        "decision_max_choice_options",
        "Options per choice question (max)",
        "decision",
        "int",
        SCOPE_RUNTIME,
        min=2,
        max=200,
        help="A 'choice' question may list at most this many options (at least 2 are always required).",
    ),
    SettingDescriptor(
        "decision_max_score_levels",
        "Levels per score question (max)",
        "decision",
        "int",
        SCOPE_RUNTIME,
        min=2,
        max=101,
        help="A 'score' question may list at most this many levels, lowest first (at least 2 are always required).",
    ),
    SettingDescriptor(
        "decision_max_state_chars",
        "Input size per call (characters, max)",
        "decision",
        "int",
        SCOPE_RUNTIME,
        min=1_000,
        max=1_000_000,
        help=(
            "The text or JSON the questions are about may hold at most this many characters "
            "(JSON is counted as sent). A larger input is refused before any request."
        ),
    ),
    # ---- AI Discussion (PRP-0232, CTR-0274, UDR-0215 D9) -----------------------------
    # `runtime`: read when a discussion run is created and frozen into it (D9), so a save
    # reaches the next run without a restart and never changes a run that is under way.
    SettingDescriptor(
        "discussion_default_rounds",
        "Default discussion rounds",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=10,
        help=(
            "Rounds preselected in the New AI discussion dialog. One round = every participant speaks "
            "once. Never more than the maximum below."
        ),
    ),
    SettingDescriptor(
        "discussion_max_rounds",
        "Discussion rounds (max)",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=10,
        help="The highest number of rounds a discussion can be started with.",
    ),
    SettingDescriptor(
        "discussion_max_participants",
        "Participants (max)",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=2,
        max=6,
        help="How many AI participants one discussion may have (at least 2). The moderator is not counted.",
    ),
    SettingDescriptor(
        "discussion_token_budget",
        "Token budget per discussion",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=20_000,
        max=5_000_000,
        help=(
            "Total tokens one discussion run may use, every participant, moderator and advisory call "
            "included. When the next call would not fit, the discussion moves to its summary."
        ),
    ),
    SettingDescriptor(
        "discussion_summary_reserve_tokens",
        "Tokens kept for the summary",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=5_000,
        max=200_000,
        help="Part of the budget that the discussion may not spend, so the final summary can always be written.",
    ),
    SettingDescriptor(
        "discussion_turn_max_output_tokens",
        "Reply length per turn (tokens)",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=200,
        max=8_000,
        help=(
            "How long one participant reply may be. Asked of the model and used for the budget check; "
            "reasoning models get extra room for their reasoning on top."
        ),
    ),
    SettingDescriptor(
        "discussion_phase_timeout_seconds",
        "Time per phase (seconds)",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=60,
        max=3_600,
        help="Wall time of one phase (the opening, one round). When it runs out, the discussion moves to its summary.",
    ),
    SettingDescriptor(
        "discussion_advisory_threshold_percent",
        "Suggest-summarizing threshold (%)",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=50,
        max=95,
        help=(
            "When the decision model judges the points repeated or the goal covered with at least this "
            "probability, the moderator suggests summarizing. It is only a suggestion."
        ),
    ),
    # PRP-0234 (UDR-0217 D2 / D5): research tool bounds and the full report.
    SettingDescriptor(
        "discussion_tool_calls_per_turn",
        "Tool calls per turn",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=10,
        help=(
            "How many research tool calls (web search, documents, ontology) one participant turn may make. "
            "0 turns the tools off."
        ),
    ),
    SettingDescriptor(
        "discussion_tool_result_max_chars",
        "Tool result length (characters)",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=1_000,
        max=50_000,
        help="How much of one document or ontology result the participant sees; longer results are cut.",
    ),
    SettingDescriptor(
        "discussion_report_max_output_tokens",
        "Full report length (tokens)",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=1_000,
        max=32_000,
        help="How long the full report written after the summary may be.",
    ),
    # PRP-0235 (UDR-0218 D4): speaker selection when a discussion lets the decision model choose.
    SettingDescriptor(
        "discussion_selection_threshold_percent",
        "Speaker selection threshold (%)",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=99,
        help=(
            "In a discussion where the decision model chooses the speakers, the score a participant needs "
            "to speak in a round."
        ),
    ),
    SettingDescriptor(
        "discussion_selection_min_speakers",
        "Fewest speakers per round",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=6,
        help=(
            "The fewest participants who speak in a round when the decision model chooses; the best-scored are added."
        ),
    ),
    SettingDescriptor(
        "discussion_selection_max_skipped_rounds",
        "Rounds a participant may sit out",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=5,
        help="How many rounds in a row a participant may be left out before it is brought back to speak.",
    ),
    # PRP-0236 (UDR-0219 D2-D4): code analysis of a workspace folder.
    SettingDescriptor(
        "discussion_code_map_max_tokens",
        "Code map size (tokens)",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=1000,
        max=30000,
        help="Size of the full code map that a participant with the Code tool gets. A larger map is cut.",
    ),
    SettingDescriptor(
        "discussion_code_map_summary_tokens",
        "Short code map size (tokens)",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=8000,
        help="Size of the short code map that the other participants and the moderator get. 0 = no map for them.",
    ),
    SettingDescriptor(
        "discussion_code_map_max_files",
        "Files in the code map",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=100,
        max=50000,
        help="How many files of the code folder are listed in the code map at most.",
    ),
    SettingDescriptor(
        "discussion_code_read_max_chars",
        "Code read per discussion (characters)",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=10000,
        max=2000000,
        help=(
            "Characters the Code tool may return in one discussion. When they are used up, the "
            "tool says so and the participants answer with what they have."
        ),
    ),
    # PRP-0262 (UDR-0243 D1): the longest input the person may send to a waiting discussion.
    SettingDescriptor(
        "discussion_input_max_chars",
        "Input length per answer (characters)",
        "discussion",
        "int",
        SCOPE_RUNTIME,
        min=1_000,
        max=200_000,
        help=(
            "The longest text the person may send to a waiting discussion in one answer or question. "
            "Every input is repeated in each later turn, so long inputs use the token budget faster."
        ),
    ),
    # ---- OpenAI-compatible API (runtime; PRP-0252, UDR-0233) -------------------
    # Read per request by app.openai_api.router; /v1/responses only (D6). Every default
    # reproduces the behavior before PRP-0252 (D7).
    SettingDescriptor(
        "responses_max_output_tokens",
        "Output cap per model call (tokens)",
        "openai_api",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=128_000,
        help=(
            "Upper bound for max_output_tokens on /v1/responses. A smaller value from the caller is kept; "
            "a missing one gets this cap. 0 = no cap. It applies to each model call, so a turn that uses "
            "tools can spend it more than once. Reasoning models count their reasoning in it: set it too "
            "low and the answer can come back empty."
        ),
    ),
    SettingDescriptor(
        "responses_tool_output",
        "Tool output in responses",
        "openai_api",
        "enum",
        SCOPE_RUNTIME,
        enum=("full", "sources", "none"),
        help=(
            "full returns tool calls and their raw results. sources returns only the answer, with "
            "file_citation annotations for the documents rag_search retrieved (retrieved, not "
            "necessarily used). none returns only the answer. Stored sessions keep the full turn."
        ),
    ),
    SettingDescriptor(
        "responses_input_roles",
        "Accepted input roles",
        "openai_api",
        "enum",
        SCOPE_RUNTIME,
        enum=("passthrough", "user_only"),
        help=(
            "passthrough accepts input items as sent. user_only rejects with 400 any item that is not a "
            "user message (system, developer, assistant, tool items), so a caller cannot rewrite the "
            "instructions or plant a history. Continue a conversation with previous_response_id."
        ),
    ),
    # PRP-0256 / UDR-0237 D2, D10: both off by default (prior behavior).
    SettingDescriptor(
        "responses_reject_unknown_model",
        "Refuse unknown models",
        "openai_api",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "When on, a request whose model is not chatwalaau and not a configured model gets 400 "
            "model_not_found instead of running the default model. A key bound to an agent always "
            "accepts only chatwalaau or that agent's id."
        ),
    ),
    SettingDescriptor(
        "responses_session_retention_days",
        "Keep API conversations (days)",
        "openai_api",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=3650,
        help=(
            "Saved /v1/responses conversations not updated for this many days are deleted. 0 = keep "
            "them forever. Chats from the app are never touched. Temporary conversations follow "
            "TEMPORARY_CHAT_RETENTION_DAYS."
        ),
    ),
    # PRP-0258 / UDR-0239 D6, D7: decision routing of route "auto" (bound agents only).
    SettingDescriptor(
        "responses_route_timeout_seconds",
        "Routing timeout (seconds)",
        "openai_api",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=30,
        help=(
            'How long a request with route "auto" waits for the decision model before it gives up '
            "(no retry). On timeout the agent's on_error setting decides: search everything, or 503."
        ),
    ),
    SettingDescriptor(
        "responses_route_min_probability_percent",
        "Routing minimum probability (%)",
        "openai_api",
        "int",
        SCOPE_RUNTIME,
        min=1,
        max=100,
        help=(
            'A request with route "auto" uses the chosen route only when the decision model gives it at '
            "least this probability; below it, the agent's low_confidence setting decides. An agent's "
            "routing.min_probability overrides this default."
        ),
    ),
    # ---- OpenAI-compatible API limits (runtime; PRP-0254, UDR-0235) ------------
    # Read per request by app.openai_api.quota; /v1/responses only (D1). 0 = no limit,
    # so every default keeps the behavior before PRP-0254 (D4).
    SettingDescriptor(
        "responses_requests_per_minute",
        "Requests per minute",
        "openai_api_limits",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=100_000,
        help="Requests admitted in any 60 seconds, all callers together. Over it: 429 rate_limit_exceeded. 0 = no limit.",
    ),
    SettingDescriptor(
        "responses_requests_per_day",
        "Requests per day",
        "openai_api_limits",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=100_000_000,
        help="Requests admitted per calendar day in the limit time zone. Over it: 429 insufficient_quota. 0 = no limit.",
    ),
    SettingDescriptor(
        "responses_requests_per_month",
        "Requests per month",
        "openai_api_limits",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=1_000_000_000,
        help="Requests admitted per calendar month in the limit time zone. 0 = no limit.",
    ),
    SettingDescriptor(
        "responses_input_tokens_per_day",
        "Input tokens per day",
        "openai_api_limits",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=100_000_000_000,
        help=(
            "Input tokens (uncached + cache creation, plus cache reads when counted) per day. A request is "
            "refused once the day has reached it; the turns already running may finish above it. 0 = no limit."
        ),
    ),
    SettingDescriptor(
        "responses_input_tokens_per_month",
        "Input tokens per month",
        "openai_api_limits",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=1_000_000_000_000,
        help="Input tokens per calendar month. 0 = no limit.",
    ),
    SettingDescriptor(
        "responses_output_tokens_per_day",
        "Output tokens per day",
        "openai_api_limits",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=100_000_000_000,
        help=(
            "Output tokens (reasoning included) per day. Output costs several times more than input, so it has "
            "its own limit. 0 = no limit."
        ),
    ),
    SettingDescriptor(
        "responses_output_tokens_per_month",
        "Output tokens per month",
        "openai_api_limits",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=1_000_000_000_000,
        help="Output tokens per calendar month. 0 = no limit.",
    ),
    SettingDescriptor(
        "responses_total_tokens_per_day",
        "Total tokens per day",
        "openai_api_limits",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=100_000_000_000,
        help="Input plus output tokens per day. 0 = no limit.",
    ),
    SettingDescriptor(
        "responses_total_tokens_per_month",
        "Total tokens per month",
        "openai_api_limits",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=1_000_000_000_000,
        help="Input plus output tokens per calendar month. 0 = no limit.",
    ),
    SettingDescriptor(
        "responses_max_concurrent",
        "Concurrent requests",
        "openai_api_limits",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=1_000,
        help=(
            "Requests running at the same time. It also bounds how far a token limit can be exceeded: at most "
            "this many turns are in flight when the limit is reached. 0 = no limit."
        ),
    ),
    SettingDescriptor(
        "responses_max_input_chars",
        "Input size (characters)",
        "openai_api_limits",
        "int",
        SCOPE_RUNTIME,
        min=0,
        max=10_000_000,
        help=(
            "Characters of input text per request, including the stored history of previous_response_id. "
            "Over it: 400 input_too_large, before any token is spent. 0 = no limit."
        ),
    ),
    SettingDescriptor(
        "responses_count_cache_reads",
        "Count cache reads as input",
        "openai_api_limits",
        "bool",
        SCOPE_RUNTIME,
        help="Count prompt-cache reads toward the input and total token limits. They are billed lower; counting them is the safe side.",
    ),
    SettingDescriptor(
        "responses_limit_timezone",
        "Limit time zone",
        "openai_api_limits",
        "str",
        SCOPE_RUNTIME,
        help="IANA time zone in which the day and month limits reset, for example Asia/Tokyo. Default UTC.",
    ),
    # ---- Chat sharing (PRP-0288, CTR-0300, UDR-0268 D5) ---------------------
    # Gates whose floor is enforced elsewhere (UDR-0149): every write to this store is
    # CTR-0083 gated, and the feature itself stays behind CHAT_SHARING_ENABLED in .env.
    SettingDescriptor(
        "share_users_allowed",
        "Users may share chats",
        "sharing",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "Let people with the Entra role User create read-only links to their chats. Off: only Admins (and ID/"
            "password, API keys, this machine) can share. Existing links keep working until stopped."
        ),
    ),
    SettingDescriptor(
        "share_public_allowed",
        "Allow public links",
        "sharing",
        "bool",
        SCOPE_RUNTIME,
        help=(
            "Allow links that anyone who has them can open. Off: new links need an access key. Existing public "
            "links keep working until stopped or expired."
        ),
    ),
)


_BY_KEY: dict[str, SettingDescriptor] = {d.key: d for d in DESCRIPTORS}

# Predecessor key -> successor descriptor key (UDR-0120 D7). Empty today; an entry
# appears only when a key is renamed, and the predecessor is then permanently
# reserved (never reused for a different meaning).
RENAMED_FROM: dict[str, str] = {d.renamed_from: d.key for d in DESCRIPTORS if d.renamed_from}

# Keys that once existed here and were RETIRED outright -- no successor, the
# behaviour is gone (UDR-0120 D7). Listing one is what lets the key-removal
# invariant test tell a deliberate retirement from an accidental deletion; the
# test fails on a key that vanishes from DESCRIPTORS without landing here or in
# RENAMED_FROM. A retired name is permanently reserved and MUST NOT be reused for
# a different meaning, exactly like a retired ANCA ID.
RETIRED_KEYS: frozenset[str] = frozenset(
    {
        # PRP-0163 / UDR-0141 D1: the compaction strategy PICKER is gone. The
        # Prompt lane runs one fixed two-stage pipeline and the only decision
        # left is whether it runs at all (`compaction_enabled`). Not a rename:
        # the successor is a boolean with a different meaning, so the value is
        # absorbed by `app.app_settings.store` rather than carried across.
        "compaction_strategy",
        # PRP-0184 / UDR-0166 D7: the Anthropic max_tokens FLOOR is gone. The
        # per-effort tier (app.providers.base.EFFORT_MAX_OUTPUT_TOKENS) is the value
        # now, for both reasoning families. Not a rename: there is no successor key,
        # because the budget is no longer operator-tunable at all -- a raised floor
        # silently flattened the ladder, giving `low` the same budget as `max`.
        "anthropic_max_tokens",
        # PRP-0241 / UDR-0222 D7: the speech MODELS are catalog offerings. Not renames:
        # each value moves to an offering field (or, for the two voices, is absorbed into
        # `tts_voice` by app.app_settings.store), and app.speech_migration names the successor.
        "tts_provider",
        "tts_model_id",
        "tts_voice_id",
        "tts_realtime_deployment",
        "tts_realtime_voice",
        "whisper_deployment_name",
        "whisper_model_kind",
        "whisper_realtime_connection_deployment",
        "azure_openai_realtime_api_version",
    }
)


def descriptor(key: str) -> SettingDescriptor | None:
    """Return the descriptor for a settings key, or None when it is unknown."""
    return _BY_KEY.get(key)


def mask_if_secret(key: str, value: Any) -> Any:
    """Return what may leave the process for this key (UDR-0149 D2).

    A secret becomes the mask when set and the empty string when not; every other
    key is returned untouched. ONE helper because there is more than one outward
    path -- the CTR-0199 GET, `chatwalaau settings list`, and the migrate dry run
    -- and a credential that is masked on the API but printed by the CLI is not
    masked at all.
    """
    desc = _BY_KEY.get(key)
    if desc is None or not desc.secret:
        return value
    return SECRET_MASK if str(value or "").strip() else ""


def known_keys() -> frozenset[str]:
    """Every key the store owns. Anything else in the file is an unknown key (D5)."""
    return frozenset(_BY_KEY)


def default_for(key: str) -> Any:
    """Derive a key's default from ``Settings`` -- never from the descriptor (D4).

    Raises KeyError for a key that is not a ``Settings`` field, which is a
    programming error the invariant tests catch before it ships.
    """
    return Settings.model_fields[key].default


def annotation_for(key: str) -> Any:
    """The declared type of a key, used to coerce operator input (D4)."""
    return Settings.model_fields[key].annotation


def is_active(
    key: str,
    values: Mapping[str, Any],
    *,
    index: Mapping[str, SettingDescriptor] | None = None,
) -> bool:
    """Whether ``key``'s control is ACTIVE under ``values`` (UDR-0142 D1).

    A row is active when EVERY link from it to a root descriptor is satisfied,
    where a link is satisfied when the parent's effective value equals the
    child's ``enabled_when``. Chains of arbitrary depth resolve, because a child
    that is itself a parent already exists in the registry's shape (the memory
    group's identity -> extraction -> interval line).

    The GUI mirrors this in TypeScript against FORM state rather than calling a
    server-computed flag (D3): the operator expects a child to grey out the
    instant the parent toggle moves, which is before any save, and a flag
    derived from persisted state would be wrong for exactly that interval. This
    function is the normative definition the mirror is checked against, and the
    entry point for a non-GUI consumer.

    ``index`` overrides the live registry, which is what lets the invariant
    tests resolve a synthetic chain. ``values`` supplies a key's value; a key it
    omits falls back to the derived default, so passing a partial document
    resolves the same way applying it would.
    """
    table = _BY_KEY if index is None else index
    seen: set[str] = {key}
    current = table.get(key)

    while current is not None and current.parent is not None:
        parent = table.get(current.parent)
        # An unknown parent is caught by invariant I1 before it can ship. At
        # runtime, treat the link as satisfied rather than greying a row out for
        # a reason nothing on the screen can explain.
        if parent is None:
            return True
        effective = values[parent.key] if parent.key in values else default_for(parent.key)
        # An `enum` parent may declare string options for an int-typed field
        # (the audio rates), so compare enum links as text. A `bool` parent
        # compares exactly.
        matched = (
            str(effective) == str(current.enabled_when) if parent.type == "enum" else effective == current.enabled_when
        )
        if not matched:
            return False
        if parent.key in seen:
            # Cycles cannot ship (invariant I2); refuse to spin if one ever does.
            return True
        seen.add(parent.key)
        current = parent

    return True


def group_registry() -> list[dict[str, str]]:
    """Group descriptors for the App Settings screen's settings-item list (D8)."""
    return [{"key": g.key, "label": g.label, "description": g.description} for g in GROUPS]


def descriptor_registry() -> list[dict[str, Any]]:
    """Serialize the descriptors for the management API (CTR-0199 GET).

    ``default``, ``env_name``, and ``requires_restart`` are DERIVED here rather
    than stored on the descriptor (D4): the first from ``Settings``, the second
    from the key, the third from ``scope``. A stored copy of any of the three
    would be a second place to change when the first one moves.

    ``parent`` / ``enabled_when`` travel as declared. What does NOT travel is a
    computed ``active`` flag (UDR-0142 D3): it would describe persisted state and
    so be wrong while the operator is editing, and it would put a second source
    of truth beside a rule the client can apply to data it already holds.
    """
    return [
        {
            "key": d.key,
            "env_name": d.env_name,
            "label": d.label,
            "group": d.group,
            "type": d.type,
            "enum": list(d.enum) if d.enum else None,
            # Declared bounds travel to the GUI so the number input can carry
            # them, and so an operator can see the range BEFORE the save is
            # rejected. They are enforced server-side regardless (UDR-0141 D4)
            # -- the store is also written by the CLI and by hand.
            "min": d.min,
            "max": d.max,
            "scope": d.scope,
            "requires_restart": d.scope == SCOPE_RESTART,
            "help": d.help,
            "default": default_for(d.key),
            "deprecated": d.deprecated,
            "parent": d.parent,
            "enabled_when": d.enabled_when,
            "secret": d.secret,
        }
        for d in DESCRIPTORS
    ]


__all__ = [
    "DESCRIPTORS",
    "GROUPS",
    "RENAMED_FROM",
    "RETIRED_KEYS",
    "SCOPES",
    "SCOPE_REBUILD",
    "SCOPE_RESTART",
    "SCOPE_RUNTIME",
    "SECRET_MASK",
    "SettingDescriptor",
    "SettingGroup",
    "annotation_for",
    "default_for",
    "descriptor",
    "descriptor_registry",
    "group_registry",
    "is_active",
    "known_keys",
    "mask_if_secret",
]
