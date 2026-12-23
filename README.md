# Ya

[English](README.md) | [中文](README.zh-CN.md)

Ya is a desktop and CLI agent for DeepSeek built around **persistent named bots instead of disposable sessions**.

Rather than opening throwaway chat sessions, you keep dedicated bots for recurring jobs—each with its own name, optional standing instructions, ongoing conversation history, drafts, and folder access. Ya defaults to `DeepSeek-V4.1-Flash-1214` (with vision) and supports `DeepSeek-V4-Pro-0813`, stores long-term memory locally in SQLite via Octop Memory, shows diffs before changing files, and offers a CLI for one-off tasks and shell verification (`--local --exec`).

## Desktop preview

Work directly with the default **Ya** bot or create named bots for ongoing projects and roles. Pick any bot in the sidebar to continue right where you left off; inspect its folder, file diffs, recalled memory, tool activity, and pending approvals in the right-hand panel.

![Ya desktop workspace: bot navigation on the left, conversation and composer on the right, and Settings at the bottom-left](assets/ya-gui-workspace-screenshot.png)

## Highlights

- **Bots instead of sessions:** create named bots with optional standing instructions, keep each bot's drafts, conversation history, and file diffs across restarts, and switch between bots instead of starting throwaway chats.
- Each bot keeps its full transcript locally. Its index links requests and completed replies, so revisiting a project can recover a correction from a later “continue” turn within the 32 KiB history budget.
- **Built for DeepSeek:** supports `deepseek-flash` (`DeepSeek-V4.1-Flash-1214`, vision) and `deepseek-v4-pro` (`DeepSeek-V4-Pro-0813`), thinking effort (`low`, `high`, `max`), browser platform-account sign-in (PKCE), and API keys.
- **Per-bot folder access & diff approval:** desktop bots start with no filesystem access until you grant one folder; file tools cannot delete files and show diffs before writing; shell commands (desktop **Allow shell commands**, CLI `--local --exec`) require separate confirmation.
- **Reviewable local memory:** feedback after an answer creates candidate memory cards in local SQLite (`octop-memory==1.0.4`); only cards you approve are recalled in future tasks.
- **Subagents:** the model can hand research to up to four parallel read-only subagents, each with its own context, and gets back only their reports. You can [describe your own](docs/cli-and-tools.md#your-own-subagents) in Markdown, also ones that edit files or run commands. The CLI and desktop show their progress.
- **Instruction files:** `~/.ya/AGENTS.md` applies to every task; workspace tasks also load `AGENTS.md` and `CLAUDE.md` from the workspace root and from the folders they work in. [Details](docs/cli-and-tools.md#instruction-files)
- **Long conversations** continue from a summary the model writes when the context is full. [Details](docs/cli-and-tools.md#long-conversations)
- **Agent skills** let desktop bots and the CLI reuse workflows from `SKILL.md` files. Start a request with `$skill-name` or let Ya choose from personal and authorized workspace skills. [Write and use a skill](docs/cli-and-tools.md#agent-skills)
- **MCP tools** connect up to 8 local or remote servers for one task. Tick them in desktop Task options or repeat `ya ask --mcp <server>`. Each call shows the tool and arguments for approval. [Configuration and examples](docs/cli-and-tools.md#mcp-tools)
- **Desktop app & CLI:** both interfaces share config, auth, memory, and cross-process task history; the Electron renderer has no direct Node.js or filesystem access and talks to the main process over a narrow preload bridge.

## Quick start

### 1. Install

Download standalone CLI or desktop binaries from the [latest GitHub Release](https://github.com/ZedingZhang/ya-agent/releases/latest) (see [Installation and standalone releases](docs/installation.md)), or install from source:

```sh
git clone https://github.com/ZedingZhang/ya-agent.git
cd ya-agent
npm ci
python -m pip install octop-memory==1.0.4
npm link
```

> [!NOTE]
> Source installs and npm tarballs require **Node.js 22+**. Long-term memory requires **Python 3.12+** with `octop-memory==1.0.4`. Building or testing the desktop app from source also requires **CMake 3.15+** and a C compiler.

### 2. Sign in to DeepSeek

- **Platform account (recommended, all platforms):** open **Settings → DeepSeek platform account → Sign in with DeepSeek** in the desktop app, or run `ya login deepseek` in the CLI.
- **API key:** export `DEEPSEEK_API_KEY`, store one in macOS Keychain via `ya auth deepseek`, or enter a session-only key in desktop **Settings**.

On macOS, both API keys and platform account grants are stored in Keychain; on Linux and Windows, platform account grants are stored as plaintext JSON (`~/.ya/auth/credentials.json`). See [Authentication, security boundaries, and networking](docs/security-and-auth.md) for storage and security details.

### 3. Run Ya

Launch the desktop app from source with `npm run gui`, or use the CLI directly:

```sh
ya ask "Explain this project"
ya ask --thinking on --reasoning-effort max "Compare these two designs"
ya ask --image ./chart.png "Explain this chart"
ya ask --local --exec --workspace "$PWD" "Fix the bug and run the relevant tests"
```

## Desktop app

- **Bots, not sessions:** start with **Ya** or press `Ctrl/⌘+N` (**New bot**) to give a bot a name and standing instructions; each keeps its own conversation history and draft, and you can edit its profile anytime via **Edit bot**.
- **Per-bot folder grants:** open **Files → Choose folder… → Grant access** to scope file tools to one directory and its subfolders, backed by native directory-identity checks where supported; replace or **Revoke access** anytime.
- **File diffs without Git:** successful `local_write` and `local_edit` actions render expandable inline diff cards and record per-operation history in **Changes**.
- **Workspace controls:** `Ctrl/⌘+B` toggles the sidebar, `Ctrl/⌘+Enter` sends a task, model and reasoning selectors save immediately, and **Task options** manages local tools, web search, and image detail. Bilingual **English / 简体中文** UI and **Memory** review are built in.
- **Shell commands:** turn on **Allow shell commands** in Task options (with local tools on) to let a bot run tests and builds in its granted folder. Each command shows its exact text, directory and timeout and needs your approval.

<details>
<summary>More desktop screenshots</summary>

**New bot dialog** — configure a bot name and optional standing instructions:

![New bot dialog with a Patch reviewer name and standing review instructions](assets/ya-gui-new-bot-en.png)

**Bot folder access** — review, replace, or revoke a bot's scoped directory grant in the Files panel:

![Allowed folder panel in the desktop app showing Choose folder and Revoke access](assets/ya-gui-bot-folder-access.png)

**Settings** — categorized full-frame Settings view with live bilingual search and immediate auto-save (`Ctrl/⌘+,`):

![Desktop settings view showing vertical navigation, search bar, and General settings](assets/ya-gui-settings-general-en.png)

</details>

See the [Desktop application guide](docs/desktop.md) for full details on bot migration, diff limits, atomic writes, and IPC isolation.

## CLI at a glance

```sh
# Ask, stream, and pipe Markdown
ya ask "Explain recursion"
ya ask --web on "Compare recent benchmarks"
ya ask --format markdown "Create a concise table" > answer.md

# Multi-turn: follow up on the last answer here, or chat interactively
ya ask -c "Now make it shorter"
ya   # same as: ya chat --local --exec; /undo, /plan, /auto (approve automatically), /compact, /model, /<skill>

# Plan without changing anything, or get JSON for a script
ya ask --local --plan "How should we add pagination?"
ya ask --format json "Explain recursion" > answer.json

# Vision input (deepseek-flash)
ya ask --image ./chart.png --image-detail high "Read this chart"

# Local workspace tools and verified shell execution
ya ask --local --workspace "$PWD" "Summarize the notes directory"
ya ask --local --exec --workspace "$PWD" "Fix the bug and run the test suite"

# Configuration, memory, auth, and audit logs
ya config set model pro
ya config set thinking on
ya config set reasoning-effort max
ya memory review
ya memory approve CARD_ID
ya auth-status deepseek
ya audit clear
ya history clear tasks --older-than 30 --dry-run
```

### Models

| CLI alias | API model ID | Current model version | Image input |
| --- | --- | --- | --- |
| `flash` (default) | `deepseek-flash` | `DeepSeek-V4.1-Flash-1214` | Yes |
| `pro` | `deepseek-v4-pro` | `DeepSeek-V4-Pro-0813` | No |

> [!WARNING]
> `--local --exec` runs approved shell commands with your user account's permissions (not sandboxed—only the initial working directory is confined, with a default environment allowlist). Review commands and install scripts carefully before approving.

See the [CLI, tools, configuration, and memory reference](docs/cli-and-tools.md) for all flags, limits, `local_edit` semantics, and Octop Memory setup.

## Desktop vs. CLI

| Capability | Desktop GUI | CLI |
| --- | --- | --- |
| Persistent named bots & saved chat history | Yes | Per-directory conversations (`ask -c`, `ya chat`) |
| Scoped workspace file tools & approval diffs | Yes (per-bot folder grant) | Yes (`--local`, optional `--approve`) |
| Approved shell command execution (`local_run`) | Yes (per-task opt-in, each command approved) | Yes (`--local --exec`, optional `--approve-commands`) |
| Task plan for multi-step work (`todo_write`) | Yes (shown above the answer) | Yes (printed to `stderr`) |
| Plan mode & undo of file changes | Yes | Yes (`--plan`, `/undo` in `ya chat`) |
| Background commands, questions from the model & refusals with a reason | Yes | Yes (interactive terminal for questions and reasons) |
| DeepSeek account sign-in & vision input | Yes | Yes |
| Web search, subagents & thinking controls | Yes | Yes |
| Octop Memory review & pruning | Yes | Yes (`ya memory ...`) |

## Platform support

| Operating system | CLI | Desktop GUI | Credentials |
| --- | --- | --- | --- |
| macOS Apple Silicon & Intel | Standalone executable | Native `.app` bundle | Account & API key in Keychain (`ya auth deepseek`), or `DEEPSEEK_API_KEY` |
| Linux x64 (glibc) | Standalone executable | AppImage | Account in `~/.ya/auth/credentials.json` (`0600`); `DEEPSEEK_API_KEY` or session GUI key |
| Windows x64 | Standalone `.exe` | Portable `.exe` | Account in `~/.ya/auth/credentials.json` (ACLs); `DEEPSEEK_API_KEY` or session GUI key |

Standalone binaries bundle their JavaScript runtime. See [Installation and standalone releases](docs/installation.md) for download instructions and SHA-256 verification, and [Release signing](docs/release-signing.md) for macOS notarization and signing details.

## Contributing

New to open source? We'd love to see your first pull request (PR) here. Clarifying a sentence in the docs, adding a test, or fixing a bug you ran into are all good ways to start. You're welcome to use AI tools to understand the code, write a patch, or improve the docs.

If you're looking for a place to start, browse the [open issues](https://github.com/ZedingZhang/ya-agent/issues). When you open a PR, tell us what you changed, why, and how you checked it. The maintainers will review and respond to your PR as soon as they can.

## Development and project layout

Requires **Node.js 22+**, **Python 3.12+** with `octop-memory==1.0.4`, and **CMake 3.15+** with a C compiler. Production builds write to `dist/typescript/`.

```sh
npm ci
npm run check              # typecheck, Vitest suite, and production build
npm run smoke:gui          # verify Electron IPC/preload/renderer and navigation
npm run gui                # build and launch the desktop app
npm start -- --help        # build and run the CLI
npm run test:watch         # watch unit tests
npm run package:cli        # package standalone CLI for the current host
npm run package:gui        # package Electron app for the current host
```

```text
src/
  cli.ts                   CLI entry point and approval prompts
  config.ts                validated persistent model configuration
  account.ts               DeepSeek platform browser PKCE sign-in and revocation
  credentials.ts           Keychain and file-backed credential storage
  keychain.ts              macOS security Keychain integration
  deepseek.ts              DeepSeek HTTP, SSE streaming, retry, and tool loop
  messages.ts              DeepSeek Messages API adapter for account auth
  images.ts                validated vision sources and content blocks
  local.ts                 confined local filesystem tools and audit log
  workspace-files.ts       file operations of the CLI, as folder-io.ts has them for the desktop
  edits.ts                 revision-checked exact text replacement engine
  publish-edit.ts          atomic edit publishing preserving permissions/ownership
  file-diff.ts             unified diff generation and preview truncation
  commands.ts              approved shell execution, output bounds, process cancellation
  memory.ts                typed Octop Memory process adapter
  octop-memory.py          SQLite memory lifecycle, recall, and JSON migration
  orchestrator.ts          agent loop, subagents, web, and local orchestration
  tokens.ts                token usage totals
  cancellation.ts          shared AbortSignal propagation helpers
  tasks.ts                 durable cross-process task identity and lifecycle store
  task-records.ts          task record schema, validation, and secret redaction
  task-store-lock.ts       cross-process file locking for task store
  service.ts               shared CLI/GUI task service
  terminal.ts              safe terminal Markdown renderer
  web.ts                   web search tool and result parser
  web-fetch.ts             web page reader with private-address blocking
  types.ts / version.ts    shared types, public index.ts exports, package version
  gui/
    main.ts                Electron main process and validated IPC
    preload.ts             narrow context-isolated preload bridge
    renderer/              desktop UI: workspace actions, DOM events, settings and settings search
    controller.ts          GUI state and shared-service facade
    layout.ts / menu.ts / markdown.ts / shared.ts / index.html / styles.css / settings.css
    folder-grants.ts       per-bot directory grants and native identity checks
    folder-io.ts           folder-scoped filesystem read/write/edit/search
    folder-move.ts         folder-scoped move/rename and atomic staging
    scoped-path.ts         symlink-safe path resolution inside granted folders
    native/                C helpers for directory identity, moves, and grant commit
tests/                     Vitest behavior and regression test suite
```

## Documentation

- [Installation and standalone releases](docs/installation.md) — standalone binaries, npm tarball, source install, SHA-256 verification
- [Desktop application guide](docs/desktop.md) — persistent named bots, folder grants, diffs, atomic writes, renderer isolation
- [CLI, tools, configuration, and memory](docs/cli-and-tools.md) — flags, models, vision, subagents, local tools, `--exec`, Octop Memory
- [Authentication, security boundaries, and networking](docs/security-and-auth.md) — PKCE login, Keychain/plaintext storage, env allowlist, TLS proxies
- [Release signing](docs/release-signing.md) — macOS Developer ID / ad-hoc signing, notarization, verification

## License

[MIT](LICENSE)
