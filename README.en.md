<p align="center">
  <img src="docs/images/logo.svg" width="96" height="96" alt="dsh-agent-takeover logo" />
</p>

<h1 align="center">dsh-agent-takeover</h1>

<p align="center">
  <strong>Zero-dependency native cross-agent session handoff plugin for DeepSeek Harness (DSH)</strong>
</p>

<p align="center">
  <code>v0.2.0</code> · <code>Node.js &gt;= 22.19.0</code> · <code>0 Runtime Dependencies</code> · <code>MIT License</code>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <a href="docs/context-engineering.md">Context Engineering</a> ·
  <a href="docs/privacy.md">Privacy &amp; Data Flow</a>
</p>

When you hit a `429` rate limit, context overflow, or simply want to switch models from **Codex, Claude Code, Gemini CLI, or Antigravity**, `dsh-agent-takeover` compresses multi-megabyte local session logs into a high-signal, source-linked **Handoff Capsule** grounded in live Git state and project rules—so you can resume seamlessly inside DeepSeek Harness (DSH) without losing key constraints.

## UI Preview

> All screenshots below use sanitized demo data. The UI supports live switching between **Claude (Warm Ivory & Terracotta)** and **DeepSeek (Crisp Ice White & Signature Blue)** themes, plus **List / 2-Column Grid** views.

### Claude Theme · List View & KPI Overview
![Claude Theme List View](docs/images/claude-list.png)

### DeepSeek Theme · 2-Column Card Grid View
![DeepSeek Theme Grid View](docs/images/deepseek-grid.png)

### Confirmation Drawer · Mission, Next Steps & Milestone Recall
![Confirmation Drawer](docs/images/confirm-drawer.png)

### Handoff Receipts · Status, Tools/Recall and Stall Detection
![Handoff Receipts and Stall Detection](docs/images/receipt-history-demo.png)

## Quick Start (30 seconds)

1. Keep working in Codex / Claude Code / Gemini CLI / Antigravity; stop when you hit 429, a nearly full context window, or want to switch models.
2. Open **Agent Takeover** in the DSH left sidebar, pick the session, and review the mission, next steps, and supplements.
3. Click **Confirm & Launch**; the plugin creates or reuses a DSH session and dispatches the handoff capsule.
4. Open **Handoff History** to see receipts: first-turn completed, tool running, possibly stalled, or error. Use **Open DSH Session** to inspect or continue.

## Key Features

- **Zero Runtime Dependencies**: Built purely on native Node.js modules—no build step, safe for `--ignore-scripts` installation.
- **Multi-Agent Discovery & Incremental Disk Cache**: Built-in parsers for **Codex, Claude Code, Gemini CLI, and Antigravity**, extensible to any custom local agent via `~/.dsh/agent-takeover-adapters.json`. Persistent `mtime + size` disk caching enables millisecond re-scans.
- **High Compression Without Losing Critical Context (Two-Stage Pipeline)**:
  - **Stage 1 Local Rule Engine (Default, Free, Offline)**: Preserves early, mid-session, and latest constraints, active task plans (`update_plan` / `TodoWrite` / `task.md`), live `git status` & `git diff`, project instructions (`AGENTS.md` / `CLAUDE.md`), detected skills, and `.dsh/takeover-lessons.md` lesson cards—while unwrapping raw Codex JSON command envelopes into clean, actionable error summaries.
  - **Stage 2 Optional Model Refinement**: Optionally refine with the DSH host model or any OpenAI-compatible endpoint (including local Ollama), with deterministic redaction and an outbound field preview before sending.
- **On-Demand Lossless Recall (`takeover_recall`)**: Source logs remain strictly read-only. Inspect and pin exact turns from the confirmation drawer, or let the resumed DSH agent query `takeover_recall` only when stuck.
- **Multi-Session Merge & Incremental Delta Handoff**: Merge multiple related sessions into one capsule, and push incremental deltas to an existing DSH session whenever the source session grows.
- **Handoff Receipts & Stall Detection**: After dispatch, the plugin listens to the target DSH session's `session/event` stream and shows **admitted / running / first turn completed / error / stopped / possibly stalled** in Handoff History. Receipts include first-step and first-tool timings, tool and `takeover_recall` counts, token usage, and a redacted preview of the latest assistant reply. A session is flagged when it has not started for 120s or has no progress for 300s (a running tool is not flagged); tune with `DSH_TAKEOVER_FIRST_STEP_TIMEOUT_MS` / `DSH_TAKEOVER_IDLE_TIMEOUT_MS`. Receipts persist in `~/.dsh/takeover-receipts.json`, and "first turn completed" is deliberately not called task completion.
- **Claude & DeepSeek Dual Themes**: Includes 4-card KPI overview, workspace quick-filter pills, segmented sorting, and List / Grid layout switching.

## Architecture & How It Works

The plugin follows a **three-layer architecture** (Discovery & Indexing → Context Engineering → DSH Host Bridge):

```text
Local Agent Logs (Codex / Claude Code / Gemini / Antigravity / Custom)
        │  [src/parsers.js + src/adapters.js]
        │  • Fault-tolerant JSONL / JSON / Markdown parsing
        │  • Persistent mtime + size index cache (~/.dsh/agent-takeover-cache.json)
        ▼
Structured Session Model (Turns · Plan · Quota/Error Signals · Skills · Offsets)
        │  [src/capsule.js + src/context.js + src/privacy.js]
        │  • Truth Hierarchy: Live Git files > Confirmed plan > Historical summary
        │  • Rule-based redaction for API keys, tokens, emails, and IDs
        │  • Codex JSON tool-envelope unwrapping for clean error next steps
        │  • Token budgets: compact (~1k) / standard (~2.4k) / deep (~5.2k tok)
        ▼
Confirmation UI & DSH Host Integration
        │  [ui/* + src/server.js + src/index.js + client/index.cjs]
        │  • Native Cordis sidebar.panellist + main panel & /api/agent-takeover API
        │  • Registers DSH tools: takeover_list / takeover_resume / takeover_recall
        │  • Ticket-verified dispatch via sessionController with session reuse
```

## Installation

Requirements: **Node.js ≥ 22.19.0**, **DSH ≥ 0.2.3**.

### Option 1: Install via npm / Plugin Marketplace (Recommended)

```bash
# DSH Desktop
dsh plugin --profile desktop add dsh-agent-takeover

# DSH Web
dsh plugin --profile web add dsh-agent-takeover
```

> If you use a community marketplace (such as `dshmarket` or DSH Plugin Marketplace), search for `dsh-agent-takeover` under **Plugins → Marketplace** to install in one click.

### Option 2: Install Directly from GitHub

```bash
dsh plugin --profile web add github:alvinxx1123/dsh-agent-takeover
```

### Option 3: Local Tarball Install (Dev / Offline)

```bash
# 1. Pack locally
npm pack

# 2. Install into DSH Desktop (macOS)
npx -y @deepseek-ai/dsh@next plugin --profile desktop add "$PWD/dsh-agent-takeover-0.2.0.tgz"

# 3. Fully quit (Cmd + Q) and reopen DSH Desktop
```

### Option 4: Standalone Browser UI & CLI (No DSH Host Required)

```bash
# Launch standalone local web panel (default port 4789)
node bin/dsh-takeover.js ui --port 4789 --cwd "$PWD"

# CLI commands
node bin/dsh-takeover.js list --agent all --limit 30
node bin/dsh-takeover.js capsule --agent codex --session "$SESSION_ID" --detail standard
node bin/dsh-takeover.js recall --agent codex --session "$SESSION_ID" --query "AssertionError" --limit 8
```

## Workflow

1. **Discover & Filter**: Open **跨端接力 (Agent Takeover)** from the DSH sidebar. Use the KPI cards, `/` search shortcut, workspace pills, status tabs, or List/Grid view toggle. Recently interrupted (`429` / context-limit) sessions are surfaced automatically.
2. **Preview or Merge**: Click any session to open the Confirmation Drawer, or check multiple sessions to merge them into a single handoff capsule.
3. **Review Mission & Next Steps**: Verify target workspace, Git branch, uncommitted diff count, task type, detail level (`compact` / `standard` / `deep`), and edit the exact next steps before dispatch.
4. **Recall & Pin Source Turns**: Expand **Recall Source Session** to jump by milestone range (e.g. `T1-28`) or search by keyword, then click **Pin to Capsule** to include verbatim excerpts.
5. **Launch or Save Lesson Cards**: Click **Confirm & Launch →** to create a DSH session and enqueue the handoff capsule immediately, or use **More ▴** to copy, export `.md`, or append reusable project lessons to `.dsh/takeover-lessons.md`.
6. **Incremental Delta Handoff**: When the source session gains new turns later, open **Handoff History** (or the drawer hint) and select **Send New Turns Only** to append an incremental delta to the existing DSH session.
7. **Check Handoff Receipts**: Open **Handoff History** to see each target session's status, timing, tool/recall counts, token usage, and redacted reply preview; active receipts refresh every 5 seconds. Use **Open DSH Session** to inspect the result or continue. Status reflects session progress, not task acceptance.

### How to read a receipt

| Status | Meaning |
| :--- | :--- |
| Admitted | The target DSH session accepted the dispatch; the first turn has not started |
| Running | The first turn has started |
| Tool running | A tool call is executing; this is not flagged as stalled |
| First turn completed | The agent returned for that turn; not proof of task acceptance |
| Possibly stalled | No start for 120s by default, or no progress for 300s; suppressed while a tool runs |
| Error / Stopped | `turn/end` reported error, aborted, or another non-completed reason |
| Superseded | A newer incremental handoff targets the same DSH session |

## DSH Agent Tools

The plugin registers three native tools usable from any DSH chat:

| Tool | Purpose & Key Parameters |
| :--- | :--- |
| `takeover_list` | Discover local sessions (`agent`, `cwd`, `limit`) |
| `takeover_resume` | Build a single- or multi-session handoff capsule (`session_id` / `session_ids`, `detail`, `task_type`, `supplements`, `pinned_turns`) |
| `takeover_recall` | Query original session logs by keyword or turn range (`query`, `start_turn`, `end_turn`, `offset`) |

## Custom Adapters

Add a JSON array in `~/.dsh/agent-takeover-adapters.json` to support other local agents (`jsonl`, `json`, or `markdown-dir`):

```json
[
  {
    "id": "zcode",
    "label": "ZCode",
    "format": "jsonl",
    "roots": ["~/example-agent/sessions"],
    "filePattern": "*.jsonl",
    "roleField": "message.role",
    "contentField": "message.content",
    "sessionIdField": "sessionId",
    "cwdField": "cwd"
  }
]
```

## Privacy & Security

- Source session logs are **strictly read-only**—never modified or deleted.
- **Local rule engine by default**—zero outbound network requests unless you explicitly confirm Stage-2 model refinement.
- Secrets (API keys, tokens, emails, long numeric IDs) are deterministically redacted before rendering or model dispatch. See [Privacy & Data Flow](docs/privacy.md).

## Development & Verification

```bash
npm test
npm run benchmark
npm pack --offline --ignore-scripts
```

## License

[MIT](./LICENSE)
