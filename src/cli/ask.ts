import { resolve } from "node:path";
import type { UserQuestion } from "../ask-user";
import { abortable } from "../cancellation";
import type { BackgroundCommands, CommandEvent } from "../commands";
import { assertImageInputSupported, loadConfig, ModelConfig, modelId } from "../config";
import type { DeepSeekCredential } from "../credentials";
import { expandHome } from "../fs-utils";
import { imageContentPartsFromSources } from "../images";
import { LocalWorkspace } from "../local";
import type { ApprovalDecision, LocalAction, LocalActivity, UndoStep } from "../local-tools";
import { runTask } from "../service";
import { sessionDirectory, SessionLog } from "../sessions";
import { escapeTerminalControls, formatOutput, StreamingMarkdownRenderer } from "../terminal";
import { formatTodos, type TodoItem } from "../todos";
import { formatUsage } from "../tokens";
import type { ChatMessage } from "../types";
import { allowCommand, commandPrefix, commandRulesPath, isCommandAllowed } from "./command-rules";
import { parseInteger, write } from "./io";
import type { AskOptions, CliIo, CliRuntime } from "./types";

export function resolveConfig(options: AskOptions): ModelConfig {
  const config = loadConfig();
  if (options.model) config.model = modelId(options.model);
  if (options.thinking) config.thinkingEnabled = options.thinking === "on";
  if (options.reasoningEffort) config.reasoningEffort = options.reasoningEffort;
  if (!config.thinkingEnabled && options.reasoningEffort) throw new Error("--reasoning-effort requires --thinking on.");
  config.validate();
  return config;
}

/** y approves once; a approves this and later actions like it for the rest of the task. Other words refuse, and the model reads them. */
async function confirmAction(io: CliIo, question: string, signal?: AbortSignal, alsoYes = (_answer: string): boolean => false): Promise<ApprovalDecision> {
  const reply = (await abortable(io.prompt(question, false, signal), signal)).trim();
  const answer = reply.toLocaleLowerCase("und");
  if (["a", "all", "always"].includes(answer)) return "task";
  if (["y", "yes"].includes(answer) || alsoYes(answer)) return true;
  // A single character is a mistyped choice, not an explanation.
  return answer === "no" || reply.length < 2 ? false : { reply };
}

/** The answer to a question from the model: one of its options by number, or the user's own words. */
async function answerQuestion({ question, options }: UserQuestion, io: CliIo, signal?: AbortSignal): Promise<string | undefined> {
  const choices = options.map((option, index) => `  ${index + 1}. ${escapeTerminalControls(option)}\n`).join("");
  // Like the prompt, the question must stay visible when the answer goes to a file.
  write(io.stderr, `\n[Ya question]\n  ${escapeTerminalControls(question)}\n${choices}`);
  const answer = (await abortable(io.prompt(choices ? "Answer (a number or your own words; Enter to skip): " : "Answer (Enter to skip): ", false, signal), signal)).trim();
  return (options[Number(answer) - 1] ?? answer) || undefined;
}

/** Saved command rules apply only with the workspace `root` they belong to. */
export async function localConfirm(action: LocalAction, approve: boolean, io: CliIo, signal?: AbortSignal, root?: string): Promise<ApprovalDecision> {
  signal?.throwIfAborted();
  write(io.stdout, `\n[Ya local action]\n  ${escapeTerminalControls(action.summary)}\n`);
  if (action.diff) write(io.stdout, `\n${escapeTerminalControls(action.diff)}${action.diff.endsWith("\n") ? "" : "\n"}`);
  if (action.operation !== "run") {
    if (approve) write(io.stdout, "  Approved automatically.\n");
    else if (!io.stdin.isTTY) write(io.stdout, "  Denied: non-interactive local changes require --approve.\n");
    if (approve || !io.stdin.isTTY) return approve;
    return confirmAction(io, "Apply this file change? [y/N/a = all file changes in this task, or say what to do instead] ", signal);
  }
  if (root !== undefined && action.command !== undefined && isCommandAllowed(root, action.command)) {
    write(io.stdout, `  Allowed by a rule you saved in ${commandRulesPath()}.\n`);
    return true;
  }
  if (approve || !io.stdin.isTTY) {
    write(io.stdout, approve ? "  Approved automatically.\n" : "  Denied: non-interactive commands require --approve-commands.\n");
    return approve;
  }
  const prefix = root !== undefined && action.command !== undefined ? commandPrefix(action.command) : undefined;
  if (root === undefined || prefix === undefined) return confirmAction(io, "Run this command? [y/N/a = this command again in this task, or say what to do instead] ", signal);
  let always = false;
  const decision = await confirmAction(io, `Run this command? [y/N/a = this command again in this task/p = always allow "${prefix}" in this workspace, or say what to do instead] `, signal,
    (answer) => { always = answer === "p"; return always; });
  if (always) {
    try {
      allowCommand(root, prefix);
      write(io.stderr, `Saved. To undo it, edit ${commandRulesPath()}.\n`);
    } catch (error) {
      write(io.stderr, `[Could not save this rule: ${error instanceof Error ? error.message : String(error)}]\n`);
    }
  }
  return decision;
}

function showTodos(todos: TodoItem[], io: CliIo): void {
  if (!todos.length) return;
  const done = todos.filter((todo) => todo.status === "completed").length;
  write(io.stderr, `\n[Plan ${done}/${todos.length}]\n${escapeTerminalControls(formatTodos(todos)).replace(/^/gmu, "  ")}\n`);
}

export function showLocalActivity(activity: LocalActivity, io: CliIo): void {
  if (!activity.auditWarning) return;
  const sanitized = escapeTerminalControls(activity.auditWarning).replace(/\n/gu, " ");
  write(io.stderr, `[Ya warning] ${sanitized}\n`);
}

function showCommandEvent(event: CommandEvent, io: CliIo): void {
  if (event.type === "start") write(io.stderr, `\n[Ya command${event.background ? " in the background" : ""}] ${escapeTerminalControls(event.command)}\n  cwd: ${escapeTerminalControls(event.cwd)}\n`);
  else if (event.type === "output") {
    // What a server prints at any moment would end up in the middle of answers and approval prompts.
    if (!event.background) write(io.stderr, event.text);
  } else {
    const result = event.result;
    write(io.stderr, `\n[Ya command ${result.status}] exit=${result.exitCode ?? "null"} ${(result.durationMs / 1_000).toFixed(1)}s\n`);
    if (result.stdoutTruncated || result.stderrTruncated) write(io.stderr, "  Output truncated; Ya receives the last 64 KiB of each stream.\n");
    if (result.error) write(io.stderr, `  ${result.error}\n`);
  }
}

/** An ongoing `ya chat`. */
export interface ChatSession {
  log: SessionLog;
  /** File revisions the model has seen, so it can edit a file it read in an earlier turn. */
  revisions: Map<string, string>;
  /** The file changes of each turn, for /undo. */
  undoSteps: UndoStep[][];
  /** Servers and watchers that go on running between turns. */
  background: BackgroundCommands;
  /** /compact: the next turn starts from a summary. */
  compact?: boolean;
}

/** The conversation goes on in memory when its file cannot be written. */
export function saveMessages(log: SessionLog, messages: ChatMessage[], io: CliIo, credential?: DeepSeekCredential): void {
  try {
    log.append(messages, credential);
  } catch (error) {
    write(io.stderr, `[Could not save this conversation for --continue: ${error instanceof Error ? error.message : String(error)}]\n`);
  }
}

const BELL_AFTER_MS = 10_000;

export async function runAskCommand(task: string, options: AskOptions, io: CliIo, runtime: CliRuntime, session?: ChatSession): Promise<void> {
  const json = options.format === "json";
  const { stdout } = io;
  // With JSON, stdout carries one object and everything written for people goes to stderr.
  if (json) io = { ...io, stdout: io.stderr };
  // Rings the terminal bell when Ya needs a user who may have looked away. A quick exchange stays silent.
  let lastSeen = Date.now();
  const ring = (): void => {
    if (io.stderr.isTTY && Date.now() - lastSeen >= BELL_AFTER_MS) write(io.stderr, "\x07");
  };
  const { prompt } = io;
  io = { ...io, prompt: async (...question) => {
    ring();
    try { return await prompt(...question); } finally { lastSeen = Date.now(); }
  } };
  if (options.plan && !options.local) throw new Error("--plan requires --local.");
  if (options.approveMcp && !options.mcp.length) throw new Error("--approve-mcp requires --mcp <server>.");
  if (options.workspace && !options.local) throw new Error("--workspace requires --local.");
  if (options.approve && !options.local) throw new Error("--approve requires --local.");
  if (options.exec && !options.local) throw new Error("--exec requires --local.");
  if (options.approveCommands && !options.exec) throw new Error("--approve-commands requires --exec.");
  const maxToolRounds = options.maxRounds === undefined ? undefined : parseInteger(options.maxRounds, "Tool rounds");
  const config = resolveConfig(options);
  assertImageInputSupported(config.model, options.image.length);
  const apiKey = runtime.loadAccountCredential() ?? runtime.loadApiKey();
  if (!apiKey) {
    throw new Error("Sign in with: ya login deepseek. Alternatively, set DEEPSEEK_API_KEY or, on macOS, run: ya auth deepseek");
  }
  const directory = sessionDirectory(options.workspace);
  const saved = session?.log ?? (options.continue ? SessionLog.latest(directory) : undefined);
  if (options.continue && !saved) write(io.stderr, "No earlier conversation in this directory; starting a new one.\n");
  const log = saved ?? new SessionLog(directory);
  const earlier = log.messages;
  const transcript: ChatMessage[] = [];
  const saveTurn = (): void => {
    if (session) session.compact = false;
    saveMessages(log, transcript, io, apiKey);
  };
  const images = imageContentPartsFromSources(options.image, options.imageDetail);
  let thinking = false;
  const color = (code: number): string => "NO_COLOR" in process.env ? "" : `\x1b[${code}m`;
  const endThinking = (): void => {
    if (thinking) write(io.stderr, `${color(22)}\n\n`);
    thinking = false;
  };
  const cancellation = new AbortController();
  const interrupt = (): void => cancellation.abort(new Error("Task cancelled by the user."));
  process.once("SIGINT", interrupt);
  try {
    const stdoutIsTty = Boolean(io.stdout.isTTY);
    const canStream = options.stream === "auto"
      && options.format !== "markdown"
      && !json
      && stdoutIsTty;
    const renderer = canStream ? new StreamingMarkdownRenderer(!("NO_COLOR" in process.env)) : undefined;
    const emit = renderer
      ? (chunk: string): void => {
        endThinking();
        const rendered = renderer.write(chunk);
        if (rendered) write(io.stdout, rendered);
      }
      : undefined;
    // Text streamed before a tool call is a finished paragraph; print it before approvals and tool output.
    const flushStream = (): void => {
      endThinking();
      const tail = renderer?.finish();
      if (tail) write(io.stdout, `${tail}\n`);
    };
    const showThinking = (text: string): void => {
      if (!thinking) {
        flushStream();
        thinking = true;
        write(io.stderr, `${color(2)}\n[Ya thinking]\n`);
      }
      write(io.stderr, escapeTerminalControls(text));
    };
    const undoSteps: UndoStep[] = [];
    session?.undoSteps.push(undoSteps);
    const workspace: LocalWorkspace | undefined = options.local
      ? new LocalWorkspace(
        resolve(options.workspace ? expandHome(options.workspace) : process.cwd()),
        (action) => {
          flushStream();
          return localConfirm(action, action.operation === "run" ? options.approveCommands : options.approve, io, cancellation.signal, workspace?.root);
        },
        (activity) => showLocalActivity(activity, io),
        { commandsEnabled: options.exec && !options.plan, readOnly: options.plan, signal: cancellation.signal, revisions: session?.revisions, undoSteps, background: session?.background,
          onCommandEvent: (event) => { flushStream(); showCommandEvent(event, io); },
          onTodos: (todos) => { flushStream(); showTodos(todos, io); } },
      )
      : undefined;
    if (renderer) write(io.stdout, "\n[Ya result]\n\n");

    const result = await runTask(apiKey, task, config, {
      history: earlier,
      transcript,
      maxToolRounds,
      webMode: options.web,
      onQuestion: io.stdin.isTTY ? (question) => {
        flushStream();
        return answerQuestion(question, io, cancellation.signal);
      } : undefined,
      onRemember: io.stdin.isTTY ? (note) => {
        flushStream();
        write(io.stderr, `\n[Ya memory]\n  ${escapeTerminalControls(note)}\n`);
        return confirmAction(io, "Remember this for every later task? [y/N, or say what to do instead] ", cancellation.signal);
      } : undefined,
      onSubagent: ({ description, status }) => {
        flushStream();
        write(io.stderr, `[Subagent] ${escapeTerminalControls(description)}: ${status}\n`);
      },
      onContent: emit,
      onReasoning: renderer && io.stderr.isTTY && !options.hideThinking ? showThinking : undefined,
      compact: Boolean(session?.compact && earlier.length),
      localWorkspace: workspace,
      mcp: options.mcp.length ? {
        servers: options.mcp,
        confirm: async (server, tool, args) => {
          flushStream();
          write(io.stderr, `\n[MCP] ${escapeTerminalControls(server)} / ${escapeTerminalControls(tool)}\n${escapeTerminalControls(JSON.stringify(args, null, 2))}\n`);
          if (!io.stdin.isTTY) {
            if (!options.approveMcp) write(io.stderr, "MCP call denied. Use --approve-mcp to authorize non-interactive calls.\n");
            return Boolean(options.approveMcp);
          }
          return confirmAction(io, "Call this MCP tool? [y/N/a = this tool again in this task, or say what to do instead] ", cancellation.signal);
        },
      } : undefined,
      clientFactory: (key, signal) => runtime.createClient(key, signal),
      images,
      signal: cancellation.signal,
    }).catch((error: unknown) => {
      // Keep the work an interrupted turn finished, so that "continue" can pick it up.
      if (transcript.some((message) => message.role === "assistant")) saveTurn();
      throw error;
    });
    cancellation.signal.throwIfAborted();
    if (json) {
      write(stdout, `${JSON.stringify(result)}\n`);
    } else if (renderer) {
      const tail = renderer.finish();
      if (tail) write(io.stdout, `${tail}\n`);
    } else {
      const bannerStream = stdoutIsTty || options.format === "terminal" ? io.stdout : io.stderr;
      write(bannerStream, "\n[Ya result]\n\n");
      write(io.stdout, `${formatOutput(result.content, options.format, stdoutIsTty)}\n`);
    }
    const usage = json ? undefined : formatUsage(result.usage);
    if (usage) write(io.stderr, `[Ya usage] ${usage}\n`);
    saveTurn();
  } finally {
    endThinking();
    if (!cancellation.signal.aborted) ring();
    process.removeListener("SIGINT", interrupt);
  }
}
