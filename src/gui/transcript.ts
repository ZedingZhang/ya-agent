import type { CommandResult } from "../commands";
import type { FileChange } from "../file-diff";
import { isRecord } from "../guards";
import type { LocalActivity } from "../local-tools";
import type { ToaWorkerState } from "../types";
import type { SelectedImage } from "./shared";

export const BOT_PAGE_SIZE = 50;

export type CommittedActivity = LocalActivity & { id?: string };

export interface ConversationCommand {
  id: string;
  command: string;
  cwd: string;
  stdout: string;
  stderr: string;
  result?: CommandResult;
}

export interface ConversationTurn {
  createdAt?: number;
  turnId?: string;
  committedActivities?: CommittedActivity[];
  taskId?: string;
  task: string;
  images: SelectedImage[];
  answer: string;
  status: "running" | "complete" | "error" | "interrupted";
  partial?: boolean;
  workers?: ToaWorkerState[];
  commands: ConversationCommand[];
  changes: FileChange[];
}

export interface BotMetadata {
  id: string;
  title: string;
  instructions: string;
  updatedAt: number;
  draft: string;
  activities: CommittedActivity[];
}

export interface BotIndex {
  activeId: string;
  sidebarCollapsed: boolean;
  bots: Array<BotMetadata & { turnCount: number }>;
}

export interface BotPage {
  before?: number;
  turns: ConversationTurn[];
  olderChangePaths: string[];
  hasEarlierAnswer: boolean;
}

export interface BotUpdate {
  profile: BotMetadata;
  turns: ConversationTurn[];
}

export interface HistoryUpdate {
  activeId: string;
  sidebarCollapsed: boolean;
  bots: BotUpdate[];
}

export function validSavedCommand(value: unknown): value is ConversationCommand {
  if (!isRecord(value) || ![value.id, value.command, value.cwd, value.stdout, value.stderr].every((part) => typeof part === "string")) return false;
  if (value.result === undefined) return true;
  const result = value.result;
  return isRecord(result) && ["success", "failed", "timed_out", "cancelled", "error"].includes(String(result.status))
    && (result.exitCode === null || typeof result.exitCode === "number") && typeof result.durationMs === "number"
    && typeof result.stdout === "string" && typeof result.stderr === "string"
    && typeof result.stdoutTruncated === "boolean" && typeof result.stderrTruncated === "boolean"
    && (result.error === undefined || typeof result.error === "string");
}

export function validSavedFileChange(value: unknown): value is FileChange {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.path !== "string"
    || !["create", "write", "edit"].includes(String(value.operation)) || typeof value.truncated !== "boolean"
    || ![value.additions, value.deletions].every((count) => count === null || (Number.isSafeInteger(count) && Number(count) >= 0))
    || !Array.isArray(value.hunks)) return false;
  let lines = 0;
  let characters = 0;
  for (const hunk of value.hunks) {
    if (!isRecord(hunk) || ![hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines].every((count) => Number.isSafeInteger(count) && Number(count) >= 0)
      || !Array.isArray(hunk.lines) || hunk.lines.length === 0) return false;
    for (const line of hunk.lines) {
      if (typeof line !== "string" || !/^[ +\-\\]/u.test(line)) return false;
      lines += 1;
      characters += line.length;
    }
  }
  return lines <= 2_000 && characters <= 128 * 1_024;
}

export function savedActivities(value: unknown): CommittedActivity[] {
  return Array.isArray(value) ? value.filter((activity): activity is CommittedActivity =>
    isRecord(activity) && typeof activity.operation === "string" && typeof activity.status === "string"
    && Array.isArray(activity.paths) && activity.paths.every((path) => typeof path === "string")
    && (activity.auditWarning === undefined || typeof activity.auditWarning === "string")
    && (activity.auditError === undefined || typeof activity.auditError === "string")) : [];
}

export function readSavedTurn(turn: unknown): ConversationTurn | undefined {
  if (!isRecord(turn) || typeof turn.task !== "string" || typeof turn.answer !== "string"
    || !["running", "complete", "error", "interrupted"].includes(String(turn.status))) return undefined;
  const images = Array.isArray(turn.images) ? turn.images.filter((image): image is SelectedImage =>
    isRecord(image) && typeof image.id === "string" && typeof image.name === "string"
    && typeof image.size === "number" && typeof image.mimeType === "string") : [];
  const workers: ToaWorkerState[] = [];
  for (const worker of Array.isArray(turn.workers) ? turn.workers.slice(0, 2) : []) {
    if (!isRecord(worker)) continue;
    const { role, status } = worker;
    if ((role === "evidence" || role === "risk") && (status === "completed" || status === "failed" || status === "timed_out")) {
      workers.push({ role, status });
    }
  }
  return {
    ...(typeof turn.createdAt === "number" && Number.isFinite(new Date(turn.createdAt).getTime()) ? { createdAt: turn.createdAt } : {}),
    ...(typeof turn.turnId === "string" ? { turnId: turn.turnId } : {}),
    ...(Array.isArray(turn.committedActivities) ? { committedActivities: savedActivities(turn.committedActivities) } : {}),
    ...(typeof turn.taskId === "string" && turn.taskId.trim() ? { taskId: turn.taskId.trim() } : {}),
    task: turn.task,
    answer: turn.answer,
    images,
    status: turn.status as ConversationTurn["status"],
    partial: turn.partial === true,
    ...(workers.length ? { workers } : {}),
    commands: Array.isArray(turn.commands) ? turn.commands.filter(validSavedCommand) : [],
    changes: Array.isArray(turn.changes) ? turn.changes.filter(validSavedFileChange) : [],
  };
}
