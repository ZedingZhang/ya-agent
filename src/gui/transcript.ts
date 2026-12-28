import type { CommandResult } from "../commands";
import type { FileChange } from "../file-diff";
import { isRecord } from "../guards";
import type { LocalActivity } from "../local-tools";
import type { SelectedImage } from "./shared";

export const BOT_PAGE_SIZE = 50;
export const BOT_CHANGE_PAGE_SIZE = 50;

export interface ArchivedChangeCursor {
  seq: number;
  position: number;
}

export type ChangeSummary = Pick<FileChange, "id" | "path" | "operation" | "additions" | "deletions">;

export interface ArchivedChangeSummary extends ChangeSummary, ArchivedChangeCursor {
  turnId: string;
}

export interface ArchivedChangePage {
  changes: ArchivedChangeSummary[];
  cursor?: ArchivedChangeCursor;
}

export type CommittedActivity = LocalActivity & { id?: string };

export interface ConversationCommand {
  id: string;
  command: string;
  cwd: string;
  stdout: string;
  stderr: string;
  result?: CommandResult;
}

/** One thing that happened during a turn. Commands and changes are kept in their own lists. */
export type TurnStep =
  | { kind: "text"; text: string }
  | { kind: "read"; paths: string[] }
  | { kind: "command" | "change"; id: string }
  | { kind: "action"; operation: LocalActivity["operation"]; paths: string[]; status: "success" | "denied" | "error" };

export interface ConversationTurn {
  createdAt?: number;
  turnId?: string;
  committedActivities?: CommittedActivity[];
  taskId?: string;
  task: string;
  images: SelectedImage[];
  answer: string;
  status: "running" | "complete" | "error" | "interrupted";
  /** Set on turns that an earlier version answered with Tree of Agents while a worker report was missing. */
  partial?: boolean;
  commands: ConversationCommand[];
  changes: FileChange[];
  /** What happened before the answer, in order. Missing on turns that an earlier version saved. */
  steps?: TurnStep[];
  durationMs?: number;
  /** What the provider counted for the whole turn. */
  tokens?: { input: number; output: number };
}

export interface BotMetadata {
  id: string;
  title: string;
  instructions: string;
  updatedAt: number;
  draft: string;
  activities: CommittedActivity[];
  pinned?: boolean;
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

export function validChangeSummary(value: unknown): value is ChangeSummary & Record<string, unknown> {
  return isRecord(value) && typeof value.id === "string" && typeof value.path === "string"
    && (value.operation === "create" || value.operation === "write" || value.operation === "edit")
    && [value.additions, value.deletions].every((count) => count === null || (Number.isSafeInteger(count) && Number(count) >= 0));
}

export function validSavedFileChange(value: unknown): value is FileChange {
  if (!validChangeSummary(value) || typeof value.truncated !== "boolean"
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

function validSavedStep(value: unknown): value is TurnStep {
  if (!isRecord(value)) return false;
  const paths = Array.isArray(value.paths) && value.paths.every((path) => typeof path === "string");
  switch (value.kind) {
    case "text": return typeof value.text === "string";
    case "read": return paths;
    case "command": case "change": return typeof value.id === "string";
    case "action": return paths && typeof value.operation === "string" && ["success", "denied", "error"].includes(String(value.status));
    default: return false;
  }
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
    commands: Array.isArray(turn.commands) ? turn.commands.filter(validSavedCommand) : [],
    changes: Array.isArray(turn.changes) ? turn.changes.filter(validSavedFileChange) : [],
    ...(Array.isArray(turn.steps) ? { steps: turn.steps.filter(validSavedStep) } : {}),
    ...(typeof turn.durationMs === "number" && Number.isFinite(turn.durationMs) ? { durationMs: turn.durationMs } : {}),
    ...(isRecord(turn.tokens) && Number.isSafeInteger(turn.tokens.input) && Number.isSafeInteger(turn.tokens.output)
      ? { tokens: { input: Number(turn.tokens.input), output: Number(turn.tokens.output) } } : {}),
  };
}
