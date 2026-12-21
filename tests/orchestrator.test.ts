import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelConfig } from "../src/config";
import { LocalWorkspace } from "../src/local";
import * as memory from "../src/memory";
import {
  messagesForTask,
  singleAgent,
  toaAgent,
  type AgentClient,
} from "../src/orchestrator";
import { DeepSeekClient, type FetchLike, type ModelReply } from "../src/deepseek";
import { search, WEB_SEARCH_TOOL } from "../src/web";
import type { ChatMessage, ToaProgress, ToolDefinition, ToolHandler, UserImageContentPart } from "../src/types";
import { tempHome, type TempHome } from "./helpers";

function reply(content: string): ModelReply {
  return { content, toolCalls: [], usage: {}, assistantMessage: { role: "assistant", content } };
}

function workerReports(messages: ChatMessage[]): unknown {
  const reference = messages.find((message) => message.role === "user" && String(message.content).startsWith("Worker reports:\n"));
  expect(reference).toBeDefined();
  return JSON.parse(String(reference!.content).slice("Worker reports:\n".length));
}

const image: UserImageContentPart = {
  type: "image_url",
  image_url: { url: "https://example.com/chart.png", detail: "high" },
};

class FakeClient implements AgentClient {
  streamed = false;
  calls: Array<{ messages: ChatMessage[]; tools?: ToolDefinition[]; handlers?: Record<string, ToolHandler> }> = [];

  async completeStream(
    _messages: ChatMessage[],
    _config: ModelConfig,
    _maxTokens: number,
    onContent: (content: string) => void,
  ): Promise<ModelReply> {
    onContent("answer");
    this.streamed = true;
    return reply("answer");
  }

  async runWithTools(
    messages: ChatMessage[],
    _config: ModelConfig,
    _maxTokens: number,
    tools?: ToolDefinition[],
    handlers?: Record<string, ToolHandler>,
  ): Promise<ModelReply> {
    this.calls.push({ messages, tools, handlers });
    return reply("answer");
  }
}

/** Auto mode streams through the tool loop: send that call (the one with onContent) to the stubbed completeStream draft. */
function routeStreamingDraft(client: FakeClient): void {
  const later = client.runWithTools.bind(client);
  client.runWithTools = async (messages, config, maxTokens, tools, handlers, maxRounds, signal, budget, onContent) => onContent
    ? client.completeStream(messages, config, maxTokens, (text) => onContent(text, 0))
    : later(messages, config, maxTokens, tools, handlers, maxRounds, signal, budget);
}

describe("agent orchestration", () => {
  let home: TempHome;
  beforeEach(() => { home = tempHome(); });
  afterEach(() => home.cleanup());

  function installNotesSkill(): void {
    const directory = join(home.path, "skills", "notes");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "SKILL.md"), "---\nname: notes\ndescription: Organize meeting notes.\n---\nGroup decisions by owner.");
  }

  it("offers skill metadata to a named bot and delivers the buffered answer to streaming callers", async () => {
    installNotesSkill();
    const client = new FakeClient();
    const visible: string[] = [];
    await singleAgent(client, "Summarize the meeting", new ModelConfig(), "off", (chunk) => visible.push(chunk),
      undefined, undefined, [], { botProfile: { name: "Secretary", instructions: "" }, history: [] });
    const { tools, handlers, messages } = client.calls[0]!;
    expect(visible).toEqual(["answer"]);
    expect(tools?.map((tool) => tool.function.name)).toEqual(["load_skill"]);
    expect(messages.find((m) => String(m.content).includes("Organize meeting notes."))?.role).toBe("user");
    expect(messages.at(-1)?.content).toBe("Summarize the meeting");
    expect(JSON.stringify(messages)).not.toContain("Group decisions by owner.");
    expect(JSON.parse(await handlers!.load_skill!({ name: "notes" })).instructions).toBe("Group decisions by owner.");
    expect(() => handlers!.load_skill!({ name: "../notes" })).toThrow(/catalog/u);
  });

  it("loads an explicitly named skill for a tool-free streaming task and preserves the image request", async () => {
    installNotesSkill();
    const client = new FakeClient();
    client.completeStream = async (messages, _config, _tokens, emit) => {
      expect(messages.at(-2)).toMatchObject({ role: "user", content: expect.stringContaining("Group decisions by owner.") });
      expect(messages.at(-1)?.content).toEqual([{ type: "text", text: "$notes Summarize this" }, image]);
      emit("summary");
      return reply("summary");
    };
    const emit = vi.fn();
    await singleAgent(client, "$notes Summarize this", new ModelConfig(), "off", emit, undefined, undefined, [image]);
    expect(emit).toHaveBeenCalledWith("summary");
    expect(client.calls).toHaveLength(0);
  });

  it("only offers personal skills to the ToA coordinator", async () => {
    installNotesSkill();
    const client = new FakeClient();
    await toaAgent(client, "Summarize the meeting", new ModelConfig(), 2, undefined, [], [], undefined, { webMode: "off" });
    expect(client.calls.map(({ tools }) => tools?.map((tool) => tool.function.name))).toEqual([undefined, undefined, ["load_skill"]]);
    expect(JSON.stringify(client.calls.slice(0, 2))).not.toContain("Organize meeting notes.");
  });

  it("exposes external tools only during root synthesis in Tree of Agents", async () => {
    const client = new FakeClient();
    const mcp = {
      tools: [{ ...WEB_SEARCH_TOOL, function: { ...WEB_SEARCH_TOOL.function, name: "mcp__notes__lookup" } }],
      handlers: { mcp__notes__lookup: () => "answer" },
    };
    await toaAgent(client, "Gather evidence", new ModelConfig(), 2, undefined, [], [], undefined, { webMode: "off", mcp });
    expect(client.calls.map(({ tools }) => tools?.map((tool) => tool.function.name))).toEqual([undefined, undefined, ["mcp__notes__lookup"]]);
    expect(client.calls[2]!.handlers?.mcp__notes__lookup).toBe(mcp.handlers.mcp__notes__lookup);
  });

  it.each(["Explain recursion", "请解释递归"])("offers web tools in auto mode for %s and streams the tool loop", async (task) => {
    const client = new FakeClient();
    const output: string[] = [];
    client.runWithTools = async (messages, _config, _maxTokens, tools, handlers, _rounds, _signal, _budget, onContent) => {
      client.calls.push({ messages, tools, handlers });
      onContent?.("Let me check.", 0);
      onContent?.("Recursion is", 1);
      onContent?.(" self-reference.", 1);
      return reply("Recursion is self-reference.");
    };
    const result = await singleAgent(client, task, new ModelConfig(), "auto", (text) => output.push(text));
    expect(client.calls[0]!.tools?.map((tool) => tool.function.name)).toEqual(["web_search", "web_fetch"]);
    expect(String(client.calls[0]!.messages[0]!.content)).not.toContain("Call web_search at least once");
    expect(output.join("")).toBe("Let me check.\n\nRecursion is self-reference.");
    expect(result.content).toBe("Recursion is self-reference.");
  });

  it("streams a simple single-agent answer", async () => {
    const client = new FakeClient();
    const output: string[] = [];
    routeStreamingDraft(client);
    const result = await singleAgent(client, "Explain recursion", new ModelConfig(), "auto", (content) => output.push(content));
    expect(result.content).toBe("answer");
    expect(output).toEqual(["answer"]);
    expect(client.streamed).toBe(true);
  });

  it.each([false, true])("honors Web Off when a single-agent draft flags an evidence gap (streaming=%s)", async (streaming) => {
    const client = new FakeClient();
    const visible: string[] = [];
    const draft = "Need more evidence.[ICM_GAP]";
    client.completeStream = async (_messages, _config, _maxTokens, onContent) => {
      onContent(draft);
      return reply(draft);
    };
    const run = client.runWithTools.bind(client);
    client.runWithTools = async (...args) => {
      await run(...args);
      return reply(draft);
    };

    const result = await singleAgent(
      client, "Explain recursion", new ModelConfig(), "off",
      streaming ? (chunk) => visible.push(chunk) : undefined,
    );

    expect(result.content).toBe("Need more evidence.");
    expect(result.usage.icm_follow_up).toBeUndefined();
    expect(client.calls).toHaveLength(streaming ? 0 : 1);
    if (streaming) expect(visible.join("")).toBe(result.content);
    else expect(client.calls[0]?.tools).toBeUndefined();
  });

  it.each(Array.from({ length: "[ICM_GAP]".length + 1 }, (_, index) => index))(
    "filters an ICM marker split at offset %i and emits one supplement", async (offset) => {
      const client = new FakeClient();
      const output: string[] = [];
      const marker = "[ICM_GAP]";
      client.completeStream = async (_messages, _config, _maxTokens, onContent) => {
        onContent(`Draft ${marker.slice(0, offset)}`);
        expect(output.join("")).toBe("Draft ");
        onContent(`${marker.slice(offset)} tail`);
        return { ...reply(`Draft ${marker} tail`), usage: { output_tokens: 5 } };
      };
      client.runWithTools = async (messages, _config, maxTokens, tools, handlers) => {
        client.calls.push({ messages, tools, handlers });
        expect(maxTokens).toBeLessThanOrEqual(1_024);
        return { ...reply("Supplement"), usage: { output_tokens: 3 } };
      };
      routeStreamingDraft(client);
      const result = await singleAgent(client, "Explain recursion", new ModelConfig(), "auto", (text) => output.push(text));
      expect(result.content).toBe("Draft  tail\n\nEvidence supplement:\nSupplement");
      expect(output.join("")).toBe(result.content);
      expect(client.calls).toHaveLength(1);
      expect(client.calls[0]!.tools?.map((tool) => tool.function.name)).toContain("web_search");
      expect(result.usage).toMatchObject({ output_tokens: 8, icm_follow_up: { output_tokens: 3 } });
    },
  );

  it("emits ordinary chunks immediately", async () => {
    const client = new FakeClient();
    const output: string[] = [];
    client.completeStream = async (_messages, _config, _maxTokens, onContent) => {
      onContent("Hello ");
      expect(output).toEqual(["Hello "]);
      onContent("world");
      expect(output).toEqual(["Hello ", "world"]);
      return reply("Hello world");
    };
    const result = await singleAgent(client, "Explain recursion", new ModelConfig(), "off", (text) => output.push(text));
    expect(result.content).toBe("Hello world");
    expect(client.calls).toEqual([]);
  });

  it("flushes an incomplete marker prefix as ordinary text at normal completion", async () => {
    const client = new FakeClient();
    const output: string[] = [];
    client.completeStream = async (_messages, _config, _maxTokens, onContent) => {
      onContent("Use [ICM_");
      return reply("Use [ICM_");
    };
    const result = await singleAgent(client, "Explain recursion", new ModelConfig(), "off", (text) => output.push(text));
    expect(output.join("")).toBe("Use [ICM_");
    expect(result.content).toBe("Use [ICM_");
    expect(client.calls).toEqual([]);
  });

  it.each([
    ["One [icm_gap] two [ICM_GAP] end", "One  two  end"],
    ["Before [ICM_[ICM_GAP]GAP] after", "Before  after"],
    [`Start ${"[ICM_".repeat(10)}[ICM_GAP]${"GAP]".repeat(10)} end`, "Start  end"],
  ])("removes markers from draft %s and the supplement", async (draft, clean) => {
    for (let offset = 0; offset <= draft.length; offset += 1) {
      const client = new FakeClient();
      const output: string[] = [];
      client.completeStream = async (_messages, _config, _maxTokens, onContent) => {
        onContent(draft.slice(0, offset));
        onContent(draft.slice(offset));
        return reply(draft);
      };
      client.runWithTools = async (messages) => { client.calls.push({ messages }); return reply("Supplement [ICM_GAP]"); };
      routeStreamingDraft(client);
      const result = await singleAgent(client, "Explain recursion", new ModelConfig(), "auto", (text) => output.push(text));
      expect(result.content).toBe(`${clean}\n\nEvidence supplement:\nSupplement `);
      expect(output.join(""), `split offset ${offset}`).toBe(result.content);
      expect(client.calls).toHaveLength(1);
    }
  });

  it("defers pathological nested prefixes and catches up from the final reply", async () => {
    const client = new FakeClient();
    const output: string[] = [];
    const prefix = "[ICM_".repeat(10);
    const tail = `[ICM_GAP]${"GAP]".repeat(10)} end`;
    client.completeStream = async (_messages, _config, _maxTokens, onContent) => {
      onContent("Start ");
      onContent(prefix);
      onContent(tail);
      expect(output.join("")).toBe("Start ");
      return reply(`Start ${prefix}${tail}`);
    };
    routeStreamingDraft(client);
    const result = await singleAgent(client, "Explain recursion", new ModelConfig(), "auto", (text) => output.push(text));
    expect(result.content).toBe("Start  end\n\nEvidence supplement:\nanswer");
    expect(output.join("")).toBe(result.content);
    expect(client.calls).toHaveLength(1);
  });

  it("propagates stream failures without starting a supplement or leaking a pending marker prefix", async () => {
    const client = new FakeClient();
    const output: string[] = [];
    const failure = new Error("Stream failed");
    client.completeStream = async (_messages, _config, _maxTokens, onContent) => { onContent("Partial [ICM_"); throw failure; };
    await expect(singleAgent(client, "Explain recursion", new ModelConfig(), "off", (text) => output.push(text))).rejects.toBe(failure);
    expect(output.join("")).toBe("Partial ");
    expect(client.calls).toEqual([]);
  });

  it("injects only task-relevant approved memory", { timeout: 30_000 }, () => {
    const matching = memory.setStatus(memory.createCandidate("Use PostgreSQL indexes", "evidence").id, "approved");
    const unrelated = memory.setStatus(memory.createCandidate("Use dark terminal themes", "evidence").id, "approved");
    const messages = messagesForTask("Explain PostgreSQL indexes");
    expect(messages[0]!.content).toContain(matching.text);
    expect(messages[0]!.content).not.toContain(unrelated.text);
    const bot = { botProfile: { name: "Reviewer", instructions: "" },
      history: [{ role: "user" as const, content: "Explain PostgreSQL indexes" }, { role: "user" as const, content: "继续" }] };
    const followUp = messagesForTask("Go on.", "", false, [], bot);
    expect(followUp[0]!.content).toContain(matching.text);
    expect(followUp.at(-1)).toEqual({ role: "user", content: "Go on." });
    expect(messagesForTask("Choose terminal themes", "", false, [], bot)[0]!.content).not.toContain(matching.text);
    expect(messagesForTask("继续", "", false, [], { ...bot, memoryQuery: "Choose terminal themes" })[0]!.content).toContain(unrelated.text);
  });

  it("uses the bot profile for identity and keeps editable instructions in the user role", async () => {
    const botProfile = { name: "Patch reviewer", instructions: "Use short paragraphs." };
    const client = new FakeClient();
    await toaAgent(client, "Compare changes", new ModelConfig(), 1, () => "[]", [], { botProfile, history: [] });
    expect(client.calls).toHaveLength(2);
    for (const { messages } of client.calls) {
      expect(messages[0]?.content).toContain("as your display name");
      expect(messages[0]?.content).not.toContain("You are Ya");
      expect(messages[0]?.content).not.toContain(botProfile.instructions);
      expect(messages[1]).toEqual({ role: "user", content: `Bot profile: ${JSON.stringify(botProfile)}` });
    }
    expect(messagesForTask("Hello")[0]?.content).toContain("You are Ya");
  });

  it("builds a multimodal user message without placing images in system messages", () => {
    const messages = messagesForTask("Explain the chart", "", false, [image]);
    expect(messages[0]!.role).toBe("system");
    expect(messages[0]!.content).toBeTypeOf("string");
    expect(messages[1]).toEqual({
      role: "user",
      content: [{ type: "text", text: "Explain the chart" }, image],
    });
  });

  it("rejects image content unless the configured model supports vision", async () => {
    await expect(singleAgent(
      new FakeClient(),
      "Explain the chart",
      new ModelConfig({ model: "deepseek-v4-pro" }),
      "off",
      undefined,
      undefined,
      undefined,
      [image],
    )).rejects.toThrow(/deepseek-flash/u);
  });

  it("buffers local mode and combines local and web tools", async () => {
    const root = join(home.path, "workspace");
    mkdirSync(root);
    const workspace = new LocalWorkspace(root, () => false);
    const client = new FakeClient();
    const result = await singleAgent(client, "latest weather in notes", new ModelConfig(), "on", () => undefined, workspace);
    expect(result.content).toBe("answer");
    expect(client.streamed).toBe(false);
    const names = new Set(client.calls[0]!.tools?.map((tool) => tool.function.name));
    expect(names).toContain("web_search");
    expect(names).toContain("web_fetch");
    expect(names).toContain("local_read");
    expect(names).toContain("local_edit");
    expect(client.calls[0]!.messages[0]!.content).toContain("prefer local_edit");
    expect(client.calls[0]!.messages[0]!.content).toContain("Local workspace tools are available");
  });

  it("adds workspace AGENTS.md at user level just before the task", async () => {
    const root = join(home.path, "workspace");
    mkdirSync(root);
    writeFileSync(join(root, "AGENTS.md"), "Run npm test before finishing.");
    const client = new FakeClient();
    await singleAgent(client, "Fix the bug", new ModelConfig(), "off", () => undefined, new LocalWorkspace(root, () => false));
    const messages = client.calls[0]!.messages;
    expect(messages.at(-1)).toEqual({ role: "user", content: "Fix the bug" });
    expect(messages.at(-2)!.role).toBe("user");
    expect(messages.at(-2)!.content).toContain("--- AGENTS.md ---\nRun npm test before finishing.");
    expect(messages[0]!.content).not.toContain("Run npm test");
  });

  it("uses an injected web-search adapter", async () => {
    const client = new FakeClient();
    const webSearch: ToolHandler = async () => "[]";
    await singleAgent(client, "latest news", new ModelConfig(), "on", undefined, undefined, webSearch);
    expect(client.calls[0]!.handlers?.web_search).toBe(webSearch);
  });

  it("performs at most one ICM evidence supplement", async () => {
    const client = new FakeClient();
    client.runWithTools = async (messages) => {
      client.calls.push({ messages });
      return reply(client.calls.length === 1 ? "Draft [icm_gap]" : "Source-backed supplement");
    };
    const result = await singleAgent(client, "Research a topic", new ModelConfig(), "on");
    expect(result.content).toBe("Draft \n\nEvidence supplement:\nSource-backed supplement");
    expect(result.usage).toHaveProperty("icm_follow_up");
    expect(client.calls).toHaveLength(2);
  });

  it.each(["buffered", "web", "toa", "local", "command", "stream"])("removes every ICM marker from %s results without extra follow-ups", async (mode) => {
    const client = new FakeClient();
    const draft = "Draft [ICM_GAP] and [icm_gap] and [IcM_GaP].";
    const supplement = "Evidence [icm_gap] and [ICM_GAP].";
    client.runWithTools = async (messages) => {
      client.calls.push({ messages });
      const system = String(messages[0]?.content);
      if (system.includes("strongest available evidence")) return reply("worker packet");
      return reply(system.includes("prior draft identifies") ? supplement : draft);
    };
    client.completeStream = async (_messages, _config, _maxTokens, onContent) => {
      for (const part of [draft.slice(0, 10), draft.slice(10, 22), draft.slice(22)]) onContent(part);
      return reply(draft);
    };
    const workspace = mode === "local" || mode === "command"
      ? new LocalWorkspace(home.path, () => true, undefined, { commandsEnabled: mode === "command" }) : undefined;
    const chunks: string[] = [];
    if (mode === "stream") routeStreamingDraft(client);
    const result = mode === "toa" ? await toaAgent(client, "Explain this", new ModelConfig(), 1, () => "[]")
      : await singleAgent(client, "Explain this", new ModelConfig(), mode === "web" ? "on" : "auto",
        mode === "stream" ? (chunk) => chunks.push(chunk) : undefined, workspace, () => "[]");
    expect(result.content).not.toMatch(/\[icm_gap\]/iu);
    expect(result.content).toContain("Draft  and  and .");
    expect(client.calls).toHaveLength(mode === "toa" ? 3 : mode === "command" || mode === "stream" ? 1 : 2);
    if (mode === "command") expect(result.content).not.toContain("Evidence supplement:");
    else expect(result.content).toContain("Evidence supplement:\nEvidence  and .");
    if (mode === "stream") expect(chunks.join("")).toBe(result.content);
  });

  it("forks one memory snapshot and passes generated reports and drafts at user level", async () => {
    const client = new FakeClient();
    const card: memory.MemoryCard = { id: "1", text: "shared approved memory", kind: "preference",
      evidence: "user feedback", status: "approved", createdAt: "2026-01-01", version: 1 };
    const recall = vi.spyOn(memory, "selectRelevantCardsAsync").mockResolvedValueOnce([{ card, score: null }]).mockResolvedValue([]);
    client.runWithTools = async (messages) => {
      client.calls.push({ messages });
      const system = String(messages[0]?.content ?? "");
      if (system.includes("strongest available evidence")) return reply("evidence packet");
      if (system.includes("skeptical reviewer")) return reply("risk packet");
      if (system.includes("root coordinator")) {
        expect(system).not.toContain("evidence packet");
        expect(system).not.toContain("risk packet");
        expect(workerReports(messages)).toEqual([
          { role: "evidence", status: "completed", content: "evidence packet" },
          { role: "risk", status: "completed", content: "risk packet" },
        ]);
        return reply("draft text[ICM_GAP]");
      }
      expect(system).not.toContain("draft text");
      expect(messages.at(-2)).toEqual({ role: "user", content: "Prior draft:\ndraft text[ICM_GAP]" });
      return reply("supplement");
    };
    try {
      const progress: ToaProgress[] = [];
      const result = await toaAgent(client, "Compare options", new ModelConfig(), 2, undefined, [], [], undefined,
        { onProgress: (event) => progress.push(event) });
      expect(result).toMatchObject({ content: "draft text\n\nEvidence supplement:\nsupplement", mode: "toa", partial: false, usage: { worker_count: 2 } });
      expect(recall).toHaveBeenCalledTimes(1);
      expect(client.calls).toHaveLength(4);
      for (const call of client.calls) expect(call.messages[0]?.content).toContain("shared approved memory");
      expect(progress.at(-1)).toEqual({ phase: "follow_up", workers: result.workers });
      const next = new FakeClient();
      await toaAgent(next, "Compare options", new ModelConfig(), 2);
      expect(recall).toHaveBeenCalledTimes(2);
      for (const call of next.calls) expect(call.messages[0]?.content).not.toContain("Approved relevant memory");
    } finally { recall.mockRestore(); }
  });

  it.each(["evidence", "risk"] as const)("keeps role order when %s finishes first", async (first) => {
    const client = new FakeClient();
    const started: string[] = [];
    const finish: Record<string, (value: ModelReply) => void> = {};
    client.runWithTools = async (messages) => {
      const system = String(messages[0]?.content);
      const role = system.includes("strongest available evidence") ? "evidence"
        : system.includes("skeptical reviewer") ? "risk" : undefined;
      if (role) {
        started.push(role);
        return new Promise<ModelReply>((resolve) => { finish[role] = resolve; });
      }
      expect(workerReports(messages)).toEqual([
        { role: "evidence", status: "completed", content: "evidence packet" },
        { role: "risk", status: "completed", content: "risk packet" },
      ]);
      return reply("synthesis");
    };
    const progress: ToaProgress[] = [];
    const running = toaAgent(client, "Compare options", new ModelConfig(), 2, undefined, [], [], undefined,
      { onProgress: (event) => progress.push(event) });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(started).toEqual(["evidence", "risk"]);
    finish[first]!(reply(`${first} packet`));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const second = first === "evidence" ? "risk" : "evidence";
    expect(progress.map(({ phase }) => phase)).toEqual(["workers", "workers"]);
    expect(progress[1]!.workers.find(({ role }) => role === first)?.status).toBe("completed");
    expect(progress[1]!.workers.find(({ role }) => role === second)?.status).toBe("running");
    finish[second]!(reply(`${second} packet`));
    expect(await running).toMatchObject({ content: "synthesis", partial: false });
    expect(progress[0]!.workers.map(({ status }) => status)).toEqual(["running", "running"]);
    expect(progress.at(-1)).toEqual({ phase: "synthesis", workers: [
      { role: "evidence", status: "completed" }, { role: "risk", status: "completed" },
    ] });
  });

  it("synthesizes a single evidence worker", async () => {
    const client = new FakeClient();
    client.runWithTools = async (messages) => {
      if (String(messages[0]?.content).includes("strongest available evidence")) return reply("evidence packet");
      expect(workerReports(messages)).toEqual([{ role: "evidence", status: "completed", content: "evidence packet" }]);
      return reply("synthesis");
    };
    expect(await toaAgent(client, "Compare options", new ModelConfig(), 1))
      .toMatchObject({ content: "synthesis", partial: false, usage: { worker_count: 1 } });
  });

  it("propagates vision input to each ToA worker and root synthesis", async () => {
    const client = new FakeClient();
    await toaAgent(
      client,
      "Explain the chart",
      new ModelConfig({ model: "deepseek-flash" }),
      2,
      async () => "[]",
      [image],
    );
    expect(client.calls).toHaveLength(3);
    for (const call of client.calls) {
      expect(call.messages.at(-1)!.content).toEqual([{ type: "text", text: "Explain the chart" }, image]);
    }
  });

  it("marks an interrupted JSON worker as failed and excludes its partial answer", async () => {
    const fetcher = vi.fn<FetchLike>(async (_input, init) => {
      const messages = JSON.parse(String(init?.body)).messages as ChatMessage[];
      const system = String(messages[0]?.content);
      if (system.includes("strongest available evidence")) {
        return Response.json({ choices: [{ finish_reason: "aborted", message: { role: "assistant", content: "partial worker answer" } }] });
      }
      if (system.includes("skeptical reviewer")) {
        return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "risk packet" } }] });
      }
      expect(workerReports(messages)).toEqual(expect.arrayContaining([
        { role: "evidence", status: "failed" }, { role: "risk", status: "completed", content: "risk packet" },
      ]));
      expect(JSON.stringify(messages)).not.toContain("partial worker answer");
      return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "partial synthesis" } }] });
    });
    const result = await toaAgent(new DeepSeekClient("test-key", fetcher), "Compare options", new ModelConfig(), 2);
    expect(result.partial).toBe(true);
    expect(result.workers).toContainEqual({ role: "evidence", status: "failed" });
    expect(result.content).toBe("partial synthesis");
  });

  it.each(["evidence", "risk"] as const)("identifies the failed %s worker without forwarding its error", async (failed) => {
    const client = new FakeClient();
    client.runWithTools = async (messages) => {
      const system = String(messages[0]?.content);
      const role = system.includes("strongest available evidence") ? "evidence"
        : system.includes("skeptical reviewer") ? "risk" : undefined;
      if (role === failed) throw new Error("private provider error");
      if (role) return reply(`${role} packet`);
      const remaining = failed === "evidence" ? "risk" : "evidence";
      expect(workerReports(messages)).toEqual(expect.arrayContaining([
        { role: failed, status: "failed" }, { role: remaining, status: "completed", content: `${remaining} packet` },
      ]));
      expect(JSON.stringify(messages)).not.toContain("private provider error");
      return reply("partial synthesis");
    };
    const result = await toaAgent(client, "Compare options", new ModelConfig(), 2);
    expect(result.partial).toBe(true);
    expect(result.content).toBe("partial synthesis");
    expect(result.workers).toContainEqual({ role: failed, status: "failed" });
  });

  it.each(["evidence", "risk"] as const)("identifies the timed-out %s worker in the coordinator's report", async (timedOut) => {
    vi.useFakeTimers();
    try {
      const client = new FakeClient();
      client.runWithTools = async (messages) => {
        const system = String(messages[0]?.content);
        const role = system.includes("strongest available evidence") ? "evidence"
          : system.includes("skeptical reviewer") ? "risk" : undefined;
        if (role === timedOut) return new Promise<ModelReply>(() => undefined);
        if (role) return reply(`${role} packet`);
        const remaining = timedOut === "evidence" ? "risk" : "evidence";
        expect(workerReports(messages)).toEqual(expect.arrayContaining([
          { role: timedOut, status: "timed_out" }, { role: remaining, status: "completed", content: `${remaining} packet` },
        ]));
        return reply("partial synthesis");
      };
      const running = toaAgent(client, "Compare options", new ModelConfig({ toaTimeout: 30 }), 2);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await running).toMatchObject({ content: "partial synthesis", partial: true,
        workers: expect.arrayContaining([{ role: timedOut, status: "timed_out" }]) });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects more than two ToA workers", async () => {
    await expect(toaAgent(new FakeClient(), "task", new ModelConfig(), 3)).rejects.toThrow(/1 or 2/u);
  });

  it("uses the full Web Off budget for workers and synthesis when both reports are empty", async () => {
    const client = new FakeClient();
    const allocations: number[] = [];
    client.runWithTools = async (messages, _config, maxTokens, tools, handlers) => {
      allocations.push(maxTokens);
      expect(tools).toBeUndefined();
      expect(handlers?.web_search).toBeUndefined();
      const system = String(messages[0]?.content);
      if (system.includes("strongest available evidence")) return reply("   ");
      if (system.includes("skeptical reviewer")) return reply("[ICM_GAP]");
      expect(workerReports(messages)).toEqual([
        { role: "evidence", status: "failed" }, { role: "risk", status: "failed" },
      ]);
      return reply("Limited answer[ICM_GAP]");
    };
    const result = await toaAgent(client, "Compare options", new ModelConfig({ toaTokenBudget: 1_000 }), 2,
      undefined, [], [], undefined, { webMode: "off" });
    expect(allocations).toEqual([333, 333, 334]);
    expect(result).toMatchObject({ content: "Limited answer", partial: true });
    expect(result.usage.icm_follow_up).toBeUndefined();
  });

  it.each(["fetch", "search"])("aborts an in-flight worker %s on timeout and issues no later requests", async (pending) => {
    vi.useFakeTimers();
    try {
      const workerSignals: AbortSignal[] = [];
      const searchSignals: AbortSignal[] = [];
      const fetcher = vi.fn<FetchLike>(async (_url, init) => {
        const system = String(JSON.parse(String(init?.body)).messages[0]?.content);
        if (system.includes("strongest available evidence")) {
          const signal = init!.signal!;
          workerSignals.push(signal);
          if (pending === "fetch") return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
          return Response.json({ usage: { completion_tokens: 7 }, choices: [{ message: { content: "", tool_calls: [
            { id: "search", type: "function", function: { name: "web_search", arguments: '{"query":"evidence"}' } },
          ] } }] });
        }
        return Response.json({ usage: { completion_tokens: 11 }, choices: [{ message: { content: "partial synthesis" } }] });
      });
      const searchFetcher = vi.fn<FetchLike>(async (_url, init) => new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        searchSignals.push(signal);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
      const webSearch: ToolHandler = (args, signal) => search(args, searchFetcher, undefined, signal);
      const running = toaAgent(new DeepSeekClient("key", fetcher), "Compare options", new ModelConfig({ toaTimeout: 30 }), 1, webSearch);
      await vi.advanceTimersByTimeAsync(0);
      expect(workerSignals).toHaveLength(1);
      if (pending === "search") expect(searchSignals).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await running).toMatchObject({ content: "partial synthesis", partial: true,
        usage: { completion_tokens: pending === "search" ? 18 : 11 } });
      expect(workerSignals[0]?.aborted).toBe(true);
      if (pending === "search") expect(searchSignals[0]?.aborted).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(searchFetcher).toHaveBeenCalledTimes(pending === "search" ? 1 : 0);
    } finally { vi.useRealTimers(); }
  });

  it("cancels all ToA workers with the task without starting synthesis", async () => {
    const cancellation = new AbortController();
    const signals: AbortSignal[] = [];
    const fetcher = vi.fn<FetchLike>(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init!.signal!;
      signals.push(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const client = new DeepSeekClient("key", fetcher, undefined, cancellation.signal);
    const onProgress = vi.fn();
    const running = toaAgent(client, "Compare options", new ModelConfig(), 2, undefined, [], [], cancellation.signal, { onProgress });
    const rejected = expect(running).rejects.toThrow("Stop task");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(signals).toHaveLength(2);
    cancellation.abort(new Error("Stop task"));
    await rejected;
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  it("cancels pending memory recall before dispatching workers", async () => {
    writeFileSync(join(home.path, "memory.json"), "[]");
    const client = new FakeClient();
    const stop = new AbortController();
    const onProgress = vi.fn();
    const running = toaAgent(client, "Compare options", new ModelConfig(), 2, undefined, [], [], stop.signal, { onProgress });
    stop.abort(new Error("Stopped during recall"));
    await expect(running).rejects.toThrow("Stopped during recall");
    expect(client.calls).toEqual([]);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("aborts a pending sibling when the progress consumer fails", async () => {
    let pendingSignal: AbortSignal | undefined;
    const fetcher = vi.fn<FetchLike>(async (_input, init) => {
      const system = JSON.parse(String(init!.body)).messages[0].content;
      if (system.includes("strongest available evidence")) {
        return Response.json({ choices: [{ message: { content: "evidence" } }] });
      }
      const signal = init!.signal!;
      pendingSignal = signal;
      return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    const client = new DeepSeekClient("key", fetcher);
    await expect(toaAgent(client, "task", new ModelConfig(), 2, undefined, [], [], undefined, {
      onProgress: ({ workers }) => { if (workers.some(({ status }) => status === "completed")) throw new Error("listener failed"); },
    })).rejects.toThrow("listener failed");
    expect(pendingSignal?.aborted).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    { workers: 1, budget: 1_000, account: false },
    { workers: 2, budget: 1_000, account: true },
    { workers: 2, budget: 8_000, account: false },
    { workers: 1, budget: 8_000, account: true },
    { workers: 1, budget: 16_000, account: false },
    { workers: 2, budget: 16_000, account: true },
  ])("bounds every ToA round and totals provider usage: %j", async ({ workers, budget, account }) => {
    const requests: Array<{ role: string; tokens: number; limit: number }> = [];
    const fetcher: FetchLike = async (_url, init) => {
      const payload = JSON.parse(String(init?.body));
      const system = account ? payload.system.map((part: { text: string }) => part.text).join("\n") : payload.messages[0].content;
      const role = system.includes("prior draft identifies") ? "icm" : system.includes("root coordinator") ? "root"
        : system.includes("skeptical reviewer") ? "risk" : "evidence";
      if (role === "root") {
        const inputs = payload.messages.filter((message: ChatMessage) => message.role === "user")
          .flatMap((message: ChatMessage) => Array.isArray(message.content) ? message.content.flatMap((part) => part.type === "text" ? [part.text] : []) : [message.content]);
        const reports = inputs.find((value: unknown) => typeof value === "string" && value.startsWith("Worker reports:\n"));
        const packets = JSON.parse(reports.slice("Worker reports:\n".length));
        expect(packets).toHaveLength(workers);
        expect(packets.every((packet: object) => !Object.hasOwn(packet, "usage"))).toBe(true);
      }
      const tokens = Math.min(80, payload.max_tokens);
      requests.push({ role, tokens, limit: payload.max_tokens });
      const content = role === "root" ? "Root [ICM_GAP]" : `${role} answer`;
      const usage = account ? { input_tokens: 7, output_tokens: tokens, cache_creation_input_tokens: 2 }
        : { prompt_tokens: 7, completion_tokens: tokens, total_tokens: tokens + 7, completion_tokens_details: { reasoning_tokens: 3 } };
      if (account) return Response.json({ usage, content: payload.tools?.length && !payload.tool_choice
        ? [{ type: "tool_use", id: String(requests.length), name: "web_search", input: { query: "evidence" } }]
        : [{ type: "text", text: content }] });
      return Response.json({ usage, choices: [{ message: payload.tools?.length && !payload.tool_choice
        ? { content: "", tool_calls: [{ id: String(requests.length), function: { name: "web_search", arguments: '{"query":"evidence"}' } }] }
        : { content } }] });
    };
    const credential = account ? { kind: "account" as const, token: "grant" } : "key";
    const result = await toaAgent(new DeepSeekClient(credential, fetcher), "Compare options", new ModelConfig({ toaTokenBudget: budget }), workers, () => "[]");
    const total = requests.reduce((sum, request) => sum + request.tokens, 0);
    expect(total).toBeLessThanOrEqual(budget);
    expect(requests.every((request) => request.limit >= 1 && request.tokens <= request.limit)).toBe(true);
    expect(requests.filter((request) => request.role === "icm").length).toBeGreaterThan(1);
    expect(result.content).toContain("icm answer");
    expect(result.usage[account ? "output_tokens" : "completion_tokens"]).toBe(total);
    expect(result.usage[account ? "input_tokens" : "prompt_tokens"]).toBe(requests.length * 7);
    expect(result.usage.worker_count).toBe(workers);
    if (!account) expect(result.usage.completion_tokens_details).toEqual({ reasoning_tokens: requests.length * 3 });
  });
});
