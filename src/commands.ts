import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import { abortable } from "./cancellation";
import { TerminalControlFilter } from "./terminal";

export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;
export const MAX_COMMAND_TIMEOUT_SECONDS = 600;
export const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;
export const MAX_COMMAND_LINES = 50;
export const DEFAULT_OUTPUT_WAIT_SECONDS = 5;
export const MAX_OUTPUT_WAIT_SECONDS = 60;
const MAX_BACKGROUND_COMMANDS = 4;

// Inherit locations and display settings needed by common project tools, not
// arbitrary application configuration, credentials or authentication helpers.
const COMMAND_ENVIRONMENT_NAMES = new Set([
  "PATH", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USER", "LOGNAME", "USERNAME",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "ALLUSERSPROFILE", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432",
  "TEMP", "TMP", "TMPDIR", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_COLLATE", "LC_TIME", "LC_NUMERIC", "LC_MONETARY",
  "TZ", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
  "JAVA_HOME", "JDK_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "GOROOT", "GOPATH", "CARGO_HOME", "RUSTUP_HOME",
  "VIRTUAL_ENV", "CONDA_PREFIX", "PYENV_ROOT", "DOTNET_ROOT", "DOTNET_ROOT(X86)",
  "NVM_DIR", "NVM_HOME", "NVM_SYMLINK", "PNPM_HOME", "COREPACK_HOME", "NPM_CONFIG_CACHE", "NPM_CONFIG_PREFIX",
]);

export interface CommandShell {
  name: "/bin/sh" | "Git Bash" | "cmd.exe";
  path: string;
}

/** Windows uses Git for Windows' bash when it is installed, because models write sh syntax more reliably than cmd.exe syntax. */
export function commandShell(): CommandShell {
  if (process.platform !== "win32") return { name: "/bin/sh", path: "/bin/sh" };
  // A bash.exe found directly on PATH could be WSL, which sees another filesystem.
  const { PATH = "", ProgramFiles, LOCALAPPDATA } = process.env;
  const bash = [
    ...PATH.split(";").filter((entry) => isAbsolute(entry) && /[\\/]Git[\\/]cmd[\\/]?$/iu.test(entry)).map((entry) => join(entry, "..")),
    ...(ProgramFiles ? [join(ProgramFiles, "Git")] : []),
    ...(LOCALAPPDATA ? [join(LOCALAPPDATA, "Programs", "Git")] : []),
  ].map((git) => join(git, "bin", "bash.exe")).find((path) => existsSync(path));
  return bash ? { name: "Git Bash", path: bash } : { name: "cmd.exe", path: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe") };
}

function shellArguments({ name }: CommandShell, command: string): string[] {
  if (name === "/bin/sh") return ["-c", command];
  // cmd /s strips the outer quotes; preserve quoted executables/paths inside them.
  if (name === "cmd.exe") return ["/d", "/s", "/c", `"${command}"`];
  // Node's own quoting would turn \\ into \ here, so bash would run something other than the approved command.
  return ["-c", `"${command.replace(/[\\"]/gu, "\\$&")}"`];
}

export function validateCommand(command: unknown, shell: CommandShell["name"] = commandShell().name): asserts command is string {
  if (typeof command !== "string" || !command.trim() || command.length > 8_192) {
    throw new Error("Command must be a non-empty string with at most 8192 characters.");
  }
  // LF and tab are visible shell whitespace; other controls can disguise approval text.
  if (/[\x00-\x08\x0B-\x1F\x7F-\x9F]/u.test(command)) {
    throw new Error("Command contains unsafe control characters. Use printable text, LF and tab only.");
  }
  const lines = command.split("\n");
  if (lines.length > MAX_COMMAND_LINES) throw new Error(`Command must contain at most ${MAX_COMMAND_LINES} lines.`);
  let blankLines = 0;
  for (const line of lines) {
    blankLines = line.trim() ? 0 : blankLines + 1;
    if (blankLines > 1) throw new Error("Consecutive blank or whitespace-only command lines are not allowed.");
  }
  // cmd.exe /c runs only the first line and drops the rest, so a multiline command would report the
  // exit status of work the user did not approve on its own.
  if (shell === "cmd.exe" && command.trimEnd().includes("\n")) {
    throw new Error("Without Git Bash, a Windows command must be a single line: cmd.exe runs only the first line. Join steps with &&.");
  }
}

export interface CommandResult {
  status: "success" | "failed" | "timed_out" | "cancelled" | "error";
  command: string;
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  error?: string;
}

export type CommandEvent =
  | { type: "start"; id: string; command: string; cwd: string; background?: boolean }
  | { type: "output"; id: string; stream: "stdout" | "stderr"; text: string; background?: boolean }
  | { type: "finish"; id: string; result: CommandResult };

export interface CommandOptions {
  command: string;
  cwd: string;
  displayCwd: string;
  /** Without it, the command runs in the background until it exits or `signal` aborts. */
  timeoutSeconds?: number;
  signal?: AbortSignal;
  onEvent?: (event: CommandEvent) => void;
  /** Default: the shell that commandShell() finds. */
  shell?: CommandShell;
  /** Text for stdin, which is otherwise closed. */
  input?: string;
  /** Added to the inherited environment. */
  env?: Record<string, string>;
}

class OutputTail {
  private tail = Buffer.alloc(0);
  truncated = false;

  append(text: string): void {
    const bytes = Buffer.from(text);
    const combined = Buffer.concat([this.tail, bytes]);
    this.truncated ||= combined.length > MAX_COMMAND_OUTPUT_BYTES;
    this.tail = combined.subarray(Math.max(0, combined.length - MAX_COMMAND_OUTPUT_BYTES));
  }

  text(): string {
    // A byte-limited tail can start inside a multi-byte codepoint.
    let start = 0;
    while (start < this.tail.length && (this.tail[start]! & 0xc0) === 0x80) start += 1;
    return this.tail.subarray(start).toString("utf8");
  }
}

/** Runs an explicitly approved shell command. cwd confinement is not a sandbox. */
export function runCommand(options: CommandOptions): Promise<CommandResult> {
  options.signal?.throwIfAborted();
  const shell = options.shell ?? commandShell();
  validateCommand(options.command, shell.name);
  const { timeoutSeconds } = options;
  const background = timeoutSeconds === undefined ? { background: true } : {};
  if (timeoutSeconds !== undefined && (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_COMMAND_TIMEOUT_SECONDS)) {
    throw new Error(`Command timeout must be an integer from 1 to ${MAX_COMMAND_TIMEOUT_SECONDS} seconds.`);
  }
  const id = randomUUID();
  const started = Date.now();
  const emit = (event: CommandEvent): void => {
    try { options.onEvent?.(event); } catch { /* Presentation cannot affect execution. */ }
  };
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => COMMAND_ENVIRONMENT_NAMES.has(name.toUpperCase())));
  const windows = process.platform === "win32";
  emit({ type: "start", id, command: options.command, cwd: options.displayCwd, ...background });

  return new Promise<CommandResult>((resolve) => {
    const stdout = new OutputTail();
    const stderr = new OutputTail();
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const controls = { stdout: new TerminalControlFilter(), stderr: new TerminalControlFilter() };
    const pending = { stdout: new OutputTail(), stderr: new OutputTail() };
    let outputTimer: ReturnType<typeof setTimeout> | undefined;
    const flushOutput = (): void => {
      if (outputTimer) clearTimeout(outputTimer);
      outputTimer = undefined;
      for (const stream of ["stdout", "stderr"] as const) {
        const text = pending[stream].text();
        if (text) emit({ type: "output", id, stream, text, ...background });
        pending[stream] = new OutputTail();
      }
    };
    const child = spawn(shell.path, shellArguments(shell, options.command), {
      cwd: options.cwd, env: { ...environment, ...options.env }, stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true, windowsVerbatimArguments: windows, detached: !windows,
      // Verbatim arguments leave the program name unquoted, too.
      ...(windows ? { argv0: `"${shell.path}"` } : {}),
    }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
    // A command may exit without reading its input.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input);
    let stopped: "timed_out" | "cancelled" | undefined;
    let failure: string | undefined;
    let killPromise: Promise<void> | undefined;
    let drainDeadline: ReturnType<typeof setTimeout> | undefined;
    let finished = false;

    const killTree = (): Promise<void> => {
      if (!child.pid) return Promise.resolve();
      const pid = child.pid;
      if (windows) {
        return new Promise((done) => {
          execFile(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
            ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5_000 }, (error) => {
              if (error) {
                failure = "Process-tree cleanup could not be confirmed; background processes may still be running.";
                try { child.kill(); } catch { /* It may have exited. */ }
              }
              done();
            });
        });
      }
      try { process.kill(-pid, "SIGTERM"); } catch { /* The process may have already exited. */ }
      return new Promise((done) => {
        setTimeout(() => {
          try { process.kill(-pid, "SIGKILL"); } catch { /* The process group has exited. */ }
          done();
        }, 500);
      });
    };
    const stop = (reason: "timed_out" | "cancelled"): void => {
      if (stopped) return;
      stopped = reason;
      killPromise = killTree();
      // A detached descendant can keep a pipe open after its parent has exited.
      // Bound draining as well as execution so cancellation cannot hang forever.
      drainDeadline = setTimeout(() => {
        failure = "Process-tree cleanup could not be confirmed; background processes may still be running.";
        try { child.kill(); } catch { /* It may have exited. */ }
        child.stdout.destroy();
        child.stderr.destroy();
        finish(child.exitCode, child.signalCode);
      }, 6_000);
    };
    const abort = (): void => stop("cancelled");
    const timer = timeoutSeconds === undefined ? undefined : setTimeout(() => stop("timed_out"), timeoutSeconds * 1_000);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();

    const output = (stream: "stdout" | "stderr", text: string): void => {
      if (finished) return;
      text = controls[stream].write(text);
      const tail = stream === "stdout" ? stdout : stderr;
      tail.append(text);
      pending[stream].append(text);
      if (text && !outputTimer) outputTimer = setTimeout(flushOutput, 100);
    };
    child.stdout.on("data", (bytes: Buffer) => output("stdout", decoders.stdout.write(bytes)));
    child.stderr.on("data", (bytes: Buffer) => output("stderr", decoders.stderr.write(bytes)));
    child.on("error", (error) => { failure = error.message; });
    const finish = (exitCode: number | null, signal: string | null): void => {
      if (finished) return;
      clearTimeout(timer);
      if (drainDeadline) clearTimeout(drainDeadline);
      options.signal?.removeEventListener("abort", abort);
      output("stdout", decoders.stdout.end());
      output("stderr", decoders.stderr.end());
      flushOutput();
      finished = true;
      void (async () => {
        await killPromise;
        const result: CommandResult = {
          status: stopped ?? (failure ? "error" : exitCode === 0 ? "success" : "failed"),
          command: options.command, cwd: options.displayCwd, exitCode, signal,
          stdout: stdout.text(), stderr: stderr.text(),
          stdoutTruncated: stdout.truncated, stderrTruncated: stderr.truncated,
          durationMs: Date.now() - started, ...(failure ? { error: failure } : {}),
        };
        emit({ type: "finish", id, result });
        resolve(result);
      })();
    };
    child.on("close", finish);
  });
}

interface BackgroundCommand {
  unread: OutputTail;
  stop: AbortController;
  done: Promise<void>;
  result?: CommandResult;
}

/** The commands that keep running while a task goes on. The task must call stopAll() when it ends. */
export class BackgroundCommands {
  private readonly commands = new Map<string, BackgroundCommand>();

  assertRoom(): void {
    if ([...this.commands.values()].filter(({ result }) => !result).length >= MAX_BACKGROUND_COMMANDS) {
      throw new Error(`At most ${MAX_BACKGROUND_COMMANDS} background commands can run at once. Stop one with local_output first.`);
    }
  }

  start(options: Omit<CommandOptions, "timeoutSeconds">, onExit: (result: CommandResult) => void): string {
    const id = `bg${this.commands.size + 1}`;
    const stop = new AbortController();
    const command: BackgroundCommand = { unread: new OutputTail(), stop, done: Promise.resolve() };
    command.done = runCommand({
      ...options,
      signal: options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal,
      onEvent: (event) => {
        if (event.type === "output") command.unread.append(event.text);
        options.onEvent?.(event);
      },
    }).then((result) => {
      command.result = result;
      onExit(result);
    });
    this.commands.set(id, command);
    return id;
  }

  /** Returns what the command printed since the last call, once it has exited or the wait is over. */
  async read(id: string, waitSeconds: number, stop = false, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const command = this.commands.get(id);
    if (!command) throw new Error(`Unknown background command. Known ids: ${[...this.commands.keys()].join(", ") || "none"}.`);
    const wait = new AbortController();
    try {
      if (stop) command.stop.abort();
      await abortable(stop ? command.done
        : Promise.race([command.done, sleep(waitSeconds * 1_000, undefined, { signal: wait.signal }).catch(() => undefined)]), signal);
    } finally { wait.abort(); }
    const { unread, result } = command;
    command.unread = new OutputTail();
    return {
      id, status: result?.status ?? "running",
      ...(result ? { exitCode: result.exitCode, ...(result.error ? { error: result.error } : {}) } : {}),
      output: unread.text(), ...(unread.truncated ? { truncated: true } : {}),
    };
  }

  async stopAll(): Promise<void> {
    for (const { stop } of this.commands.values()) stop.abort();
    await Promise.allSettled([...this.commands.values()].map(({ done }) => done));
  }
}
