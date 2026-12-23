import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_HISTORY_BYTES } from "../src/bot-history";
import { ModelConfig } from "../src/config";
import type { DeepSeekCredential } from "../src/credentials";
import { DeepSeekClient, type FetchLike } from "../src/deepseek";
import { LocalWorkspace } from "../src/local";
import { runTask } from "../src/service";
import type { ChatMessage, ConversationMessage } from "../src/types";
import { tempHome, type TempHome } from "./helpers";

const history: ConversationMessage[] = [
  { role: "user", content: "新建一个 md 文件，内容是 Ya 的介绍" },
  { role: "assistant", content: "准备在工作区中创建 ya.md。" },
];

describe("conversation context in model requests", () => {
  let home: TempHome;
  beforeEach(() => { home = tempHome(); });
  afterEach(() => home.cleanup());

  it.each(["buffered", "streaming", "local"])("includes prior turns in %s requests", async (mode) => {
    const requests: Array<{ messages: ChatMessage[]; stream: boolean }> = [];
    const fetcher: FetchLike = async (_input, init) => {
      const payload = JSON.parse(String(init?.body));
      requests.push(payload);
      return new Response(payload.stream
        ? `data: ${JSON.stringify({ choices: [{ delta: { content: "继续创建 ya.md。" } }] })}\n\ndata: [DONE]\n\n`
        : JSON.stringify({ choices: [{ message: { role: "assistant", content: "继续创建 ya.md。" } }] }));
    };
    const chunks: string[] = [];
    const result = await runTask("test-key", "继续", new ModelConfig(), {
      history,
      webMode: "off",
      onContent: mode === "streaming" ? (chunk) => chunks.push(chunk) : undefined,
      localWorkspace: mode === "local" ? new LocalWorkspace(home.path, () => false) : undefined,
      clientFactory: (key) => new DeepSeekClient(key, fetcher),
    });
    expect(result.content).toBe("继续创建 ya.md。");
    expect(requests).toHaveLength(1);
    for (const request of requests) {
      expect(request.messages[0]?.role).toBe("system");
      expect(request.messages.slice(1, 1 + history.length)).toEqual(history);
      expect(request.messages.at(-1)).toEqual({ role: "user", content: "继续" });
    }
    if (mode === "streaming") expect(chunks).toEqual(["继续创建 ya.md。"]);
  });

  it("sends compact bot history between the profile and the task", async () => {
    const requests: ChatMessage[][] = [];
    const fetcher: FetchLike = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)).messages);
      return Response.json({ choices: [{ message: { role: "assistant", content: "Evidence" } }] });
    };
    const botProfile = { name: "Reviewer", instructions: "Quote the original wording." };
    const images = [{ type: "file", file_id: "current-chart" }] as const;
    const task = "Review the chart";
    await runTask("test-key", task, new ModelConfig(), {
      botProfile, history: [{ role: "user", content: "Archive the findings" }, { role: "assistant", content: "Earlier work. ".repeat(6_000) }, ...history],
      images: [...images], clientFactory: (key) => new DeepSeekClient(key, fetcher),
    });
    expect(requests).toHaveLength(1);
    const messages = requests[0]!;
    const sent = messages.slice(2, -1);
    expect(Buffer.byteLength(JSON.stringify(sent))).toBeLessThanOrEqual(BOT_HISTORY_BYTES);
    expect(sent.slice(-history.length)).toEqual(history);
    expect(messages[0]?.role).toBe("system");
    expect(messages[1]).toEqual({ role: "user", content: `Bot profile: ${JSON.stringify(botProfile)}` });
    expect(messages.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: task }, ...images] });
  });

  it("sends a bot's recent turns in full after its compacted history", async () => {
    const requests: ChatMessage[][] = [];
    const recentTurns: ChatMessage[] = [
      { role: "user", content: "Read the log" },
      { role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "local_read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call-1", content: "x".repeat(2 * BOT_HISTORY_BYTES) },
      { role: "assistant", content: "Read it" },
    ];
    const transcript: ChatMessage[] = [];
    await runTask("test-key", "Continue", new ModelConfig(), {
      botProfile: { name: "Reviewer", instructions: "" }, history, recentTurns, transcript, webMode: "off",
      clientFactory: (key) => new DeepSeekClient(key, async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)).messages);
        return Response.json({ choices: [{ message: { role: "assistant", content: "Done" } }] });
      }),
    });
    expect(requests[0]!.slice(2)).toEqual([...history, ...recentTurns, { role: "user", content: "Continue" }]);
    expect(transcript).toEqual([{ role: "user", content: "Continue" }, { role: "assistant", content: "Done" }]);
  });

  it("does not carry another request's history into a run without history", async () => {
    const requests: ChatMessage[][] = [];
    const clientFactory = (key: DeepSeekCredential) => new DeepSeekClient(key, async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)).messages);
      return Response.json({ choices: [{ message: { role: "assistant", content: "answer" } }] });
    });
    await runTask("test-key", "继续", new ModelConfig(), { history, webMode: "off", clientFactory });
    await runTask("test-key", "Another conversation", new ModelConfig(), { webMode: "off", clientFactory });
    expect(requests[0]?.slice(1)).toEqual([...history, { role: "user", content: "继续" }]);
    expect(requests[1]?.slice(1)).toEqual([{ role: "user", content: "Another conversation" }]);
  });
});

describe("interrupted replies", () => {
  it.each([
    [null, "EOF"],
    ["aborted", "EOF"],
    ["aborted", "[DONE]"],
    ["insufficient_system_resource", "EOF"],
    ["insufficient_system_resource", "[DONE]"],
  ] as const)("fails a streamed answer with finish reason %s followed by %s", async (reason, ending) => {
    let body = 'data: {"choices":[{"delta":{"content":"Partial answer"},"finish_reason":null}]}\n\n';
    if (reason) body += `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] })}\n\n`;
    if (ending === "[DONE]") body += "data: [DONE]\n\n";
    const fetcher = vi.fn<FetchLike>(async () => new Response(body));
    const onContent = vi.fn();
    await expect(runTask("test-key", "Stream an answer", new ModelConfig(), {
      webMode: "off",
      onContent,
      clientFactory: (key) => new DeepSeekClient(key, fetcher),
    })).rejects.toThrow(reason ?? "DeepSeek API stream ended before completion.");

    expect(onContent).toHaveBeenCalledExactlyOnceWith("Partial answer");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(["aborted", "insufficient_system_resource"])("fails an interrupted JSON response with finish reason %s", async (reason) => {
    const fetcher = vi.fn<FetchLike>(async () => Response.json({ choices: [{
      finish_reason: reason, message: { role: "assistant", content: "Partial answer" },
    }] }));
    await expect(runTask("test-key", "Answer", new ModelConfig(), {
      webMode: "off", clientFactory: (key) => new DeepSeekClient(key, fetcher),
    })).rejects.toThrow(reason);
  });
});
