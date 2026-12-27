"""Harness Agent Factory (CTR-0193, PRP-0135, UDR-0119 D2/D4/D5/D7/D9).

Converts a valid :class:`HarnessAgentSpec` into ONE MAF ``create_harness_agent()``
call. This is the recorded construction-delegation seam: MAF owns ASSEMBLY, and
ChatWalaʻau owns every INPUT --

* ``client`` is ALWAYS built through the providers seam (CTR-0102) for the
  spec's single catalog offering (UDR-0119 D2); no other client path exists.
* ``tools`` resolve from the CTR-0178 identifier space (built-in function tools
  + whole MCP servers). ChatWalaʻau's coding tools are never mounted -- the
  harness-internal file / shell tools own that surface (UDR-0119 D7).
* Fixed phase-1 policies (UDR-0119 D4): history omitted (MAF-internal
  InMemoryHistoryProvider), default TodoProvider, default AgentModeProvider
  (initial mode from YAML), ``todos_remaining()`` loop clamped to the MAF cap,
  continuing in EXECUTE mode only (PRP-0181, UDR-0163 D1),
  ``file_access_disable_readonly_tool_approval=True`` set EXPLICITLY.
* Workspace wiring (UDR-0119 D7 as amended by PRP-0244 / UDR-0225 D3): the file-access
  store and the shell share ONE root, the conversation's project folder (the workspace root
  when none is chosen); the file memory stays at ``{dir}/agent-file-memory``. The project
  provider (CTR-0280) names that folder and, with ``projectRules.enabled``, adds its
  AGENTS.md / CLAUDE.md. Skills through the SHARED provider (below).
* Skills ride ``skills_provider=create_skills_provider(allowlist_names=...)`` -- the
  ONE construction path for a mounted SkillsProvider (CTR-0043, UDR-0130 D1). The
  allow-list is new in PRP-0185 (UDR-0167 D9); ``None`` inherits every enabled skill. Handing MAF a bare
  directory string instead would make it build its own
  ``SkillsProvider.from_paths(...)``, which carries none of the four properties
  this project already fixed: the CODING_ENABLED-gated script runner (CTR-0043
  v3), the six-extension script filter (UDR-0086 D3), the Skills Management
  disabled set (UDR-0065 D2), and the per-agent allow-list (UDR-0100 D3).
  The factory returns ``None`` when SKILLS_DIR is unset, blank, or not a
  directory -- the condition UDR-0119 D7 states and the shape MAF's
  ``if skills_provider:`` opt-in expects, so the wiring stays conditional with no
  helper of its own. The skills APPROVAL middleware is deliberately NOT attached
  here -- the provider builds its three tools approval-free (UDR-0161 D1), so
  there is nothing for a middleware to do on any lane.
* No harness tool asks for approval (PRP-0179, UDR-0161 D1/D2): the shell is
  built ``never_require`` (with MAF's required ``acknowledge_unsafe=True``),
  file-access writes run with approval disabled (FIXED, not a YAML field), and
  MAF's own approval coordinator stays unwired. A turn is ONE run, bounded by the
  loop cap times MAF's function-invocation cap (UDR-0161 D8).
* The per-offering web-search capability gate (UDR-0119 D5) forces
  ``disable_web_search=True`` when the offering is withheld.
* File tools as of MAF 1.18.0 (PRP-0180, UDR-0162 D3): read-only
  ``file_access_read`` / ``file_access_read_lines`` / ``file_access_ls`` /
  ``file_access_grep`` (``read_lines`` is new in #7669 and stays available under
  ``fileAccess.disableWriteTools``), write ``file_access_write`` / ``_delete`` /
  ``_replace`` / ``_replace_lines``. Grep matches keep each line's own terminator.
  No ``scope=`` is ever passed to the file-memory provider: its folder is the
  session id, which MAF 1.18.0 maps through ``_storage_key_segment`` verbatim only
  while it stays literal-safe (see ``runtime.agent_for_thread``).
* Plan approval is a declared choice (PRP-0181, UDR-0163 D2): ``mode.planApproval``
  ``ask`` keeps MAF's mode instructions byte for byte; ``skip`` (the default)
  replaces ONLY the ``plan`` entry, so the agent presents its plan and switches
  itself to execute mode. Clarifying questions stay.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from app import providers
from app.agent.harness.mapping import effective_loop_max_iterations
from app.agent.harness.spec import IDENTITY_SENTINEL, HarnessAgentError, HarnessAgentSpec
from app.core.config import settings
from app.providers.base import capability_withheld
from app.skills.provider import create_skills_provider

logger = logging.getLogger(__name__)

# Domain default appended after the harness instructions when the YAML sets no
# ``instructions.agent`` (the operator-specified default; the pinned MAF has no
# DEFAULT_AGENT_INSTRUCTIONS constant of its own -- ``None`` there means "no
# agent instructions at all", which is NOT the requested behavior).
DEFAULT_AGENT_INSTRUCTIONS = (
    "You are a software engineering agent.\n"
    "Inspect the existing codebase before making changes.\n"
    "Implement requested changes completely and minimally.\n"
    "Follow the project's existing architecture and conventions.\n"
    "Run the relevant build, tests, and static checks after changes.\n"
    "Do not claim success unless verification passes."
)

# The ``plan`` mode instructions for ``mode.planApproval: skip`` (PRP-0181, UDR-0163 D2).
# MAF's default plan mode asks the user for approval before switching to execute
# (its steps 6-7). This text keeps MAF's planning steps -- including clarifying
# questions, which are NOT approval -- and replaces the approval step with the agent
# switching itself. The ``execute`` entry is never touched: it stays MAF's own text.
PLAN_MODE_SKIP_APPROVAL_INSTRUCTIONS = (
    "Use this mode when analyzing requirements, breaking down tasks, and creating plans. "
    "Ask clarifying questions only when the request cannot be planned without the answer; "
    "do NOT ask for approval of the plan.\n\n"
    "Process to follow when in plan mode:\n"
    "1. Analyze the request with the purpose of building a research plan.\n"
    "2. Create a list of todo items.\n"
    "3. If needed, use the provided tools to do some exploratory checks to help build a plan and determine "
    "what clarifying questions you may need from the user.\n"
    "4. Ask for clarifications from the user only where the plan cannot be made without them.\n"
    "   1. Ask each clarification one by one.\n"
    "   2. When asking for clarification and you have specific options in mind, present them to the user, "
    "so they can choose the option instead of having to retype the entire response.\n"
    "   3. Do not proceed until you have received all the needed clarifications.\n"
    "5. Write the plan to a memory file, so that it is retained even if compaction happens.\n"
    "6. Present the plan to the user briefly. Do NOT ask for approval to proceed.\n"
    "7. Immediately switch to execute mode (using the `mode_set` tool) and follow the steps for "
    "*Execute mode*."
)


def build_mode_provider(spec: HarnessAgentSpec) -> Any:
    """The AgentModeProvider for *spec*, or None for MAF's default provider (UDR-0163 D2).

    - mode disabled -> None (MAF builds none).
    - ``ask`` -> today's behaviour byte for byte: a provider only when the YAML chose
      an initial mode (UDR-0119 D4), otherwise MAF's default.
    - ``skip`` -> always a provider whose instructions are MAF's own map with ONLY
      ``plan`` replaced. The map is read from the PUBLIC attribute of a default
      provider, never from a private constant, so ``execute`` follows each MAF wave.
    """
    from agent_framework import AgentModeProvider

    if spec.mode_disabled:
        return None
    if spec.mode_plan_approval == "ask":
        return AgentModeProvider(default_mode=spec.mode_initial) if spec.mode_initial else None
    base = dict(AgentModeProvider().mode_instructions)
    base["plan"] = PLAN_MODE_SKIP_APPROVAL_INSTRUCTIONS
    return AgentModeProvider(default_mode=spec.mode_initial, mode_instructions=base)


def loop_looping_modes(spec: HarnessAgentSpec) -> list[str] | None:
    """``looping_modes`` for ``todos_remaining()`` (PRP-0181, UDR-0163 D1).

    With mode enabled the loop continues only in ``execute``: a run that ended in
    ``plan`` asked the user something, and continuing it would answer in the user's
    place. With mode DISABLED it must be None -- there is no mode provider, the mode
    would resolve to MAF's first default (``plan``) and the loop would never run.
    """
    return None if spec.mode_disabled else ["execute"]


# The file-memory subdirectory under CODING_WORKSPACE_DIR (UDR-0119 D7, UDR-0162 D3).
# The file-access store has no subdirectory of its own any more: it shares the project
# root with the shell (PRP-0244, UDR-0225 D3).
FILE_MEMORY_SUBDIR = "agent-file-memory"

# Application default output-token budget for compaction (PRP-0144, UDR-0125 D3,
# amending UDR-0119 D9). A backend constant, deliberately NOT an env var -- the
# UDR-0094 D5 precedent, where DEFAULT_CONTEXT_WINDOW replaced an env-configurable
# equivalent; the operator knob is the per-agent `compaction.maxOutputTokens`.
#
# It exists because MAF builds NO compaction strategy unless BOTH token budgets
# are present (_harness/_agent.py:119) and validates only the window
# (_agent.py:530-539). An unset maxOutputTokens therefore disabled compaction
# silently, while the GUI toggle, the CTR-0194 policy summary, and the YAML
# template published in PRP-0135 all reported it as ON. An unset budget now means
# "resolve to the application default", never "disable the feature".
#
# In the pinned MAF this value feeds _assemble_compaction and nothing else: it
# sets WHERE compaction fires, never how much the model may generate.
DEFAULT_HARNESS_MAX_OUTPUT_TOKENS = 32_768


def resolve_compaction_budget(spec: HarnessAgentSpec) -> tuple[int | None, int | None, str]:
    """Resolve (max_context_window_tokens, max_output_tokens, source) for ``spec``.

    Returns ``(None, None, "disabled")`` when the YAML disables compaction. The
    ``min(..., window // 8)`` clamp guarantees MAF's precondition
    ``0 < max_output < max_window`` for any catalog window -- including a small
    one -- without a second validation path.

    ``source`` reports where the numbers came from for the CTR-0192 policy
    summary (UDR-0125 D4): ``catalog`` (both resolved by the application),
    ``yaml`` (both declared), or ``mixed``.
    """
    if spec.compaction_disabled:
        return None, None, "disabled"
    window = spec.max_context_window_tokens or providers.get_max_context_tokens(spec.model_id)
    output = spec.max_output_tokens or min(DEFAULT_HARNESS_MAX_OUTPUT_TOKENS, max(window // 8, 1))
    declared = (spec.max_context_window_tokens is not None, spec.max_output_tokens is not None)
    source = {(True, True): "yaml", (False, False): "catalog"}.get(declared, "mixed")
    return window, output, source


def _workspace_dir() -> Path | None:
    raw = (settings.coding_workspace_dir or "").strip()
    if not raw:
        return None
    return Path(raw)


def _resolve_function_tools(names: list[str]) -> list[Any]:
    """Resolve built-in function-tool names to callables (UDR-0119 D2).

    Mirrors the availability gates of the assembly chokepoint
    (``app.agui.agent_factory._build_tools_and_instructions``) via the CTR-0178
    static registry: a recognized-but-gated-off name contributes no tool (the
    declarative-lane convention); coding tools were already rejected by the
    mapping (UDR-0119 D7).
    """
    from app.agent.declarative.tool_inventory import BUILTIN_FUNCTION_TOOLS

    available = {t.name for t in BUILTIN_FUNCTION_TOOLS if t.available()}
    out: list[Any] = []
    for name in names:
        if name not in available:
            logger.info("Harness tool function:%s is gated off; contributing no tool.", name)
            continue
        fn = _import_function_tool(name)
        if fn is not None:
            out.append(fn)
    return out


def _import_function_tool(name: str) -> Any | None:
    """Import one built-in function tool by callable name (lazy, gate-checked)."""
    try:
        if name.startswith("weather_"):
            from app.weather import tools as weather_tools

            return getattr(weather_tools, name, None)
        if name == "rag_search":
            from app.rag.tools import init_rag_search, rag_search

            init_rag_search(
                chroma_dir=settings.chroma_dir,
                collection_name=settings.rag_collection_name,
                top_k=settings.rag_top_k,
            )
            return rag_search
        if name in ("image_generate", "image_edit"):
            from app.image_gen import tools as image_tools

            return getattr(image_tools, name, None)
        if name == "decision_evaluate":
            from app.decision.tools import decision_evaluate

            return decision_evaluate
        if name == "manage_user_memory":
            from app.agent.user_memory import manage_user_memory

            return manage_user_memory
        if name == "manage_memory":
            from app.agent.agent_memory import manage_memory

            return manage_memory
        if name == "manage_cron":
            from app.cron.tool import manage_cron

            return manage_cron
        if name == "manage_pipeline":
            from app.pipeline.tool import manage_pipeline

            return manage_pipeline
        if name == "manage_webhook":
            from app.webhook.tool import manage_webhook

            return manage_webhook
        if name == "ontology_query":
            from app.ontology.tool import ontology_query

            return ontology_query
        if name.startswith("computer_"):
            # PRP-0189 amendment A7: Computer Use is mountable into a harness run.
            from app.computer_use import tools as computer_tools

            return getattr(computer_tools, name, None)
    except Exception:
        logger.warning("Harness tool function:%s failed to import; skipped.", name, exc_info=True)
        return None
    logger.info("Harness tool function:%s is not a known built-in; skipped.", name)
    return None


def _resolve_mcp_tools(servers: list[str]) -> list[Any]:
    """Resolve whole-server MCP selections to the SHARED MCPTool instances.

    Only whole servers are selectable for harness agents (the mapping rejects
    per-tool ids) so the shared instances are passed WITHOUT mutating their
    ``allowed_tools`` -- the exposure follows the MCP override store (CTR-0121)
    exactly as it does for the registry agents. A disabled or unknown server
    contributes no tool.
    """
    if not servers:
        return []
    try:
        from app.mcp.lifecycle import get_mcp_tools
        from app.mcp.overrides import get_override_store
    except Exception:  # MCP subsystem unavailable
        return []
    store = get_override_store()
    wanted = set(servers)
    out: list[Any] = []
    for tool in get_mcp_tools():
        server = getattr(tool, "name", "") or ""
        if server in wanted and not store.server_disabled(server):
            out.append(tool)
    return out


def resolve_tools(spec: HarnessAgentSpec) -> list[Any]:
    """Resolve the YAML allow-list to tool instances (CTR-0178 identifier space).

    PRP-0185 / UDR-0167 D5: the offering's capability gates are applied HERE, at the
    runtime chokepoint, not in the authoring picker -- a harness YAML is hand-written,
    so a picker filter would not be a gate. ``image_generation`` withholds the image
    category; ``mcp`` withholds every MCP server. ``function_calling`` has no branch
    because it is fixed-enabled (D3).
    """
    from app.agent.declarative.tool_inventory import BUILTIN_FUNCTION_TOOLS
    from app.providers.base import capability_withheld

    image_withheld = capability_withheld(spec.model_id, "image_generation")
    image_names = {t.name for t in BUILTIN_FUNCTION_TOOLS if t.category == "image"}
    # PRP-0189 amendment A7 / UDR-0171 D2: the offering's computer_use opt-out and the
    # foundry lane close the Computer category here too.
    from app.agent.model_capabilities import computer_use_closed

    computer_names = {t.name for t in BUILTIN_FUNCTION_TOOLS if t.category == "computer_use"}
    computer_closed = computer_use_closed(spec.model_id)

    fn_names: list[str] = []
    mcp_servers: list[str] = []
    for ident in spec.tool_allowlist:
        kind, _, rest = ident.partition(":")
        if kind == "function" and rest:
            if computer_closed and rest in computer_names:
                logger.info(
                    "Harness tool function:%s is withheld for offering %s (computer_use); skipped.",
                    rest,
                    spec.model_id,
                )
                continue
            if image_withheld and rest in image_names:
                logger.info(
                    "Harness tool function:%s is withheld for offering %s (image_generation); skipped.",
                    rest,
                    spec.model_id,
                )
                continue
            fn_names.append(rest)
        elif kind == "mcp" and rest:
            mcp_servers.append(rest)
    if mcp_servers and capability_withheld(spec.model_id, "mcp"):
        logger.info(
            "Harness MCP servers are withheld for offering %s (mcp capability); %d skipped.",
            spec.model_id,
            len(mcp_servers),
        )
        mcp_servers = []
    return [*_resolve_function_tools(fn_names), *_resolve_mcp_tools(mcp_servers)]


def _resolve_agent_instructions(spec: HarnessAgentSpec) -> str:
    """Resolve ``instructions.agent``: None -> the domain default;
    ``"=Identity"`` -> the Global Agent Identity (UDR-0072 D6 convention)."""
    raw = spec.agent_instructions
    if raw is None:
        return DEFAULT_AGENT_INSTRUCTIONS
    if raw.strip() == IDENTITY_SENTINEL:
        from app.agent.identity import load_identity

        return load_identity()
    return raw


def _harness_default_options(spec: HarnessAgentSpec) -> dict[str, Any] | None:
    """Build the harness Agent's ``default_options`` (PRP-0184, UDR-0166 D1/D11).

    Two things are merged here:

    - **The generation options** from the owning provider, resolved from the YAML's
      ``model.options.effort``. This is NEW: until PRP-0184 this factory passed only
      ``store`` and never called ``providers.build_model_options()``, so a harness run
      sent no ``reasoning.effort`` on the OpenAI lane and no ``thinking`` /
      ``output_config.effort`` / ``max_tokens`` on the Anthropic lane. An empty effort
      resolves to the family default inside the provider, and a ``family: bare``
      offering yields ``{}`` -- so a non-reasoning gateway model still gets a bare
      request.
    - **``store: False``**, ONLY for a client that stores server-side by default (the
      OpenAI family), exactly as the Prompt lane decides it (PRP-0142,
      agent_registry). The Anthropic Messages API is inherently client-managed and has
      no ``store`` parameter: sending it made EVERY Anthropic harness turn fail with an
      "unexpected keyword argument 'store'" TypeError from AsyncMessages.create since
      PRP-0135 (operator-reported at v0.163.0; not a MAF 1.19 change).

    ``None`` is returned when nothing applies, preserving the pre-PRP-0184 shape for a
    bare Anthropic-family offering.
    """
    options: dict[str, Any] = {}
    options.update(providers.build_model_options(spec.model_id, {"effort": spec.effort} if spec.effort else None))
    if providers.stores_responses_server_side(spec.model_id):
        options["store"] = False
    return options or None


def web_search_withheld(model_id: str) -> bool:
    """True when the offering's hosted web search is withheld (UDR-0119 D5).

    ``providers.web_search_tool()`` returning None is the ONE gate for hosted
    web search (UDR-0112 D3); the harness factory consults the same gate so a
    deployment restriction PRP-0129 closed can never resurface through a
    harness run.
    """
    try:
        return providers.web_search_tool(model_id) is None
    except Exception:
        logger.warning("Web search gate probe failed for %s; withholding.", model_id, exc_info=True)
        return True


class HarnessRuntime:
    """One built harness runtime: the MAF Agent plus its owned shell executor.

    The shell is kept alongside the agent so the per-conversation cache
    (``app.agent.harness.runtime``) can close the persistent shell process on
    eviction (LocalShellTool is single-session by contract).
    """

    def __init__(
        self,
        agent: Any,
        shell_executor: Any | None,
        *,
        project_root: str | None = None,
        project_provider: Any | None = None,
    ) -> None:
        self.agent = agent
        self.shell_executor = shell_executor
        # PRP-0244 / UDR-0225 D4: the root this runtime was BUILT for; the cache rebuilds
        # the runtime (keeping the session) when a turn names another one. None: no workspace.
        self.project_root = project_root
        self.project_provider = project_provider

    async def aclose(self) -> None:
        """Best-effort cleanup of the persistent shell process."""
        shell = self.shell_executor
        if shell is None:
            return
        try:
            aclose = getattr(shell, "aclose", None)
            if callable(aclose):
                await aclose()
            else:
                aexit = getattr(shell, "__aexit__", None)
                if callable(aexit):
                    await aexit(None, None, None)
        except Exception:
            logger.debug("Harness shell cleanup failed", exc_info=True)


def build_harness_agent(spec: HarnessAgentSpec) -> Any:
    """Build the runtime MAF Agent for one harness spec (CTR-0193).

    Thin wrapper over :func:`build_harness_runtime` for callers (and invariant
    tests) that only need the Agent.
    """
    return build_harness_runtime(spec).agent


def build_harness_runtime(
    spec: HarnessAgentSpec,
    *,
    project_abs: str | None = None,
    project_rel: str = "",
) -> HarnessRuntime:
    """Build the runtime for one harness spec (CTR-0193).

    ``project_abs`` / ``project_rel`` are the conversation's VALIDATED project root
    (``app.coding.folders.resolve_project_root``, UDR-0225 D2); None means the workspace
    root. Ignored when CODING_WORKSPACE_DIR is unset.

    Raises :class:`HarnessAgentError` for a spec with blocking warnings or an
    unbuildable client (UDR-0119 D8). Never returns a partially wired agent.
    """
    if spec.warnings:
        raise HarnessAgentError(
            "This harness agent cannot run until its warnings are resolved: " + "; ".join(spec.warnings)
        )
    if not spec.model_id:
        raise HarnessAgentError("model.id is required to build a harness agent.")

    from agent_framework import (
        FileSystemAgentFileStore,
        create_harness_agent,
        todos_remaining,
    )

    # The client is ALWAYS provider-built (CTR-0102) -- the UDR-0119 D2 invariant.
    client = providers.build_chat_client(spec.model_id)

    tools = resolve_tools(spec)
    # PRP-0189 amendment A7: when a computer_* tool is mounted, the harness gets the
    # computer_use guidance (appended to its agent instructions) and the CTR-0234
    # retention middleware, exactly like the Prompt lane.
    computer_mounted = any(getattr(t, "__name__", "").startswith("computer_") for t in tools)
    agent_instructions = _resolve_agent_instructions(spec)
    harness_middleware: list[Any] = []
    if computer_mounted:
        from app.agent.capability_guidance import ToolGuidance, render_capability_guidance
        from app.computer_use.guidance import COMPUTER_USE_GUIDANCE_NAME, COMPUTER_USE_INSTRUCTION
        from app.computer_use.retention import ObservationRetentionMiddleware

        guide = render_capability_guidance([ToolGuidance(COMPUTER_USE_GUIDANCE_NAME, COMPUTER_USE_INSTRUCTION)])
        agent_instructions = f"{agent_instructions}\n\n{guide}".strip()
        harness_middleware.append(ObservationRetentionMiddleware())

    # PRP-0291 / UDR-0271 D5: the OpenUI visual-answer guide (CTR-0302), only when the YAML opts in with
    # `openUI: {enabled: true}`. The App Setting openui_enabled governs the Prompt lane, not harness agents.
    if spec.openui_enabled:
        from app.openui import openui_guidance
        from app.openui.query import query_tools as openui_query_tools

        # PRP-0294 (UDR-0274 D2, D3): the agent's read-only tools become Query tools of its visuals. Harness agents
        # are Admin-only (no role limit), so no role is passed.
        openui_guide = openui_guidance(openui_query_tools(tools))
        if openui_guide:
            agent_instructions = f"{agent_instructions}\n\n{openui_guide}".strip()

    # Workspace-scoped capabilities (UDR-0119 D7): omitted entirely when
    # CODING_WORKSPACE_DIR is unset (the harness degrades gracefully).
    workspace = _workspace_dir()
    file_memory_store = None
    file_access_store = None
    shell_executor = None
    project_root: Path | None = None
    project_provider = None
    if workspace is not None:
        # PRP-0244 / UDR-0225 D3: ONE root for the file tools and the shell -- the
        # conversation's project folder, or the workspace root (the root the File
        # Explorer shows). The file memory does not move with the project (UDR-0162 D3).
        project_root = Path(project_abs) if project_abs else workspace
        if not spec.file_memory_disabled:
            file_memory_store = FileSystemAgentFileStore(workspace / FILE_MEMORY_SUBDIR)
        file_access_store = FileSystemAgentFileStore(project_root)
        try:
            from app.agent.harness.shell import WorkspaceShellTool

            # A THREAD-based shell executor, not MAF's asyncio one: under uvicorn
            # the running loop is a SelectorEventLoop, which on Windows raises
            # NotImplementedError for subprocess transports -- and the shell
            # environment probe runs in before_run, so an asyncio shell killed
            # EVERY harness turn before the first token. See app.agent.harness.shell
            # (the app.cron.executor / CTR-0031 technique).
            #
            # PRP-0179 / UDR-0161 D1: built never_require. MAF's default is
            # always_require, and MAF REFUSES never_require without
            # acknowledge_unsafe=True -- its ShellPolicy is a UX guard, not a sandbox.
            # The boundary is whether the harness HAS a shell at all
            # (CODING_WORKSPACE_DIR, UDR-0161 D4); the shell stays confined to the
            # workspace directory.
            shell_executor = WorkspaceShellTool(
                workdir=project_root,
                approval_mode="never_require",
                acknowledge_unsafe=True,
            )
        except Exception:
            logger.warning("Workspace shell unavailable; harness runs without shell.", exc_info=True)

    # Per-offering hosted web search gate (UDR-0119 D5): forced-safe, never an error.
    disable_web_search = spec.web_search_disabled
    if not disable_web_search and web_search_withheld(spec.model_id):
        logger.info(
            "Harness %s: web search withheld for offering %s (capability gate); disabled.",
            spec.id,
            spec.model_id,
        )
        disable_web_search = True

    # Token budgets from the Model Offering Catalog (UDR-0119 D9 as amended by
    # PRP-0144 / UDR-0125 D3): an unset maxOutputTokens resolves to the
    # application default, never to a disabled feature.
    # Built ONCE (UDR-0130 D1): the factory snapshots the Skills override store and
    # refreshes the live-build set (set_loaded_skills, CTR-0123 / UDR-0068 D4), so a
    # second call would repeat a side effect for a value the build already holds.
    #
    # PRP-0185 / UDR-0167 D9: the provider now takes the spec's allow-list, which it
    # never did -- a harness agent got EVERY enabled skill no matter what its YAML
    # said, and a `skill:` id in that YAML made the agent unbuildable. `None` still
    # means "inherit every enabled skill", so a YAML that names no skill behaves
    # exactly as it did. UDR-0167 D5: `skills: false` on the offering withholds the
    # provider outright, at this chokepoint.
    if capability_withheld(spec.model_id, "skills"):
        logger.info(
            "Harness %s: skills withheld for offering %s (capability gate); no SkillsProvider.",
            spec.id,
            spec.model_id,
        )
        skills_provider = None
    else:
        skills_provider = create_skills_provider(allowlist_names=spec.skill_allowlist)

    # CodeAct compute sandbox (PRP-0193, CTR-0193, UDR-0175 D4 / D5). Removed at build
    # time by the YAML switch or the offering's `code_act` opt-out (the chokepoint
    # skills uses); otherwise attached, and the provider itself decides per run
    # (App Setting codeact_enabled) -- which is what reaches this runtime while it is
    # cached per conversation, because an App Settings apply does not rebuild it.
    context_providers: list[Any] = []
    if spec.code_act_disabled:
        logger.info("Harness %s: CodeAct disabled by its YAML (codeAct.disabled).", spec.id)
    elif capability_withheld(spec.model_id, "code_act"):
        logger.info(
            "Harness %s: CodeAct withheld for offering %s (capability gate); no provider.",
            spec.id,
            spec.model_id,
        )
    else:
        from app.agent.codeact.provider import create_codeact_provider

        codeact_provider = create_codeact_provider()
        if codeact_provider is not None:
            context_providers.append(codeact_provider)

    # The project folder and its rules (PRP-0244, CTR-0280, UDR-0225 D7): LAST, so its
    # block follows the harness, agent and CodeAct instructions. Only with a workspace.
    if project_root is not None:
        from app.agent.harness.project_rules import ProjectRulesProvider

        project_provider = ProjectRulesProvider(
            str(project_root),
            project_rel if project_abs else "",
            rules_enabled=spec.project_rules_enabled,
        )
        context_providers.append(project_provider)

    max_window, max_output, _budget_source = resolve_compaction_budget(spec)
    # Canary, unreachable by construction above. A declared-enabled compaction
    # that resolved to no strategy MUST fail loudly at build time rather than
    # ship an agent that quietly does not compact (UDR-0125 D3).
    if not spec.compaction_disabled and (max_window is None or max_output is None):
        raise HarnessAgentError(
            f"Harness {spec.id}: compaction is enabled but its token budget did not resolve "
            f"(window={max_window}, max_output={max_output}); MAF would build no strategy."
        )

    # Initial mode (UDR-0119 D4) and plan approval (UDR-0163 D2).
    mode_provider = build_mode_provider(spec)

    agent = create_harness_agent(
        client,
        name=spec.name,
        description=spec.description or None,
        harness_instructions=spec.harness_instructions,
        agent_instructions=agent_instructions,
        tools=tools or None,
        max_context_window_tokens=max_window,
        max_output_tokens=max_output,
        # history_provider omitted => MAF-internal InMemoryHistoryProvider (D4).
        # PRP-0148 Section 4.1 needs to TRACE that provider's loads, and does it by
        # attaching an observer to MAF's own instance after construction
        # (`history_debug.attach_history_tracing`, called from the runtime cache)
        # rather than by passing one in: UDR-0119 D4's "parameter omitted" is pinned
        # by PRP-0135 / PRP-0144 invariants, and observability must not require
        # relaxing a shipped decision.
        disable_compaction=spec.compaction_disabled,
        disable_todo=spec.todo_disabled,
        disable_mode=spec.mode_disabled,
        mode_provider=mode_provider,
        disable_file_memory=spec.file_memory_disabled or file_memory_store is None,
        file_memory_store=file_memory_store,
        file_access_store=file_access_store,
        file_access_disable_write_tools=spec.file_access_disable_write_tools,
        # EXPLICIT True (the MAF default is False) for BOTH: no file tool asks for
        # approval (UDR-0161 D1). Writes are still governed by whether they exist at
        # all (fileAccess.disableWriteTools, UDR-0161 D4).
        file_access_disable_readonly_tool_approval=True,
        file_access_disable_write_tool_approval=True,
        # UDR-0130 D1: the SHARED provider, never skills_paths (see module doc).
        skills_provider=skills_provider,
        shell_executor=shell_executor,
        disable_web_search=disable_web_search,
        # NO approval coordinator (UDR-0161 D2). MAF's harness ToolApprovalMiddleware
        # is a session-state-backed coordinator that queues approval requests and
        # re-injects collected responses into the next call's messages. No harness
        # tool asks for approval, so it would have nothing to coordinate -- and wiring
        # it is what once produced
        #   400 "The following MCP approval requests have approval responses but
        #        weren't passed as input: call_..."
        # (UDR-0119 D6). It stays unwired; a turn is ONE run (UDR-0161 D8).
        disable_tool_auto_approval=True,
        # UDR-0163 D1: the loop continues in execute mode only (None when mode is off).
        loop_should_continue=todos_remaining(looping_modes=loop_looping_modes(spec)),
        loop_max_iterations=effective_loop_max_iterations(spec),
        # CLIENT-MANAGED CONVERSATION (UDR-0119 D4). The harness is built for it:
        # it sets require_per_service_call_history_persistence=True and ships an
        # InMemoryHistoryProvider with load_messages=True. But
        # OpenAIChatClient.STORES_BY_DEFAULT is True, and MAF resolves
        # "service_stores_history" as the explicit store option when set and the
        # client's STORES_BY_DEFAULT otherwise (_agents.py:1284-1294) -- so with
        # `store` left unset the SERVICE owned history:
        # the harness's own provider was skipped -- MAF says so on every run
        # ("HistoryProvider 'in_memory' has load_messages=True but the chat client
        # stores history server-side ... Set store=False to load from the
        # provider") -- and each turn's items became server-side references.
        #
        # That mismatch is what broke approval resume: a harness tool reaches the
        # provider as a SERVER-SIDE tool (the local shell), so its approval is a
        # stored `mcp_approval_request` item, and the operator's
        # `mcp_approval_response` referenced an id the service could no longer
        # resolve once the approval handshake interrupted the chain:
        #   400 The following MCP approval requests have approval responses but
        #       weren't passed as input: call_...
        # store=False removes the class of problem rather than one instance of it:
        # the conversation is carried in the request, the harness's history
        # provider loads as designed, and compaction finally sees the history it
        # is meant to compact.
        #
        # ONLY for a client that stores server-side by default (the OpenAI family),
        # exactly as the Prompt lane decides it (PRP-0142, agent_registry). The
        # Anthropic Messages API is inherently client-managed and has no `store`
        # parameter: sending it made EVERY Anthropic harness turn fail with
        # an "unexpected keyword argument 'store'" TypeError from AsyncMessages.create
        # since PRP-0135 (operator-reported at v0.163.0; not a MAF 1.19 change).
        default_options=_harness_default_options(spec),
        # PRP-0193: the CodeAct provider (or no argument at all), next to MAF's own
        # harness providers.
        **({"context_providers": context_providers} if context_providers else {}),
        # Only when a computer_* tool is mounted (CTR-0234); otherwise no middleware
        # argument at all -- no approval middleware on this lane (UDR-0161 D2).
        **({"middleware": harness_middleware} if harness_middleware else {}),
    )
    # The resolved compaction budget is logged so "is compaction actually
    # configured for this agent" is answerable from the log alone (UDR-0125 D3);
    # the two thresholds are ContextWindowCompactionStrategy's defaults applied
    # to the input budget (window - max_output).
    if max_window is not None and max_output is not None:
        _input_budget = max_window - max_output
        _compaction_desc = (
            f"on window={max_window} max_output={max_output} "
            f"evict_at={int(_input_budget * 0.5)} truncate_at={int(_input_budget * 0.8)}"
        )
    else:
        _compaction_desc = "off"
    logger.info(
        "Harness agent built: id=%s model=%s tools=%d web_search=%s workspace=%s project=%s project_rules=%s "
        "skills=%s code_act=%s openui=%s compaction=%s",
        spec.id,
        spec.model_id,
        len(tools),
        not disable_web_search,
        workspace is not None,
        (project_rel or "(workspace)") if project_root is not None else "-",
        spec.project_rules_enabled and project_root is not None,
        skills_provider is not None,
        any(p is not project_provider for p in context_providers),
        spec.openui_enabled,
        _compaction_desc,
    )
    return HarnessRuntime(
        agent,
        shell_executor,
        project_root=str(project_root) if project_root is not None else None,
        project_provider=project_provider,
    )


def preflight(spec: HarnessAgentSpec) -> dict:
    """Dry-run resolution for validation (CTR-0193): no client, no agent, no run.

    Returns the resolved policy summary plus the tool identifiers that would
    contribute a tool at build time. Used by CTR-0194 / CTR-0195 validation.
    """
    from app.agent.harness.loader import policy_summary

    resolved: list[str] = []
    try:
        from app.agent.declarative.tool_inventory import BUILTIN_FUNCTION_TOOLS

        available_fns = {t.name for t in BUILTIN_FUNCTION_TOOLS if t.available()}
        for ident in spec.tool_allowlist:
            kind, _, rest = ident.partition(":")
            if (kind == "function" and rest in available_fns) or (kind == "mcp" and rest):
                resolved.append(ident)
        # Skills are not in tool_allowlist (they reach the provider, not the tool
        # list), but the CTR-0194 caller asks "what would contribute at build time"
        # and a selected skill does (PRP-0185, UDR-0167 D9).
        resolved.extend(f"skill:{skill_name}" for skill_name in spec.skill_allowlist or [])
    except Exception:
        logger.debug("Harness preflight tool resolution failed", exc_info=True)
    return {"policy": policy_summary(spec), "resolved_tools": resolved}


__all__ = [
    "DEFAULT_AGENT_INSTRUCTIONS",
    "DEFAULT_HARNESS_MAX_OUTPUT_TOKENS",
    "FILE_MEMORY_SUBDIR",
    "HarnessRuntime",
    "build_harness_agent",
    "build_harness_runtime",
    "preflight",
    "resolve_compaction_budget",
    "resolve_tools",
    "web_search_withheld",
]
