import { stripTerminalControls } from "../../terminal";
import { diffDisplayLines, diffRow, patchHunks } from "./diff-view";
import { el, element, getBridge } from "./dom";
import { interpolate, translate, type TextKey } from "./i18n";
import { persistSessions } from "./sessions";
import { t, type RendererStore } from "./state";
import { reportTaskError } from "./status";
import { followTimeline } from "./timeline-scroll";
import { renderWaitingStep } from "./turn-view";
import type { ApprovalDecision } from "../../local-tools";
import type { ApprovalAction } from "../shared";
import type { ConversationTurn, Language, LocalActivity } from "./types";

export function formatActivityAuditWarning(activity: LocalActivity, language?: Language): string | undefined {
  const rawDetail = activity.auditError ?? activity.auditWarning;
  if (!rawDetail) return undefined;
  const detail = stripTerminalControls(rawDetail).replace(/\s+/gu, " ").trim() || rawDetail.trim();
  const key = activity.status === "success"
    ? "auditWarningSuccess"
    : activity.status === "denied"
      ? "auditWarningDenied"
      : "auditWarningError";
  return interpolate(translate(language, key), { detail });
}

export function renderActivities(store: RendererStore): void {
  const list = element<HTMLDivElement>("activity-list");
  list.replaceChildren();
  if (store.activities.length === 0) {
    list.append(el("p", "empty", t(store, "noActivity")));
    return;
  }
  for (const activity of store.activities) {
    const warning = formatActivityAuditWarning(activity, store.state?.language);
    list.append(el("div", `activity-row ${activity.status}${warning ? " has-warning" : ""}`,
      el("strong", undefined, `${activity.operation} · ${activity.status}`),
      el("span", undefined, activity.paths.join(" → ")),
      warning ? el("span", "activity-warning", warning) : undefined,
    ));
  }
}

function actionTitle({ operation, newFile }: ApprovalAction): TextKey {
  switch (operation) {
    case "ask": return "botQuestion";
    case "memory": return "approveMemory";
    case "mcp": return "approveMcp";
    case "run": return "approveRun";
    case "move": return "approveMove";
    case "mkdir": return "approveFolder";
    default: return newFile ? "approveNewFile" : "approveChange";
  }
}

/** A change to a file is shown like an applied one; any other preview, such as MCP arguments, stays plain text. */
function renderActionPreview(store: RendererStore, action: ApprovalAction): void {
  const preview = element<HTMLDivElement>("action-diff");
  const stats = element<HTMLSpanElement>("action-stats");
  const changesText = action.operation === "write" || action.operation === "edit";
  const { hunks, truncated } = patchHunks(changesText ? action.diff ?? "" : "");
  preview.hidden = !action.diff;
  stats.replaceChildren();
  if (hunks.length === 0) {
    preview.replaceChildren(changesText
      ? el("p", "diff-notice", t(store, action.newFile ? "emptyNewFile" : "noTextChanges"))
      : el("pre", undefined, action.diff ?? ""));
    return;
  }
  // Line numbers already place a single hunk.
  const rows = diffDisplayLines({ hunks }, store.state?.language).slice(hunks.length === 1 ? 1 : 0);
  preview.replaceChildren(el("div", {
    className: "diff-lines",
    tabIndex: 0,
    attrs: { role: "region", "aria-label": `${t(store, "changes")} · ${action.paths.join(" → ")}` },
  }, el("div", "diff-grid", ...rows.map(diffRow))));
  if (truncated) {
    preview.append(el("p", "diff-notice", t(store, "approvalDiffTruncated")));
    return;
  }
  const count = (kind: string): number => rows.filter((row) => row.kind === kind).length;
  stats.append(el("span", "diff-additions", `+${count("addition")}`), el("span", "diff-deletions", `−${count("deletion")}`));
}

export function renderPendingAction(store: RendererStore): void {
  renderApprovalCard(store);
  renderWaitingStep(store);
  // The card takes its height from the conversation.
  followTimeline("instant");
}

function renderApprovalCard(store: RendererStore): void {
  element<HTMLElement>("approval-panel").hidden = !store.pendingAction && !store.actionExpired;
  const empty = element<HTMLParagraphElement>("action-empty");
  const content = element<HTMLDivElement>("action-content");
  element<HTMLButtonElement>("action-approve").disabled = Boolean(store.pendingAction?.responding);
  element<HTMLButtonElement>("action-deny").disabled = Boolean(store.pendingAction?.responding);
  element<HTMLButtonElement>("action-approve-task").disabled = Boolean(store.pendingAction?.responding);
  const announcement = element<HTMLParagraphElement>("approval-announcement");
  const message = store.pendingAction ? t(store, store.pendingAction.action.operation === "ask" ? "waitingAnswer" : "approvalAnnouncement") : store.actionExpired ? t(store, "approvalExpired") : "";
  if (announcement.textContent !== message) announcement.textContent = message;
  if (!store.pendingAction) {
    empty.hidden = false;
    empty.textContent = message;
    content.hidden = true;
    return;
  }
  empty.hidden = true;
  content.hidden = false;
  const { action } = store.pendingAction;
  const { operation, options = [], paths, summary, newFolder } = action;
  element<HTMLHeadingElement>("approval-heading").textContent = t(store, actionTitle(action));
  const question = operation === "ask";
  element<HTMLButtonElement>("action-approve").textContent = t(store, question ? "sendAnswer" : operation === "memory" ? "remember" : "approve");
  element<HTMLButtonElement>("action-deny").textContent = t(store, question ? "skipQuestion" : "deny");
  element<HTMLButtonElement>("action-approve-task").hidden = question || operation === "memory";
  const reply = element<HTMLInputElement>("action-reply");
  reply.disabled = Boolean(store.pendingAction.responding);
  reply.placeholder = t(store, question ? "questionReply" : "denyReply");
  reply.setAttribute("aria-label", reply.placeholder);
  element<HTMLDivElement>("action-options").replaceChildren(...options.map((option) => {
    const button = el("button", "secondary", option);
    button.type = "button";
    button.disabled = reply.disabled;
    button.addEventListener("click", () => decideLocalAction(store, { reply: option }));
    return button;
  }));
  element<HTMLButtonElement>("action-approve-task").textContent = t(store, operation === "run" ? "approveTaskRun" : operation === "mcp" ? "approveTaskMcp" : "approveTaskFiles");
  // The title already names what happens to a file.
  const onlyPaths = ["write", "edit", "mkdir", "move"].includes(operation) && paths.length > 0;
  const details = element<HTMLDivElement>("action-summary");
  details.textContent = onlyPaths ? paths.join(" → ") : summary;
  details.classList.toggle("path", onlyPaths);
  details.classList.toggle("code", operation === "run");
  const otherPaths = element<HTMLDivElement>("action-paths");
  otherPaths.textContent = newFolder ? interpolate(t(store, "alsoCreatesFolder"), { folder: newFolder })
    : onlyPaths ? "" : paths.filter((path) => !summary.includes(path)).join("\n");
  otherPaths.hidden = !otherPaths.textContent;
  renderActionPreview(store, action);
}

export function clearPendingAction(store: RendererStore, expired = store.actionExpired): void {
  const restore = Boolean(store.pendingAction) && (element<HTMLElement>("approval-panel").contains(document.activeElement)
    || document.activeElement === document.body);
  const target = store.approvalReturnFocus;
  store.pendingAction = undefined;
  store.approvalReturnFocus = undefined;
  store.actionExpired = expired;
  renderPendingAction(store);
  if (restore) {
    if (target && target !== document.body && target.isConnected && !target.matches(":disabled") && target.getClientRects().length > 0) {
      target.focus({ preventScroll: true });
      if (document.activeElement === target) return;
    }
    element<HTMLTextAreaElement>("task-input").focus({ preventScroll: true });
  }
}

export function decideLocalAction(store: RendererStore, approved: ApprovalDecision): void {
  if (!store.pendingAction || store.pendingAction.responding) return;
  // A committed operation must have a recoverable owner before approval.
  if ((approved === true || approved === "task") && (!store.activeTurn?.turnId || !store.currentBot.turns.includes(store.activeTurn) || !persistSessions(store))) return;
  store.pendingAction.responding = true;
  renderPendingAction(store);
  try { getBridge().respondLocalAction(store.pendingAction.id, approved); }
  catch (error) {
    store.pendingAction.responding = false;
    renderPendingAction(store);
    reportTaskError(store, error);
  }
}

/** The main buttons. What the user wrote is the answer to a question, or goes with a refusal. */
export function respondToAction(store: RendererStore, accept: boolean): void {
  const input = element<HTMLInputElement>("action-reply");
  const reply = input.value.trim();
  if (store.pendingAction?.action.operation !== "ask") decideLocalAction(store, accept || (reply ? { reply } : false));
  else if (!accept) decideLocalAction(store, false);
  else if (reply) decideLocalAction(store, { reply });
  else input.focus();
}

export function renderPendingMutation(store: RendererStore, turn: ConversationTurn, container: HTMLElement): void {
  const history = turn.committedActivities ?? [];
  if (!history.some((item) => item.status === "pending")) return;
  let label = container.querySelector<HTMLElement>(".mutation-status");
  if (!label) container.append(label = el("p", "mutation-status"));
  const outcome = history.at(-1)!;
  const status = outcome.status === "pending"
    ? t(store, "mutationPending")
    : outcome.status === "success"
      ? t(store, "mutationDone")
      : t(store, "mutationFailed");
  label.textContent = [status, outcome.operation, outcome.paths.join(" → ")].join(" · ");
}
