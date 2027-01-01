# ChatWalaʻau

**A local-first AI agent runtime — chat, tools, RAG, and MCP in one `pip install`.**

[![PyPI](https://img.shields.io/pypi/v/chatwalaau)](https://pypi.org/project/chatwalaau/)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE.md)
[![Python](https://img.shields.io/pypi/pyversions/chatwalaau)](https://pypi.org/project/chatwalaau/)

Run an AI agent workspace on localhost. Chat with models from multiple providers, work with files and documents, connect tools, and build agents and workflows — all from one app.

The UI, runtime, and local storage run on your machine. Model requests go to your configured providers.

> Built in Hawaiʻi, powered by [Microsoft Agent Framework](https://github.com/microsoft/agent-framework).

**[Documentation](https://www.chatwalaau.com)** · **[Installation](https://www.chatwalaau.com/docs/getting-started/installation)** · **[Configuration](https://www.chatwalaau.com/docs/getting-started/configuration)**

## Quick Start

> **On Windows and prefer an app?** Install **ChatWalaʻau Desktop** from the
> [Releases](https://github.com/motojinc25/chatwalaau/releases) page -- it bundles its own
> Python, so nothing else is needed. The same x64 installer also runs on Windows on ARM
> devices through emulation. Everything in the app's own `.env` -- including `${VAR}`
> references in the model catalog -- applies on start, and scheduled jobs, harness agents
> and shell tools run while the window is open. See
> [Desktop app](https://www.chatwalaau.com/docs/getting-started/desktop).

### 1. Install and initialize

```bash
pip install chatwalaau
chatwalaau init
```

The setup creates your `.env` file and offers a guided first-model configuration.

### 2. Configure credentials and a model

Add your provider credentials to `.env`. For example, with Azure OpenAI:

```ini
AZURE_OPENAI_ENDPOINT=https://<your-resource>.openai.azure.com/
AZURE_OPENAI_API_KEY=<your-key>
```

Configure at least one chat model through the setup wizard or:

```bash
chatwalaau models add
```

Models are stored in `model_offerings.jsonc`. You can also manage chat, image, embedding, and helper-model assignments in **App Settings**.

Supported providers: **Azure OpenAI · Anthropic · OpenAI · Microsoft Foundry**

See [Models & Reasoning](https://www.chatwalaau.com/docs/features/models-and-reasoning) for provider-specific setup.

### 3. Start chatting

```bash
chatwalaau
```

Open **[localhost:8000/chat](http://localhost:8000/chat)**.

> **Using Entra ID instead of an Azure API key?** See the [Authentication guide](https://www.chatwalaau.com/docs/api-and-cli/authentication).
>
> **Behind a corporate TLS proxy?** Install with `pip install "chatwalaau[corp]"`.

<details>
<summary><strong>Upgrading an existing installation</strong></summary>

```bash
pip install --upgrade chatwalaau
chatwalaau settings migrate --write
```

Runtime settings previously stored in `.env` now belong in `app_settings.jsonc`, editable through **App Settings**. Credentials, endpoints, bootstrap paths, and feature enable-gates remain in `.env`.

> **Upgrading to 0.197.0 or later is one-way.** Back up your data folder (`.sessions/`, `.usage/`, or the Desktop data folder) first: an earlier version must not be installed over it afterwards.

> **0.203.0 ships MCP SDK 2.x.** A Python MCP server that runs on ChatWalaʻau's own interpreter must import `mcp.server.mcpserver` instead of `mcp.server.fastmcp` ([details](https://www.chatwalaau.com/docs/features/knowledge-and-mcp)).

Legacy model environment variables are no longer supported. Configure models in `model_offerings.jsonc` using `chatwalaau models add` or **App Settings**.

See the [Configuration guide](https://www.chatwalaau.com/docs/getting-started/configuration) before migrating.

</details>

## Highlights

| Area | What you can do |
| --- | --- |
| **Chat & media** | Render Markdown, code, math, and Mermaid diagrams, and let the model answer with visuals (KPI tiles, tables with badges, charts, tabs) drawn from an [OpenUI](https://www.openui.com) block, with buttons and forms that answer for you and live data from the chat's read-only tools, which your next question takes along. Use voice (including real-time Live conversation), image analysis, PDF attachments, web search with citations, and a built-in paint canvas. Editing a question or regenerating an answer keeps the earlier version, and `< 1 / 2 >` switches between them or opens a tree of every version with a preview of each branch. A question and its answer can stay in the chat but out of the model's context, or be asked as a side question. |
| **Conversation controls** | Use slash commands, search, bookmarks, new tabs (Ctrl+click, middle click, or drag a chat to the tab bar), message navigation, temporary chats, Privacy Screen, a conversation size that widens the column with the text on wide screens, read-only share links (public or with an access key, up to 90 days, with an admin list to stop them), and mobile-friendly controls. Interrupted replies retain received text, mark it unsaved, and offer Retry; refusals stay separate from answers, and a refusal right after a web search is answered again without it. Long tool turns preserve loaded skill instructions. |
| **AI discussion** | Let several AI participants (proposer, critic, implementer, or your own agents) discuss a topic for a few rounds while you lead: a moderator organizes the points, everyone or only the best-suited participants speak (the decision model scores them, every choice is shown), the discussion waits for you after each step (or runs straight to the summary in auto mode), and you make the decision with a full report at hand -- then export it as Markdown, find it again in the decision log, or continue from that conclusion with a new focus. Participants can look things up with read-only web search, document and ontology tools; with a code folder of the workspace a Code analyst reads the code (read-only, secrets left out) from a map the app builds, and every cited `path:line` is checked; bounded by a token budget. |
| **Models** | Azure OpenAI, OpenAI, Microsoft Foundry, and Claude (direct or on Foundry), all configured in one model catalog -- including the speech models for voice input and read-aloud (Azure OpenAI or ElevenLabs), which apply without a restart. Availability depends on the model and deployment. |
| **Tools & Skills** | Use image tools (variations of one picture, or a set of different pictures in one step), weather and coding tools, typed decisions with probabilities (Microsoft-Decision-1), prompt templates, and Agent Skills from the catalog or any GitHub repository an admin adds (reviewed updates), or written in the app. Choose which tools each agent has; enabled tools run without an approval step. |
| **CodeAct compute sandbox** | Let every agent run a short Python snippet in an isolated sandbox for exact arithmetic, dates, unit conversion, data aggregation, JSON reshaping, and regular expressions. |
| **Computer Use (Windows)** | Let an agent see and operate desktop applications on your own Windows machine: one batch of clicks and keystrokes per decision, waits for the screen to settle instead of sleeping, drags-and-drops and draws, marks the window it controls with a glow, and stops on Ctrl+Alt+End or when you move the mouse. Watch what it sees in a live capture view, with every screenshot kept for review. Works in chat, in harness agents, and in Live conversations, with Azure OpenAI, OpenAI, and Claude models; off until you enable it. |
| **Knowledge & RAG** | Ingest PDFs into a ChromaDB-backed knowledge base. Submit, monitor, and cancel ingestion through Pipeline Jobs. |
| **Ontology** | Build RDF concept models, including named graphs, on a visual canvas. Import and export all major RDF formats, annotate statements, and query with SPARQL or natural language, optionally with RDFS or OWL 2 RL inference (computed after each save, with explanations). Agents can use your ontologies too. Values are kept exactly as written and checked against the W3C RDF 1.1/1.2 test suites. Version history with restore, an editable Data view with CSV table import (rows checked against SHACL shapes before they are added), one-click Checks, SHACL validation and OWL 2 metrics (entity, axiom and triple counts, each showing the triples behind it) are built in, and ontologies can import each other from your catalog. |
| **MCP** | Connect MCP servers using Claude Desktop-compatible configuration, or add, test and edit them in the app with secrets kept in `.env`. Use the MCP servers of a paired PC (for example Blender) from a cloud deployment with WeDX MCP Bridge. Toggle servers and tools (the choice is saved), reload connections, turn MCP off for a single model, and render interactive MCP Apps in chat on the stable MCP Apps specification (official SDK: Views get full tool results, send messages, give the model context and survive a reload). Runs on MCP SDK 2. |
| **Memory** | Maintain agent identity, user preferences, and project knowledge in editable Markdown files with automatic backups. |
| **Workspace** | Browse and edit files in a Monaco-based editor with tabs and split panes. Upload folders, download ZIPs, preview PDFs and images, and attach them to chat. Download or open files the assistant creates straight from its answer. |
| **Agents & workflows** | Define agents in YAML or a GUI. Compose workflows in a visual DAG editor with branching, loops, tool calls, human input, and live execution views. Run in chat or as background jobs. Workflow HTTP calls are opt-in, limited to allowed hosts, and size-capped. |
| **Harness agents** | Run autonomous coding agents on Azure OpenAI, Foundry, or Claude models with planning (plan approval optional), todo lists with a live task indicator, session memory that survives a restart, file and shell access in a project folder you pick per conversation (including line-range reads), optional project rules from the folder's AGENTS.md / CLAUDE.md, Skills, and context compaction whose summaries remember the steps already taken -- uninterrupted by approval prompts. |
| **Automation & Teams** | Schedule workspace scripts, chat with agents in Microsoft Teams, and summarize meeting transcripts through Microsoft Graph webhooks or on demand. |
| **API & usage** | Connect OpenAI-SDK apps via `/v1/responses` with operator controls, secure per-caller keys, and global/per-key usage limits. Bind a key to an agent that answers only from your documents. Monitor detailed token usage in a timezone-aware dashboard and export CSV for BI. Each model call is counted once across tool turns; token counts are not billing totals. |
| **Settings & diagnostics** | Manage models and runtime settings in the app, with clear notices about when changes take effect. Inspect prompts and tool availability with opt-in Prompt Dump. |
| **Local-first storage & access** | Keep sessions, vectors, and uploads on your machine. Chat history is saved through one locked write path, so a brief file conflict never wipes a conversation, and branched chats keep their title, folder, and own copies of images. Use API-key authentication, Microsoft Entra ID sign-in with Admin and User roles or a username and password, session-protected images, and restart-persistent sign-in. |

Some features require explicit enablement or additional provider configuration. See the [feature documentation](https://www.chatwalaau.com/docs/features/chat-and-ui) for setup and limitations.

## UI Preview

<p align="center">
  <img src="assets/images/screenshot1.png" alt="ChatWalaʻau chat interface with weather tools">
</p>

<details>
<summary><strong>More screenshots</strong></summary>

<p align="center">
  <img src="assets/images/screenshot2.png" alt="Mermaid diagrams in chat">
  <img src="assets/images/screenshot3.png" alt="Image analysis">
  <img src="assets/images/screenshot5.png" alt="Conversation search">
  <img src="assets/images/screenshot6.png" alt="Image generation">
</p>

</details>

## Documentation

Full guides are available in **English and 日本語**, with full-text search.

- **Get started:** [Installation](https://www.chatwalaau.com/docs/getting-started/installation) · [Desktop app (Windows)](https://www.chatwalaau.com/docs/getting-started/desktop) · [Configuration](https://www.chatwalaau.com/docs/getting-started/configuration) · [Authentication](https://www.chatwalaau.com/docs/api-and-cli/authentication)
- **Use the app:** [Chat & UI](https://www.chatwalaau.com/docs/features/chat-and-ui) · [Voice & Live conversation](https://www.chatwalaau.com/docs/features/voice-and-speech) · [Models & Reasoning](https://www.chatwalaau.com/docs/features/models-and-reasoning) · [Memory & Sessions](https://www.chatwalaau.com/docs/features/memory-and-sessions) · [AI Discussion](https://www.chatwalaau.com/docs/features/ai-discussion)
- **Build agents:** [Tools & Skills](https://www.chatwalaau.com/docs/features/agents-and-tools) · [Knowledge & MCP](https://www.chatwalaau.com/docs/features/knowledge-and-mcp) · [Declarative Agents](https://www.chatwalaau.com/docs/features/declarative-agents) · [Computer Use](https://www.chatwalaau.com/docs/features/computer-use) · [CodeAct](https://www.chatwalaau.com/docs/features/agents-and-tools#codeact)
- **Integrate:** [OpenAI-compatible API](https://www.chatwalaau.com/docs/api-and-cli/openai-compatible-api) · [CLI](https://www.chatwalaau.com/docs/api-and-cli/cli) · [Usage Statistics](https://www.chatwalaau.com/docs/api-and-cli/usage-statistics) · [Token Usage Dashboard](https://www.chatwalaau.com/docs/features/token-usage-dashboard)
- **Develop & deploy:** [Development Setup](https://www.chatwalaau.com/docs/deployment/development) · [Networking & Operations](https://www.chatwalaau.com/docs/deployment/operations)

## Development

The backend uses **Python + uv**; the frontend uses **pnpm**.

For prerequisites, local development commands, and production builds, see the [Development Setup guide](https://www.chatwalaau.com/docs/deployment/development).

## Supported Platforms

Windows 10/11 · macOS (Intel / Apple Silicon) · Linux

## About the Name

**Walaʻau** means “to chat, talk, or converse” in Hawaiian. Built in Hawaiʻi, this project uses the name with respect and gratitude for the Hawaiian language and its community.

## License

[Apache-2.0](LICENSE.md)
