import { el, element } from "./dom";
import { scheduleSessionSave } from "./sessions";
import { t, type RendererStore } from "./state";

/** A message that is sent when the running task completes. */
export interface QueuedMessage {
  task: string;
  mcpServers: string[];
}

const taskInput = (): HTMLTextAreaElement => element<HTMLTextAreaElement>("task-input");

export function resizeTaskInput(): void {
  const input = taskInput();
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
}

/* MCP servers are chosen per message, like a one-off attachment. */

function mcpCheckboxes(): HTMLInputElement[] {
  return [...element("mcp-control").querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
}

export function selectedMcpServers(): string[] {
  return mcpCheckboxes().filter((input) => input.checked).map((input) => input.value);
}

export function clearMcpServers(): void {
  for (const input of mcpCheckboxes()) input.checked = false;
}

export function renderMcpServers(store: RendererStore): void {
  const control = element("mcp-control");
  const selected = new Set(selectedMcpServers());
  const servers = store.state.mcpServers ?? [];
  const error = store.state.mcpConfigError;
  control.hidden = !servers.length && !error;
  control.replaceChildren(...(error ? [el("span", { textContent: `MCP: ${error}` })] : servers.map((name) => el("label", "check",
    el("input", { type: "checkbox", value: name, checked: selected.has(name) }), el("span", { textContent: `MCP · ${name}` })))));
}

/* Queue */

const joinTexts = (texts: string[]): string => texts.filter((text) => text.trim()).join("\n\n");

/** The draft includes the queue, so closing the app keeps messages that were not sent yet. */
export function saveDraft(store: RendererStore): void {
  const text = taskInput().value;
  store.currentBot.draft = store.queue.length ? joinTexts([...store.queue.map((message) => message.task), text]) : text;
}

export function renderQueue(store: RendererStore): void {
  const list = element("queued-messages");
  list.hidden = !store.queue.length;
  const take = (message: QueuedMessage): void => {
    store.queue = store.queue.filter((item) => item !== message);
    renderQueue(store);
  };
  list.replaceChildren(...store.queue.map((message) => el("li", undefined,
    el("span", "queued-label", t(store, "queued")),
    el("span", { className: "queued-text", title: message.task }, message.task),
    el("button", { type: "button", onClick: () => {
      take(message);
      returnToComposer(store, [message]);
      taskInput().focus();
    } }, t(store, "queuedEdit")),
    el("button", { type: "button", onClick: () => {
      take(message);
      saveDraft(store);
      scheduleSessionSave(store);
      taskInput().focus();
    } }, t(store, "queuedRemove")),
  )));
}

export function queueMessage(store: RendererStore, message: QueuedMessage): void {
  store.queue.push(message);
  renderQueue(store);
  saveDraft(store);
  scheduleSessionSave(store);
}

/** Queues what the user wrote. Read-only text is the message that is being sent right now. */
export function queueComposer(store: RendererStore): void {
  const input = taskInput();
  const task = input.value.trim();
  if (!task || input.readOnly) return;
  const mcpServers = selectedMcpServers();
  input.value = "";
  clearMcpServers();
  resizeTaskInput();
  queueMessage(store, { task, mcpServers });
}

/** Offers an example to edit. Another example replaces it, but never what the user wrote. */
export function fillExample(store: RendererStore, text: string): void {
  const input = taskInput();
  const examples = Array.from(document.querySelectorAll(".home-examples button"), (button) => button.textContent);
  if (examples.includes(input.value)) input.value = "";
  returnToComposer(store, [{ task: text, mcpServers: [] }]);
  input.focus();
}

/** Puts messages in front of the text that is being written. */
export function returnToComposer(store: RendererStore, messages: QueuedMessage[]): void {
  const input = taskInput();
  const servers = new Set(messages.flatMap((message) => message.mcpServers));
  for (const box of mcpCheckboxes()) box.checked ||= servers.has(box.value);
  input.value = joinTexts([...messages.map((message) => message.task), input.value]);
  resizeTaskInput();
  saveDraft(store);
  scheduleSessionSave(store);
}
