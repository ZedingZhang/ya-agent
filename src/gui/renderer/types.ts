import type { CommandEvent, CommandResult } from "../../commands";
import type { FileChange } from "../../file-diff";
import type { HistoryEntry, StoredHistoryKind } from "../../history";
import type { LocalAction, LocalActivity } from "../../local-tools";
import type { MemoryCard, MemoryKind, MemoryMatch, MemoryStatus } from "../../memory";
import type { BotMetadata, BotPage } from "../transcript";
import type { TodoItem } from "../../todos";
import type { ConversationMessage, ImageDetail, WebMode } from "../../types";
import type { Language } from "../controller";
import type {
  AppState,
  ApprovalAction,
  CommittedOutcome,
  FolderAccess,
  RendererTaskOptions,
  SelectedImage,
  WorkspaceModelSelection,
  YaBridge,
} from "../shared";

export type {
  AppState,
  CommandEvent,
  CommandResult,
  CommittedOutcome,
  ConversationMessage,
  FileChange,
  FolderAccess,
  HistoryEntry,
  ImageDetail,
  Language,
  LocalAction,
  LocalActivity,
  MemoryCard,
  MemoryKind,
  MemoryMatch,
  MemoryStatus,
  RendererTaskOptions,
  SelectedImage,
  StoredHistoryKind,
  TodoItem,
  WebMode,
  WorkspaceModelSelection,
  YaBridge,
};

export type ShellCommandEvent = CommandEvent;

export type { CommittedActivity, ConversationCommand, ConversationTurn } from "../transcript";
export type MemoryView = { cards: MemoryCard[] } | { error: string };

export interface DesktopBot extends BotMetadata, BotPage {
  turnCount: number;
  olderChanges?: FileChange[];
  olderChangesRequest?: Promise<FileChange[]>;
  expandedHistory?: boolean;
}

export type BotFields = Pick<DesktopBot, "title" | "instructions">;

export type AppPage = "workspace" | "memory" | "settings";
export type DrawerPage = "files" | "changes" | "activity";
export type SettingsTab = "general" | "providers" | "storage" | "shortcuts" | "about";
export const SETTINGS_TABS: readonly SettingsTab[] = ["general", "providers", "storage", "shortcuts", "about"];

export interface PendingActionState {
  id: string;
  action: ApprovalAction;
  responding?: boolean;
}

export interface CommandLogEntry {
  summary: HTMLElement;
  stdout: HTMLElement;
  stderr: HTMLElement;
  command: string;
  cwd: string;
}

export interface SettingsSearchItem {
  id: string;
  kind: "page" | "setting";
  tab: SettingsTab;
  target?: string;
  title: string;
  pageLabel: string;
  keywords: string;
}

export type StorageItem = HistoryEntry;

export interface DiffDisplayLine {
  kind: "hunk" | "addition" | "deletion" | "context" | "note";
  oldLine?: number;
  newLine?: number;
  marker?: string;
  text: string;
}
