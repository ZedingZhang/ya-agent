# CLI, Tools, Configuration, and Long-Term Memory

[English README](../README.md) | [中文 README](../README.zh-CN.md)

## CLI usage, output formats, and streaming

```sh
ya --help
ya ask --help
ya ask "Explain recursion"
ya ask --web on "Compare the latest evidence for two approaches"
ya ask --thinking on --reasoning-effort max "Analyze this decision"
ya ask --thinking on --reasoning-effort low "Summarize this function"
ya ask --image ./chart.png "Explain this chart"
```

### Multi-turn conversations

```sh
ya ask "Draft release notes from CHANGELOG.md"
ya ask -c "Shorten them to five bullets"
ya                       # interactive; the same as: ya chat --local --exec
```

- Each `ya ask` that reaches an answer, or stops after the model has started working, saves its turn in a session for the current directory (the `--workspace` root with `--local`). Without `-c/--continue`, it starts a new session. With it, it goes on with the session used last in that directory.
- `ya chat` takes the same options as `ya ask` and needs an interactive terminal. Every message runs as one `ya ask --continue` turn, so local tools, approvals, web, MCP and subagents work the same way. Ctrl+C cancels the running turn; at the message prompt it quits. `ya chat -c` resumes the last session. The post-answer memory feedback prompt is skipped in chat.
- Later turns also see earlier tool calls and their results, including those of a turn that failed or that you cancelled with Ctrl+C, so “continue” picks up where it stopped, also after a restart. When the conversation gets too long, the model [replaces it with a summary](#long-conversations).
- Each session is an append-only JSONL file, `<YA_HOME>/cli-conversations/<hash of the directory>.<id>.jsonl`, with one line for each turn and owner-only permissions. **It contains what the tools returned, such as file contents and command output.** Your DeepSeek credential and bearer tokens are redacted; other secrets that a command prints are not. Images are not saved, and Ya’s own file tools cannot open these files.
- `/new` in `ya chat` starts a new session and keeps the old one. Sessions stay until you delete them with [`ya history clear`](#local-history).
- Conversations from Ya 0.8.0 and earlier can still be continued. They hold only the text of your messages and Ya’s answers.

- `/undo` in `ya chat` takes back the file changes of the last turn that made any, and tells the model; repeat it to go further back. It restores edited files, removes files and folders Ya created, and moves files back. Anything that changed after Ya wrote it is left alone and reported. Changes made by shell commands or MCP tools are not undone, and the record ends with the session.
- `/plan` in `ya chat --local` turns [plan mode](#plan-mode) on or off.
- `/auto` in `ya chat --local` turns automatic approval on or off, like `--approve` and, with `--exec`, `--approve-commands`. Shell commands are not sandboxed, so use it only where you would run them yourself. MCP calls still ask.
- `/compact` makes the next message start from a [summary](#long-conversations) of the conversation so far.
- In a terminal, `ya` without a command chats in the current directory with file tools and shell commands. Options work too, such as `ya -c` or `ya --plan`.

### Saved options

Put options that you always want in `<YA_HOME>/cli-options` (`~/.ya/cli-options` by default), one per line. They apply to every `ya ask` and `ya chat`, before the options you type:

```text
# lines that start with # are ignored
--mcp notes
--thinking on
```

An option you type replaces a saved one that takes a single value; `--mcp` adds to the saved servers. A saved switch, such as `--local`, cannot be turned off for one call. Ya's file tools do not open this file, and a repository cannot bring its own.
- `/model` shows the model of this session, and `/model pro` or `/model flash` changes it. The saved default stays the same.
- `/<skill>` starts a [skill](#agent-skills), for example `/notes for today`; `$notes` works as well. An unknown command lists the skills and sends nothing to the model.

Interactive terminals render Ya's common Markdown subset. Redirected output preserves raw Markdown for scripts and files:

```sh
ya ask --format terminal "Create a concise table"
ya ask --format markdown "Create a concise table" > answer.md
ya ask --format json "Create a concise table" > answer.json
```

- `--format json` (`ya ask` only) prints one object with `content`, `usage` and, with `--exec`, `commands`. Progress, diffs and errors go to `stderr`, and nothing is streamed. If the task fails, `stdout` stays empty and the exit code is not 0.
- After each answer, `stderr` shows the task's token usage, including subagents and the share of input read from DeepSeek's cache.

- When Markdown output is redirected, the result banner goes to `stderr`.
- The post-task feedback prompt appears only when both `stdin` and `stdout` are interactive terminals (disable explicitly with `--no-feedback`).
- Answers stream by default in an interactive terminal, including while the model uses web search, MCP or local workspace tools. Text it writes before a tool call stays visible and is printed before that tool's approval prompt or output; the answer starts a new paragraph. Pipes and Markdown output remain buffered. Use `--stream off` to disable streaming.
- **Parallel tool calls:** when the model asks for several reads in a row (listing, reading or searching files, web search, web pages, subagents), up to 4 run at the same time. File changes, commands, MCP tools and skills always run one at a time, in order.
- **Web search and page reading:** unless `--web off`, the model gets `web_search` to find pages and `web_fetch` to read one. With an API key, `web_search` uses [DeepSeek's search API](https://api-docs.deepseek.com/guides/search/), which returns the 5 best results with a summary and **costs $0.75 per 1,000 searches that find something**, on top of model tokens. With DeepSeek account sign-in it uses DuckDuckGo, which is free but returns only titles and links. With the default `--web auto` it decides for itself whether a request needs them; `--web on` also requires at least one search; `--web off` removes both tools. `web_fetch` returns the page title and readable text, preferring the `<main>` or `<article>` element, at most 40,000 characters per call; the model passes `nextOffset` to read further. It follows up to 5 redirects, reads at most 2 MiB, gives up after 20 seconds, and accepts only text content (HTML, plain text, JSON, XML). It refuses local and private network addresses (loopback, private ranges, link-local, cloud metadata) for the URL and every redirect, checked on the address actually connected to. It does not use system proxy settings. DuckDuckGo often blocks automated searches. If it asks for a human check instead of returning results, `web_search` reports that as an error.
- **Task plan:** every local workspace task (`--local`) also gives the model `todo_write`. For multi-step work it sends its whole checklist (at most 30 steps, each `pending`, `in_progress` or `completed`, at most one in progress), and each update is printed to `stderr` as `[Plan done/total]` followed by the steps, so the answer on `stdout` stays clean. The tool only records the plan; it reads and changes nothing and needs no approval. The list is not saved after the task.
- **Questions from the model:** in an interactive terminal, a `--local` task also gives the model `ask_user`, for a decision that neither the files nor a sensible default can settle. Answer with the number of a suggestion or in your own words. Enter skips the question, and the model goes on with its best judgment. Subagents and non-interactive runs cannot ask.

- **Terminal bell:** in an interactive terminal, Ya rings the bell when it waits for an approval or an answer, or finishes, and more than 10 seconds have passed since your last input. Most terminals can mute the bell or show it as a flash or a badge.

## Models, thinking, and API timeouts

Desktop model menus display the current model versions. CLI aliases and API IDs follow DeepSeek's [official model list](https://api-docs.deepseek.com/quick_start/pricing/):

| CLI alias | API model ID | Current model version | Image input |
| --- | --- | --- | --- |
| `flash` (default) | `deepseek-flash` | `DeepSeek-V4.1-Flash-1214` | Yes |
| `pro` | `deepseek-v4-pro` | `DeepSeek-V4-Pro-0813` | No |

Save defaults via `ya config set`:

```sh
ya config set model pro
ya config set thinking on
ya config set reasoning-effort max
```

- **Thinking & reasoning effort:** supports `low`, `high`, and `max` in the CLI, desktop, and saved configuration. Ya defaults to thinking off, with `high` selected when thinking is enabled. Override per request with `ya ask --thinking on --reasoning-effort low "..."`. API-key requests send `reasoning_effort`, while platform-account requests send `output_config.effort`, following DeepSeek's [thinking-mode guide](https://api-docs.deepseek.com/guides/thinking_mode/).
- **Request timeouts:** API attempts allow up to 90 seconds for the initial response. Non-streaming attempts have a 90-second total deadline. After a streaming response starts, its 90-second idle timeout resets as data or heartbeats arrive, so an active answer can continue beyond 90 seconds. These limits apply to both API keys and platform accounts. Stop or `Ctrl+C` cancels the request; a failed stream is not retried after visible text has been delivered.
- **Configuration storage and migration:** stored at `~/.ya/config.json` (set `YA_HOME` to choose another state directory) and compatible with earlier Python releases. Older model names (`deepseek-v4-flash`, `deepseek-v4-flash-vision-exp`, the `vision` alias, and the `deepseek-v4.1-flash` and `deepseek-v4-pro-0813` names this project briefly shipped) are normalized to the current API IDs when loaded. DeepSeek also continues to accept the two older Flash API IDs and routes them to `DeepSeek-V4.1-Flash-1214`.

- **Showing the reasoning:** when answers stream to a terminal and thinking is on, the CLI shows the reasoning dimmed on `stderr` before the answer. `--hide-thinking` turns that off.

## Agent skills

A skill is a reusable workflow for a task. For example, save the following as `~/.ya/skills/meeting-notes/SKILL.md` (or under `$YA_HOME/skills`).

```markdown
---
name: meeting-notes
description: Turn meeting notes into decisions and action items.
---
Group decisions by topic. List each action item with its owner and due date.
Mark missing owners and dates as open questions.
```

Type `$meeting-notes Summarize these notes …` in a desktop bot, or use the CLI. Single quotes preserve the dollar sign in PowerShell and POSIX shells.

```shell
ya skills list
ya ask '$meeting-notes Summarize these notes: June will send the proposal on Friday.'
ya skills list --workspace .
ya ask --local --workspace . '$meeting-notes Summarize notes/planning.md'
```

For a shared project workflow, commit `.agents/skills/<name>/SKILL.md` at the workspace root. Skills in `.claude/skills` work too; `.agents` takes precedence when names match. The CLI discovers project skills with `--local`. A desktop bot discovers them through its folder grant when folder tools are active for the task. Personal skills are available to all bots and take precedence when names match.

Start a request with `$<name>` and a space to load that skill directly. For other requests, Ya gives the model the available names, scopes and short descriptions. The model can call `load_skill` to read the instructions it needs. Turns with automatic skill selection buffer the answer. Explicit skill requests can stream when other tools are off. Subagents do not get skills.

Use a lowercase name of up to 64 letters, digits and single internal hyphens matching the directory name. Supply a YAML description of up to 1,024 characters and a nonempty Markdown body. Ya considers up to 32 immediate skill directories per location and skips invalid files and files over 32 KiB. Each new task picks up changes. A workspace skill can reference nearby files relative to its directory through the bot’s existing workspace tools. Applying a skill uses the task’s existing permissions and approval prompts.

## MCP tools

Define trusted MCP servers in `~/.ya/mcp.json` (under `YA_HOME` when set). For example, replace the local script path or remote endpoint below with your server.

```json
{
  "mcpServers": {
    "notes": {
      "command": "node",
      "args": ["/absolute/path/to/notes-server.js"]
    },
    "catalog": {
      "url": "https://catalog.example.com/mcp",
      "bearerTokenEnv": "CATALOG_TOKEN"
    }
  }
}
```

```sh
ya mcp list
ya mcp tools notes
ya ask --mcp notes "Find my release checklist"
ya ask --mcp notes --mcp issues "Compare the checklist with open issues"
```

`list` reads the configuration. `tools` connects to one server, prints its model-facing tool names, then disconnects. Stdio servers run as your OS user, with Ya's data directory as their working directory. Use an absolute script path. The SDK inherits a small platform-specific set of environment variables such as `PATH`. To pass another variable, add its name to the server's `env` array. For Streamable HTTP, use HTTPS or loopback HTTP. Set `bearerTokenEnv` to the name of an environment variable if the server needs a bearer token.

A task can connect up to 8 servers: repeat `--mcp` for each one. They start together, and if any of them fails to start, the others are closed and the task stops before calling the model. Together they can offer at most 128 tools. In the desktop app, reopen Ya after editing the configuration, then tick the servers under **Task options**. The selection clears when the turn starts or you switch bots. A server uses its own filesystem and network permissions, independently of a bot's folder grant. Only configure programs and endpoints you trust. Ya’s built-in workspace tools treat files named `mcp.json` as sensitive.

Ya shows the server, tool name and arguments for each approval. Answer `a` to allow later calls of that same tool without asking for the rest of the task, or refuse by writing what to do instead. In scripts, add `--approve-mcp` to authorize calls to the selected servers for that task. Tool results, including server-reported errors, return to the model. Ya includes text and structured data, omits binary blocks, and truncates long results. Subagents cannot call MCP tools. The connection closes when the task ends or is cancelled.

## Vision input

Vision is native to `deepseek-flash` (the default model), so images work without switching models; the text-only `deepseek-v4-pro` rejects them. `--image` is repeatable and accepts a local file, an HTTP(S) URL, a base64 data URL, or an existing DeepSeek Files API ID:

```sh
ya ask --image ./chart.png \
  --image https://example.com/photo.webp \
  --image-detail high \
  "Compare these images and explain the important differences"

ya ask --image file-api-EXISTING_ID "Read this uploaded image"
```

- **`--image-detail`:** accepts `auto` (default), `low`, `high`, or `original`.
  - With **API-key authentication**, `low` downsizes an image to 512×512 before inference; the other values preserve the original image.
  - With **platform-account sign-in**, `auto`, `high`, and `original` are supported; `low` is rejected for local files, data URLs, and external image URLs before sending a request (labeled API-key-only in the desktop UI).
  - `file-api-*` IDs are unaffected by `--image-detail`.
- **Validation and format rules:** local files are verified by their actual file signature (magic bytes)—not their filename extension—and converted to canonical data URLs only after validation. Supported formats are **JPEG, PNG, GIF, and WebP**. Image content is allowed only with `deepseek-flash` and is placed only in the user message, as required by DeepSeek's [vision guide](https://api-docs.deepseek.com/guides/vision/) and [chat-completions schema](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/).
- **Size and count limits:** enforces DeepSeek's limit of 600 images and 8,192 characters per external URL. A single local or data-URL image may contain at most 32 MiB; Ya conservatively caps all inline image bytes at 32 MiB total so base64 expansion and the prompt stay below the API's 48 MiB request-body limit. A `file-api-*` value must refer to an image already uploaded through DeepSeek's Files API (Ya does not upload it).
- **Multi-request billing note:** every tool-call round resends the request context, and DeepSeek bills image tokens on each request. Subagents do not receive attached images.
- **Images in the workspace:** with `--local` or a desktop folder grant, `local_read` shows the model a JPEG, PNG, GIF or WebP file of up to 32 MiB, such as a screenshot. The same model, count and total size limits apply. Later chat turns do not send the image again; the model reads it again if needed.

## Subagents

When web tools or a local workspace are available, the model also gets a `task` tool. It hands a self-contained question, such as "find every caller of this function", to a subagent that works in its own context and returns only a report. This keeps long searches out of the main conversation. The model decides when to use it, so no flag or confirmation is needed.

- **Read-only:** unless you [describe your own](#your-own-subagents), a subagent can list, read and search workspace files, and use the web tools unless `--web off`. It cannot write, edit, move, run commands, call MCP tools or skills, or start further subagents. Before editing a file that a subagent read, the main agent must read it itself.
- **Context:** a subagent sees the prompt written for it and your [instruction files](#instruction-files). It does not see the conversation, long-term memory or attached images.
- **Limits:** up to 4 read-only subagents run at the same time, each for at most 30 tool rounds. Subagents use the same model and thinking settings as the task.
- **Progress and cost:** progress appears on `stderr` as `[Subagent] <description>: <status>`, and in the desktop status line. Reported token usage includes completed subagents. If one fails, the main agent gets the error and can continue. Stopping the task stops its subagents.

### Your own subagents

Describe a specialized subagent in `<YA_HOME>/agents/<name>.md`, or in `.agents/agents/<name>.md` at the workspace root to share it with a project. A personal one takes precedence when names match. The model sees the name, description and tools of each, and chooses one when it fits.

```markdown
---
name: test-fixer
description: Runs the tests and fixes what fails. Use it after a larger change.
tools: local_list, local_read, local_search, local_edit, local_run
---
Run the tests first. Fix the code, not the tests, and report what you changed.
```

- `tools` lists everything the subagent may use: `local_list`, `local_read`, `local_search`, `local_mkdir`, `local_write`, `local_edit`, `local_move`, `local_run`, `web_search` and `web_fetch`. Without it, the subagent is read-only. A file with an unknown tool is skipped.
- It never gets a tool that the task itself lacks: no commands without `--exec`, and no changes in plan mode.
- Its changes and commands need the same approvals as the main agent's, and `/undo` covers its file changes. Subagents that can change something run one at a time, each for as many tool rounds as a coding task.
- Names follow the rules for skills, and a file holds up to 32 KiB. Ya reads up to 32 from each folder.

Subagents replace Tree of Agents: `--toa`, `--toa-workers`, `--toa-token-budget`, `--toa-timeout` and the `ya ask --yes` flag no longer exist. Saved settings that contain Tree of Agents fields still load.

## Local workspace tools (`--local`)

Local mode gives Ya scoped file tools for one workspace:

```sh
ya ask --local --workspace "$PWD" "Create notes/summary.md from the text files here"
```

The tool set can:

- list directories;
- read and search bounded UTF-8 text;
- create one directory at a time;
- create or replace text files (`local_write`), including missing parent folders, which the approval shows;
- edit existing files with revision-checked, exact replacements (`local_edit`);
- move or rename files and directories.

The file tools **cannot delete files**. Every change displays an absolute path and requires approval (unified diffs are capped at 200 lines). At the prompt, answer `a` to apply this and every later file change of the same task without asking again. Any answer longer than one character, other than the listed choices, refuses the change and is passed to the model, so you can write what it should do instead. `--approve` applies all file changes of the invocation without asking and still prints each diff. In a non-interactive shell, file changes are denied without it.

### Plan mode

```sh
ya ask --local --plan "How should we add pagination to the user list?"
```

With `--plan`, the model can list, read and search the workspace, use the web tools and start subagents, but gets no tool that changes files or runs commands, even with `--exec`. It answers with a plan. In `ya chat`, type `/plan` to turn the mode off and then ask Ya to carry the plan out. MCP servers you select stay available, with their usual approvals. The desktop app has the same mode in Task options.

### Hooks

Hooks run your own commands before or after Ya's tool calls, for example to protect files or format code. Put them in `<YA_HOME>/ya-hooks.json`:

```json
{
  "before": [{ "tools": ["local_write", "local_edit"], "command": "case \"$YA_FILE\" in */migrations/*) echo 'Do not edit migrations' >&2; exit 1;; esac" }],
  "after": [{ "tools": ["local_write", "local_edit"], "command": "npx prettier --write --ignore-unknown \"$YA_FILE\"" }]
}
```

- `tools` lists tool names, such as `local_run` or an MCP tool's name; without it, a hook applies to every tool. Hooks apply to the CLI, to subagents and to desktop tasks. Hooks on tools that only read can run at the same time, because those calls do.
- A `before` hook that fails (exit code other than 0, or no exit within 60 seconds) blocks the call, and the model sees what the hook printed. It runs before any approval prompt. An `after` hook runs when the call returns a result, also if you denied the change; if it fails, its output is added to the result.
- Each hook gets the call as JSON on `stdin`: `event`, `tool`, `arguments`, `cwd` and, after the call, `result`. `YA_FILE` holds the absolute path when the call has a `path` argument. `local_move` has `source` and `destination` instead, and `local_run` can change any file, so a hook that protects files should check those in the JSON too.
- Hooks run in the workspace with the same shell and environment as `local_run`, **without approval**. A hook that runs project tools, such as `npx prettier`, runs code from that project.
- The file is in Ya's home and never read from a workspace, so a cloned repository cannot bring hooks. If it is not valid, tasks stop with an error instead of running without their hooks.
- If a hook changes a file Ya just wrote, the model must read it again before its next edit.

### Instruction files

Ya gives these files to the model as guidance on conventions, commands and style. They cannot change permissions or approvals.

- **Personal:** `<YA_HOME>/AGENTS.md` applies to every task, also without `--local`, in the desktop app and in subagents. Use it for preferences such as the language of answers.
- **Project:** when a task has workspace tools (`--local` in the CLI, or a desktop folder grant), Ya reads `AGENTS.md` and then `CLAUDE.md` from the workspace root before the conversation. They take precedence over the personal file.
- **Folders:** the first time a task reads a file in a folder below the root, or lists the folder, the result also carries the `AGENTS.md` and `CLAUDE.md` of that folder and of the folders between it and the root. Folders inside `node_modules` are left out, and searches do not load any.

A `CLAUDE.md` identical to the `AGENTS.md` next to it is included once. Personal, project and folder instructions are each capped at 32 KiB; the model can read the rest of a workspace file with `local_read`. Workspace files are read through the same grant and sensitive-file rules as other reads.

### Long conversations

When a request passes 400,000 tokens, counted by DeepSeek with an estimate for what was added since, the model first writes a summary of it. DeepSeek's models read up to 1M tokens. The summary replaces the earlier turns and tool results. The instruction files, your current request and the latest tool results stay as they are. This works in the middle of a long task and between turns, in the CLI, the desktop app and subagents.

The summary is one extra model request that takes a moment, and its tokens count in the usage line. Details that it leaves out are gone for the model, which can read files again. Saved conversations keep your original messages and Ya's answers. Type `/compact` in `ya chat` to summarize earlier, for example before a new topic.

### Confinement, search, and audit logs

- Reads remain inside the resolved workspace. Symlink escapes, dangling symlinks, `.git`, `.env`, credentials, private keys, secret stores such as `secrets.json`, `client_secret.yaml` or `.secrets` (matched case-insensitively; source files such as `secrets.ts` stay readable), binary files, invalid UTF-8, and files larger than **1 MiB** are blocked.
- Writes, edits, and moves reject sensitive paths before approval.
- Search returns at most **100** filename and text matches. By default the query is a case-insensitive substring. With `regex: true` it is a case-sensitive regular expression run on V8’s linear-time engine, so no pattern can hang the search; that engine does not support lookarounds or backreferences (as with ripgrep’s default engine), and such patterns are rejected with an explanation. Patterns are limited to 500 characters. `glob` limits the search to matching files, such as `*.ts`, `src/**/*.test.ts` or `*.{ts,tsx}`; without a query, the matching files are listed.
- Recursive searches skip paths matched by `.gitignore` files at and below the search root (globs, `**`, anchoring, `dir/` and `!` negation; a `.gitignore` above the search root is not read), plus directories named `node_modules`, `dist`, `.next`, `.venv` and `__pycache__` at any depth. Selecting an ignored or excluded directory explicitly as the search root searches its contents while still applying the rules to its descendants. `.gitignore` matching is linear in the pattern and path length, so a hostile repository cannot stall it.
- Action audit logs record metadata only—never file content or diffs—and rotate at 1 MiB with three archives. Clear them with:

```sh
ya audit clear
ya audit clear --yes  # required in a non-interactive shell
```

### Revision-checked edits (`local_edit`)

For existing files, Ya prefers `local_edit`:

- An edit holds 1–100 `{old_text, new_text}` replacements. With `replace_all`, one of them changes every occurrence, for example to rename something. Ya remembers the SHA-256 `revision` of each file the model read, wrote or edited, and rejects an edit if the file has changed since or was never read. Library callers can still pass `expected_revision` themselves.
- One `local_read` returns at most **2,000 lines** or **256 KiB**. A partial result adds `startLine`, `endLine`, `totalLines`, and `truncated`; the model reads further with `offset` (first line, from 1) and `limit` (line count). The `revision` always covers the whole file, so an edit can follow a partial read.
- Each non-empty `old_text` must match **exactly once** in the original file; ambiguous, missing, or overlapping matches reject the whole batch before approval. Use surrounding context for insertion and an empty `new_text` for deletion. There is no fuzzy matching. The one exception is line endings: in a file that uses CRLF throughout, an edit written with LF is applied as CRLF.
- Approval shows the resulting diff. After approval, the tool rechecks the path, file identity, permissions, and content before publishing through a same-directory atomic rename. Conflicts require a fresh read and new edits.
- Read-only files are refused (because rename requires only directory write permission and would otherwise overwrite user-protected files).
- Untouched content (including BOM and line endings) is preserved, along with ordinary permission bits and, where supported by the platform, owner and group; when Ya cannot restore the owner it refuses rather than transferring ownership to your account. Because publishing replaces the file with a new one, ACLs, extended attributes, and hard links are not carried over, and existing hard links to the old file retain the previous content.
- Rejected batches leave the original file intact. `local_write` remains available for new files and explicitly needed whole-file replacement.

## Command execution and verification

Enable `local_run` in the CLI for a coding task with `--local --exec`. Ya inspects the repository's scripts, selects relevant tests, type checks, or builds, reads failure output, repairs the code, and reruns verification:

```sh
ya ask --local --exec --workspace "$PWD" "Fix the bug and run the relevant tests and type check"
```

For an unattended task, file changes and shell commands require separate authorizations:

```sh
ya ask --local --exec --approve --approve-commands --no-feedback "Fix the bug and verify it"
```

- **Approval and input safety:** every command approval displays the exact shell command, absolute working directory, and timeout. Press `Ctrl+C` in the CLI to cancel pending approvals, API requests, and the running command's process tree.
  - Commands containing terminal control characters are rejected before approval (LF and tab are allowed).
  - Commands are limited to **8,192 characters** and **50 lines**, and consecutive blank or whitespace-only lines are refused. On Windows without Git Bash a command must be **one line** (join steps with `&&`), because `cmd.exe /c` runs only the first line.
  - CLI approvals show the complete, unchanged command with its line count, and escape terminal control characters inside file paths and diffs visibly.
  - `--approve-commands` runs all commands of that invocation without asking, in a terminal too. `--approve` does **not** approve commands. Without `--approve-commands`, interactive terminals prompt for every command. Answer `a` to run that exact command in the same directory again later in the task without asking, even with another timeout. Write what to do instead to refuse the command and tell the model why.
  - Answer `p`, when offered, to always allow commands that start with the shown words, such as `npm test` or `npm run build`, in this workspace. Anything may follow them except shell operators, redirections, variables and substitutions; such commands still ask. Ya offers no rule for flags like `node -e` or for programs such as `rm`, `sudo`, `curl` and shells. Rules also apply in non-interactive shells. They are stored in `<YA_HOME>/command-rules.json`, never in the workspace, so a cloned repository cannot bring its own; delete an entry there to revoke it. An allowed `npm test` runs whatever the project defines, including changes Ya made.
  - With `--exec`, the model also gets the branch and up to 50 changed files from `git status` at the start of each request. This runs without approval, with file-system monitors disabled, and is skipped in a repository that configures its own Git filters.
  - Library callers can pass `signal` to `runTask` to cancel local tools and pending approvals without configuring a second signal on `LocalWorkspace`.
- **Execution runtime and limits:**
  - Runs via `/bin/sh -c` on macOS/Linux. On Windows, Ya uses Git Bash when Git for Windows is installed in its usual place or its `cmd` folder is on `PATH`, and `cmd.exe /d /s /c` otherwise; it never uses WSL's `bash.exe`. Git Bash puts its own programs first on `PATH` and rewrites arguments like `/F` as paths, so flags of Windows programs need `//F`. Commands inherit the installed project toolchain, and `stdin` is closed. Interactive programs do not work.
  - **Background commands:** for a development server or a watcher, the model can set `background`. The approval says so, and is separate from one for the same command in the foreground. The call returns after about 2 seconds with the first output; `local_output` then reads what is new, waits up to 60 seconds for the command to exit, or stops it. Up to 4 can run at once, without a time limit. **They all stop when the task ends.** In `ya chat` they go on running between turns, and stop with `/new` or when the chat ends. Ctrl+C also stops those that the running turn started. The CLI shows when they start and end, but not their output.
  - Process-tree termination uses OS process controls; if cleanup cannot be confirmed, the result reports an error and bounds output draining instead of hanging.
  - Default timeout is **120 seconds** (the model can request an integer from **1 to 600 seconds**).
  - Each tool result retains the last **64 KiB** of `stdout` and `stderr`, with explicit truncation flags.
  - Tasks with local workspace tools, in the CLI or a desktop folder grant, allow up to **60 tool rounds** for inspection, repair, and verification (other tasks retain the 6-round limit). Set another limit, up to 500, with `--max-rounds <count>`. Final answers must report the checks performed and any failures, denied commands, or incomplete checks.
  - Tool rounds stream from DeepSeek, so a long generation is bounded by the 90-second idle timeout rather than a total deadline. Each single-agent turn may produce up to **65,536** output tokens, thinking included. A context that gets too long is [summarized](#long-conversations).
  - A reply cut off at the output limit is never executed as a tool call; the model is asked to continue in smaller steps. A final answer cut off at the limit ends with a notice that it may be incomplete.
  - When the round limit is reached, Ya asks for a final answer with the tool definitions still attached but `tool_choice: none`, so the request stays valid for the account (Messages API) endpoint while no further tool can run.

> [!WARNING]
> Shell commands execute with your user account's permissions and are **not sandboxed**—only the initial working directory is confined to the resolved workspace. See [Security and authentication](security-and-auth.md#command-execution-boundaries-and-environment-allowlist) for environment allowlist and `npm install` lifecycle script risks.

## Long-term memory

```sh
ya memory review
ya memory approve CARD_ID
ya memory reject CARD_ID
ya memory revoke CARD_ID
ya memory prune          # supports --include-candidates and --yes
```

Ya uses [Octop Memory](https://github.com/TencentCloud/octop-memory) `1.0.4` backed by SQLite at `~/.ya/memory.sqlite` (or `$YA_HOME/memory.sqlite`), in namespace `ya`:

- **Approval lifecycle:** explicit user feedback creates native candidates with evidence. Approval creates canonical atoms (`AtomCard`), and task context uses `MemoryService.recall()` for multilingual search, ranking, deduplication, and prompt budgeting. Rejection and revocation retire the corresponding atoms. Pruning removes selected cards and their native evidence records.
- **Bounds:** Ya stores at most **100** cards and deterministically selects up to **3** approved cards per task. Pass `--show-memory` to `ya ask` to inspect the selection before an answer.
- **Python runtime setup:** install `octop-memory==1.0.4` into a **Python 3.12+** environment accessible to Ya:

```sh
python -m pip install octop-memory==1.0.4
```

- Set `YA_MEMORY_PYTHON` to the full path of that environment's Python executable when using a virtual environment or launching the desktop app with a different `PATH`. Otherwise Ya tries `python` and `py` on Windows, and `python3` and `python` on macOS/Linux.
- The Python adapter (`octop-memory.py`) ships inside npm, standalone CLI, and Electron packages; Python and `octop-memory` are installed separately. Reads of an empty memory store return empty results; runtime failures for an existing store report an actionable error.
- On Windows, the memory adapter resolves interpreter names from absolute directories in `PATH` and launches the resulting full path. It starts Python with `-E -P` to exclude the working directory from its default import path and ignore inherited `PYTHON*` settings (`PYTHONPATH`, `PYTHONHOME`). Install `octop-memory` into the selected interpreter's environment or its standard user site-packages directory.
- **Migration and concurrency:** on first access, Ya imports legacy `memory.json` transactionally, preserving card IDs, kinds, evidence, statuses, creation times, and versions. A database marker makes migration resumable after failure and prevents repeated imports after success; the original `memory.json` remains as a backup (including records later pruned from SQLite). Concurrent processes serialize Octop schema initialization with `memory.init.lock` beside the database; the OS releases the lock when the initializer closes the file or exits. After migration, listing and recalling cards read Ya’s review metadata without rewriting it.

## Local history

Use `ya history clear` to delete saved CLI sessions, which include tool output. Choose `audit` to clean up individual actions across active and archived logs. Desktop bot conversations, saved diffs and command output are managed in desktop **Settings → Storage management**, which can delete CLI sessions too.

```sh
ya history clear --dry-run                                 # Preview sessions last used over 30 days ago (default)
ya history clear sessions --older-than 90                  # Confirm in an interactive terminal
ya history clear audit --from 2026-11-01 --to 2026-11-07   # Include both local calendar dates
ya history clear audit --undated --dry-run                 # Preview records with unknown dates
```

Use either date bound on its own for an open-ended range, or use the same date twice to select a single day. Session dates refer to the last turn, and a session is deleted as a whole. Audit dates refer to when the action occurred. `--all` selects every eligible record in the chosen category, including undated records. The command displays the matching count and estimated bytes before prompting. Use `--yes` for non-interactive deletion.

Ya 0.8.0 and earlier also kept task records in `<YA_HOME>/tasks.json`. Ya no longer writes them, and only the desktop reads the file, to date conversation turns from before turns had dates. You can delete it.
