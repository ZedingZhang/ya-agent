import { connectMcpServers, type ConfirmMcpCall } from "./mcp";
import { assertImageInputSupported, ModelConfig } from "./config";
import { compactBotHistory, historyRecallQuery } from "./bot-history";
import { DeepSeekClient, type FetchLike } from "./deepseek";
import { assertImageCount } from "./images";
import type { TaskWorkspace } from "./local";
import { singleAgent, toaAgent, type RunResult } from "./orchestrator";
import {
  ACTIVE_TASK_STATUSES,
  StaleTaskRecordError,
  TASK_STATUSES,
  TASK_STORE_VERSION,
  TERMINAL_TASK_STATUSES,
  TaskStore,
  TaskTransitionError,
  redactSecrets,
  tasksPath,
  validateWorkspaceIdentity,
  type CreateTaskInput,
  type ListTasksOptions,
  type TaskExecutionOptions,
  type TaskRecord,
  type TaskStatus,
  type TaskStoreOptions,
  type TransitionTaskInput,
} from "./tasks";
import type { BotProfile, ChatMessage, ConversationMessage, ToaProgress, ToolHandler, UserImageContentPart, WebMode } from "./types";
import { search } from "./web";
import type { DeepSeekCredential } from "./credentials";

export {
  ACTIVE_TASK_STATUSES,
  StaleTaskRecordError,
  TASK_STATUSES,
  TASK_STORE_VERSION,
  TERMINAL_TASK_STATUSES,
  TaskStore,
  TaskTransitionError,
  redactSecrets,
  tasksPath,
  validateWorkspaceIdentity,
};
export type {
  CreateTaskInput,
  ListTasksOptions,
  TaskExecutionOptions,
  TaskRecord,
  TaskStatus,
  TaskStoreOptions,
  TransitionTaskInput,
};

export interface RunTaskOptions {
  sessionId?: string;
  botProfile?: BotProfile;
  /** Earlier turns. Without a bot profile they can include tool calls and results from `transcript`. */
  history?: ChatMessage[];
  /** Receives every message this turn adds, also when the task fails or is cancelled. Not used by Tree of Agents. */
  transcript?: ChatMessage[];
  /** Tool rounds before Ya asks for a final answer (default: 60 with a workspace, otherwise 6). */
  maxToolRounds?: number;
  memoryQuery?: string;
  webMode?: WebMode;
  toa?: boolean;
  toaWorkers?: number;
  onToaProgress?: (progress: ToaProgress) => void;
  onContent?: (content: string) => void;
  localWorkspace?: TaskWorkspace;
  mcp?: { servers: string[]; confirm: ConfirmMcpCall; fetch?: FetchLike };
  clientFactory?: (apiKey: DeepSeekCredential, signal?: AbortSignal) => DeepSeekClient;
  webSearch?: ToolHandler;
  images?: UserImageContentPart[];
  signal?: AbortSignal;
  taskStore?: TaskStore;
  onTaskCreated?: (record: TaskRecord) => void;
}

const defaultStores = new Map<string, TaskStore>();

function defaultTaskStore(): TaskStore {
  const path = tasksPath();
  let store = defaultStores.get(path);
  if (!store) defaultStores.set(path, store = new TaskStore({ path }));
  return store;
}

export function openTaskStore(options: TaskStoreOptions = {}): TaskStore {
  const store = new TaskStore(options);
  if (!options.path) defaultStores.set(store.path, store);
  return store;
}

export function readTask(id: string, store: TaskStore = defaultTaskStore()): TaskRecord | undefined {
  return store.get(id);
}

export const getTask = readTask;

export function listTasks(options: ListTasksOptions = {}, store: TaskStore = defaultTaskStore()): TaskRecord[] {
  return store.list(options);
}

export function reconcileInterruptedTasks(store: TaskStore = defaultTaskStore()): TaskRecord[] {
  return store.reconcileInterrupted();
}

export async function runTask(
  apiKey: DeepSeekCredential,
  task: string,
  config: ModelConfig,
  options: RunTaskOptions = {},
): Promise<RunResult> {
  options.signal?.throwIfAborted();
  if (options.toa && options.localWorkspace) throw new Error("Local workspace mode cannot be used with Tree of Agents.");
  config.validate();
  const images = options.images ?? [];
  const history = options.history ?? [];
  const toa = Boolean(options.toa);
  const toaWorkers = options.toaWorkers ?? 2;
  const mcpServers = [...new Set(options.mcp?.servers ?? [])];
  if (toaWorkers !== 1 && toaWorkers !== 2) throw new Error("ToA workers must be 1 or 2.");
  assertImageCount(images.length);
  assertImageInputSupported(config.model, images.length);

  const localWorkspace = options.localWorkspace?.withSignal(options.signal);
  const store = options.taskStore ?? defaultTaskStore();
  const record = store.create({
    objective: task,
    sessionId: options.sessionId,
    config,
    options: {
      model: config.model,
      thinkingEnabled: config.thinkingEnabled,
      reasoningEffort: config.reasoningEffort,
      webMode: options.webMode ?? "auto",
      toa,
      toaWorkers: toaWorkers === 1 ? 1 : 2,
      toaTokenBudget: config.toaTokenBudget,
      toaTimeout: config.toaTimeout,
      local: Boolean(localWorkspace),
      ...(mcpServers.length ? { mcpServers } : {}),
      commandsEnabled: Boolean(localWorkspace?.commandsEnabled),
      stream: Boolean(options.onContent),
      imageCount: images.length,
      historyLength: history.length,
    },
  }, localWorkspace);
  const taskId = record.id;
  const initialRevision = record.revision;

  let result: RunResult;
  try {
    options.onTaskCreated?.(structuredClone(record));
    options.signal?.throwIfAborted();
    const client = options.clientFactory?.(apiKey, options.signal) ?? new DeepSeekClient(apiKey, undefined, undefined, options.signal);
    const webSearch: ToolHandler = options.webSearch ?? ((arguments_, signal) => search(arguments_, undefined, undefined, signal ?? options.signal));
    // The desktop compacts its SQLite transcript in the main process. Direct callers can supply a full history.
    const dialogue = history as ConversationMessage[];
    const context = options.botProfile ? {
      botProfile: options.botProfile,
      history: compactBotHistory(dialogue, task),
      memoryQuery: options.memoryQuery ?? historyRecallQuery(task, dialogue),
    } : history;
    const mcp = mcpServers.length ? await connectMcpServers(mcpServers, options.mcp!.confirm, options.signal, options.mcp!.fetch) : undefined;
    try {
      result = toa
        ? await toaAgent(client, task, config, toaWorkers, webSearch, images, context, options.signal, {
            webMode: options.webMode, onProgress: options.onToaProgress, mcp,
          })
        : await singleAgent(client, task, config, options.webMode ?? "auto", options.onContent,
            localWorkspace, webSearch, images, context, options.signal, mcp,
            { maxToolRounds: options.maxToolRounds, transcript: options.transcript });
    } finally {
      await mcp?.close();
    }
    options.signal?.throwIfAborted();
  } catch (error) {
    const terminalStatus = options.signal?.aborted ? "cancelled" : "failed";
    const rawMessage = error instanceof Error ? error.message : String(error);
    try {
      await store.finish(taskId, terminalStatus, {
        expectedRevision: initialRevision,
        error: redactSecrets(rawMessage, apiKey),
      });
    } catch (transitionError) {
      if (!(transitionError instanceof StaleTaskRecordError) && !(transitionError instanceof TaskTransitionError)) {
        throw transitionError;
      }
    }
    throw error;
  }

  await store.finish(taskId, "completed", {
    expectedRevision: initialRevision,
    mode: result.mode,
    partial: Boolean(result.partial),
  });
  return { ...result, taskId };
}
