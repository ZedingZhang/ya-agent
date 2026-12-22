import type { SettingsUpdate } from "../shared";
import { element, getBridge } from "./dom";
import { clearImages, renderImages, renderWorkspaceLabel, visionEnabled } from "./files";
import { interpolate } from "./i18n";
import { renderMemory } from "./memory";
import { t, type RendererStore, type SettingsField } from "./state";
import { reportTaskError, setStatus } from "./status";
import { refreshStorage, renderStorage } from "./storage";
import type { AppState, Language, SettingsTab, WorkspaceModelSelection } from "./types";

export function updateAboutVersionLabel(store: RendererStore, copied = false): void {
  const button = element<HTMLButtonElement>("about-version");
  button.textContent = copied ? `Ya ${store.state.version} · ${t(store, "copiedVersion")}` : `Ya ${store.state.version}`;
}

export function renderShortcutsPlatform(store: RendererStore): void {
  const mod = store.state.platform === "darwin" ? "⌘" : "Ctrl";
  document.querySelectorAll<HTMLElement>("[data-shortcut-mod]").forEach((node) => {
    node.textContent = mod;
  });
  element<HTMLSpanElement>("settings-search-shortcut").textContent = store.state.platform === "darwin" ? "⌘F" : "Ctrl+F";
  const osName = store.state.platform === "darwin" ? "macOS" : store.state.platform === "win32" ? "Windows" : store.state.platform;
  element<HTMLSpanElement>("about-platform").textContent = `Electron · ${osName}`;
}

export function trackSettingsHeader(store: RendererStore, panel: HTMLElement): void {
  store.settingsHeaderObserver?.disconnect();
  store.settingsHeaderObserver = undefined;
  const screen = document.querySelector<HTMLElement>(".settings-screen");
  const header = panel.querySelector<HTMLElement>(".settings-tab-header");
  if (!screen || !header) {
    screen?.style.setProperty("--settings-tab-header-height", "0px");
    return;
  }
  const update = () => screen.style.setProperty("--settings-tab-header-height", `${header.offsetHeight}px`);
  update();
  if (typeof ResizeObserver === "function") {
    store.settingsHeaderObserver = new ResizeObserver(update);
    store.settingsHeaderObserver.observe(header);
  }
}

export function clearSearchReveal(store: RendererStore): void {
  if (store.searchRevealTimer !== undefined) window.clearTimeout(store.searchRevealTimer);
  store.searchRevealTimer = undefined;
  if (store.activeSearchTarget) {
    store.activeSearchTarget.removeAttribute("data-search-target");
    store.activeSearchTarget = undefined;
  }
}

export function selectSettingsTab(
  store: RendererStore,
  tab: SettingsTab,
  options: { preserveSearch?: boolean; focusTab?: boolean } = {},
): void {
  store.activeSettingsTab = tab;
  if (!options.preserveSearch) clearSearchReveal(store);
  document.querySelectorAll<HTMLButtonElement>("[data-settings-tab]").forEach((button) => {
    const active = button.dataset.settingsTab === tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
    button.tabIndex = active ? 0 : -1;
    if (active && options.focusTab) button.focus({ preventScroll: true });
  });
  let activePanel: HTMLElement | undefined;
  document.querySelectorAll<HTMLElement>("[data-settings-panel]").forEach((panel) => {
    const active = panel.dataset.settingsPanel === tab;
    panel.hidden = !active;
    if (active) activePanel = panel;
  });
  element<HTMLSelectElement>("settings-mobile-select").value = tab;
  const shell = document.querySelector<HTMLElement>(".settings-shell");
  if (shell) shell.scrollTop = 0;
  if (activePanel) {
    activePanel.scrollTop = 0;
    trackSettingsHeader(store, activePanel);
  }
  if (tab === "storage" && element("page-settings").classList.contains("active")) void refreshStorage(store);
}

export function updateApiKeyToggleLabel(store: RendererStore): void {
  const input = element<HTMLInputElement>("setting-api-key");
  const toggle = element<HTMLButtonElement>("toggle-api-key-visibility");
  const shown = input.type === "text";
  toggle.setAttribute("aria-pressed", String(shown));
  const label = t(store, shown ? "hideApiKey" : "showApiKey");
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
  toggle.querySelector<SVGElement>(".icon-eye-open")?.toggleAttribute("hidden", shown);
  toggle.querySelector<SVGElement>(".icon-eye-closed")?.toggleAttribute("hidden", !shown);
}

export function resetApiKeyVisibility(store: RendererStore): void {
  const input = element<HTMLInputElement>("setting-api-key");
  input.type = "password";
  updateApiKeyToggleLabel(store);
}

export function renderAccount(store: RendererStore): void {
  const running = document.body.classList.contains("task-running");
  const badge = element<HTMLElement>("account-state");
  badge.textContent = store.accountPending === "login" ? t(store, "accountWaiting")
    : store.accountPending === "logout" ? t(store, "accountLoggingOut") : store.state.accountError ? t(store, "accountInvalid")
    : store.state.accountSignedIn ? t(store, "accountSignedIn") : t(store, "accountSignedOut");
  badge.dataset.tone = store.accountPending ? "busy"
    : store.state.accountError ? "error" : store.state.accountSignedIn ? "success" : "muted";
  element<HTMLButtonElement>("account-login").hidden = store.state.accountSignedIn || store.accountPending === "login";
  element<HTMLButtonElement>("account-login").disabled = running || Boolean(store.accountPending);
  element<HTMLButtonElement>("account-cancel").hidden = store.accountPending !== "login";
  element<HTMLButtonElement>("account-logout").hidden = (!store.state.accountSignedIn && !store.state.accountError) || store.accountPending === "login";
  element<HTMLButtonElement>("account-logout").disabled = running || Boolean(store.accountPending);
  element<HTMLButtonElement>("account-logout").textContent = t(store, store.state.accountError ? "accountClear" : "accountLogout");
}

/** Shows a bot again without resetting the options chosen for the next task. */
export function keepTaskOptions(store: RendererStore, render: () => void): void {
  const boxes = ["local-enabled", "exec-enabled", "plan-enabled"].map((id) => element<HTMLInputElement>(id));
  const checked = boxes.map((box) => box.checked);
  render();
  boxes.forEach((box, index) => { box.checked = checked[index]!; });
  syncWorkspaceControls(store);
}

export function syncWorkspaceControls(store: RendererStore): void {
  const running = document.body.classList.contains("task-running");
  element<HTMLButtonElement>("send-button").disabled = running || store.workspaceModelSaving || store.navigationPending;
  element<HTMLSelectElement>("task-model").disabled = running || store.workspaceModelSaving || store.navigationPending;
  element<HTMLSelectElement>("task-reasoning").disabled = running || store.workspaceModelSaving || store.navigationPending;
  const local = element<HTMLInputElement>("local-enabled");
  renderWorkspaceLabel(store);
  if (!store.state.validWorkspace) {
    local.checked = false;
    store.currentDirectory = ".";
    element<HTMLElement>("file-location").textContent = ".";
    element<HTMLElement>("file-list").textContent = store.state.workspace ? t(store, "folderMissing") : "";
  }
  local.disabled = running || store.navigationPending || !store.state.validWorkspace;
  // Commands are opt-in per task and only run inside the granted folder.
  const exec = element<HTMLInputElement>("exec-enabled");
  const plan = element<HTMLInputElement>("plan-enabled");
  if (!local.checked) plan.checked = false;
  plan.disabled = local.disabled || !local.checked;
  if (!local.checked || plan.checked) exec.checked = false;
  exec.disabled = plan.disabled || plan.checked;
  // The options are in a closed menu, so the message box shows that plan mode is on.
  element<HTMLTextAreaElement>("task-input").placeholder = interpolate(t(store, plan.checked ? "planPlaceholder" : "taskPlaceholder"),
    { name: store.currentBot?.title ?? "Ya" });
  element<HTMLButtonElement>("undo-changes").disabled = running || store.navigationPending || !store.state.validWorkspace;
  element<HTMLSelectElement>("web-mode").disabled = running;
  renderAccount(store);
}

export function fillWorkspaceModelSelection(store: RendererStore): void {
  element<HTMLSelectElement>("task-model").value = store.state.config.model;
  element<HTMLSelectElement>("task-reasoning").value = store.state.config.reasoningEffort;
  syncWorkspaceControls(store);
}

export function fillSettings(store: RendererStore): void {
  fillWorkspaceModelSelection(store);
  const pending = store.pendingSettingsEdits;
  if (!pending.has("language")) element<HTMLSelectElement>("setting-language").value = store.state.language;
  if (!pending.has("thinkingEnabled")) element<HTMLInputElement>("setting-thinking").checked = store.state.config.thinkingEnabled;
  if (!pending.has("stream")) element<HTMLInputElement>("setting-stream").checked = store.state.stream;
  const hideKeychain = store.state.platform !== "darwin";
  for (const id of ["setting-keychain-row", "setting-keychain", "setting-keychain-label"]) element(id).hidden = hideKeychain;
  element<HTMLButtonElement>("settings-save").disabled = !element<HTMLInputElement>("setting-api-key").value.trim();
  const apiState = element<HTMLSpanElement>("api-state");
  apiState.textContent = store.state.accountError ? t(store, "accountInvalid")
    : store.state.accountSignedIn ? t(store, "accountActive") : store.state.hasApiKey ? t(store, "apiReady") : t(store, "apiMissing");
  apiState.dataset.tone = store.state.accountError ? "error"
    : store.state.accountSignedIn || store.state.hasApiKey ? "success" : "muted";
  renderAccount(store);
  renderShortcutsPlatform(store);
  if (element("page-settings").classList.contains("active")) renderStorage(store);
  renderImages(store);
}

export async function signInDeepSeek(store: RendererStore): Promise<void> {
  store.accountPending = "login";
  renderAccount(store);
  try {
    store.state = await getBridge().loginDeepSeek();
    setStatus(store, t(store, "accountSignedIn"));
  } catch (error) {
    reportTaskError(store, error);
  } finally {
    try { store.state = await getBridge().state(); }
    catch { /* Release the sign-in controls even if the state refresh fails. */ }
    store.accountPending = undefined;
    fillSettings(store);
  }
}

export async function signOutDeepSeek(store: RendererStore): Promise<void> {
  store.accountPending = "logout";
  renderAccount(store);
  try {
    const result = await getBridge().logoutDeepSeek();
    store.state = result.state;
    setStatus(store, t(store, result.revoked ? "accountSignedOut" : "accountRevokeFailed"));
  } catch (error) {
    reportTaskError(store, error);
  } finally {
    store.accountPending = undefined;
    fillSettings(store);
  }
}

export async function saveWorkspaceModelSelection(store: RendererStore, field: WorkspaceModelSelection["field"]): Promise<void> {
  const selection: WorkspaceModelSelection = field === "model"
    ? { field, model: element<HTMLSelectElement>("task-model").value as AppState["config"]["model"] }
    : { field, reasoningEffort: element<HTMLSelectElement>("task-reasoning").value as AppState["config"]["reasoningEffort"] };
  store.workspaceModelSaving = true;
  syncWorkspaceControls(store);
  renderImages(store);
  try {
    store.state = await getBridge().saveWorkspaceModelSelection(selection);
    fillWorkspaceModelSelection(store);
    if (!visionEnabled(store) && store.selectedImages.length > 0) await clearImages(store);
    renderImages(store);
    setStatus(store, t(store, "saved"));
  } catch (error) {
    fillWorkspaceModelSelection(store);
    renderImages(store);
    reportTaskError(store, error);
  } finally {
    store.workspaceModelSaving = false;
    syncWorkspaceControls(store);
    renderImages(store);
  }
}

function captureSettingsEdit(field: SettingsField): Partial<SettingsUpdate> {
  switch (field) {
    case "language":
      return { language: element<HTMLSelectElement>("setting-language").value as Language };
    case "thinkingEnabled":
      return { thinkingEnabled: element<HTMLInputElement>("setting-thinking").checked };
    case "stream":
      return { stream: element<HTMLInputElement>("setting-stream").checked };
  }
}

export async function saveSettings(
  store: RendererStore,
  applyLanguage: () => void,
  options: { field: SettingsField } | { includeApiKey: true },
): Promise<void> {
  const field = "field" in options ? options.field : undefined;
  const edit = field ? captureSettingsEdit(field) : {};
  const revision = ++store.settingsSaveRevision;
  if (field) store.pendingSettingsEdits.set(field, revision);
  const apiKeyInput = element<HTMLInputElement>("setting-api-key");
  const apiKey = "includeApiKey" in options ? apiKeyInput.value : "";
  const keyStorage = apiKey.trim() && store.state.platform === "darwin" && element<HTMLInputElement>("setting-keychain").checked
    ? "keychain"
    : "session";
  setStatus(store, t(store, "savingSettings"), "busy");

  const run = store.settingsSaveQueue.then(async () => {
    try {
      // Compose the recorded edit with the latest acknowledged settings, not the form.
      store.state = await getBridge().saveSettings({
        language: store.state.language,
        thinkingEnabled: store.state.config.thinkingEnabled,
        stream: store.state.stream,
        ...edit,
        ...(apiKey.trim() ? { apiKey, keyStorage } : {}),
      });
      if (apiKey.trim() && apiKeyInput.value === apiKey) {
        apiKeyInput.value = "";
        resetApiKeyVisibility(store);
      }
      if (!visionEnabled(store) && store.selectedImages.length > 0) await clearImages(store);
      applyLanguage();
      renderMemory(store);
      if (revision === store.settingsSaveRevision) setStatus(store, t(store, "saved"));
      else setStatus(store, t(store, "savingSettings"), "busy");
    } catch (error) {
      reportTaskError(store, error);
    } finally {
      if (field && store.pendingSettingsEdits.get(field) === revision) store.pendingSettingsEdits.delete(field);
      fillSettings(store);
    }
  });
  store.settingsSaveQueue = run.catch(() => undefined);
  return run;
}
