import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli";
import type { CliIo } from "../src/cli/types";
import { ModelConfig, type ModelId } from "../src/config";
import { DeepSeekClient, type FetchLike } from "../src/deepseek";
import { hooksPath, loadHooks, withHooks } from "../src/hooks";
import { LocalWorkspace } from "../src/local";
import type { UndoStep } from "../src/local-tools";
import { memoryPath } from "../src/memory";
import { formatUsage } from "../src/tokens";
import type { ChatMessage, ToolDefinition } from "../src/types";
import { tempHome, type TempHome } from "./helpers";

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

class Capture extends Writable {
  output = "";
  constructor(readonly isTTY: boolean) { super(); }
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: () => void): void {
    this.output += chunk.toString();
    callback();
  }
}

let home: TempHome;
let root: string;
const file = (name: string): string => join(root, name);
const text = (name: string): string => readFileSync(file(name), "utf8");
beforeEach(() => {
  home = tempHome();
  root = join(home.path, "repo");
  mkdirSync(root);
});
afterEach(() => home.cleanup());

interface Request { messages: ChatMessage[]; tools?: ToolDefinition[] }
const call = (name: string, args: unknown) => ({ content: "", tool_calls: [{ id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });

/** Runs the CLI against scripted model replies. */
async function run(argv: string[], replies: object[], answers?: string[], options = ["--web", "off", "--stream", "off", "--local", "--workspace", root]) {
  const requests: Request[] = [];
  const prompts: string[] = [];
  const fetcher: FetchLike = async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)) as Request);
    return Response.json({ choices: [{ message: { role: "assistant", ...replies.shift() } }], usage: { prompt_tokens: 1_000, prompt_cache_hit_tokens: 250, completion_tokens: 20 } });
  };
  const isTTY = answers !== undefined;
  const [stdout, stderr] = [new Capture(isTTY), new Capture(isTTY)];
  const io: CliIo = {
    stdin: Object.assign(new PassThrough(), { isTTY }), stdout, stderr,
    prompt: async (question) => {
      prompts.push(question);
      const answer = answers?.shift();
      if (answer === undefined) throw new Error("Input closed.");
      return answer;
    },
  };
  const code = await main([...argv, ...options], {
    io, runtime: { loadApiKey: () => "key", loadAccountCredential: () => undefined, createClient: () => new DeepSeekClient("key", fetcher) },
  });
  return { code, requests, prompts, stdout: stdout.output, stderr: stderr.output };
}

describe("reading images", () => {
  const read = async (model: ModelId, transcript: ChatMessage[] = []) => {
    writeFileSync(file("shot.png"), PNG);
    const bodies: Request[] = [];
    const replies = [call("local_read", { path: "shot.png" }), { content: "Seen" }];
    const fetcher: FetchLike = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Request);
      return Response.json({ choices: [{ message: { role: "assistant", ...replies.shift() } }] });
    };
    const workspace = new LocalWorkspace(root, () => false);
    await new DeepSeekClient("key", fetcher).runWithTools([{ role: "user", content: "look" }], new ModelConfig({ model }), 100,
      workspace.tools, workspace.toolHandlers, 6, undefined, undefined, transcript);
    return bodies[1]!.messages;
  };

  it("shows the image in a user message after the tool results, and keeps it out of later turns", async () => {
    const transcript: ChatMessage[] = [];
    const messages = await read("deepseek-flash", transcript);
    expect(messages.map(({ role }) => role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(messages[3]!.content).toContainEqual({ type: "image_url", image_url: { url: `data:image/png;base64,${PNG.toString("base64")}`, detail: "auto" } });
    expect(transcript.map(({ role }) => role)).toEqual(["assistant", "tool", "assistant"]);
  });

  it("tells a text-only model that it cannot see images", async () => {
    const messages = await read("deepseek-v4-pro");
    expect(messages).toHaveLength(3);
    expect(messages[2]!.content).toContain("cannot see images");
  });
});

describe("hooks", () => {
  const node = (code: string): string => {
    writeFileSync(join(home.path, "hook.cjs"), code);
    return `"${process.execPath}" "${join(home.path, "hook.cjs")}"`;
  };

  it("blocks a call when a before hook fails, and passes it the call", async () => {
    const command = node(`let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const e=JSON.parse(s);console.error([e.event,e.tool,e.arguments.path,process.env.YA_FILE].join("|"));process.exit(1)})`);
    const handler = vi.fn(() => "written");
    const wrapped = withHooks({ local_write: handler, local_read: handler }, { before: [{ command, tools: ["local_write"] }], after: [] }, root);
    await expect(wrapped.local_write!({ path: "a.txt" })).rejects.toThrow(`blocked this call: before|local_write|a.txt|${file("a.txt")}`);
    expect(handler).not.toHaveBeenCalled();
    expect(await wrapped.local_read!({ path: "a.txt" })).toBe("written");
  });

  it("adds a failing after hook to the result, and undo accepts what a formatter hook wrote", async () => {
    const command = node(`const fs=require("fs");fs.writeFileSync(process.env.YA_FILE,fs.readFileSync(process.env.YA_FILE,"utf8").toUpperCase());console.log("reformatted");process.exit(2)`);
    writeFileSync(file("a.txt"), "old");
    const undoSteps: UndoStep[] = [];
    const workspace = new LocalWorkspace(root, () => true, undefined, { undoSteps });
    const wrapped = withHooks(workspace.toolHandlers, { before: [], after: [{ command, tools: ["local_write"] }] }, root, () => workspace.undoCheckpoint());
    expect(await wrapped.local_write!({ path: "a.txt", content: "new" })).toContain("a hook the user configured reported: reformatted");
    expect(text("a.txt")).toBe("NEW");
    expect(await workspace.undo(undoSteps)).toEqual(["Restored: a.txt"]);
    expect(text("a.txt")).toBe("old");
  });

  it("refuses a broken hooks file instead of ignoring it", () => {
    expect(loadHooks()).toEqual({ before: [], after: [] });
    for (const broken of ["{", "[]", '{"befor":[]}', '{"before":[{"tools":["local_write"]}]}', '{"after":[{"command":"x","tools":"local_write"}]}']) {
      writeFileSync(hooksPath(), broken);
      expect(() => loadHooks()).toThrow("Cannot use the hooks");
    }
  });
});

describe("undo", () => {
  it("takes back writes, edits, new folders and moves, newest first", async () => {
    writeFileSync(file("a.txt"), "one\r\n");
    const undoSteps: UndoStep[] = [];
    const workspace = new LocalWorkspace(root, () => true, undefined, { undoSteps });
    workspace.read({ path: "a.txt" });
    await workspace.edit({ path: "a.txt", edits: [{ old_text: "one", new_text: "two" }] });
    await workspace.write({ path: "x/y/new.txt", content: "new" });
    await workspace.move({ source: "a.txt", destination: "x/b.txt" });
    expect(await workspace.undo(undoSteps)).toHaveLength(5);
    expect(text("a.txt")).toBe("one\r\n");
    expect(existsSync(file("x"))).toBe(false);
  });

  it("keeps a file that changed since", async () => {
    const undoSteps: UndoStep[] = [];
    const workspace = new LocalWorkspace(root, () => true, undefined, { undoSteps });
    await workspace.write({ path: "a.txt", content: "ya" });
    writeFileSync(file("a.txt"), "user");
    expect(await workspace.undo(undoSteps)).toEqual([expect.stringContaining("Not undone: a.txt")]);
    expect(text("a.txt")).toBe("user");
  });

  it("undoes the last turn that changed files in ya chat, and tells the model", async () => {
    writeFileSync(file("a.txt"), "old");
    const { code, requests, stderr } = await run(["chat", "--approve"],
      [call("local_write", { path: "a.txt", content: "new" }), { content: "Done" }, { content: "Nothing to do" }, { content: "OK" }],
      ["change it", "thanks", "/undo", "/undo", "next", "/exit"]);
    expect(code).toBe(0);
    expect(text("a.txt")).toBe("old");
    expect(stderr).toContain("Restored: a.txt");
    expect(stderr).toContain("No file changes to undo.");
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain("the user undid your last file changes");
  });
});

describe("plan mode", () => {
  const names = (request: Request): string[] => request.tools!.map((tool) => tool.function.name);

  it("still lets the model ask the user a question", async () => {
    const { requests } = await run(["ask", "--plan", "plan it"], [call("ask_user", { question: "Which one?", options: ["A", "B"] }), { content: "Plan" }], ["2"]);
    expect(names(requests[0]!)).toContain("ask_user");
    expect(requests[1]!.messages.at(-1)!.content).toBe('{"answer":"B"}');
  });

  it("offers no tool that changes files or runs commands", async () => {
    const { requests } = await run(["ask", "--plan", "--exec", "plan it"], [{ content: "1. Edit a.txt" }]);
    expect(names(requests[0]!)).toEqual(["task", "local_list", "local_read", "local_search"]);
    expect(String(requests[0]!.messages[0]!.content)).toContain("Plan mode");
  });

  it("can be turned off in ya chat to carry the plan out", async () => {
    const { requests } = await run(["chat", "--plan"], [{ content: "The plan" }, { content: "Done" }], ["plan it", "/plan", "do it", "/exit"]);
    expect(names(requests[0]!)).not.toContain("local_write");
    expect(names(requests[1]!)).toContain("local_write");
    expect(JSON.stringify(requests[1]!.messages)).toContain("The plan");
  });
});

describe("JSON output and usage", () => {
  it("prints one JSON object on stdout and everything else on stderr", async () => {
    const { stdout, stderr } = await run(["ask", "--format", "json", "--approve", "write it"], [call("local_write", { path: "a.txt", content: "new" }), { content: "Done" }]);
    expect(JSON.parse(stdout)).toMatchObject({ content: "Done", usage: { prompt_tokens: 2_000 } });
    expect(stderr).toContain("a.txt");
  });

  it("shows usage after an answer, for both DeepSeek APIs", async () => {
    const { stdout, stderr } = await run(["ask", "hello"], [{ content: "Hi" }]);
    expect(stdout).not.toContain("tokens");
    expect(stderr).toContain("[Ya usage] 1,000 input tokens (25% cached), 20 output tokens");
    expect(formatUsage({ input_tokens: 100, cache_read_input_tokens: 300, output_tokens: 5 })).toBe("400 input tokens (75% cached), 5 output tokens");
    expect(formatUsage({})).toBeUndefined();
  });
});

describe("talking to the user", () => {
  const answered = async (tool: object, answer: string) =>
    JSON.parse(String((await run(["ask", "go"], [tool, { content: "Done" }], [answer, "n"])).requests[1]!.messages.at(-1)!.content));
  const write = call("local_write", { path: "a.txt", content: "new" });

  it("refuses a change with the user's own words, which the model reads", async () => {
    expect(await answered(write, "Use b.txt instead")).toMatchObject({ status: "denied", reason: "User declined this action. The user said: Use b.txt instead" });
    expect(await answered(write, "no")).toMatchObject({ status: "denied", reason: "User declined this action." });
    expect(existsSync(file("a.txt"))).toBe(false);
  });

  it("passes on the answer to a question, in the user's words or by number, and says when it was skipped", async () => {
    const question = call("ask_user", { question: "Which database?", options: ["SQLite", "Postgres"] });
    expect(await answered(question, "1")).toEqual({ answer: "SQLite" });
    expect(await answered(question, "MySQL")).toEqual({ answer: "MySQL" });
    expect(await answered(question, "")).toMatchObject({ answer: null });
    expect(await answered(call("ask_user", { question: " " }), "")).toHaveProperty("error");
  });

  it("offers no questions or notes when nobody can answer", async () => {
    const { requests } = await run(["ask", "go"], [{ content: "Done" }]);
    const names = requests[0]!.tools!.map((tool) => tool.function.name);
    expect(names).not.toContain("ask_user");
    expect(names).not.toContain("remember");
  });

  it("asks before it remembers something, also with --approve and without local tools", async () => {
    const note = call("remember", { note: "Use tabs" });
    const saved = await run(["ask", "--approve", "Always use tabs"], [note, { content: "Done" }], ["y"]);
    expect(saved.prompts[0]).toContain("Remember this for every later task?");
    expect(saved.stderr).toContain("Use tabs");
    expect(readFileSync(memoryPath(), "utf8")).toBe("- Use tabs\n");
    const { requests } = await run(["ask", "go"], [{ content: "Done" }], [], ["--web", "off", "--stream", "off"]);
    expect(requests[0]!.tools!.map((tool) => tool.function.name)).toEqual(["remember"]);
    expect(JSON.stringify(requests[0]!.messages)).toContain("- Use tabs");
  });
});

describe("slash commands in ya chat", () => {
  it("starts a skill by name, changes the model and reports unknown commands", async () => {
    const skill = join(root, ".agents", "skills", "notes");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "---\nname: notes\ndescription: Organize notes.\n---\nGroup decisions first.");
    const { code, requests, stderr } = await run(["chat"], [{ content: "Done" }, { content: "Path" }],
      ["/model", "/model pro", "/model other", "/nots", "/notes for today", "/etc/hosts is what?", "/exit"]);
    expect(code).toBe(0);
    expect(stderr).toMatch(/Model: deepseek-flash\n[\s\S]*Model: deepseek-v4-pro\n[\s\S]*model must be 'flash' or 'pro'/u);
    expect(stderr).toContain("Unknown command /nots. Skills: /notes.");
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ model: "deepseek-v4-pro" });
    expect(JSON.stringify(requests[0]!.messages)).toContain("Group decisions first.");
  });
});

describe("starting ya", () => {
  const names = (request: Request): string[] => request.tools!.map((tool) => tool.function.name);

  it("chats with file tools and commands when no command is given", async () => {
    const { code, requests, stderr } = await run([], [{ content: "Hi" }], ["hello", "/exit"], ["--web", "off", "--workspace", root]);
    expect(code).toBe(0);
    expect(names(requests[0]!)).toEqual(expect.arrayContaining(["local_edit", "local_run"]));
    expect(stderr).toContain(`Workspace: ${root} (shell commands enabled)`);
    expect((await run([], [], ["/exit"], [])).code).toBe(0);
    expect((await run(["--version"], [], ["/exit"], [])).prompts).toEqual([]);
    expect((await run([], [], undefined, [])).code).not.toBe(0);
  });

  it("adds the saved options to ask and chat, and lets the command line change them", async () => {
    writeFileSync(join(home.path, "cli-options"), "# mine\r\n--model pro\r\n\r\n--local\r\n");
    const options = ["--web", "off", "--workspace", root];
    const saved = await run(["ask", "hello"], [{ content: "Hi" }], undefined, options);
    expect(saved.requests[0]).toMatchObject({ model: "deepseek-v4-pro" });
    expect(names(saved.requests[0]!)).toContain("local_read");
    expect((await run(["ask", "hello", "--model", "flash"], [{ content: "Hi" }], undefined, options)).requests[0]).toMatchObject({ model: "deepseek-flash" });
    writeFileSync(join(home.path, "cli-options"), "model pro");
    expect(await run(["ask", "hello"], [], undefined, options)).toMatchObject({ code: 2, stderr: expect.stringContaining("must be one option") as unknown });
    expect((await run(["mcp", "list"], [], undefined, [])).code).toBe(0);
  });
});

describe("automatic approval in ya chat", () => {
  it("is turned on and off with /auto", async () => {
    const write = (content: string) => call("local_write", { path: "a.txt", content });
    const { prompts, stderr } = await run(["chat"], [write("one"), { content: "Done" }, write("two"), { content: "Done" }], ["/auto", "go", "/auto", "again", "n", "/exit"]);
    expect(text("a.txt")).toBe("one");
    expect(prompts[1]).toBe("\nauto › ");
    expect(prompts.filter((prompt) => prompt.startsWith("Apply this file change?"))).toHaveLength(1);
    expect(stderr).toMatch(/approval on: Ya changes files without asking[\s\S]*approval off/u);
  });
});

describe("background commands in ya chat", () => {
  it("go on running in the next turn and stop with the chat", async () => {
    writeFileSync(file("server.cjs"), "require('fs').writeFileSync('pid', String(process.pid)); console.log('ready'); setInterval(() => {}, 1000)");
    const { requests, stderr } = await run(["chat", "--exec", "--approve-commands"], [
      call("local_run", { command: `"${process.execPath}" server.cjs`, background: true }), { content: "Started" },
      call("local_output", { id: "bg1", wait_seconds: 0 }), { content: "Still there" },
    ], ["serve", "check it", "/exit"]);
    expect(JSON.parse(String(requests[3]!.messages.at(-1)!.content))).toMatchObject({ id: "bg1", status: "running" });
    expect(stderr).toContain("[Ya command cancelled]");
    expect(() => process.kill(Number(text("pid")), 0)).toThrow();
  }, 20_000);
});

describe("thinking", () => {
  const events = (...deltas: object[]): Response => new Response(
    [...deltas.map((delta) => ({ choices: [{ delta }] })), { choices: [{ delta: {}, finish_reason: "stop" }] }].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } });
  const ask = async (...flags: string[]) => {
    const [stdout, stderr] = [new Capture(true), new Capture(true)];
    const io: CliIo = { stdin: Object.assign(new PassThrough(), { isTTY: true }), stdout, stderr, prompt: async () => "" };
    const fetcher: FetchLike = async () => events({ reasoning_content: "First, " }, { reasoning_content: "look.\x1b[2J" }, { content: "Answer" });
    expect(await main(["ask", "why?", "--thinking", "on", "--no-feedback", ...flags], {
      io, runtime: { loadApiKey: () => "key", loadAccountCredential: () => undefined, createClient: () => new DeepSeekClient("key", fetcher) },
    })).toBe(0);
    return { stdout: stdout.output, stderr: stderr.output };
  };

  it("is shown on stderr before the answer, without terminal controls, unless hidden", async () => {
    for (const flags of [["--web", "off"], ["--web", "auto"]]) {
      const { stdout, stderr } = await ask(...flags);
      expect(stderr).toMatch(/\[Ya thinking\]\nFirst, look\./u);
      expect(stderr).not.toContain("\x1b[2J");
      expect(stdout).toContain("Answer");
      expect(stdout).not.toContain("First");
    }
    expect((await ask("--hide-thinking")).stderr).not.toContain("First");
  });
});

describe("long conversations", () => {
  it("start from a summary after /compact", async () => {
    const { requests, stderr } = await run(["chat"], [{ content: "One" }, { content: "Notes" }, { content: "Two" }, { content: "Three" }], ["/compact", "first", "/compact", "second", "third", "/exit"]);
    expect(stderr).toContain("no conversation to summarize");
    expect(requests).toHaveLength(4);
    const turns = (request: Request) => request.messages.filter(({ role }) => role !== "system").map(({ content }) => String(content).split("\n").at(-1));
    expect(turns(requests[2]!)).toEqual(["Notes", "second"]);
    expect(turns(requests[3]!)).toEqual(["Notes", "second", "Two", "third"]);
  });

  it("go on from a summary in ya chat", async () => {
    const long = (letter: string) => letter.repeat(800_000);
    const { code, requests } = await run(["chat"], [{ content: "One" }, { content: "Notes" }, { content: "Two" }, { content: "Three" }], [long("a"), long("b"), "next", "/exit"]);
    expect(code).toBe(0);
    expect(requests).toHaveLength(4);
    expect(JSON.stringify(requests[2]!.messages)).not.toContain("aaaa");
    const last = requests[3]!.messages.filter(({ role }) => role !== "system").map(({ content }) => String(content).slice(-5));
    expect(last).toEqual(["Notes", "bbbbb", "Two", "next"].map((text) => text.slice(-5)));
  });
});

describe("terminal bell", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const write = call("local_write", { path: "a.txt", content: "new" });

  it("rings before an approval and at the end, but not in a quick exchange", async () => {
    expect((await run(["ask", "go"], [write, { content: "Done" }], ["y", "n"])).stderr).not.toContain("\x07");
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now += 10_000);
    const { stderr } = await run(["ask", "go", "--no-feedback"], [write, { content: "Done" }], ["y"]);
    expect(stderr.split("\x07")).toHaveLength(3);
    expect((await run(["ask", "go"], [{ content: "Done" }])).stderr).not.toContain("\x07");
  });
});
