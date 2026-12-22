import { randomUUID } from "node:crypto";
import { relative } from "node:path";
import { app, dialog, ipcMain, shell, type IpcMainInvokeEvent } from "electron";
import { loginDeepSeek, logoutDeepSeek } from "../../account";
import { isVisionModel, ModelConfig, VALID_MODELS } from "../../config";
import { isRecord } from "../../guards";
import { deleteStoredHistory, listStoredHistory } from "../../history";
import { imageContentPartsFromFiles, inspectImageFiles } from "../../images";
import type { ApprovalDecision } from "../../local-tools";
import { DuplicateMemoryError, MemoryLimitError, type MemoryKind } from "../../memory";
import { FolderAccessChangedError } from "../folder-grants";
import { installApplicationMenu } from "../menu";
import type { ChatMessage } from "../../types";
import type { SelectedImage, TaskEvent, TaskTransportEvent, UndoOutcome } from "../shared";
import { DesktopRuntime, LOCAL_ACTION_TIMEOUT_MS, QUESTION_TIMEOUT_MS } from "./runtime";
import { restoreBotIds, validateDecision, validateSettings, validateTaskOptions, validateWorkspaceModelSelection, validBotId } from "./validators";

const MAX_UNDO_PATHS = 15;

export function registerDesktopIpc(runtime: DesktopRuntime): void {
  const handle = <A extends unknown[]>(
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: A) => unknown,
  ): void => {
    ipcMain.handle(channel, (event, ...args) => {
      runtime.assertTrustedSender(event);
      return fn(event, ...(args as A));
    });
  };
  const assertIdle = (message: string): void => {
    if (runtime.taskRunning) throw new Error(message);
  };

  // Workspace & images
  handle("state:get", async () => {
    // A replacement renderer must not accept tasks or navigation while cancellation is settling.
    if (runtime.activeTaskController?.signal.aborted) await runtime.activeTaskPromise?.catch(() => undefined);
    return runtime.appState();
  });

  handle("workspace:choose", async (_event, botId: unknown) => {
    assertIdle("Folders cannot be changed while a task is running.");
    runtime.controller.assertActiveBot(botId);
    if (!runtime.mainWindow) return undefined;
    const revision = ++runtime.folderSelectionRevision;
    const expected = runtime.controller.folderSelectionSnapshot(botId);
    const chinese = runtime.controller.language === "zh-CN";
    const selection = await dialog.showOpenDialog(runtime.mainWindow, {
      properties: ["openDirectory", "createDirectory"],
      title: chinese ? "授权此 Bot 访问所选文件夹及其子目录" : "Allow this bot to access a folder and its subfolders",
      buttonLabel: chinese ? "授予访问权限" : "Grant access",
    });
    const path = selection.filePaths[0];
    assertIdle("Folders cannot be changed while a task is running.");
    if (selection.canceled || !path) return undefined;
    return runtime.controller.grantFolder(botId, path, () => {
      if (runtime.taskRunning || revision !== runtime.folderSelectionRevision) {
        throw new Error("Folder selection is no longer current.");
      }
    }, expected);
  });

  handle("bot:select", (_event, botId: unknown) => {
    assertIdle("Bots cannot be changed while a task is running.");
    if (!validBotId(botId)) throw new Error("Invalid bot ID.");
    ++runtime.folderSelectionRevision;
    runtime.folderBrowserRequest?.abort();
    runtime.controller.activeBotId = botId;
    return runtime.controller.folderState();
  });

  handle("bot:restore-ids", (_event, ids: unknown) => {
    if (!Array.isArray(ids)) throw new Error("Invalid bot history.");
    return restoreBotIds(ids);
  });

  handle("workspace:revoke", (_event, botId: unknown) => {
    assertIdle("Folders cannot be changed while a task is running.");
    runtime.controller.assertActiveBot(botId);
    ++runtime.folderSelectionRevision;
    return runtime.controller.revokeFolder(botId);
  });

  handle("workspace:undo", async (_event, botId: unknown): Promise<UndoOutcome> => {
    assertIdle("Finish the running task before undoing file changes.");
    runtime.controller.assertActiveBot(botId);
    const { workspace, folderGrantVersion } = runtime.controller.folderState();
    const changes = workspace ? runtime.liveTurns.lastChanges(botId, folderGrantVersion) : undefined;
    if (!workspace || !changes || !runtime.mainWindow) return "none";
    const chinese = runtime.controller.language === "zh-CN";
    // Blocks tasks, and folder and bot changes, until the files are settled.
    runtime.taskRunning = true;
    try {
      const paths = [...new Set(changes.steps.toReversed().map(({ path }) => relative(workspace, path)))];
      const shown = paths.slice(0, MAX_UNDO_PATHS);
      if (paths.length > shown.length) shown.push(chinese ? `……以及另外 ${paths.length - shown.length} 项` : `…and ${paths.length - shown.length} more`);
      const { response } = await dialog.showMessageBox(runtime.mainWindow, {
        type: "question", cancelId: 1, defaultId: 1,
        buttons: chinese ? ["撤销", "取消"] : ["Undo", "Cancel"],
        message: chinese ? "撤销此 Bot 最近一轮的文件变更？" : "Undo this bot's last file changes?",
        detail: `${shown.join("\n")}\n\n${chinese ? "Ya 新建的文件会被删除。之后又被修改过的文件会保留，命令造成的变更不会撤销。"
          : "Files that Ya created are deleted. Files changed since then are kept, and changes made by commands are not undone."}`,
      });
      if (response !== 0) return "cancelled";
      const report = await runtime.controller.undo(botId, changes.steps, changes.revisions);
      changes.done(report);
      const failed = report.filter((line) => line.startsWith("Not undone"));
      if (failed.length) {
        await dialog.showMessageBox(runtime.mainWindow, {
          type: "warning", message: chinese ? "部分变更没有撤销" : "Some changes were not undone", detail: failed.slice(0, MAX_UNDO_PATHS).join("\n"),
        });
      }
      return { undone: report.length - failed.length, failed: failed.length };
    } finally { runtime.taskRunning = false; }
  });

  handle("workspace:check", (_event, botId: unknown) =>
    runtime.readFolderForDisplay(botId, (_id, signal) => runtime.controller.folderAccess(signal)));

  handle("workspace:entries", (_event, botId: unknown, path: unknown, version: unknown) =>
    runtime.readFolderForDisplay(botId, (id, signal) => runtime.controller.workspaceEntries(
      id, typeof path === "string" ? path : ".", typeof version === "string" ? version : undefined, signal)));

  handle("workspace:model-selection", (_event, raw: unknown) => {
    assertIdle("The model cannot be changed while a task is running.");
    runtime.controller.saveWorkspaceModelSelection(validateWorkspaceModelSelection(raw));
    return runtime.appState();
  });

  handle("images:choose", async () => {
    assertIdle("Images cannot be changed while a task is running.");
    if (!runtime.mainWindow) return undefined;
    const selection = await dialog.showOpenDialog(runtime.mainWindow, {
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "gif", "webp"] }],
    });
    if (selection.canceled) return undefined;
    const files = inspectImageFiles([...new Set(selection.filePaths)]);
    runtime.selectedImages.clear();
    return files.map((file): SelectedImage => {
      const id = randomUUID();
      runtime.selectedImages.set(id, file);
      return { id, name: file.name, size: file.size, mimeType: file.mimeType };
    });
  });

  handle("images:clear", () => { runtime.selectedImages.clear(); });

  // Bot history
  app.on("will-quit", () => runtime.closeBotHistory());
  handle("bot-history:index", () => runtime.botHistory.index());
  handle("bot-history:import", (_event, legacy: unknown) => {
    if (legacy !== null && typeof legacy !== "string") throw new Error("Invalid legacy bot history.");
    return runtime.botHistory.importLegacy(legacy);
  });
  handle("bot-history:page", (_event, id: unknown, before?: number) => {
    if (!validBotId(id) || (before !== undefined && !Number.isSafeInteger(before))) throw new Error("Invalid history cursor.");
    return runtime.botHistory.page(id, before);
  });
  handle("bot-history:changes", (_event, id: unknown, before: number) => {
    if (!validBotId(id) || !Number.isSafeInteger(before)) throw new Error("Invalid history cursor.");
    return runtime.botHistory.olderChanges(id, before);
  });
  ipcMain.on("bot-history:find-turn", (event, id: unknown, turnId: unknown) => {
    try {
      runtime.assertTrustedSender(event);
      if (!validBotId(id) || !validBotId(turnId)) throw new Error("Invalid turn ID.");
      event.returnValue = runtime.botHistory.findTurn(id, turnId) ?? null;
    } catch { event.returnValue = null; }
  });
  ipcMain.on("bot-history:save", (event, update) => {
    try {
      runtime.assertTrustedSender(event);
      runtime.botHistory.save(update);
      event.returnValue = true;
    } catch { event.returnValue = false; }
  });

  // Settings & account
  handle("settings:save", (_event, raw: unknown) => {
    const settings = validateSettings(raw);
    runtime.controller.saveModelConfig(new ModelConfig({
      model: runtime.controller.config.model,
      reasoningEffort: runtime.controller.config.reasoningEffort,
      thinkingEnabled: settings.thinkingEnabled,
    }));
    runtime.controller.setLanguage(settings.language);
    installApplicationMenu(runtime.controller.language);
    runtime.controller.setStream(settings.stream);
    if (settings.apiKey?.trim()) {
      if (settings.keyStorage === "keychain") runtime.controller.saveMacosApiKey(settings.apiKey);
      else runtime.controller.setSessionApiKey(settings.apiKey);
    }
    return runtime.appState();
  });

  handle("account:login", async () => {
    if (runtime.taskRunning || runtime.activeLoginPromise) throw new Error("Finish the current task or sign-in attempt first.");
    const cancellation = new AbortController();
    runtime.activeLoginController = cancellation;
    runtime.activeLoginPromise = loginDeepSeek({
      openBrowser: (url) => shell.openExternal(url), fetcher: runtime.electronFetch,
      locale: runtime.controller.language, signal: cancellation.signal,
    });
    try {
      await runtime.activeLoginPromise;
      runtime.mainWindow?.focus();
      return runtime.appState();
    } finally {
      runtime.activeLoginController = undefined;
      runtime.activeLoginPromise = undefined;
    }
  });

  handle("account:cancel", () => {
    runtime.activeLoginController?.abort(new Error("DeepSeek sign-in cancelled."));
  });

  handle("account:logout", async () => {
    assertIdle("Finish the current task before signing out.");
    runtime.activeLoginController?.abort(new Error("DeepSeek sign-in cancelled."));
    await runtime.activeLoginPromise?.catch(() => undefined);
    const revoked = await logoutDeepSeek(runtime.electronFetch, runtime.controller.language);
    return { state: runtime.appState(), revoked };
  });

  // Tasks & local action approvals
  handle("task:pending-outcomes", () => Array.from(runtime.pendingOutcomes.values()));
  handle("task:ack-outcome", (_event, id: string) => { runtime.pendingOutcomes.delete(id); });

  handle("task:run", async (event, raw: unknown) => {
    if (runtime.activeLoginPromise) throw new Error("Finish or cancel DeepSeek sign-in before starting a task.");
    if (runtime.taskRunning) throw new Error("A task is already running.");
    const options = validateTaskOptions(raw);
    let botContext;
    if (options.botProfile && options.sessionId && isRecord(raw) && raw.history === undefined) {
      runtime.controller.assertActiveBot(options.sessionId);
      botContext = runtime.liveTurns.context(runtime.botHistory, options.sessionId, options.task, runtime.controller.folderState().folderGrantVersion);
    }
    const transcript: ChatMessage[] = [];
    let started = false;
    ++runtime.folderSelectionRevision;
    runtime.taskRunning = true;
    const taskController = new AbortController();
    runtime.activeTaskController = taskController;
    const taskRendererGeneration = runtime.rendererGeneration;
    const send = (value: TaskEvent): void => {
      // Stop lets an already approved mutation finish. Its outcome still belongs to this turn.
      const committed = value.type === "file-change" || (value.type === "activity"
        && (value.activity.status === "success" || (taskController.signal.aborted && value.activity.status !== "denied"))
        && ["write", "edit", "mkdir", "move"].includes(value.activity.operation));
      if (committed && options.turnId && options.sessionId) {
        const outcome = { id: randomUUID(), botId: options.sessionId, turnId: options.turnId, event: value };
        runtime.pendingOutcomes.set(outcome.id, outcome);
        runtime.sendTaskEvent({ type: "committed", outcome });
        return;
      }
      if (runtime.activeTaskController === taskController && runtime.rendererGeneration === taskRendererGeneration
        && (!taskController.signal.aborted || committed)) runtime.sendTaskEvent(value);
    };
    try {
      runtime.activeTaskPromise = runtime.controller.run({ ...options, ...botContext, transcript }, {
        signal: taskController.signal,
        loadImages: () => {
          if (options.imageIds.length && !isVisionModel(runtime.controller.config.model)) {
            throw new Error(`Image input requires model ${VALID_MODELS.flash}.`);
          }
          const files = options.imageIds.map((id) => {
            const file = runtime.selectedImages.get(id);
            if (!file) throw new Error("An image selection is no longer available. Choose the image again.");
            return file;
          });
          return imageContentPartsFromFiles(files, options.imageDetail);
        },
        onStarted: () => {
          started = true;
          for (const id of options.imageIds) runtime.selectedImages.delete(id);
          send({ type: "started" });
        },
        onContent: (content) => send({ type: "content", content }),
        onSubagent: (progress) => send({ type: "subagent", progress }),
        onLocalActivity: (activity) => send({ type: "activity", activity }),
        onTodos: (todos) => send({ type: "todos", todos }),
        onCommandEvent: (commandEvent) => send({ type: "command", event: commandEvent }),
        onFileChange: (change) => send({ type: "file-change", change }),
        onLocalAction: (action) => new Promise<ApprovalDecision>((resolvePromise, reject) => {
          taskController.signal.throwIfAborted();
          if (event.sender.isDestroyed()) {
            reject(new Error("The renderer is no longer available."));
            return;
          }
          const id = randomUUID();
          const timeout = action.operation === "ask" ? QUESTION_TIMEOUT_MS : LOCAL_ACTION_TIMEOUT_MS;
          const timer = setTimeout(() => {
            runtime.pendingActions.delete(id);
            try { send({ type: "local-action-expired", id }); }
            catch { /* A disconnected renderer cannot keep the approval alive. */ }
            reject(new Error(`${action.operation === "ask" ? "The question" : "Local action approval"} timed out after ${timeout / 1_000} seconds.`));
          }, timeout);
          runtime.pendingActions.set(id, { resolve: resolvePromise, reject, timer });
          try {
            event.sender.send("task:event", { type: "local-action", id, action });
            runtime.notify(action.operation === "ask" ? "question" : "approval");
          } catch (error) {
            clearTimeout(timer);
            runtime.pendingActions.delete(id);
            reject(error);
          }
        }),
      });
      const result = await runtime.activeTaskPromise;
      runtime.notify("done");
      return result;
    } catch (error) {
      if (!taskController.signal.aborted) runtime.notify("failed");
      if (error instanceof FolderAccessChangedError) return { folderAccessChanged: error.access };
      throw error;
    } finally {
      // The renderer saves every started turn. One that failed early still holds the user's request.
      if (started && botContext && options.sessionId && options.turnId) {
        runtime.liveTurns.add(options.sessionId, options.turnId, transcript.length ? transcript : [{ role: "user", content: options.task }]);
      }
      runtime.activeTaskPromise = undefined;
      runtime.activeTaskController = undefined;
      runtime.rejectPendingActions(new Error("Task ended."));
      runtime.taskRunning = false;
    }
  });

  handle("task:flush", (event, id: unknown) => {
    if (typeof id !== "string" || id.length === 0 || id.length > 128) throw new Error("Invalid task flush ID.");
    const marker: TaskTransportEvent = { type: "flush", id };
    event.sender.send("task:event", marker);
  });

  handle("task:cancel", () => { runtime.cancelTask(new Error("Task cancelled by the user.")); });

  ipcMain.on("local-action:response", (event, raw: unknown) => {
    const url = event.senderFrame?.url ?? event.sender.getURL();
    if (!runtime.isTrustedRendererUrl(url) || !isRecord(raw) || typeof raw.id !== "string") return;
    const pending = runtime.pendingActions.get(raw.id);
    if (!pending) return;
    runtime.pendingActions.delete(raw.id);
    clearTimeout(pending.timer);
    try { runtime.sendTaskEvent({ type: "local-action-resolved", id: raw.id }); }
    catch { /* Approval was accepted; renderer lifecycle handling owns disconnection. */ }
    pending.resolve(validateDecision(raw.approved));
  });

  // Memory, history & external links
  handle("memory:cards", () => runtime.controller.cards());
  handle("memory:relevant", (_event, task: unknown, botId?: unknown) => {
    const query = typeof task === "string" ? task : "";
    if (botId === undefined) return runtime.controller.relevantCards(query);
    runtime.controller.assertActiveBot(botId);
    return runtime.controller.relevantCards(runtime.botHistory.recallQuery(botId, query));
  });
  handle("memory:create", (_event, raw: unknown) => {
    if (!isRecord(raw) || typeof raw.text !== "string" || typeof raw.evidence !== "string") throw new Error("Invalid memory candidate.");
    try {
      return runtime.controller.createMemory(raw.text, raw.evidence, raw.kind as MemoryKind);
    } catch (error) {
      if (error instanceof DuplicateMemoryError || error instanceof MemoryLimitError) throw new Error(error.message);
      throw error;
    }
  });
  handle("memory:status", (_event, raw: unknown) => {
    if (!isRecord(raw) || typeof raw.cardId !== "string") throw new Error("Invalid memory action.");
    if (raw.status !== "approved" && raw.status !== "rejected" && raw.status !== "revoked") throw new Error("Invalid memory status.");
    return runtime.controller.setMemoryStatus(raw.cardId, raw.status);
  });
  handle("memory:prune-preview", (_event, includeCandidates: unknown) => runtime.controller.prunePreview(Boolean(includeCandidates)));
  handle("memory:prune", (_event, includeCandidates: unknown) => runtime.controller.prune(Boolean(includeCandidates)));
  handle("audit:clear", () => runtime.controller.clearAuditLogs().length);
  handle("history:list", (_event, kind: unknown) => {
    if (kind === "chats") {
      if (runtime.botHistory.needsDates()) {
        let tasks;
        try { tasks = listStoredHistory("tasks"); } catch { /* Leave unlinked dates available for manual review. */ }
        if (tasks) runtime.botHistory.restoreDates(tasks);
      }
      return runtime.botHistory.entries();
    }
    if (kind !== "tasks" && kind !== "audit") throw new Error("Invalid history category.");
    const entries = listStoredHistory(kind);
    if (kind === "tasks") runtime.botHistory.restoreDates(entries);
    return entries;
  });
  handle("history:delete", (_event, kind: unknown, ids: unknown) => {
    if (kind !== "chats" && kind !== "tasks" && kind !== "audit") throw new Error("Invalid history category.");
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128)) {
      throw new Error("Invalid history selection.");
    }
    if (kind === "chats") {
      if (runtime.taskRunning) throw new Error("Finish the running task before deleting bot history.");
      if (!ids.every((id) => /^[1-9]\d*$/u.test(id))) throw new Error("Invalid turn selection.");
      return runtime.botHistory.deleteEntries(ids);
    }
    return deleteStoredHistory(kind, ids);
  });
  handle("external:open", async (_event, raw: unknown) => {
    if (typeof raw !== "string") throw new Error("Invalid URL.");
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only HTTP links can be opened.");
    await shell.openExternal(url.toString());
  });
}
