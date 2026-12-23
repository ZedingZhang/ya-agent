import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commandShell, MAX_COMMAND_LINES, MAX_COMMAND_OUTPUT_BYTES, runCommand, validateCommand, type CommandEvent, type CommandResult } from "../src/commands";
import { ModelConfig } from "../src/config";
import { DeepSeekClient, type FetchLike } from "../src/deepseek";
import { auditLogPath, LocalWorkspace, type LocalAction } from "../src/local";
import type { ScopedFolderIO } from "../src/local-tools";
import { runTask } from "../src/service";
import type { ChatMessage, ToolCall } from "../src/types";
import { SHELL_TEMP, tempHome, type TempHome } from "./helpers";

describe("command execution and verification", () => {
  let home: TempHome;
  let root: string;
  beforeEach(() => {
    home = tempHome();
    root = join(home.path, "workspace with spaces");
    mkdirSync(root);
    root = realpathSync(root);
  });
  afterEach(() => { vi.unstubAllEnvs(); home.cleanup(); });

  const nodeCommand = (file: string): string => `"${process.execPath}" "${file}"`;
  const execute = (command: string, options: Partial<Parameters<typeof runCommand>[0]> = {}) =>
    runCommand({ command, cwd: root, displayCwd: ".", timeoutSeconds: 10, ...options });

  const toolClient = (call: ToolCall, signal?: AbortSignal): DeepSeekClient => {
    let first = true;
    const fetcher: FetchLike = async () => {
      const message = first ? { role: "assistant", tool_calls: [call] } : { role: "assistant", content: "Done" };
      first = false;
      return Response.json({ choices: [{ message }] });
    };
    return new DeepSeekClient("key", fetcher, undefined, signal);
  };

  describe("in the background", () => {
    const server = "process.on('SIGTERM', () => process.exit()); console.log('ready'); setTimeout(() => console.log('later'), 2500); setInterval(() => {}, 1000)";
    const parse = async (result: unknown) => JSON.parse(String(await result));
    const open = () => {
      const confirm = vi.fn((_action: LocalAction) => true);
      const onCommandEvent = vi.fn<(event: CommandEvent) => void>();
      const workspace = new LocalWorkspace(root, confirm, undefined, { commandsEnabled: true, onCommandEvent });
      return { confirm, onCommandEvent, workspace, output: (args: object) => parse(workspace.toolHandlers.local_output!({ ...args })) };
    };

    it("returns while the command runs, reads only new output, and stops it on request", async () => {
      writeFileSync(join(root, "server.cjs"), server);
      const { confirm, onCommandEvent, workspace, output } = open();
      const started = await parse(workspace.run({ command: nodeCommand("server.cjs"), background: true }));
      expect(started).toMatchObject({ id: "bg1", status: "running", output: "ready\n" });
      expect(confirm.mock.calls[0]![0].summary).toMatch(/in the background[\s\S]*until it exits or this task or chat ends/u);
      expect(await output({ id: "bg1", wait_seconds: 3 })).toMatchObject({ status: "running", output: "later\n" });
      expect(await output({ id: "bg1", stop: true })).toMatchObject({ status: "cancelled", output: "" });
      expect(onCommandEvent.mock.calls[0]![0]).toMatchObject({ type: "start", background: true });
      expect(workspace.commandResults).toHaveLength(1);
      expect(readFileSync(auditLogPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line).status)).toEqual(["started", "cancelled"]);
      await expect(output({ id: "bg2" })).rejects.toThrow("Unknown background command");
    }, 20_000);

    it("reports an early exit at once", async () => {
      writeFileSync(join(root, "fail.cjs"), "console.error('port in use'); process.exit(3)");
      expect(await parse(open().workspace.run({ command: nodeCommand("fail.cjs"), background: true })))
        .toMatchObject({ status: "failed", exitCode: 3, output: "port in use\n" });
    });

    it("stops with the task that started it", async () => {
      writeFileSync(join(root, "server.cjs"), "require('fs').writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000)");
      const { workspace } = open();
      const call: ToolCall = { id: "run", function: { name: "local_run", arguments: JSON.stringify({ command: nodeCommand("server.cjs"), background: true }) } };
      const result = await runTask("key", "serve", new ModelConfig(), { localWorkspace: workspace, webMode: "off", clientFactory: (_key, signal) => toolClient(call, signal) });
      expect(result.commands).toMatchObject([{ status: "cancelled" }]);
      const pid = Number(readFileSync(join(root, "pid"), "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    }, 20_000);

    it("needs its own approval and allows four at a time", async () => {
      writeFileSync(join(root, "server.cjs"), "setInterval(() => {}, 1000)");
      const confirm = vi.fn((_action: LocalAction) => "task" as const);
      const workspace = new LocalWorkspace(root, confirm, undefined, { commandsEnabled: true });
      const run = (background: boolean, seconds = 1) => workspace.run({ command: nodeCommand("server.cjs"), background, timeout_seconds: seconds });
      try {
        await run(false);
        await Promise.all([run(true), run(true)]);
        await Promise.all([run(true), run(true)]);
        expect(confirm.mock.calls.map(([action]) => Boolean(action.background))).toContain(true);
        await expect(run(true)).rejects.toThrow("At most 4 background commands");
      } finally { await workspace.stopCommands(); }
    }, 20_000);
  });

  it("rejects disguised approval text even when calling the runner directly", () => {
    const onEvent = vi.fn();
    expect(() => execute("echo visible & rem \x1b[2K\recho visible", { onEvent })).toThrow("unsafe control");
    expect(onEvent).not.toHaveBeenCalled();
  });

  it.each(["\n".repeat(8_000), "\n \n\t\n", "\n\u00a0\n \n"])("rejects blank-line padding before approval or direct execution", async (padding) => {
    const command = `echo hidden;${padding}npm test`;
    const confirm = vi.fn(() => true);
    const workspace = new LocalWorkspace(root, confirm, undefined, { commandsEnabled: true });
    await expect(workspace.run({ command })).rejects.toThrow(/lines/u);
    expect(() => execute(command)).toThrow(/lines/u);
    expect(confirm).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("allows bounded multiline commands without changing their text", async () => {
    const command = "echo first\n\n\techo last";
    const confirm = vi.fn((_action: LocalAction) => false);
    const workspace = new LocalWorkspace(root, confirm, undefined, { commandsEnabled: true });
    await workspace.run({ command });
    expect(confirm.mock.calls[0]?.[0].summary).toContain(`Run command (3 lines):\n${command}\nDirectory:`);
  });

  it("limits command lines, and refuses multiline commands on Windows where cmd.exe runs only the first", async () => {
    expect(() => validateCommand(Array.from({ length: MAX_COMMAND_LINES }, () => "echo ok").join("\n"), "Git Bash")).not.toThrow();
    expect(() => validateCommand(Array.from({ length: MAX_COMMAND_LINES + 1 }, () => "echo ok").join("\n"), "Git Bash")).toThrow(/at most 50/u);
    expect(() => validateCommand("echo one\necho two", "cmd.exe")).toThrow(/single line/u);
    expect(() => validateCommand("\necho hidden", "cmd.exe")).toThrow(/single line/u);
    expect(() => validateCommand("echo one && echo two\n", "cmd.exe")).not.toThrow();
  });

  it("runs exactly the given text in sh or Git Bash, over several lines and with stdin", async () => {
    // A Windows machine without Git Bash uses cmd.exe.
    if (commandShell().name === "cmd.exe") return;
    const text = `a\\\\b \\" "q" \\\\srv\\x $HOME %PATH% *.ts {a,b}\nsecond line\\`;
    expect((await execute(`printf '%s' '${text}'`)).stdout).toBe(text);
    expect(await execute("echo one\nexit 3")).toMatchObject({ exitCode: 3, stdout: "one\n" });
    expect((await execute("cat; echo \"$EXTRA\"", { input: "from stdin ", env: { EXTRA: "a b" } })).stdout).toBe("from stdin a b\n");
  });

  it("still runs cmd.exe commands on Windows without Git Bash", async () => {
    if (process.platform !== "win32") return;
    const shell = { name: "cmd.exe", path: join(process.env.SystemRoot!, "System32", "cmd.exe") } as const;
    writeFileSync(join(root, "say.cjs"), "console.log(process.argv[2])");
    expect(await execute(`${nodeCommand("say.cjs")} "a b" && exit /b 3`, { shell })).toMatchObject({ exitCode: 3, stdout: "a b\n" });
  });

  it("passes runTask cancellation to commands without a separate workspace signal", async () => {
    writeFileSync(join(root, "wait.cjs"), 'console.log("ready"); setTimeout(() => require("node:fs").writeFileSync("late.txt", "bad"), 1500);');
    const controller = new AbortController();
    const events: CommandEvent[] = [];
    const workspace = new LocalWorkspace(root, () => true, undefined, {
      commandsEnabled: true,
      onCommandEvent: (event) => {
        events.push(event);
        if (event.type === "output" && event.text.includes("ready")) controller.abort(new Error("Stop"));
      },
    });
    const call: ToolCall = { id: "run", function: { name: "local_run", arguments: JSON.stringify({ command: nodeCommand("wait.cjs") }) } };
    await expect(runTask("key", "Check", new ModelConfig(), {
      webMode: "off", localWorkspace: workspace, signal: controller.signal,
      clientFactory: (_key, signal) => toolClient(call, signal),
    })).rejects.toThrow("Stop");
    expect(events.at(-1)).toMatchObject({ type: "finish", result: { status: "cancelled" } });
    await new Promise((resolve) => setTimeout(resolve, 1600));
    expect(existsSync(join(root, "late.txt"))).toBe(false);
  }, 10_000);

  it("cancels service approval, ignores late consent and allows workspace reuse", async () => {
    let approve!: (value: boolean) => void;
    let notify!: () => void;
    const requested = new Promise<void>((resolve) => { notify = resolve; });
    const confirm = vi.fn().mockImplementationOnce(() => {
      notify();
      return new Promise<boolean>((resolve) => { approve = resolve; });
    }).mockReturnValue(true);
    const workspace = new LocalWorkspace(root, confirm);
    const controller = new AbortController();
    const call: ToolCall = { id: "write", function: { name: "local_write", arguments: JSON.stringify({ path: "late.txt", content: "bad" }) } };
    const task = runTask("key", "Write", new ModelConfig(), {
      webMode: "off", localWorkspace: workspace, signal: controller.signal,
      clientFactory: (_key, signal) => toolClient(call, signal),
    });
    const rejected = expect(task).rejects.toThrow("Stop");
    await requested;
    controller.abort(new Error("Stop"));
    await rejected;
    approve(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(join(root, "late.txt"))).toBe(false);
    const next: ToolCall = { id: "write", function: { name: "local_write", arguments: JSON.stringify({ path: "next.txt", content: "ok" }) } };
    await runTask("key", "Write", new ModelConfig(), {
      webMode: "off", localWorkspace: workspace, signal: new AbortController().signal,
      clientFactory: (_key, signal) => toolClient(next, signal),
    });
    expect(readFileSync(join(root, "next.txt"), "utf8")).toBe("ok");
  });

  it("preserves the workspace cancellation signal when binding a task signal", async () => {
    const controller = new AbortController();
    const workspace = new LocalWorkspace(root, () => new Promise<boolean>(() => {}), undefined, { signal: controller.signal });
    const bound = workspace.withSignal(new AbortController().signal);
    const task = bound.write({ path: "late.txt", content: "bad" });
    controller.abort(new Error("Workspace stopped"));
    await expect(task).rejects.toThrow("Workspace stopped");
    expect(existsSync(join(root, "late.txt"))).toBe(false);
  });

  it("runs in the requested directory, captures UTF-8 streams and nonzero exit codes", async () => {
    writeFileSync(join(root, "check.cjs"), 'process.stdout.write(process.cwd() + "\\n你好🙂"); process.stderr.write("check failed"); process.exitCode = 7;');
    const events: CommandEvent[] = [];
    const result = await execute(nodeCommand("check.cjs"), { onEvent: (event) => events.push(event) });
    expect(result).toMatchObject({ status: "failed", exitCode: 7, cwd: ".", stdoutTruncated: false, stderrTruncated: false });
    expect(result.stdout).toBe(`${root}\n你好🙂`);
    expect(result.stderr).toBe("check failed");
    expect(events[0]?.type).toBe("start");
    expect(events.at(-1)).toMatchObject({ type: "finish", result });
    expect(events.filter((event) => event.type === "output").map((event) => event.text).join("")).toContain("你好🙂");
  });

  it("handles a shell command and quoted executable paths", async () => {
    writeFileSync(join(root, "ok check.cjs"), 'console.log("verified");');
    const result = await execute(`${nodeCommand("ok check.cjs")} && ${nodeCommand("ok check.cjs")}`);
    expect(result).toMatchObject({ status: "success", exitCode: 0, stdout: "verified\nverified\n" });
  });

  it("bounds each output stream, preserves its tail and strips terminal controls", async () => {
    writeFileSync(join(root, "large.cjs"), 'process.stdout.write("x".repeat(200000) + "\\x1b[31mLAST\\x1b[0m"); process.stderr.write("y".repeat(200000) + "END");');
    const result = await execute(nodeCommand("large.cjs"));
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stderrTruncated).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(MAX_COMMAND_OUTPUT_BYTES);
    expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(MAX_COMMAND_OUTPUT_BYTES);
    expect(result.stdout).toMatch(/LAST$/u);
    expect(result.stdout).not.toContain("\x1b");
    expect(result.stderr).toMatch(/END$/u);
  });

  it("retains a valid UTF-8 tail when its byte boundary splits a codepoint", async () => {
    writeFileSync(join(root, "unicode.cjs"), 'process.stdout.write("你".repeat(30000) + "tail");');
    const result = await execute(nodeCommand("unicode.cjs"));
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stdout).not.toContain("\ufffd");
    expect(result.stdout).toMatch(/tail$/u);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(MAX_COMMAND_OUTPUT_BYTES);
  });

  it("closes stdin and excludes Ya credentials and runtime flags from the child", async () => {
    vi.stubEnv("DEEPSEEK_API_KEY", "private-api-key");
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
    vi.stubEnv("NODE_OPTIONS", "--trace-warnings");
    vi.stubEnv("NAPI_RS_NATIVE_LIBRARY_PATH", "synthetic-private-sentinel");
    writeFileSync(join(root, "env.cjs"), 'process.stdin.on("end", () => console.log(JSON.stringify({key:process.env.DEEPSEEK_API_KEY,home:process.env.YA_HOME,electron:process.env.ELECTRON_RUN_AS_NODE,options:process.env.NODE_OPTIONS,native:process.env.NAPI_RS_NATIVE_LIBRARY_PATH}))); process.stdin.resume();');
    expect(await execute(nodeCommand("env.cjs"))).toMatchObject({ status: "success", stdout: "{}\n" });
  });

  it.each(["runner", "workspace"])("does not inherit credentials, authentication helpers or arbitrary variables via %s", async (route) => {
    const names = [
      "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AZURE_CLIENT_SECRET", "AZURE_FEDERATED_TOKEN_FILE", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_OAUTH_ACCESS_TOKEN",
      "GITHUB_TOKEN", "GH_TOKEN", "GITLAB_TOKEN", "CI_JOB_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
      "NPM_TOKEN", "NODE_AUTH_TOKEN", "HF_TOKEN", "SSH_AUTH_SOCK", "SSH_AGENT_PID", "GIT_ASKPASS", "SSH_ASKPASS",
      "DOCKER_AUTH_CONFIG", "MY_PROJECT_SECRET", "DEEPSEEK_API_KEY", "YA_HOME",
    ];
    // Mix casing to exercise Windows' case-insensitive environment, too.
    for (const name of names.filter((name) => name !== "YA_HOME")) {
      vi.stubEnv(name, "synthetic-private-sentinel");
      vi.stubEnv(name.toLowerCase(), "synthetic-private-sentinel");
    }
    writeFileSync(join(root, "private-env.cjs"), `const names = new Set(${JSON.stringify(names)}); console.log(JSON.stringify(Object.keys(process.env).filter(name => names.has(name.toUpperCase()))));`);
    const result = route === "runner"
      ? await execute(nodeCommand("private-env.cjs"))
      : JSON.parse(await new LocalWorkspace(root, () => true, undefined, { commandsEnabled: true }).run({ command: nodeCommand("private-env.cjs") }));
    expect(result).toMatchObject({ status: "success", stdout: "[]\n" });
  });

  it("preserves system paths, locale, temporary directories and common toolchain locations", async () => {
    const supplied = {
      HOME: root, USERPROFILE: root, LANG: "C.UTF-8", LC_ALL: "C", TMPDIR: root, TMP: SHELL_TEMP, TEMP: SHELL_TEMP,
      JAVA_HOME: join(root, "jdk"), GOPATH: join(root, "go"), CARGO_HOME: join(root, "cargo"),
      VIRTUAL_ENV: join(root, "venv"), PNPM_HOME: join(root, "pnpm"), NPM_CONFIG_CACHE: join(root, "npm-cache"),
    };
    for (const [name, value] of Object.entries(supplied)) vi.stubEnv(name, value);
    vi.stubEnv("npm_config_cache", supplied.NPM_CONFIG_CACHE);
    const systemNames = ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA"];
    const expected: Record<string, string> = { ...supplied };
    for (const [name, value] of Object.entries(process.env)) {
      if (value !== undefined && systemNames.includes(name.toUpperCase())) expected[name.toUpperCase()] = value;
    }
    writeFileSync(join(root, "public-env.cjs"), `const names = new Set(${JSON.stringify(Object.keys(expected))}); console.log(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([name]) => names.has(name.toUpperCase())).map(([name,value]) => [name.toUpperCase(),value]))));`);
    const result = await execute(nodeCommand("public-env.cjs"));
    expect(result.status).toBe("success");
    const received = JSON.parse(result.stdout) as Record<string, string>;
    // Git Bash puts its own programs first.
    expect(received.PATH!.endsWith(expected.PATH!) || commandShell().name === "Git Bash").toBe(true);
    expect({ ...received, PATH: "" }).toEqual({ ...expected, PATH: "" });
    expect((await execute('node --version')).stdout.trim()).toBe(process.version);
  });

  it("kills a timed-out process tree, including a child with independent stdio", async () => {
    writeFileSync(join(root, "child.cjs"), 'setTimeout(() => require("node:fs").writeFileSync("survived.txt", "bad"), 2000);');
    writeFileSync(join(root, "parent.cjs"), 'const child = require("node:child_process").spawn(process.execPath, ["child.cjs"], {stdio:"ignore"}); console.log("child", child.pid); setInterval(() => {}, 1000);');
    const result = await execute(nodeCommand("parent.cjs"), { timeoutSeconds: 1 });
    expect(result.status).toBe("timed_out");
    expect(result.stdout).toMatch(/child \d+/u);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(existsSync(join(root, "survived.txt"))).toBe(false);
  }, 10_000);

  it("cancels a running command and emits its final status", async () => {
    writeFileSync(join(root, "wait.cjs"), 'console.log("started"); setInterval(() => {}, 1000);');
    const controller = new AbortController();
    const result = await execute(nodeCommand("wait.cjs"), {
      signal: controller.signal,
      onEvent: (event) => { if (event.type === "output") controller.abort(new Error("Stop")); },
    });
    expect(result.status).toBe("cancelled");
    expect(result.durationMs).toBeLessThan(5_000);
  }, 10_000);

  it("returns spawn errors with a terminal event", async () => {
    const finish = vi.fn();
    const result = await execute("echo check", { cwd: join(root, "missing"), onEvent: finish });
    expect(result.status).toBe("error");
    expect(result.error).toBeTruthy();
    expect(finish.mock.calls.at(-1)?.[0]).toMatchObject({ type: "finish", result });
  });

  it("does not ask again when only the timeout of an allowed command changes", async () => {
    const confirm = vi.fn(() => "task" as const);
    const workspace = new LocalWorkspace(root, confirm, undefined, { commandsEnabled: true });
    await workspace.run({ command: "echo 1" });
    await workspace.run({ command: "echo 1", timeout_seconds: 60 });
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("reruns only the same command in the same directory after the user allows it for the task", async () => {
    writeFileSync(join(root, "ok.cjs"), 'console.log("ok");');
    mkdirSync(join(root, "sub"));
    const asked: LocalAction[] = [];
    const workspace = new LocalWorkspace(root, (action) => { asked.push(action); return asked.length === 1 ? "task" : false; },
      undefined, { commandsEnabled: true });
    const command = nodeCommand("ok.cjs");
    expect(JSON.parse(await workspace.run({ command }))).toMatchObject({ status: "success" });
    expect(JSON.parse(await workspace.run({ command }))).toMatchObject({ status: "success" });
    expect(asked).toHaveLength(1);
    expect(JSON.parse(await workspace.run({ command: `${command} && echo more` }))).toMatchObject({ status: "denied" });
    expect(JSON.parse(await workspace.run({ command: nodeCommand("../ok.cjs"), cwd: "sub" }))).toMatchObject({ status: "denied" });
    expect(JSON.parse(await workspace.write({ path: "notes.txt", content: "x" }))).toMatchObject({ status: "denied" });
    expect(asked).toHaveLength(4);
  });

  it("requires opt-in and approval before executing a command", async () => {
    const disabled = new LocalWorkspace(root, () => true);
    expect(disabled.tools.map((tool) => tool.function.name)).not.toContain("local_run");
    expect(disabled.toolHandlers.local_run).toBeUndefined();
    await expect(disabled.run({ command: "echo forbidden" })).rejects.toThrow("not enabled");
    writeFileSync(join(root, "marker.cjs"), 'require("node:fs").writeFileSync("marker.txt", "ran");');
    const actions: LocalAction[] = [];
    const denied = new LocalWorkspace(root, (action) => { actions.push(action); return false; }, undefined, { commandsEnabled: true });
    const result = JSON.parse(await denied.run({ command: nodeCommand("marker.cjs") }));
    expect(result.status).toBe("denied");
    expect(actions[0]).toMatchObject({ operation: "run", paths: [root] });
    expect(actions[0]?.summary).toContain(nodeCommand("marker.cjs"));
    expect(actions[0]?.summary).toContain("Timeout: 120s");
    expect(existsSync(join(root, "marker.txt"))).toBe(false);
    expect(denied.commandResults).toEqual([]);
  });

  it("filters command controls across output flushes without leaking their payloads", async () => {
    writeFileSync(join(root, "controls.cjs"), `process.stdout.write('safe\\x1b]0;hidden'); process.stderr.write('separate');
      setTimeout(() => process.stdout.write(' payload\\x07end'), 250);`);
    const events: CommandEvent[] = [];
    const result = await execute(nodeCommand("controls.cjs"), { onEvent: (event) => events.push(event) });
    expect(result.stdout).toBe("safeend");
    expect(result.stderr).toBe("separate");
    const streamed = events.filter((event) => event.type === "output" && event.stream === "stdout");
    expect(streamed.map((event) => event.type === "output" ? event.text : "").join("")).toBe("safeend");
  });

  it.each([
    { command: "" }, { command: "a\0b" }, { command: "x".repeat(8_193) },
    { command: "echo safe & rem \x1b[2K\recho safe" }, { command: "echo a\bb" },
    { command: "echo \x9b2K" },
    { command: "echo ok", cwd: ".." }, { command: "echo ok", cwd: "missing" },
    { command: "echo ok", timeout_seconds: 0 }, { command: "echo ok", timeout_seconds: 601 },
    { command: "echo ok", timeout_seconds: 1.5 }, { command: "echo ok", timeout_seconds: "30" },
  ])("rejects invalid command arguments before approval (%j)", async (arguments_) => {
    const confirm = vi.fn(() => true);
    const workspace = new LocalWorkspace(root, confirm, undefined, { commandsEnabled: true });
    await expect(workspace.run(arguments_)).rejects.toThrow();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("rejects a cwd changed to a symlink outside the workspace while awaiting approval", async () => {
    const directory = join(root, "sub");
    const outside = join(home.path, "outside");
    mkdirSync(directory);
    mkdirSync(outside);
    const workspace = new LocalWorkspace(root, () => {
      renameSync(directory, join(root, "sub-old"));
      symlinkSync(outside, directory, process.platform === "win32" ? "junction" : "dir");
      return true;
    }, undefined, { commandsEnabled: true });
    await expect(workspace.run({ command: "echo check", cwd: "sub" })).rejects.toThrow(/inside|changed/u);
    expect(workspace.commandResults).toEqual([]);
  });

  it("checks a desktop grant's command directory through the folder worker before and after approval", async () => {
    mkdirSync(join(root, "sub"));
    const checked: string[] = [];
    let resolvesTo = "sub";
    const grant = (refuse = false) => ({
      list: async (path: string, _signal?: AbortSignal, onResolved?: (path: string) => void) => {
        checked.push(path);
        if (refuse) throw new Error("Path must remain inside the authorized workspace.");
        onResolved?.(resolvesTo);
        return "{}";
      },
    }) as unknown as ScopedFolderIO;
    const printCwd = `"${process.execPath}" -e "console.log(process.cwd())"`;
    const workspace = new LocalWorkspace(root, () => true, undefined, { commandsEnabled: true, scopedFolder: grant() });
    const result = JSON.parse(await workspace.run({ command: printCwd, cwd: "sub" }));
    expect(result).toMatchObject({ status: "success", cwd: "sub" });
    expect(result.stdout.trim()).toBe(join(root, "sub"));
    expect(checked).toEqual(["sub", "sub"]);

    const moved = new LocalWorkspace(root, () => { resolvesTo = "elsewhere"; return true; }, undefined, { commandsEnabled: true, scopedFolder: grant() });
    await expect(moved.run({ command: printCwd, cwd: "sub" })).rejects.toThrow("changed while awaiting approval");
    expect(moved.commandResults).toEqual([]);

    const confirm = vi.fn(() => true);
    const refused = new LocalWorkspace(root, confirm, undefined, { commandsEnabled: true, scopedFolder: grant(true) });
    await expect(refused.run({ command: printCwd, cwd: "sub" })).rejects.toThrow("inside the authorized workspace");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("cancels pending approval without spawning or making a subsequent file change", async () => {
    const controller = new AbortController();
    let approve!: (value: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => { approve = resolve; }));
    const workspace = new LocalWorkspace(root, confirm, undefined, { commandsEnabled: true, signal: controller.signal });
    const task = workspace.run({ command: "echo check" });
    controller.abort(new Error("Stop"));
    await expect(task).rejects.toThrow("Stop");
    approve(true);
    await expect(workspace.write({ path: "late.txt", content: "oops" })).rejects.toThrow("Stop");
    expect(workspace.commandResults).toEqual([]);
    expect(existsSync(join(root, "late.txt"))).toBe(false);
  });

  it("reports check failure to the model, allows a repair, then verifies the repaired code", async () => {
    writeFileSync(join(root, "check.cjs"), 'console.error("expected true"); process.exitCode = 1;');
    const command = nodeCommand("check.cjs");
    const calls: ToolCall[] = [
      { id: "check1", function: { name: "local_run", arguments: JSON.stringify({ command }) } },
      { id: "inspect", function: { name: "local_read", arguments: JSON.stringify({ path: "check.cjs" }) } },
      { id: "repair", function: { name: "local_edit", arguments: "" } },
      { id: "check2", function: { name: "local_run", arguments: JSON.stringify({ command }) } },
    ];
    const messages: ChatMessage[][] = [];
    let request = 0;
    const fetcher: FetchLike = async (_url, init) => {
      const payload = JSON.parse(String(init?.body));
      messages.push(payload.messages);
      const call = calls[request++];
      if (call?.id === "repair") {
        const read = JSON.parse(String(payload.messages.find((message: ChatMessage) => message.tool_call_id === "inspect")?.content));
        call.function.arguments = JSON.stringify({ path: "check.cjs", expected_revision: read.revision, edits: [{ old_text: read.content, new_text: 'console.log("test passed");' }] });
      }
      return Response.json({ choices: [{ message: call ? { role: "assistant", tool_calls: [call] } : { role: "assistant", content: "Fixed and verified." } }] });
    };
    const workspace = new LocalWorkspace(root, () => true, undefined, { commandsEnabled: true });
    const result = await runTask("key", "Fix the check and verify it", new ModelConfig(), {
      webMode: "off", localWorkspace: workspace, clientFactory: (key) => new DeepSeekClient(key, fetcher),
    });
    const firstCheck = JSON.parse(String(messages[1]?.find((message) => message.tool_call_id === "check1")?.content)) as CommandResult;
    expect(firstCheck).toMatchObject({ status: "failed", exitCode: 1, stderr: "expected true\n" });
    const finalCheck = JSON.parse(String(messages[4]?.find((message) => message.tool_call_id === "check2")?.content)) as CommandResult;
    expect(finalCheck).toMatchObject({ status: "success", exitCode: 0, stdout: "test passed\n" });
    expect(result.commands?.map((check) => check.status)).toEqual(["failed", "success"]);
    expect(result.content).toBe("Fixed and verified.");
    const audit = readFileSync(auditLogPath(), "utf8");
    expect(audit).toContain('"exitCode":1');
    expect(audit).toContain('"exitCode":0');
    expect(audit).not.toContain("expected true");
    expect(audit).not.toContain("test passed");
  });
});
