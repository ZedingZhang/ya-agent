import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auditHistoryEntries, deleteAuditHistory } from "./audit-log";
import { dataHome } from "./config";
import { deleteSessions, sessionEntries } from "./sessions";

export const STORED_HISTORY_KINDS = ["sessions", "audit"] as const;
export type StoredHistoryKind = (typeof STORED_HISTORY_KINDS)[number];

/** Metadata for the storage manager. Record contents stay in their owning store. */
export interface HistoryEntry {
  id: string;
  timestamp: number | null;
  bytes: number;
}

export function listStoredHistory(kind: StoredHistoryKind): HistoryEntry[] {
  return kind === "sessions" ? sessionEntries() : auditHistoryEntries();
}

/** Start dates in the task records that Ya 0.8.0 and earlier kept. Desktop turns from before that have no date of their own. */
export function legacyTaskDates(): Array<{ id: string; timestamp: number }> {
  const { tasks } = JSON.parse(readFileSync(join(dataHome(), "tasks.json"), "utf8")) as { tasks: Array<{ id: string; created_at: string }> };
  return tasks.map((task) => ({ id: task.id, timestamp: Date.parse(task.created_at) }));
}

export function deleteStoredHistory(kind: StoredHistoryKind, ids: readonly string[]): number {
  return kind === "sessions" ? deleteSessions(ids) : deleteAuditHistory(ids);
}
