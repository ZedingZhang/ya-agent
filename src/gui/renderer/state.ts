import type { StreamingAnswerPreview } from "./answer-view";
import { translate, type TextKey } from "./i18n";
import type {
  AppState,
  CommandLogEntry,
  CommittedActivity,
  ConversationTurn,
  DesktopBot,
  DrawerPage,
  MemoryView,
  PendingActionState,
  SelectedImage,
  SettingsTab,
  StorageItem,
} from "./types";

export type NumericSettingsField = "toaTokenBudget" | "toaTimeout";
export type SettingsField = "language" | "thinkingEnabled" | "stream" | NumericSettingsField;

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
  lastAnswer: string;
  selectedImages: SelectedImage[];
  workspaceModelSaving: boolean;
  accountPending?: "login" | "logout";
  memoryView?: MemoryView;
  memoryRequest: number;
  relevantMemoryRequest: number;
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
  numericSettingsDrafts: Set<NumericSettingsField>;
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
    lastAnswer: "",
    selectedImages: [],
    workspaceModelSaving: false,
    memoryRequest: 0,
    relevantMemoryRequest: 0,
    bots: [],
    currentBot: undefined as unknown as DesktopBot,
    navigationPending: false,
    dirtyHistory: new Map(),
    commandLogs: new Map(),
    activeSettingsTab: "general",
    lastNonSettingsPage: "workspace",
    settingsSaveQueue: Promise.resolve(),
    settingsSaveRevision: 0,
    numericSettingsDrafts: new Set(),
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
