import { BOT_PAGE_SIZE } from "../transcript";
import type { ToaWorkerState } from "../../types";
import { renderMarkdown } from "./answer-view";
import { clearPendingAction, decideLocalAction, renderActivities, renderPendingAction, renderPendingMutation } from "./approvals";
import { botChanges, fileChangeCard, renderChanges } from "./diff-view";
import { element, errorText, getBridge } from "./dom";
import { checkSelectedFolder, chooseImages, clearImages, renderFiles, renderImages, renderWorkspaceLabel, updateFolderAccess, visionEnabled } from "./files";
import { interpolate } from "./i18n";
import { refreshActivityMemory, refreshMemory } from "./memory";
import { createBot, loadBotPage, persistSessions, scheduleSessionSave } from "./sessions";
import {
  clearSearchReveal,
  fillSettings,
  renderShortcutsPlatform,
  resetApiKeyVisibility,
  saveWorkspaceModelSelection,
  selectSettingsTab,
  syncWorkspaceControls,
  updateAboutVersionLabel,
  updateApiKeyToggleLabel,
  validateNumericField,
} from "./settings";
import { clearSettingsSearch, renderSettingsSearch } from "./settings-search";
import { t, type RendererStore } from "./state";
import { hideSettingsFeedback, setStatus } from "./status";
import { deleteSelectedHistory, refreshStorage, renderStorage, storageSelection } from "./storage";
import {
  type AppPage,
  type CommittedOutcome,
  type ConversationTurn,
  type DesktopBot,
  type DrawerPage,
  type ImageDetail,
  type RendererTaskOptions,
  type SelectedImage,
  type SettingsTab,
  type ShellCommandEvent,
  type WebMode,
  type WorkspaceModelSelection,
} from "./types";

export interface WorkspaceActions {
  applyLanguage: () => void;
  botChanges: () => ReturnType<typeof botChanges>;
  chooseImages: () => Promise<void>;
  clearPendingAction: (expired?: boolean) => void;
  closeSettings: () => void;
  decideLocalAction: (approved: boolean) => void;
  deleteSelectedHistory: () => Promise<void>;
  fillSettings: () => void;
  persistSessions: (bot?: DesktopBot, turn?: ConversationTurn) => boolean;
  refreshStorage: () => Promise<void>;
  renderBot: () => void;
  renderCommand: (event: ShellCommandEvent) => void;
  renderFiles: () => Promise<void>;
  renderNavigation: () => void;
  renderPendingAction: () => void;
  renderStorage: () => void;
  runTask: () => Promise<void>;
  saveWorkspaceModelSelection: (field: WorkspaceModelSelection["field"]) => Promise<void>;
  selectBot: (bot: DesktopBot) => Promise<void>;
  selectSettingsTab: (tab: SettingsTab, options?: { preserveSearch?: boolean; focusTab?: boolean }) => void;
  setDrawer: (page: DrawerPage | undefined) => void;
  setRunning: (running: boolean) => void;
  setStatus: (text: string, tone?: "normal" | "busy" | "error") => void;
  showBotEditor: (bot?: DesktopBot) => Promise<void>;
  storageSelection: () => ReturnType<typeof storageSelection>;
  switchPage: (page: AppPage) => void;
  syncWorkspaceControls: () => void;
  updateFolderAccess: (revoke: boolean) => Promise<void>;
  applyCommittedOutcome: (outcome: CommittedOutcome) => void;
}

export function scrollTimelineToEnd(): void {
  const timeline = element<HTMLDivElement>("timeline");
  timeline.scrollTop = timeline.scrollHeight;
}

export function workerSummary(store: RendererStore, workers: ToaWorkerState[]): string {
  return workers.map(({ role, status }) => {
    const name = t(store, role === "evidence" ? "evidenceWorker" : "riskWorker");
    const state = t(store, status === "running" ? "working" : status === "completed" ? "done" : status);
    return `${name} (${state})`;
  }).join(" · ");
}

function partialWarning(store: RendererStore, turn: ConversationTurn): string {
  const missing = turn.workers?.filter(({ status }) => status === "failed" || status === "timed_out");
  return missing?.length ? workerSummary(store, missing) : t(store, "partial");
}

export function resizeTaskInput(): void {
  const input = element<HTMLTextAreaElement>("task-input");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
}

export function createWorkspaceActions(store: RendererStore): WorkspaceActions {
  const syncControls = (): void => syncWorkspaceControls(store);

  const setTimelineEmpty = (empty: boolean): void => {
    const home = element<HTMLDivElement>("timeline-empty");
    home.querySelector(".home-sprout")?.remove();
    home.hidden = !empty;
  };

  const renderPageTitle = (): void => {
    const page = document.querySelector<HTMLButtonElement>(".tab.active")?.dataset.page;
    element<HTMLTextAreaElement>("task-input").placeholder = interpolate(t(store, "taskPlaceholder"), { name: store.currentBot?.title ?? "Ya" });
    element<HTMLElement>("welcome-hint").textContent = store.currentBot?.instructions || t(store, "welcomeHint");
    element<HTMLHeadingElement>("page-title").textContent = page === "settings" ? t(store, "settings")
      : page === "memory" ? t(store, "memory") : store.currentBot?.title ?? "Ya";
  };

  const renderNavigation = (): void => {
    const list = element<HTMLDivElement>("bot-list");
    list.replaceChildren();
    const disabled = store.navigationPending || document.body.classList.contains("task-running");
    for (const bot of [...store.bots].sort((a, b) => b.updatedAt - a.updatedAt)) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "bot-button";
      button.classList.toggle("active", bot.id === store.currentBot?.id);
      if (bot.id === store.currentBot?.id) button.setAttribute("aria-current", "true");
      button.dataset.botId = bot.id;
      button.disabled = disabled;
      button.title = bot.title;
      const title = document.createElement("span");
      title.textContent = bot.title;
      button.append(title);
      if (bot.turnCount > 0) {
        const count = document.createElement("span");
        count.className = "bot-count";
        count.textContent = String(bot.turnCount);
        button.append(count);
      }
      button.addEventListener("click", () => void selectBot(bot));
      list.append(button);
    }
    element<HTMLButtonElement>("older-turns").disabled = disabled;
    element<HTMLButtonElement>("edit-bot").disabled = disabled;
    element<HTMLButtonElement>("new-bot").disabled = disabled;
    element<HTMLButtonElement>("choose-workspace").disabled = disabled;
    element<HTMLButtonElement>("revoke-folder").disabled = disabled;
  };

  const setNavigationPending = (pending: boolean): void => {
    store.navigationPending = pending;
    renderNavigation();
    syncControls();
    renderImages(store);
  };

  const appendTask = (task: string, images: SelectedImage[], scroll = true): HTMLElement => {
    const timeline = element<HTMLDivElement>("timeline");
    setTimelineEmpty(false);
    const turn = document.createElement("article");
    turn.className = "turn";
    const prompt = document.createElement("div");
    prompt.className = "prompt-bubble";
    const promptText = document.createElement("div");
    promptText.textContent = task;
    prompt.append(promptText);
    if (images.length > 0) {
      const imageList = document.createElement("div");
      imageList.className = "prompt-images";
      for (const image of images) {
        const label = document.createElement("span");
        label.className = "prompt-image";
        label.textContent = `▧ ${image.name}`;
        imageList.append(label);
      }
      prompt.append(imageList);
    }
    const answer = document.createElement("div");
    answer.className = "answer-card prose busy-answer";
    answer.setAttribute("aria-live", "polite");
    answer.textContent = t(store, "working");
    turn.append(prompt, answer);
    timeline.append(turn);
    if (scroll) scrollTimelineToEnd();
    return answer;
  };

  const renderCommand = (event: ShellCommandEvent, scroll = true): void => {
    if (store.activeTurn) {
      if (event.type === "start") store.activeTurn.commands.push({ id: event.id, command: event.command, cwd: event.cwd, stdout: "", stderr: "" });
      else {
        const command = store.activeTurn.commands.find((item) => item.id === event.id);
        if (command && event.type === "output") command[event.stream] = `${command[event.stream]}${event.text}`.slice(-65_536);
        if (command && event.type === "finish") {
          command.result = event.result;
          command.stdout = "";
          command.stderr = "";
        }
      }
      scheduleSessionSave(store);
    }
    if (event.type === "start") {
      if (!store.activeAnswer) return;
      const details = document.createElement("details");
      details.className = "command-run";
      details.open = true;
      const summary = document.createElement("summary");
      summary.textContent = `${event.command} · ${event.cwd} · ${t(store, "working")}`;
      const stdout = document.createElement("pre");
      const stderr = document.createElement("pre");
      stderr.className = "command-stderr";
      details.append(summary, stdout, stderr);
      store.activeAnswer.parentElement?.append(details);
      store.commandLogs.set(event.id, { summary, stdout, stderr, command: event.command, cwd: event.cwd });
      if (store.activeTurn) setStatus(store, t(store, "working"), "busy");
    } else {
      const log = store.commandLogs.get(event.id);
      if (!log) return;
      if (event.type === "output") {
        const output = log[event.stream];
        output.textContent = `${output.textContent ?? ""}${event.text}`.slice(-65_536);
      } else {
        const result = event.result;
        log.summary.textContent = `${log.command} · ${log.cwd} · ${t(store, result.status)} (exit ${result.exitCode ?? "—"}, ${(result.durationMs / 1_000).toFixed(1)}s)`;
        log.summary.classList.toggle("error-copy", result.status !== "success");
        const note = result.stdoutTruncated || result.stderrTruncated ? `${t(store, "truncated")}\n` : "";
        log.stdout.textContent = `${note}${result.stdout}`;
        log.stderr.textContent = [result.stderr, result.error].filter(Boolean).join("\n");
      }
    }
    if (scroll) scrollTimelineToEnd();
  };

  const renderBot = (): void => {
    const timeline = element<HTMLDivElement>("timeline");
    timeline.querySelectorAll(".turn").forEach((turn) => turn.remove());
    store.commandLogs.clear();
    store.lastAnswer = "";
    element("older-turns").hidden = store.currentBot.before === undefined;
    for (const turn of store.currentBot.turns) {
      const answer = appendTask(turn.task, turn.images, false);
      if (turn.turnId) answer.parentElement!.dataset.turnId = turn.turnId;
      renderPendingMutation(store, turn, answer.parentElement!);
      answer.classList.remove("busy-answer");
      if (turn.status === "error") {
        answer.textContent = turn.answer;
        answer.classList.add("error-copy");
      } else {
        renderMarkdown(answer, turn.answer);
        if (turn.status === "complete") store.lastAnswer = turn.answer;
      }
      if (turn.partial || turn.status === "interrupted") {
        const warning = document.createElement("p");
        warning.className = "warning";
        warning.textContent = turn.status === "interrupted" ? t(store, "interrupted") : partialWarning(store, turn);
        answer.append(warning);
      }
      store.activeAnswer = answer;
      for (const command of turn.commands) {
        renderCommand({ type: "start", id: command.id, command: command.command, cwd: command.cwd }, false);
        if (command.result) renderCommand({ type: "finish", id: command.id, result: command.result }, false);
        else {
          renderCommand({ type: "output", id: command.id, stream: "stdout", text: command.stdout }, false);
          renderCommand({ type: "output", id: command.id, stream: "stderr", text: command.stderr }, false);
        }
      }
      for (const change of turn.changes ?? []) answer.parentElement?.append(fileChangeCard(store, change, true));
      store.activeAnswer = undefined;
    }
    setTimelineEmpty(store.currentBot.turns.length === 0);
    scrollTimelineToEnd();
    element<HTMLTextAreaElement>("task-input").value = store.currentBot.draft;
    resizeTaskInput();
    element<HTMLButtonElement>("learn-button").disabled = !store.lastAnswer && !store.currentBot.hasEarlierAnswer;
    element<HTMLInputElement>("local-enabled").checked = Boolean(store.state.validWorkspace);
    store.activities = store.currentBot.activities;
    store.pendingAction = undefined;
    renderActivities(store);
    renderChanges(store);
    renderPendingAction(store);
    renderWorkspaceLabel(store);
    renderPageTitle();
    syncControls();
    store.relevantMemoryRequest++;
    const relevant = element<HTMLDivElement>("relevant-list");
    relevant.className = "compact-list empty";
    relevant.textContent = t(store, "noRelevant");
  };

  const setDrawer = (page: DrawerPage | undefined): void => {
    const openingActivity = page === "activity" && store.drawerPage !== page;
    store.drawerPage = page;
    element<HTMLElement>("details-drawer").hidden = page === undefined;
    document.querySelector(".workbench")?.classList.toggle("drawer-open", page !== undefined);
    document.querySelector(".workbench")?.classList.toggle("changes-open", page === "changes");
    element<HTMLElement>("drawer-files").hidden = page !== "files";
    element<HTMLElement>("drawer-changes").hidden = page !== "changes";
    element<HTMLElement>("drawer-activity").hidden = page !== "activity";
    for (const name of ["files", "changes", "activity"] as const) {
      element<HTMLButtonElement>(`drawer-${name}-tab`).classList.toggle("active", page === name);
      const button = element<HTMLButtonElement>(`toggle-${name}`);
      button.classList.toggle("active", page === name);
      button.setAttribute("aria-expanded", String(page === name));
    }
    if (page === "changes") renderChanges(store);
    if (openingActivity) void refreshActivityMemory(store);
    if (page === "files") void renderFiles(store, syncControls);
  };

  const switchPage = (page: AppPage): void => {
    const currentlySettings = element("page-settings").classList.contains("active");
    if (page === "settings" && !currentlySettings) {
      store.lastNonSettingsPage = element("page-memory").classList.contains("active") ? "memory" : "workspace";
    }
    const returningToWorkspace = page === "workspace" && !element("page-workspace").classList.contains("active");
    document.body.classList.toggle("settings-open", page === "settings");
    document.querySelectorAll<HTMLElement>(".page").forEach((node) => node.classList.toggle("active", node.id === `page-${page}`));
    document.querySelectorAll<HTMLButtonElement>(".tab").forEach((node) => {
      const active = node.dataset.page === page;
      node.classList.toggle("active", active);
      if (active) node.setAttribute("aria-current", "page");
      else node.removeAttribute("aria-current");
    });
    element<HTMLDivElement>("workspace-actions").hidden = page !== "workspace";
    renderPageTitle();
    if (page === "memory") void refreshMemory(store);
    if (page === "settings") {
      hideSettingsFeedback(store);
      selectSettingsTab(store, store.activeSettingsTab);
      fillSettings(store);
    } else {
      store.settingsHeaderObserver?.disconnect();
      store.settingsHeaderObserver = undefined;
      clearSearchReveal(store);
      clearSettingsSearch(store, false);
      resetApiKeyVisibility(store);
      hideSettingsFeedback(store);
      ++store.storageRequest;
      store.storageItems = undefined;
    }
    if (returningToWorkspace) void refreshActivityMemory(store);
  };

  const closeSettings = (): void => {
    switchPage(store.lastNonSettingsPage);
    element<HTMLButtonElement>("settings-tab").focus({ preventScroll: true });
  };

  const selectBot = async (bot: DesktopBot): Promise<void> => {
    if (store.navigationPending || store.deletingHistory || document.body.classList.contains("task-running")) return;
    store.currentBot.draft = element<HTMLTextAreaElement>("task-input").value;
    if (!persistSessions(store)) return;
    setNavigationPending(true);
    try {
      if (!bot.turns.length && bot.turnCount > 0) await loadBotPage(bot);
      await clearImages(store);
      Object.assign(store.state, await getBridge().selectBot(bot.id));
      store.currentBot = bot;
      element<HTMLSelectElement>("mcp-server").value = "";
      store.currentDirectory = ".";
      setDrawer(undefined);
      switchPage("workspace");
      renderBot();
      void checkSelectedFolder(store, syncControls);
      setStatus(store, t(store, "ready"));
      persistSessions(store);
      element<HTMLTextAreaElement>("task-input").focus();
    } catch (error) {
      setStatus(store, `${t(store, "taskError")}: ${errorText(error)}`, "error");
    } finally {
      setNavigationPending(false);
    }
  };

  const showBotEditor = async (bot?: DesktopBot): Promise<void> => {
    const dialog = element<HTMLDialogElement>("bot-editor");
    if (dialog.open || store.navigationPending || document.body.classList.contains("task-running")) return;
    const name = element<HTMLInputElement>("bot-name");
    const instructions = element<HTMLTextAreaElement>("bot-instructions");
    element<HTMLElement>("bot-editor-title").textContent = t(store, bot ? "editBot" : "newBot");
    element<HTMLButtonElement>("save-bot").textContent = t(store, bot ? "saveBot" : "createBot");
    name.value = bot?.title ?? "";
    instructions.value = bot?.instructions ?? "";
    name.setCustomValidity("");
    dialog.returnValue = "";
    const closed = new Promise<void>((resolve) => dialog.addEventListener("close", () => resolve(), { once: true }));
    dialog.showModal();
    name.focus();
    await closed;
    if (dialog.returnValue !== "save") return;
    const profile = { title: name.value.trim(), instructions: instructions.value.trim() };
    if (bot) {
      Object.assign(bot, profile);
      renderPageTitle();
      renderNavigation();
      persistSessions(store, bot);
    } else {
      await selectBot(createBot(store, profile));
    }
  };

  const setRunning = (running: boolean): void => {
    element<HTMLTextAreaElement>("task-input").disabled = running;
    document.body.classList.toggle("task-running", running);
    element<HTMLButtonElement>("stop-button").hidden = !running;
    element<HTMLButtonElement>("stop-button").disabled = false;
    syncControls();
    renderImages(store);
    renderNavigation();
    if (element("page-settings").classList.contains("active")) void refreshStorage(store);
  };

  const runTask = async (): Promise<void> => {
    if (document.body.classList.contains("task-running") || store.workspaceModelSaving || store.navigationPending || store.deletingHistory) return;
    const input = element<HTMLTextAreaElement>("task-input");
    const taskImages = [...store.selectedImages];
    const task = input.value.trim() || (taskImages.length > 0 ? t(store, "defaultVisionTask") : "");
    if (!task) {
      input.focus();
      return;
    }
    const local = element<HTMLInputElement>("local-enabled").checked;
    const folderGrantVersion = local ? store.displayedGrantVersion : undefined;
    const toa = element<HTMLInputElement>("toa-enabled").checked;
    const mcpServer = element<HTMLSelectElement>("mcp-server").value || undefined;
    const webMode = element<HTMLSelectElement>("web-mode").value as WebMode;
    if (local && toa) {
      setStatus(store, `${t(store, "taskError")}: Local workspace mode cannot be used with Tree of Agents.`, "error");
      return;
    }
    if (taskImages.length > 0 && !visionEnabled(store)) {
      setStatus(store, `${t(store, "taskError")}: ${t(store, "visionOnly")}`, "error");
      return;
    }
    if (toa) {
      const config = store.state.config;
      const thinking = config.thinkingEnabled ? t(store, "on") : t(store, "off");
      const imageLine = taskImages.length > 0 ? `\n${t(store, "images")}: ${taskImages.length} (${t(store, "imagesToa")})` : "";
      const message = `${t(store, "confirmToa")}\n\n${config.model}\n${t(store, "thinking")}: ${thinking} (${config.reasoningEffort})\n${t(store, "workers")}: ${element<HTMLSelectElement>("toa-workers").value}\n${t(store, "web")}: ${t(store, webMode)}\n${t(store, "budget")}: ${config.toaTokenBudget}\n${t(store, "timeout")}: ${config.toaTimeout}s${imageLine}`;
      if (!window.confirm(message)) return;
    }

    if (store.dirtyHistory.size && !persistSessions(store)) return;
    // Commit the draft and its attachments only after the main process accepts the task.
    const turnId = crypto.randomUUID();
    const beginTurn = () => {
      if (store.activeTurn && store.activeAnswer) return { turn: store.activeTurn, answer: store.activeAnswer };
      input.value = "";
      element<HTMLSelectElement>("mcp-server").value = "";
      resizeTaskInput();
      store.currentBot.draft = "";
      store.currentBot.updatedAt = Date.now();
      store.activeTurn = { turnId, createdAt: store.currentBot.updatedAt, task, images: taskImages, answer: "", status: "running", commands: [], changes: [] };
      store.currentBot.turns.push(store.activeTurn);
      store.currentBot.turnCount++;
      store.activeAnswer = appendTask(task, taskImages);
      store.activeAnswer.parentElement!.dataset.turnId = turnId;
      store.lastAnswer = "";
      store.actionExpired = false;
      store.activities = [];
      store.currentBot.activities = store.activities;
      store.commandLogs.clear();
      store.pendingAction = undefined;
      renderPendingAction(store);
      renderActivities(store);
      renderPageTitle();
      persistSessions(store);
      element<HTMLDetailsElement>("task-options").open = false;
      void refreshActivityMemory(store);
      setStatus(store, t(store, "working"), "busy");
      return { turn: store.activeTurn, answer: store.activeAnswer };
    };
    store.onTaskStarted = beginTurn;
    setRunning(true);
    try {
      // Keep an uninterrupted workday bounded too. Retain extra pages the user explicitly opened.
      if (!store.currentBot.expandedHistory && store.currentBot.turns.length >= 2 * BOT_PAGE_SIZE) {
        await loadBotPage(store.currentBot);
        renderBot();
        element<HTMLInputElement>("local-enabled").checked = local;
      }
      const options: RendererTaskOptions = {
        sessionId: store.currentBot.id,
        turnId,
        task,
        botProfile: { name: store.currentBot.title, instructions: store.currentBot.instructions },
        webMode,
        mcpServer,
        toa,
        toaWorkers: element<HTMLSelectElement>("toa-workers").value === "1" ? 1 : 2,
        stream: store.state.stream,
        local,
        imageIds: taskImages.map((image) => image.id),
        imageDetail: element<HTMLSelectElement>("image-detail").value as ImageDetail,
        folderGrantVersion,
      };
      let result = await getBridge().runTask(options);
      if ("folderAccessChanged" in result) {
        // A replacement grant has its own root, even when Files is closed.
        ++store.fileRequest;
        store.currentDirectory = ".";
        store.directoryGrantVersion = result.folderAccessChanged.folderGrantVersion;
        element<HTMLDivElement>("file-location").textContent = ".";
        element<HTMLDivElement>("file-list").replaceChildren();
        Object.assign(store.state, result.folderAccessChanged);
        syncControls();
        if (store.drawerPage === "files" && store.state.validWorkspace) void renderFiles(store, syncControls);
        if (store.state.validWorkspace) {
          setStatus(store, interpolate(t(store, "folderChanged"), { folder: store.state.validWorkspace }));
          return;
        }
        if (!window.confirm(t(store, "chatWithoutFolder"))) {
          setStatus(store, t(store, "folderMissing"));
          return;
        }
        result = await getBridge().runTask({ ...options, local: false, folderGrantVersion: undefined });
        if ("folderAccessChanged" in result) throw new Error("Unexpected folder check for an ordinary chat.");
      }
      const { turn, answer } = beginTurn();
      if (result.taskId) turn.taskId = result.taskId;
      turn.answer = result.content;
      turn.status = "complete";
      turn.partial = result.partial;
      turn.workers = result.workers;
      store.lastAnswer = result.content;
      answer.classList.remove("busy-answer");
      renderMarkdown(answer, result.content);
      if (result.partial) {
        const warning = document.createElement("p");
        warning.className = "warning";
        warning.textContent = partialWarning(store, turn);
        answer.append(warning);
      }
      if (store.activePreview) {
        store.activePreview.cancel();
        scrollTimelineToEnd();
      }
      element<HTMLButtonElement>("learn-button").disabled = false;
      setStatus(store, t(store, "done"));
    } catch (error) {
      if (!store.activeTurn || !store.activeAnswer) {
        setStatus(store, `${t(store, "taskError")}: ${errorText(error)}`, "error");
        return;
      }
      const turn = store.activeTurn;
      const answer = store.activeAnswer;
      store.activePreview?.cancel();
      answer.classList.remove("busy-answer");
      answer.classList.add("error-copy");
      answer.textContent = `${t(store, "taskError")}: ${errorText(error)}`;
      turn.answer = answer.textContent;
      turn.status = "error";
      setStatus(store, `${t(store, "taskError")}: ${errorText(error)}`, "error");
      if (store.state.accountSignedIn) {
        try { store.state = await getBridge().state(); fillSettings(store); }
        catch { /* Keep the task error visible if refreshing account state also fails. */ }
      }
      if (local && store.drawerPage === "files") void renderFiles(store, syncControls);
    } finally {
      store.activePreview = undefined;
      clearPendingAction(store);
      store.onTaskStarted = undefined;
      if (store.activeTurn) {
        store.selectedImages = [];
        void getBridge().clearImages().catch(() => undefined);
      }
      persistSessions(store);
      store.activeAnswer = undefined;
      store.activeTurn = undefined;
      setRunning(false);
    }
  };

  const applyLanguage = (): void => {
    document.documentElement.lang = store.state.language;
    document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((node) => {
      const key = node.dataset.i18n as Parameters<typeof t>[1] | undefined;
      if (key) node.textContent = t(store, key);
    });
    document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("[data-i18n-placeholder]").forEach((node) => {
      const key = node.dataset.i18nPlaceholder as Parameters<typeof t>[1] | undefined;
      if (key) node.placeholder = t(store, key);
    });
    document.querySelectorAll<HTMLElement>("[data-i18n-label]").forEach((node) => {
      const label = t(store, node.dataset.i18nLabel as Parameters<typeof t>[1]);
      node.setAttribute("aria-label", label);
      node.title = label;
    });
    document.querySelectorAll<HTMLButtonElement>(".nav-button").forEach((node) => {
      const label = node.querySelector(".nav-label")?.textContent ?? "";
      node.setAttribute("aria-label", label);
      node.title = label;
    });
    const mcp = element<HTMLSelectElement>("mcp-server");
    const selected = mcp.value;
    const servers = store.state.mcpServers ?? [];
    element<HTMLLabelElement>("mcp-control").hidden = !servers.length && !store.state.mcpConfigError;
    mcp.replaceChildren(new Option(store.state.mcpConfigError ?? t(store, "off"), ""), ...servers.map((name) => new Option(name, name)));
    mcp.disabled = Boolean(store.state.mcpConfigError);
    if (servers.includes(selected)) mcp.value = selected;
    element<HTMLSelectElement>("web-mode").options[0]!.text = t(store, "auto");
    element<HTMLSelectElement>("web-mode").options[1]!.text = t(store, "on");
    element<HTMLSelectElement>("web-mode").options[2]!.text = t(store, "off");
    if (store.aboutCopyTimer !== undefined) window.clearTimeout(store.aboutCopyTimer);
    store.aboutCopyTimer = undefined;
    updateAboutVersionLabel(store, false);
    updateApiKeyToggleLabel(store);
    renderShortcutsPlatform(store);
    renderSettingsSearch(store);
    if (element<HTMLInputElement>("setting-budget").getAttribute("aria-invalid") === "true") validateNumericField(store, "budget");
    if (element<HTMLInputElement>("setting-timeout").getAttribute("aria-invalid") === "true") validateNumericField(store, "timeout");
    if (element("page-settings").classList.contains("active")) renderStorage(store);
    renderWorkspaceLabel(store);
    renderActivities(store);
    renderChanges(store);
    // Existing cards are snapshots too; switching language must keep their expanded state.
    const changes = new Map(botChanges(store).map((change) => [change.id, change]));
    document.querySelectorAll<HTMLDetailsElement>(".turn .file-change").forEach((card) => {
      const change = changes.get(card.dataset.changeId ?? "");
      if (change) card.replaceWith(fileChangeCard(store, change, card.open));
    });
    renderPendingAction(store);
    renderImages(store);
    renderNavigation();
    renderPageTitle();
    if (!store.activeAnswer) setStatus(store, t(store, "ready"));
  };

  const applyCommittedOutcome = (outcome: CommittedOutcome): void => {
    const bot = store.bots.find((item) => item.id === outcome.botId);
    if (!bot) return;
    const loaded = bot.turns.find((item) => item.turnId === outcome.turnId);
    const archived = loaded ? undefined : getBridge().findBotTurn(bot.id, outcome.turnId);
    const pending = store.dirtyHistory.get(bot);
    const turn = loaded ?? (pending && [...pending].find((item) => item.turnId === outcome.turnId)) ?? archived?.turn;
    if (!turn) return;
    const container = bot === store.currentBot ? Array.from(document.querySelectorAll<HTMLElement>(".turn"))
      .find((item) => item.dataset.turnId === turn.turnId) : undefined;
    const event = outcome.event;
    if (event.type === "file-change") {
      if (!turn.changes.some((change) => change.id === event.change.id)) {
        turn.changes.push(event.change);
        if (container) {
          container.append(fileChangeCard(store, event.change, true));
          renderChanges(store);
          void renderFiles(store, syncControls);
        }
      }
    } else {
      const history = turn.committedActivities ??= [];
      if (!history.some((activity) => activity.id === outcome.id)) {
        const activity = { ...event.activity, id: outcome.id };
        history.push(activity);
        if (container) renderPendingMutation(store, turn, container);
        if (archived?.latest || turn === bot.turns.at(-1)) {
          bot.activities.push(activity);
          if (bot === store.currentBot) renderActivities(store);
        }
      }
    }
    if (!persistSessions(store, bot, turn)) return;
    if (archived && event.type === "file-change") {
      if (!bot.olderChangePaths.includes(event.change.path)) bot.olderChangePaths.push(event.change.path);
      bot.olderChanges = undefined;
      bot.olderChangesRequest = undefined;
      if (bot === store.currentBot) renderChanges(store);
    }
    void getBridge().acknowledgeOutcome(outcome.id).catch(() => undefined);
  };

  return {
    applyLanguage,
    botChanges: () => botChanges(store),
    chooseImages: () => chooseImages(store),
    clearPendingAction: (expired) => clearPendingAction(store, expired),
    closeSettings,
    decideLocalAction: (approved) => decideLocalAction(store, approved),
    deleteSelectedHistory: () => deleteSelectedHistory(store, { renderBot, renderNavigation }),
    fillSettings: () => fillSettings(store),
    persistSessions: (bot, turn) => persistSessions(store, bot, turn),
    refreshStorage: () => refreshStorage(store),
    renderBot,
    renderCommand,
    renderFiles: () => renderFiles(store, syncControls),
    renderNavigation,
    renderPendingAction: () => renderPendingAction(store),
    renderStorage: () => renderStorage(store),
    runTask,
    saveWorkspaceModelSelection: (field) => saveWorkspaceModelSelection(store, field),
    selectBot,
    selectSettingsTab: (tab, options) => selectSettingsTab(store, tab, options),
    setDrawer,
    setRunning,
    setStatus: (text, tone) => setStatus(store, text, tone),
    showBotEditor,
    storageSelection: () => storageSelection(store),
    switchPage,
    syncWorkspaceControls: syncControls,
    updateFolderAccess: (revoke) => updateFolderAccess(store, revoke, setNavigationPending, syncControls),
    applyCommittedOutcome,
  };
}
