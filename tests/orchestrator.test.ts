import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelConfig } from "../src/config";
import { LocalWorkspace } from "../src/local";
import * as memory from "../src/memory";
import {
  messagesForTask,
  singleAgent,
  TASK_TOOL,
  type AgentClient,
} from "../src/orchestrator";
import { DeepSeekClient, type FetchLike, type ModelReply } from "../src/deepseek";
import type { ChatMessage, SubagentProgress, ToolDefinition, ToolHandler, UserImageContentPart } from "../src/types";
import { tempHome, type TempHome } from "./helpers";

function reply(content: string): ModelReply {
  return { content, toolCalls: [], usage: {}, assistantMessage: { role: "assistant", content } };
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
  client.runWithTools = async (messages, config, maxTokens, tools, handlers, maxRounds, signal, onContent) => onContent
    ? client.completeStream(messages, config, maxTokens, (text) => onContent(text, 0))
    : later(messages, config, maxTokens, tools, handlers, maxRounds, signal);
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

  it.each(["Explain recursion", "请解释递归"])("offers web tools in auto mode for %s and streams the tool loop", async (task) => {
    const client = new FakeClient();
    const output: string[] = [];
    client.runWithTools = async (messages, _config, _maxTokens, tools, handlers, _rounds, _signal, onContent) => {
      client.calls.push({ messages, tools, handlers });
      onContent?.("Let me check.", 0);
      onContent?.("Recursion is", 1);
      onContent?.(" self-reference.", 1);
      return reply("Recursion is self-reference.");
    };
    const result = await singleAgent(client, task, new ModelConfig(), "auto", (text) => output.push(text));
    expect(client.calls[0]!.tools?.map((tool) => tool.function.name)).toEqual(["web_search", "web_fetch", "task"]);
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

  it.each([
    ["an answer that was not streamed", (onContent: (text: string, round: number) => void) => { onContent("Searching.", 0); }, "Final answer.",
      "Searching.\n\nFinal answer."],
    ["a truncation notice", (onContent: (text: string, round: number) => void) => { onContent("Half", 0); }, "Half [cut off]", "Half [cut off]"],
  ])("adds %s after the streamed text", async (_name, streamText, content, shown) => {
    const client = new FakeClient();
    const output: string[] = [];
    client.runWithTools = async (_messages, _config, _maxTokens, _tools, _handlers, _rounds, _signal, onContent) => {
      streamText(onContent!);
      return reply(content);
    };
    const result = await singleAgent(client, "Explain recursion", new ModelConfig(), "auto", (text) => output.push(text));
    expect(output.join("")).toBe(shown);
    expect(result.content).toBe(content);
  });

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

  it("propagates stream failures without another request", async () => {
    const client = new FakeClient();
    const output: string[] = [];
    const failure = new Error("Stream failed");
    client.completeStream = async (_messages, _config, _maxTokens, onContent) => { onContent("Partial "); throw failure; };
    await expect(singleAgent(client, "Explain recursion", new ModelConfig(), "off", (text) => output.push(text))).rejects.toBe(failure);
    expect(output.join("")).toBe("Partial ");
    expect(client.calls).toEqual([]);
  });

  it("injects only task-relevant approved memory", { timeout: 30_000 }, () => {
    const matching = memory.setStatus(memory.createCandidate("Use PostgreSQL indexes", "evidence").id, "approved");
    const unrelated = memory.setStatus(memory.createCandidate("Use dark terminal themes", "evidence").id, "approved");
    const messages = messagesForTask("Explain PostgreSQL indexes");
    expect(messages.at(-2)!.content).toContain(matching.text);
    expect(JSON.stringify(messages)).not.toContain(unrelated.text);
    const bot = { botProfile: { name: "Reviewer", instructions: "" },
      history: [{ role: "user" as const, content: "Explain PostgreSQL indexes" }, { role: "user" as const, content: "继续" }] };
    const followUp = messagesForTask("Go on.", "", false, [], bot);
    expect(followUp.at(-2)!.content).toContain(matching.text);
    expect(followUp.at(-1)).toEqual({ role: "user", content: "Go on." });
    expect(JSON.stringify(messagesForTask("Choose terminal themes", "", false, [], bot))).not.toContain(matching.text);
    expect(messagesForTask("继续", "", false, [], { ...bot, memoryQuery: "Choose terminal themes" }).at(-2)!.content).toContain(unrelated.text);
  });

  it("uses the bot profile for identity and keeps editable instructions in the user role", async () => {
    const botProfile = { name: "Patch reviewer", instructions: "Use short paragraphs." };
    const client = new FakeClient();
    await singleAgent(client, "Compare changes", new ModelConfig(), "auto", undefined, undefined, undefined, [], { botProfile, history: [] });
    expect(client.calls).toHaveLength(1);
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

  it("streams local mode through the tool loop and combines local and web tools", async () => {
    const root = join(home.path, "workspace");
    mkdirSync(root);
    const workspace = new LocalWorkspace(root, () => false);
    const client = new FakeClient();
    const output: string[] = [];
    client.runWithTools = async (messages, _config, _maxTokens, tools, handlers, _rounds, _signal, onContent) => {
      client.calls.push({ messages, tools, handlers });
      onContent?.("Reading notes.", 0);
      onContent?.("answer", 1);
      return reply("answer");
    };
    const result = await singleAgent(client, "latest weather in notes", new ModelConfig(), "on", (text) => output.push(text), workspace);
    expect(result.content).toBe("answer");
    expect(output.join("")).toBe("Reading notes.\n\nanswer");
    expect(client.streamed).toBe(false);
    const names = new Set(client.calls[0]!.tools?.map((tool) => tool.function.name));
    expect(names).toContain("web_search");
    expect(names).toContain("web_fetch");
    expect(names).toContain("local_read");
    expect(names).toContain("local_edit");
    expect(client.calls[0]!.messages[0]!.content).toContain("prefer local_edit");
    expect(client.calls[0]!.messages[0]!.content).toContain("Local workspace tools are available");
  });

  it("adds workspace AGENTS.md at user level before the history, and reports only this turn's messages", async () => {
    const root = join(home.path, "workspace");
    mkdirSync(root);
    writeFileSync(join(root, "AGENTS.md"), "Run npm test before finishing.");
    const client = new FakeClient();
    const history: ChatMessage[] = [{ role: "user", content: "Hello" }, { role: "assistant", content: "Hi" }];
    const transcript: ChatMessage[] = [];
    await singleAgent(client, "Fix the bug", new ModelConfig(), "off", () => undefined, new LocalWorkspace(root, () => false),
      undefined, [], history, undefined, undefined, { transcript });
    const messages = client.calls[0]!.messages;
    expect(messages[1]!.role).toBe("user");
    expect(messages[1]!.content).toContain("--- AGENTS.md ---\nRun npm test before finishing.");
    expect(messages.slice(2)).toEqual([...history, { role: "user", content: "Fix the bug" }]);
    expect(messages[0]!.content).not.toContain("Run npm test");
    expect(messages[0]!.content).toMatch(/Current date: \d{4}-\d{2}-\d{2}\./u);
    expect(transcript).toEqual([{ role: "user", content: "Fix the bug" }, { role: "assistant", content: "answer" }]);
  });

  it("uses an injected web-search adapter", async () => {
    const client = new FakeClient();
    const webSearch: ToolHandler = async () => "[]";
    await singleAgent(client, "latest news", new ModelConfig(), "on", undefined, undefined, webSearch);
    expect(client.calls[0]!.handlers?.web_search).toBe(webSearch);
  });

  it("places task-relevant memory at user level", async () => {
    const client = new FakeClient();
    const card: memory.MemoryCard = { id: "1", text: "shared approved memory", kind: "preference",
      evidence: "user feedback", status: "approved", createdAt: "2026-01-01", version: 1 };
    const recall = vi.spyOn(memory, "selectRelevantCardsAsync").mockResolvedValueOnce([{ card, score: null }]);
    try {
      await singleAgent(client, "Compare options", new ModelConfig());
      const { messages } = client.calls[0]!;
      expect(messages[0]?.content).not.toContain("shared approved memory");
      expect(messages[1]).toMatchObject({ role: "user", content: expect.stringContaining("shared approved memory") });
    } finally { recall.mockRestore(); }
  });

  it("cancels pending memory recall before sending a request", async () => {
    writeFileSync(join(home.path, "memory.json"), "[]");
    const client = new FakeClient();
    const stop = new AbortController();
    const running = singleAgent(client, "Compare options", new ModelConfig(), "auto", undefined, undefined, undefined, [], [], stop.signal);
    stop.abort(new Error("Stopped during recall"));
    await expect(running).rejects.toThrow("Stopped during recall");
    expect(client.calls).toEqual([]);
  });

  describe("subagents", () => {
    type Payload = { messages: ChatMessage[]; tools?: ToolDefinition[] };
    const isSubagent = ({ messages }: Payload): boolean => String(messages[0]?.content).includes("read-only subagent");
    const delegate = (...prompts: string[]): Response => Response.json({
      usage: { completion_tokens: 1 },
      choices: [{ message: { role: "assistant", content: "", tool_calls: prompts.map((prompt) => ({
        id: prompt, type: "function", function: { name: "task", arguments: JSON.stringify({ description: `Check ${prompt}`, prompt }) },
      })) } }],
    });
    const answer = (content: string): Response => Response.json({
      usage: { completion_tokens: 10 }, choices: [{ message: { role: "assistant", content } }],
    });
    /** The main agent delegates once, then answers. */
    function fetcherFor(prompts: string[], subagent: (payload: Payload, signal: AbortSignal) => Response | Promise<Response>) {
      const main: Payload[] = [];
      const fetcher = vi.fn<FetchLike>(async (_url, init) => {
        const payload = JSON.parse(String(init?.body)) as Payload;
        if (isSubagent(payload)) return subagent(payload, init!.signal!);
        main.push(payload);
        return main.length === 1 ? delegate(...prompts) : answer("combined");
      });
      return { main, fetcher };
    }

    it("run together with their own context and read-only tools, and report in call order", async () => {
      const root = join(home.path, "workspace");
      mkdirSync(root);
      writeFileSync(join(root, "AGENTS.md"), "Run npm test before finishing.");
      const subagents: Payload[] = [];
      const bothStarted = Promise.withResolvers<void>();
      const { main, fetcher } = fetcherFor(["auth", "storage"], async (payload) => {
        subagents.push(payload);
        if (subagents.length === 2) bothStarted.resolve();
        await bothStarted.promise;
        if (payload.messages.at(-1)?.content === "auth") await new Promise((done) => setTimeout(done, 20));
        return answer(`${String(payload.messages.at(-1)?.content)} report`);
      });
      const progress: SubagentProgress[] = [];
      const workspace = new LocalWorkspace(root, () => true, undefined, { commandsEnabled: true });
      const result = await singleAgent(new DeepSeekClient("key", fetcher), "Private question", new ModelConfig(), "on", undefined, workspace,
        undefined, [], [], undefined, undefined, { onSubagent: (event) => progress.push(event) });

      expect(result).toMatchObject({ content: "combined", usage: { completion_tokens: 31 } });
      expect(main[0]!.tools).toContainEqual(TASK_TOOL);
      expect(main[1]!.messages.slice(-2)).toEqual(["auth", "storage"].map((id) => (
        { role: "tool", tool_call_id: id, content: JSON.stringify({ report: `${id} report` }) })));
      for (const { messages, tools } of subagents) {
        expect(tools?.map((tool) => tool.function.name)).toEqual(["web_search", "web_fetch", "local_list", "local_read", "local_search"]);
        expect(messages[0]!.content).not.toContain("Call web_search at least once");
        expect(messages[0]!.content).not.toContain("local_edit");
        expect(messages[1]!.content).toContain("Run npm test before finishing.");
        expect(JSON.stringify(messages)).not.toContain("Private question");
      }
      expect(progress).toEqual([
        { description: "Check auth", status: "running" }, { description: "Check storage", status: "running" },
        { description: "Check storage", status: "completed" }, { description: "Check auth", status: "completed" },
      ]);
    });

    it("returns one subagent's failure to the main agent without losing the other report", async () => {
      const { main, fetcher } = fetcherFor(["good", "bad"], ({ messages }) => messages.at(-1)?.content === "bad"
        ? new Response("no such model", { status: 400 }) : answer("good report"));
      const progress: SubagentProgress[] = [];
      const result = await singleAgent(new DeepSeekClient("key", fetcher), "Compare", new ModelConfig(), "auto", undefined, undefined,
        undefined, [], [], undefined, undefined, { onSubagent: (event) => progress.push(event) });
      expect(result.content).toBe("combined");
      const [good, bad] = main[1]!.messages.slice(-2).map((message) => JSON.parse(String(message.content)));
      expect(good).toEqual({ report: "good report" });
      expect(bad.error).toContain("400");
      expect(progress).toContainEqual({ description: "Check bad", status: "failed" });
    });

    it("stop with the task", async () => {
      const stop = new AbortController();
      const signals: AbortSignal[] = [];
      const { main, fetcher } = fetcherFor(["one", "two"], (_payload, signal) => new Promise((_resolve, reject) => {
        signals.push(signal);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        if (signals.length === 2) stop.abort(new Error("Stop task"));
      }));
      await expect(singleAgent(new DeepSeekClient("key", fetcher), "Compare", new ModelConfig(), "auto", undefined, undefined,
        undefined, [], [], stop.signal)).rejects.toThrow("Stop task");
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(main).toHaveLength(1);
    });
  });
});
