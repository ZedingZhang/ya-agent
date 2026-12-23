import { interpolate } from "./i18n";
import { element } from "./dom";
import { t, type RendererStore } from "./state";
import { duration } from "./turn-view";

/* The line above the composer: the plan's current step and the time since the task started. */

export function renderRunStatus(store: RendererStore): void {
  if (store.runStartedAt === undefined) return;
  const step = store.todos.find((todo) => todo.status === "in_progress");
  const done = store.todos.filter((todo) => todo.status === "completed").length;
  element("run-step").textContent = step
    ? interpolate(t(store, "planStep"), { step: done + 1, total: store.todos.length, text: step.content }) : t(store, "working");
  element("run-time").textContent = interpolate(t(store, "elapsed"), { duration: duration(store, Date.now() - store.runStartedAt) });
}

export function showRunStatus(store: RendererStore, running: boolean): void {
  window.clearInterval(store.runTimer);
  store.runTimer = undefined;
  store.runStartedAt = running ? Date.now() : undefined;
  store.todos = [];
  element("run-status").hidden = !running;
  if (!running) return;
  renderRunStatus(store);
  store.runTimer = window.setInterval(() => renderRunStatus(store), 1_000);
}
