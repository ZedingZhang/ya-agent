import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, net, Notification, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import type { DeepSeekCredential } from "../../credentials";
import { DeepSeekClient, type FetchLike } from "../../deepseek";
import type { ImageFileInfo } from "../../images";
import type { RunResult } from "../../orchestrator";
import { loadMcpServers } from "../../mcp-config";
import { errorMessage } from "../../guards";
import { runTask } from "../../service";
import { search } from "../../web";
import { VERSION } from "../../version";
import { GuiController } from "../controller";
import type { ApprovalDecision } from "../../local-tools";
import type { AppState, CommittedOutcome, TaskEvent } from "../shared";
import { BotHistoryStore } from "./bot-history";
import { LiveTurns } from "./live-turns";
import { assertTrustedSender, isTrustedRendererUrl } from "./validators";

export const LOCAL_ACTION_TIMEOUT_MS = 120_000;
/** A question can need more thought than an approval, and waiting for it risks nothing. */
export const QUESTION_TIMEOUT_MS = 600_000;

/** The text shows on the lock screen too, so it says nothing about the task. */
const NOTICES = {
  approval: { en: "An action needs your approval.", "zh-CN": "有一项操作等待你批准。" },
  question: { en: "A bot is asking you a question.", "zh-CN": "Bot 有一个问题要问你。" },
  done: { en: "The task is done.", "zh-CN": "任务已完成。" },
  failed: { en: "The task stopped with an error.", "zh-CN": "任务出错，已停止。" },
};

export interface PendingActionEntry {
  resolve: (approved: ApprovalDecision) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function createElectronFetch(): FetchLike {
  return (input, init) => net.fetch(input instanceof URL ? input.toString() : input, init);
}

export function createDesktopController(fetcher: FetchLike = createElectronFetch()): GuiController {
  return new GuiController((apiKey, task, config, options = {}) => runTask(apiKey, task, config, {
    ...options,
    // Electron's network stack follows the operating system proxy and trust
    // configuration while the CLI continues to use Node's native fetch.
    mcp: options.mcp ? { ...options.mcp, fetch: fetcher } : undefined,
    clientFactory: (key, signal) => new DeepSeekClient(key, fetcher, undefined, signal),
    webSearch: (arguments_, signal) => search(arguments_, fetcher, undefined, signal ?? options.signal, apiKey),
  }));
}

/** Explicit main-process state container shared across IPC handlers, windows, and tests. */
export class DesktopRuntime {
  readonly electronFetch: FetchLike;
  readonly rendererFile = join(__dirname, "..", "index.html");
  readonly rendererUrl = pathToFileURL(this.rendererFile).toString();
  // Survives renderer replacement until the owning turn is saved to its history.
  readonly pendingOutcomes = new Map<string, CommittedOutcome>();
  readonly pendingActions = new Map<string, PendingActionEntry>();
  readonly selectedImages = new Map<string, ImageFileInfo>();
  readonly liveTurns = new LiveTurns();

  controller: GuiController;
  mainWindow?: BrowserWindow;
  taskRunning = false;
  activeTaskController?: AbortController;
  activeTaskPromise?: Promise<RunResult>;
  /** Kept so that a click still reaches the window. */
  private notification?: Notification;
  rendererGeneration = 0;
  folderBrowserRequest?: AbortController;
  folderSelectionRevision = 0;
  activeLoginController?: AbortController;
  activeLoginPromise?: Promise<void>;

  constructor(createController: (fetcher: FetchLike) => GuiController = createDesktopController) {
    this.electronFetch = createElectronFetch();
    this.controller = createController(this.electronFetch);
  }

  private historyStore?: BotHistoryStore;

  get botHistory(): BotHistoryStore {
    return this.historyStore ??= new BotHistoryStore(join(app.getPath("userData"), "bot-history.sqlite"));
  }

  closeBotHistory(): void {
    this.historyStore?.close();
    this.historyStore = undefined;
  }

  appState(): AppState {
    const logs = this.controller.auditLogs();
    let mcpServers: string[] = [];
    let mcpConfigError: string | undefined;
    try { mcpServers = [...loadMcpServers().keys()]; }
    catch (error) { mcpConfigError = errorMessage(error); }
    let credential: DeepSeekCredential | undefined;
    let accountError = false;
    try { credential = this.controller.apiKey(); }
    catch { accountError = true; }
    return {
      version: VERSION,
      mcpServers, mcpConfigError,
      platform: process.platform,
      language: this.controller.language,
      theme: this.controller.theme,
      ...this.controller.folderState(),
      stream: this.controller.stream,
      hasApiKey: Boolean(credential),
      accountSignedIn: typeof credential === "object" && credential.kind === "account",
      accountError,
      config: {
        model: this.controller.config.model,
        thinkingEnabled: this.controller.config.thinkingEnabled,
        reasoningEffort: this.controller.config.reasoningEffort,
      },
      auditLogCount: logs.length,
      auditLogBytes: this.controller.auditLogTotalBytes(),
    };
  }

  sendTaskEvent(event: TaskEvent): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed() && !this.mainWindow.webContents.isDestroyed()) {
      this.mainWindow.webContents.send("task:event", event);
    }
  }

  /** Reaches a user who is looking at another window. */
  notify(notice: keyof typeof NOTICES): void {
    const window = this.mainWindow;
    if (!window || window.isDestroyed() || window.isFocused()) return;
    // The taskbar or Dock also shows it where the system does not display notifications.
    window.flashFrame(true);
    if (!Notification.isSupported()) return;
    this.notification?.close();
    this.notification = new Notification({ title: "Ya", body: NOTICES[notice][this.controller.language] });
    this.notification.on("click", () => {
      if (window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    });
    this.notification.show();
  }

  rejectPendingActions(error: Error): void {
    for (const pending of this.pendingActions.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingActions.clear();
  }

  cancelTask(error: Error): void {
    this.activeTaskController?.abort(error);
    this.rejectPendingActions(error);
  }

  detachTaskRenderer(error: Error): void {
    ++this.rendererGeneration;
    this.cancelTask(error);
  }

  isTrustedRendererUrl(value: string): boolean {
    return isTrustedRendererUrl(value, this.rendererUrl);
  }

  assertTrustedSender(event: IpcMainInvokeEvent): void {
    assertTrustedSender(event, this.rendererUrl);
  }

  async readFolderForDisplay<T>(botId: unknown, read: (botId: string, signal: AbortSignal) => Promise<T>): Promise<T> {
    this.controller.assertActiveBot(botId);
    this.folderBrowserRequest?.abort();
    const request = new AbortController();
    this.folderBrowserRequest = request;
    try {
      return await read(botId, request.signal);
    } finally {
      if (this.folderBrowserRequest === request) this.folderBrowserRequest = undefined;
    }
  }
}
