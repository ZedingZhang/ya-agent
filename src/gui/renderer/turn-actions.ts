import { el } from "./dom";
import { interpolate, translate } from "./i18n";
import { t, type RendererStore } from "./state";
import type { ConversationTurn, Language } from "./types";

export interface ResendActions {
  retry(turn: ConversationTurn): void;
  edit(turn: ConversationTurn): void;
}

const COPIED_MS = 1_800;

/** Copies, and says so on the button for a moment. */
async function copyFrom(button: HTMLButtonElement, label: HTMLElement | undefined, text: string): Promise<void> {
  const say = (key: "copiedDiff" | "copyTextFailed"): void => {
    const message = translate(document.documentElement.lang as Language, key);
    const before = label?.textContent;
    const title = button.title;
    if (label) label.textContent = message;
    button.title = message;
    button.classList.add("copied");
    button.disabled = true;
    window.setTimeout(() => {
      if (label && label.textContent === message) label.textContent = before ?? "";
      button.title = title;
      button.classList.remove("copied");
      button.disabled = false;
    }, COPIED_MS);
  };
  try {
    await navigator.clipboard.writeText(text);
    say("copiedDiff");
  } catch { say("copyTextFailed"); }
}

/** Every code block has a copy button; one listener serves them all. */
export function registerCodeCopy(root: HTMLElement): void {
  root.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(".code-copy") : null;
    if (button) void copyFrom(button, undefined, button.parentElement?.querySelector("code")?.textContent ?? "");
  });
}

function tokenCount(count: number): string {
  if (count < 1_000) return String(count);
  return count < 1_000_000 ? `${(count / 1_000).toFixed(1)}k` : `${(count / 1_000_000).toFixed(1)}M`;
}

/** The row below a finished turn. Without `resend` the turn can only be read. */
export function renderTurnActions(store: RendererStore, turn: ConversationTurn, article: HTMLElement, resend?: ResendActions): void {
  article.querySelector(":scope > .turn-actions")?.remove();
  const action = (key: "copyAnswer" | "retry" | "editResend", run: (button: HTMLButtonElement, label: HTMLElement) => void): HTMLButtonElement => {
    const label = el("span", { dataset: { i18n: key } }, t(store, key));
    const button = el("button", { type: "button", dataset: { action: key }, onClick: () => run(button, label) }, label);
    return button;
  };
  const row = el("div", "turn-actions",
    turn.status === "complete" && !!turn.answer && action("copyAnswer", (button, label) => void copyFrom(button, label, turn.answer)),
    // The images of an earlier turn are gone, so sending it again unchanged would not repeat it.
    !!resend && !turn.images.length && action("retry", () => resend.retry(turn)),
    !!resend && action("editResend", () => resend.edit(turn)),
    turn.tokens && el("span", "turn-tokens", interpolate(t(store, "tokensUsed"),
      { input: tokenCount(turn.tokens.input), output: tokenCount(turn.tokens.output) })),
  );
  if (row.childElementCount) article.append(row);
}
