import { interpolate } from "./i18n";
import { renderMarkdown } from "./answer-view";
import { fileChangeCard } from "./diff-view";
import { el, element } from "./dom";
import { t, type RendererStore } from "./state";
import { followTimeline, timelineFollows } from "./timeline-scroll";
import { addStep, narrationBefore, stepCounts } from "./turn-steps";
import type { TurnStep } from "../transcript";
import type { CommandLogEntry, ConversationCommand, ConversationTurn, FileChange, ShellCommandEvent } from "./types";

const ICONS = {
  read: "M6 3h8l4 4v14H6zM14 3v4h4",
  command: "m5 8 4 4-4 4M12 16h7",
  folder: "M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z",
  change: "m15 5 4 4M4 20l4-1 12-12a2.8 2.8 0 0 0-4-4L4 15Z",
  waiting: "M9 6v12M15 6v12",
  done: "m5 12.5 4.5 4.5L19 7.5",
  stopped: "m6 6 12 12M6 18 18 6",
};

function icon(name: keyof typeof ICONS): SVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "step-icon");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

const baseName = (path: string): string => path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;

export function duration(store: RendererStore, milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1_000);
  return seconds < 60 ? interpolate(t(store, "seconds"), { seconds })
    : interpolate(t(store, "minutes"), { minutes: Math.floor(seconds / 60), seconds: String(seconds % 60).padStart(2, "0") });
}

/* Commands */

function showCommandResult(store: RendererStore, log: CommandLogEntry, result: NonNullable<ConversationCommand["result"]>): void {
  log.meta.textContent = [log.cwd === "." ? "" : log.cwd,
    `${t(store, result.status)} (exit ${result.exitCode ?? "—"}, ${(result.durationMs / 1_000).toFixed(1)}s)`].filter(Boolean).join(" · ");
  log.meta.classList.toggle("error-copy", result.status !== "success");
  const note = result.stdoutTruncated || result.stderrTruncated ? `${t(store, "truncated")}\n` : "";
  log.stdout.textContent = `${note}${result.stdout}`;
  log.stderr.textContent = [result.stderr, result.error].filter(Boolean).join("\n");
}

function commandLog(store: RendererStore, { command, cwd, stdout, stderr, result }: ConversationCommand): CommandLogEntry {
  const meta = el("span", "step-meta", [cwd === "." ? "" : cwd, t(store, "working")].filter(Boolean).join(" · "));
  const output = el("pre", undefined, stdout);
  const errors = el("pre", "command-stderr", stderr);
  // Output matters while a command runs and when it fails.
  const card = el("details", { className: "command-run", open: result?.status !== "success" },
    el("summary", { title: command }, icon("command"), el("span", "step-name", command), meta), output, errors);
  const log = { card, meta, stdout: output, stderr: errors, cwd };
  if (result) showCommandResult(store, log, result);
  return log;
}

/** For a command that is not running: without a result, its task ended first. */
export function commandCard(store: RendererStore, command: ConversationCommand): HTMLDetailsElement {
  const { card, meta } = commandLog(store, command);
  if (!command.result) meta.textContent = t(store, "cancelled");
  return card;
}

export function changeStep(store: RendererStore, change: FileChange, open = false): HTMLDetailsElement {
  const card = fileChangeCard(store, change, open);
  card.querySelector("summary")!.prepend(icon("change"));
  return card;
}

/* Steps */

function readLabel(store: RendererStore, paths: string[]): string {
  const names = paths.slice(0, 3).map(baseName).join(t(store, "listSeparator"));
  return interpolate(t(store, paths.length > 3 ? "lookedAtMore" : "lookedAt"), { names, count: paths.length });
}

function stepNode(store: RendererStore, turn: ConversationTurn, step: TurnStep): HTMLElement | undefined {
  switch (step.kind) {
    case "text": {
      const text = el("div", "step-text prose");
      renderMarkdown(text, step.text);
      return text;
    }
    case "read":
      return el("details", "step", el("summary", undefined, icon("read"), el("span", "step-label", readLabel(store, step.paths))),
        el("pre", undefined, step.paths.join("\n")));
    case "command": {
      const command = turn.commands.find((item) => item.id === step.id);
      return command && commandCard(store, command);
    }
    case "change": {
      const change = turn.changes.find((item) => item.id === step.id);
      return change && changeStep(store, change);
    }
    case "action": {
      const label = step.operation === "run" ? t(store, "stepRun")
        : `${t(store, step.operation === "mkdir" ? "stepFolder" : step.operation === "move" ? "stepMove" : step.operation === "edit" ? "editedFile" : "stepWrite")} ${step.paths.join(" → ")}`;
      const failed = step.status !== "success";
      const symbol = step.operation === "run" ? "command" : step.operation === "mkdir" || step.operation === "move" ? "folder" : "change";
      return el("div", "step", icon(symbol), el("span", "step-label", label),
        failed && el("span", "step-meta error-copy", t(store, step.status === "denied" ? "stepDenied" : "failed")));
    }
  }
}

function processOf(answer: HTMLElement): HTMLDetailsElement {
  const existing = answer.parentElement?.querySelector<HTMLDetailsElement>(":scope > .turn-process");
  if (existing) return existing;
  const process = el("details", { className: "turn-process running", open: true }, el("summary"), el("div", "steps"));
  answer.before(process);
  return process;
}

/** Everything goes before the row that waits for the user. */
function appendNode(answer: HTMLElement, node: HTMLElement): void {
  const steps = processOf(answer).querySelector<HTMLElement>(".steps")!;
  steps.insertBefore(node, steps.querySelector(":scope > .step-waiting"));
}

/** Text written so far was narration: something else follows it. */
export function flushNarration(store: RendererStore): void {
  const { activeTurn: turn, activeAnswer: answer } = store;
  if (!turn?.steps || !answer || !turn.answer) return;
  const text = turn.answer.trim();
  turn.answer = "";
  store.activePreview?.cancel();
  store.activePreview = undefined;
  answer.classList.add("busy-answer");
  answer.textContent = t(store, "working");
  if (!text) return;
  const step: TurnStep = { kind: "text", text };
  addStep(turn.steps, step);
  appendNode(answer, stepNode(store, turn, step)!);
}

/** Records a step of the running turn, and shows it. */
export function recordStep(store: RendererStore, step: TurnStep | undefined): void {
  const { activeTurn: turn, activeAnswer: answer } = store;
  if (!step || !turn?.steps || !answer) return;
  flushNarration(store);
  const extended = addStep(turn.steps, step);
  const node = stepNode(store, turn, turn.steps.at(-1)!);
  if (!node) return;
  if (extended) processOf(answer).querySelector(".steps > :nth-last-child(1 of :not(.step-waiting))")?.remove();
  appendNode(answer, node);
  followTimeline();
}

export function renderCommand(store: RendererStore, event: ShellCommandEvent): void {
  const turn = store.activeTurn;
  if (event.type === "start") {
    const command: ConversationCommand = { id: event.id, command: event.command, cwd: event.cwd, stdout: "", stderr: "" };
    turn?.commands.push(command);
    if (!store.activeAnswer) return;
    flushNarration(store);
    if (turn?.steps) addStep(turn.steps, { kind: "command", id: event.id });
    const log = commandLog(store, command);
    store.commandLogs.set(event.id, log);
    appendNode(store.activeAnswer, log.card);
  } else {
    const command = turn?.commands.find((item) => item.id === event.id);
    const log = store.commandLogs.get(event.id);
    if (event.type === "output") {
      if (command) command[event.stream] = `${command[event.stream]}${event.text}`.slice(-65_536);
      if (log) log[event.stream].textContent = `${log[event.stream].textContent ?? ""}${event.text}`.slice(-65_536);
    } else {
      if (command) Object.assign(command, { result: event.result, stdout: "", stderr: "" });
      if (log) {
        showCommandResult(store, log, event.result);
        // Folding would move the text under the eyes of someone reading further up.
        if (event.result.status === "success" && timelineFollows()) log.card.open = false;
      }
    }
  }
  followTimeline();
}

/** The place in the running turn where Ya waits; the card with the buttons is above the composer. */
export function renderWaitingStep(store: RendererStore): void {
  document.querySelector(".step-waiting")?.remove();
  const action = store.pendingAction?.action;
  if (!action || !store.activeAnswer) return;
  flushNarration(store);
  const subject = action.operation === "run" ? action.command ?? "" : action.operation === "ask" || action.operation === "memory" ? ""
    : action.paths.map(baseName).join(" → ") || action.summary;
  appendNode(store.activeAnswer, el("div", "step step-waiting", icon("waiting"),
    el("span", "step-label", t(store, action.operation === "ask" ? "waitingAnswer" : "waiting")), !!subject && el("span", "step-name", subject)));
}

/* Finished turns */

function processLabel(store: RendererStore, turn: ConversationTurn): string {
  const { steps, commands, files } = stepCounts(turn);
  return [
    steps ? interpolate(t(store, "stepCount"), { count: steps }) : t(store, "narration"),
    commands && interpolate(t(store, "commandCount"), { count: commands }),
    files && interpolate(t(store, "fileCount"), { count: files }),
    turn.durationMs !== undefined && interpolate(t(store, "took"), { duration: duration(store, turn.durationMs) }),
  ].filter(Boolean).join(" · ");
}

function renderTurnChanges(store: RendererStore, turn: ConversationTurn, answer: HTMLElement, showChanges?: () => void): void {
  answer.parentElement?.querySelector(":scope > .turn-changes")?.remove();
  if (!turn.changes.length) return;
  const counted = turn.changes.every((change) => change.additions !== null && change.deletions !== null);
  const sum = (key: "additions" | "deletions"): number => turn.changes.reduce((total, change) => total + (change[key] ?? 0), 0);
  answer.after(el("section", "turn-changes",
    el("div", "turn-changes-title",
      el("span", undefined, interpolate(t(store, "filesChanged"), { count: stepCounts(turn).files })),
      counted && el("span", "change-stats", el("span", "diff-additions", `+${sum("additions")}`), el("span", "diff-deletions", `−${sum("deletions")}`)),
      !!showChanges && el("button", { type: "button", className: "secondary", onClick: showChanges }, t(store, "showAllChanges"))),
    ...turn.changes.map((change) => fileChangeCard(store, change))));
}

/** Folds the steps of a turn that is not running, and sums up its changes after the answer. */
export function renderFinishedTurn(store: RendererStore, turn: ConversationTurn, answer: HTMLElement, showChanges?: () => void): void {
  if (!turn.steps) return;
  const shown = answer.parentElement?.querySelector<HTMLDetailsElement>(":scope > .turn-process");
  if (turn.steps.length === 0) shown?.remove();
  else {
    const process = shown ?? processOf(answer);
    process.classList.remove("running");
    process.querySelector(":scope > summary")!.replaceChildren(icon(turn.status === "complete" ? "done" : "stopped"), el("span", "step-label", processLabel(store, turn)));
    // A turn that failed or stopped has no conclusion to put first.
    process.open = turn.status !== "complete" || (Boolean(shown) && !timelineFollows());
    for (const command of turn.commands) {
      const log = command.result ? undefined : store.commandLogs.get(command.id);
      if (log) log.meta.textContent = t(store, "cancelled");
    }
    const steps = process.querySelector<HTMLElement>(".steps")!;
    const fill = (): void => {
      if (process.open && !steps.hasChildNodes()) steps.append(...turn.steps!.flatMap((step) => stepNode(store, turn, step) ?? []));
    };
    fill();
    process.addEventListener("toggle", fill);
  }
  renderTurnChanges(store, turn, answer, showChanges);
}

/** Moves narration out of the streamed text, so that only the reply is left as the answer. */
export function settleAnswer(store: RendererStore, reply: string): void {
  const turn = store.activeTurn;
  if (!turn) return;
  const narration = narrationBefore(turn.answer, reply);
  if (narration) {
    turn.answer = narration;
    flushNarration(store);
  }
  turn.answer = reply;
}

/** A step that was confirmed after its turn stopped running, or while it runs. */
export function recordOutcome(store: RendererStore, turn: ConversationTurn, step: TurnStep, answer: HTMLElement | undefined, showChanges: () => void): void {
  if (turn === store.activeTurn) return recordStep(store, step);
  if (!turn.steps) return;
  addStep(turn.steps, step);
  if (!answer) return;
  answer.parentElement?.querySelector(":scope > .turn-process")?.remove();
  renderFinishedTurn(store, turn, answer, showChanges);
}

export function translateFinishedTurns(store: RendererStore): void {
  for (const article of element("timeline").querySelectorAll<HTMLElement>(".turn")) {
    const turn = store.currentBot.turns.find((item) => item.turnId !== undefined && item.turnId === article.dataset.turnId);
    const label = article.querySelector(":scope > .turn-process:not(.running) > summary > .step-label");
    if (turn && label) label.textContent = processLabel(store, turn);
    const files = article.querySelector(".turn-changes-title > span");
    if (turn && files) files.textContent = interpolate(t(store, "filesChanged"), { count: stepCounts(turn).files });
    const button = article.querySelector(".turn-changes-title > button");
    if (button) button.textContent = t(store, "showAllChanges");
  }
}
