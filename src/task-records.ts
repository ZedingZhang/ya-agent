import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { expandHome } from "./fs-utils";
import { isMcpServerName } from "./mcp-config";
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

export const TASK_STATUSES = [
  "running",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ["running"];
export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ["completed", "failed", "cancelled"];

const VALID_WEB_MODES: readonly WebMode[] = ["auto", "on", "off"];
const FORBIDDEN_SECRET_KEYS = new Set([
  "apikey",
  "api_key",
  "deepseekapikey",
  "token",
  "authtoken",
  "access_token",
  "accesstoken",
  "refresh_token",
  "refreshtoken",
  "clientsecret",
  "privatekey",
  "credential",
  "credentials",
  "password",
  "secret",
  "authorization",
  "x-dsh-auth-token",
]);

export interface TaskExecutionOptions {
  mcpServer?: string;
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
  mcp_server?: string;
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
  let clean = message;
  const secret = typeof credential === "string" ? credential.trim() : credential?.token?.trim();
  if (secret && secret.length > 0) {
    clean = clean.split(secret).join("[redacted]");
  }
  clean = clean.replace(/Bearer\s+[\x21-\x7e]+/giu, "Bearer [redacted]");
  clean = clean.replace(/(x-dsh-auth-token\s*[:=]\s*)[\x21-\x7e]+/giu, "$1[redacted]");
  return clean;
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
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Task objective must be a non-empty string.");
  }
  return value;
}

export function validateIsoTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || Number.isNaN(Date.parse(value))) {
    throw new Error(`Invalid task ${field} timestamp.`);
  }
  return value;
}

export function validatePositiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Task ${field} must be a positive integer.`);
  }
  return value;
}

export function validateNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Task ${field} must be a non-negative integer.`);
  }
  return value;
}

export function validateExecutionOptions(
  raw: unknown,
  config = new ModelConfig(),
  hasWorkspace = false,
): TaskExecutionOptions {
  if (raw !== undefined && !isRecord(raw)) {
    throw new Error("Task execution options must be an object.");
  }
  assertNoSecretFields(raw, "options");
  const source = raw ?? {};

  const modelValue = source.model ?? config.model;
  if (typeof modelValue !== "string" || !Object.values(VALID_MODELS).includes(modelValue as ModelId)) {
    throw new Error(`Invalid task model: ${String(modelValue)}.`);
  }
  const thinkingValue = source.thinking_enabled ?? source.thinkingEnabled ?? config.thinkingEnabled;
  if (typeof thinkingValue !== "boolean") {
    throw new Error("Task thinkingEnabled must be a boolean.");
  }
  const effortValue = source.reasoning_effort ?? source.reasoningEffort ?? config.reasoningEffort;
  if (!isReasoningEffort(effortValue)) {
    throw new Error("Task reasoningEffort must be 'low', 'high', or 'max'.");
  }
  const webModeValue = source.web_mode ?? source.webMode ?? "auto";
  if (typeof webModeValue !== "string" || !VALID_WEB_MODES.includes(webModeValue as WebMode)) {
    throw new Error("Task webMode must be 'auto', 'on', or 'off'.");
  }
  const toaValue = source.toa ?? false;
  if (typeof toaValue !== "boolean") {
    throw new Error("Task toa option must be a boolean.");
  }
  const workersValue = source.toa_workers ?? source.toaWorkers ?? 2;
  if (workersValue !== 1 && workersValue !== 2) {
    throw new Error("ToA workers must be 1 or 2.");
  }
  const budgetValue = source.toa_token_budget ?? source.toaTokenBudget ?? config.toaTokenBudget;
  if (typeof budgetValue !== "number" || !Number.isInteger(budgetValue) || budgetValue < 1_000 || budgetValue > 16_000) {
    throw new Error("ToA token budget must be between 1000 and 16000.");
  }
  const timeoutValue = source.toa_timeout ?? source.toaTimeout ?? config.toaTimeout;
  if (typeof timeoutValue !== "number" || !Number.isInteger(timeoutValue) || timeoutValue < 30 || timeoutValue > 180) {
    throw new Error("ToA timeout must be between 30 and 180 seconds.");
  }
  const localValue = source.local ?? hasWorkspace;
  if (typeof localValue !== "boolean") {
    throw new Error("Task local option must be a boolean.");
  }
  const mcpServer = source.mcp_server ?? source.mcpServer;
  if (mcpServer !== undefined && !isMcpServerName(mcpServer)) throw new Error("Invalid MCP server name.");
  const commandsValue = source.commands_enabled ?? source.commandsEnabled ?? false;
  if (typeof commandsValue !== "boolean") {
    throw new Error("Task commandsEnabled option must be a boolean.");
  }
  const streamValue = source.stream ?? false;
  if (typeof streamValue !== "boolean") {
    throw new Error("Task stream option must be a boolean.");
  }
  const imageCount = validateNonNegativeInt(source.image_count ?? source.imageCount ?? 0, "imageCount");
  const historyLength = validateNonNegativeInt(source.history_length ?? source.historyLength ?? 0, "historyLength");

  if (toaValue && localValue) {
    throw new Error("Local workspace mode cannot be used with Tree of Agents.");
  }
  if (commandsValue && !localValue) {
    throw new Error("Command execution requires local workspace mode.");
  }
  return {
    model: modelValue as ModelId,
    thinkingEnabled: thinkingValue,
    reasoningEffort: effortValue,
    webMode: webModeValue as WebMode,
    toa: toaValue,
    toaWorkers: workersValue,
    toaTokenBudget: budgetValue,
    toaTimeout: timeoutValue,
    local: localValue,
    ...(mcpServer !== undefined ? { mcpServer } : {}),
    commandsEnabled: commandsValue,
    stream: streamValue,
    imageCount,
    historyLength,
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
    ...(options.mcpServer ? { mcp_server: options.mcpServer } : {}),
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
  if (typeof id !== "string" || !id.trim() || id.length > 128) {
    throw new Error("Invalid task record id.");
  }
  const objective = validateObjective(raw.objective);
  const sessionId = validateSessionId(raw.session_id ?? raw.sessionId);
  const workspaceRaw = raw.workspace;
  let workspace: string | undefined;
  if (workspaceRaw !== undefined) {
    if (typeof workspaceRaw !== "string" || !workspaceRaw.trim()) {
      throw new Error("Invalid task record workspace.");
    }
    workspace = workspaceRaw;
  }
  const options = validateExecutionOptions(raw.options, undefined, workspace !== undefined);
  if (options.local && !workspace) {
    throw new Error("Local task records require an authorized workspace.");
  }
  if (!options.local && workspace !== undefined) {
    throw new Error("Non-local task records cannot include a workspace.");
  }
  const status = raw.status;
  if (typeof status !== "string" || !TASK_STATUSES.includes(status as TaskStatus)) {
    throw new Error(`Invalid task status: ${String(status)}.`);
  }
  const revision = validatePositiveInt(raw.revision, "revision");
  const createdAt = validateIsoTimestamp(raw.created_at ?? raw.createdAt, "createdAt");
  const updatedAt = validateIsoTimestamp(raw.updated_at ?? raw.updatedAt, "updatedAt");
  if (Date.parse(updatedAt) < Date.parse(createdAt)) {
    throw new Error("Task updatedAt cannot be earlier than createdAt.");
  }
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
  const mode = raw.mode;
  if (mode !== undefined && mode !== "single" && mode !== "toa") {
    throw new Error(`Invalid task mode: ${String(mode)}.`);
  }
  const partial = raw.partial;
  if (partial !== undefined && typeof partial !== "boolean") {
    throw new Error("Invalid task partial flag.");
  }
  const error = raw.error;
  if (error !== undefined && typeof error !== "string") {
    throw new Error("Invalid task error message.");
  }
  const runtimeId = raw.runtime_id ?? raw.runtimeId;
  if (runtimeId !== undefined && (typeof runtimeId !== "string" || !runtimeId.trim())) {
    throw new Error("Invalid task runtime_id.");
  }
  const runtimePid = raw.runtime_pid;
  if (runtimePid !== undefined && (typeof runtimePid !== "number"
    || !Number.isInteger(runtimePid) || runtimePid <= 0 || runtimePid > 0x7fffffff)) {
    throw new Error("Invalid task runtime_pid.");
  }
  return {
    schema_version: TASK_STORE_VERSION,
    id,
    objective,
    ...(sessionId ? { session_id: sessionId } : {}),
    ...(workspace ? { workspace } : {}),
    options: toStoredOptions(options),
    status: status as TaskStatus,
    revision,
    created_at: createdAt,
    updated_at: updatedAt,
    ...(endedAt ? { ended_at: endedAt } : {}),
    ...(completedAt ? { completed_at: completedAt } : {}),
    ...(mode ? { mode } : {}),
    ...(partial !== undefined ? { partial } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(runtimeId ? { runtime_id: runtimeId } : {}),
    ...(runtimePid !== undefined ? { runtime_pid: runtimePid } : {}),
  };
}

export function toPublicRecord(stored: StoredTaskRecord, isRunning: boolean): TaskRecord {
  const interrupted = stored.status === "running" && !isRunning;
  const status: TaskStatus = interrupted ? "interrupted" : stored.status;
  const endedAt = stored.ended_at ?? (status !== "running" ? stored.updated_at : undefined);
  return {
    id: stored.id,
    objective: stored.objective,
    ...(stored.session_id ? { sessionId: stored.session_id } : {}),
    ...(stored.workspace ? { workspace: stored.workspace } : {}),
    options: {
      model: stored.options.model,
      thinkingEnabled: stored.options.thinking_enabled,
      reasoningEffort: stored.options.reasoning_effort,
      webMode: stored.options.web_mode,
      toa: stored.options.toa,
      toaWorkers: stored.options.toa_workers,
      toaTokenBudget: stored.options.toa_token_budget,
      toaTimeout: stored.options.toa_timeout,
      local: stored.options.local,
      ...(stored.options.mcp_server ? { mcpServer: stored.options.mcp_server } : {}),
      commandsEnabled: stored.options.commands_enabled,
      stream: stored.options.stream,
      imageCount: stored.options.image_count,
      historyLength: stored.options.history_length,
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
