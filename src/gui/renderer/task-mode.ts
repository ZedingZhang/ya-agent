import { element } from "./dom";
import type { RendererStore } from "./state";

/** What the next task may do in the bot's folder. */
export type TaskMode = "off" | "plan" | "edit" | "exec";

const control = (): HTMLSelectElement => element<HTMLSelectElement>("task-mode");

export function taskMode(): TaskMode {
  return control().value as TaskMode;
}

/** Remembered until Ya restarts, so visiting another bot does not change it. */
export function rememberTaskMode(store: RendererStore): void {
  store.taskModes.set(store.currentBot.id, taskMode());
}

/** Shows the bot's mode. A bot starts with file access that asks before each change, and without commands. */
export function restoreTaskMode(store: RendererStore): void {
  control().value = store.state.validWorkspace ? store.taskModes.get(store.currentBot.id) ?? "edit" : "off";
}

/** For a folder that was granted or revoked: consent to commands does not carry over. */
export function resetTaskMode(store: RendererStore): void {
  store.taskModes.delete(store.currentBot.id);
  restoreTaskMode(store);
}

export function syncTaskMode(store: RendererStore, locked: boolean): void {
  if (!store.state.validWorkspace) control().value = "off";
  control().disabled = locked || !store.state.validWorkspace;
  control().dataset.mode = taskMode();
}
