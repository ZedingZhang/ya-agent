import type { ModelId, ReasoningEffort } from "../config";
import type { CommandEvent } from "../commands";
import type { FileChange } from "../file-diff";
import type { HistoryEntry, StoredHistoryKind } from "../history";
import type { ApprovalDecision, LocalAction, LocalActivity } from "../local-tools";
import type { MemoryCard, MemoryKind, MemoryMatch, MemoryStatus } from "../memory";
import type { RunResult } from "../orchestrator";
import type { TodoItem } from "../todos";
import type { BotIndex, BotPage, ConversationTurn, HistoryUpdate } from "./transcript";
import type { BotProfile, ConversationMessage, ImageDetail, SubagentProgress, WebMode } from "../types";
import type { Language } from "./controller";

export interface SerializedConfig {
  model: ModelId;
  thinkingEnabled: boolean;
  reasoningEffort: ReasoningEffort;
}

export interface AppState {
  mcpServers?: string[];
  mcpConfigError?: string;
  version: string;
  platform: NodeJS.Platform;
  language: Language;
  workspace?: string;
  validWorkspace?: string;
  folderSessionOnly?: boolean;
  folderGrantVersion?: string;
  stream: boolean;
  hasApiKey: boolean;
  accountSignedIn: boolean;
  accountError: boolean;
  config: SerializedConfig;
  auditLogCount: number;
  auditLogBytes: number;
}

export interface FolderAccess {
  folderGrantVersion: string | undefined;
  folderSessionOnly: boolean;
  workspace: string | undefined;
  validWorkspace: string | undefined;
}

export interface WorkspaceListing {
  access: FolderAccess;
  entries: Array<{ path: string; type: string }>;
  limited: boolean;
}

export type WorkspaceModelSelection =
  | { field: "model"; model: ModelId }
  | { field: "reasoningEffort"; reasoningEffort: ReasoningEffort };

export interface SettingsUpdate {
  language: Language;
  stream: boolean;
  thinkingEnabled: boolean;
  apiKey?: string;
  keyStorage?: "session" | "keychain";
}

export interface RendererTaskOptions {
  turnId?: string;
  sessionId?: string;
  botProfile?: BotProfile;
  task: string;
  history?: ConversationMessage[];
  webMode: WebMode;
  mcpServers?: string[];
  stream: boolean;
  local: boolean;
  folderGrantVersion?: string;
  exec?: boolean;
  plan?: boolean;
  imageIds: string[];
  imageDetail: ImageDetail;
}

export type UndoOutcome = "none" | "cancelled" | { undone: number; failed: number };

export interface SelectedImage {
  id: string;
  name: string;
  size: number;
  mimeType: string;
}

type FileOutcome = { type: "activity"; activity: LocalActivity } | { type: "file-change"; change: FileChange };

export interface CommittedOutcome {
  id: string;
  botId: string;
  turnId: string;
  event: FileOutcome;
}

export type ApprovalAction = Omit<LocalAction, "operation"> & {
  operation: LocalAction["operation"] | "mcp" | "ask";
  /** Suggested answers to an "ask" action, whose question is in `summary`. */
  options?: string[];
};

export type TaskEvent =
  | { type: "started" }
  | { type: "content"; content: string }
  | { type: "subagent"; progress: SubagentProgress }
  | { type: "todos"; todos: TodoItem[] }
  | FileOutcome
  | { type: "command"; event: CommandEvent }
  | { type: "committed"; outcome: CommittedOutcome }
  | { type: "local-action"; id: string; action: ApprovalAction }
  | { type: "local-action-expired"; id: string }
  | { type: "local-action-resolved"; id: string };

/** Private transport marker; never forwarded to the renderer's task event listener. */
export type TaskTransportEvent = TaskEvent | { type: "flush"; id: string };

export interface YaBridge {
  state(): Promise<AppState>;
  chooseWorkspace(botId: string): Promise<FolderAccess | undefined>;
  revokeFolder(botId: string): Promise<FolderAccess>;
  /** Asks the user, then undoes the bot's last file changes. Resolves to "none" or "cancelled" when nothing was undone. */
  undoChanges(botId: string): Promise<UndoOutcome>;
  selectBot(botId: string): Promise<FolderAccess>;
  restoreBotIds(ids: string[]): Promise<string[]>;
  botIndex(): Promise<BotIndex | undefined>;
  importBotHistory(legacy: string | null): Promise<BotIndex>;
  botPage(id: string, before?: number): Promise<BotPage>;
  olderBotChanges(id: string, before: number): Promise<FileChange[]>;
  findBotTurn(id: string, turnId: string): { turn: ConversationTurn; latest: boolean } | null;
  saveBotHistory(update: HistoryUpdate): boolean;
  chooseImages(): Promise<SelectedImage[] | undefined>;
  clearImages(): Promise<void>;
  checkFolder(botId: string): Promise<FolderAccess>;
  workspaceEntries(botId: string, path: string, folderGrantVersion?: string): Promise<WorkspaceListing>;
  saveWorkspaceModelSelection(selection: WorkspaceModelSelection): Promise<AppState>;
  saveSettings(settings: SettingsUpdate): Promise<AppState>;
  loginDeepSeek(): Promise<AppState>;
  cancelDeepSeekLogin(): Promise<void>;
  logoutDeepSeek(): Promise<{ state: AppState; revoked: boolean }>;
  runTask(options: RendererTaskOptions): Promise<RunResult | { folderAccessChanged: FolderAccess }>;
  pendingOutcomes(): Promise<CommittedOutcome[]>;
  acknowledgeOutcome(id: string): Promise<void>;
  cancelTask(): Promise<void>;
  memoryCards(): Promise<MemoryCard[]>;
  relevantCards(task: string, botId?: string): Promise<MemoryMatch[]>;
  createMemory(text: string, evidence: string, kind: MemoryKind): Promise<MemoryCard>;
  setMemoryStatus(cardId: string, status: Exclude<MemoryStatus, "candidate">): Promise<MemoryCard>;
  prunePreview(includeCandidates: boolean): Promise<MemoryCard[]>;
  pruneMemory(includeCandidates: boolean): Promise<MemoryCard[]>;
  clearAudit(): Promise<number>;
  historyEntries(kind: StoredHistoryKind | "chats"): Promise<HistoryEntry[]>;
  deleteHistory(kind: StoredHistoryKind | "chats", ids: string[]): Promise<number>;
  respondLocalAction(id: string, approved: ApprovalDecision): void;
  openExternal(url: string): Promise<void>;
  onTaskEvent(listener: (event: TaskEvent) => void): () => void;
}
