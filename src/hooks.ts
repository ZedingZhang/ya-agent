import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { commandShell, runCommand } from "./commands";
import { dataHome } from "./config";
import { errorMessage, isRecord } from "./guards";
import type { ToolArguments, ToolHandler } from "./types";

export const HOOK_TIMEOUT_SECONDS = 60;
const MAX_HOOK_OUTPUT_CHARS = 8_192;

interface Hook {
  /** Tool names such as local_edit; every tool when omitted. */
  tools?: string[];
  command: string;
}

export interface Hooks {
  before: Hook[];
  after: Hook[];
}

export function hooksPath(): string {
  // Kept in Ya's home, not in the workspace, so a cloned repository cannot run its own commands.
  return join(dataHome(), "ya-hooks.json");
}

export function loadHooks(): Hooks {
  let text: string;
  try {
    text = readFileSync(hooksPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { before: [], after: [] };
    throw error;
  }
  try {
    const stored: unknown = JSON.parse(text);
    if (!isRecord(stored) || Object.keys(stored).some((key) => key !== "before" && key !== "after")) throw new Error('expected only "before" and "after"');
    const list = (value: unknown = []): Hook[] => {
      if (!Array.isArray(value)) throw new Error("expected a list of hooks");
      return value.map((hook: unknown) => {
        if (!isRecord(hook) || typeof hook.command !== "string" || !hook.command.trim()
          || (hook.tools !== undefined && !(Array.isArray(hook.tools) && hook.tools.every((name) => typeof name === "string")))) {
          throw new Error('each hook needs a "command" and can have a list of "tools"');
        }
        return { command: hook.command, tools: hook.tools as string[] | undefined };
      });
    };
    return { before: list(stored.before), after: list(stored.after) };
  } catch (error) {
    // A guard that silently stops guarding is worse than a task that does not start.
    throw new Error(`Cannot use the hooks in ${hooksPath()}: ${errorMessage(error)}.`);
  }
}

/** Runs one hook. Returns undefined on success, otherwise what it printed. */
async function runHook(command: string, cwd: string, event: Record<string, unknown> & { arguments: ToolArguments }, signal?: AbortSignal): Promise<string | undefined> {
  const { path } = event.arguments;
  const file = typeof path === "string" ? resolve(cwd, path) : undefined;
  const shell = commandShell();
  // cmd.exe expands variables before it parses, so a path with these characters could add a command.
  if (file && shell.name === "cmd.exe" && /["%&|<>^\r\n]/u.test(file)) return "the path has characters that cannot be passed to a hook safely";
  try {
    const result = await runCommand({
      command, cwd, displayCwd: cwd, timeoutSeconds: HOOK_TIMEOUT_SECONDS, signal, shell,
      input: JSON.stringify({ ...event, cwd }), env: file ? { YA_FILE: file } : {},
    });
    signal?.throwIfAborted();
    if (result.status === "success") return undefined;
    return (result.stderr.trim() || result.stdout.trim() || result.error || `status ${result.status}, exit code ${result.exitCode}`).slice(0, MAX_HOOK_OUTPUT_CHARS);
  } catch (error) {
    signal?.throwIfAborted();
    return errorMessage(error);
  }
}

/**
 * A failing "before" hook blocks the call. A failing "after" hook adds its output to the result.
 * `onCall` runs before the tool; what it returns runs after the last hook.
 */
export function withHooks(handlers: Record<string, ToolHandler>, hooks: Hooks, cwd: string, onCall?: () => (() => void) | undefined): Record<string, ToolHandler> {
  return Object.fromEntries(Object.entries(handlers).map(([tool, handler]) => {
    const [before, after] = [hooks.before, hooks.after].map((list) => list.filter(({ tools }) => !tools || tools.includes(tool))) as [Hook[], Hook[]];
    if (!before.length && !after.length) return [tool, handler];
    const run: ToolHandler = async (arguments_, signal, attach) => {
      for (const { command } of before) {
        const problem = await runHook(command, cwd, { event: "before", tool, arguments: arguments_ }, signal);
        if (problem !== undefined) throw new Error(`A hook the user configured blocked this call: ${problem}`);
      }
      const finish = onCall?.();
      const result = await handler(arguments_, signal, attach);
      const problems: string[] = [];
      try {
        for (const { command } of after) {
          const problem = await runHook(command, cwd, { event: "after", tool, arguments: arguments_, result }, signal);
          if (problem !== undefined) problems.push(problem);
        }
      } finally {
        finish?.();
      }
      return [result, ...problems.map((problem) => `[The call finished, then a hook the user configured reported: ${problem}]`)].join("\n");
    };
    return [tool, Object.assign(run, { parallel: handler.parallel })];
  }));
}
