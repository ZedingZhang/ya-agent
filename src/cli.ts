#!/usr/bin/env node

import { Argument, Command, CommanderError, Option } from "commander";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dataHome, REASONING_EFFORTS } from "./config";
import { connectMcp } from "./mcp";
import { LocalWorkspace } from "./local";
import { discoverSkills } from "./skills";
import { escapeTerminalControls } from "./terminal";
import { loadMcpServers, mcpConfigPath } from "./mcp-config";
import { DeepSeekError } from "./deepseek";
import { STORED_HISTORY_KINDS, type StoredHistoryKind } from "./history";
import { VERSION } from "./version";
import {
  auditClear,
  authKeychain,
  authStatus,
  clearHistory,
  configSet,
  loginAccount,
  logoutAccount,
  memoryPrune,
  memoryReview,
  memorySetStatus,
} from "./cli/admin";
import { collectFeedback, localConfirm, resolveConfig, runAskCommand } from "./cli/ask";
import { runChatCommand } from "./cli/chat";
import { collectValue, makeIo, write } from "./cli/io";
import { makeRuntime, type AskOptions, type CliContext, type CliIo, type CliRuntime, type HistoryClearOptions } from "./cli/types";

export { collectFeedback, localConfirm, resolveConfig };
export type { CliContext, CliIo };

export function createProgram(io: CliIo, runtime: CliRuntime): Command {
  const program = new Command()
    .name("ya")
    .description("Ya CLI agent for DeepSeek")
    .version(VERSION)
    .showHelpAfterError()
    .configureOutput({
      writeOut: (text) => write(io.stdout, text),
      writeErr: (text) => write(io.stderr, text),
    });
  // Install the exit override before creating children so parse errors from
  // nested commands never terminate embedders such as the desktop app/tests.
  program.exitOverride();

  const taskOptions = (command: Command): Command => command
    .option("-c, --continue", "Continue the last conversation in this directory (the --workspace root with --local)", false)
    .addOption(new Option("--model <model>").choices(["flash", "pro"]))
    .addOption(new Option("--thinking <state>").choices(["on", "off"]))
    .addOption(new Option("--reasoning-effort <effort>").choices([...REASONING_EFFORTS]))
    .option("--no-feedback", "Do not ask to create a memory candidate")
    .addOption(new Option("--format <format>").choices(["auto", "terminal", "markdown", "json"]).default("auto"))
    .addOption(new Option("--web <mode>").choices(["auto", "on", "off"]).default("auto"))
    .addOption(new Option("--stream <mode>").choices(["auto", "off"]).default("auto"))
    .option("--hide-thinking", "Do not show the model's reasoning while it streams (with --thinking on)", false)
    .option("--show-memory", "Show approved memory selected for this task", false)
    .option("--mcp <server>", "Connect a configured MCP server for this task (repeatable)", collectValue, [])
    .option("--approve-mcp", "Approve calls to the selected MCP servers in a non-interactive shell", false)
    .option("--local", "Allow workspace file tools for this task", false)
    .option("--workspace <path>", "Workspace root for --local (default: current directory)")
    .option("--plan", "Only investigate the workspace and answer with a plan: no file changes, no commands (requires --local)", false)
    .option("--approve", "Allow local file changes without asking", false)
    .option("--max-rounds <count>", "Tool rounds before Ya must answer (default: 60 with --local, otherwise 6)")
    .option("--exec", "Enable approved shell commands for tests, type checks and builds (requires --local)", false)
    .option("--approve-commands", "Run shell commands without asking (requires --exec)", false)
    .option("--image <source>", "Attach a local image, HTTP(S) URL, data URL, or file-api-* ID (repeatable)", collectValue, [])
    .addOption(new Option("--image-detail <detail>", "Image detail (low requires API-key authentication)").choices(["low", "high", "original", "auto"]).default("auto"));

  taskOptions(program.command("ask").description("Run a task").argument("<task>"))
    .action(async (task: string, options: AskOptions) => runAskCommand(task, options, io, runtime));

  taskOptions(program.command("chat").description("Chat over several turns in a terminal (/new, /undo, /plan, /auto, /compact, /model, /<skill>, /exit)"))
    .action(async (options: AskOptions) => runChatCommand(options, io, runtime));

  program.command("skills").description("Inspect available skills").command("list")
    .description("List personal skills and optionally those in a workspace")
    .option("--workspace <path>", "Include skills from this workspace")
    .action(async (options: { workspace?: string }) => {
      const workspace = options.workspace ? new LocalWorkspace(options.workspace, () => false) : undefined;
      const skills = await discoverSkills(workspace);
      if (!skills.size) write(io.stdout, "No skills found. Place a SKILL.md in <YA_HOME>/skills/<name>/.\n");
      for (const { name, scope, description } of skills.values()) {
        write(io.stdout, `${name} [${scope}]  ${escapeTerminalControls(description)}\n`);
      }
    });

  const mcp = program.command("mcp").description("Inspect configured MCP servers");
  mcp.command("list")
    .description("List configured servers without connecting")
    .action(() => {
      const servers = loadMcpServers();
      write(io.stdout, servers.size ? [...servers.keys()].join("\n") + "\n" : `No MCP servers configured in ${mcpConfigPath()}.\n`);
    });

  mcp.command("tools <server>").description("Connect and list the tools available to Ya")
    .action(async (server: string) => {
      const session = await connectMcp(server, () => false);
      try { write(io.stdout, session.tools.map((tool) => tool.function.name).join("\n") + "\n"); }
      finally { await session.close(); }
    });

  program.command("auth")
    .description("Store credentials in macOS Keychain (other platforms: set DEEPSEEK_API_KEY)")
    .argument("<provider>", "credential provider")
    .action(async (provider: string) => authKeychain(provider, io, runtime));

  program.command("login")
    .description("Sign in to the DeepSeek platform in your browser")
    .argument("[provider]", "account provider", "deepseek")
    .action(async (provider: string) => loginAccount(provider, io, runtime));

  program.command("logout")
    .description("Remove the local DeepSeek account login and revoke its platform session")
    .argument("[provider]", "account provider", "deepseek")
    .action(async (provider: string) => logoutAccount(provider, io, runtime));

  program.command("auth-status")
    .description("Show DeepSeek account sign-in status without revealing credentials")
    .argument("[provider]", "account provider", "deepseek")
    .action((provider: string) => authStatus(provider, io, runtime));

  const config = program.command("config").description("Configure Ya defaults");
  config.command("set")
    .argument("<key>")
    .argument("<value>")
    .action((key: string, value: string) => configSet(key, value, io));

  const memory = program.command("memory").description("Review local long-term memory");
  memory.command("review").action(() => memoryReview(io));
  for (const [action, status] of [["approve", "approved"], ["reject", "rejected"], ["revoke", "revoked"]] as const) {
    memory.command(`${action} <card-id>`).action((cardId: string) => memorySetStatus(cardId, status, io));
  }
  memory.command("prune")
    .option("--include-candidates", "Also delete candidate cards", false)
    .option("--yes", "Confirm deletion without an interactive prompt", false)
    .action(async (options: { includeCandidates: boolean; yes: boolean }) => memoryPrune(options.includeCandidates, options.yes, io));

  const history = program.command("history").description("Manage saved sessions and action audit history");
  history.command("clear")
    .description("Preview and delete history by local calendar date")
    .addArgument(new Argument("[kind]", "History category").choices(STORED_HISTORY_KINDS).default("sessions"))
    .option("--from <YYYY-MM-DD>", "First local date to include")
    .option("--to <YYYY-MM-DD>", "Last local date to include")
    .addOption(new Option("--older-than <days>", "Select records before the day this many days ago").default("30").conflicts(["from", "to"]))
    .addOption(new Option("--undated", "Select records with an unknown date").conflicts(["from", "to", "olderThan"]))
    .addOption(new Option("--all", "Select all dates, including unknown dates").conflicts(["from", "to", "olderThan", "undated"]))
    .option("--dry-run", "Show the matching count and estimated size, then exit")
    .option("--yes", "Confirm deletion without an interactive prompt")
    .action((kind: StoredHistoryKind, options: HistoryClearOptions) => clearHistory(kind, options, io));

  const audit = program.command("audit").description("Manage local action audit logs");
  audit.command("clear")
    .description("Permanently delete local action audit logs")
    .option("--yes", "Confirm deletion without an interactive prompt", false)
    .action(async (options: { yes: boolean }) => auditClear(options.yes, io));
  return program;
}

/** Options for every `ya ask` and `ya chat`, one per line. Kept in Ya's home, so a cloned repository cannot bring its own. */
function savedOptions(): string[] {
  const path = join(dataHome(), "cli-options");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text.replace(/^\uFEFF/u, "").split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#")).flatMap((line) => {
    const [, option, value] = /^(--[a-z-]+)(?:[ \t=]+(.+))?$/u.exec(line) ?? [];
    if (!option) throw new Error(`Each line of ${path} must be one option, such as --mcp notes.`);
    return value === undefined ? [option] : [option, value];
  });
}

/** Without a command, `ya` chats in the current directory with file tools and shell commands. */
function commandLine(argv: string[], interactive: boolean): string[] {
  const [first] = argv;
  const chat = first === undefined ? interactive : first.startsWith("-") && !["-h", "--help", "-V", "--version"].includes(first);
  const [command, ...rest] = chat ? ["chat", "--local", "--exec", ...argv] : argv;
  return command === "ask" || command === "chat" ? [command, ...savedOptions(), ...rest] : argv;
}

export async function main(argv = process.argv.slice(2), context?: CliContext): Promise<number> {
  const io = makeIo(context);
  const runtime = makeRuntime(context);
  const program = createProgram(io, runtime);
  try {
    await program.parseAsync(["node", "ya", ...commandLine(argv, Boolean(io.stdin.isTTY))]);
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    const message = error instanceof Error || error instanceof DeepSeekError ? error.message : String(error);
    write(io.stderr, `Ya error: ${message}\n`);
    return 2;
  }
}

if (require.main === module) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
