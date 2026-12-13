import { afterEach, describe, expect, it, vi } from "vitest";
import { saveSettings, validateNumericField } from "../src/gui/renderer/settings";
import { createRendererStore, t } from "../src/gui/renderer/state";
import type { AppState, SettingsUpdate } from "../src/gui/shared";

vi.mock("../src/gui/renderer/files", () => ({
  renderWorkspaceLabel: vi.fn(),
  renderImages: vi.fn(),
  visionEnabled: () => true,
}));
vi.mock("../src/gui/renderer/memory", () => ({ renderMemory: vi.fn() }));

function setupSettings() {
  const store = createRendererStore();
  const state = {
    language: "en",
    stream: true,
    config: { thinkingEnabled: false, toaTokenBudget: 4_000, toaTimeout: 60 },
    validWorkspace: true,
    platform: "linux",
  } as AppState;
  store.state = state;
  const controls = new Map<string, ReturnType<typeof makeControl>>();
  const control = (id: string) => {
    if (!controls.has(id)) controls.set(id, makeControl());
    return controls.get(id)!;
  };
  control("setting-language").value = "en";
  control("setting-stream").checked = true;
  control("setting-budget").value = "4000";
  control("setting-timeout").value = "60";
  const calls = [Promise.withResolvers<SettingsUpdate>(), Promise.withResolvers<SettingsUpdate>()];
  const responses = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let index = 0;
  const bridge = vi.fn(async (update: SettingsUpdate): Promise<AppState> => {
    const i = index++;
    calls[i]!.resolve(update);
    await responses[i]!.promise;
    return { ...state, ...update, config: { ...state.config, ...update } };
  });
  vi.stubGlobal("window", { ya: { saveSettings: bridge } });
  vi.stubGlobal("document", { getElementById: control, querySelectorAll: () => [], body: makeControl() });
  const applyLanguage = vi.fn(() => { control("app-status").textContent = t(store, "ready"); });
  return { store, control, calls, responses, applyLanguage };
}

function makeControl() {
  const attributes = new Map<string, string>();
  return {
    value: "",
    checked: false,
    hidden: false,
    textContent: "",
    dataset: {} as Record<string, string>,
    classList: { contains: () => false },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => { attributes.set(name, value); },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("desktop settings autosave", () => {
  it("shows and persists a queued edit when an earlier edit to the same field finishes", async () => {
    const { store, control, calls, responses, applyLanguage } = setupSettings();
    const stream = control("setting-stream");
    stream.checked = false;
    const first = saveSettings(store, applyLanguage, { field: "stream" });
    expect(await calls[0]!.promise).toMatchObject({ stream: false });
    stream.checked = true;
    const second = saveSettings(store, applyLanguage, { field: "stream" });
    responses[0]!.resolve();
    const next = await calls[1]!.promise;
    const visible = stream.checked;
    const intermediateStatus = control("app-status").textContent;
    responses[1]!.resolve();
    await Promise.all([first, second]);
    expect(next.stream).toBe(true);
    expect(visible).toBe(true);
    expect(intermediateStatus).toBe(t(store, "savingSettings"));
    expect(stream.checked).toBe(true);
    expect(store.state.stream).toBe(true);
    expect(control("app-status").textContent).toBe(t(store, "saved"));
  });

  it.each([true, false])("keeps a later edit and its invalid neighbour when the first succeeds=%s", async (success) => {
    const { store, control, calls, responses, applyLanguage } = setupSettings();
    const stream = control("setting-stream");
    stream.checked = false;
    const first = saveSettings(store, applyLanguage, { field: "stream" });
    await calls[0]!.promise;
    control("setting-thinking").checked = true;
    const second = saveSettings(store, applyLanguage, { field: "thinkingEnabled" });
    const budget = control("setting-budget");
    budget.value = "500";
    validateNumericField(store, "budget");
    if (success) responses[0]!.resolve();
    else responses[0]!.reject(new Error("Save failed"));
    const next = await calls[1]!.promise;
    const visible = control("setting-thinking").checked;
    const invalid = budget.getAttribute("aria-invalid");
    responses[1]!.resolve();
    await Promise.all([first, second]);
    expect(next).toMatchObject({ stream: !success, thinkingEnabled: true, toaTokenBudget: 4_000 });
    expect(visible).toBe(true);
    expect(invalid).toBe("true");
    expect(budget.value).toBe("500");
    expect(control("setting-budget-error").hidden).toBe(false);
    expect(store.state.config.thinkingEnabled).toBe(true);
  });
});
