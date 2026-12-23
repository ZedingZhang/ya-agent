# Desktop Application Guide

[English README](../README.md) | [中文 README](../README.zh-CN.md)

The desktop application uses a two-column workspace inspired by the [official DeepSeek Harness desktop and sidebar sources](https://github.com/deepseek-ai/deepseek-harness/tree/master/apps/desktop):

- **Bot navigation** on the left, with **Settings** pinned to the bottom and a separate **Memory** entry.
- **Conversation history and a compact composer** on the right.
- An optional **Files / Changes / Activity** details panel on the right for file navigation, applied diffs, and activity.
- **Pending approvals and questions** appear directly above the composer, with file changes and the content of new files shown as a colored diff of up to 200 lines. They stay visible and keyboard-accessible while you scroll the conversation.

## Persistent named bots

Instead of disposable chat sessions, the desktop app organizes work around persistent named bots. Start with the default **Ya** bot, or click **New bot** (`Ctrl/⌘+N`) to create a named bot with optional standing instructions—for example, `"Review patches and suggest a regression test."` Each model request includes the selected bot's profile and conversation history. Click **Edit bot** in the chat header to update its name or instructions at any time.

The sidebar lists the most recently used bots first and shows when each was last used. Point at a bot and click the pin to keep it at the top. With eight or more bots, a search field appears above the list.

The desktop app stores bot profiles, drafts and conversation turns in `bot-history.sqlite` in the Electron user data directory. Each turn has its own row, including its command output, image metadata and file diffs. Draft edits and streamed replies update the affected profile or turn. Opening a bot shows its latest 50 turns. Choose **Load earlier turns** at the top of the conversation to read the previous page. Earlier pages are available to topic recall and the **Changes** panel.

On first launch after upgrading, Ya imports the previous desktop history in one transaction. It preserves valid bot IDs, titles, drafts and turn order. The browser copy is removed after the import commits. Long-term memory lives in a separate file, [`memory.md`](cli-and-tools.md#long-term-memory).

### Manage local history

In **Settings → Storage**, choose **Bot conversations**, **Terminal conversations (CLI)**, or **Action audit logs**. Select records older than 30 or 90 days, or enter a custom range. Both dates are included in your local time zone. To clean up one day, use the same start and end date.

Review the matching count and estimated size, then choose **Delete selected records…** and confirm. Deleting a conversation turn also removes its saved diffs and command output. Older turns use their linked task's date when available. Choose **Unknown date** to review the count and size of records that lack a date.

![Desktop Settings Storage management view at 920x680](../assets/ya-gui-settings-storage-en.png)

Each bot keeps its full transcript locally across restarts. Its model history draws on user requests and completed replies. A request that failed before receiving an answer is still eligible, so you can sign in and ask Ya to continue. To resend an earlier image, select it again.

While the app is running, a bot's later turns also see its earlier tool calls and their results, including those of a turn that failed or that you stopped. This record stays in memory and is never saved. When it gets too long, the model [replaces it with a summary](cli-and-tools.md#long-conversations). After a restart, or when you delete one of these turns, the model gets the saved requests and replies instead. Changing or revoking the bot's folder access also clears its record.

Short histories are sent verbatim. Past dialogue has a 32 KiB budget measured in UTF-8 text plus a per-message allowance. Once the history exceeds it, up to 24 KiB goes to recent turns. Ya also keeps an excerpt of the opening exchange and looks up older tasks by the words in your request. Rare terms carry more weight and ties favor newer matches. Excerpts stay in chronological order, and `[…]` marks cuts within a message.

An explicit follow-up such as “continue” or “继续” belongs to the preceding task. If an estimate changes in that follow-up, asking about the project later can retrieve both the original exchange and its latest completed reply. A new substantive request starts its own task.

Ya indexes words from each bot's requests and completed replies locally in SQLite. Existing transcripts are indexed once on upgrade. Deleting a turn in **Settings → Storage** also deletes its index entries. Building the index uses no model calls. The bot profile, approved cards, current task and attachments have their own places in the request.

## While a task runs

- **Queue messages:** keep writing and click **Queue** or press `Ctrl/⌘+Enter`. Queued messages are sent in order when the task is complete, with the permissions shown in the message box. If the task fails or you stop it, they return to the message box instead. They are part of the saved draft, so closing the app does not lose them.
- **Read another bot:** select it in the sidebar. Its conversation is read-only until the task and the queue end; then the bot is selected. An approval or question brings you back to the running bot.
- **Progress:** the line above the message box shows the current step of the plan and the elapsed time. An approval does not take the focus while you are writing; press `Esc` to move to it.

Below each answer you can **copy** it, **retry** the request, or **edit and resend** it. Both send a new turn and leave the earlier one in place. The row also shows the tokens the provider counted. Code blocks have their own copy button.

## Per-bot folder grants and scoped file tools

Every bot starts with **no local directory access**, including bots imported from older sessions.

1. Select a bot and open **Files → Choose folder…**.
2. Confirm **Grant access** in the native picker to give the current bot access to that folder and its subfolders.
3. Ya restores the grant across restarts when the filesystem supplies a persistent directory identifier. On other filesystems, the **Files** panel prompts you to choose the folder again after restarting.
4. Pick another folder to replace the grant, or use **Revoke access** to remove it.

File changes require approval. **Allow all file changes in this task** in the approval applies the current change and every later one of the same task without asking again; the next task asks again. To refuse and say why, write what the bot should do instead in the field next to the buttons, then click **Deny** or press Enter. This works for commands and MCP calls too. Enter never approves.

**Notifications:** when another window has focus, Ya shows a system notification if an action needs your approval, the bot asks a question, or the task ends, and marks its taskbar or Dock icon. The text never mentions the content of the task. Turn notifications off in your system's settings.

**Questions from the bot:** with local tools on, the bot can ask you to decide something in the same panel. Pick a suggested answer, write your own, or click **Skip** to leave it to the bot. A question waits 10 minutes, then the task stops.

**Task plan:** with local tools on, the bot can keep a checklist for multi-step work with `todo_write`. The current plan appears above the running answer, with finished steps struck through and the step in progress in bold. It needs no approval and is not saved with the turn.

**Permissions:** the selector in the message box shows what the next task may do: **Chat only**, **Plan, read-only**, **Edit files** (the default with a granted folder) or **Edit + commands**. Ya remembers the choice for each bot until you restart the app. Granting another folder or revoking access resets it. It cannot change while a task runs.

**Plan mode:** choose **Plan, read-only** to let the bot only list, read and search its folder and answer with a plan. It gets no tool that changes files or runs commands; selected MCP servers stay available, with their usual approvals. When you agree with the plan, choose another mode and ask the bot to carry the plan out.

**Hooks and images:** [hooks](cli-and-tools.md#hooks) in `ya-hooks.json` also run for desktop tasks. A bot with a vision model can open images in its folder.

**Shell commands:** choose **Edit + commands** to give the bot `local_run`. It is never the default, and unavailable without a valid folder grant. Every command is approved separately in the approval panel, which shows the exact command, its directory and timeout; denial or a 120-second wait means it does not run. **Allow this command for this task** lets the same command run again in the same directory, even with another timeout, without asking until the task ends. The working directory must be inside the granted folder and is checked through the same folder worker as file operations, both before the approval and again just before the command starts. Output streams into the conversation and is saved with the turn. Commands run with your account permissions, are not sandboxed, and can change files outside the **Changes** history or reach the network, as with [the CLI](cli-and-tools.md#command-execution-and-verification). The bot can keep a development server or watcher running [in the background](cli-and-tools.md#command-execution-and-verification) while it works; the approval says so, and it stops when the turn ends. On macOS and Linux, before the first command, Ya reads `PATH` from your login shell (`$SHELL -ilc env`, 5-second limit) so that tools such as Homebrew and nvm are found as they are in a terminal.

Saved transcripts and drafts remain accessible if a bot's granted folder is moved or deleted:

- Opening a bot whose folder is offline disables local tools while still allowing ordinary chat.
- If another folder or volume takes the previous path's place, or if an older grant cannot verify which folder you selected, choose the folder again to restore local tools.

## File diffs and change history

**Timeline:** while a task runs, the conversation shows what happens in order: what the bot writes between tool calls, the files it looks at, commands and file changes. Successful commands fold; failed ones stay open. When the task is complete, the steps fold into one line with their count and duration above the answer; click it to open them. The steps are saved with the turn. Turns saved by an earlier version have no recorded order and list their commands and changes after the answer.

After a successful `local_write` or `local_edit`, the conversation shows an expandable diff, and the changes of a finished task are listed again below its answer. Open **Changes** in the top-right corner to review the current bot's file changes; repeated edits to the same path are recorded separately.

- Diffs show red/green additions and deletions, old/new line numbers, three lines of context, expansion for longer changes, and one-click copying.
- Cards and change history are saved with the bot, so switching bots or restarting preserves the diff at the time of each operation without requiring Git.
- Each preview retains at most **2,000 lines** and **128K characters**. Larger previews are marked as truncated while line statistics still cover the complete change; a diff calculation timeout displays an unavailable preview.
- Sensitive-path writes are rejected before approval, and non-text writes do not retain content diffs.
- **Undo last changes…** takes back the file changes of the bot's last turn that made any, after a confirmation that lists the paths; repeat it to go further back. It restores edited files, deletes files and empty folders that Ya created, and moves files back. Anything that changed after Ya wrote it is kept and reported, and the bot is told what was undone. Changes made by shell commands or MCP tools are not undone. The undo record stays in memory: it ends when you close Ya or change the bot's folder access. Diff cards stay as a record of each operation.
- The **Changes** history covers file-tool operations only (excluding changes made by shell commands) and records individual operations rather than a single combined diff. Action audits and model-facing tool results continue to contain metadata only.

## Reloading, pending approvals, and atomic writes

- Reloading the desktop cancels the current task.
- If an approved file operation is still waiting on its folder, you can resume chatting while its original turn tracks the outcome. Ya saves the turn before accepting a file approval.
- Desktop whole-file writes stage the complete content beside the destination and publish it atomically. As with `local_edit`, replacing a file preserves its ordinary permissions and ownership, while creating a new file identity (ACLs, extended attributes, and hard links are not carried over).

## Workspace controls, vision, and shortcuts

- **Keyboard shortcuts:** `Ctrl/⌘+N` creates a new bot, `Ctrl/⌘+B` collapses the sidebar, `Ctrl/⌘+,` opens or closes **Settings** (organized into **General**, **Account & API**, **Storage**, **Shortcuts**, and **About** with live search via `Ctrl/⌘+F`), and `Ctrl/⌘+Enter` sends a task.
- **Appearance:** follows the system by default. Choose light or dark in **Settings → General**.
- **Model & reasoning controls:** live in the workspace and save immediately when changed. `deepseek-flash` is selected by default and supports native vision input; select it before attaching images.
- **Task options menu:** in the composer; selects MCP servers, web search, and image detail (`low` is labeled as API-key-only while signed in with a DeepSeek account).
- **Additional capabilities:** bilingual English / 简体中文 UI, DeepSeek platform account sign-in and settings, a memory editor, subagent progress, streaming answers (including local and MCP tool loops), vision image selection, and audit-history management.

## Isolated renderer architecture

The desktop application does **not** start a local web server. The Electron renderer has no Node.js or direct filesystem access; all API calls, credential handling, and filesystem operations run in the Electron main process behind validated IPC handlers via a narrow context-isolated preload bridge.

For vision attachments, the renderer receives only opaque selection IDs plus display metadata. Local paths and image bytes remain in the main process and are cleared after the task finishes, when the selection is cleared, or when the window closes.
