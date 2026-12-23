import { conversationDirectory, loadConversation, saveConversation } from "./conversation";
import { resolveConfig, runAskCommand, type ChatSession } from "./ask";
import { write } from "./io";
import type { AskOptions, CliIo, CliRuntime } from "./types";
import { BackgroundCommands } from "../commands";
import { modelId } from "../config";
import { errorMessage } from "../guards";
import { LocalWorkspace } from "../local";
import { undoNotice } from "../local-tools";
import { discoverSkills } from "../skills";
import { escapeTerminalControls } from "../terminal";

/** Takes back the file changes of the last turn that made any, and tells the model. */
async function undoLastTurn(session: ChatSession, io: CliIo): Promise<void> {
  let steps = session.undoSteps.pop();
  while (steps && !steps.length) steps = session.undoSteps.pop();
  if (!steps) {
    write(io.stderr, "No file changes to undo.\n");
    return;
  }
  const workspace = new LocalWorkspace(session.directory, () => false, undefined, { revisions: session.revisions });
  const report = await workspace.undo(steps);
  write(io.stderr, `${escapeTerminalControls(report.join("\n"))}\nChanges made by shell commands are not undone.\n`);
  session.transcript?.push(undoNotice(report));
}

/** Multi-turn chat in a terminal. Each turn runs like `ya ask` with every earlier turn as history. */
export async function runChatCommand(options: AskOptions, io: CliIo, runtime: CliRuntime): Promise<void> {
  if (!io.stdin.isTTY) throw new Error("ya chat needs an interactive terminal. In scripts, use ya ask --continue.");
  if (options.format === "json") throw new Error("--format json works with ya ask, not with ya chat.");
  const directory = conversationDirectory(options.workspace);
  const session: ChatSession = {
    directory, history: options.continue ? loadConversation(directory) : [], revisions: new Map(), undoSteps: [], background: new BackgroundCommands(),
  };
  try { await chat(session, options, io, runtime); } finally { await session.background.stopAll(); }
}

async function chat(session: ChatSession, options: AskOptions, io: CliIo, runtime: CliRuntime): Promise<void> {
  const { directory } = session;
  let plan = Boolean(options.plan);
  let auto = options.approve && (options.approveCommands || !options.exec);
  const earlier = session.history.length / 2;
  write(io.stderr, `Ya chat${earlier ? ` · continuing ${earlier} earlier turn${earlier === 1 ? "" : "s"}` : ""}. /new starts over; /undo takes back the last file changes; /plan turns plan mode on or off; /auto turns automatic approval on or off; /compact summarizes the conversation; /model shows or changes the model; /<skill> starts a skill; /exit, Ctrl+D or Ctrl+C at the prompt quits.\n`);
  if (options.local) write(io.stderr, `Workspace: ${escapeTerminalControls(directory)}${options.exec ? " (shell commands enabled)" : ""}\n`);
  for (;;) {
    let line: string;
    try {
      line = await io.prompt(`\n${plan ? "plan " : ""}${auto ? "auto " : ""}› `);
    } catch {
      break; // End of input or Ctrl+C while waiting for a message.
    }
    const task = line.trim();
    if (!task) continue;
    if (task === "/exit" || task === "/quit") break;
    if (task === "/undo") {
      await undoLastTurn(session, io);
      continue;
    }
    if (task === "/plan") {
      if (options.local) plan = !plan;
      write(io.stderr, !options.local ? "Plan mode requires --local.\n"
        : plan ? "Plan mode on: Ya only reads and proposes a plan.\n" : "Plan mode off.\n");
      continue;
    }
    if (task === "/auto") {
      if (options.local) {
        auto = !auto;
        options = { ...options, approve: auto, approveCommands: auto && options.exec };
      }
      write(io.stderr, !options.local ? "Automatic approval requires --local.\n"
        : !auto ? "Automatic approval off: Ya asks before each change.\n"
          : `Automatic approval on: Ya changes files${options.exec ? " and runs shell commands, which are not sandboxed," : ""} without asking. MCP calls still ask.\n`);
      continue;
    }
    if (task === "/compact") {
      session.compact = session.history.length > 0;
      write(io.stderr, session.compact ? "The next message starts from a summary of this conversation.\n" : "There is no conversation to summarize yet.\n");
      continue;
    }
    if (task === "/new") {
      session.history = [];
      session.transcript = undefined;
      session.compact = false;
      await session.background.stopAll();
      saveConversation(directory, []);
      write(io.stderr, "Started a new conversation.\n");
      continue;
    }
    const [name, argument] = task.split(/\s+/u) as [string, string?];
    if (name === "/model") {
      try {
        if (argument) options = { ...options, model: modelId(argument) };
        write(io.stderr, `Model: ${resolveConfig(options).model}\n`);
      } catch (error) {
        write(io.stderr, `${errorMessage(error)}\n`);
      }
      continue;
    }
    if (/^\/[\w-]+$/u.test(name)) {
      const skills = await discoverSkills(options.local ? new LocalWorkspace(directory, () => false) : undefined);
      if (!skills.has(name.slice(1))) {
        write(io.stderr, `Unknown command ${name}. Skills: ${[...skills.keys()].map((skill) => `/${skill}`).join(", ") || "none"}.\n`);
        continue;
      }
    }
    try {
      // Feedback prompts would interrupt the conversation; memory review stays available through `ya memory`.
      await runAskCommand(task, { ...options, plan, feedback: false }, io, runtime, session);
    } catch (error) {
      write(io.stderr, `Ya error: ${errorMessage(error)}\n`);
    }
  }
}
