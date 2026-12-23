import type { AskUser } from "./ask-user";
import { connectMcpServers, type ConfirmMcpCall } from "./mcp";
import { assertImageInputSupported, ModelConfig } from "./config";
import { compactBotHistory } from "./bot-history";
import { DeepSeekClient, type FetchLike } from "./deepseek";
import { assertImageCount } from "./images";
import type { TaskWorkspace } from "./local";
import type { ConfirmNote } from "./memory";
import { singleAgent, type RunResult } from "./orchestrator";
import type { BotProfile, ChatMessage, ConversationMessage, SubagentProgress, ToolHandler, UserImageContentPart, WebMode } from "./types";
import { search } from "./web";
import type { DeepSeekCredential } from "./credentials";

export interface RunTaskOptions {
  botProfile?: BotProfile;
  /** Earlier turns. Without a bot profile they can include tool calls and results from `transcript`. */
  history?: ChatMessage[];
  /** With a bot profile: the turns after `history`, including tool calls and results from `transcript`. */
  recentTurns?: ChatMessage[];
  /** Receives every message this turn adds, also when the task fails or is cancelled. */
  transcript?: ChatMessage[];
  /** Tool rounds before Ya asks for a final answer (default: 60 with a workspace, otherwise 6). */
  maxToolRounds?: number;
  /** Replaces the earlier conversation with a summary before this turn. */
  compact?: boolean;
  webMode?: WebMode;
  /** Lets the model ask the user a question while it works in `localWorkspace`. */
  onQuestion?: AskUser;
  /** Lets the model propose notes for the long-term memory. The user decides on each one. */
  onRemember?: ConfirmNote;
  onSubagent?: (progress: SubagentProgress) => void;
  onContent?: (content: string) => void;
  /** Receives the main agent's reasoning while it streams. */
  onReasoning?: (text: string) => void;
  localWorkspace?: TaskWorkspace;
  mcp?: { servers: string[]; confirm: ConfirmMcpCall; fetch?: FetchLike };
  clientFactory?: (apiKey: DeepSeekCredential, signal?: AbortSignal) => DeepSeekClient;
  webSearch?: ToolHandler;
  images?: UserImageContentPart[];
  signal?: AbortSignal;
}

export async function runTask(
  apiKey: DeepSeekCredential,
  task: string,
  config: ModelConfig,
  options: RunTaskOptions = {},
): Promise<RunResult> {
  options.signal?.throwIfAborted();
  config.validate();
  const images = options.images ?? [];
  const history = options.history ?? [];
  const mcpServers = [...new Set(options.mcp?.servers ?? [])];
  assertImageCount(images.length);
  assertImageInputSupported(config.model, images.length);

  const localWorkspace = options.localWorkspace?.withSignal(options.signal);
  const client = options.clientFactory?.(apiKey, options.signal) ?? new DeepSeekClient(apiKey, undefined, undefined, options.signal);
  const webSearch: ToolHandler = options.webSearch ?? ((arguments_, signal) => search(arguments_, undefined, undefined, signal ?? options.signal, apiKey));
  // The desktop compacts its SQLite transcript in the main process. Direct callers can supply a full history.
  const dialogue = history as ConversationMessage[];
  const context = options.botProfile ? {
    botProfile: options.botProfile,
    history: [...compactBotHistory(dialogue, task), ...(options.recentTurns ?? [])],
  } : history;
  const mcp = mcpServers.length ? await connectMcpServers(mcpServers, options.mcp!.confirm, options.signal, options.mcp!.fetch) : undefined;
  try {
    const result = await singleAgent(client, task, config, options.webMode ?? "auto", options.onContent,
      localWorkspace, webSearch, images, context, options.signal, mcp,
      { maxToolRounds: options.maxToolRounds, transcript: options.transcript, compact: options.compact, onReasoning: options.onReasoning, onQuestion: options.onQuestion, onRemember: options.onRemember, onSubagent: options.onSubagent });
    options.signal?.throwIfAborted();
    return result;
  } finally {
    await mcp?.close();
  }
}
