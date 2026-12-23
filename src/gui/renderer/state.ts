import type { StreamingAnswerPreview } from "./answer-view";
import { translate, type TextKey } from "./i18n";
import type {
  AppState,
  CommandLogEntry,
  CommittedActivity,
  ConversationTurn,
  DesktopBot,
  DrawerPage,
  PendingActionState,
  SelectedImage,
  SettingsTab,
  StorageItem,
} from "./types";

export type SettingsField = "language" | "thinkingEnabled" | "stream";

export interface RendererStore {
  state: AppState;
  displayedGrantVersion?: string;
  currentDirectory: string;
  directoryGrantVersion?: string;
  onTaskStarted?: () => void;
  activeAnswer?: HTMLElement;
  activePreview?: StreamingAnswerPreview;
  pendingAction?: PendingActionState;
  approvalReturnFocus?: HTMLElement;
  actionExpired: boolean;
  activities: CommittedActivity[];
  selectedImages: SelectedImage[];
  workspaceModelSaving: boolean;
  accountPending?: "login" | "logout";
  /** The memory file as last loaded or saved. */
  savedMemory?: string;
  bots: DesktopBot[];
  currentBot: DesktopBot;
  activeTurn?: ConversationTurn;
  navigationPending: boolean;
  sessionSaveTimer?: number;
  dirtyHistory: Map<DesktopBot, Set<ConversationTurn>>;
  drawerPage?: DrawerPage;
  commandLogs: Map<string, CommandLogEntry>;
  activeSettingsTab: SettingsTab;
  lastNonSettingsPage: "workspace" | "memory";
  settingsSaveQueue: Promise<void>;
  settingsSaveRevision: number;
  pendingSettingsEdits: Map<SettingsField, number>;
  settingsFeedbackTimer?: number;
  aboutCopyTimer?: number;
  settingsHeaderObserver?: ResizeObserver;
  searchRevealTimer?: number;
  activeSearchTarget?: HTMLElement;
  highlightedSearchIndex: number;
  renderedSearchItems: Array<{ tab: SettingsTab; target?: string }>;
  fileRequest: number;
  storageItems?: StorageItem[];
  storageRequest: number;
  storageError: string;
  deletingHistory: boolean;
}

export function createRendererStore(): RendererStore {
  return {
    state: undefined as unknown as AppState,
    currentDirectory: ".",
    actionExpired: false,
    activities: [],
    selectedImages: [],
    workspaceModelSaving: false,
    bots: [],
    currentBot: undefined as unknown as DesktopBot,
    navigationPending: false,
    dirtyHistory: new Map(),
    commandLogs: new Map(),
    activeSettingsTab: "general",
    lastNonSettingsPage: "workspace",
    settingsSaveQueue: Promise.resolve(),
    settingsSaveRevision: 0,
    pendingSettingsEdits: new Map(),
    highlightedSearchIndex: -1,
    renderedSearchItems: [],
    fileRequest: 0,
    storageRequest: 0,
    storageError: "",
    deletingHistory: false,
  };
}

export function t(store: RendererStore, key: TextKey): string {
  return translate(store.state?.language, key);
}
