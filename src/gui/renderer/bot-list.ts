import { el, element } from "./dom";
import { interpolate, translate } from "./i18n";
import { t, type RendererStore } from "./state";
import type { DesktopBot, Language } from "./types";

/** Below this, every bot fits in the sidebar and a search field is only in the way. */
const SEARCH_FROM = 8;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago a bot was used, short enough for the sidebar. */
export function botTime(updatedAt: number, now: number, language: Language): string {
  const age = Math.max(0, now - updatedAt);
  if (age < MINUTE) return translate(language, "timeNow");
  if (age < HOUR) return interpolate(translate(language, "timeMinutes"), { count: Math.floor(age / MINUTE) });
  if (age < DAY) return interpolate(translate(language, "timeHours"), { count: Math.floor(age / HOUR) });
  if (age < 7 * DAY) return interpolate(translate(language, "timeDays"), { count: Math.floor(age / DAY) });
  const date = new Date(updatedAt);
  return date.toLocaleDateString(language, date.getFullYear() === new Date(now).getFullYear()
    ? { month: "short", day: "numeric" } : { year: "numeric", month: "numeric", day: "numeric" });
}

/** Pinned bots first, then the most recently used. */
export function sortBots<T extends { pinned?: boolean; updatedAt: number }>(bots: readonly T[]): T[] {
  return [...bots].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);
}

function pinIcon(): SVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M9 3h6l-1 6 4 4H6l4-4ZM12 13v8");
  svg.append(path);
  return svg;
}

export function renderBotList(store: RendererStore, onSelect: (bot: DesktopBot) => void, onPin: (bot: DesktopBot) => void): void {
  const search = element<HTMLInputElement>("bot-search");
  search.hidden = store.bots.length < SEARCH_FROM;
  if (search.hidden) search.value = "";
  const query = search.value.trim().toLowerCase();
  const running = document.body.classList.contains("task-running");
  const shown = store.peekBot ?? store.currentBot;
  const bots = sortBots(store.bots).filter((bot) => bot.title.toLowerCase().includes(query));
  element("bot-list").replaceChildren(...bots.map((bot) => {
    const active = bot.id === shown?.id;
    const pin = t(store, bot.pinned ? "unpinBot" : "pinBot");
    const used = bot.turnCount > 0;
    return el("div", "bot-row",
      el("button", {
        type: "button",
        className: active ? "bot-button active" : "bot-button",
        disabled: store.navigationPending,
        title: used ? `${bot.title}\n${interpolate(t(store, "botTurns"), { count: bot.turnCount })} · ${new Date(bot.updatedAt).toLocaleString(store.state.language)}` : bot.title,
        attrs: active ? { "aria-current": "true" } : undefined,
        dataset: { botId: bot.id },
        onClick: () => onSelect(bot),
      },
        el("span", "bot-name", bot.title),
        el("span", "bot-meta", bot.pinned ? pinIcon() : false,
          running && bot === store.currentBot ? el("span", "bot-running", t(store, "running"))
            : used && el("span", { className: "bot-time", dataset: { updatedAt: String(bot.updatedAt) } }, botTime(bot.updatedAt, Date.now(), store.state.language)))),
      el("button", {
        type: "button",
        className: "bot-pin",
        title: pin,
        attrs: { "aria-label": `${pin}: ${bot.title}`, "aria-pressed": String(Boolean(bot.pinned)) },
        onClick: () => onPin(bot),
      }, pinIcon()));
  }));
  if (query && !bots.length) element("bot-list").append(el("p", "bot-none", t(store, "noBotFound")));
}

/** Only the texts, so the list keeps its focus and scroll position. */
export function refreshBotTimes(store: RendererStore): void {
  for (const node of element("bot-list").querySelectorAll<HTMLElement>(".bot-time")) {
    node.textContent = botTime(Number(node.dataset.updatedAt), Date.now(), store.state.language);
  }
}
