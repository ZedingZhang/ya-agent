import { describe, expect, it, vi } from "vitest";
import { ModelConfig } from "../src/config";
import {
  DeepSeekClient,
  DeepSeekError,
  MAX_CODING_TOOL_CALL_ROUNDS,
  MAX_TOOL_CALL_ROUNDS,
  MAX_TOOL_ROUNDS_LIMIT,
  TRUNCATED_ANSWER_NOTICE,
  MAX_CONTEXT_TOKENS,
  startsWithSummary,
  type FetchLike,
  type LoopOptions,
} from "../src/deepseek";
import { estimateTokens } from "../src/tokens";
import type { ChatMessage, ToolCall, ToolDefinition, ToolHandler, ToolArguments } from "../src/types";

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function payloadFrom(init?: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

describe("DeepSeek client", () => {
  it.each(["aborted", "insufficient_system_resource"])("does not dispatch tools from interrupted JSON response %s", async (reason) => {
    const handler = vi.fn(() => "unexpected");
    const fetcher = vi.fn<FetchLike>(async () => jsonResponse({ choices: [{
      finish_reason: ` ${reason} `,
      message: { role: "assistant", tool_calls: [{ id: "a", type: "function", function: { name: "check", arguments: "{}" } }] },
    }] }));
    await expect(new DeepSeekClient("key", fetcher).runWithTools([], new ModelConfig(), 100, [], { check: handler }))
      .rejects.toThrow(reason);
    expect(handler).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, null, "stop"])("accepts a JSON answer with finish reason %j", async (reason) => {
    const fetcher = vi.fn<FetchLike>(async () => jsonResponse({ choices: [{
      finish_reason: reason, message: { role: "assistant", content: "Complete answer" },
    }] }));
    await expect(new DeepSeekClient("key", fetcher).complete([], new ModelConfig(), 100))
      .resolves.toMatchObject({ content: "Complete answer" });
  });
  it("aborts an in-flight request without retrying", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<FetchLike>(() => new Promise(() => undefined));
    const task = new DeepSeekClient("key", fetcher, undefined, controller.signal).complete([], new ModelConfig(), 100);
    controller.abort(new Error("Stop"));
    await expect(task).rejects.toThrow("Stop");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("aborts during retry backoff", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<FetchLike>(async () => new Response("busy", { status: 503 }));
    const sleep = vi.fn(async () => { controller.abort(new Error("Stop retry")); });
    await expect(new DeepSeekClient("key", fetcher, sleep, controller.signal).complete([], new ModelConfig(), 100)).rejects.toThrow("Stop retry");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("handles a transport that rejects at the same time as cancellation", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<FetchLike>(() => {
      controller.abort(new Error("Stop request"));
      return Promise.reject(new Error("Transport aborted"));
    });
    await expect(new DeepSeekClient("key", fetcher, undefined, controller.signal).complete([], new ModelConfig(), 100)).rejects.toThrow("Stop request");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not execute subsequent tool calls or send cancellation back to the model as an ordinary error", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<FetchLike>(async () => Response.json({ choices: [{ message: {
      role: "assistant", tool_calls: [
        { id: "a", function: { name: "cancel", arguments: "{}" } },
        { id: "b", function: { name: "write", arguments: "{}" } },
      ],
    } }] }));
    const write = vi.fn(() => "must not run");
    await expect(new DeepSeekClient("key", fetcher, undefined, controller.signal).runWithTools([], new ModelConfig(), 100, [], {
      cancel: () => { controller.abort(new Error("Stop tools")); return "cancelled"; }, write,
    })).rejects.toThrow("Stop tools");
    expect(write).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("cancels a stalled stream and releases its reader", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    const fetcher: FetchLike = async () => new Response(body);
    const task = new DeepSeekClient("key", fetcher, undefined, controller.signal).completeStream([], new ModelConfig(), 100, () => undefined);
    await vi.waitFor(() => expect(body.locked).toBe(true));
    controller.abort(new Error("Stop stream"));
    await expect(task).rejects.toThrow("Stop stream");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it("supports a larger bounded tool budget for coding tasks", async () => {
    let request = 0;
    const handler = vi.fn(() => "checked");
    const fetcher: FetchLike = async () => Response.json({ choices: [{ message: ++request <= 8
      ? { tool_calls: [{ id: String(request), function: { name: "check", arguments: "{}" } }] }
      : { content: "verified" } }] });
    const result = await new DeepSeekClient("key", fetcher).runWithTools([], new ModelConfig(), 100, [], { check: handler }, 20);
    expect(result.content).toBe("verified");
    expect(handler).toHaveBeenCalledTimes(8);
  });

  it("sums usage across tool rounds and the forced final answer", async () => {
    let request = 0;
    const fetcher: FetchLike = async () => Response.json({
      usage: { prompt_tokens: 1, completion_tokens: ++request + 1, total_tokens: request + 2 },
      choices: [{ message: request < 3
        ? { tool_calls: [{ id: String(request), function: { name: "check", arguments: "{}" } }] }
        : { content: "final answer" } }],
    });
    const result = await new DeepSeekClient("key", fetcher).runWithTools([], new ModelConfig(), 100, [], { check: () => "ok" }, 1);
    expect(request).toBe(3);
    expect(result.usage).toEqual({ prompt_tokens: 3, completion_tokens: 9, total_tokens: 12 });
  });

  it("runs adjacent read-only tools together in batches and everything else in order", async () => {
    let round = 0;
    let active = 0;
    const log: string[] = [];
    const calls = ["web_fetch", "web_search", "local_list", "local_read", "local_search", "local_edit", "task", "task"];
    const fetcher = vi.fn<FetchLike>(async () => jsonResponse({ choices: [{ message: round++ ? { content: "done" } : {
      content: "", tool_calls: calls.map((name, index) => ({ id: String(index), type: "function", function: { name, arguments: "{}" } })),
    } }] }));
    const reading: ToolHandler = async () => {
      active += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      log.push(`read${active}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return "read";
    };
    const handlers: Record<string, ToolHandler> = Object.fromEntries(calls.map((name) => [name, reading]));
    handlers.local_edit = () => { log.push(`edit${active}`); return "edited"; };
    const transcript: ChatMessage[] = [];
    await new DeepSeekClient("key", fetcher).runWithTools([], new ModelConfig(), 100, [],
      handlers, 6, undefined, undefined, transcript);
    expect(log).toEqual(["read4", "read4", "read4", "read4", "read1", "edit0", "read2", "read2"]);
    expect(transcript.filter((message) => message.role === "tool").map((message) => [message.tool_call_id, message.content]))
      .toEqual(calls.map((name, index) => [String(index), name === "local_edit" ? "edited" : "read"]));
  });

  it("shows images in call order when parallel reads finish out of order", async () => {
    const bodies: { messages: ChatMessage[] }[] = [];
    const fetcher = vi.fn<FetchLike>(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as { messages: ChatMessage[] });
      return jsonResponse({ choices: [{ message: bodies.length > 1 ? { content: "done" } : {
        content: "", tool_calls: [30, 1].map((ms) => ({ id: String(ms), type: "function", function: { name: "local_read", arguments: JSON.stringify({ ms }) } })),
      } }] });
    });
    const read: ToolHandler = async ({ ms }, _signal, attach) => {
      await new Promise((resolve) => setTimeout(resolve, ms as number));
      attach!({ type: "image_url", image_url: { url: `data:image/png;base64,${ms === 30 ? "Zmlyc3Q=" : "c2Vjb25k"}` } });
      return "shown";
    };
    await new DeepSeekClient("key", fetcher).runWithTools([], new ModelConfig(), 100, [], { local_read: read });
    const content = bodies[1]!.messages.at(-1)!.content as { image_url?: { url: string } }[];
    expect(content.slice(1).map((part) => part.image_url?.url)).toEqual(["data:image/png;base64,Zmlyc3Q=", "data:image/png;base64,c2Vjb25k"]);
  });

  for (const streaming of [false, true]) {
    describe(streaming ? "stream retries" : "completion retries", () => {
      const success = () => streaming
        ? streamResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n', 'data: [DONE]\n'])
        : jsonResponse({ choices: [{ message: { content: "ok" } }] });
      const invoke = (fetcher: FetchLike, sleep = vi.fn(async (_ms: number) => undefined), onContent = vi.fn()) => {
        const client = new DeepSeekClient("key", fetcher, sleep);
        return streaming ? client.completeStream([], new ModelConfig(), 100, onContent)
          : client.complete([], new ModelConfig(), 100);
      };

      it.each([429, 500, 503, 599])("retries HTTP %i and retains final status", async (status) => {
        const fetcher = vi.fn<FetchLike>(async () => new Response("failure", { status }));
        const sleep = vi.fn(async (_ms: number) => undefined);
        await expect(invoke(fetcher, sleep)).rejects.toMatchObject({ status });
        expect(fetcher).toHaveBeenCalledTimes(3);
        expect(sleep.mock.calls).toEqual([[500], [1000]]);
      });

      it.each([400, 401, 403, 404, 408, 422])("does not retry HTTP %i", async (status) => {
        const fetcher = vi.fn<FetchLike>(async () => new Response("failure", { status }));
        const sleep = vi.fn(async (_ms: number) => undefined);
        await expect(invoke(fetcher, sleep)).rejects.toMatchObject({ status });
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
      });

      it.each([
        ["3", 3000], ["0", 500], ["invalid", 500], ["-1", 500],
        ["Tue, 29 Sep 2026 00:00:04 GMT", 4000],
        ["Mon, 28 Sep 2026 00:00:00 GMT", 500],
      ])("handles Retry-After %s", async (header, delay) => {
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 8, 29));
        try {
          const fetcher = vi.fn<FetchLike>().mockResolvedValueOnce(new Response("busy", {
            status: 429, headers: { "Retry-After": String(header) },
          })).mockImplementation(async () => success());
          const sleep = vi.fn(async (_ms: number) => undefined);
          await expect(invoke(fetcher, sleep)).resolves.toMatchObject({ content: "ok" });
          expect(sleep.mock.calls).toEqual([[delay]]);
        } finally {
          clock.mockRestore();
        }
      });

      it("retries transport failures without inspecting error messages", async () => {
        const failure = new TypeError("wrapped HTTP 401 text");
        const fetcher = vi.fn<FetchLike>().mockRejectedValue(failure);
        await expect(invoke(fetcher)).rejects.toMatchObject({ cause: failure });
        expect(fetcher).toHaveBeenCalledTimes(3);
      });

      it("retries a body transport failure before output", async () => {
        const fetcher = vi.fn<FetchLike>().mockResolvedValueOnce(new Response(new ReadableStream({
          start(controller) { controller.error(new TypeError("connection reset")); },
        }))).mockImplementation(async () => success());
        await expect(invoke(fetcher)).resolves.toMatchObject({ content: "ok" });
        expect(fetcher).toHaveBeenCalledTimes(2);
      });

      it("preserves HTTP status when the error body fails", async () => {
        const fetcher = vi.fn<FetchLike>(async () => new Response(new ReadableStream({
          start(controller) { controller.error(new TypeError("connection reset")); },
        }), { status: 401 }));
        await expect(invoke(fetcher)).rejects.toMatchObject({ status: 401 });
        expect(fetcher).toHaveBeenCalledTimes(1);
      });
    });
  }

  it("does not replay a stream after delivering content", async () => {
    let reads = 0;
    const fetcher = vi.fn<FetchLike>(async () => new Response(new ReadableStream({
      pull(controller) {
        if (reads++ === 0) controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'));
        else controller.error(new TypeError("connection reset"));
      },
    })));
    const output = vi.fn();
    const sleep = vi.fn(async () => undefined);
    await expect(new DeepSeekClient("key", fetcher, sleep).completeStream([], new ModelConfig(), 100, output)).rejects.toThrow("connection reset");
    expect(output).toHaveBeenCalledExactlyOnceWith("hello");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([null, ""] as const)("rejects clean EOF after visible content with finish reason %j", async (finishReason) => {
    const chunk = { choices: [{ delta: { content: "Partial answer" }, finish_reason: finishReason }] };
    const fetcher = vi.fn<FetchLike>(async () => streamResponse([`data: ${JSON.stringify(chunk)}\n\n`]));
    const onContent = vi.fn();
    const sleep = vi.fn(async () => undefined);
    await expect(new DeepSeekClient("key", fetcher, sleep).completeStream([], new ModelConfig(), 100, onContent))
      .rejects.toThrow("DeepSeek API stream ended before completion.");
    expect(onContent).toHaveBeenCalledExactlyOnceWith("Partial answer");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("retries a truncated stream before any visible text", async () => {
    const fetcher = vi.fn<FetchLike>()
      .mockImplementationOnce(async () => streamResponse([
        'data: {"choices":[{"delta":{"content":"","reasoning_content":"unfinished"},"finish_reason":null}]}\n\n',
      ]))
      .mockImplementationOnce(async () => streamResponse([
        'data: {"choices":[{"delta":{"content":"Complete answer"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]));
    const onContent = vi.fn();
    const sleep = vi.fn(async () => undefined);
    await expect(new DeepSeekClient("key", fetcher, sleep).completeStream([], new ModelConfig(), 100, onContent))
      .resolves.toMatchObject({ content: "Complete answer" });
    expect(onContent).toHaveBeenCalledExactlyOnceWith("Complete answer");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("does not retry callback exceptions", async () => {
    const fetcher = vi.fn<FetchLike>(async () => streamResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n']));
    const failure = new TypeError("callback failed");
    await expect(new DeepSeekClient("key", fetcher).completeStream([], new ModelConfig(), 100, () => { throw failure; })).rejects.toBe(failure);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  describe.each([
    ["API key", "key", () => jsonResponse({ choices: [{ message: { content: "ok" } }] })],
    ["account", { kind: "account", token: "synthetic-account-token" },
      () => jsonResponse({ content: [{ type: "text", text: "ok" }] })],
  ] as const)("%s non-stream JSON recovery", (_name, credential, success) => {
    it.each(["<html>temporary proxy response</html>", '{"content":'])("retries a malformed body: %s", async (body) => {
      const fetcher = vi.fn<FetchLike>().mockResolvedValueOnce(new Response(body)).mockImplementation(async () => success());
      const sleep = vi.fn(async (_milliseconds: number) => undefined);
      await expect(new DeepSeekClient(credential, fetcher, sleep).complete([], new ModelConfig(), 100))
        .resolves.toMatchObject({ content: "ok" });
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(sleep.mock.calls).toEqual([[500]]);
    });

    it("bounds malformed-JSON retries without exposing the response body", async () => {
      const fetcher = vi.fn<FetchLike>(async () => new Response("synthetic-private-body"));
      const sleep = vi.fn(async (_milliseconds: number) => undefined);
      const error = await new DeepSeekClient(credential, fetcher, sleep).complete([], new ModelConfig(), 100)
        .catch((error: unknown) => error);
      expect(error).toBeInstanceOf(DeepSeekError);
      expect(error).toMatchObject({ message: "DeepSeek API returned invalid JSON.", cause: expect.any(SyntaxError) });
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(sleep.mock.calls).toEqual([[500], [1_000]]);
    });

    it("does not retry a valid JSON body with an invalid response shape", async () => {
      const fetcher = vi.fn<FetchLike>(async () => jsonResponse({}));
      const sleep = vi.fn(async () => undefined);
      await expect(new DeepSeekClient(credential, fetcher, sleep).complete([], new ModelConfig(), 100)).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

    it("respects cancellation during malformed-JSON retry backoff", async () => {
      const cancellation = new AbortController();
      const fetcher = vi.fn<FetchLike>(async () => new Response("invalid JSON"));
      const sleep = vi.fn(async () => { cancellation.abort(new Error("Stop JSON retry")); });
      await expect(new DeepSeekClient(credential, fetcher, sleep, cancellation.signal).complete([], new ModelConfig(), 100))
        .rejects.toThrow("Stop JSON retry");
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(sleep).toHaveBeenCalledTimes(1);
    });
  });

  it("does not retry or wrap invalid streaming JSON as a network error", async () => {
    const fetcher = vi.fn<FetchLike>(async () => streamResponse(["data: {not json}\n\n"]));
    const sleep = vi.fn(async () => undefined);
    const output = vi.fn();
    await expect(new DeepSeekClient("key", fetcher, sleep).completeStream(
      [], new ModelConfig(), 100, output,
    )).rejects.toThrow(/^Invalid streaming chunk:/u);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(output).not.toHaveBeenCalled();
  });

  it("quotes earlier replies without reasoning when thinking runs with tools", () => {
    const client = new DeepSeekClient("test-key");
    const reasoned: ChatMessage = { role: "assistant", content: "8", reasoning_content: "7 + 1" };
    const history: ChatMessage[] = [{ role: "user", content: "Remember 7" }, { role: "assistant", content: "Noted" }, { role: "user", content: "Add 1" }, reasoned];
    const tools: ToolDefinition[] = [{ type: "function", function: { name: "check", description: "", parameters: { type: "object", properties: {} } } }];
    const sent = (thinkingEnabled: boolean, withTools: boolean) =>
      client.payload(history, new ModelConfig({ thinkingEnabled }), 100, withTools ? tools : undefined, false).messages;
    expect(sent(true, true)).toEqual([history[0], { role: "user", content: "[Your earlier reply]\nNoted" }, history[2], reasoned]);
    expect(sent(false, true)).toEqual(history);
    expect(sent(true, false)).toEqual(history);
  });

  it.each(["low", "high", "max"] as const)("sends explicit thinking settings with %s effort", async (reasoningEffort) => {
    let seen: Record<string, unknown> = {};
    const fetcher: FetchLike = async (_url, init) => {
      seen = payloadFrom(init);
      return jsonResponse({ choices: [{ message: { role: "assistant", content: "ok" } }] });
    };
    const reply = await new DeepSeekClient("test-key", fetcher).complete(
      [{ role: "user", content: "hello" }],
      new ModelConfig({ thinkingEnabled: true, reasoningEffort }),
      100,
    );
    expect(reply.content).toBe("ok");
    expect(seen).toMatchObject({
      model: "deepseek-flash",
      thinking: { type: "enabled" },
      reasoning_effort: reasoningEffort,
      max_tokens: 100,
      stream: false,
    });
  });

  it.each(["low", "high", "max"] as const)("omits %s effort when thinking is disabled", async (reasoningEffort) => {
    let seen: Record<string, unknown> = {};
    const fetcher: FetchLike = async (_url, init) => {
      seen = payloadFrom(init);
      return jsonResponse({ choices: [{ message: { content: "ok" } }] });
    };
    await new DeepSeekClient("test-key", fetcher).complete([], new ModelConfig({ reasoningEffort }), 100);
    expect(seen.thinking).toEqual({ type: "disabled" });
    expect(seen).not.toHaveProperty("reasoning_effort");
  });

  it("streams Flash-1214 with low thinking effort", async () => {
    const fetcher = vi.fn<FetchLike>(async () => streamResponse([
      'data: {"choices":[{"delta":{"reasoning_content":"Thought","content":"Answer"}}]}\n\n',
      'data: [DONE]\n\n',
    ]));
    const onContent = vi.fn();
    const reply = await new DeepSeekClient("test-key", fetcher).completeStream(
      [{ role: "user", content: "hello" }],
      new ModelConfig({ thinkingEnabled: true, reasoningEffort: "low" }), 100, onContent,
    );
    expect(reply).toMatchObject({ content: "Answer", reasoningContent: "Thought" });
    expect(onContent).toHaveBeenCalledExactlyOnceWith("Answer");
    expect(payloadFrom(fetcher.mock.calls[0]?.[1])).toMatchObject({
      model: "deepseek-flash", thinking: { type: "enabled" }, reasoning_effort: "low", stream: true,
    });
  });

  it("preserves vision content blocks in an OpenAI-compatible request", async () => {
    let seen: Record<string, unknown> = {};
    const fetcher: FetchLike = async (_url, init) => {
      seen = payloadFrom(init);
      return jsonResponse({ choices: [{ message: { content: "a chart" } }] });
    };
    const messages = [{
      role: "user" as const,
      content: [
        { type: "text" as const, text: "What is shown?" },
        { type: "image_url" as const, image_url: { url: "https://example.com/chart.png", detail: "original" as const } },
        { type: "file" as const, file_id: "file-api-example" },
      ],
    }];
    await new DeepSeekClient("key", fetcher).complete(
      messages,
      new ModelConfig({ model: "deepseek-flash" }),
      100,
    );
    expect(seen).toMatchObject({ model: "deepseek-flash", messages });
  });

  it("rejects vision content before sending it to a text-only model", async () => {
    const fetcher = vi.fn<FetchLike>();
    await expect(new DeepSeekClient("key", fetcher).complete(
      [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/chart.png" } }] }],
      new ModelConfig({ model: "deepseek-v4-pro" }),
      100,
    )).rejects.toThrow(/deepseek-flash/u);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects images outside user messages before sending a request", async () => {
    const fetcher = vi.fn<FetchLike>();
    await expect(new DeepSeekClient("key", fetcher).complete(
      [{ role: "system", content: [{ type: "image_url", image_url: { url: "https://example.com/chart.png" } }] }],
      new ModelConfig({ model: "deepseek-flash" }),
      100,
    )).rejects.toThrow(/only in user messages/u);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("allows six tool rounds before the final response", async () => {
    const toolCall: ToolCall = { id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } };
    const responses = Array.from({ length: MAX_TOOL_CALL_ROUNDS }, () => ({ choices: [{ message: { role: "assistant", tool_calls: [toolCall] } }] }));
    responses.push({ choices: [{ message: { role: "assistant", content: "final answer" } }] } as never);
    let requestCount = 0;
    const fetcher: FetchLike = async () => jsonResponse(responses[requestCount++]!);
    const reply = await new DeepSeekClient("key", fetcher).runWithTools(
      [{ role: "user", content: "hello" }],
      new ModelConfig(),
      100,
      [{ type: "function", function: { name: "lookup", description: "lookup", parameters: { type: "object", properties: {} } } }],
      { lookup: () => "result" },
    );
    expect(reply.content).toBe("final answer");
    expect(requestCount).toBe(MAX_TOOL_CALL_ROUNDS + 1);
  });

  it("forbids new tool calls in the final synthesis while keeping tool definitions", async () => {
    const toolCall: ToolCall = { id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } };
    let requestCount = 0;
    let fallback: Record<string, unknown> = {};
    const fetcher: FetchLike = async (_url, init) => {
      const payload = payloadFrom(init);
      requestCount += 1;
      if (payload.tool_choice === "none") {
        fallback = payload;
        return jsonResponse({ choices: [{ message: { content: "fallback answer" } }] });
      }
      return jsonResponse({ choices: [{ message: { tool_calls: [toolCall] } }] });
    };
    const reply = await new DeepSeekClient("key", fetcher).runWithTools(
      [{ role: "user", content: "hello" }],
      new ModelConfig(),
      100,
      [{ type: "function", function: { name: "lookup", description: "lookup", parameters: { type: "object", properties: {} } } }],
      { lookup: () => "result" },
    );
    expect(reply.content).toBe("fallback answer");
    expect(requestCount).toBe(MAX_TOOL_CALL_ROUNDS + 2);
    expect(fallback.tools).toEqual([expect.objectContaining({ function: expect.objectContaining({ name: "lookup" }) })]);
  });

  it("returns unknown tool errors to the model", async () => {
    const payloads: Record<string, unknown>[] = [];
    let request = 0;
    const fetcher: FetchLike = async (_url, init) => {
      payloads.push(payloadFrom(init));
      request += 1;
      if (request === 1) {
        return jsonResponse({ choices: [{ message: { tool_calls: [{ id: "x", function: { name: "missing", arguments: "{}" } }] } }] });
      }
      return jsonResponse({ choices: [{ message: { content: "done" } }] });
    };
    await new DeepSeekClient("key", fetcher).runWithTools([], new ModelConfig(), 100, [
      { type: "function", function: { name: "missing", description: "missing", parameters: { type: "object", properties: {} } } },
    ]);
    expect(JSON.stringify(payloads[1])).toContain("is not available");
  });

  it("accumulates streamed visible content and hides reasoning", async () => {
    let seen: Record<string, unknown> = {};
    const fetcher: FetchLike = async (_url, init) => {
      seen = payloadFrom(init);
      return streamResponse([
        "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"hidden\"}}]}\n",
        "data: {\"choices\":[{\"delta\":{\"content\":\"hello ",
        "world\"}}],\"usage\":{\"total_tokens\":3}}\n",
        "data: [DONE]\n",
      ]);
    };
    const output: string[] = [];
    const reply = await new DeepSeekClient("key", fetcher).completeStream(
      [{ role: "user", content: "hello" }], new ModelConfig(), 100, (content) => output.push(content),
    );
    expect(seen.stream).toBe(true);
    expect(output).toEqual(["hello world"]);
    expect(reply.content).toBe("hello world");
    expect(reply.reasoningContent).toBe("hidden");
    expect(reply.usage.total_tokens).toBe(3);
  });

  it("decodes split UTF-8 bytes, CRLF frames, and an unterminated final frame", async () => {
    const bytes = new TextEncoder().encode(
      ': heartbeat\r\ndata: {"choices":[{"delta":{"content":"你好🙂"}}]}\r\n\r\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\r\n\r\n' +
      'data: {"usage":{"total_tokens":3}}',
    );
    const fetcher: FetchLike = async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }));
    const output: string[] = [];
    const reply = await new DeepSeekClient("key", fetcher).completeStream(
      [], new ModelConfig(), 100, (content) => output.push(content),
    );
    expect(output).toEqual(["你好🙂"]);
    expect(reply.content).toBe("你好🙂");
    expect(reply.usage.total_tokens).toBe(3);
  });

  it("retries transient request failures", async () => {
    let attempts = 0;
    const fetcher: FetchLike = async () => {
      attempts += 1;
      if (attempts < 3) throw new TypeError("temporary");
      return jsonResponse({ choices: [{ message: { content: "ok" } }] });
    };
    const sleep = vi.fn(async () => undefined);
    const reply = await new DeepSeekClient("key", fetcher, sleep).complete([], new ModelConfig(), 100);
    expect(reply.content).toBe("ok");
    expect(attempts).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("does not retry a client-side HTTP error", async () => {
    const fetcher = vi.fn<FetchLike>(async () => new Response("bad key", { status: 401 }));
    await expect(new DeepSeekClient("key", fetcher).complete([], new ModelConfig(), 100)).rejects.toThrow(DeepSeekError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed response bodies with a useful error", async () => {
    const fetcher: FetchLike = async () => jsonResponse({ unexpected: true });
    await expect(new DeepSeekClient("key", fetcher).complete([], new ModelConfig(), 100)).rejects.toThrow(/Unexpected DeepSeek response/u);
  });
});

describe("DeepSeek streamed tool loop", () => {
  const sse = (...events: unknown[]): Response => streamResponse([...events.map((event) => `data: ${JSON.stringify(event)}\n\n`), "data: [DONE]\n\n"]);
  const toolDelta = (fields: Record<string, unknown>, finish_reason: string | null = null) =>
    ({ choices: [{ delta: { tool_calls: [{ index: 0, ...fields }] }, finish_reason }] });

  it("assembles streamed tool-call deltas and replays reasoning with the tool turn", async () => {
    const payloads: Record<string, unknown>[] = [];
    const fetcher = vi.fn<FetchLike>(async (_input, init) => {
      payloads.push(payloadFrom(init));
      return payloads.length === 1
        ? sse(
          { choices: [{ delta: { reasoning_content: "Need the file." } }] },
          toolDelta({ id: "call-1", type: "function", function: { name: "check", arguments: '{"pa' } }),
          toolDelta({ function: { arguments: 'th":"a.ts"}' } }, "tool_calls"),
        )
        : sse({ choices: [{ delta: { content: "Checked" }, finish_reason: "stop" }] });
    });
    const handler = vi.fn((_arguments: ToolArguments) => "ok");
    const reply = await new DeepSeekClient("key", fetcher).runWithTools([], new ModelConfig({ thinkingEnabled: true }), 100, [], { check: handler });
    expect(reply.content).toBe("Checked");
    expect(handler.mock.calls[0]?.[0]).toEqual({ path: "a.ts" });
    expect(payloads[0]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect((payloads[1]!.messages as unknown[]).slice(-2)).toEqual([
      { role: "assistant", content: "", reasoning_content: "Need the file.",
        tool_calls: [{ id: "call-1", type: "function", function: { name: "check", arguments: '{"path":"a.ts"}' } }] },
      { role: "tool", tool_call_id: "call-1", content: "ok" },
    ]);
  });

  it("forwards streamed text with its round, including the forced final answer", async () => {
    let calls = 0;
    const fetcher = vi.fn<FetchLike>(async () => {
      calls += 1;
      return calls < 3
        ? sse({ choices: [{ delta: { content: "Checking" } }] }, toolDelta({ id: "call-1", type: "function", function: { name: "check", arguments: "{}" } }, "tool_calls"))
        : sse({ choices: [{ delta: { content: "Done" }, finish_reason: "stop" }] });
    });
    const seen: Array<[string, number]> = [];
    const reply = await new DeepSeekClient("key", fetcher).runWithTools([], new ModelConfig(), 100, [], { check: () => "ok" }, 1,
      undefined, (text, round) => seen.push([text, round]));
    expect(reply.content).toBe("Done");
    expect(seen).toEqual([["Checking", 0], ["Checking", 1], ["Done", 2]]);
  });

  it("never runs a tool call cut off at max_tokens and asks for a smaller step", async () => {
    const payloads: Record<string, unknown>[] = [];
    const fetcher = vi.fn<FetchLike>(async (_input, init) => {
      payloads.push(payloadFrom(init));
      return payloads.length === 1
        ? sse(toolDelta({ id: "call-1", type: "function", function: { name: "check", arguments: '{"content":"par' } }, "length"))
        : sse({ choices: [{ delta: { content: "Done in smaller steps" }, finish_reason: "stop" }] });
    });
    const handler = vi.fn(() => "unexpected");
    const reply = await new DeepSeekClient("key", fetcher).runWithTools([], new ModelConfig(), 100, [], { check: handler });
    expect(handler).not.toHaveBeenCalled();
    expect(reply.content).toBe("Done in smaller steps");
    expect((payloads[1]!.messages as ChatMessage[]).at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("output token limit") });
  });

  it.each([
    ["streamed", () => sse({ choices: [{ delta: { content: "Half an answ" }, finish_reason: "length" }] })],
    ["JSON", () => jsonResponse({ choices: [{ finish_reason: "length", message: { role: "assistant", content: "Half an answ" } }] })],
  ])("marks a %s answer cut off at max_tokens as incomplete", async (_name, response) => {
    const reply = await new DeepSeekClient("key", vi.fn<FetchLike>(async () => response())).runWithTools([], new ModelConfig(), 100);
    expect(reply.truncated).toBe(true);
    expect(reply.content).toBe(`Half an answ${TRUNCATED_ANSWER_NOTICE}`);
  });

  it("marks a truncated streamed answer for the streaming caller", async () => {
    const chunks: string[] = [];
    const reply = await new DeepSeekClient("key", vi.fn<FetchLike>(async () =>
      sse({ choices: [{ delta: { content: "Half" }, finish_reason: "length" }] }))).completeStream([], new ModelConfig(), 100, (chunk) => chunks.push(chunk));
    expect(chunks).toEqual(["Half"]);
    expect(reply.content).toBe(`Half${TRUNCATED_ANSWER_NOTICE}`);
  });

  it("allows up to the coding round limit", async () => {
    await expect(new DeepSeekClient("key", vi.fn<FetchLike>()).runWithTools([], new ModelConfig(), 100, [], {}, MAX_TOOL_ROUNDS_LIMIT + 1))
      .rejects.toThrow(`from 1 to ${MAX_TOOL_ROUNDS_LIMIT}`);
    expect(MAX_CODING_TOOL_CALL_ROUNDS).toBeLessThanOrEqual(MAX_TOOL_ROUNDS_LIMIT);
  });
});

describe("summaries of a full context", () => {
  const long = (letter: string) => letter.repeat(MAX_CONTEXT_TOKENS * 0.4 / 0.3);
  const user = (content: string): ChatMessage => ({ role: "user", content });
  const system: ChatMessage = { role: "system", content: "rules" };
  /** Calls the tool in each round until the results run out; answers a request for a summary with one. */
  const run = async (messages: ChatMessage[], results: string[], options?: LoopOptions, count = estimateTokens) => {
    const requests: Array<{ messages: ChatMessage[]; tool_choice?: string }> = [];
    let round = 0;
    const fetcher: FetchLike = async (_url, init) => {
      const request = payloadFrom(init) as unknown as typeof requests[number];
      requests.push(request);
      const usage = { prompt_tokens: count(request.messages) };
      if (String(request.messages.at(-1)!.content).startsWith("The context is full.")) return jsonResponse({ choices: [{ message: { role: "assistant", content: `Notes ${requests.length}` } }], usage });
      const message = round < results.length ? { role: "assistant", content: "", tool_calls: [{ id: `c${round++}`, type: "function", function: { name: "look", arguments: "{}" } }] } : { role: "assistant", content: "done" };
      return jsonResponse({ choices: [{ message }], usage });
    };
    const transcript: ChatMessage[] = [];
    const look: ToolHandler = () => results[round - 1]!;
    const reply = await new DeepSeekClient("key", fetcher).runWithTools(messages, new ModelConfig(), 100,
      [{ type: "function", function: { name: "look", description: "", parameters: { type: "object", properties: {} } } }], { look }, 10, undefined, undefined, transcript, options);
    return { reply, requests, transcript, sizes: requests.map((request) => request.messages.length) };
  };

  it("replaces old results during a turn, and keeps the guidance, the request and the unanswered result", async () => {
    const { reply, requests, transcript } = await run([system, user("task")], [long("a"), long("b"), long("c")]);
    expect(requests).toHaveLength(5);
    // The request for the summary repeats the context, so the provider can serve it from its cache.
    expect(requests[3]!.messages.slice(0, 6)).toEqual(requests[2]!.messages);
    expect(requests[3]!.tool_choice).toBe("none");
    const after = requests[4]!.messages;
    expect(after.map(({ role }) => role)).toEqual(["system", "user", "user", "assistant", "tool"]);
    expect(after[1]!.content).toMatch(/^\[Ya: summary[^\n]*\nNotes 4$/u);
    expect(after[2]!.content).toBe("task");
    expect(after[4]!.content).toBe(long("c"));
    expect(reply.usage).toMatchObject({ prompt_tokens: requests.reduce((sum, request) => sum + estimateTokens(request.messages), 0) });
    expect(startsWithSummary(transcript)).toBe(true);
    expect(transcript.slice(1)).toEqual([...after.slice(3), { role: "assistant", content: "done" }]);
  });

  it("replaces the earlier conversation before a new turn starts", async () => {
    const messages = [system, user("profile"), user(long("a")), { role: "assistant", content: long("b") } as ChatMessage, user(long("c")), user("memory"), user("task")];
    const { requests, transcript } = await run(messages, [], { from: 2, to: 5 });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages.map(({ content }) => String(content).split("\n").at(-1))).toEqual(["rules", "profile", "Notes 1", "memory", "task"]);
    expect(startsWithSummary(transcript)).toBe(true);
    // A summary from an earlier turn does not make this turn replace the turns after it.
    const next = await run([system, transcript[0]!, user("later"), user("task")], [], { from: 1, to: 3 });
    expect(startsWithSummary(next.transcript)).toBe(false);
  });

  it("goes by the tokens the provider counted, not by the length of the text", async () => {
    expect((await run([system, user("task")], [long("a"), long("b"), long("c")], {}, () => 1_000)).requests).toHaveLength(4);
    const results = ["a", "b", "c"].map((letter) => letter.repeat(MAX_CONTEXT_TOKENS));
    expect((await run([system, user("task")], results)).requests).toHaveLength(4);
    expect((await run([system, user("task")], results, {}, (messages) => 2 * estimateTokens(messages))).requests.length).toBeGreaterThan(4);
  });

  it("summarizes a short conversation on request, once, and only if there is one", async () => {
    const messages = [system, user("profile"), user("earlier"), user("task")];
    const { requests, transcript } = await run(messages, ["found"], { from: 2, to: 3, compact: true });
    expect(requests[1]!.messages.map(({ content }) => String(content).split("\n").at(-1))).toEqual(["rules", "profile", "Notes 1", "task"]);
    expect(requests).toHaveLength(3);
    expect(startsWithSummary(transcript)).toBe(true);
    expect((await run([system, user("task")], [], { compact: true })).requests).toHaveLength(1);
  });

  it("does not summarize when little would go away", async () => {
    expect((await run([system, user(long("a").repeat(3))], ["small", "small"])).requests).toHaveLength(3);
  });
});

describe("turn transcript", () => {
  const call = (id: string): ToolCall => ({ id, type: "function", function: { name: "look", arguments: "{}" } });
  const calling = (...ids: string[]) => jsonResponse({ choices: [{ message: { role: "assistant", content: "", reasoning_content: "why", tool_calls: ids.map(call) } }] });
  const task: ChatMessage = { role: "user", content: "task" };

  it("hands over the messages the loop added, reasoning included", async () => {
    const fetcher = vi.fn<FetchLike>().mockResolvedValueOnce(calling("a"))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { role: "assistant", content: "done" } }] }));
    const transcript: ChatMessage[] = [];
    await new DeepSeekClient("key", fetcher).runWithTools([task], new ModelConfig(), 100, [], { look: () => "found" }, 6, undefined, undefined, transcript);
    expect(transcript).toEqual([
      { role: "assistant", content: "", reasoning_content: "why", tool_calls: [call("a")] },
      { role: "tool", tool_call_id: "a", content: "found" },
      { role: "assistant", content: "done" },
    ]);
  });

  it("gives every tool call a result when the task is cancelled between calls", async () => {
    const cancel = new AbortController();
    const transcript: ChatMessage[] = [];
    const look = vi.fn().mockReturnValueOnce("found").mockImplementationOnce(() => { cancel.abort(new Error("stop")); return "late"; });
    // The second round reuses the call ID of the first.
    const fetcher = vi.fn<FetchLike>().mockResolvedValueOnce(calling("a")).mockResolvedValueOnce(calling("a", "b"));
    await expect(new DeepSeekClient("key", fetcher)
      .runWithTools([task], new ModelConfig(), 100, [], { look }, 6, cancel.signal, undefined, transcript)).rejects.toThrow("stop");
    expect(transcript.map((message) => message.tool_call_id)).toEqual([undefined, "a", undefined, "a", "b"]);
    expect(transcript[1]!.content).toBe("found");
    for (const message of transcript.slice(3)) expect(message.content).toContain("Interrupted");
  });

  it("sends account-only fields to the Messages API only", async () => {
    const fetcher = vi.fn<FetchLike>(async () => jsonResponse({ choices: [{ message: { role: "assistant", content: "done" } }] }));
    await new DeepSeekClient("key", fetcher).runWithTools([{ role: "assistant", content: "hi", account_content: [] }, task], new ModelConfig(), 100);
    expect(payloadFrom(fetcher.mock.calls[0]![1]).messages).toEqual([{ role: "assistant", content: "hi" }, task]);
  });
});
