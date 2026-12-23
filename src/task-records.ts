import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { expandHome } from "./fs-utils";
import { isMcpServerList } from "./mcp-config";
import { isRecord } from "./guards";
import { ModelConfig, VALID_MODELS, isReasoningEffort, type ModelId, type ReasoningEffort } from "./config";
import type { DeepSeekCredential } from "./credentials";
import type { WebMode } from "./types";

/*
 * Task record schema: the camelCase shape used in memory, its validation, and
 * the snake_case shape of tasks.json. TaskStore (tasks.ts)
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
  error?: string;
}

/** A record with the process that runs it. Only the store sees that. */
export interface StoredTaskRecord extends TaskRecord {
  runtimeId?: string;
  runtimePid?: number;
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
  const local = assertBoolean(source.local ?? hasWorkspace, "Task local option must be a boolean.");
  // Records written before several servers were allowed hold a single mcp_server name.
  const legacyMcpServer = opt("mcp_server", "mcpServer");
  const mcpServers = opt("mcp_servers", "mcpServers", legacyMcpServer === undefined ? undefined : [legacyMcpServer]);
  if (mcpServers !== undefined && !isMcpServerList(mcpServers)) throw new Error("Invalid MCP server selection.");
  const commandsEnabled = assertBoolean(opt("commands_enabled", "commandsEnabled", false), "Task commandsEnabled option must be a boolean.");
  const stream = assertBoolean(source.stream ?? false, "Task stream option must be a boolean.");
  const imageCount = validateNonNegativeInt(opt("image_count", "imageCount", 0), "imageCount");
  const historyLength = validateNonNegativeInt(opt("history_length", "historyLength", 0), "historyLength");

  if (commandsEnabled && !local) throw new Error("Command execution requires local workspace mode.");
  return {
    model, thinkingEnabled, reasoningEffort: effortValue, webMode,
    local,
    ...(mcpServers !== undefined ? { mcpServers: [...mcpServers] } : {}),
    commandsEnabled, stream, imageCount, historyLength,
  };
}

function snakeKeys(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`), child]));
}

/** The shape of a record in tasks.json. */
export function toStoredRecord(record: StoredTaskRecord): Record<string, unknown> & { options: Record<string, unknown> } {
  return { schema_version: TASK_STORE_VERSION, ...snakeKeys(record), options: snakeKeys(record.options) };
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
  if (raw.error !== undefined && typeof raw.error !== "string") throw new Error("Invalid task error message.");
  const runtimeId = raw.runtime_id ?? raw.runtimeId;
  const normalizedRuntimeId = runtimeId === undefined ? undefined : assertNonEmptyString(runtimeId, "Invalid task runtime_id.");
  const runtimePid = raw.runtime_pid === undefined ? undefined : assertIntRange(raw.runtime_pid, 1, 0x7fffffff, "Invalid task runtime_pid.");
  return {
    id,
    objective,
    ...(sessionId ? { sessionId } : {}),
    ...(workspace ? { workspace } : {}),
    options,
    status,
    revision,
    createdAt,
    updatedAt,
    ...(endedAt ? { endedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
    ...(raw.error !== undefined ? { error: raw.error } : {}),
    ...(normalizedRuntimeId ? { runtimeId: normalizedRuntimeId } : {}),
    ...(runtimePid !== undefined ? { runtimePid } : {}),
  };
}

export function toPublicRecord({ runtimeId: _id, runtimePid: _pid, ...record }: StoredTaskRecord, isRunning: boolean): TaskRecord {
  const status: TaskStatus = record.status === "running" && !isRunning ? "interrupted" : record.status;
  const endedAt = record.endedAt ?? (status !== "running" ? record.updatedAt : undefined);
  return { ...record, status, ...(endedAt ? { endedAt } : {}) };
}

export function nextTimestamp(now: () => Date, minimumIso?: string): string {
  const currentMs = now().getTime();
  const minimumMs = minimumIso ? Date.parse(minimumIso) : Number.NaN;
  const timestampMs = Number.isFinite(minimumMs) ? Math.max(currentMs, minimumMs) : currentMs;
  return new Date(timestampMs).toISOString();
}
