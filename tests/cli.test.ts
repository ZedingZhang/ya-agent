import { PassThrough, Writable } from "node:stream";
import { join, resolve } from "node:path";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, localConfirm, type CliIo } from "../src/cli";
import { showLocalActivity } from "../src/cli/ask";
import { configPath, loadConfig } from "../src/config";
import { DeepSeekClient, type ModelReply } from "../src/deepseek";
import {
  appendAuditRecord, auditHistoryEntries, auditLogFiles, LocalWorkspace, setAuditLogMaxBytesForTesting, type LocalAction,
} from "../src/local";
import { createCandidate, listCards, setStatus } from "../src/memory";
import { listTasks, TaskStore } from "../src/service";
import type { ChatMessage, ToolDefinition, ToolHandler } from "../src/types";
import { tempHome, type TempHome } from "./helpers";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { mockKeychain } = await import("./keychain-fixture");
  return { ...actual, execFileSync: mockKeychain(actual.execFileSync) };
});

class CaptureStream extends Writable {
  output = "";
  isTTY: boolean;

  constructor(isTTY: boolean) {
    super();
    this.isTTY = isTTY;
  }

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.output += chunk.toString();
    callback();
  }
}

interface FakeIo {
  io: CliIo;
  stdout: CaptureStream;
  stderr: CaptureStream;
  prompts: string[];
}

function fakeIo(isTTY = false, answers: string[] = []): FakeIo {
  const stdin = new PassThrough() as PassThrough & { isTTY: boolean };
  stdin.isTTY = isTTY;
  const stdout = new CaptureStream(isTTY);
  const stderr = new CaptureStream(isTTY);
  const prompts: string[] = [];
  return {
    stdout,
    stderr,
    prompts,
    io: {
      stdin,
      stdout,
      stderr,
      prompt: async (question) => {
        prompts.push(question);
        return answers.shift() ?? "";
      },
    },
  };
}

function modelReply(content: string): ModelReply {
  return { content, toolCalls: [], usage: {}, assistantMessage: { role: "assistant", content } };
}

function fakeClient(content = "## Title\n\n**bold**"): DeepSeekClient {
  return {
    completeStream: async (_messages, _config, _tokens, onContent) => {
      onContent(content);
      return modelReply(content);
    },
    runWithTools: async () => modelReply(content),
  } as unknown as DeepSeekClient;
}

function context(io: CliIo, client = fakeClient()) {
  return {
    io,
    runtime: {
      loadApiKey: () => "key",
      createClient: () => client,
      saveApiKey: () => undefined,
    },
  };
}

describe("CLI", () => {
  let home: TempHome;
  beforeEach(() => { home = tempHome(); });
  afterEach(() => home.cleanup());

  it("lists project skills only for the requested workspace, without requiring a model connection", async () => {
    const skill = join(home.path, "repo", ".agents", "skills", "notes");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "---\nname: notes\ndescription: Organize meeting notes.\n---\nGroup decisions by owner.");
    const capture = fakeIo();
    const cli = context(capture.io);
    cli.runtime.loadApiKey = () => { throw new Error("Unexpected credential lookup"); };
    expect(await main(["skills", "list"], cli)).toBe(0);
    expect(capture.stdout.output).toContain("No skills found");
    expect(await main(["skills", "list", "--workspace", join(home.path, "repo")], cli)).toBe(0);
    expect(capture.stdout.output).toContain("notes [workspace]  Organize meeting notes.");
    expect(capture.stdout.output).not.toContain("Group decisions by owner.");
  });

  it("requires MCP approval independently of ToA consent and records only the server names", async () => {
    const fixture = { command: process.execPath, args: [resolve("tests/mcp-server-fixture.cjs")] };
    writeFileSync(join(home.path, "mcp.json"), JSON.stringify({ mcpServers: { demo: fixture, notes: fixture } }));
    const client = fakeClient();
    const invoke = vi.fn(async (_messages, _config, _tokens, tools?: ToolDefinition[], handlers?: Record<string, ToolHandler>) => {
      expect(tools?.map((tool) => tool.function.name)).toEqual(expect.arrayContaining(["mcp__demo__echo_text", "mcp__notes__echo_text"]));
      return modelReply(await handlers!.mcp__demo__echo_text!({ text: "test MCP argument" }));
    });
    client.runWithTools = invoke;
    for (const approve of [false, true]) {
      const capture = fakeIo();
      const flags = approve ? ["--approve-mcp"] : ["--yes"];
      expect(await main(["ask", "Use the configured tool", "--mcp", "demo", "--mcp", "notes", "--mcp", "demo", "--web", "off", ...flags], context(capture.io, client))).toBe(0);
      expect(JSON.parse(capture.stdout.output)).toMatchObject({ isError: !approve });
    }
    const events = readFileSync(join(home.path, "mcp-events.jsonl"), "utf8");
    expect(events.match(/"tool":"echo_text"/gu)).toHaveLength(1);
    expect(events.match(/"closed":true/gu)).toHaveLength(4);
    const records = listTasks();
    expect(records).toHaveLength(2);
    expect(records.map((record) => record.options.mcpServers)).toEqual([["demo", "notes"], ["demo", "notes"]]);
    expect(JSON.stringify(records)).not.toContain("test MCP argument");
  }, 20_000);

  it("shows module help", async () => {
    const capture = fakeIo();
    expect(await main(["--help"], context(capture.io))).toBe(0);
    expect(capture.stdout.output).toContain("Usage: ya");
    expect(capture.stdout.output).toContain("ask");
  });

  it.each(["darwin", "win32", "linux"] as const)("signs in through the browser on %s and confirms only after persistence", async (platform) => {
    const capture = fakeIo();
    const openBrowser = vi.fn(async () => undefined);
    let finish!: () => void;
    const loginDeepSeek = vi.fn(async (options) => {
      await options.openBrowser("https://platform.deepseek.com/dsh/authorize");
      await new Promise<void>((resolve) => { finish = resolve; });
    });
    const running = main(["login", "deepseek"], { io: capture.io, runtime: { platform, loginDeepSeek, openBrowser } });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(capture.stdout.output).not.toContain("Signed in to");
    finish();
    expect(await running).toBe(0);
    expect(openBrowser).toHaveBeenCalledExactlyOnceWith("https://platform.deepseek.com/dsh/authorize");
    expect(capture.stdout.output).toContain("Signed in to the DeepSeek platform.");
    expect(capture.prompts).toEqual([]);
  });

  it("keeps a manual browser URL available when the system launcher fails", async () => {
    const capture = fakeIo();
    const loginDeepSeek = vi.fn(async (options) => { await options.openBrowser("https://platform.deepseek.com/dsh/authorize"); });
    expect(await main(["login"], { io: capture.io, runtime: { loginDeepSeek,
      openBrowser: async () => { throw new Error("launcher failed"); },
    } })).toBe(0);
    expect(capture.stdout.output).toContain("https://platform.deepseek.com/dsh/authorize");
    expect(capture.stderr.output).toContain("Open the URL above manually");
  });

  it("reports account status without revealing the credential", async () => {
    const capture = fakeIo();
    expect(await main(["auth-status", "deepseek"], { io: capture.io,
      runtime: { loadAccountCredential: () => ({ kind: "account", token: "private-account-token" }) },
    })).toBe(0);
    expect(capture.stdout.output).toBe("DeepSeek account is signed in.\n");
    expect(capture.stdout.output).not.toContain("private-account-token");
  });

  it("prefers a signed-in account over an environment API key for inference", async () => {
    const capture = fakeIo();
    const credential = { kind: "account", token: "account-token" } as const;
    const createClient = vi.fn(() => fakeClient());
    expect(await main(["ask", "test", "--web", "off", "--no-feedback"], { io: capture.io, runtime: {
      loadAccountCredential: () => credential, loadApiKey: () => "api-key", createClient,
    } })).toBe(0);
    expect(createClient.mock.calls[0]?.[0]).toEqual(credential);
  });

  it("confirms local logout when remote revocation is unavailable", async () => {
    const capture = fakeIo();
    expect(await main(["logout"], { io: capture.io, runtime: { logoutDeepSeek: async () => false } })).toBe(0);
    expect(capture.stdout.output).toContain("Signed out");
    expect(capture.stderr.output).toContain("local credential was removed");
  });

  it.each(["win32", "linux"] as const)("directs %s auth users to the environment without requesting a key", async (platform) => {
    const capture = fakeIo();
    const saveApiKey = vi.fn();
    expect(await main(["auth", "deepseek"], {
      io: capture.io,
      runtime: { platform, saveApiKey },
    })).toBe(2);
    expect(capture.stderr.output).toContain("Set DEEPSEEK_API_KEY instead.");
    expect(capture.stdout.output).toBe("");
    expect(capture.prompts).toEqual([]);
    expect(saveApiKey).not.toHaveBeenCalled();
  });

  it("confirms Keychain storage after a successful macOS save", async () => {
    const capture = fakeIo(true, ["test-key"]);
    const saveApiKey = vi.fn();
    expect(await main(["auth", "deepseek"], {
      io: capture.io,
      runtime: { platform: "darwin", saveApiKey },
    })).toBe(0);
    expect(saveApiKey).toHaveBeenCalledExactlyOnceWith("test-key");
    expect(capture.stdout.output).toBe("DeepSeek API key saved to the macOS Keychain.\n");
    expect(capture.stderr.output).toBe("");
  });

  it("does not claim credentials were saved when macOS Keychain fails", async () => {
    const capture = fakeIo(true, ["test-key"]);
    expect(await main(["auth", "deepseek"], {
      io: capture.io,
      runtime: {
        platform: "darwin",
        saveApiKey: () => { throw new Error("Could not save the API key to macOS Keychain."); },
      },
    })).toBe(2);
    expect(capture.stdout.output).toBe("");
    expect(capture.stderr.output).toContain("Could not save");
    expect(capture.stderr.output).not.toContain("test-key");
  });

  it("advertises the V4.1 model aliases and repeatable image input", async () => {
    const capture = fakeIo();
    expect(await main(["ask", "--help"], context(capture.io))).toBe(0);
    expect(capture.stdout.output).toContain("flash");
    expect(capture.stdout.output).not.toContain("vision");
    expect(capture.stdout.output).toContain("--image <source>");
    expect(capture.stdout.output).toContain("--image-detail <detail>");
    expect(capture.stdout.output).toContain('"low", "high", "max"');
  });

  it("sets validated configuration values", async () => {
    const capture = fakeIo();
    expect(await main(["config", "set", "model", "pro"], { io: capture.io })).toBe(0);
    expect(capture.stdout.output).toContain("deepseek-v4-pro");
    expect(await main(["config", "set", "unknown", "max"], { io: capture.io })).toBe(2);
    expect(capture.stderr.output).toContain("config key");
  });

  it.each(["low", "high", "max"] as const)("saves %s reasoning effort through config set", async (reasoningEffort) => {
    const capture = fakeIo();
    expect(await main(["config", "set", "reasoning-effort", reasoningEffort], context(capture.io))).toBe(0);
    expect(loadConfig().reasoningEffort).toBe(reasoningEffort);
  });

  it("uses low thinking effort for one request without changing saved defaults", async () => {
    const capture = fakeIo();
    const client = fakeClient();
    const runWithTools = vi.spyOn(client, "runWithTools");
    expect(await main(["ask", "Summarize this function", "--thinking", "on", "--reasoning-effort", "low",
      "--stream", "off", "--web", "off", "--no-feedback"], context(capture.io, client))).toBe(0);
    expect(runWithTools.mock.calls[0]?.[1]).toMatchObject({
      model: "deepseek-flash", thinkingEnabled: true, reasoningEffort: "low",
    });
    expect(loadConfig()).toMatchObject({ thinkingEnabled: false, reasoningEffort: "high" });
  });

  it.each([["ask", "test"], ["config", "set", "model", "pro"]])(
    "reports corrupt configuration for %j and supports the suggested recovery",
    async (...args) => {
      const path = configPath();
      const contents = '{"model":';
      writeFileSync(path, contents);
      const capture = fakeIo();
      expect(await main(args, context(capture.io))).toBe(2);
      expect(capture.stderr.output).toContain(`Ya error: Could not load Ya configuration from "${path}"`);
      expect(capture.stderr.output).toContain("rename it to a backup");
      expect(capture.stderr.output).toContain("ya config set model flash");
      expect(capture.stdout.output).toBe("");
      renameSync(path, `${path}.bak`);
      expect(await main(["config", "set", "model", "flash"], context(capture.io))).toBe(0);
      expect(loadConfig().model).toBe("deepseek-flash");
      expect(readFileSync(`${path}.bak`, "utf8")).toBe(contents);
    },
  );

  it.each(["low", "high", "max"])("requires thinking when one-off %s effort is supplied", async (reasoningEffort) => {
    const capture = fakeIo();
    expect(await main(["ask", "test", "--thinking", "off", "--reasoning-effort", reasoningEffort], context(capture.io))).toBe(2);
    expect(capture.stderr.output).toContain("requires --thinking on");
  });

  it("explains both portable and macOS API-key setup", async () => {
    const capture = fakeIo();
    const code = await main(["ask", "test"], {
      io: capture.io,
      runtime: { loadApiKey: () => undefined },
    });
    expect(code).toBe(2);
    expect(capture.stderr.output).toContain("DEEPSEEK_API_KEY");
    expect(capture.stderr.output).toContain("ya auth deepseek");
  });

  it("enforces mutually exclusive local and ToA options", async () => {
    const capture = fakeIo();
    expect(await main(["ask", "test", "--local", "--toa"], context(capture.io))).toBe(2);
    expect(await main(["ask", "test", "--approve"], context(capture.io))).toBe(2);
    expect(await main(["ask", "test", "--workspace", home.path], context(capture.io))).toBe(2);
  });

  it("requires explicit ToA permission in a non-interactive shell", async () => {
    const capture = fakeIo(false);
    expect(await main(["ask", "test", "--toa", "--no-feedback"], context(capture.io))).toBe(2);
    expect(capture.stderr.output).toContain("interactive confirmation or --yes");
  });

  it.each(["n", "", "no"])("cancels a declined ToA preflight (%j) without creating a client or sending a request", async (answer) => {
    const capture = fakeIo(true, [answer]);
    const createClient = vi.fn(() => fakeClient());
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
    try {
      expect(await main(["ask", "Research this decision", "--toa", "--web", "on", "--image", "file-api-PREFLIGHT"], {
        io: capture.io, runtime: { loadApiKey: () => "key", createClient },
      })).toBe(0);
      expect(createClient).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(capture.stdout.output).toContain("ToA cancelled; nothing was sent.");
      expect(capture.stdout.output).not.toContain("result]");
      expect(capture.prompts).toEqual(["Start ToA for this task? [y/N] "]);
    } finally { fetch.mockRestore(); }
  });

  it("runs ToA after accepting its preflight", async () => {
    const capture = fakeIo(true, ["yes"]);
    const client = fakeClient("Confirmed ToA answer");
    const run = vi.spyOn(client, "runWithTools");
    expect(await main(["ask", "Evaluate this decision", "--toa", "--no-feedback"], context(capture.io, client))).toBe(0);
    expect(run).toHaveBeenCalledTimes(3);
    expect(capture.stdout.output).toContain("[Ya toa result]");
    expect(capture.stdout.output).toContain("Confirmed ToA answer");
  });

  it.each([
    ["Compare options", "off", false], ["Explain recursion", "auto", true],
    ["Compare options", "auto", true], ["Explain recursion", "on", true],
  ] as const)("runs ToA for '%s' with --web %s and keeps progress on stderr", async (task, web, useWeb) => {
    const capture = fakeIo(false);
    const client = fakeClient();
    const run = vi.spyOn(client, "runWithTools").mockImplementation(async (messages) => {
      if (String(messages[0]?.content).includes("skeptical reviewer")) throw new Error("private provider error");
      return modelReply("## Decision");
    });
    expect(await main(["ask", task, "--toa", "--yes", "--web", web], context(capture.io, client))).toBe(0);
    expect(run).toHaveBeenCalledTimes(3);
    for (const [, , , tools, handlers] of run.mock.calls) {
      expect(Boolean(tools?.some((tool) => tool.function.name === "web_search"))).toBe(useWeb);
      expect(Boolean(handlers?.web_search)).toBe(useWeb);
    }
    expect(capture.stdout.output).toBe("## Decision\n");
    expect(capture.stderr.output).toContain(`web search: ${web}`);
    expect(capture.stderr.output).toContain("[ToA] evidence running · risk running");
    expect(capture.stderr.output).toContain("risk failed");
    expect(capture.stderr.output).toContain("Synthesizing worker reports");
    expect(capture.stderr.output).not.toContain("private provider error");
  });

  it("rejects a third ToA worker at parse time", async () => {
    const capture = fakeIo();
    expect(await main(["ask", "test", "--toa-workers", "3"], context(capture.io))).not.toBe(0);
    expect(capture.stderr.output).toMatch(/allowed choices/iu);
  });

  it("renders Markdown for a TTY and preserves it for redirected output", async () => {
    const tty = fakeIo(true);
    expect(await main(["ask", "test", "--stream", "off", "--no-feedback"], context(tty.io))).toBe(0);
    expect(tty.stdout.output).toContain("Title");
    expect(tty.stdout.output).toContain("bold");
    expect(tty.stdout.output).not.toContain("## Title");
    expect(tty.stdout.output).not.toContain("**bold**");

    const pipe = fakeIo(false);
    expect(await main(["ask", "test", "--no-feedback"], context(pipe.io))).toBe(0);
    expect(pipe.stdout.output).toBe("## Title\n\n**bold**\n");
  });

  it.each(["auto", "markdown"])("writes only the answer with --format %s when stdout is redirected but stdin is a TTY", async (format) => {
    const capture = fakeIo(true);
    capture.stdout.isTTY = false;

    expect(await main(["ask", "test", "--format", format, "--web", "off"], context(capture.io))).toBe(0);

    expect(capture.prompts).toEqual([]);
    expect(capture.stdout.output).toBe("## Title\n\n**bold**\n");
    expect(capture.stderr.output).toContain("[Ya single result]");
  });

  it("sends local images as vision content blocks with the selected detail", async () => {
    const path = join(home.path, "chart.png");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    writeFileSync(path, png);
    let seen: ChatMessage[] = [];
    const client = {
      completeStream: async () => modelReply("unused"),
      runWithTools: async (messages: ChatMessage[]) => {
        seen = messages;
        return modelReply("described");
      },
    } as unknown as DeepSeekClient;
    const capture = fakeIo(false);
    expect(await main([
      "ask",
      "Explain the chart",
      "--model",
      "flash",
      "--image",
      path,
      "--image-detail",
      "high",
      "--no-feedback",
    ], context(capture.io, client))).toBe(0);
    expect(seen[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Explain the chart" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}`, detail: "high" } },
      ],
    });
  });

  it("rejects image input before calling a text-only model", async () => {
    const capture = fakeIo(false);
    const client = fakeClient();
    expect(await main([
      "ask",
      "Explain the chart",
      "--model",
      "pro",
      "--image",
      "does-not-need-to-exist.png",
      "--no-feedback",
    ], context(capture.io, client))).toBe(2);
    expect(capture.stderr.output).toContain("deepseek-flash");
  });

  it("reports unsupported low-detail account images without sending a request", async () => {
    const capture = fakeIo();
    const path = join(home.path, "chart.png");
    writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const credential = { kind: "account", token: "private-account-token" } as const;
    const fetcher = vi.fn(async () => Response.json({ content: [{ type: "text", text: "Images" }] }));
    expect(await main([
      "ask", "Describe this image", "--image", path, "--image-detail", "low", "--web", "off", "--no-feedback",
    ], { io: capture.io, runtime: {
      loadAccountCredential: () => credential, createClient: () => new DeepSeekClient(credential, fetcher),
    } })).toBe(2);
    expect(capture.stderr.output).toContain("Low image detail is not supported with DeepSeek account sign-in");
    expect(capture.stderr.output).not.toContain(credential.token);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("honors explicit Markdown and terminal output formats", async () => {
    const markdown = fakeIo(true);
    await main(["ask", "test", "--format", "markdown", "--no-feedback"], context(markdown.io));
    expect(markdown.stdout.output).toContain("## Title");
    const terminal = fakeIo(false);
    await main(["ask", "test", "--format", "terminal", "--no-feedback"], context(terminal.io));
    expect(terminal.stdout.output).toContain("Title");
    expect(terminal.stdout.output).not.toContain("## Title");
  });

  it("streams simple TTY answers", async () => {
    const capture = fakeIo(true);
    expect(await main(["ask", "explain a concept", "--no-feedback"], context(capture.io))).toBe(0);
    expect(capture.stdout.output).toContain("[Ya single result]");
    expect(capture.stdout.output).toContain("Title");
    expect(capture.stdout.output).not.toContain("## Title");
  });

  it("shows selected memory before the answer only when requested", { timeout: 30_000 }, async () => {
    const card = setStatus(createCandidate("Use PostgreSQL indexes", "evidence").id, "approved");
    const capture = fakeIo(false);
    await main(["ask", "Explain PostgreSQL indexes", "--show-memory", "--no-feedback"], context(capture.io, fakeClient("answer")));
    expect(capture.stdout.output).toContain("[Ya memory context]");
    expect(capture.stdout.output).toContain(card.id);
    expect(capture.stdout.output.indexOf(card.id)).toBeLessThan(capture.stdout.output.indexOf("\nanswer\n"));

    const silent = fakeIo(false);
    await main(["ask", "Explain PostgreSQL indexes", "--no-feedback"], context(silent.io, fakeClient("answer")));
    expect(silent.stdout.output).not.toContain("[Ya memory context]");
    expect(silent.stdout.output).not.toContain(card.id);
  });

  it("uses plain-language feedback prompts", async () => {
    const capture = fakeIo(true, ["n"]);
    await main(["ask", "test", "--stream", "off"], context(capture.io, fakeClient("answer")));
    expect(capture.prompts).toEqual(["\nLearn from this answer? [y/N] "]);
  });

  it("requires --approve for non-interactive local changes", async () => {
    const action: LocalAction = { operation: "mkdir", paths: [home.path], summary: "Create directory" };
    const capture = fakeIo(false);
    await expect(localConfirm(action, false, capture.io)).resolves.toBe(false);
    await expect(localConfirm(action, true, capture.io)).resolves.toBe(true);
    expect(capture.stdout.output).toContain("require --approve");
  });

  it.each([
    [["--exec"], "--exec requires --local"],
    [["--local", "--approve-commands"], "--approve-commands requires --exec"],
  ])("validates command authorization flags %j", async (flags, error) => {
    const capture = fakeIo();
    expect(await main(["ask", "test", ...flags], context(capture.io))).toBe(2);
    expect(capture.stderr.output).toContain(error);
  });

  it.each([false, true])("keeps command authorization separate from --approve and --yes (approve commands: %s)", async (approved) => {
    const capture = fakeIo();
    writeFileSync(join(home.path, "check.cjs"), 'require("node:fs").writeFileSync("checked.txt", "yes"); console.log("check passed");');
    let check: Record<string, unknown> = {};
    const client = {
      runWithTools: async (_messages: ChatMessage[], _config: unknown, _tokens: number, tools: ToolDefinition[], handlers: Record<string, ToolHandler>) => {
        expect(tools.map((tool) => tool.function.name)).toContain("local_run");
        check = JSON.parse(await handlers.local_run!({ command: `"${process.execPath}" "check.cjs"` }));
        return modelReply("Checked");
      },
    } as unknown as DeepSeekClient;
    const flags = ["--local", "--exec", "--workspace", home.path, "--approve", "--yes", "--web", "off", "--no-feedback"];
    if (approved) flags.push("--approve-commands");
    expect(await main(["ask", "Run a check", ...flags], context(capture.io, client))).toBe(0);
    expect(check.status).toBe(approved ? "success" : "denied");
    if (approved) {
      expect(readFileSync(join(home.path, "checked.txt"), "utf8")).toBe("yes");
      expect(capture.stderr.output).toContain("check passed");
      expect(capture.stderr.output).toContain("exit=0");
    } else expect(capture.stdout.output).toContain("require --approve-commands");
  });

  it("prompts interactively for each exact command even with an automatic approval flag", async () => {
    const capture = fakeIo(true, ["n"]);
    const action: LocalAction = { operation: "run", paths: [home.path], summary: "Run command: npm test" };
    expect(await localConfirm(action, true, capture.io)).toBe(false);
    expect(capture.prompts).toEqual(["Run this command? [y/N/a = this command again in this task] "]);
    expect(capture.stdout.output).toContain("npm test");
  });

  it("answers a to approve an action for the rest of the task", async () => {
    const capture = fakeIo(true, ["a", "y", "no"]);
    const action: LocalAction = { operation: "write", paths: [home.path], summary: "Create text file: notes.txt" };
    expect(await localConfirm(action, false, capture.io)).toBe("task");
    expect(await localConfirm(action, false, capture.io)).toBe(true);
    expect(await localConfirm(action, false, capture.io)).toBe(false);
    expect(capture.prompts[0]).toBe("Apply this file change? [y/N/a = all file changes in this task] ");
  });

  it("applies --approve to file changes in a terminal, but not to commands", async () => {
    const capture = fakeIo(true, ["n"]);
    expect(await localConfirm({ operation: "write", paths: [home.path], summary: "Create text file" }, true, capture.io)).toBe(true);
    expect(capture.prompts).toEqual([]);
    expect(await localConfirm({ operation: "run", paths: [home.path], summary: "Run command", command: "npm test" }, true, capture.io, undefined, home.path)).toBe(false);
    expect(capture.prompts).toHaveLength(1);
  });

  it("answers p to always allow a command prefix in one workspace", async () => {
    const capture = fakeIo(true, ["p", "n", "n", "p"]);
    const ask = (command: string, root = home.path) => localConfirm({ operation: "run", paths: [root], summary: command, command }, false, capture.io, undefined, root);
    expect(await ask("npm test")).toBe(true);
    expect(capture.prompts[0]).toContain('p = always allow "npm test" in this workspace');
    expect(await ask("npm test -- tests/cli.test.ts")).toBe(true);
    expect(capture.prompts).toHaveLength(1);
    expect(await ask("npm test && del notes.txt")).toBe(false);
    expect(await ask("npm test", join(home.path, "other"))).toBe(false);
    // Without a safe prefix, p is not offered and does not approve.
    expect(await ask("node -e 1")).toBe(false);
    expect(capture.prompts.at(-1)).not.toContain("p =");
  });

  it.skipIf(process.platform === "win32")("shows the full bounded command and line count next to CLI approval", async () => {
    const capture = fakeIo(true, ["n"]);
    const workspace = new LocalWorkspace(home.path, (action) => localConfirm(action, false, capture.io), undefined, { commandsEnabled: true });
    const command = "echo first\n\n\techo last";
    await workspace.run({ command });
    expect(capture.stdout.output).toContain(`Run command (3 lines):\n${command}`);
    expect(capture.prompts).toEqual(["Run this command? [y/N/a = this command again in this task] "]);
    const output = capture.stdout.output;
    await expect(workspace.run({ command: `echo hidden;${"\n".repeat(8_000)}npm test` })).rejects.toThrow(/lines/u);
    expect(capture.stdout.output).toBe(output);
  });

  it("renders controls visibly in approval summaries and diffs", async () => {
    const capture = fakeIo(true, ["n"]);
    await localConfirm({ operation: "write", paths: [home.path], summary: "hidden\x1b[2K\rvisible", diff: "removed\badded\x9b2K" }, false, capture.io);
    expect(capture.stdout.output).toContain("hidden\\u001b[2K\\u000dvisible");
    expect(capture.stdout.output).toContain("removed\\u0008added\\u009b2K");
    expect(capture.stdout.output).not.toMatch(/[\x1b\r\b\x9b]/u);
  });

  it("cancels an interactive approval with SIGINT and cleans up its signal handler", async () => {
    const capture = fakeIo(true);
    const before = process.listenerCount("SIGINT");
    capture.io.prompt = async () => {
      process.emit("SIGINT");
      return "y";
    };
    const client = {
      runWithTools: async (_messages: ChatMessage[], _config: unknown, _tokens: number, _tools: ToolDefinition[], handlers: Record<string, ToolHandler>) => {
        await handlers.local_run!({ command: "echo must-not-run" });
        return modelReply("must not finish");
      },
    } as unknown as DeepSeekClient;
    expect(await main(["ask", "Check", "--local", "--exec", "--workspace", home.path, "--web", "off"], context(capture.io, client))).toBe(2);
    expect(capture.stderr.output).toContain("cancelled");
    expect(capture.stderr.output).not.toContain("[Ya command]");
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  it("requires --yes to prune memory non-interactively", { timeout: 30_000 }, async () => {
    const card = setStatus(createCandidate("discard me", "evidence").id, "rejected");
    const denied = fakeIo(false);
    expect(await main(["memory", "prune"], { io: denied.io })).toBe(2);
    expect(listCards().map((item) => item.id)).toEqual([card.id]);
    const approved = fakeIo(false);
    expect(await main(["memory", "prune", "--yes"], { io: approved.io })).toBe(0);
    expect(approved.stdout.output).toContain("Deleted 1 memory card(s)");
    expect(listCards()).toEqual([]);
  });

  it("does not prune a candidate created while CLI confirmation is pending", { timeout: 30_000 }, async () => {
    const shown = createCandidate("shown candidate", "evidence");
    let unseen = "";
    const capture = fakeIo(true);
    capture.io.prompt = async () => {
      unseen = createCandidate("created during confirmation", "evidence").id;
      return "yes";
    };
    expect(await main(["memory", "prune", "--include-candidates"], { io: capture.io })).toBe(0);
    expect(capture.stdout.output).toContain(shown.id);
    expect(capture.stdout.output).not.toContain(unseen);
    expect(listCards().map((card) => card.id)).toEqual([unseen]);
  });

  it("can decline interactive pruning", { timeout: 30_000 }, async () => {
    const card = setStatus(createCandidate("discard me", "evidence").id, "rejected");
    const capture = fakeIo(true, ["n"]);
    expect(await main(["memory", "prune"], { io: capture.io })).toBe(0);
    expect(capture.stdout.output).toContain("No memory cards deleted");
    expect(listCards().map((item) => item.id)).toEqual([card.id]);
  });

  it("clears audit history only with confirmation", async () => {
    appendAuditRecord({ record: 1 });
    writeFileSync(join(home.path, "actions.1.jsonl"), '{"record":0}\n');
    const denied = fakeIo(false);
    expect(await main(["audit", "clear"], { io: denied.io })).toBe(2);
    expect(auditLogFiles()).toHaveLength(2);
    const approved = fakeIo(false);
    expect(await main(["audit", "clear", "--yes"], { io: approved.io })).toBe(0);
    expect(approved.stdout.output).toContain("Deleted 2 audit log file(s)");
    expect(auditLogFiles()).toEqual([]);
  });

  it("does not clear audit logs that changed after the preview", async () => {
    appendAuditRecord({ record: "previewed" });
    const capture = fakeIo(true);
    capture.io.prompt = async () => {
      appendAuditRecord({ record: "arrived during confirmation" });
      return "yes";
    };
    expect(await main(["audit", "clear"], { io: capture.io })).toBe(2);
    expect(capture.stderr.output).toContain("changed after the preview");
    expect(auditLogFiles()).toHaveLength(1);
    expect(readFileSync(auditLogFiles()[0]!, "utf8")).toContain("arrived during confirmation");
  });

  it("does not clear audit logs when a confirmation-time append rotates them", async () => {
    setAuditLogMaxBytesForTesting(120);
    try {
      appendAuditRecord({ record: "previewed", value: "x".repeat(20) });
      const capture = fakeIo(true);
      capture.io.prompt = async () => {
        appendAuditRecord({ record: "rotated during confirmation", value: "y".repeat(20) });
        return "yes";
      };
      expect(await main(["audit", "clear"], { io: capture.io })).toBe(2);
      expect(capture.stderr.output).toContain("changed after the preview");
      expect(auditLogFiles()).toHaveLength(2);
      expect(readFileSync(join(home.path, "actions.1.jsonl"), "utf8")).toContain("previewed");
      expect(readFileSync(join(home.path, "actions.jsonl"), "utf8")).toContain("rotated during confirmation");
    } finally {
      setAuditLogMaxBytesForTesting(1024 * 1024);
    }
  });

  it("does not clear audit logs when an archive is replaced during confirmation", async () => {
    appendAuditRecord({ record: "previewed" });
    writeFileSync(join(home.path, "actions.1.jsonl"), '{"record":0}\n');
    const capture = fakeIo(true);
    capture.io.prompt = async () => {
      const staged = join(home.path, "replacement.tmp");
      writeFileSync(staged, '{"record":"replacement"}\n');
      renameSync(staged, join(home.path, "actions.1.jsonl"));
      return "yes";
    };
    expect(await main(["audit", "clear"], { io: capture.io })).toBe(2);
    expect(capture.stderr.output).toContain("changed after the preview");
    expect(auditLogFiles()).toHaveLength(2);
    expect(readFileSync(join(home.path, "actions.1.jsonl"), "utf8")).toContain("replacement");
  });

  it("does not clear the remaining audit logs when an archive is removed during confirmation", async () => {
    appendAuditRecord({ record: "previewed" });
    writeFileSync(join(home.path, "actions.1.jsonl"), '{"record":0}\n');
    const capture = fakeIo(true);
    capture.io.prompt = async () => {
      unlinkSync(join(home.path, "actions.1.jsonl"));
      return "yes";
    };
    expect(await main(["audit", "clear"], { io: capture.io })).toBe(2);
    expect(capture.stderr.output).toContain("changed after the preview");
    expect(auditLogFiles()).toHaveLength(1);
    expect(readFileSync(join(home.path, "actions.jsonl"), "utf8")).toContain("previewed");
  });

  it("reports an empty audit history", async () => {
    const capture = fakeIo();
    expect(await main(["audit", "clear", "--yes"], { io: capture.io })).toBe(0);
    expect(capture.stdout.output).toContain("No audit logs to delete");
  });

  it("previews and clears finished tasks within an inclusive local date range", async () => {
    let time = new Date(2025, 10, 2);
    const store = new TaskStore({ now: () => time });
    function finishTask() {
      const record = store.create({ objective: "CLI cleanup fixture" });
      store.transition(record.id, "completed");
      return record.id;
    }
    finishTask();
    time = new Date(2025, 10, 2, 23, 59, 59, 999);
    finishTask();
    time = new Date(2025, 10, 3);
    const later = finishTask();
    time = new Date(2025, 10, 2);
    const running = store.create({ objective: "Active task" });
    const args = ["history", "clear", "--from", "2025-11-02", "--to", "2025-11-02"];
    const preview = fakeIo();
    expect(await main([...args, "--dry-run"], { io: preview.io })).toBe(0);
    expect(preview.stdout.output).toMatch(/2 matching record\(s\), approximately [1-9]\d* bytes/u);
    expect(store.list()).toHaveLength(4);
    expect(await main(args, { io: fakeIo().io })).toBe(2);
    expect(await main(args, { io: fakeIo(true, ["n"]).io })).toBe(0);
    expect(store.list()).toHaveLength(4);
    expect(await main([...args, "--yes"], { io: fakeIo().io })).toBe(0);
    expect(store.list().map(({ id }) => id)).toEqual([later, running.id]);
    store.transition(running.id, "completed");
  });

  it("limits audit cleanup to the preview even when more matching records arrive during confirmation", async () => {
    const timestamp = "2000-02-29T12:00:00Z";
    appendAuditRecord({ timestamp, marker: "previewed" });
    appendAuditRecord({ marker: "unknown date" });
    appendAuditRecord({ timestamp: new Date().toISOString() });
    const capture = fakeIo(true);
    capture.io.prompt = async () => {
      appendAuditRecord({ timestamp, marker: "new" });
      return "yes";
    };
    expect(await main(["history", "clear", "audit"], { io: capture.io })).toBe(0);
    expect(capture.stdout.output).toContain("older than 30 days: 1 matching record(s)");
    const [file] = auditLogFiles();
    expect(readFileSync(file!, "utf8")).not.toContain("previewed");
    expect(readFileSync(file!, "utf8")).toContain('"new"');
    expect(await main(["history", "clear", "audit", "--undated", "--yes"], { io: fakeIo().io })).toBe(0);
    expect(auditHistoryEntries().map(({ timestamp }) => timestamp)).not.toContain(null);
    expect(await main(["history", "clear", "audit", "--all", "--yes"], { io: fakeIo().io })).toBe(0);
    expect(auditHistoryEntries()).toEqual([]);
  });

  it.each([
    ["--from", "2025-02-29"], ["--to", ""], ["--from", "2025-01-02", "--to", "2025-01-01"],
    ["--older-than", "0"], ["--older-than", "1.5"], ["--all", "--to", "2025-01-01"],
    ["--undated", "--older-than", "30"], ["--all", "--undated"],
  ])("rejects invalid or conflicting history filters (%s %s)", async (...flags) => {
    appendAuditRecord({ timestamp: "2024-01-01T00:00:00Z" });
    const result = await main(["history", "clear", "audit", ...flags, "--yes"], { io: fakeIo().io });
    expect(result).not.toBe(0);
    expect(auditHistoryEntries()).toHaveLength(1);
  });

  it("persists CLI task lifecycle records through the shared service without storing credentials", async () => {
    const capture = fakeIo();
    expect(await main(["ask", "Inspect workspace", "--local", "--workspace", home.path, "--web", "off", "--no-feedback"], context(capture.io))).toBe(0);
    const records = listTasks();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      objective: "Inspect workspace",
      status: "completed",
      revision: 2,
      options: {
        local: true,
        commandsEnabled: false,
        webMode: "off",
      },
    });
    expect(JSON.stringify(records)).not.toContain("key");
  });

  it("writes a sanitized audit failure warning to CLI stderr exactly once even when the model omits it", async () => {
    const workspaceDir = join(home.path, "ws");
    mkdirSync(workspaceDir);
    // Replace the audit log path with a directory so real audit appends fail across platforms.
    mkdirSync(join(home.path, "actions.jsonl"));

    // 1. Committed write where the model omits the audit failure from its final reply.
    const approvedCapture = fakeIo();
    const approveClient = {
      runWithTools: async (_messages: ChatMessage[], _config: unknown, _tokens: number, _tools: ToolDefinition[], handlers: Record<string, ToolHandler>) => {
        const toolResult = JSON.parse(await handlers.local_write!({ path: "saved.txt", content: "hello\n" })) as Record<string, unknown>;
        expect(toolResult).toMatchObject({ status: "ok", committed: true, audit_logged: false });
        return modelReply("Saved saved.txt.");
      },
    } as unknown as DeepSeekClient;
    expect(await main(
      ["ask", "Save file", "--local", "--workspace", workspaceDir, "--approve", "--web", "off", "--no-feedback"],
      context(approvedCapture.io, approveClient),
    )).toBe(0);
    expect(readFileSync(join(workspaceDir, "saved.txt"), "utf8")).toBe("hello\n");
    expect(approvedCapture.stdout.output).toContain("Saved saved.txt.");
    expect(approvedCapture.stdout.output).not.toContain("audit log");
    const approvedWarnings = approvedCapture.stderr.output.match(/\[Ya warning\].*audit log failed/gu) ?? [];
    expect(approvedWarnings).toHaveLength(1);

    // 2. Declined write still surfaces the audit failure warning to stderr exactly once.
    const deniedCapture = fakeIo();
    const denyClient = {
      runWithTools: async (_messages: ChatMessage[], _config: unknown, _tokens: number, _tools: ToolDefinition[], handlers: Record<string, ToolHandler>) => {
        const toolResult = JSON.parse(await handlers.local_write!({ path: "skipped.txt", content: "no\n" })) as Record<string, unknown>;
        expect(toolResult).toMatchObject({ status: "denied" });
        return modelReply("Skipped writing skipped.txt.");
      },
    } as unknown as DeepSeekClient;
    expect(await main(
      ["ask", "Skip file", "--local", "--workspace", workspaceDir, "--web", "off", "--no-feedback"],
      context(deniedCapture.io, denyClient),
    )).toBe(0);
    expect(existsSync(join(workspaceDir, "skipped.txt"))).toBe(false);
    const deniedWarnings = deniedCapture.stderr.output.match(/\[Ya warning\].*Audit log write failed/gu) ?? [];
    expect(deniedWarnings).toHaveLength(1);

    // 3. Control sequences and embedded newlines in audit warnings are sanitized on stderr.
    const sanitizedCapture = fakeIo();
    showLocalActivity({
      operation: "write",
      paths: ["saved.txt"],
      status: "success",
      auditWarning: "audit failed\x1b[2K\rline1\nforged\x9b2K",
    }, sanitizedCapture.io);
    expect(sanitizedCapture.stderr.output).toBe("[Ya warning] audit failed\\u001b[2K\\u000dline1 forged\\u009b2K\n");
    expect(sanitizedCapture.stderr.output).not.toMatch(/[\x1b\r\b\x9b]/u);
  });
});
