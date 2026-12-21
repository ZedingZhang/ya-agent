import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { expandHome } from "./fs-utils";
import { isMcpServerList } from "./mcp-config";
import { isRecord } from "./guards";
import { ModelConfig, VALID_MODELS, isReasoningEffort, type ModelId, type ReasoningEffort } from "./config";
import type { DeepSeekCredential } from "./credentials";
import type { WebMode } from "./types";

/*
 * Task record schema: the public camelCase shape, the persisted snake_case
 * shape, and the validation that converts between them. TaskStore (tasks.ts)
 * owns locking and file I/O; everything here is pure apart from
 * validateWorkspaceIdentity, which resolves a path on disk.
 */

export const TASK_STORE_VERSION = 1;

export const TASK_STATUSES = ["running", "completed", "failed", "cancelled", "interrupted"] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ["running"];
export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ["completed", "failed", "cancelled"];

const VALID_WEB_MODES: readonly WebMode[] = ["auto", "on", "off"];
const FORBIDDEN_SECRET_KEYS = new Set([
  "apikey", "api_key", "deepseekapikey", "token", "authtoken", "access_token",
  "accesstoken", "refresh_token", "refreshtoken", "clientsecret", "privatekey",
  "credential", "credentials", "password", "secret", "authorization", "x-dsh-auth-token",
]);

export interface TaskExecutionOptions {
  mcpServers?: string[];
  model: ModelId;
  thinkingEnabled: boolean;
  reasoningEffort: ReasoningEffort;
  webMode: WebMode;
  toa: boolean;
  toaWorkers: 1 | 2;
  toaTokenBudget: number;
  toaTimeout: number;
  local: boolean;
  commandsEnabled: boolean;
  stream: boolean;
  imageCount: number;
  historyLength: number;
}

export interface TaskRecord {
  id: string;
  objective: string;
  sessionId?: string;
  workspace?: string;
  options: TaskExecutionOptions;
  status: TaskStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
  completedAt?: string;
  mode?: "single" | "toa";
  partial?: boolean;
  error?: string;
}

export interface StoredTaskExecutionOptions {
  mcp_servers?: string[];
  model: ModelId;
  thinking_enabled: boolean;
  reasoning_effort: ReasoningEffort;
  web_mode: WebMode;
  toa: boolean;
  toa_workers: 1 | 2;
  toa_token_budget: number;
  toa_timeout: number;
  local: boolean;
  commands_enabled: boolean;
  stream: boolean;
  image_count: number;
  history_length: number;
}

export interface StoredTaskRecord {
  schema_version: number;
  id: string;
  objective: string;
  session_id?: string;
  workspace?: string;
  options: StoredTaskExecutionOptions;
  status: TaskStatus;
  revision: number;
  created_at: string;
  updated_at: string;
  ended_at?: string;
  completed_at?: string;
  mode?: "single" | "toa";
  partial?: boolean;
  error?: string;
  runtime_id?: string;
  runtime_pid?: number;
}

export interface StoredTaskStore {
  version: number;
  tasks: StoredTaskRecord[];
}

export function validateWorkspaceIdentity(value: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Workspace path must be a non-empty string.");
  }
  const expanded = resolve(expandHome(value.trim()));
  if (!existsSync(expanded)) throw new Error(`Workspace does not exist: ${expanded}`);
  const physical = realpathSync(expanded);
  if (!statSync(physical).isDirectory()) throw new Error(`Workspace is not a directory: ${physical}`);
  return physical;
}

export function assertNoSecretFields(value: unknown, context: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecretFields(item, `${context}[${index}]`));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLocaleLowerCase("und");
    if (FORBIDDEN_SECRET_KEYS.has(normalized)) {
      throw new Error(`Task records must not contain credential field "${key}" in ${context}.`);
    }
    assertNoSecretFields(child, `${context}.${key}`);
  }
}

export function redactSecrets(message: string, credential?: DeepSeekCredential): string {
  const secret = typeof credential === "string" ? credential.trim() : credential?.token?.trim();
  const clean = secret ? message.split(secret).join("[redacted]") : message;
  return clean
    .replace(/Bearer\s+[\x21-\x7e]+/giu, "Bearer [redacted]")
    .replace(/(x-dsh-auth-token\s*[:=]\s*)[\x21-\x7e]+/giu, "$1[redacted]");
}

function assertBoolean(value: unknown, message: string): boolean {
  if (typeof value !== "boolean") throw new Error(message);
  return value;
}

function assertChoice<T>(value: unknown, allowed: readonly T[], message: string): T {
  if (!allowed.includes(value as T)) throw new Error(message);
  return value as T;
}

function assertIntRange(value: unknown, min: number, max: number, message: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(message);
  }
  return value;
}

function assertNonEmptyString(value: unknown, message: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(message);
  return value;
}

export function validateSessionId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error("Task sessionId must be a string.");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || /[\x00-\x1F\x7F]/u.test(trimmed)) {
    throw new Error("Task sessionId must be a printable string with at most 128 characters.");
  }
  return trimmed;
}

export function validateObjective(value: unknown): string {
  return assertNonEmptyString(value, "Task objective must be a non-empty string.");
}

export function validateIsoTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || Number.isNaN(Date.parse(value))) {
    throw new Error(`Invalid task ${field} timestamp.`);
  }
  return value;
}

export function validatePositiveInt(value: unknown, field: string): number {
  return assertIntRange(value, 1, Number.MAX_SAFE_INTEGER, `Task ${field} must be a positive integer.`);
}

export function validateNonNegativeInt(value: unknown, field: string): number {
  return assertIntRange(value, 0, Number.MAX_SAFE_INTEGER, `Task ${field} must be a non-negative integer.`);
}

export function validateExecutionOptions(
  raw: unknown,
  config = new ModelConfig(),
  hasWorkspace = false,
): TaskExecutionOptions {
  if (raw !== undefined && !isRecord(raw)) throw new Error("Task execution options must be an object.");
  assertNoSecretFields(raw, "options");
  const source = raw ?? {};
  const opt = (snake: string, camel: string, fallback?: unknown) => source[snake] ?? source[camel] ?? fallback;

  const modelRaw = source.model ?? config.model;
  const model = assertChoice(modelRaw, Object.values(VALID_MODELS), `Invalid task model: ${String(modelRaw)}.`);
  const thinkingEnabled = assertBoolean(opt("thinking_enabled", "thinkingEnabled", config.thinkingEnabled), "Task thinkingEnabled must be a boolean.");
  const effortValue = opt("reasoning_effort", "reasoningEffort", config.reasoningEffort);
  if (!isReasoningEffort(effortValue)) throw new Error("Task reasoningEffort must be 'low', 'high', or 'max'.");
  const webMode = assertChoice(opt("web_mode", "webMode", "auto"), VALID_WEB_MODES, "Task webMode must be 'auto', 'on', or 'off'.");
  const toa = assertBoolean(source.toa ?? false, "Task toa option must be a boolean.");
  const toaWorkers = assertChoice(opt("toa_workers", "toaWorkers", 2), [1, 2] as const, "ToA workers must be 1 or 2.");
  const toaTokenBudget = assertIntRange(opt("toa_token_budget", "toaTokenBudget", config.toaTokenBudget), 1_000, 16_000, "ToA token budget must be between 1000 and 16000.");
  const toaTimeout = assertIntRange(opt("toa_timeout", "toaTimeout", config.toaTimeout), 30, 180, "ToA timeout must be between 30 and 180 seconds.");
  const local = assertBoolean(source.local ?? hasWorkspace, "Task local option must be a boolean.");
  // Records written before several servers were allowed hold a single mcp_server name.
  const legacyMcpServer = opt("mcp_server", "mcpServer");
  const mcpServers = opt("mcp_servers", "mcpServers", legacyMcpServer === undefined ? undefined : [legacyMcpServer]);
  if (mcpServers !== undefined && !isMcpServerList(mcpServers)) throw new Error("Invalid MCP server selection.");
  const commandsEnabled = assertBoolean(opt("commands_enabled", "commandsEnabled", false), "Task commandsEnabled option must be a boolean.");
  const stream = assertBoolean(source.stream ?? false, "Task stream option must be a boolean.");
  const imageCount = validateNonNegativeInt(opt("image_count", "imageCount", 0), "imageCount");
  const historyLength = validateNonNegativeInt(opt("history_length", "historyLength", 0), "historyLength");

  if (toa && local) throw new Error("Local workspace mode cannot be used with Tree of Agents.");
  if (commandsEnabled && !local) throw new Error("Command execution requires local workspace mode.");
  return {
    model, thinkingEnabled, reasoningEffort: effortValue, webMode,
    toa, toaWorkers, toaTokenBudget, toaTimeout, local,
    ...(mcpServers !== undefined ? { mcpServers: [...mcpServers] } : {}),
    commandsEnabled, stream, imageCount, historyLength,
  };
}

export function toStoredOptions(options: TaskExecutionOptions): StoredTaskExecutionOptions {
  return {
    model: options.model,
    thinking_enabled: options.thinkingEnabled,
    reasoning_effort: options.reasoningEffort,
    web_mode: options.webMode,
    toa: options.toa,
    toa_workers: options.toaWorkers,
    toa_token_budget: options.toaTokenBudget,
    toa_timeout: options.toaTimeout,
    local: options.local,
    ...(options.mcpServers?.length ? { mcp_servers: [...options.mcpServers] } : {}),
    commands_enabled: options.commandsEnabled,
    stream: options.stream,
    image_count: options.imageCount,
    history_length: options.historyLength,
  };
}

export function parseStoredRecord(raw: unknown): StoredTaskRecord {
  if (!isRecord(raw)) throw new Error("Invalid task record: expected an object.");
  assertNoSecretFields(raw, "task");
  const schemaVersion = raw.schema_version ?? raw.schemaVersion ?? TASK_STORE_VERSION;
  if (schemaVersion !== TASK_STORE_VERSION) {
    throw new Error(`Unsupported task record schema version: ${String(schemaVersion)}.`);
  }
  const id = raw.id;
  if (typeof id !== "string" || !id.trim() || id.length > 128) throw new Error("Invalid task record id.");
  const objective = validateObjective(raw.objective);
  const sessionId = validateSessionId(raw.session_id ?? raw.sessionId);
  const workspace = raw.workspace === undefined ? undefined : assertNonEmptyString(raw.workspace, "Invalid task record workspace.");
  const options = validateExecutionOptions(raw.options, undefined, workspace !== undefined);
  if (options.local && !workspace) throw new Error("Local task records require an authorized workspace.");
  if (!options.local && workspace !== undefined) throw new Error("Non-local task records cannot include a workspace.");
  const status = assertChoice(raw.status, TASK_STATUSES, `Invalid task status: ${String(raw.status)}.`);
  const revision = validatePositiveInt(raw.revision, "revision");
  const createdAt = validateIsoTimestamp(raw.created_at ?? raw.createdAt, "createdAt");
  const updatedAt = validateIsoTimestamp(raw.updated_at ?? raw.updatedAt, "updatedAt");
  if (Date.parse(updatedAt) < Date.parse(createdAt)) throw new Error("Task updatedAt cannot be earlier than createdAt.");
  const endedRaw = raw.ended_at ?? raw.endedAt;
  const endedAt = endedRaw === undefined ? undefined : validateIsoTimestamp(endedRaw, "endedAt");
  if (endedAt !== undefined && Date.parse(endedAt) < Date.parse(createdAt)) {
    throw new Error("Task endedAt cannot be earlier than createdAt.");
  }
  const completedRaw = raw.completed_at ?? raw.completedAt;
  const completedAt = completedRaw === undefined ? undefined : validateIsoTimestamp(completedRaw, "completedAt");
  if (completedAt !== undefined && status !== "completed") {
    throw new Error("Only completed task records can include completedAt.");
  }
  const mode = raw.mode === undefined ? undefined : assertChoice(raw.mode, ["single", "toa"] as const, `Invalid task mode: ${String(raw.mode)}.`);
  const partial = raw.partial === undefined ? undefined : assertBoolean(raw.partial, "Invalid task partial flag.");
  if (raw.error !== undefined && typeof raw.error !== "string") throw new Error("Invalid task error message.");
  const runtimeId = raw.runtime_id ?? raw.runtimeId;
  const normalizedRuntimeId = runtimeId === undefined ? undefined : assertNonEmptyString(runtimeId, "Invalid task runtime_id.");
  const runtimePid = raw.runtime_pid === undefined ? undefined : assertIntRange(raw.runtime_pid, 1, 0x7fffffff, "Invalid task runtime_pid.");
  return {
    schema_version: TASK_STORE_VERSION,
    id,
    objective,
    ...(sessionId ? { session_id: sessionId } : {}),
    ...(workspace ? { workspace } : {}),
    options: toStoredOptions(options),
    status,
    revision,
    created_at: createdAt,
    updated_at: updatedAt,
    ...(endedAt ? { ended_at: endedAt } : {}),
    ...(completedAt ? { completed_at: completedAt } : {}),
    ...(mode ? { mode } : {}),
    ...(partial !== undefined ? { partial } : {}),
    ...(raw.error !== undefined ? { error: raw.error } : {}),
    ...(normalizedRuntimeId ? { runtime_id: normalizedRuntimeId } : {}),
    ...(runtimePid !== undefined ? { runtime_pid: runtimePid } : {}),
  };
}

export function toPublicRecord(stored: StoredTaskRecord, isRunning: boolean): TaskRecord {
  const status: TaskStatus = stored.status === "running" && !isRunning ? "interrupted" : stored.status;
  const endedAt = stored.ended_at ?? (status !== "running" ? stored.updated_at : undefined);
  const o = stored.options;
  return {
    id: stored.id,
    objective: stored.objective,
    ...(stored.session_id ? { sessionId: stored.session_id } : {}),
    ...(stored.workspace ? { workspace: stored.workspace } : {}),
    options: {
      model: o.model,
      thinkingEnabled: o.thinking_enabled,
      reasoningEffort: o.reasoning_effort,
      webMode: o.web_mode,
      toa: o.toa,
      toaWorkers: o.toa_workers,
      toaTokenBudget: o.toa_token_budget,
      toaTimeout: o.toa_timeout,
      local: o.local,
      ...(o.mcp_servers?.length ? { mcpServers: [...o.mcp_servers] } : {}),
      commandsEnabled: o.commands_enabled,
      stream: o.stream,
      imageCount: o.image_count,
      historyLength: o.history_length,
    },
    status,
    revision: stored.revision,
    createdAt: stored.created_at,
    updatedAt: stored.updated_at,
    ...(endedAt ? { endedAt } : {}),
    ...(stored.completed_at ? { completedAt: stored.completed_at } : {}),
    ...(stored.mode ? { mode: stored.mode } : {}),
    ...(stored.partial !== undefined ? { partial: stored.partial } : {}),
    ...(stored.error !== undefined ? { error: stored.error } : {}),
  };
}

export function nextTimestamp(now: () => Date, minimumIso?: string): string {
  const currentMs = now().getTime();
  const minimumMs = minimumIso ? Date.parse(minimumIso) : Number.NaN;
  const timestampMs = Number.isFinite(minimumMs) ? Math.max(currentMs, minimumMs) : currentMs;
  return new Date(timestampMs).toISOString();
}
