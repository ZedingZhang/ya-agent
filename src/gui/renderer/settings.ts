import type { SettingsUpdate } from "../shared";
import { element, getBridge } from "./dom";
import { clearImages, renderImages, renderWorkspaceLabel, visionEnabled } from "./files";
import { renderMemory } from "./memory";
import { t, type NumericSettingsField, type RendererStore, type SettingsField } from "./state";
import { reportTaskError, setStatus } from "./status";
import { refreshStorage, renderStorage } from "./storage";
import type { AppState, Language, SettingsTab, WorkspaceModelSelection } from "./types";

const NUMERIC_FIELDS = {
  budget: { inputId: "setting-budget", errorId: "setting-budget-error", min: 1_000, max: 16_000, errorKey: "budgetError" },
  timeout: { inputId: "setting-timeout", errorId: "setting-timeout-error", min: 30, max: 180, errorKey: "timeoutError" },
} as const;

export function parseBoundedInteger(input: HTMLInputElement, min: number, max: number): number | undefined {
  const raw = input.value.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

export function setFieldError(inputId: string, errorId: string, message?: string): void {
  const input = element<HTMLInputElement>(inputId);
  const error = element<HTMLParagraphElement>(errorId);
  const invalid = Boolean(message);
  input.setAttribute("aria-invalid", String(invalid));
  error.textContent = message ?? "";
  error.hidden = !invalid;
}

export function validateNumericField(store: RendererStore, field: "budget" | "timeout"): number | undefined {
  const spec = NUMERIC_FIELDS[field];
  const value = parseBoundedInteger(element<HTMLInputElement>(spec.inputId), spec.min, spec.max);
  setFieldError(spec.inputId, spec.errorId, value === undefined ? t(store, spec.errorKey) : undefined);
  return value;
}

export function bindNumericSettings(store: RendererStore, applyLanguage: () => void): void {
  const bind = (name: keyof typeof NUMERIC_FIELDS, field: NumericSettingsField): void => {
    const { inputId, errorId, min, max } = NUMERIC_FIELDS[name];
    const input = element<HTMLInputElement>(inputId);
    input.addEventListener("input", () => {
      store.numericSettingsDrafts.add(field);
      if (input.getAttribute("aria-invalid") === "true" && parseBoundedInteger(input, min, max) !== undefined) {
        setFieldError(inputId, errorId);
      }
    });
    input.addEventListener("change", () => {
      store.numericSettingsDrafts.delete(field);
      void saveSettings(store, applyLanguage, { field });
    });
    input.addEventListener("blur", () => {
      // A reverted edit may blur without firing change.
      if (!store.numericSettingsDrafts.delete(field)) return;
      validateNumericField(store, name);
      fillSettings(store);
    });
  };
  bind("budget", "toaTokenBudget");
  bind("timeout", "toaTimeout");
}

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
  if (!local.checked) exec.checked = false;
  exec.disabled = local.disabled || !local.checked;
  element<HTMLSelectElement>("web-mode").disabled = running;
  element<HTMLInputElement>("toa-enabled").disabled = running;
  element<HTMLSelectElement>("toa-workers").disabled = running || !element<HTMLInputElement>("toa-enabled").checked;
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
  const numericFields = [["budget", "toaTokenBudget"], ["timeout", "toaTimeout"]] as const;
  for (const [name, field] of numericFields) {
    const { inputId, errorId, errorKey } = NUMERIC_FIELDS[name];
    const input = element<HTMLInputElement>(inputId);
    if (input.getAttribute("aria-invalid") === "true") {
      setFieldError(inputId, errorId, t(store, errorKey));
    } else if (!pending.has(field) && !store.numericSettingsDrafts.has(field)) {
      input.value = String(store.state.config[field]);
      setFieldError(inputId, errorId);
    }
  }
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

function captureSettingsEdit(store: RendererStore, field: SettingsField): Partial<SettingsUpdate> | undefined {
  switch (field) {
    case "language":
      return { language: element<HTMLSelectElement>("setting-language").value as Language };
    case "thinkingEnabled":
      return { thinkingEnabled: element<HTMLInputElement>("setting-thinking").checked };
    case "stream":
      return { stream: element<HTMLInputElement>("setting-stream").checked };
    case "toaTokenBudget":
    case "toaTimeout": {
      const value = validateNumericField(store, field === "toaTokenBudget" ? "budget" : "timeout");
      return value === undefined ? undefined : { [field]: value };
    }
  }
}

export async function saveSettings(
  store: RendererStore,
  applyLanguage: () => void,
  options: { field: SettingsField } | { includeApiKey: true },
): Promise<void> {
  const field = "field" in options ? options.field : undefined;
  const edit = field ? captureSettingsEdit(store, field) : {};
  if (!edit) return;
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
        toaTokenBudget: store.state.config.toaTokenBudget,
        toaTimeout: store.state.config.toaTimeout,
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
      if (revision === store.settingsSaveRevision) setStatus(store, t(store, store.numericSettingsDrafts.size ? "ready" : "saved"));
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
