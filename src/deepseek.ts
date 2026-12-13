import type {
  ChatMessage,
  TokenUsage,
  ToolArguments,
  ToolCall,
  ToolDefinition,
  ToolHandler,
} from "./types";
import { assertImageInputSupported, ModelConfig, type ReasoningEffort } from "./config";
import { assertImageCount } from "./images";
import { abortable, delay as waitDelay } from "./cancellation";
import { clearAccountCredential, type DeepSeekCredential } from "./credentials";
import { ACCOUNT_API_URL, messagesPayload, messagesReply } from "./messages";
import { isRecord } from "./guards";
import { CompletionBudget, sumUsage } from "./tokens";

export const API_URL = "https://api.deepseek.com/chat/completions";
export const MAX_TOOL_CALL_ROUNDS = 6;
export const MAX_CODING_TOOL_CALL_ROUNDS = 20;
export const MAX_REQUEST_ATTEMPTS = 3;

const REQUEST_TIMEOUT_MS = 90_000;
const STREAM_IDLE_TIMEOUT_MS = 90_000;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type Sleep = (milliseconds: number) => Promise<void>;

const defaultSleep: Sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export class DeepSeekError extends Error {
  override readonly name = "DeepSeekError";

  constructor(message: string, readonly status?: number, readonly retryAfterMs?: number, options?: ErrorOptions) {
    super(message, options);
  }
}

class NetworkError extends DeepSeekError {}

function retryAfterMilliseconds(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/u.test(trimmed)) {
    const milliseconds = Number(trimmed) * 1_000;
    return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
  }
  // Only HTTP dates, not negative numbers or other Date.parse shortcuts.
  if (!/^[A-Za-z]/u.test(trimmed)) return undefined;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

async function readNetwork<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new NetworkError(`DeepSeek API request failed: ${error instanceof Error ? error.message : String(error)}`,
      undefined, undefined, { cause: error });
  }
}

export interface ModelReply {
  content: string;
  reasoningContent?: string;
  toolCalls: ToolCall[];
  usage: TokenUsage;
  assistantMessage: ChatMessage;
}

export interface DeepSeekPayload {
  model: string;
  messages: ChatMessage[];
  thinking: { type: "enabled" | "disabled" };
  stream: boolean;
  max_tokens: number;
  reasoning_effort?: ReasoningEffort;
  tools?: ToolDefinition[];
  stream_options?: { include_usage: true };
}

function messageFromBody(body: unknown): ChatMessage {
  if (!isRecord(body) || !Array.isArray(body.choices) || !isRecord(body.choices[0]) || !isRecord(body.choices[0].message)) {
    throw new DeepSeekError(`Unexpected DeepSeek response: ${JSON.stringify(body)}`);
  }
  return body.choices[0].message as ChatMessage;
}

function usageFromBody(body: unknown): TokenUsage {
  return isRecord(body) && isRecord(body.usage) ? body.usage : {};
}

function interruptedFinishReason(reason: unknown): string | undefined {
  const value = typeof reason === "string" ? reason.trim() : "";
  return value === "aborted" || value === "insufficient_system_resource" ? value : undefined;
}

function replyFromBody(body: unknown): ModelReply {
  const message = messageFromBody(body);
  const choice = isRecord(body) && Array.isArray(body.choices) && isRecord(body.choices[0]) ? body.choices[0] : undefined;
  const interrupted = interruptedFinishReason(choice?.finish_reason);
  if (interrupted) throw new DeepSeekError(`DeepSeek API response interrupted: ${interrupted}.`);
  return {
    content: typeof message.content === "string" ? message.content : "",
    ...(typeof message.reasoning_content === "string" ? { reasoningContent: message.reasoning_content } : {}),
    toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls : [],
    usage: usageFromBody(body),
    assistantMessage: message,
  };
}

function validateImageMessages(messages: ChatMessage[]): number {
  let count = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    const messageImageCount = message.content.filter((part) => part.type === "image_url" || part.type === "file").length;
    if (messageImageCount > 0 && message.role !== "user") {
      throw new Error("DeepSeek image content is supported only in user messages.");
    }
    count += messageImageCount;
  }
  assertImageCount(count);
  return count;
}

export class DeepSeekClient {
  readonly apiKey: DeepSeekCredential;
  private readonly fetcher: FetchLike;
  private readonly sleep: Sleep;

  constructor(apiKey: DeepSeekCredential, fetcher: FetchLike = fetch, sleep: Sleep = defaultSleep, private readonly signal?: AbortSignal) {
    this.apiKey = apiKey;
    this.fetcher = fetcher;
    this.sleep = sleep;
  }

  payload(
    messages: ChatMessage[],
    config: ModelConfig,
    maxTokens: number,
    tools: ToolDefinition[] | undefined,
    stream: boolean,
  ): DeepSeekPayload {
    assertImageInputSupported(config.model, validateImageMessages(messages));
    const payload: DeepSeekPayload = {
      model: config.model,
      messages,
      thinking: { type: config.thinkingEnabled ? "enabled" : "disabled" },
      stream,
      max_tokens: maxTokens,
    };
    if (config.thinkingEnabled) payload.reasoning_effort = config.reasoningEffort;
    if (tools && tools.length > 0) payload.tools = tools;
    if (stream) payload.stream_options = { include_usage: true };
    return payload;
  }

  private async requestOnce(payload: DeepSeekPayload, signal: AbortSignal): Promise<Response> {
    const account = typeof this.apiKey !== "string";
    // Invalid request content is a caller error, not a retryable network failure.
    const body = JSON.stringify(account ? messagesPayload(payload) : payload);
    return readNetwork(() => abortable(this.fetcher(account ? ACCOUNT_API_URL : API_URL, {
      method: "POST",
      redirect: "error",
      headers: {
        ...(typeof this.apiKey === "string" ? { Authorization: `Bearer ${this.apiKey}` } : {
          "x-dsh-auth-token": this.apiKey.token, "anthropic-version": "2023-06-01", "anthropic-beta": "files-api-2025-04-14",
        }),
        "Content-Type": "application/json",
      },
      body,
      signal,
    }), signal));
  }

  private async httpError(response: Response, signal: AbortSignal): Promise<DeepSeekError> {
    if (typeof this.apiKey !== "string") {
      if (response.status === 401) {
        try { clearAccountCredential(this.apiKey.token); } catch { /* Preserve the inference error if local removal fails. */ }
      }
      void response.body?.cancel();
      return new DeepSeekError(`DeepSeek account returned HTTP ${response.status}.` +
        (response.status === 401 ? " Sign in again in Settings or run: ya login deepseek" : ""),
        response.status, retryAfterMilliseconds(response.headers.get("Retry-After")));
    }
    // A broken error body must not discard the status (e.g. turn a 401 into a retry).
    const detail = await abortable(response.text(), signal).catch(() => response.statusText);
    return new DeepSeekError(`DeepSeek API returned HTTP ${response.status}: ${detail}`,
      response.status, retryAfterMilliseconds(response.headers.get("Retry-After")));
  }

  private async request<T>(
    payload: DeepSeekPayload,
    consume: (response: Response, signal: AbortSignal, onActivity: () => void) => Promise<T>,
  ): Promise<T> {
    const timeout = new AbortController();
    const signal = this.signal ? AbortSignal.any([timeout.signal, this.signal]) : timeout.signal;
    let streaming = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resetTimeout = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => timeout.abort(new DOMException(
        streaming ? "DeepSeek stream idle timeout (90 seconds)." : "DeepSeek API request timed out (90 seconds).",
        "TimeoutError",
      )), streaming ? STREAM_IDLE_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
    };
    resetTimeout();
    try {
      const response = await this.requestOnce(payload, signal);
      if (!response.ok) throw await this.httpError(response, signal);
      if (payload.stream) {
        streaming = true;
        resetTimeout();
      }
      return await consume(response, signal, resetTimeout);
    } finally {
      clearTimeout(timer);
      timeout.abort();
    }
  }

  private async withRetry<T>(operation: (markDelivered: () => void) => Promise<T>): Promise<T> {
    let delivered = false;
    for (let attempt = 0; ; attempt += 1) {
      this.signal?.throwIfAborted();
      try {
        const result = await operation(() => { delivered = true; });
        this.signal?.throwIfAborted();
        return result;
      } catch (error) {
        this.signal?.throwIfAborted();
        const retryable = error instanceof NetworkError || error instanceof DeepSeekError &&
          (error.status === 429 || error.status !== undefined && error.status >= 500 && error.status < 600);
        if (delivered || !retryable || attempt >= MAX_REQUEST_ATTEMPTS - 1) throw error;
        let delay = Math.max(500 * 2 ** attempt, (error as DeepSeekError).retryAfterMs ?? 0);
        // Node timers overflow above a signed 32-bit millisecond delay.
        while (delay > 0) {
          const interval = Math.min(delay, 2_147_483_647);
          await (this.sleep === defaultSleep ? waitDelay(interval, this.signal) : abortable(this.sleep(interval), this.signal));
          delay -= interval;
        }
      }
    }
  }

  async complete(
    messages: ChatMessage[],
    config: ModelConfig,
    maxTokens: number,
    tools?: ToolDefinition[],
  ): Promise<ModelReply> {
    config.validate();
    const payload = this.payload(messages, config, maxTokens, tools, false);
    return this.withRetry(() => this.request(payload, async (response, signal) => {
      const text = await readNetwork(() => abortable(response.text(), signal));
      let body: unknown;
      try {
        body = JSON.parse(text) as unknown;
      } catch (error) {
        throw new NetworkError("DeepSeek API returned invalid JSON.", undefined, undefined, { cause: error });
      }
      return typeof this.apiKey === "string" ? replyFromBody(body) : messagesReply(body);
    }));
  }

  async completeStream(
    messages: ChatMessage[],
    config: ModelConfig,
    maxTokens: number,
    onContent: (content: string) => void,
  ): Promise<ModelReply> {
    config.validate();
    const payload = this.payload(messages, config, maxTokens, undefined, true);
    return this.withRetry((markDelivered) => this.request(payload, async (response, signal, onActivity) => {
      const content: string[] = [];
      const reasoning: string[] = [];
      const usage: TokenUsage = {};
      const accountBlocks: Record<string, unknown>[] = [];
      let receivedFinishReason = false;
      const emit = (text: string): void => {
        if (!text) return;
        content.push(text);
        markDelivered();
        onContent(text);
      };
      const done = await readServerSentEvents(response, (data) => {
        if (data === "[DONE]") return true;
        let chunk: unknown;
        try {
          chunk = JSON.parse(data) as unknown;
        } catch (error) {
          throw new DeepSeekError(`Invalid streaming chunk: ${error instanceof Error ? error.message : String(error)}`,
            undefined, undefined, { cause: error });
        }
        if (!isRecord(chunk)) return false;
        if (typeof this.apiKey !== "string") {
          if (chunk.type === "error") {
            const type = isRecord(chunk.error) ? chunk.error.type : undefined;
            const status = type === "rate_limit_error" ? 429 : type === "overloaded_error" ? 529 : type === "api_error" ? 500 : undefined;
            throw new DeepSeekError("DeepSeek account stream returned an error.", status,
              retryAfterMilliseconds(response.headers.get("Retry-After")));
          }
          if (chunk.type === "message_start" && isRecord(chunk.message) && isRecord(chunk.message.usage)) Object.assign(usage, chunk.message.usage);
          if (isRecord(chunk.usage)) Object.assign(usage, chunk.usage);
          if (chunk.type === "content_block_start") {
            if (chunk.index !== accountBlocks.length || !isRecord(chunk.content_block)) throw new DeepSeekError("Invalid DeepSeek account stream block.");
            const block = chunk.content_block;
            if (block.type !== "text" && block.type !== "thinking") throw new DeepSeekError("Unexpected DeepSeek account stream content.");
            accountBlocks.push({ ...block });
            if (typeof block.text === "string") emit(block.text);
            if (typeof block.thinking === "string") reasoning.push(block.thinking);
          }
          if (chunk.type === "content_block_delta" && isRecord(chunk.delta)) {
            const block = accountBlocks[chunk.index as number];
            if (!block) throw new DeepSeekError("Invalid DeepSeek account stream block.");
            for (const key of ["text", "thinking", "signature"] as const) {
              const delta = chunk.delta[key];
              if (typeof delta === "string") block[key] = String(block[key] ?? "") + delta;
            }
            if (typeof chunk.delta.text === "string") emit(chunk.delta.text);
            if (typeof chunk.delta.thinking === "string") reasoning.push(chunk.delta.thinking);
          }
          return chunk.type === "message_stop";
        }
        if (isRecord(chunk.usage)) Object.assign(usage, chunk.usage);
        const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
        const first = isRecord(choices[0]) ? choices[0] : undefined;
        const delta = first && isRecord(first.delta) ? first.delta : undefined;
        if (delta && typeof delta.reasoning_content === "string") reasoning.push(delta.reasoning_content);
        if (delta && typeof delta.content === "string") emit(delta.content);
        const finishReason = typeof first?.finish_reason === "string" ? first.finish_reason.trim() : "";
        if (interruptedFinishReason(finishReason)) {
          throw new DeepSeekError(`DeepSeek API stream interrupted: ${finishReason}.`);
        }
        // The API can send usage in a separate chunk after the final choice.
        if (finishReason) receivedFinishReason = true;
        return false;
      }, signal, onActivity);
      if (!done && !receivedFinishReason) {
        const source = typeof this.apiKey === "string" ? "API" : "account";
        throw new NetworkError(`DeepSeek ${source} stream ended before completion.`);
      }
      const joinedContent = content.join("");
      const joinedReasoning = reasoning.join("");
      return {
        content: joinedContent,
        ...(joinedReasoning ? { reasoningContent: joinedReasoning } : {}),
        toolCalls: [],
        usage,
        assistantMessage: { role: "assistant", content: joinedContent,
          ...(typeof this.apiKey === "string" ? {} : { account_content: accountBlocks }) },
      };
    }));
  }

  async runWithTools(
    messages: ChatMessage[],
    config: ModelConfig,
    maxTokens: number,
    tools?: ToolDefinition[],
    toolHandlers: Record<string, ToolHandler> = {},
    maxRounds = MAX_TOOL_CALL_ROUNDS,
    signal?: AbortSignal,
    budget?: CompletionBudget,
  ): Promise<ModelReply> {
    if (signal) {
      const combined = this.signal ? AbortSignal.any([this.signal, signal]) : signal;
      return new DeepSeekClient(this.apiKey, this.fetcher, this.sleep, combined)
        .runWithTools(messages, config, maxTokens, tools, toolHandlers, maxRounds, undefined, budget);
    }
    if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 40) throw new Error("Tool rounds must be an integer from 1 to 40.");
    const transientMessages = [...messages];
    let usage: TokenUsage = {};
    const record = (reply: ModelReply, requested: number): ModelReply => {
      budget?.record(reply.usage, requested);
      usage = sumUsage(usage, reply.usage);
      return { ...reply, usage };
    };
    const finalReserve = budget ? Math.max(1, Math.min(512, Math.floor(budget.limit / 4))) : 0;
    for (let round = 0; round <= maxRounds; round += 1) {
      if (budget && tools?.length && budget.remaining <= finalReserve) break;
      const allowance = budget ? Math.min(maxTokens, budget.remaining - (tools?.length ? finalReserve : 0)) : maxTokens;
      if (allowance < 1) throw new DeepSeekError("Completion token budget exhausted before a final answer.");
      const reply = record(await this.complete(transientMessages, config, allowance, tools), allowance);
      if (reply.toolCalls.length === 0) return reply;
      if (round === maxRounds) break;
      transientMessages.push(reply.assistantMessage);
      for (const call of reply.toolCalls) {
        this.signal?.throwIfAborted();
        let result: string;
        const handler = toolHandlers[call.function.name];
        if (!handler) {
          result = JSON.stringify({ error: `Tool '${call.function.name}' is not available.` });
        } else {
          try {
            const parsed = JSON.parse(call.function.arguments || "{}") as unknown;
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
              throw new Error("Tool arguments must be a JSON object.");
            }
            result = await (this.signal
              ? handler(parsed as ToolArguments, this.signal)
              : handler(parsed as ToolArguments));
            this.signal?.throwIfAborted();
          } catch (error) {
            this.signal?.throwIfAborted();
            result = JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
          }
        }
        transientMessages.push({ role: "tool", tool_call_id: call.id, content: result });
      }
    }
    transientMessages.push({
      role: "user",
      content: "The tool-call budget is exhausted. Return the best final answer to the original request now without using any tools. Be concise and state uncertainty when needed.",
    });
    const allowance = budget ? Math.min(maxTokens, budget.remaining) : maxTokens;
    if (allowance < 1) throw new DeepSeekError("Completion token budget exhausted before a final answer.");
    const reply = record(await this.complete(transientMessages, config, allowance), allowance);
    if (reply.toolCalls.length === 0) return reply;
    throw new DeepSeekError(`Tool-call limit (${maxRounds} rounds) reached before a final answer.`);
  }
}

async function readServerSentEvents(
  response: Response,
  onData: (data: string) => boolean,
  signal: AbortSignal,
  onActivity: () => void,
): Promise<boolean> {
  if (!response.body) throw new DeepSeekError("DeepSeek streaming response had no body.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await readNetwork(() => abortable(reader.read(), signal));
      if (value?.byteLength) onActivity();
      pending += decoder.decode(value, { stream: !done });
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const rawLine = pending.slice(0, newline).replace(/\r$/u, "").trim();
        pending = pending.slice(newline + 1);
        if (rawLine.startsWith("data:")) {
          const data = rawLine.slice(5).trim();
          if (data && onData(data)) return true;
        }
        newline = pending.indexOf("\n");
      }
      if (done) break;
    }
    const finalLine = pending.trim();
    return finalLine.startsWith("data:") && onData(finalLine.slice(5).trim());
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
