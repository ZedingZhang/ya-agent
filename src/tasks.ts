import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWriteFileSync, expandHome } from "./fs-utils";
import { isRecord } from "./guards";
import { ModelConfig, dataHome } from "./config";
import type { TaskWorkspace } from "./local";
import type { HistoryEntry } from "./history";
import { isProcessAlive, withTaskStoreLock, withTaskStoreLockAsync } from "./task-store-lock";
import {
  TASK_STORE_VERSION,
  assertNoSecretFields,
  nextTimestamp,
  parseStoredRecord,
  redactSecrets,
  toPublicRecord,
  toStoredOptions,
  validateExecutionOptions,
  validateObjective,
  validatePositiveInt,
  validateSessionId,
  validateWorkspaceIdentity,
  type StoredTaskRecord,
  type StoredTaskStore,
  type TaskExecutionOptions,
  type TaskRecord,
  type TaskStatus,
} from "./task-records";

export {
  ACTIVE_TASK_STATUSES,
  TASK_STATUSES,
  TASK_STORE_VERSION,
  TERMINAL_TASK_STATUSES,
  redactSecrets,
  validateWorkspaceIdentity,
  type TaskExecutionOptions,
  type TaskRecord,
  type TaskStatus,
} from "./task-records";

export interface CreateTaskInput {
  objective: string;
  sessionId?: string;
  workspace?: string;
  config?: ModelConfig;
  options?: Partial<TaskExecutionOptions>;
}

export interface TransitionTaskInput {
  expectedRevision?: number;
  mode?: "single" | "toa";
  partial?: boolean;
  error?: string;
}

interface PendingFinish {
  file: string;
  id: string;
  status: "completed" | "failed" | "cancelled";
  details: TransitionTaskInput & { expectedRevision: number };
}

export interface ListTasksOptions {
  status?: TaskStatus | readonly TaskStatus[];
  sessionId?: string;
  workspace?: string;
}

export interface TaskStoreOptions {
  path?: string;
  runtimeId?: string;
  now?: () => Date;
  reconcileOnStartup?: boolean;
  writeFile?: (path: string, content: string) => void;
}

export class TaskTransitionError extends Error {
  override readonly name = "TaskTransitionError";
}

export class StaleTaskRecordError extends Error {
  override readonly name = "StaleTaskRecordError";
}

export function tasksPath(): string {
  return join(dataHome(), "tasks.json");
}

export class TaskStore {
  readonly runtimeId: string;
  private readonly customPath?: string;
  private readonly now: () => Date;
  private readonly customWriteFile?: (path: string, content: string) => void;
  private readonly activeTaskIds = new Set<string>();
  private pendingFinish?: PendingFinish;

  constructor(options: TaskStoreOptions = {}) {
    this.customPath = options.path ? resolve(options.path) : undefined;
    this.runtimeId = options.runtimeId?.trim() || randomUUID();
    this.now = options.now ?? (() => new Date());
    this.customWriteFile = options.writeFile;
    if (options.reconcileOnStartup !== false) {
      this.reconcileInterrupted();
    }
  }

  get path(): string {
    return this.customPath ?? tasksPath();
  }

  private isRecordActive(record: StoredTaskRecord): boolean {
    return record.status === "running"
      && record.runtime_id === this.runtimeId
      && this.activeTaskIds.has(record.id);
  }

  private isRecordRunning(record: StoredTaskRecord): boolean {
    return this.isRecordActive(record) || (record.status === "running"
      && record.runtime_id !== undefined && record.runtime_pid !== undefined
      && record.runtime_pid !== process.pid && isProcessAlive(record.runtime_pid));
  }

  private isRecordStale(record: StoredTaskRecord): boolean {
    return record.status === "running" && !this.isRecordRunning(record);
  }

  private readStoreFile(file = this.path): StoredTaskRecord[] {
    if (!existsSync(file)) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not load Ya task store from "${file}": ${reason}`, { cause: error });
    }
    if (!isRecord(parsed) || parsed.version !== TASK_STORE_VERSION || !Array.isArray(parsed.tasks)) {
      throw new Error(`Invalid Ya task store format in "${file}". Expected version ${TASK_STORE_VERSION}.`);
    }
    const ids = new Set<string>();
    return parsed.tasks.map((entry) => {
      const record = parseStoredRecord(entry);
      if (ids.has(record.id)) throw new Error(`Duplicate task ID "${record.id}" in task store.`);
      ids.add(record.id);
      return record;
    });
  }

  private writeStoreFile(file: string, tasks: readonly StoredTaskRecord[]): void {
    const envelope: StoredTaskStore = {
      version: TASK_STORE_VERSION,
      tasks: [...tasks],
    };
    const payload = `${JSON.stringify(envelope, null, 2)}\n`;
    atomicWriteFileSync(file, payload, {
      mode: 0o600,
      flag: "wx",
      ensureDir: false,
      ...(this.customWriteFile ? { write: (temporary, content) => this.customWriteFile!(temporary, String(content)) } : {}),
    });
  }

  private mutateStore<T>(action: (file: string, records: StoredTaskRecord[]) => T, file = this.path): T {
    return withTaskStoreLock(file, () => action(file, this.readStoreFile(file)));
  }

  private finishRecord(
    current: StoredTaskRecord,
    status: Exclude<TaskStatus, "running">,
    details: { endedAt?: string; mode?: "single" | "toa"; partial?: boolean; error?: string } = {},
  ): StoredTaskRecord {
    const timestamp = nextTimestamp(this.now, current.updated_at);
    const { runtime_id: _runtimeId, runtime_pid: _runtimePid, ...rest } = current;
    return {
      ...rest,
      status,
      revision: current.revision + 1,
      updated_at: timestamp,
      ended_at: details.endedAt ?? timestamp,
      ...(status === "completed" ? { completed_at: timestamp } : {}),
      ...(details.mode ? { mode: details.mode } : {}),
      ...(details.partial !== undefined ? { partial: details.partial } : {}),
      ...(details.error ? { error: details.error } : {}),
    };
  }

  private interruptStaleRecords(records: readonly StoredTaskRecord[]): { records: StoredTaskRecord[]; changed: boolean } {
    let changed = false;
    const updated = records.map((record) => {
      if (!this.isRecordStale(record)) return record;
      changed = true;
      return this.finishRecord(record, "interrupted", { endedAt: record.ended_at });
    });
    return { records: updated, changed };
  }

  /** Classifies records without a live owner as interrupted. Does not start or resume task execution. */
  reconcileInterrupted(): TaskRecord[] {
    const file = this.path;
    let records = this.readStoreFile(file);
    if (records.some((record) => this.isRecordStale(record))) {
      records = this.mutateStore((path, current) => {
        const { records: updated, changed } = this.interruptStaleRecords(current);
        if (changed) this.writeStoreFile(path, updated);
        return updated;
      }, file);
    }
    return records.filter((record) => record.status === "interrupted").map((record) => toPublicRecord(record, false));
  }

  create(input: CreateTaskInput, taskWorkspace?: TaskWorkspace): TaskRecord {
    assertNoSecretFields(input, "createTask");
    const objective = validateObjective(input.objective);
    const sessionId = validateSessionId(input.sessionId);
    // The desktop worker verified this grant before starting the task. Touching
    // its mount synchronously here would block the Electron main process.
    const workspace = input.workspace !== undefined ? validateWorkspaceIdentity(input.workspace)
      : taskWorkspace && (taskWorkspace.folderScoped ? taskWorkspace.root : validateWorkspaceIdentity(taskWorkspace.root));
    const options = validateExecutionOptions(
      { ...input.options, ...(workspace !== undefined && input.options?.local === undefined ? { local: true } : {}) },
      input.config,
      workspace !== undefined,
    );
    if (options.local && !workspace) throw new Error("Local workspace tasks require a validated workspace directory.");
    if (!options.local && workspace !== undefined) throw new Error("Non-local tasks cannot specify a workspace directory.");

    return this.mutateStore((file, records) => {
      const existing = this.retryPendingFinish(file, records);
      if (existing.some((record) => this.isRecordActive(record))) throw new Error("A task is already running.");
      const { records: baseRecords } = this.interruptStaleRecords(existing);
      let id = randomUUID();
      while (baseRecords.some((record) => record.id === id)) id = randomUUID();
      const timestamp = nextTimestamp(this.now);
      const stored: StoredTaskRecord = {
        schema_version: TASK_STORE_VERSION,
        id,
        objective,
        ...(sessionId ? { session_id: sessionId } : {}),
        ...(workspace ? { workspace } : {}),
        options: toStoredOptions(options),
        status: "running",
        revision: 1,
        created_at: timestamp,
        updated_at: timestamp,
        runtime_id: this.runtimeId,
        runtime_pid: process.pid,
      };
      this.writeStoreFile(file, [...baseRecords, stored]);
      this.activeTaskIds.add(id);
      return toPublicRecord(stored, true);
    });
  }

  transition(id: string, nextStatus: Exclude<TaskStatus, "running">, details: TransitionTaskInput = {}): TaskRecord {
    const update = this.transitionMutation(id, nextStatus, details);
    return this.mutateStore((file, records) => update(file, records).record);
  }

  async finish(id: string, status: PendingFinish["status"], details: TransitionTaskInput): Promise<TaskRecord> {
    const file = this.path;
    const { expectedRevision, mode, partial, error } = details;
    assertNoSecretFields(details, "transitionTask");
    const safeDetails = { expectedRevision, mode, partial, error: typeof error === "string" ? redactSecrets(error) : error };
    const update = this.transitionMutation(id, status, safeDetails);
    try {
      return await withTaskStoreLockAsync(file, () => update(file, this.readStoreFile(file)).record);
    } catch (error) {
      if (expectedRevision !== undefined && this.activeTaskIds.has(id)
        && !(error instanceof StaleTaskRecordError) && !(error instanceof TaskTransitionError)) {
        // The execution has settled, but its final status has not been published.
        this.pendingFinish = { file, id, status, details: { ...safeDetails, expectedRevision } };
      }
      throw error;
    }
  }

  private retryPendingFinish(file: string, records: StoredTaskRecord[]): StoredTaskRecord[] {
    const pending = this.pendingFinish;
    if (!pending || pending.file !== file) return records;
    const current = records.find((record) => record.id === pending.id);
    if (current && this.isRecordActive(current) && current.runtime_pid === process.pid
      && current.revision === pending.details.expectedRevision) {
      // Called under create's lock; a failed write leaves the pending status in place.
      return this.transitionMutation(pending.id, pending.status, pending.details)(file, records).records;
    }

    // A newer revision, a different owner, or an already settled record wins.
    this.pendingFinish = undefined;
    if (!current || !this.isRecordActive(current)) this.activeTaskIds.delete(pending.id);
    return records;
  }

  private transitionMutation(id: string, nextStatus: Exclude<TaskStatus, "running">, details: TransitionTaskInput) {
    assertNoSecretFields(details, "transitionTask");
    if (typeof id !== "string" || !id.trim()) throw new Error("Task ID is required.");
    if (details.expectedRevision !== undefined) validatePositiveInt(details.expectedRevision, "expectedRevision");
    if (details.mode !== undefined && details.mode !== "single" && details.mode !== "toa") {
      throw new Error(`Invalid task mode: ${String(details.mode)}.`);
    }
    if (details.partial !== undefined && typeof details.partial !== "boolean") throw new Error("Invalid task partial flag.");
    if (details.error !== undefined && typeof details.error !== "string") throw new Error("Invalid task error message.");
    const sanitizedError = details.error !== undefined ? redactSecrets(details.error) : undefined;
    return (file: string, records: StoredTaskRecord[]) => {
      const index = records.findIndex((candidate) => candidate.id === id);
      if (index < 0) throw new Error(`Task record not found: ${id}`);
      const current = records[index]!;
      if (details.expectedRevision !== undefined) {
        if (current.revision !== details.expectedRevision) {
          throw new StaleTaskRecordError(
            `Stale task record update for ${id}: expected revision ${details.expectedRevision}, current revision is ${current.revision}.`,
          );
        }
      }
      if (current.status !== "running" || !["completed", "failed", "cancelled", "interrupted"].includes(nextStatus)) {
        throw new TaskTransitionError(
          `Invalid task status transition for ${id}: cannot transition from "${current.status}" to "${nextStatus}".`,
        );
      }
      if (nextStatus !== "interrupted" && !this.isRecordActive(current)) {
        throw new StaleTaskRecordError(`Stale task record update for ${id}: task is no longer active in this runtime.`);
      }
      const updated = this.finishRecord(current, nextStatus, {
        mode: details.mode,
        partial: details.partial,
        error: sanitizedError,
      });
      const nextRecords = [...records];
      nextRecords[index] = updated;
      this.writeStoreFile(file, nextRecords);
      this.activeTaskIds.delete(id);
      if (this.pendingFinish?.file === file && this.pendingFinish.id === id) this.pendingFinish = undefined;
      return { record: toPublicRecord(updated, false), records: nextRecords };
    };
  }

  read(id: string): TaskRecord | undefined {
    return this.get(id);
  }

  historyEntries(): HistoryEntry[] {
    return this.readStoreFile().filter((record) => record.status !== "running").map((record) => ({
      id: record.id,
      timestamp: Date.parse(record.created_at),
      bytes: Buffer.byteLength(JSON.stringify(record, null, 2)),
    }));
  }

  deleteHistory(ids: readonly string[]): number {
    const selected = new Set(ids);
    return this.mutateStore((file, records) => {
      const kept = records.filter((record) => record.status === "running" || !selected.has(record.id));
      if (kept.length !== records.length) this.writeStoreFile(file, kept);
      return records.length - kept.length;
    });
  }

  get(id: string): TaskRecord | undefined {
    if (typeof id !== "string" || !id.trim()) return undefined;
    const record = this.readStoreFile().find((candidate) => candidate.id === id);
    return record ? toPublicRecord(record, this.isRecordRunning(record)) : undefined;
  }

  list(options: ListTasksOptions = {}): TaskRecord[] {
    const allowed = options.status === undefined ? undefined
      : new Set<TaskStatus>(Array.isArray(options.status) ? options.status : [options.status]);
    let normalizedWorkspace: string | undefined;
    if (options.workspace !== undefined) {
      try { normalizedWorkspace = validateWorkspaceIdentity(options.workspace); }
      catch { normalizedWorkspace = resolve(expandHome(options.workspace)); }
    }
    return this.readStoreFile()
      .map((record) => toPublicRecord(record, this.isRecordRunning(record)))
      .filter((record) =>
        (!allowed || allowed.has(record.status))
        && (options.sessionId === undefined || record.sessionId === options.sessionId)
        && (options.workspace === undefined || record.workspace === options.workspace || record.workspace === normalizedWorkspace),
      );
  }
}
