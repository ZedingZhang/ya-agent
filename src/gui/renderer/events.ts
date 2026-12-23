import { StreamingAnswerPreview } from "./answer-view";
import { refreshBotTimes } from "./bot-list";
import { fillExample, resizeTaskInput, saveDraft } from "./composer";
import { renderRunStatus } from "./run-status";
import { rememberTaskMode } from "./task-mode";
import { clearPendingAction, renderActivities, renderPendingAction, respondToAction } from "./approvals";
import { renderChanges } from "./diff-view";
import { el, element, errorText, getBridge, localDay } from "./dom";
import { checkSelectedFolder, clearImages } from "./files";
import { saveMemory } from "./memory";
import { createBot, loadBotPage, loadSessionHistory, persistSessions, scheduleSessionSave } from "./sessions";
import {
  fillSettings, keepTaskOptions, saveSettings, signInDeepSeek,
  signOutDeepSeek, updateAboutVersionLabel, updateApiKeyToggleLabel,
} from "./settings";
import { clearSettingsSearch, renderSettingsSearch, revealSettingTarget, setHighlightedSearchResult } from "./settings-search";
import { t, type RendererStore } from "./state";
import { reportTaskError, setStatus } from "./status";
import { SETTINGS_TABS, type AppPage, type SettingsTab, type TodoItem } from "./types";
import { followTimeline, holdTimelineAt, registerTimelineScroll } from "./timeline-scroll";
import { activityStep } from "./turn-steps";
import { recordStep } from "./turn-view";
import { registerCodeCopy } from "./turn-actions";
import type { WorkspaceActions } from "./workspace";

/*
 * DOM event wiring and renderer startup. The behaviour each handler triggers
 * lives in createWorkspaceActions (workspace.ts) and the feature modules; this
 * file only connects elements, shortcuts and bridge task events to them.
 */

function registerHomeSprout(): void {
  const timeline = element<HTMLDivElement>("timeline");
  const home = element<HTMLDivElement>("timeline-empty");
  const template = element<HTMLTemplateElement>("sprout-artwork");
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let codeFill = false;

  timeline.addEventListener("click", (event) => {
    if (event.button !== 0 || (event.target !== home && event.target !== timeline)) return;
    if (home.hidden || reducedMotion.matches || home.querySelector(".home-sprout")) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && timeline.contains(selection.anchorNode)) return;

    const sprout = template.content.querySelector("svg")!.cloneNode(true) as SVGSVGElement;
    sprout.classList.toggle("code-fill", codeFill);
    codeFill = !codeFill;
    const finish = (animationEvent: AnimationEvent) => {
      if (animationEvent.target === sprout) sprout.remove();
    };
    sprout.addEventListener("animationend", finish);
    sprout.addEventListener("animationcancel", finish);
    home.append(sprout);
  });
}

export function registerEvents(store: RendererStore, actions: WorkspaceActions): void {
  const bridge = getBridge();
  const on = <K extends keyof HTMLElementEventMap>(id: string, type: K, fn: (event: HTMLElementEventMap[K]) => void): void => {
    element(id).addEventListener(type, fn as EventListener);
  };
  const onClick = (id: string, fn: (event: MouseEvent) => void): void => on(id, "click", fn);
  const stopTask = async (): Promise<void> => {
    const button = element<HTMLButtonElement>("stop-button");
    button.disabled = true;
    setStatus(store, t(store, "stopping"), "busy");
    try { await bridge.cancelTask(); }
    catch (error) { button.disabled = false; setStatus(store, errorText(error), "error"); }
  };

  onClick("older-turns", async () => {
    const bot = store.currentBot;
    if (bot.before === undefined || store.navigationPending || store.deletingHistory || document.body.classList.contains("task-running")) return;
    actions.setNavigationPending(true);
    const timeline = element("timeline");
    const fromBottom = timeline.scrollHeight - timeline.scrollTop;
    try {
      await loadBotPage(bot, bot.before);
      keepTaskOptions(store, actions.renderBot);
      holdTimelineAt(timeline.scrollHeight - fromBottom);
    } catch (error) {
      setStatus(store, errorText(error), "error");
    } finally {
      actions.setNavigationPending(false);
    }
  });
  registerHomeSprout();
  registerTimelineScroll();
  document.querySelectorAll<HTMLButtonElement>(".tab").forEach((button) => {
    button.addEventListener("click", () => actions.switchPage(button.dataset.page as AppPage));
  });
  onClick("home-folder", () => void actions.updateFolderAccess(false));
  document.querySelectorAll<HTMLButtonElement>(".home-examples button").forEach((button) => {
    button.addEventListener("click", () => fillExample(store, button.textContent ?? ""));
  });
  on("bot-search", "input", actions.renderNavigation);
  on("bot-search", "keydown", (event) => {
    const search = element<HTMLInputElement>("bot-search");
    if (event.key !== "Escape" || !search.value) return;
    event.stopPropagation();
    search.value = "";
    actions.renderNavigation();
  });
  window.setInterval(() => refreshBotTimes(store), 60_000);
  onClick("choose-workspace", () => void actions.updateFolderAccess(false));
  onClick("revoke-folder", () => void actions.updateFolderAccess(true));
  onClick("edit-bot", () => void actions.showBotEditor(store.currentBot));
  onClick("cancel-bot", () => element<HTMLDialogElement>("bot-editor").close());
  const name = element<HTMLInputElement>("bot-name");
  name.addEventListener("input", () => name.setCustomValidity(""));
  on("bot-form", "submit", (event) => {
    if (!name.value.trim()) {
      event.preventDefault();
      name.setCustomValidity(t(store, "botNameRequired"));
      name.reportValidity();
    }
  });
  onClick("new-bot", () => void actions.showBotEditor());
  onClick("sidebar-toggle", () => {
    const collapsed = document.body.classList.toggle("sidebar-collapsed");
    element<HTMLButtonElement>("sidebar-toggle").setAttribute("aria-expanded", String(!collapsed));
    persistSessions(store);
  });
  for (const page of ["files", "changes", "activity"] as const) {
    onClick(`toggle-${page}`, () => actions.setDrawer(store.drawerPage === page ? undefined : page));
    onClick(`drawer-${page}-tab`, () => actions.setDrawer(page));
  }
  onClick("close-drawer", () => {
    const previous = store.drawerPage;
    actions.setDrawer(undefined);
    if (previous) element<HTMLButtonElement>(`toggle-${previous}`).focus();
  });
  onClick("refresh-files", () => void actions.renderFiles());
  onClick("choose-images", () => void actions.chooseImages());
  onClick("clear-images", () => void clearImages(store));
  on("task-model", "change", () => void actions.saveWorkspaceModelSelection("model"));
  on("task-reasoning", "change", () => void actions.saveWorkspaceModelSelection("reasoningEffort"));
  onClick("send-button", () => void actions.runTask());
  onClick("stop-button", () => void stopTask());
  on("task-mode", "change", () => {
    rememberTaskMode(store);
    actions.syncWorkspaceControls();
  });
  onClick("peek-back", actions.closePeek);
  registerCodeCopy(element("page-workspace"));
  onClick("undo-changes", () => void actions.undoChanges());
  on("task-input", "keydown", (event) => {
    if (!event.isComposing && (event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void actions.runTask();
    }
  });
  on("task-input", "input", () => {
    saveDraft(store);
    resizeTaskInput();
    scheduleSessionSave(store);
  });
  document.addEventListener("keydown", (event) => {
    if (element<HTMLDialogElement>("bot-editor").open || event.isComposing) return;
    const settingsActive = element("page-settings").classList.contains("active");
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "n") {
      event.preventDefault();
      void actions.showBotEditor();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "b") {
      event.preventDefault();
      element<HTMLButtonElement>("sidebar-toggle").click();
    } else if ((event.ctrlKey || event.metaKey) && event.key === ",") {
      event.preventDefault();
      if (settingsActive) actions.closeSettings();
      else actions.switchPage("settings");
    } else if (settingsActive && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      const search = element<HTMLInputElement>("settings-search");
      search.focus({ preventScroll: true });
      search.select();
    } else if (event.key === "Escape") {
      element<HTMLDetailsElement>("task-options").open = false;
      if (store.pendingAction) {
        event.preventDefault();
        actions.switchPage("workspace");
        element<HTMLElement>(store.pendingAction.responding ? "action-summary" : "action-deny").focus({ preventScroll: true });
        return;
      }
      if (settingsActive) {
        event.preventDefault();
        const search = element<HTMLInputElement>("settings-search");
        if (search.value.trim()) clearSettingsSearch(store, true);
        else if (document.activeElement === search) {
          search.blur();
          document.querySelector<HTMLElement>(".settings-screen")?.focus({ preventScroll: true });
        } else actions.closeSettings();
        return;
      }
      const previous = store.drawerPage;
      actions.setDrawer(undefined);
      if (previous) element<HTMLButtonElement>(`toggle-${previous}`).focus();
    }
  });
  document.addEventListener("click", (event) => {
    if (event.target instanceof Node && !element<HTMLDetailsElement>("task-options").contains(event.target)) {
      element<HTMLDetailsElement>("task-options").open = false;
    }
  });
  window.addEventListener("beforeunload", () => {
    saveDraft(store);
    persistSessions(store);
  });
  onClick("action-approve", () => respondToAction(store, true));
  onClick("action-deny", () => respondToAction(store, false));
  on("action-reply", "keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    // Enter never approves: it answers a question, or refuses with the words written here.
    const question = store.pendingAction?.action.operation === "ask";
    if (question || element<HTMLInputElement>("action-reply").value.trim()) respondToAction(store, question);
  });
  onClick("action-approve-task", () => actions.decideLocalAction("task"));
  onClick("memory-save", () => void saveMemory(store));
  onClick("settings-back", actions.closeSettings);
  onClick("settings-back-mobile", actions.closeSettings);
  on("settings-mobile-select", "change", (event) => {
    actions.selectSettingsTab((event.currentTarget as HTMLSelectElement).value as SettingsTab);
  });
  document.querySelectorAll<HTMLButtonElement>("[data-settings-tab]").forEach((button) => {
    button.addEventListener("click", () => actions.selectSettingsTab(button.dataset.settingsTab as SettingsTab));
  });
  document.querySelector(".settings-nav-groups")?.addEventListener("keydown", (event) => {
    const keyEvent = event as KeyboardEvent;
    const currentIndex = SETTINGS_TABS.indexOf(store.activeSettingsTab);
    if (currentIndex === -1) return;
    let nextIndex: number | undefined;
    if (keyEvent.key === "ArrowDown") nextIndex = (currentIndex + 1) % SETTINGS_TABS.length;
    else if (keyEvent.key === "ArrowUp") nextIndex = (currentIndex - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
    else if (keyEvent.key === "Home") nextIndex = 0;
    else if (keyEvent.key === "End") nextIndex = SETTINGS_TABS.length - 1;
    if (nextIndex === undefined) return;
    keyEvent.preventDefault();
    actions.selectSettingsTab(SETTINGS_TABS[nextIndex]!, { focusTab: true });
  });
  on("settings-search", "input", () => renderSettingsSearch(store));
  on("settings-search", "keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHighlightedSearchResult(store, store.highlightedSearchIndex + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlightedSearchResult(store, store.highlightedSearchIndex - 1);
    } else if (event.key === "Enter" && store.renderedSearchItems.length > 0) {
      event.preventDefault();
      const target = store.renderedSearchItems[Math.max(0, store.highlightedSearchIndex)];
      if (target) revealSettingTarget(store, target.tab, target.target);
    }
  });
  onClick("settings-search-clear", () => clearSettingsSearch(store, true));
  const settingsControls = [
    ["setting-language", "language"],
    ["setting-theme", "theme"],
    ["setting-stream", "stream"],
    ["setting-thinking", "thinkingEnabled"],
  ] as const;
  for (const [id, field] of settingsControls) {
    on(id, "change", () => void saveSettings(store, actions.applyLanguage, { field }));
  }
  const apiKeyInput = element<HTMLInputElement>("setting-api-key");
  apiKeyInput.addEventListener("input", () => {
    element<HTMLButtonElement>("settings-save").disabled = !apiKeyInput.value.trim();
  });
  apiKeyInput.addEventListener("keydown", (event) => {
    if (!event.isComposing && event.key === "Enter" && apiKeyInput.value.trim()) {
      event.preventDefault();
      void saveSettings(store, actions.applyLanguage, { includeApiKey: true });
    }
  });
  onClick("toggle-api-key-visibility", () => {
    apiKeyInput.type = apiKeyInput.type === "password" ? "text" : "password";
    updateApiKeyToggleLabel(store);
    apiKeyInput.focus({ preventScroll: true });
  });
  onClick("settings-save", () => void saveSettings(store, actions.applyLanguage, { includeApiKey: true }));
  onClick("about-version", () => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(`Ya ${store.state.version}`);
        if (store.aboutCopyTimer !== undefined) window.clearTimeout(store.aboutCopyTimer);
        updateAboutVersionLabel(store, true);
        store.aboutCopyTimer = window.setTimeout(() => {
          updateAboutVersionLabel(store, false);
          store.aboutCopyTimer = undefined;
        }, 1800);
      } catch {
        setStatus(store, t(store, "copyFailed"), "error");
      }
    })();
  });
  document.querySelectorAll<HTMLButtonElement>("[data-external-url]").forEach((button) => {
    button.addEventListener("click", () => {
      const url = button.dataset.externalUrl;
      if (url) void bridge.openExternal(url);
    });
  });
  onClick("account-login", () => void signInDeepSeek(store));
  onClick("account-cancel", () => {
    void bridge.cancelDeepSeekLogin().catch((error: unknown) => reportTaskError(store, error));
  });
  onClick("account-logout", () => void signOutDeepSeek(store));
  const today = localDay(new Date());
  on("storage-kind", "change", () => void actions.refreshStorage());
  on("storage-period", "change", actions.renderStorage);
  for (const id of ["storage-from", "storage-to"]) {
    const input = element<HTMLInputElement>(id);
    input.value = today;
    input.addEventListener("input", actions.renderStorage);
  }
  onClick("storage-delete", () => void actions.deleteSelectedHistory());

  bridge.onTaskEvent((event) => {
    if (event.type === "committed") {
      actions.applyCommittedOutcome(event.outcome);
    } else if (event.type === "started") {
      store.onTaskStarted?.();
    } else if (event.type === "subagent") {
      const { description, status } = event.progress;
      const state = t(store, status === "running" ? "working" : status === "completed" ? "done" : "failed");
      setStatus(store, `${t(store, "subagent")} · ${description} · ${state}`, "busy");
    } else if (event.type === "todos" && store.activeAnswer) {
      renderTodoPlan(store, store.activeAnswer, event.todos);
      store.todos = event.todos;
      renderRunStatus(store);
      followTimeline();
    } else if (event.type === "content" && store.activeTurn && store.activeAnswer) {
      // A new round starts with a separator, which has nothing to separate after a step.
      const content = store.activeTurn.answer ? event.content : event.content.replace(/^\n+/u, "");
      if (!content) return;
      store.activeTurn.answer += content;
      store.activePreview ??= new StreamingAnswerPreview(store.activeAnswer, () => followTimeline());
      store.activePreview.append(content);
      scheduleSessionSave(store);
    } else if (event.type === "activity") {
      store.activities.push(event.activity);
      renderActivities(store);
      recordStep(store, activityStep(event.activity));
      scheduleSessionSave(store);
    } else if (event.type === "command") {
      actions.renderCommand(event.event);
    } else if (event.type === "file-change" && store.activeTurn && store.activeAnswer) {
      store.activeTurn.changes.push(event.change);
      recordStep(store, { kind: "change", id: event.change.id });
      renderChanges(store);
      persistSessions(store);
      void actions.renderFiles();
    } else if (event.type === "local-action") {
      const input = element<HTMLTextAreaElement>("task-input");
      // Someone writing the next message would answer with their next key press. Escape moves to the decision.
      const typing = document.activeElement === input && Boolean(input.value.trim());
      if (!store.pendingAction) store.approvalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
      store.actionExpired = false;
      store.pendingAction = { id: event.id, action: event.action };
      element<HTMLInputElement>("action-reply").value = "";
      renderPendingAction(store);
      actions.closePeek();
      actions.switchPage("workspace");
      const question = event.action.operation === "ask";
      setStatus(store, t(store, question ? "waitingAnswer" : "waiting"), "busy");
      if (!typing) element<HTMLElement>(question ? "action-reply" : "action-deny").focus({ preventScroll: true });
    } else if (event.type === "local-action-expired" && store.pendingAction?.id === event.id) {
      clearPendingAction(store, true);
      setStatus(store, t(store, "approvalExpired"), "error");
    } else if (event.type === "local-action-resolved" && store.pendingAction?.id === event.id) {
      clearPendingAction(store, false);
      if (document.body.classList.contains("task-running")) setStatus(store, t(store, "working"), "busy");
    }
  });
}

export async function initializeRenderer(store: RendererStore, actions: WorkspaceActions): Promise<void> {
  const bridge = getBridge();
  document.body.inert = true;
  store.state = await bridge.state();
  const activeId = await loadSessionHistory(store);
  store.currentBot = store.bots.find((bot) => bot.id === activeId) ?? store.bots[0] ?? createBot(store);
  if (store.currentBot.turnCount) await loadBotPage(store.currentBot);
  Object.assign(store.state, await bridge.selectBot(store.currentBot.id));
  registerEvents(store, actions);
  for (const outcome of await bridge.pendingOutcomes()) actions.applyCommittedOutcome(outcome);
  actions.applyLanguage();
  fillSettings(store);
  actions.renderBot();
  if (store.currentBot.id !== activeId) persistSessions(store);
  void checkSelectedFolder(store, actions.syncWorkspaceControls);
  document.body.dataset.ready = "true";
  document.body.inert = false;
}

/** The model's todo_write plan, shown above the running answer and replaced on each update. */
function renderTodoPlan(store: RendererStore, answer: HTMLElement, todos: TodoItem[]): void {
  const turn = answer.parentElement;
  if (!turn) return;
  let plan = turn.querySelector<HTMLElement>(":scope > .todo-plan");
  if (!todos.length) {
    plan?.remove();
    return;
  }
  if (!plan) {
    plan = el("div", { className: "todo-plan", attrs: { role: "status" } });
    turn.querySelector(":scope > .prompt-bubble")?.after(plan);
  }
  const done = todos.filter((todo) => todo.status === "completed").length;
  plan.replaceChildren(
    el("div", "todo-plan-title", `${t(store, "taskPlan")} ${done}/${todos.length}`),
    el("ul", undefined, ...todos.map((todo) => el("li", { className: `todo-${todo.status.replace("_", "-")}`, dataset: { status: todo.status } }, todo.content))),
  );
}
