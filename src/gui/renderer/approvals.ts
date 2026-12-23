import { stripTerminalControls } from "../../terminal";
import { el, element, getBridge } from "./dom";
import { interpolate, translate } from "./i18n";
import { persistSessions } from "./sessions";
import { t, type RendererStore } from "./state";
import { reportTaskError } from "./status";
import type { ApprovalDecision } from "../../local-tools";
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

export function renderPendingAction(store: RendererStore): void {
  const empty = element<HTMLParagraphElement>("action-empty");
  const content = element<HTMLDivElement>("action-content");
  element<HTMLButtonElement>("action-approve").disabled = Boolean(store.pendingAction?.responding);
  element<HTMLButtonElement>("action-deny").disabled = Boolean(store.pendingAction?.responding);
  element<HTMLButtonElement>("action-approve-task").disabled = Boolean(store.pendingAction?.responding);
  const toggle = element<HTMLButtonElement>("toggle-activity");
  toggle.classList.toggle("has-pending", Boolean(store.pendingAction));
  const label = t(store, store.pendingAction ? "activityPending" : "activity");
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
  const announcement = element<HTMLParagraphElement>("approval-announcement");
  const message = store.pendingAction ? t(store, store.pendingAction.action.operation === "ask" ? "waitingAnswer" : "approvalAnnouncement") : store.actionExpired ? t(store, "approvalExpired") : "";
  if (announcement.textContent !== message) announcement.textContent = message;
  if (!store.pendingAction) {
    empty.hidden = false;
    empty.textContent = t(store, store.actionExpired ? "approvalExpired" : "noAction");
    content.hidden = true;
    return;
  }
  empty.hidden = true;
  content.hidden = false;
  const { operation, options = [] } = store.pendingAction.action;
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
  element<HTMLDivElement>("action-summary").textContent = store.pendingAction.action.summary;
  element<HTMLDivElement>("action-paths").textContent = store.pendingAction.action.paths.join("\n");
  element<HTMLPreElement>("action-diff").textContent = store.pendingAction.action.diff ?? "";
  element<HTMLPreElement>("action-diff").hidden = !store.pendingAction.action.diff;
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
    element<HTMLButtonElement>("toggle-activity").focus({ preventScroll: true });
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
