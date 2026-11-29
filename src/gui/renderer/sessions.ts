import { element, getBridge } from "./dom";
import { t, type RendererStore } from "./state";
import { setStatus } from "./status";
import type { BotFields, ConversationTurn, DesktopBot } from "./types";

export const SESSION_STORAGE_KEY = "ya.desktop.sessions.v1";

function markChanged(store: RendererStore, bot: DesktopBot, turn?: ConversationTurn): void {
  const turns = store.dirtyHistory.get(bot) ?? new Set<ConversationTurn>();
  if (turn) {
    turn.turnId ??= crypto.randomUUID();
    turns.add(turn);
  }
  store.dirtyHistory.set(bot, turns);
}

export function persistSessions(store: RendererStore, bot = store.currentBot, turn = bot === store.currentBot ? store.activeTurn : undefined): boolean {
  if (store.sessionSaveTimer !== undefined) window.clearTimeout(store.sessionSaveTimer);
  store.sessionSaveTimer = undefined;
  markChanged(store, bot, turn);
  try {
    const bots = Array.from(store.dirtyHistory, ([{ id, title, instructions, updatedAt, draft, activities }, turns]) => ({
      profile: { id, title, instructions, updatedAt, draft, activities }, turns: [...turns],
    }));
    if (getBridge().saveBotHistory({
      activeId: store.currentBot.id, sidebarCollapsed: document.body.classList.contains("sidebar-collapsed"), bots,
    })) {
      store.dirtyHistory.clear();
      return true;
    }
  } catch { /* Keep the pending changes for the next save. */ }
  setStatus(store, t(store, "historySaveError"), "error");
  return false;
}

export function scheduleSessionSave(store: RendererStore): void {
  markChanged(store, store.currentBot, store.activeTurn);
  if (store.sessionSaveTimer === undefined) {
    store.sessionSaveTimer = window.setTimeout(() => persistSessions(store), 250);
  }
}

export async function loadSessionHistory(store: RendererStore): Promise<string> {
  const bridge = getBridge();
  const saved = await bridge.botIndex() ?? await bridge.importBotHistory(localStorage.getItem(SESSION_STORAGE_KEY));
  // If the app stopped between COMMIT and removing the key, SQLite already owns the history.
  try { localStorage.removeItem(SESSION_STORAGE_KEY); } catch { /* The committed marker prevents reimport. */ }
  document.body.classList.toggle("sidebar-collapsed", saved.sidebarCollapsed);
  element("sidebar-toggle").setAttribute("aria-expanded", String(!saved.sidebarCollapsed));
  store.bots = saved.bots.map((bot) => ({ ...bot, turns: [], olderChangePaths: [], hasEarlierAnswer: false }));
  return saved.activeId;
}

export async function loadBotPage(bot: DesktopBot, before?: number): Promise<void> {
  const page = await getBridge().botPage(bot.id, before);
  bot.turns = before === undefined ? page.turns : [...page.turns, ...bot.turns];
  bot.before = page.before;
  bot.olderChangePaths = page.olderChangePaths;
  bot.hasEarlierAnswer = page.hasEarlierAnswer;
  bot.olderChanges = undefined;
  bot.olderChangesRequest = undefined;
  bot.expandedHistory = before !== undefined;
}

export function createBot(store: RendererStore, profile: BotFields = { title: "Ya", instructions: "" }): DesktopBot {
  const bot: DesktopBot = {
    id: crypto.randomUUID(), ...profile, updatedAt: Date.now(), draft: "",
    turns: [], activities: [], turnCount: 0, olderChangePaths: [], hasEarlierAnswer: false,
  };
  store.bots.unshift(bot);
  return bot;
}
