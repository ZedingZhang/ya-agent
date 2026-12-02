import { StreamingAnswerPreview } from "./answer-view";
import { clearPendingAction, renderActivities, renderPendingAction } from "./approvals";
import { fileChangeCard, renderChanges } from "./diff-view";
import { element, errorText, getBridge, localDay } from "./dom";
import { checkSelectedFolder, clearImages } from "./files";
import { createMemory, pruneMemory, refreshMemory, renderMemory } from "./memory";
import { createBot, loadBotPage, loadSessionHistory, persistSessions, scheduleSessionSave } from "./sessions";
import {
  fillSettings,
  parseBoundedInteger,
  saveSettings,
  setFieldError,
  signInDeepSeek,
  signOutDeepSeek,
  updateAboutVersionLabel,
  updateApiKeyToggleLabel,
} from "./settings";
import { clearSettingsSearch, renderSettingsSearch, revealSettingTarget, setHighlightedSearchResult } from "./settings-search";
import { t, type RendererStore } from "./state";
import { setStatus } from "./status";
import { SETTINGS_TABS, type AppPage, type SettingsTab } from "./types";
import { resizeTaskInput, scrollTimelineToEnd, workerSummary, type WorkspaceActions } from "./workspace";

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
  const stopTask = async (): Promise<void> => {
    const button = element<HTMLButtonElement>("stop-button");
    button.disabled = true;
    setStatus(store, t(store, "stopping"), "busy");
    try { await bridge.cancelTask(); }
    catch (error) { button.disabled = false; setStatus(store, errorText(error), "error"); }
  };
  const learnFromAnswer = (): void => {
    if (!store.lastAnswer && !store.currentBot.hasEarlierAnswer) return;
    actions.switchPage("memory");
    const input = element<HTMLTextAreaElement>("candidate-text");
    input.focus();
  };

  element("older-turns").addEventListener("click", async () => {
    const bot = store.currentBot;
    if (bot.before === undefined || store.navigationPending || store.deletingHistory || document.body.classList.contains("task-running")) return;
    store.navigationPending = true;
    actions.renderNavigation();
    const timeline = element("timeline");
    const fromBottom = timeline.scrollHeight - timeline.scrollTop;
    const local = element<HTMLInputElement>("local-enabled");
    const enabled = local.checked;
    try {
      await loadBotPage(bot, bot.before);
      actions.renderBot();
      local.checked = enabled;
      timeline.scrollTop = timeline.scrollHeight - fromBottom;
    } catch (error) {
      setStatus(store, errorText(error), "error");
    } finally {
      store.navigationPending = false;
      actions.renderNavigation();
    }
  });
  registerHomeSprout();
  document.querySelectorAll<HTMLButtonElement>(".tab").forEach((button) => {
    button.addEventListener("click", () => actions.switchPage(button.dataset.page as AppPage));
  });
  element<HTMLButtonElement>("choose-workspace").addEventListener("click", () => void actions.updateFolderAccess(false));
  element<HTMLButtonElement>("revoke-folder").addEventListener("click", () => void actions.updateFolderAccess(true));
  element<HTMLButtonElement>("edit-bot").addEventListener("click", () => void actions.showBotEditor(store.currentBot));
  element<HTMLButtonElement>("cancel-bot").addEventListener("click", () => element<HTMLDialogElement>("bot-editor").close());
  const name = element<HTMLInputElement>("bot-name");
  name.addEventListener("input", () => name.setCustomValidity(""));
  element<HTMLFormElement>("bot-form").addEventListener("submit", (event) => {
    if (!name.value.trim()) {
      event.preventDefault();
      name.setCustomValidity(t(store, "botNameRequired"));
      name.reportValidity();
    }
  });
  element<HTMLButtonElement>("new-bot").addEventListener("click", () => void actions.showBotEditor());
  element<HTMLButtonElement>("sidebar-toggle").addEventListener("click", () => {
    const collapsed = document.body.classList.toggle("sidebar-collapsed");
    element<HTMLButtonElement>("sidebar-toggle").setAttribute("aria-expanded", String(!collapsed));
    persistSessions(store);
  });
  for (const page of ["files", "changes", "activity"] as const) {
    element<HTMLButtonElement>(`toggle-${page}`).addEventListener("click", () => actions.setDrawer(store.drawerPage === page ? undefined : page));
    element<HTMLButtonElement>(`drawer-${page}-tab`).addEventListener("click", () => actions.setDrawer(page));
  }
  element<HTMLButtonElement>("close-drawer").addEventListener("click", () => {
    const previous = store.drawerPage;
    actions.setDrawer(undefined);
    if (previous) element<HTMLButtonElement>(`toggle-${previous}`).focus();
  });
  element<HTMLButtonElement>("refresh-files").addEventListener("click", () => void actions.renderFiles());
  element<HTMLButtonElement>("choose-images").addEventListener("click", () => void actions.chooseImages());
  element<HTMLButtonElement>("clear-images").addEventListener("click", () => void clearImages(store));
  element<HTMLSelectElement>("task-model").addEventListener("change", () => void actions.saveWorkspaceModelSelection("model"));
  element<HTMLSelectElement>("task-reasoning").addEventListener("change", () => void actions.saveWorkspaceModelSelection("reasoningEffort"));
  element<HTMLButtonElement>("send-button").addEventListener("click", () => void actions.runTask());
  element<HTMLButtonElement>("stop-button").addEventListener("click", () => void stopTask());
  element<HTMLInputElement>("local-enabled").addEventListener("change", actions.syncWorkspaceControls);
  element<HTMLTextAreaElement>("task-input").addEventListener("keydown", (event) => {
    if (!event.isComposing && (event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void actions.runTask();
    }
  });
  element<HTMLTextAreaElement>("task-input").addEventListener("input", (event) => {
    const input = event.currentTarget as HTMLTextAreaElement;
    store.currentBot.draft = input.value;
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
        actions.setDrawer("activity");
        element<HTMLElement>(store.pendingAction.responding ? "action-summary" : "action-deny").focus({ preventScroll: true });
        return;
      }
      if (settingsActive) {
        event.preventDefault();
        const search = element<HTMLInputElement>("settings-search");
        if (search.value.trim()) {
          clearSettingsSearch(store, true);
        } else if (document.activeElement === search) {
          search.blur();
          document.querySelector<HTMLElement>(".settings-screen")?.focus({ preventScroll: true });
        } else {
          actions.closeSettings();
        }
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
    store.currentBot.draft = element<HTMLTextAreaElement>("task-input").value;
    persistSessions(store);
  });
  element<HTMLInputElement>("toa-enabled").addEventListener("change", (event) => {
    element<HTMLSelectElement>("toa-workers").disabled = !(event.currentTarget as HTMLInputElement).checked;
  });
  element<HTMLButtonElement>("action-approve").addEventListener("click", () => actions.decideLocalAction(true));
  element<HTMLButtonElement>("action-deny").addEventListener("click", () => actions.decideLocalAction(false));
  element<HTMLButtonElement>("memory-create").addEventListener("click", () => void createMemory(store));
  element<HTMLButtonElement>("memory-prune").addEventListener("click", () => void pruneMemory(store));
  element<HTMLButtonElement>("memory-retry").addEventListener("click", () => void refreshMemory(store));
  element<HTMLButtonElement>("settings-back").addEventListener("click", actions.closeSettings);
  element<HTMLButtonElement>("settings-back-mobile").addEventListener("click", actions.closeSettings);
  element<HTMLSelectElement>("settings-mobile-select").addEventListener("change", (event) => {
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
  const searchInput = element<HTMLInputElement>("settings-search");
  searchInput.addEventListener("input", () => renderSettingsSearch(store));
  searchInput.addEventListener("keydown", (event) => {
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
  element<HTMLButtonElement>("settings-search-clear").addEventListener("click", () => clearSettingsSearch(store, true));
  element<HTMLSelectElement>("setting-language").addEventListener("change", () => void saveSettings(store, actions.applyLanguage));
  element<HTMLInputElement>("setting-stream").addEventListener("change", () => void saveSettings(store, actions.applyLanguage));
  element<HTMLInputElement>("setting-thinking").addEventListener("change", () => void saveSettings(store, actions.applyLanguage));
  const budgetInput = element<HTMLInputElement>("setting-budget");
  budgetInput.addEventListener("input", () => {
    if (budgetInput.getAttribute("aria-invalid") === "true" && parseBoundedInteger(budgetInput, 1_000, 16_000) !== undefined) {
      setFieldError("setting-budget", "setting-budget-error");
    }
  });
  budgetInput.addEventListener("change", () => void saveSettings(store, actions.applyLanguage, { validateField: "budget" }));
  const timeoutInput = element<HTMLInputElement>("setting-timeout");
  timeoutInput.addEventListener("input", () => {
    if (timeoutInput.getAttribute("aria-invalid") === "true" && parseBoundedInteger(timeoutInput, 30, 180) !== undefined) {
      setFieldError("setting-timeout", "setting-timeout-error");
    }
  });
  timeoutInput.addEventListener("change", () => void saveSettings(store, actions.applyLanguage, { validateField: "timeout" }));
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
  element<HTMLButtonElement>("toggle-api-key-visibility").addEventListener("click", () => {
    apiKeyInput.type = apiKeyInput.type === "password" ? "text" : "password";
    updateApiKeyToggleLabel(store);
    apiKeyInput.focus({ preventScroll: true });
  });
  element<HTMLButtonElement>("settings-save").addEventListener("click", () => void saveSettings(store, actions.applyLanguage, { includeApiKey: true }));
  element<HTMLButtonElement>("about-version").addEventListener("click", () => {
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
  element<HTMLButtonElement>("account-login").addEventListener("click", () => void signInDeepSeek(store));
  element<HTMLButtonElement>("account-cancel").addEventListener("click", () => {
    void bridge.cancelDeepSeekLogin().catch((error: unknown) => setStatus(store, `${t(store, "taskError")}: ${errorText(error)}`, "error"));
  });
  element<HTMLButtonElement>("account-logout").addEventListener("click", () => void signOutDeepSeek(store));
  const today = localDay(new Date());
  element("storage-kind").addEventListener("change", () => void actions.refreshStorage());
  element("storage-period").addEventListener("change", actions.renderStorage);
  for (const id of ["storage-from", "storage-to"]) {
    const input = element<HTMLInputElement>(id);
    input.value = today;
    input.addEventListener("input", actions.renderStorage);
  }
  element("storage-delete").addEventListener("click", () => void actions.deleteSelectedHistory());
  element<HTMLButtonElement>("learn-button").addEventListener("click", learnFromAnswer);

  bridge.onTaskEvent((event) => {
    if (event.type === "committed") {
      actions.applyCommittedOutcome(event.outcome);
    } else if (event.type === "started") {
      store.onTaskStarted?.();
    } else if (event.type === "toa-progress" && store.activeAnswer) {
      const { phase, workers } = event.progress;
      const summary = workerSummary(store, workers);
      store.activeAnswer.textContent = phase === "workers" ? summary
        : `${t(store, phase === "synthesis" ? "synthesizing" : "evidenceFollowUp")} ${summary}`;
    } else if (event.type === "content" && store.activeTurn && store.activeAnswer) {
      store.activeTurn.answer += event.content;
      store.activePreview ??= new StreamingAnswerPreview(store.activeAnswer, scrollTimelineToEnd);
      store.activePreview.append(event.content);
      scheduleSessionSave(store);
    } else if (event.type === "activity") {
      store.activities.push(event.activity);
      renderActivities(store);
      scheduleSessionSave(store);
    } else if (event.type === "command") {
      actions.renderCommand(event.event);
    } else if (event.type === "file-change" && store.activeTurn && store.activeAnswer) {
      store.activeTurn.changes.push(event.change);
      store.activeAnswer.parentElement?.append(fileChangeCard(store, event.change, true));
      renderChanges(store);
      persistSessions(store);
      void actions.renderFiles();
    } else if (event.type === "local-action") {
      if (!store.pendingAction) store.approvalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
      store.actionExpired = false;
      store.pendingAction = { id: event.id, action: event.action };
      renderPendingAction(store);
      actions.switchPage("workspace");
      actions.setDrawer("activity");
      setStatus(store, t(store, "waiting"), "busy");
      element<HTMLButtonElement>("action-deny").focus({ preventScroll: true });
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
  renderMemory(store);
  actions.renderBot();
  if (store.currentBot.id !== activeId) persistSessions(store);
  void checkSelectedFolder(store, actions.syncWorkspaceControls);
  document.body.dataset.ready = "true";
  document.body.inert = false;
}
