import { getMarkdownRenderer, setMarkdownRenderer } from "./answer-view";
import { diffDisplayLines, fileChangeCard, fileChangeText } from "./diff-view";
import { element, errorText, getBridge } from "./dom";
import { validSavedFileChange } from "../transcript";
import { createBot, SESSION_STORAGE_KEY } from "./sessions";
import { t, type RendererStore } from "./state";
import type { FileChange } from "./types";
import type { WorkspaceActions } from "./workspace";

function defineGlobal(name: string, descriptor: PropertyDescriptor): void {
  Object.defineProperty(window, name, { ...descriptor, configurable: true });
}

function exposeValue(name: string, value: unknown): void {
  defineGlobal(name, { value, writable: true });
}

function exposeState<K extends keyof RendererStore>(store: RendererStore, key: K, name: string = String(key)): void {
  defineGlobal(name, {
    get: () => store[key],
    set: (value: RendererStore[K]) => { store[key] = value; },
  });
}

const STATE_KEYS = [
  "state", "currentDirectory", "activeAnswer", "pendingAction", "actionExpired",
  "accountPending", "bots", "currentBot", "activeTurn", "navigationPending", "peekBot", "queue",
  "drawerPage", "selectedImages", "activeSettingsTab", "settingsSaveQueue",
] as const;

/** Exposes renderer test hooks onto `window` exclusively during `--ya-smoke-test` runs. */
export function installSmokeBridge(store: RendererStore, actions: WorkspaceActions): void {
  exposeValue("SESSION_STORAGE_KEY", SESSION_STORAGE_KEY);
  exposeValue("bridge", getBridge());
  exposeValue("commandLogs", store.commandLogs);
  for (const key of STATE_KEYS) exposeState(store, key);

  defineGlobal("renderMarkdown", {
    get: getMarkdownRenderer,
    set: setMarkdownRenderer,
  });

  exposeValue("element", element);
  exposeValue("errorText", errorText);
  exposeValue("t", (key: Parameters<typeof t>[1]) => t(store, key));
  exposeValue("createBot", (profile?: Parameters<typeof createBot>[1]) => createBot(store, profile));
  exposeValue("diffDisplayLines", (change: FileChange) => diffDisplayLines(change, store.state?.language));
  exposeValue("fileChangeText", (change: FileChange) => fileChangeText(change, store.state?.language));
  exposeValue("fileChangeCard", (change: FileChange, open?: boolean) => fileChangeCard(store, change, open));
  exposeValue("validSavedFileChange", validSavedFileChange);
  for (const [name, value] of Object.entries(actions)) exposeValue(name, value);
}
