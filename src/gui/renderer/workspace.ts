import { BOT_PAGE_SIZE } from "../transcript";
import type { ApprovalDecision } from "../../local-tools";
import { renderMarkdown } from "./answer-view";
import { clearPendingAction, decideLocalAction, renderActivities, renderPendingAction, renderPendingMutation } from "./approvals";
import { renderBotList } from "./bot-list";
import { botChanges, fileChangeCard, renderChanges } from "./diff-view";
import {
  clearMcpServers, queueComposer, queueMessage, renderMcpServers, renderQueue, resizeTaskInput, returnToComposer, saveDraft, selectedMcpServers, type QueuedMessage,
} from "./composer";
import { el, element, errorText, getBridge } from "./dom";
import { checkSelectedFolder, chooseImages, clearImages, renderFiles, renderImages, renderWorkspaceLabel, updateFolderAccess, visionEnabled } from "./files";
import { interpolate } from "./i18n";
import { refreshMemory } from "./memory";
import { createBot, loadBotPage, persistSessions, scheduleSessionSave } from "./sessions";
import {
  clearSearchReveal, fillSettings, keepTaskOptions, renderShortcutsPlatform, resetApiKeyVisibility,
  saveWorkspaceModelSelection, selectSettingsTab, syncWorkspaceControls,
  updateAboutVersionLabel, updateApiKeyToggleLabel,
} from "./settings";
import { clearSettingsSearch, renderSettingsSearch } from "./settings-search";
import { renderRunStatus, showRunStatus } from "./run-status";
import { t, type RendererStore } from "./state";
import { restoreTaskMode, taskMode } from "./task-mode";
import { renderTurnActions, type ResendActions } from "./turn-actions";
import { inputTokens, outputTokens } from "../../tokens";
import { followTimeline, scrollTimelineToEnd } from "./timeline-scroll";
import { activityStep } from "./turn-steps";
import {
  changeStep, commandCard, flushNarration, recordOutcome, renderCommand as renderTurnCommand, renderFinishedTurn, settleAnswer, translateFinishedTurns,
} from "./turn-view";
import { hideSettingsFeedback, reportTaskError, setStatus } from "./status";
import { deleteSelectedHistory, refreshStorage, renderStorage, storageSelection } from "./storage";
import type {
  AppPage, CommittedOutcome, ConversationTurn, DesktopBot, DrawerPage,
  ImageDetail, RendererTaskOptions, SelectedImage, SettingsTab,
  ShellCommandEvent, WebMode, WorkspaceModelSelection,
} from "./types";

export function createWorkspaceActions(store: RendererStore) {
  const syncControls = (): void => syncWorkspaceControls(store);

  const setTimelineEmpty = (empty: boolean): void => {
    const home = element<HTMLDivElement>("timeline-empty");
    home.querySelector(".home-sprout")?.remove();
    home.hidden = !empty;
  };

  const renderPageTitle = (): void => {
    const page = document.querySelector<HTMLButtonElement>(".tab.active")?.dataset.page;
    syncControls();
    const shown = store.peekBot ?? store.currentBot;
    element<HTMLElement>("welcome-hint").textContent = store.currentBot?.instructions || t(store, "welcomeHint");
    element<HTMLHeadingElement>("page-title").textContent = page === "settings" ? t(store, "settings")
      : page === "memory" ? t(store, "memory") : shown?.title ?? "Ya";
  };

  const togglePin = (bot: DesktopBot): void => {
    bot.pinned = !bot.pinned;
    renderNavigation();
    document.querySelector<HTMLElement>(`[data-bot-id="${CSS.escape(bot.id)}"] + .bot-pin`)?.focus({ preventScroll: true });
    persistSessions(store, bot);
  };

  const renderNavigation = (): void => {
    renderBotList(store, (bot) => void selectBot(bot), togglePin);
    const disabled = store.navigationPending || document.body.classList.contains("task-running");
    for (const id of ["older-turns", "edit-bot", "new-bot", "choose-workspace", "revoke-folder"]) {
      element<HTMLButtonElement>(id).disabled = disabled;
    }
  };

  const setNavigationPending = (pending: boolean): void => {
    store.navigationPending = pending;
    renderNavigation();
    syncControls();
    renderImages(store);
  };

  const appendTask = (task: string, images: SelectedImage[]): HTMLElement => {
    setTimelineEmpty(false);
    const answer = appendTurn(element("timeline"), task, images);
    scrollTimelineToEnd();
    return answer;
  };

  const appendTurn = (timeline: HTMLElement, task: string, images: SelectedImage[]): HTMLElement => {
    const prompt = el("div", "prompt-bubble",
      el("div", undefined, task),
      images.length > 0 && el("div", "prompt-images", ...images.map((image) => el("span", "prompt-image", `▧ ${image.name}`))),
    );
    const answer = el("div", { className: "answer-card prose busy-answer", attrs: { "aria-live": "polite" } }, t(store, "working"));
    timeline.append(el("article", "turn", prompt, answer));
    return answer;
  };

  const renderCommand = (event: ShellCommandEvent): void => {
    renderTurnCommand(store, event);
    if (!store.activeTurn) return;
    scheduleSessionSave(store);
    if (event.type === "start" && store.activeAnswer) setStatus(store, t(store, "working"), "busy");
  };

  const showChanges = (): void => setDrawer("changes");

  const resend: ResendActions = {
    retry: (turn) => {
      const message = { task: turn.task, mcpServers: selectedMcpServers() };
      clearMcpServers();
      void runTask(message);
    },
    edit: (turn) => {
      returnToComposer(store, [{ task: turn.task, mcpServers: [] }]);
      element<HTMLTextAreaElement>("task-input").focus();
      if (turn.images.length) setStatus(store, t(store, "imagesAgain"));
    },
  };

  const renderTurn = (timeline: HTMLElement, turn: ConversationTurn, readOnly = false): void => {
    const answer = appendTurn(timeline, turn.task, turn.images);
    const article = answer.parentElement!;
    if (turn.turnId) article.dataset.turnId = turn.turnId;
    renderPendingMutation(store, turn, article);
    answer.classList.remove("busy-answer");
    if (turn.status === "error") {
      answer.textContent = turn.answer;
      answer.classList.add("error-copy");
    } else {
      renderMarkdown(answer, turn.answer);
    }
    if (turn.partial || turn.status === "interrupted") {
      answer.append(el("p", "warning", t(store, turn.status === "interrupted" ? "interrupted" : "partial")));
    }
    if (turn.steps) renderFinishedTurn(store, turn, answer, readOnly ? undefined : showChanges);
    else {
      // An earlier version saved no order: commands first, then changes.
      article.append(...turn.commands.map((command) => commandCard(store, command)),
        ...(turn.changes ?? []).map((change) => fileChangeCard(store, change, true)));
    }
    renderTurnActions(store, turn, article, readOnly ? undefined : resend);
  };

  const renderBot = (): void => {
    const timeline = element<HTMLDivElement>("timeline");
    timeline.querySelectorAll(".turn").forEach((turn) => turn.remove());
    store.commandLogs.clear();
    element("older-turns").hidden = store.currentBot.before === undefined;
    for (const turn of store.currentBot.turns) renderTurn(timeline, turn);
    setTimelineEmpty(store.currentBot.turns.length === 0);
    scrollTimelineToEnd("instant");
    element<HTMLTextAreaElement>("task-input").value = store.currentBot.draft;
    resizeTaskInput();
    restoreTaskMode(store);
    store.activities = store.currentBot.activities;
    store.pendingAction = undefined;
    renderActivities(store);
    renderChanges(store);
    renderPendingAction(store);
    renderWorkspaceLabel(store);
    renderPageTitle();
    syncControls();
  };

  const setDrawer = (page: DrawerPage | undefined): void => {
    store.drawerPage = page;
    element<HTMLElement>("details-drawer").hidden = page === undefined;
    document.querySelector(".workbench")?.classList.toggle("drawer-open", page !== undefined);
    document.querySelector(".workbench")?.classList.toggle("changes-open", page === "changes");
    for (const name of ["files", "changes", "activity"] as const) {
      element(`drawer-${name}`).hidden = page !== name;
      element(`drawer-${name}-tab`).classList.toggle("active", page === name);
      const button = element<HTMLButtonElement>(`toggle-${name}`);
      button.classList.toggle("active", page === name);
      button.setAttribute("aria-expanded", String(page === name));
    }
    if (page === "changes") renderChanges(store);
    if (page === "files") void renderFiles(store, syncControls);
  };

  const switchPage = (page: AppPage): void => {
    const currentlySettings = element("page-settings").classList.contains("active");
    if (page === "settings" && !currentlySettings) {
      store.lastNonSettingsPage = element("page-memory").classList.contains("active") ? "memory" : "workspace";
    }
    document.body.dataset.page = page;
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
    // A hidden timeline cannot scroll: catch up with what arrived meanwhile.
    if (page === "workspace") followTimeline("instant");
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
  };

  const closeSettings = (): void => {
    switchPage(store.lastNonSettingsPage);
    element<HTMLButtonElement>("settings-tab").focus({ preventScroll: true });
  };

  /* While a task runs, its bot stays selected: another bot's conversation is only shown over it. */

  let peekRequest = 0;

  const renderPeek = (bot: DesktopBot): void => {
    const timeline = element<HTMLDivElement>("peek-timeline");
    element("peek-note").textContent = interpolate(t(store, "peekNote"), { name: store.currentBot.title });
    element("peek-back").textContent = interpolate(t(store, "peekBack"), { name: store.currentBot.title });
    timeline.replaceChildren();
    if (bot.before !== undefined) {
      timeline.append(el("button", { type: "button", className: "small-button", onClick: () => void showOlder() }, t(store, "olderTurns")));
    }
    if (!bot.turns.length) timeline.append(el("p", "muted", t(store, "peekEmpty")));
    for (const turn of bot.turns) renderTurn(timeline, turn, true);
    const showOlder = async (): Promise<void> => {
      const fromBottom = timeline.scrollHeight - timeline.scrollTop;
      try {
        await loadBotPage(bot, bot.before);
        if (store.peekBot !== bot) return;
        renderPeek(bot);
        timeline.scrollTo({ top: timeline.scrollHeight - fromBottom, behavior: "instant" });
      } catch (error) { reportTaskError(store, error); }
    };
  };

  const closePeek = (): void => {
    ++peekRequest;
    if (!store.peekBot) return;
    store.peekBot = undefined;
    document.body.classList.remove("peeking");
    element("peek").hidden = true;
    element("peek-timeline").replaceChildren();
    renderNavigation();
    renderPageTitle();
    followTimeline("instant");
  };

  const openPeek = async (bot: DesktopBot): Promise<void> => {
    const request = ++peekRequest;
    try {
      if (!bot.turns.length && bot.turnCount > 0) await loadBotPage(bot);
    } catch (error) {
      reportTaskError(store, error);
      return;
    }
    // Another click, an approval, or the end of the task can come first.
    if (request !== peekRequest) return;
    if (!document.body.classList.contains("task-running")) return selectBot(bot);
    store.peekBot = bot;
    setDrawer(undefined);
    document.body.classList.add("peeking");
    element("peek").hidden = false;
    switchPage("workspace");
    renderPeek(bot);
    renderNavigation();
    const timeline = element("peek-timeline");
    timeline.scrollTo({ top: timeline.scrollHeight, behavior: "instant" });
  };

  const selectBot = async (bot: DesktopBot): Promise<void> => {
    if (store.navigationPending || store.deletingHistory) return;
    if (document.body.classList.contains("task-running")) {
      if (bot !== store.currentBot) return openPeek(bot);
      closePeek();
      switchPage("workspace");
      return;
    }
    store.currentBot.draft = element<HTMLTextAreaElement>("task-input").value;
    if (!persistSessions(store)) return;
    setNavigationPending(true);
    try {
      if (!bot.turns.length && bot.turnCount > 0) await loadBotPage(bot);
      await clearImages(store);
      Object.assign(store.state, await getBridge().selectBot(bot.id));
      store.currentBot.changeArchive = undefined;
      store.currentBot = bot;
      clearMcpServers();
      store.currentDirectory = ".";
      setDrawer(undefined);
      switchPage("workspace");
      renderBot();
      void checkSelectedFolder(store, syncControls);
      setStatus(store, t(store, "ready"));
      persistSessions(store);
      element<HTMLTextAreaElement>("task-input").focus();
    } catch (error) {
      reportTaskError(store, error);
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

  const undoChanges = async (): Promise<void> => {
    if (document.body.classList.contains("task-running") || store.navigationPending) return;
    setNavigationPending(true);
    try {
      const outcome = await getBridge().undoChanges(store.currentBot.id);
      if (outcome === "cancelled") return;
      setStatus(store, outcome === "none" ? t(store, "undoNone")
        : interpolate(t(store, outcome.failed ? "undoPartly" : "undoDone"), { count: outcome.undone, failed: outcome.failed }));
    } catch (error) {
      reportTaskError(store, error);
    } finally {
      setNavigationPending(false);
    }
  };

  const setRunning = (running: boolean): void => {
    document.body.classList.toggle("task-running", running);
    element<HTMLButtonElement>("stop-button").hidden = !running;
    element<HTMLButtonElement>("stop-button").disabled = false;
    showRunStatus(store, running);
    syncControls();
    renderImages(store);
    renderNavigation();
    if (element("page-settings").classList.contains("active")) void refreshStorage(store);
  };

  /** Sends the composer's text or the given message, then the messages queued meanwhile. While a task runs, queues it. */
  const runTask = async (message?: QueuedMessage): Promise<void> => {
    if (document.body.classList.contains("task-running")) {
      if (message) queueMessage(store, message);
      else queueComposer(store);
      return;
    }
    if (store.workspaceModelSaving || store.navigationPending || store.deletingHistory) return;
    let queued: QueuedMessage | undefined;
    let outcome = await sendTask(message);
    while (outcome === "complete" && store.queue.length) {
      queued = store.queue.shift()!;
      renderQueue(store);
      outcome = await sendTask(queued);
    }
    // After a failure or Stop, the next step is the user's decision.
    const unsent = [...(queued && outcome === "unsent" ? [queued] : []), ...store.queue];
    if (unsent.length) {
      store.queue = [];
      renderQueue(store);
      returnToComposer(store, unsent);
    }
    const peeked = store.peekBot;
    closePeek();
    if (peeked) await selectBot(peeked);
  };

  /** "unsent": the main process did not accept the task, so there is no turn for it. */
  const sendTask = async (message?: QueuedMessage): Promise<"complete" | "failed" | "unsent"> => {
    const input = element<HTMLTextAreaElement>("task-input");
    const taskImages = message ? [] : [...store.selectedImages];
    const task = message?.task ?? (input.value.trim() || (taskImages.length > 0 ? t(store, "defaultVisionTask") : ""));
    if (!task) {
      input.focus();
      return "unsent";
    }
    const mode = taskMode();
    const local = mode !== "off";
    const folderGrantVersion = local ? store.displayedGrantVersion : undefined;
    const exec = mode === "exec";
    const plan = mode === "plan";
    const mcpServers = message?.mcpServers ?? selectedMcpServers();
    const webMode = element<HTMLSelectElement>("web-mode").value as WebMode;
    if (taskImages.length > 0 && !visionEnabled(store)) {
      setStatus(store, `${t(store, "taskError")}: ${t(store, "visionOnly")}`, "error");
      return "unsent";
    }
    if (store.dirtyHistory.size && !persistSessions(store)) return "unsent";
    // Commit the draft and its attachments only after the main process accepts the task.
    const turnId = crypto.randomUUID();
    const beginTurn = () => {
      if (store.activeTurn && store.activeAnswer) return { turn: store.activeTurn, answer: store.activeAnswer };
      if (!message) {
        input.value = "";
        input.readOnly = false;
        clearMcpServers();
        resizeTaskInput();
      }
      saveDraft(store);
      store.currentBot.updatedAt = Date.now();
      store.activeTurn = { turnId, createdAt: store.currentBot.updatedAt, task, images: taskImages, answer: "", status: "running", commands: [], changes: [], steps: [] };
      store.currentBot.turns.push(store.activeTurn);
      store.currentBot.turnCount++;
      store.activeAnswer = appendTask(task, taskImages);
      store.activeAnswer.parentElement!.dataset.turnId = turnId;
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
      setStatus(store, t(store, "working"), "busy");
      return { turn: store.activeTurn, answer: store.activeAnswer };
    };
    store.onTaskStarted = beginTurn;
    let outcome: "complete" | "failed" | "unsent" = "unsent";
    // Until the task is accepted, the composer still holds its text.
    if (!message) input.readOnly = true;
    setRunning(true);
    try {
      // Keep an uninterrupted workday bounded too. Retain extra pages the user explicitly opened.
      if (!store.currentBot.expandedHistory && store.currentBot.turns.length >= 2 * BOT_PAGE_SIZE) {
        await loadBotPage(store.currentBot);
        store.currentBot.draft = input.value;
        keepTaskOptions(store, renderBot);
      }
      const options: RendererTaskOptions = {
        sessionId: store.currentBot.id,
        turnId,
        task,
        botProfile: { name: store.currentBot.title, instructions: store.currentBot.instructions },
        webMode,
        ...(mcpServers.length ? { mcpServers } : {}),
        stream: store.state.stream,
        local,
        ...(exec ? { exec } : {}),
        ...(plan ? { plan } : {}),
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
          return outcome;
        }
        if (!window.confirm(t(store, "chatWithoutFolder"))) {
          setStatus(store, t(store, "folderMissing"));
          return outcome;
        }
        result = await getBridge().runTask({ ...options, local: false, exec: false, plan: false, folderGrantVersion: undefined });
        if ("folderAccessChanged" in result) throw new Error("Unexpected folder check for an ordinary chat.");
      }
      const { turn, answer } = beginTurn();
      settleAnswer(store, result.content);
      turn.status = "complete";
      outcome = "complete";
      const tokens = { input: inputTokens(result.usage), output: outputTokens(result.usage) };
      if (tokens.input || tokens.output) turn.tokens = tokens;
      answer.classList.remove("busy-answer");
      renderMarkdown(answer, result.content);
      if (store.activePreview) {
        store.activePreview.cancel();
        followTimeline();
      }
      setStatus(store, t(store, "done"));
    } catch (error) {
      if (!store.activeTurn || !store.activeAnswer) {
        reportTaskError(store, error);
        return outcome;
      }
      outcome = "failed";
      const turn = store.activeTurn;
      const answer = store.activeAnswer;
      flushNarration(store);
      store.activePreview?.cancel();
      answer.classList.remove("busy-answer");
      answer.classList.add("error-copy");
      answer.textContent = `${t(store, "taskError")}: ${errorText(error)}`;
      turn.answer = answer.textContent;
      turn.status = "error";
      reportTaskError(store, error);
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
        store.activeTurn.durationMs = Date.now() - (store.activeTurn.createdAt ?? Date.now());
        if (store.activeAnswer) {
          renderFinishedTurn(store, store.activeTurn, store.activeAnswer, showChanges);
          renderTurnActions(store, store.activeTurn, store.activeAnswer.parentElement!, resend);
        }
        followTimeline();
        if (!message) {
          store.selectedImages = [];
          void getBridge().clearImages().catch(() => undefined);
        }
      }
      persistSessions(store);
      store.activeAnswer = undefined;
      store.activeTurn = undefined;
      input.readOnly = false;
      setRunning(false);
    }
    return outcome;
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
    renderMcpServers(store);
    const webModeOptions = element<HTMLSelectElement>("web-mode").options;
    (["auto", "on", "off"] as const).forEach((key, index) => { webModeOptions[index]!.text = t(store, key); });
    if (store.aboutCopyTimer !== undefined) window.clearTimeout(store.aboutCopyTimer);
    store.aboutCopyTimer = undefined;
    updateAboutVersionLabel(store, false);
    updateApiKeyToggleLabel(store);
    renderShortcutsPlatform(store);
    renderSettingsSearch(store);
    if (element("page-settings").classList.contains("active")) renderStorage(store);
    renderWorkspaceLabel(store);
    renderActivities(store);
    renderChanges(store);
    // Existing cards are snapshots too; switching language must keep their expanded state.
    const changes = new Map(botChanges(store).map((change) => [change.id, change]));
    document.querySelectorAll<HTMLDetailsElement>(".turn .file-change").forEach((card) => {
      const change = changes.get(card.dataset.changeId ?? "");
      if (change) card.replaceWith((card.closest(".steps") ? changeStep : fileChangeCard)(store, change, card.open));
    });
    translateFinishedTurns(store);
    for (const article of element("timeline").querySelectorAll<HTMLElement>(".turn")) {
      const turn = store.currentBot.turns.find((item) => item.turnId !== undefined && item.turnId === article.dataset.turnId);
      if (turn && turn !== store.activeTurn) renderTurnActions(store, turn, article, resend);
    }
    if (store.peekBot) renderPeek(store.peekBot);
    renderQueue(store);
    renderRunStatus(store);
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
    const answer = container?.querySelector<HTMLElement>(":scope > .answer-card") ?? undefined;
    const event = outcome.event;
    if (event.type === "file-change") {
      if (!turn.changes.some((change) => change.id === event.change.id)) {
        turn.changes.push(event.change);
        recordOutcome(store, turn, { kind: "change", id: event.change.id }, answer, showChanges);
        if (container) {
          if (!turn.steps) container.append(fileChangeCard(store, event.change, true));
          renderChanges(store);
          void renderFiles(store, syncControls);
        }
      }
    } else {
      const history = turn.committedActivities ??= [];
      if (!history.some((activity) => activity.id === outcome.id)) {
        const activity = { ...event.activity, id: outcome.id };
        history.push(activity);
        const step = activityStep(activity);
        if (step) recordOutcome(store, turn, step, answer, showChanges);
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
      bot.changeArchive = undefined;
      if (bot === store.currentBot) renderChanges(store);
    }
    void getBridge().acknowledgeOutcome(outcome.id).catch(() => undefined);
  };

  return {
    applyLanguage,
    botChanges: () => botChanges(store),
    chooseImages: () => chooseImages(store),
    closePeek,
    clearPendingAction: (expired?: boolean) => clearPendingAction(store, expired),
    closeSettings,
    decideLocalAction: (approved: ApprovalDecision) => decideLocalAction(store, approved),
    deleteSelectedHistory: () => deleteSelectedHistory(store, { renderBot: () => keepTaskOptions(store, renderBot), renderNavigation }),
    fillSettings: () => fillSettings(store),
    persistSessions: (bot?: DesktopBot, turn?: ConversationTurn) => persistSessions(store, bot, turn),
    refreshStorage: () => refreshStorage(store),
    renderBot,
    renderCommand,
    renderFiles: () => renderFiles(store, syncControls),
    renderNavigation,
    renderPendingAction: () => renderPendingAction(store),
    renderStorage: () => renderStorage(store),
    runTask,
    saveWorkspaceModelSelection: (field: WorkspaceModelSelection["field"]) => saveWorkspaceModelSelection(store, field),
    selectBot,
    selectSettingsTab: (tab: SettingsTab, options?: { preserveSearch?: boolean; focusTab?: boolean }) => selectSettingsTab(store, tab, options),
    setDrawer,
    setNavigationPending,
    setRunning,
    setStatus: (text: string, tone?: "normal" | "busy" | "error") => setStatus(store, text, tone),
    showBotEditor,
    storageSelection: () => storageSelection(store),
    switchPage,
    syncWorkspaceControls: syncControls,
    undoChanges,
    updateFolderAccess: (revoke: boolean) => updateFolderAccess(store, revoke, setNavigationPending, syncControls),
    applyCommittedOutcome,
  };
}

export type WorkspaceActions = ReturnType<typeof createWorkspaceActions>;
