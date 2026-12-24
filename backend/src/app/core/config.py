import logging

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_logger = logging.getLogger(__name__)

# ---- Compaction bounds (CTR-0098 v4, PRP-0163, UDR-0141 D3/D4) -------------
# Declared here rather than inline so the Settings validator (load path), the
# App Settings descriptors (write path) and the tests all read ONE definition.
# A bound that is written down in two places is a bound that will disagree with
# itself -- the shape UDR-0140 D4 exists to prevent.
COMPACTION_BOUND_MIN = 1
COMPACTION_BOUND_MAX = 64

# 2K < N. N > K is what the measurement shows to be necessary and sufficient for
# tool rounds; the second K is the headroom for interim `assistant_text` groups,
# which stage (1) does not bound. The measured tolerance is exactly N - K - 1,
# so this rule states "the headroom is at least as large as the tool budget".
# How many skill contexts the PRP-0255 pin pass may keep (UDR-0236 D1). One
# definition for the descriptor (write path) and the validator (load path).
SKILL_CONTEXT_MAX_MIN = 1
SKILL_CONTEXT_MAX_MAX = 16

COMPACTION_RULE_TEXT = "2 * COMPACTION_KEEP_LAST_TOOL_CALL_GROUPS < COMPACTION_KEEP_LAST_GROUPS"


def compaction_bounds_satisfy_rule(keep_tool_call_groups: int, keep_groups: int) -> bool:
    """Whether the two compaction bounds satisfy `2K < N`."""
    return 2 * keep_tool_call_groups < keep_groups


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_host: str = "127.0.0.1"
    app_port: int = 8000
    app_debug: bool = False  # FastAPI docs/redoc/openapi debug mode
    frontend_dist: str = "../frontend/dist"
    cors_allowed_origins: str = "http://localhost:5173"

    # ---- Application Settings Store (CTR-0198, PRP-0136, UDR-0120) ----
    # Path to the operator-owned application settings file (JSONC), resolved
    # against the working directory (mirroring MODEL_OFFERINGS_FILE /
    # MCP_CONFIG_FILE). It carries the runtime tuning knobs that used to live in
    # .env and is edited from the in-app App Settings screen (CTR-0176).
    #
    # It is the SOLE source for the keys it owns (UDR-0120 D2): a same-named
    # variable left in an operator's .env is IGNORED and named once in a startup
    # warning. Bootstrap paths, secrets, and feature gates are NOT eligible and
    # stay here in the env namespace (UDR-0120 D1).
    #
    # Empty disables the store entirely (every owned key falls back to the field
    # default below); a configured-but-missing file is NOT an error.
    app_settings_file: str = "app_settings.jsonc"

    # TLS / HTTPS (CTR-0054, PRP-0029)
    app_ssl_certfile: str = ""
    app_ssl_keyfile: str = ""

    # Azure OpenAI
    azure_openai_endpoint: str = ""

    # Azure OpenAI Authentication (PRP-0058, PRP-0059, UDR-0034)
    # When set, every Azure OpenAI client (MAF chat, image gen, STT, RAG)
    # authenticates with this API key instead of an Entra ID credential.
    # Default empty -> use the Entra ID lane selected by azure_credential_mode.
    # The helper module app.azure_credential reads this value (via os.environ
    # for cross-process compatibility with the batch MCP server).
    azure_openai_api_key: str = ""

    # Azure OpenAI Credential Mode (PRP-0059, UDR-0034)
    # Selects the Entra ID credential class used when AZURE_OPENAI_API_KEY
    # is unset. Allowed values (case-insensitive): cli, managed-identity,
    # default. Defaults to "cli" (AzureCliCredential, pre-PRP-0059
    # behaviour). "managed-identity" picks ManagedIdentityCredential for
    # Azure-hosted compute (App Service, Container Apps, AKS, Functions,
    # VM). "default" picks DefaultAzureCredential with the interactive
    # browser excluded for headless cloud containers. See CTR-0006 v18
    # and UDR-0034 decision log for the full four-way matrix.
    azure_credential_mode: str = "cli"

    # ---- Model Offering Catalog (CTR-0174, PRP-0109, UDR-0087) ----
    # Path to the operator-owned model offering catalog (JSONC). When the file
    # exists it is the SINGLE SOURCE OF TRUTH for model routing: each offering
    # self-describes provider / model_ref / endpoint / hosting / auth reference /
    # operations, and the legacy AZURE_OPENAI_MODELS / ANTHROPIC_MODELS /
    # OPENAI_MODELS / FOUNDRY_MODELS namespaces below are IGNORED for routing
    # (one startup warning enumerates them). When the file is ABSENT (the
    # default, since the file is not shipped) the legacy namespaces apply
    # byte-for-byte. Set to empty to force the legacy lane even if a file exists.
    # Secrets are never written in the file -- an offering references an env var
    # by NAME (api_key_env) or uses the shared Entra ID lanes (UDR-0087 D4).
    model_offerings_file: str = "model_offerings.jsonc"

    # ---- Model routing: Model Offering Catalog ONLY (PRP-0113, UDR-0094) ----
    # PRP-0113 / UDR-0094 retired the legacy env-namespace model ROUTING lane.
    # The per-provider model lists (AZURE_OPENAI_MODELS / ANTHROPIC_MODELS /
    # OPENAI_MODELS / FOUNDRY_MODELS), the ancient single-model fallback
    # (AZURE_OPENAI_RESPONSES_DEPLOYMENT_NAME), the global ANTHROPIC_HOSTING
    # switch, MODEL_MAX_CONTEXT_TOKENS, and the per-provider CHAT endpoint /
    # base_url / api-key fields (ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL /
    # ANTHROPIC_FOUNDRY_* / OPENAI_BASE_URL / FOUNDRY_PROJECT_ENDPOINT) were
    # REMOVED. Chat-model routing now comes SOLELY from model_offerings.jsonc,
    # where each offering self-describes provider / model_ref / endpoint /
    # base_url / hosting / context_window and references any api-key env var by
    # NAME (api_key_env). The Azure credential / endpoint substrate
    # (AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_KEY, AZURE_CREDENTIAL_MODE,
    # AZURE_TENANT_ID) is RETAINED, shared with image / RAG / STT / TTS and used
    # as the azure-openai offering fallback (UDR-0094 D6).

    # ANTHROPIC_MAX_TOKENS was REMOVED by PRP-0184 (UDR-0166 D7). The per-effort
    # tier (app.providers.base.EFFORT_MAX_OUTPUT_TOKENS) is now the value, not a
    # floor over it: a raised floor silently flattened the ladder, giving `low` the
    # same output budget as `max`. A stale key in an existing .env or App Service
    # configuration is IGNORED, never rejected.

    # Built-in (CORE) Prompt agent selection (PRP-0184, UDR-0166 D8). The bundled
    # Core agent has no YAML -- core_spec() synthesizes it -- and the active-agent
    # store is deliberately not persisted (UDR-0072 D7), so its model and effort
    # live here, as App Settings descriptors with rebuild scope (CTR-0198). Empty
    # means "inherit": no model preference (the catalog default applies) and no
    # effort override (the model family's default applies), which is byte-for-byte
    # the pre-PRP-0184 Core build.
    core_agent_model: str = ""
    core_agent_effort: str = ""
    # Structured output for the Built-in agent (UDR-0166 D10). "" => off. The schema
    # is stored as JSON TEXT because the settings store holds scalars; an unparsable
    # value degrades to "no explicit schema" (the provider's default schema applies)
    # rather than breaking the build.
    core_agent_output_format: str = ""
    core_agent_output_schema: str = ""
    # PRP-0187 / UDR-0169 D4: the Built-in agent image options (core_agent_image_*)
    # are removed; image output defaults live only on the catalog image offering.

    # OpenAI API key (OPENAI_API_KEY). RETAINED (UDR-0094 D6): consumed by image
    # generation (app.image_gen) and the RAG embedder plain-OpenAI path; also a
    # valid value for a chat offering's api_key_env reference.
    openai_api_key: str = ""

    # Web Search
    web_search_country: str = "US"

    # ---- Prompt Caching (CTR-0006 v24, PRP-0080, FEAT-0038 / UDR-0056) ----
    # Provider-agnostic input-token cost reduction. When enabled (default) each
    # provider marks its large, stable per-call prefix (system prompt + tool
    # schemas) as cacheable, so that prefix is billed once and re-read cheaply on
    # the many model calls of a single turn (e.g. a coding tool loop). Caching is
    # OUTPUT-TRANSPARENT: model outputs are identical with it on or off; only
    # billing / latency / the additive usage cache fields change. Set false to
    # restore the pre-PRP-0080 request shape (no cache_control, no cache key, no
    # usage cache fields).
    #   - azure-openai: caching is AUTOMATIC for prefixes >= 1024 tokens (no
    #     request rewrite either way); this provider is effectively pass-through.
    #   - anthropic: injects cache_control breakpoints on the system block + the
    #     tools array at request-assembly time (app.providers.anthropic).
    prompt_cache_enabled: bool = True

    # Anthropic prompt-cache TTL: "5m" (default, GA) or "1h" (extended cache,
    # adds the extended-cache-ttl-2025-04-11 beta). Unknown -> "5m" (validator
    # below). Only the anthropic provider consumes this; azure-openai ignores it.
    anthropic_prompt_cache_ttl: str = "5m"

    # Reasoning effort (PRP-0071, UDR-0047): the per-provider allowed list and
    # DEFAULT are fixed, code-owned constants served by the backend (azure-openai
    # -> medium, anthropic -> xhigh); see app.providers.{azure_openai,anthropic}.
    # The effort is selectable per message in the UI -- there is no env var for
    # it (decision: backend-managed default, not operator-configurable).

    # Session
    sessions_dir: str = ".sessions"

    # Chat sharing (CTR-0300, PRP-0288, UDR-0268). CHAT_SHARING_ENABLED is the gate (the Desktop launcher sets it
    # to false, D6); SHARES_DIR holds the share index, snapshots and copied images. The two App Settings refuse new
    # shares by Users and new Public shares (D5).
    chat_sharing_enabled: bool = True
    shares_dir: str = ".shares"
    share_users_allowed: bool = True
    share_public_allowed: bool = True

    # Token Usage Ledger (CTR-0200, PRP-0158 / UDR-0136 D1/D2). Append-only monthly
    # JSONL of token consumption. Deliberately its OWN directory and NOT a file under
    # SESSIONS_DIR: deleting a chat unlinks there, the Temporary Chat sweep unlinks
    # there on a timer, and chat export/import re-identifies what lives there -- a
    # billing record must survive all three. Retention is INDEFINITE and deliberately
    # not configurable (UDR-0136 D10): a retention knob's only function would be to
    # lose money history.
    usage_dir: str = ".usage"

    # Auto Session Title (CTR-0109, CTR-0006, PRP-0077 / UDR-0053). SESSION_TITLE_MODE
    # selects how a chat's sidebar title is set: "truncate" (default) keeps the
    # leading characters of the first user message (pre-PRP-0077 behavior,
    # byte-for-byte); "llm" upgrades it via a background task (CTR-0108) that
    # summarizes the first user message + first assistant reply, post-turn and
    # non-blocking (on failure the truncation title remains). The summarization
    # model is the catalog `roles.session_title` binding (PRP-0115 / UDR-0096); the
    # removed SESSION_TITLE_MODEL env var no longer applies. Unknown
    # SESSION_TITLE_MODE values are treated as "truncate".
    session_title_mode: str = "truncate"

    # Temporary Chat (CTR-0106, CTR-0006, PRP-0076 / UDR-0052 D4/D9).
    # Quarantine retention for ephemeral "incognito-style" conversations: a
    # Temporary Chat is stored in a separate .temporary/ directory (a sibling of
    # SESSIONS_DIR, never user-listed) for safety / abuse monitoring and is
    # auto-deleted after this many days. The whole feature has NO enable/disable
    # env var (always available, UDR-0052 D9); this retention period is the only
    # knob. <= 0 disables the sweep (entries kept indefinitely).
    temporary_chat_retention_days: int = 30

    # Folder-aware chat (PRP-0196, UDR-0178 D5). Two independent switches for the
    # /chat surface cue that shows which folder the open chat belongs to: an
    # edge-only glow in the folder's color, and a badge with the folder's name.
    # Store-owned App Settings (CTR-0198); the backend never reads them -- the SPA
    # reads them from GET /api/app-settings and treats any failure as "on".
    folder_glow_enabled: bool = True
    folder_badge_enabled: bool = True

    # User Preference Memory (CTR-0105, CTR-0006, PRP-0075 / UDR-0051 D12).
    # Master toggle for the Memory Block (Prompt Assembly slot #2): the rendered
    # .agent/USER.md snapshot, the inline memory tool, and per-session snapshot
    # capture. Default true. USER_PROFILE_ENABLED=false restores pre-PRP-0075
    # behavior byte-for-byte. USER_CHAR_LIMIT bounds the curated entries
    # (boilerplate excluded); an add/replace that would exceed it is rejected with
    # guidance to consolidate (UDR-0051 D7).
    user_profile_enabled: bool = True
    user_char_limit: int = 1375

    # User Memory Background Extraction (CTR-0117, CTR-0006, PRP-0079 /
    # UDR-0051 Phase 2, resolving D5). Opt-in background pass that distills a
    # conversation into durable user preferences and merges them into
    # .agent/USER.md through the EXISTING CTR-0105 guarded write (the same
    # secret/PII filter, USER_CHAR_LIMIT cap, and backup-on-write as the inline
    # tool). USER_MEMORY_EXTRACTION gates the feature and ALSO requires
    # USER_PROFILE_ENABLED=true; false is byte-for-byte pre-PRP-0079 (Phase 1)
    # behavior. PRP-0137 / UDR-0121 D4 changed the default false -> TRUE. It is
    # accepted because the pass is bounded on axes that did not exist when
    # UDR-0051 made it opt-in: the second gate above, the every-N-turns throttle
    # below, the temp_ exclusion, and an operator-chosen extraction
    # model. It remains PRIVACY-RELEVANT -- it writes durable facts about the user
    # to .agent/USER.md -- so the default change is announced as a behavioural
    # change, never folded into a list of improvements (D4). The extraction model is the catalog
    # `roles.user_memory_extraction` binding (PRP-0115 / UDR-0096); the removed
    # USER_MEMORY_EXTRACTION_MODEL env var no longer applies. The pass runs at most
    # once every USER_MEMORY_EXTRACTION_EVERY_N_TURNS new user turns (default 4;
    # clamped to >= 1 at use time) -- below the threshold the task is a cheap
    # no-op (no LLM call). temp_ chats never extract.
    user_memory_extraction: bool = True
    user_memory_extraction_every_n_turns: int = 4

    # Agent Curated Memory (CTR-0162 / CTR-0163, CTR-0006, PRP-0100 / UDR-0079).
    # A SECOND built-in file memory `.agent/MEMORY.md` -- the agent's own curated
    # notebook of durable, reusable, non-sensitive facts about the environment /
    # project / conventions / tool quirks -- stored as `§`-delimited entries and
    # rendered at Prompt Assembly slot #2b (after the User Profile). AGENT_MEMORY_ENABLED
    # is the master toggle (default true, matching USER_PROFILE_ENABLED): it gates the
    # <agent-memory> block, the inline manage_memory tool, the per-turn like UI/API,
    # and per-session snapshot capture. false restores pre-PRP-0100 behavior
    # byte-for-byte. An EMPTY MEMORY.md injects NO block, so a fresh install with the
    # default-on toggle has an unchanged per-session prompt until a first entry is
    # curated (UDR-0079 D8). MEMORY_CHAR_LIMIT bounds the serialized memory body
    # (default 2200); an over-cap add/modify is rejected with guidance to
    # remove/consolidate. The background reconcile model for the like pass (CTR-0163)
    # is the catalog `roles.agent_memory_curation` binding (PRP-0115 / UDR-0096); the
    # removed AGENT_MEMORY_CURATION_MODEL env var no longer applies. The file path is
    # fixed (not an env var).
    agent_memory_enabled: bool = True
    memory_char_limit: int = 2200

    # Built-in Memory Editor (CTR-0166, CTR-0006, PRP-0101 / UDR-0080 D4). The
    # human-facing Memory Management portal edits the three fixed `.agent/*.md`
    # files (IDENTITY / USER / MEMORY). The per-file character cap is enforced on a
    # save: USER_CHAR_LIMIT (1375) and MEMORY_CHAR_LIMIT (2200) already exist;
    # IDENTITY_CHAR_LIMIT bounds `.agent/IDENTITY.md` so all three carry the same
    # "backup + cap" guard. Identity is Prompt Assembly slot #1 injected into every
    # request, so a generous-but-present cap bounds prompt bloat. The file PATH stays
    # fixed (not an env var). The operator write skips the agent-facing secret/PII
    # filter (backup + cap only, UDR-0080 D2).
    identity_char_limit: int = 4000

    # Prompt Dump (debug / observability, CTR-0006 / CTR-0009). When
    # PROMPT_DUMP_ENABLED (default false), each AG-UI run writes the fully assembled
    # system prompt (Identity + User Profile + Agent Memory + capability guidance)
    # and the input messages to a timestamped file under PROMPT_DUMP_DIR (default
    # ".prompts") so operators can inspect the exact prompt state per run. The prompt
    # CONTENT goes ONLY to the file; logs emit metadata (path, sizes, injection flags)
    # but never the full prompt body. Best-effort: a write failure logs a WARNING and
    # never blocks the chat. Default false -> no files written, no behavior change.
    prompt_dump_enabled: bool = False
    prompt_dump_dir: str = ".prompts"

    # File Upload
    upload_dir: str = ".uploads"

    # Attached PDF handling (CTR-0009, PRP-0116, UDR-0099).
    # An attached PDF is given to the LLM as context, like an image. How:
    #   auto (default): NATIVE document attachment for providers whose connector
    #     supports it (azure-openai / openai / foundry -> sent as a Responses
    #     `input_file`); TEXT extraction for others (anthropic connector drops
    #     non-image data, so its PDF text is extracted instead).
    #   native: always attach the raw PDF (only for a provider that supports it).
    #   text: always extract the PDF text (safe fallback, e.g. if a deployment
    #     rejects `input_file`).
    pdf_attach_mode: str = "auto"
    # Character cap on TEXT-extracted PDF content (text/anthropic path). Text
    # beyond it is truncated with a `truncated="true"` marker (the
    # CODING_FILE_READ_MAX_BYTES precedent).
    pdf_inline_max_chars: int = 20000

    # PRP-0260 / UDR-0241 D3: after a Prompt-agent attempt that searched the web with the
    # hosted tool and was refused, answer once more without web search (Q1: on by default).
    web_search_refusal_fallback: bool = True
    # PRP-0268 / UDR-0249 D1: a Prompt-agent turn whose stream the provider cut after output
    # starts again once when every local tool it called only read (Q1: on by default).
    stream_interrupted_restart: bool = True
    # PRP-0291 / UDR-0271 D5: chats run from the SPA are told they may answer with an OpenUI visual block
    # (CTR-0302). Q4: on by default; harness agents use their YAML openUI.enabled instead.
    openui_enabled: bool = True

    # Session Export/Import (CTR-0015, CTR-0006, PRP-0084 / UDR-0062 D5).
    # Maximum accepted size (bytes) of an uploaded chat import bundle (.zip).
    # Bounds the compressed upload; the import path additionally enforces an
    # internal uncompressed-total and entry-count cap (zip-bomb defense).
    session_import_max_bytes: int = 26_214_400  # 25 MiB

    # Model context window: removed (PRP-0113, UDR-0094 D5). The per-model
    # context limit is now an offering's `context_window` in model_offerings.jsonc,
    # defaulting to app.models_catalog.DEFAULT_CONTEXT_WINDOW (128000) when unset.

    # Speech models (PRP-0241, UDR-0222): the STT and TTS MODELS are the catalog's
    # `transcription` and `speech` offerings (provider, deployment / model id, endpoint,
    # key reference, transport, connection deployment, api-version). The former
    # WHISPER_DEPLOYMENT_NAME / WHISPER_MODEL_KIND / WHISPER_REALTIME_CONNECTION_DEPLOYMENT
    # / AZURE_OPENAI_REALTIME_API_VERSION / TTS_PROVIDER / TTS_MODEL_ID / TTS_VOICE_ID /
    # TTS_REALTIME_DEPLOYMENT / TTS_REALTIME_VOICE / ELEVENLABS_API_KEY fields were
    # REMOVED; the ElevenLabs key stays in .env and is referenced by the speech
    # offering's `api_key_env`. What remains here is how speech SOUNDS (application
    # settings, speech group, runtime scope -- read on each request).

    # Realtime API input audio sample rate in Hz for the realtime transcription lane.
    # The browser MediaRecorder Opus stream is resampled to this rate before
    # `input_audio_buffer.append`. Allowed values: 16000, 24000.
    whisper_realtime_audio_rate: int = 24000

    # The voice of the speech offering (UDR-0222 D5): an ElevenLabs voice id, or an
    # Azure Realtime voice name such as alloy / marin / cedar. Empty selects the
    # provider default (alloy on Azure); ElevenLabs has none and answers 503.
    tts_voice: str = ""

    # Azure OpenAI Realtime TTS output PCM sample rate in Hz. The
    # streamed PCM16 is encoded to MP3 at this rate. Allowed: 16000, 24000.
    tts_realtime_audio_rate: int = 24000

    # GPT-Live full-duplex voice (PRP-0188, UDR-0170, FEAT-0070).
    # PRP-0188 step 2 (UDR-0170 D11): Live exists when the Model Offering Catalog
    # registers a `live` offering -- there is no environment gate and no deployment
    # setting. These are application settings (speech group, runtime scope), read
    # when a Live session is created.
    # Output voice (UDR-0170 D8). One of app.live.client.LIVE_VOICES.
    gpt_live_voice: str = "marin"
    # Session length limit in seconds.
    gpt_live_max_session_seconds: int = 1200
    # Close after this many seconds with no speech from either side (A9: 60 s).
    gpt_live_idle_timeout_seconds: int = 60
    # Upper bound for one delegated agent run.
    gpt_live_delegation_timeout_seconds: int = 300

    # Image Generation (CTR-0049, CTR-0050).
    # PRP-0114 / UDR-0095: image model routing (deployment / api_version) AND the
    # output-behavior defaults (size / quality / format / compression / background)
    # now live on the Model Offering Catalog `image` offering (model_ref /
    # api_version / image_defaults), NOT in Settings. The former IMAGE_DEPLOYMENT_NAME
    # / IMAGE_API_VERSION / IMAGE_SIZE / IMAGE_QUALITY / IMAGE_FORMAT /
    # IMAGE_COMPRESSION / IMAGE_BACKGROUND fields were removed here; the shared Azure
    # endpoint / credential substrate (azure_openai_endpoint, azure_openai_api_key,
    # azure_credential_mode, azure_tenant_id) is retained and unchanged.

    # Coding Tools (CTR-0031, CTR-0032, PRP-0019, PRP-0047)
    coding_enabled: bool = False
    coding_workspace_dir: str = ""
    coding_bash_timeout: int = 30
    coding_max_output_chars: int = 100000
    coding_max_turns: int = 50
    # PRP-0277 (UDR-0257 D2): an Entra User may use the coding tools and harness agents. Off by default.
    user_coding_allowed: bool = False
    # Upper bound on bytes read by file_read in a single call (PRP-0047).
    # Prevents memory/context blow-up on very large files.
    coding_file_read_max_bytes: int = 1_048_576

    # Computer Use (CTR-0006, CTR-0229..0234, PRP-0189, UDR-0171). The gate, the data
    # directory and the secrets location are .env keys (UDR-0120 D1): a GUI user must
    # not be able to switch on desktop control. COMPUTER_USE_DIR holds the cycle traces
    # (trace-YYYY-MM.jsonl, no sub-folder) and the capture history (captures/<thread>/).
    # The window allowlist was withdrawn before release (PRP-0189 amendment A1). The
    # tuning below is store-owned (group ``computer_use``, UDR-0120 D2).
    computer_use_enabled: bool = False
    computer_use_dir: str = ".computeruse"
    computer_use_secrets_file: str = ""
    # The desktop primitives always run in the stdio MCP desktop provider (CTR-0236,
    # PRP-0190 amendment A1), started on first use: the native `chatwalaau-computer-use`
    # executable of the chatwalaau-computer-use wheel (PRP-0191, CTR-0238).
    # COMPUTER_USE_PROVIDER_COMMAND replaces that command (PRP-0190 Q4, e.g. a locally built
    # computer-use\target\release\chatwalaau-computer-use.exe). Empty = the installed provider.
    computer_use_provider_command: str = ""
    computer_use_window_size: str = "1920x1080"
    # Q2 (operator): 1920. On the Anthropic lane the image is additionally clamped to
    # what the service accepts unresized, so the coordinate mapping stays exact.
    computer_use_image_max_edge: int = 1920
    computer_use_ui_elements_max: int = 80
    # Basis points of changed blocks that count as "changed" (the store has no float).
    computer_use_change_threshold_bp: int = 20
    computer_use_stable_ms: int = 400
    computer_use_change_timeout_ms: int = 5000
    computer_use_max_steps_per_batch: int = 30
    computer_use_max_cycles_per_turn: int = 30
    computer_use_keep_images: int = 1
    # PRP-0192 (UDR-0174 D4): a capture-excluded glow around the controlled window.
    computer_use_overlay: bool = True

    # CodeAct compute sandbox (PRP-0193, CTR-0239, UDR-0175 D5 / D7). App Settings keys
    # (CTR-0198), all `runtime`: read by the provider's before_run on every run. OFF by
    # default (operator C3). The bounds are the operator's first configuration (Q2):
    # 10 s and 64 MB per execution; one execution at a time is fixed in code.
    codeact_enabled: bool = False
    codeact_max_duration_secs: int = 10
    codeact_max_memory_mb: int = 64

    # Decision evaluation (PRP-0219, CTR-0248, UDR-0201 D5). App Settings keys (CTR-0198),
    # group `decision`, all `runtime`: read by the decision_evaluate tool on every call.
    # The defaults are the operator's approved bounds (Q1): 20 questions, 50 choice
    # options, 11 score levels, 100,000 characters of state.
    decision_max_questions: int = 20
    decision_max_choice_options: int = 50
    decision_max_score_levels: int = 11
    decision_max_state_chars: int = 100_000

    # AI Discussion (PRP-0232, CTR-0274, UDR-0215 D9). App Settings keys (CTR-0198), group
    # `discussion`, all `runtime`: read when a run is CREATED and frozen into its budget, so a
    # change reaches new runs only. Defaults are the operator's approved values (Q5): two
    # rounds, 300,000 tokens per run with 30,000 kept for the summary, 1,200 output tokens per
    # turn, 600 s per phase. The advisory threshold is a percentage (the store has no float).
    discussion_default_rounds: int = 2
    discussion_max_rounds: int = 5
    discussion_max_participants: int = 4
    discussion_token_budget: int = 300_000
    discussion_summary_reserve_tokens: int = 30_000
    discussion_turn_max_output_tokens: int = 1_200
    discussion_phase_timeout_seconds: int = 600
    discussion_advisory_threshold_percent: int = 70
    # PRP-0234 (UDR-0217 D2 / D5), operator Q5: per-turn research tool calls and the length of
    # one tool result kept for the model; the length of the full report after the summary.
    discussion_tool_calls_per_turn: int = 3
    discussion_tool_result_max_chars: int = 10_000
    discussion_report_max_output_tokens: int = 10_000
    # PRP-0235 (UDR-0218 D4): speaker selection in the decision mode -- the score at which a seat
    # speaks (percent), the fewest speakers in a round, and how many rounds in a row a seat may be
    # left out before it is brought back. The threshold is 40 (operator, 2026-10-24): the real decision
    # model scored seats about 0.2-0.5, so 50 left the choice almost always to the minimum.
    discussion_selection_threshold_percent: int = 40
    discussion_selection_min_speakers: int = 2
    discussion_selection_max_skipped_rounds: int = 1
    # PRP-0236 (UDR-0219 D2-D4), operator Q5: the code map's sizes (tokens = chars / 3) -- the full
    # map for a seat with the Code tool, the short map for the others (0 = none) -- the files walked
    # for it, and the characters the Code tool may return in one discussion. The per-turn calls are
    # the shared discussion_tool_calls_per_turn (operator Q4).
    discussion_code_map_max_tokens: int = 8_000
    discussion_code_map_summary_tokens: int = 2_000
    discussion_code_map_max_files: int = 5_000
    discussion_code_read_max_chars: int = 200_000
    # PRP-0262 (UDR-0243 D1), operator Q1: the longest input the person may send to a waiting
    # discussion (answer or ask), in characters; frozen into a run's budget as input_max_chars.
    discussion_input_max_chars: int = 32_000

    # File Explorer (CTR-0006, CTR-0136/0137, PRP-0091, UDR-0069)
    # Human-facing file browse/edit over the coding workspace. OFF unless
    # FILE_EXPLORER_ENABLED; every file operation ADDITIONALLY requires
    # CODING_ENABLED and reuses the CTR-0031 realpath jail (UDR-0069 D2/D3).
    file_explorer_enabled: bool = False
    # Max size a file may be opened/saved at in the editor (memory + transport
    # guard); an oversize file is listed but refused for open/save (UDR-0069 D6).
    file_explorer_max_file_bytes: int = 5_242_880  # 5 MiB
    # Cap on entries returned per directory level; a larger dir is truncated
    # with a flag, and the tree loads one level at a time (UDR-0069 D6).
    file_explorer_max_tree_entries: int = 1000
    # Download path (CTR-0136 v2, PRP-0093, UDR-0071 D2). Separate from the
    # editor open/save cap above: a download MAY exceed FILE_EXPLORER_MAX_FILE_BYTES.
    # Upper bound on a single-file download and on a folder ZIP (total uncompressed);
    # an over-cap target is refused with a clear 400.
    file_explorer_max_download_bytes: int = 104_857_600  # 100 MiB
    # Max number of files included in a folder ZIP; a larger folder is refused (400).
    file_explorer_max_download_entries: int = 5000
    # Upload path (CTR-0136 v3, PRP-0104, UDR-0083). Bounds a single multipart
    # POST /api/workspace/upload: FILE_EXPLORER_MAX_UPLOAD_BYTES caps the TOTAL
    # bytes across every file in the request; FILE_EXPLORER_MAX_UPLOAD_FILES caps
    # the file count (a folder upload sends one file per descendant). An over-cap
    # request is refused with a clear 400. Both require FILE_EXPLORER_ENABLED +
    # CODING_ENABLED like every other write path.
    file_explorer_max_upload_bytes: int = 104_857_600  # 100 MiB
    file_explorer_max_upload_files: int = 500

    # Agent Skills (CTR-0042, PRP-0024)
    # PRP-0165 / UDR-0143: SKILLS_DIR is also the DURABLE ROOT for everything the
    # product writes about Skills -- the catalog snapshot, the install ledger and
    # the gating selection all resolve under it. Persistence itself is a property
    # of the DEPLOYMENT (a mounted volume), never a promise made here: an install
    # whose folder vanished is reported as `missing` and offered for reinstall.
    skills_dir: str = ".skills"

    # ---- Skill Catalog and Installation (PRP-0165, CTR-0202/CTR-0205/CTR-0206) --
    # APPLICATION SETTINGS, not .env (UDR-0149): these eight are Settings fields
    # like every other store-owned key -- the store applies onto this singleton --
    # but they are owned by app_settings.jsonc and MUST NOT appear in
    # .env.template. The descriptor registry is what exempts them there, and
    # `residual_env_keys()` names any leftover .env spelling at startup.
    #
    # Two of them are here by a CONDITION rather than by the plain UDR-0120 D1
    # rule. `skill_install_enabled` is a gate, admitted because every write to the
    # store is itself CTR-0083 gated.
    # `skill_source_github_token` is a secret, admitted only because its
    # descriptor carries `secret=True`, so CTR-0199 masks it in both directions.
    #
    # SKILLS_DIR itself is NOT here: the two paths below resolve UNDER it, so the
    # root has to be readable before the store can be found (UDR-0149 D3).
    skill_install_enabled: bool = True
    # PRP-0266: administrators may add skill sources by URL (child of the switch above).
    skill_url_sources_enabled: bool = True
    # Catalog snapshot and install-ledger/gating file. A RELATIVE path resolves
    # under SKILLS_DIR (not the CWD), which is what makes the durable root a single
    # directory to mount. Both defaults start with "." so MAF discovery ignores
    # them: its scan recurses into directories only, so a dot-FILE is invisible
    # while a dot-DIRECTORY would be walked (UDR-0143 D3).
    skill_catalog_file: str = ".skills-index.json"
    skill_state_file: str = ".skills-state.json"
    # Optional JSON file REPLACING the built-in source table (CTR-0204). Empty
    # means the built-in table, which is the allowlist: this setting NAMES a file,
    # it never carries one, so widening the installable set still requires putting
    # a JSON file on the server (UDR-0144 D2, UDR-0149 D1).
    skill_catalog_sources_file: str = ""
    # Optional GitHub token for the catalog refresh. Secret: never returned by an
    # endpoint or written to a log line. Unauthenticated refresh works (about three
    # API requests per repository against a 60/hour limit).
    skill_source_github_token: str = ""
    skill_source_timeout_seconds: int = 30
    # Bounds on ONE extracted skill (UDR-0144 D5). An over-cap download is refused
    # before anything is written into place.
    skill_install_max_bytes: int = 52_428_800  # 50 MiB, total extracted
    skill_install_max_files: int = 2000

    # Declarative Agents (CTR-0006, CTR-0142..0144, PRP-0094, UDR-0072)
    # Folder of CUSTOM declarative agent YAML files (*.yaml / *.yml, nested folders
    # allowed) discovered through a realpath jail rooted here. PRP-0137 / UDR-0121
    # D5 changed the default from "" (discovery disabled) to ".agents": a
    # DISCOVERY-SURFACE change, not a gate removal. Shell execution still requires
    # CODING_ENABLED + CODING_WORKSPACE_DIR, tool calls still surface approval
    # cards, and .agents/ is excluded from the Docker build context. An absent or
    # empty directory remains a no-op -- byte-for-byte the pre-PRP-0094 behavior
    # (UDR-0072 D11/D13) -- so only an operator who AUTHORED the directory but
    # left the variable unset is affected, and for them the previous behavior was
    # that their directory was silently ignored. Set to "" to disable. The active
    # selection is in-memory only (restart re-initializes to CORE, D7); there is no
    # env var for it. The YAML is a SPECIFICATION; ChatWalaʻau owns construction
    # (D1/D2): credentials / connection are never honored, and sampling params
    # (temperature / top_p / ...) are rejected at activation (D3/D5).
    declarative_agents_dir: str = ".agents"

    # Declarative Workflows (CTR-0006, CTR-0180..0185, PRP-0118, UDR-0101)
    # A `kind: Workflow` declarative entity is discovered from the SAME
    # DECLARATIVE_AGENTS_DIR tree as `kind: Prompt` agents (dispatched by `kind`,
    # UDR-0101 D2), so there is no separate directory / enable flag: unset
    # DECLARATIVE_AGENTS_DIR = no workflows (default-safe, UDR-0101 D12). This is the
    # one workflow-specific knob: a runaway-loop / cost guard that caps the compiled
    # workflow's supersteps (MAF builder max_iterations; the YAML `maxTurns` still
    # applies as a fallback when smaller). Clamped to [1, 100000] at use time.
    workflow_max_iterations: int = 100

    # Declarative Workflow boundary-crossing action jail (CTR-0186, PRP-0121, UDR-0104
    # D2). The three actions that cross the credential / provider / network boundary are
    # OFF by default; each is enabled independently and runs only through a
    # ChatWalaʻau-owned handler (never a raw YAML binding). With all three unset the
    # runtime behaves exactly as under UDR-0101 D6 (the action is a blocking warning).
    #   - InvokeFunctionTool: exposes only the deployment's agent-equivalent function
    #     tools (coding still gated by CODING_ENABLED).
    workflow_function_actions_enabled: bool = False
    #   - InvokeMcpTool: reaches only MCP servers already configured (mcp_servers.jsonc)
    #     AND enabled in the runtime gating store (FEAT-0045).
    workflow_mcp_actions_enabled: bool = False
    #   - HttpRequestAction: outbound HTTP behind a host allow-list + SSRF guard.
    workflow_http_actions_enabled: bool = False
    # Comma-separated host allow-list for HttpRequestAction (empty = deny all). The SSRF
    # guard additionally blocks loopback / private / link-local / metadata addresses
    # regardless of this list.
    workflow_http_allowed_hosts: str = ""
    # Per-request timeout (ms) for HttpRequestAction.
    workflow_http_timeout_ms: int = 10000
    # Response body limit (bytes) for HttpRequestAction, applied by the declarative
    # handler to the wire body AND every decoding stage (PRP-0229, UDR-0212 D6; MAF
    # declarative 1.3.0 #9358). An oversize body fails the action. Default = upstream's
    # 10 MiB; a value <= 0 falls back to it with a WARNING.
    workflow_http_max_response_bytes: int = 10 * 1024 * 1024

    # Prompt Templates (CTR-0046, PRP-0026)
    templates_dir: str = ".templates"

    # Slash Commands (CTR-0125, PRP-0088)
    # The four built-in commands (help / prompt / skill / model) are code-backed
    # and always available, so the feature works with zero configuration. This
    # optional JSONC file lets an operator add or override command METADATA;
    # two-tier resolution falls back to a bundled commands.default.jsonc sibling.
    # An explicit empty value disables loading the operator file (built-ins stay).
    commands_config_file: str = "commands.jsonc"

    # Cron Scheduler (CTR-0006, CTR-0130..0135, PRP-0089, UDR-0067)
    # Self-contained, file-backed scheduler. The whole feature is OFF unless
    # CRON_ENABLED is true (UDR-0067 D10). Cron runs are script-only inside the
    # coding workspace and ADDITIONALLY require CODING_ENABLED (UDR-0067 D7/D8).
    cron_enabled: bool = False
    cron_tick_seconds: int = 60  # tick interval; clamped to [5, 3600] at use time
    cron_jobs_dir: str = ".cron"  # per-job JSON files; run logs under <dir>/output/
    # Missed-run catch-up tolerance: lateness beyond this fast-forwards without
    # running (UDR-0067 D4). Clamped to [120, 7200] at use time.
    cron_grace_window_seconds: int = 120
    # IANA timezone cron expressions evaluate in; empty = system local (UDR-0067 D6).
    cron_timezone: str = ""
    cron_run_timeout_seconds: int = 900  # per-run subprocess wall-clock timeout
    cron_output_max_bytes: int = 1_048_576  # cap per captured stdout/stderr log

    # Pipeline Job subsystem (CTR-0006, CTR-0072, CTR-0145/0146, PRP-0096, UDR-0074)
    # In-process, file-backed engine for curated DATA-PROCESSING job types (rag-ingest
    # first). Unlike CRON_ENABLED (default false; arbitrary scripts), pipeline jobs run
    # only curated in-process job types (no shell, no CODING_ENABLED), so the subsystem
    # is ON by default to preserve RAG ingestion availability (UDR-0074 D8). When false
    # the /api/pipeline/* surface 404s, the SPA hides the launcher icon, and the
    # manage_pipeline agent tool is not registered. PIPELINE_JOBS_DIR replaces the
    # removed BATCH_JOBS_DIR (UDR-0074 D11); run logs live under <dir>/output/.
    pipeline_enabled: bool = True
    pipeline_jobs_dir: str = ".pipeline"
    pipeline_output_max_bytes: int = 1_048_576  # cap per captured run log
    pipeline_max_concurrent_jobs: int = 2  # in-process worker pool bound

    # Microsoft Teams Integration (CTR-0006, CTR-0138..0141, PRP-0092, UDR-0070)
    # First external chat-channel integration (FEAT-0050). The whole feature is OFF
    # unless TEAMS_ENABLED (UDR-0070 D10): when false the Teams router is not mounted
    # and the microsoft-teams-apps SDK is not constructed -- byte-for-byte unchanged.
    teams_enabled: bool = False
    # Bot/app CLIENT_ID (Entra application/client id); the Bot Framework JWT audience.
    teams_app_id: str = ""
    # CLIENT_SECRET (Entra client secret). Secret; never logged.
    teams_app_password: str = ""
    # Entra TENANT_ID.
    teams_tenant_id: str = ""
    # Comma-separated Microsoft Entra ID Object IDs (aadObjectId) allowed to use the
    # bot; empty = everyone (UDR-0070 D5). Authorization is per-sender, after JWT.
    teams_allowed_users: str = ""
    # Inbound path mounted into the app and registered as the bot messaging endpoint
    # (with the tunnel host). Default /api/teams/messages (UDR-0070 D3).
    teams_messaging_endpoint_path: str = "/api/teams/messages"
    # Max characters per outbound Teams message chunk (Teams size-limit guard,
    # UDR-0070 D6). A longer reply is split into ordered chunks.
    teams_max_reply_chars: int = 25000

    @property
    def teams_allowed_users_set(self) -> frozenset[str]:
        """Parse TEAMS_ALLOWED_USERS into a set of Entra Object IDs (empty = all)."""
        return frozenset(u.strip() for u in self.teams_allowed_users.split(",") if u.strip())

    # Inbound Webhook Gateway (CTR-0006, CTR-0149..0157, PRP-0097, UDR-0075/0076)
    # A new external-boundary capability (CAP-010). The whole feature is OFF unless
    # WEBHOOK_ENABLED (UDR-0075 D11): when false the /api/webhook/* ingress and
    # /api/webhooks/* management routers are not mounted (404), the maintenance
    # scheduler does not run, the sidebar icon is hidden, the manage_webhook tool is
    # not registered, and the teams-meeting pipeline job type is not registered.
    webhook_enabled: bool = False
    # Public base path for inbound notifications; sources mount at <base>/{source}.
    webhook_ingress_base_path: str = "/api/webhook"
    # Per-source enable/disable state + per-source receipt records live here.
    webhook_store_dir: str = ".webhooks"
    # Cap per captured receipt record body in bytes (0 = unbounded).
    webhook_receipt_max_bytes: int = 1_048_576

    # Microsoft Graph webhook source (the first registered source; UDR-0075 D2)
    # clientState shared secret used to validate notifications (HMAC-safe compare).
    msgraph_webhook_client_state: str = ""
    # Public, tunnel-reachable notification URL given to Graph at subscribe time.
    msgraph_webhook_notification_url: str = ""
    # Graph resource to subscribe (e.g. communications/onlineMeetings/getAllTranscripts).
    msgraph_webhook_resource: str = ""
    # Subscription renewal interval in hours; MUST be shorter than the resource max
    # expiry (UDR-0075 D7). Auto-renewal runs only while CRON_ENABLED (UDR-0075 D8).
    msgraph_subscription_renew_hours: int = 12
    # Optional source CIDR allowlist (comma-separated; empty = off).
    msgraph_webhook_allowed_cidrs: str = ""
    # Optional resource allowlist (comma-separated; empty = off).
    msgraph_webhook_allowed_resources: str = ""

    # Microsoft Graph app-only credentials (dedicated GRAPH_* namespace; UDR-0075 D6)
    graph_tenant_id: str = ""
    graph_client_id: str = ""
    graph_client_secret: str = ""
    graph_base_url: str = "https://graph.microsoft.com/v1.0"

    # Teams Meeting Pipeline (FEAT-0053, CTR-0156, PRP-0097, UDR-0076)
    # Output subdir within the coding workspace for the summary JSON (CTR-0031 jail).
    teams_meeting_output_dir: str = "meeting-summaries"
    # Summary model = the catalog `roles.meeting_summary` binding (PRP-0115 / UDR-0096);
    # the removed TEAMS_MEETING_SUMMARY_MODEL env var no longer applies.
    # A transcript artifact is often not ready right when a meeting ends. The fetch stage
    # polls for it up to this many seconds (default 600 = 10 min) before failing.
    teams_meeting_transcript_max_wait_seconds: int = 600
    # Poll interval while waiting for the transcript artifact (seconds).
    teams_meeting_transcript_poll_seconds: int = 30

    # Ontology Concept Modeling (CTR-0006, CTR-0169..0173, PRP-0105, UDR-0084)
    # Rule-based concept models as RDF knowledge graphs (Turtle file SSOT +
    # catalog.json, pyoxigraph read-only SPARQL, NL -> SPARQL via the registry
    # chokepoint, session-common ontology_query tool). ONTOLOGY_ENABLED (UDR-0084
    # D12) gates the whole feature: when FALSE the /api/ontology surface returns
    # 404, the ontology_query tool is not registered, and the sidebar icon is
    # hidden.
    # PRP-0139 / UDR-0122 D6 changed the default false -> TRUE.
    ontology_enabled: bool = True
    # Folder holding catalog.json + one Turtle file per ontology (created on demand).
    ontology_dir: str = ".ontologies"
    # Upload/import and save size cap in bytes (UDR-0084 D10).
    ontology_max_file_bytes: int = 10_485_760  # 10 MiB
    # Cap on triples serialized into an ontology_query tool answer (UDR-0084 D9);
    # truncation is explicitly noticed in the tool result.
    ontology_tool_max_triples: int = 200
    # Memory budget (MiB) for loaded query Stores kept between searches, keyed by
    # (ontology, revision, scope); 0 disables the cache (PRP-0201 / UDR-0183 D3).
    # PRP-0211 (UDR-0193 D10): 512 -> 1,024 so a large stored entailment result stays cached.
    ontology_query_cache_mb: int = 1_024
    # History retention (PRP-0202 / UDR-0184 D3): after each write keep the newest N
    # backups, plus the newest per UTC day for the last N days, then drop the oldest while
    # over the size limit (0 = no size limit); the newest backup is always kept. Deleted
    # ontologies stay in the trash for keep_days.
    ontology_history_keep_recent: int = 20
    ontology_history_keep_days: int = 30
    ontology_history_max_mb: int = 200
    # owl:imports resolved from the catalog (PRP-0207 / UDR-0189): the query lanes include
    # the import closure by default; the closure is bounded by ontology count and total size.
    ontology_query_include_imports: bool = True
    ontology_imports_max_ontologies: int = 20
    ontology_imports_max_mb: int = 50
    # RDFS entailment (PRP-0209 / UDR-0191 D8): the largest input (stated statements of the
    # query Store's default graph, imports included) the engine accepts. PRP-0211 (UDR-0193
    # D10, operator Q3): 3,000 -> 100,000 -- computed in the background after each save by
    # the direct RDFS engine (about 13 s for 100,000).
    ontology_entailment_max_triples: int = 100_000
    # OWL 2 RL entailment at query time (PRP-0210 / UDR-0192 D7, D8): its own input bound
    # (owlrl's OWL 2 RL closure is about 8-10 times slower than its RDFS closure), and the
    # output bound K -- inferred statements per stated statement -- that stops owl:sameAs
    # growth (eq-rep-*) from filling memory and the cache.
    # PRP-0211 (UDR-0193 D10, operator Q3): 1,000 -> 10,000, computed in the background
    # (owlrl: about 20-50 s for 10,000).
    ontology_owl_rl_max_triples: int = 10_000
    ontology_owl_rl_max_inferred_ratio: int = 50
    # PRP-0211 (UDR-0193 D3-D9): ontology searches run in worker processes (0 = in the API
    # process's threads, as before, without time limits); their time limits, separate for
    # the Ontology screen and the agent tool (operator Q1; 0 = no limit); the row bound of
    # the screen lanes; entailment computed by a Pipeline Job after every write (switch)
    # and that job's time limit.
    ontology_query_workers: int = 2
    ontology_query_timeout_seconds: int = 30
    ontology_tool_timeout_seconds: int = 20
    ontology_query_max_rows: int = 1_000
    ontology_entailment_precompute: bool = True
    ontology_entailment_build_timeout_seconds: int = 600
    # PRP-0212 (UDR-0194 D4): the folder of computed results -- stored entailment (PRP-0211)
    # and SHACL validation results. Relative = under ONTOLOGY_DIR (the default is the
    # PRP-0211 folder); absolute = as is. A cache: deleting or moving it is safe.
    ontology_results_dir: str = ".entailment"
    # PRP-0212 (UDR-0194 D5, D8, D13; operator Q6): SHACL validation bounds (App Settings).
    ontology_shacl_max_triples: int = 100_000
    ontology_shacl_max_results: int = 10_000
    ontology_shacl_build_timeout_seconds: int = 300
    ontology_shacl_strict_timeout_seconds: int = 30
    # PRP-0217 (UDR-0199 D5; operator Q3): data rows one table import reads (App Settings).
    ontology_table_max_rows: int = 10_000
    # PRP-0218 (UDR-0200 D1; operator: App Settings, not .env): the namespace NEW ontologies
    # are named under. Each ontology stores its own namespace when created (D2).
    ontology_iri_base: str = "https://chatwalaau.com/ontology/"
    # The NL -> SPARQL completion model is the catalog `roles.ontology_nl` binding
    # (PRP-0115 / UDR-0096); the removed ONTOLOGY_NL_MODEL env var no longer applies.

    @property
    def msgraph_webhook_allowed_cidr_list(self) -> list[str]:
        """Parse MSGRAPH_WEBHOOK_ALLOWED_CIDRS (empty = no restriction)."""
        return [c.strip() for c in self.msgraph_webhook_allowed_cidrs.split(",") if c.strip()]

    @property
    def msgraph_webhook_allowed_resource_list(self) -> list[str]:
        """Parse MSGRAPH_WEBHOOK_ALLOWED_RESOURCES (empty = no restriction)."""
        return [r.strip() for r in self.msgraph_webhook_allowed_resources.split(",") if r.strip()]

    # RAG Pipeline (CTR-0075, PRP-0037)
    chroma_dir: str = ".chroma"
    rag_collection_name: str = "default"
    rag_top_k: int = 5
    # Ingest chunking defaults (CTR-0076, PRP-0137, UDR-0121 D3). Promoted from
    # os.environ-direct reads to Settings fields so the rag-ingest job resolves
    # them through the same singleton the store applies onto -- an os.environ read
    # of a migrated key cannot see an App Settings value (UDR-0121 D2). Defaults
    # equal the strings the previous os.environ.get fallbacks supplied, so an
    # operator who never set them sees no change. A per-job `job.params` override
    # still wins: these are the operator's DEFAULT, not a ceiling (D3).
    rag_chunk_size: int = 1500
    rag_chunk_overlap: int = 300
    rag_chunk_min_size: int = 300

    # MCP Integration (CTR-0059, PRP-0031, PRP-0060)
    # PRP-0060: default is the operator override file (gitignored).
    # When absent, lifecycle._resolve_mcp_config_path() falls back to
    # the tracked bundle (mcp_servers.default.jsonc). Explicit empty
    # string keeps MCP disabled (operator-acknowledged opt-out).
    mcp_config_file: str = "mcp_servers.jsonc"
    # PRP-0242 (UDR-0223 D2): adding, editing or testing a stdio MCP server runs a
    # command on this machine, so the screen allows it only from a local request
    # (loopback, no forwarding header) unless this .env gate is true.
    mcp_stdio_remote_edit: bool = False

    # WeDX MCP Bridge hub (CTR-0293, PRP-0269, UDR-0250): paired PCs serve MCP tools over
    # their own outbound socket. Off by default because it adds two pre-auth pairing
    # endpoints (D2, D3). The device store holds SHA-256 digests only, never a token (D4).
    mcp_bridge_enabled: bool = False
    mcp_bridge_store_path: str = ".auth/bridge_devices.json"

    # MCP Apps (CTR-0066, PRP-0034)
    mcp_apps_sandbox_port: int = 8081

    # API Authentication (CTR-0056 v4, CTR-0083 v7, PRP-0253, UDR-0234)
    # Managed API keys live in the API Key Store (CTR-0282): hashed secrets, one scope
    # each (responses / api / admin), optional expiry, an enabled flag. API_KEY and
    # RESPONSES_API_KEY are no longer read (main._warn_retired_api_key_env names them).
    # Empty disables managed keys. The loopback bypass and APP_REQUIRE_AUTH_ON_LAN are
    # unchanged: the switch stays an .env value (UDR-0234 D8).
    api_keys_file: str = "api_keys.jsonc"
    app_require_auth_on_lan: bool = True

    # /v1/responses operator controls (CTR-0057 v5, CTR-0198, PRP-0252, UDR-0233).
    # Runtime App Settings (group openai_api); every default reproduces the prior
    # behavior (UDR-0233 D7).
    responses_max_output_tokens: int = 0
    responses_tool_output: str = "full"
    responses_input_roles: str = "passthrough"
    # PRP-0256 / UDR-0237: refuse an unknown model for an unbound key (D2), and delete
    # saved API sessions older than N days (D10). Defaults keep the prior behavior.
    responses_reject_unknown_model: bool = False
    responses_session_retention_days: int = 0
    # PRP-0258 / UDR-0239 D6, D7: the decision routing call of route "auto" -- its timeout
    # (no retry) and the default bar a route's probability must reach (an agent may set its own).
    responses_route_timeout_seconds: int = 5
    responses_route_min_probability_percent: int = 60

    # /v1/responses admission limits (CTR-0285, CTR-0198, PRP-0254, UDR-0235).
    # Runtime App Settings (group openai_api_limits). 0 = no limit, so every default
    # keeps the behavior before PRP-0254 (UDR-0235 D4).
    responses_requests_per_minute: int = 0
    responses_requests_per_day: int = 0
    responses_requests_per_month: int = 0
    responses_input_tokens_per_day: int = 0
    responses_input_tokens_per_month: int = 0
    responses_output_tokens_per_day: int = 0
    responses_output_tokens_per_month: int = 0
    responses_total_tokens_per_day: int = 0
    responses_total_tokens_per_month: int = 0
    responses_max_concurrent: int = 0
    responses_max_input_chars: int = 0
    responses_count_cache_reads: bool = True
    responses_limit_timezone: str = "UTC"

    # Web SPA Authentication (CTR-0093, PRP-0057)
    # Optional ID/PW + opaque session cookie lane for cloud-deployed SPAs.
    # When AUTH_USERNAME is empty, the entire lane is disabled and
    # verify_api_key behaves byte-for-byte as the pre-PRP-0057 inline
    # Bearer check. When set, AUTH_PASSWORD_HASH must be a scrypt-format
    # hash and verify_api_key additionally accepts a valid session cookie.
    auth_username: str = ""
    auth_password_hash: str = ""
    auth_session_ttl_seconds: int = 86400
    auth_cookie_secure: str = "auto"
    auth_cookie_name: str = "chatwalaau_session"
    # SameSite policy for the session cookie. Default "lax" (PRP-0097 fix): "strict" drops
    # the cookie on cross-site top-level navigations into the app, which breaks login behind
    # a TLS-terminating tunnel / reverse proxy (e.g. Microsoft Dev Tunnels, whose access
    # page redirects cross-site into the tunnel domain) and causes a login redirect loop.
    # "lax" still blocks cross-site POST cookies (the main CSRF vector). "none" enables
    # cross-site embedding but REQUIRES a Secure cookie (forced on automatically).
    auth_cookie_samesite: str = "lax"
    # PRP-0110 / UDR-0089: persist session token DIGESTS (sha256, never the raw
    # token) so a process restart no longer signs every browser out. Only active
    # when the web auth lane exists (AUTH_USERNAME set). Set false to restore the
    # pre-PRP-0110 in-memory-only behavior byte-for-byte. Deleting the store file
    # logs everyone out; rotating AUTH_PASSWORD_HASH does the same (UDR-0089 D5).
    auth_session_persist: bool = True
    auth_session_store_path: str = ".auth/session_tokens.json"

    # Microsoft Entra ID sign-in (CTR-0093 v2, PRP-0276, UDR-0256). On when both the
    # tenant and the client id are set. The server runs the authorization code flow
    # (PKCE) and issues the same session cookie as ID/password; no Entra token is kept.
    entra_tenant_id: str = ""
    entra_client_id: str = ""
    # The exact callback URL registered for the app; never derived from the request.
    entra_redirect_uri: str = ""
    # Client secret; empty selects the managed identity federated credential.
    entra_client_secret: str = ""
    # User-assigned managed identity client id for the federated credential, or "system".
    entra_managed_identity_client_id: str = ""
    # Absolute session lifetime for Entra sessions (they still slide below it).
    entra_session_max_seconds: int = 28800
    # Also sign out of Entra when signing out of ChatWalaau (shared PCs).
    entra_sign_out: bool = False
    # Keep the credential-less loopback bypass while Entra is on (UDR-0256 D6).
    auth_allow_loopback: bool = False
    # Audit log of sign-in, refusal, sign-out and revocation (UDR-0256 D8). Empty disables it.
    auth_audit_file: str = ".auth/audit.jsonl"

    # ---- Conversation Compaction (CTR-0006 v24, PRP-0163, UDR-0141) ----
    # Resolved by app.agent.compaction.resolve_compaction_strategy() on every
    # AgentRegistry build -- construction AND rebuild (UDR-0140 D2) -- and
    # passed to every Agent in the registry (CTR-0070, CTR-0098). Compaction is
    # purely in-memory: the on-disk session JSON (FileHistoryProvider,
    # CTR-0014) is NOT mutated, so disabling it fully restores the model's view
    # of history (UDR-0042 D4).
    #
    # There is no strategy NAME any more. The Prompt lane runs one fixed,
    # ordered two-stage pipeline (UDR-0141 D1):
    #   (1) SelectiveToolCallCompactionStrategy(keep_last_tool_call_groups=K)
    #   (2) SlidingWindowStrategy(keep_last_groups=N, preserve_system=B)
    # Stage (1) caps how many tool-call groups can ever be included; stage (2)
    # bounds everything else, including a chat-only session that stage (1)
    # cannot touch. The two are enabled as a unit (UDR-0141 D2).
    compaction_enabled: bool = True

    # K -- newest tool-call groups stage (1) keeps. Because stage (1) caps the
    # INCLUDED tool-call groups at K across the whole history, the active
    # request sits at most K+1 groups from the end, which is what makes the
    # UDR-0141 D3 guarantee structural. Range 1..64. Default 24 since PRP-0255
    # (UDR-0236 D4): 12 lost a skill's instructions at the 13th tool round.
    compaction_keep_last_tool_call_groups: int = 24

    # N -- newest non-system groups stage (2) keeps, counted over what stage (1)
    # left included. Range 1..64. MUST satisfy 2K < N (UDR-0141 D3): N > K is
    # the bare minimum for tool rounds, and the second K is the measured
    # headroom for interim `assistant_text` groups, which stage (1) does not
    # bound (the tolerance is exactly N - K - 1). Default 50 since PRP-0255.
    compaction_keep_last_groups: int = 50

    # Preserve system-kind groups during stage (2). Inert on the Prompt lane --
    # the assembled prompt travels as the agent's `instructions` and is never a
    # system MESSAGE in the compacted list (UDR-0138, unchanged by PRP-0163).
    compaction_preserve_system: bool = True

    # Skill-context pin pass (PRP-0255, UDR-0236 D1-D3). After both stages, the
    # pipeline re-includes the newest excluded load_skill / read_skill_resource
    # group per skill (and resource), at most `compaction_skill_context_max`
    # of them, so a long tool turn keeps the instructions it is following. It
    # only re-includes: the D3 request guarantee and the meaning of K and N
    # are unchanged. False restores the two-stage projection exactly.
    compaction_keep_skill_context: bool = True
    compaction_skill_context_max: int = 4

    # ---- Tool approval: REMOVED (PRP-0179, UDR-0161) ----
    # TOOL_APPROVAL_MODE / _REQUIRE_LIST / _TIMEOUT_SEC / _ARG_MAX_CHARS /
    # _MAX_ITERATIONS / _ABSOLUTE_MAX_ITERATIONS and AUTONOMOUS_LOOP_NO_PROGRESS_ROUNDS /
    # _MAX_ROUNDS no longer exist: no lane has an approval step, and a turn is one
    # agent run bounded by the framework's own caps (UDR-0161 D8). A leftover key is
    # ignored (extra="ignore") and named once at startup (main._warn_retired_tool_approval_env).

    # ---- Multi-Model helpers ----
    # PRP-0113 / UDR-0094 removed the legacy env-namespace model-list accessors
    # and the context-window accessors along with the routing lane. Model routing,
    # default selection, and per-model context windows now come from the Model
    # Offering Catalog through the app.providers module and app.models_catalog.

    # ---- Validators ----
    # PRP-0113 / UDR-0094: the model-routing validators (_validate_models /
    # _validate_anthropic / _validate_foundry) were REMOVED with the legacy
    # env-namespace lane. Model routing is validated by the Model Offering
    # Catalog loader (app.models_catalog.parse_catalog: >=1 chat offering, unique
    # ids, known provider, per-offering hosting) at load, and a runtime
    # with no chat offering fail-fasts at agent build (app.agui.agent_registry).

    @model_validator(mode="after")
    def _validate_credential_mode(self) -> "Settings":
        """Reject unknown AZURE_CREDENTIAL_MODE values at startup (PRP-0059)."""
        mode = self.azure_credential_mode.strip().lower()
        allowed = {"cli", "managed-identity", "default"}
        if mode and mode not in allowed:
            raise ValueError(f"AZURE_CREDENTIAL_MODE must be one of {sorted(allowed)}, got {mode!r}")
        # Normalise: empty -> "cli", and lowercase for downstream readers.
        self.azure_credential_mode = mode or "cli"
        return self

    # ---- API Authentication helpers (CTR-0083, PRP-0045) ----

    @property
    def is_loopback_bind(self) -> bool:
        """True when APP_HOST resolves to an IPv4/IPv6 loopback address.

        Name-based hosts are resolved via getaddrinfo so operators can use
        "localhost" or custom /etc/hosts aliases. Resolution errors fall back
        to a literal check.
        """
        import ipaddress
        import socket

        host = (self.app_host or "").strip()
        if not host:
            return True
        # Literal IP fast path
        try:
            return ipaddress.ip_address(host).is_loopback
        except ValueError:
            pass
        # Hostname path: resolve and require every address to be loopback
        try:
            infos = socket.getaddrinfo(host, None)
        except OSError:
            return host.lower() == "localhost"
        if not infos:
            return host.lower() == "localhost"
        for info in infos:
            sockaddr = info[4]
            if not sockaddr:
                return False
            try:
                if not ipaddress.ip_address(sockaddr[0]).is_loopback:
                    return False
            except ValueError:
                return False
        return True

    @property
    def has_active_api_key(self) -> bool:
        """True when the API Key Store holds an enabled, unexpired key (PRP-0253)."""
        from app.api_keys.store import count_active_keys

        return count_active_keys(self.api_keys_file) > 0

    @model_validator(mode="after")
    def _warn_on_unauthenticated_lan(self) -> "Settings":
        if self.is_loopback_bind:
            return self
        if not self.has_active_api_key:
            if self.app_require_auth_on_lan:
                _logger.warning(
                    "APP_HOST=%s is non-loopback and no API key is active. "
                    "Write endpoints will return 503 until an API key is created "
                    "(`chatwalaau keys create`) or APP_REQUIRE_AUTH_ON_LAN=false is acknowledged.",
                    self.app_host,
                )
            else:
                _logger.warning(
                    "APP_HOST=%s is non-loopback, no API key is active, and "
                    "APP_REQUIRE_AUTH_ON_LAN=false. Write endpoints are open "
                    "to LAN peers; this is an operator-acknowledged insecure mode.",
                    self.app_host,
                )
        return self

    # ---- Web SPA Authentication helpers (CTR-0093, PRP-0057) ----

    @property
    def password_auth_enabled(self) -> bool:
        """True when AUTH_USERNAME is non-empty (the ID/password lane is active)."""
        return bool(self.auth_username.strip())

    @property
    def entra_enabled(self) -> bool:
        """True when Entra ID sign-in is configured (PRP-0276)."""
        return bool(self.entra_tenant_id.strip() and self.entra_client_id.strip())

    @property
    def web_auth_enabled(self) -> bool:
        """True when any browser sign-in exists: ID/password or Entra ID (UDR-0256 D1)."""
        return self.password_auth_enabled or self.entra_enabled

    @model_validator(mode="after")
    def _validate_web_auth(self) -> "Settings":
        """Validate AUTH_* settings per CTR-0093.

        Startup fail-fast cases:
        - AUTH_USERNAME set, AUTH_PASSWORD_HASH empty.
        - AUTH_USERNAME set, AUTH_PASSWORD_HASH fails scrypt-format parse.
        - AUTH_SESSION_TTL_SECONDS < 60.
        - AUTH_COOKIE_SECURE not in {"auto", "true", "false"}.
        """
        cookie_secure = self.auth_cookie_secure.strip().lower()
        if cookie_secure not in {"auto", "true", "false"}:
            msg = f"AUTH_COOKIE_SECURE must be one of: auto, true, false. Got: {self.auth_cookie_secure!r}"
            raise ValueError(msg)
        self.auth_cookie_secure = cookie_secure

        cookie_samesite = self.auth_cookie_samesite.strip().lower()
        if cookie_samesite not in {"lax", "strict", "none"}:
            msg = f"AUTH_COOKIE_SAMESITE must be one of: lax, strict, none. Got: {self.auth_cookie_samesite!r}"
            raise ValueError(msg)
        self.auth_cookie_samesite = cookie_samesite

        if self.entra_enabled:
            redirect = self.entra_redirect_uri.strip()
            local = redirect.startswith(("http://localhost", "http://127.0.0.1"))
            if not (redirect.startswith("https://") or local) or not redirect.endswith("/api/auth/entra/callback"):
                msg = (
                    "ENTRA_REDIRECT_URI must be the https URL of /api/auth/entra/callback "
                    "(http only for localhost). Got: " + repr(self.entra_redirect_uri)
                )
                raise ValueError(msg)
            if self.entra_session_max_seconds < 300:
                msg = "ENTRA_SESSION_MAX_SECONDS must be >= 300."
                raise ValueError(msg)
        if self.web_auth_enabled and self.auth_session_ttl_seconds < 60:
            msg = "AUTH_SESSION_TTL_SECONDS must be >= 60."
            raise ValueError(msg)
        if self.password_auth_enabled:
            if self.auth_session_ttl_seconds < 60:
                msg = "AUTH_SESSION_TTL_SECONDS must be >= 60."
                raise ValueError(msg)
            if not self.auth_password_hash.strip():
                msg = (
                    "AUTH_USERNAME is set but AUTH_PASSWORD_HASH is empty. "
                    "Generate a hash with the recipe in assets/docs/guides/web-auth.md."
                )
                raise ValueError(msg)
            # Defer scrypt-format parse to app.auth.password; importing it
            # here would create a circular dependency. The parse runs at
            # router import time (which is also process startup).
        return self

    @model_validator(mode="after")
    def _warn_on_no_auth_configured(self) -> "Settings":
        """Extend CTR-0083 startup warning: warn when neither lane is configured.

        Original PRP-0045 warning only checked API_KEY. With PRP-0057,
        either an API key (managed keys since PRP-0253) or AUTH_USERNAME satisfies
        the non-loopback deployment. Warn only if BOTH are empty AND the bind is non-
        loopback AND APP_REQUIRE_AUTH_ON_LAN is true.
        """
        if self.is_loopback_bind:
            return self
        if not self.app_require_auth_on_lan:
            return self
        if self.web_auth_enabled or self.has_active_api_key:
            return self
        # No active key and AUTH_USERNAME empty on a non-loopback bind with gating
        # on -- the _warn_on_unauthenticated_lan validator already logs the key-side
        # message; this one specifically calls out the browser alternative.
        _logger.warning(
            "APP_HOST=%s is non-loopback; no API key is active (CLI/external) and "
            "AUTH_USERNAME (browser ID/PW) is not set. Configure one of them "
            "or set APP_REQUIRE_AUTH_ON_LAN=false to acknowledge the "
            "open mode.",
            self.app_host,
        )
        return self

    # ---- Conversation Compaction + Tool Approval validators (PRP-0067) ----

    @model_validator(mode="after")
    def _validate_compaction(self) -> "Settings":
        """Degrade out-of-range or rule-violating compaction bounds; never raise.

        UDR-0141 D5: the LOAD path degrades with a warning, because a
        configuration may predate the binary and must keep the process booting
        (UDR-0120 D7). The WRITE path rejects instead -- see
        ``app.app_settings.store.validate_document()``, which is the enforcement
        an operator sees. Until PRP-0163 this validator RAISED on an
        out-of-range bound while the save path checked nothing at all, so the
        two were inverted.

        A cross-field violation resets BOTH bounds rather than clamping one:
        clamping invents a window the operator neither chose nor can predict.
        """
        pin_max = self.compaction_skill_context_max
        if not (SKILL_CONTEXT_MAX_MIN <= pin_max <= SKILL_CONTEXT_MAX_MAX):
            default_pin = type(self).model_fields["compaction_skill_context_max"].default
            _logger.warning(
                "COMPACTION_SKILL_CONTEXT_MAX=%r is outside %d..%d; using the default %d",
                pin_max,
                SKILL_CONTEXT_MAX_MIN,
                SKILL_CONTEXT_MAX_MAX,
                default_pin,
            )
            self.compaction_skill_context_max = default_pin

        keep_k = self.compaction_keep_last_tool_call_groups
        keep_n = self.compaction_keep_last_groups
        default_k = type(self).model_fields["compaction_keep_last_tool_call_groups"].default
        default_n = type(self).model_fields["compaction_keep_last_groups"].default

        for name, value in (
            ("COMPACTION_KEEP_LAST_TOOL_CALL_GROUPS", keep_k),
            ("COMPACTION_KEEP_LAST_GROUPS", keep_n),
        ):
            if not (COMPACTION_BOUND_MIN <= value <= COMPACTION_BOUND_MAX):
                _logger.warning(
                    "%s=%r is outside %d..%d; resetting both compaction bounds to their defaults (%d, %d)",
                    name,
                    value,
                    COMPACTION_BOUND_MIN,
                    COMPACTION_BOUND_MAX,
                    default_k,
                    default_n,
                )
                self.compaction_keep_last_tool_call_groups = default_k
                self.compaction_keep_last_groups = default_n
                return self

        if not compaction_bounds_satisfy_rule(keep_k, keep_n):
            _logger.warning(
                "COMPACTION_KEEP_LAST_TOOL_CALL_GROUPS=%d and COMPACTION_KEEP_LAST_GROUPS=%d violate "
                "%s; resetting both to their defaults (%d, %d)",
                keep_k,
                keep_n,
                COMPACTION_RULE_TEXT,
                default_k,
                default_n,
            )
            self.compaction_keep_last_tool_call_groups = default_k
            self.compaction_keep_last_groups = default_n
        return self

    @model_validator(mode="after")
    def _validate_prompt_cache(self) -> "Settings":
        """Normalize the Anthropic prompt-cache TTL (PRP-0080, UDR-0056 D3)."""
        ttl = (self.anthropic_prompt_cache_ttl or "").strip().lower()
        if ttl not in {"5m", "1h"}:
            if ttl:
                _logger.warning(
                    "ANTHROPIC_PROMPT_CACHE_TTL=%r is not recognised; using 5m. Allowed: 5m, 1h",
                    self.anthropic_prompt_cache_ttl,
                )
            ttl = "5m"
        self.anthropic_prompt_cache_ttl = ttl
        return self

    @model_validator(mode="after")
    def _validate_ssl_pair(self) -> "Settings":
        has_cert = bool(self.app_ssl_certfile)
        has_key = bool(self.app_ssl_keyfile)
        if has_cert != has_key:
            msg = "APP_SSL_CERTFILE and APP_SSL_KEYFILE must both be provided or both omitted."
            raise ValueError(msg)
        if has_cert and has_key:
            from pathlib import Path

            cert_path = Path(self.app_ssl_certfile)
            key_path = Path(self.app_ssl_keyfile)
            if not cert_path.exists():
                msg = f"SSL certificate file not found: {cert_path}"
                raise ValueError(msg)
            if not key_path.exists():
                msg = f"SSL key file not found: {key_path}"
                raise ValueError(msg)
        return self


settings = Settings()
