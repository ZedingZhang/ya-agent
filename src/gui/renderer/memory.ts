import { el, element, errorText, getBridge } from "./dom";
import { interpolate } from "./i18n";
import { t, type RendererStore } from "./state";
import { reportTaskError, setStatus } from "./status";
import type { MemoryKind, MemoryStatus, MemoryView } from "./types";

const actionButton = (label: string, onClick: () => Promise<void>): HTMLButtonElement =>
  el("button", { type: "button", className: "small-button", onClick: () => void onClick() }, label);

export function renderMemory(store: RendererStore): void {
  const cards = store.memoryView && "cards" in store.memoryView ? store.memoryView.cards : undefined;
  const error = store.memoryView && "error" in store.memoryView ? store.memoryView.error : undefined;
  const status = element<HTMLDivElement>("memory-status");
  status.textContent = error === undefined ? t(store, "memoryLoading") : `${t(store, "memoryUnavailable")} ${error}`;
  status.hidden = cards !== undefined;
  element<HTMLButtonElement>("memory-retry").hidden = error === undefined;
  element<HTMLButtonElement>("memory-create").disabled = cards === undefined;
  element<HTMLButtonElement>("memory-prune").disabled = cards === undefined;
  element<HTMLDivElement>("memory-empty").hidden = cards?.length !== 0;

  const body = element<HTMLTableSectionElement>("memory-body");
  body.replaceChildren();
  for (const card of cards ?? []) {
    const actions = el("td", "row-actions",
      card.status === "candidate" && actionButton(t(store, "approve"), () => updateMemory(store, card.id, "approved")),
      card.status === "candidate" && actionButton(t(store, "reject"), () => updateMemory(store, card.id, "rejected")),
      card.status === "approved" && actionButton(t(store, "revoke"), () => updateMemory(store, card.id, "revoked")),
    );
    body.append(el("tr", undefined,
      el("td", undefined, card.id), el("td", undefined, card.status), el("td", undefined, card.kind),
      el("td", "wide", card.text), el("td", "wide", card.evidence), actions,
    ));
  }
}

export async function refreshMemory(store: RendererStore): Promise<void> {
  const request = ++store.memoryRequest;
  store.memoryView = undefined;
  renderMemory(store);
  let next: MemoryView;
  try {
    next = { cards: await getBridge().memoryCards() };
  } catch (error) {
    next = { error: errorText(error) };
  }
  if (request !== store.memoryRequest) return;
  store.memoryView = next;
  renderMemory(store);
}

export async function updateMemory(store: RendererStore, cardId: string, status: Exclude<MemoryStatus, "candidate">): Promise<void> {
  try {
    await getBridge().setMemoryStatus(cardId, status);
    await refreshMemory(store);
  } catch (error) {
    reportTaskError(store, error);
  }
}

export async function createMemory(store: RendererStore): Promise<void> {
  const text = element<HTMLTextAreaElement>("candidate-text").value.trim();
  const evidenceInput = element<HTMLInputElement>("candidate-evidence");
  const evidence = evidenceInput.value.trim() || t(store, "explicitFeedback");
  const kind = element<HTMLSelectElement>("candidate-kind").value as MemoryKind;
  if (!text) return;
  try {
    await getBridge().createMemory(text, evidence, kind);
    element<HTMLTextAreaElement>("candidate-text").value = "";
    evidenceInput.value = "";
    await refreshMemory(store);
    setStatus(store, t(store, "saved"));
  } catch (error) {
    reportTaskError(store, error);
  }
}

export async function pruneMemory(store: RendererStore): Promise<void> {
  const includeCandidates = element<HTMLInputElement>("include-candidates").checked;
  try {
    const preview = await getBridge().prunePreview(includeCandidates);
    if (preview.length === 0) return;
    if (!window.confirm(interpolate(t(store, "confirmPrune"), { count: preview.length }))) return;
    await getBridge().pruneMemory(includeCandidates);
    await refreshMemory(store);
  } catch (error) {
    reportTaskError(store, error);
  }
}

export async function refreshActivityMemory(store: RendererStore): Promise<void> {
  if (store.drawerPage !== "activity" || !element("page-workspace").classList.contains("active")) return;
  const task = store.currentBot.turns.at(-1)?.task;
  if (!task) return;
  const panel = element<HTMLDivElement>("relevant-list");
  panel.replaceChildren();
  const request = ++store.relevantMemoryRequest;
  try {
    const matches = await getBridge().relevantCards(task, store.currentBot.id);
    if (request !== store.relevantMemoryRequest) return;
    if (matches.length === 0) {
      panel.textContent = t(store, "noRelevant");
      panel.className = "compact-list empty";
      return;
    }
    panel.className = "compact-list";
    for (const match of matches) panel.append(el("div", "memory-chip", `${match.card.kind}\n${match.card.text}`));
  } catch (error) {
    if (request === store.relevantMemoryRequest) panel.textContent = errorText(error);
  }
}
