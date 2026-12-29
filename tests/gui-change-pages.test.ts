import { afterEach, expect, it, vi } from "vitest";
import { loadOlderChanges } from "../src/gui/renderer/diff-view";
import { clearBotPage, createBot, loadBotPage } from "../src/gui/renderer/sessions";
import { createRendererStore } from "../src/gui/renderer/state";
import type { ArchivedChangePage } from "../src/gui/transcript";

afterEach(() => vi.unstubAllGlobals());

it.each(["switch", "cleanup", "timeline"])("discards a pending change page after a %s update", async (action) => {
  const store = createRendererStore();
  const bot = createBot(store);
  store.currentBot = bot;
  bot.before = 100;
  bot.olderChangePaths = ["old.txt"];
  const pending = Promise.withResolvers<ArchivedChangePage>();
  const olderBotChanges = vi.fn(() => pending.promise);
  vi.stubGlobal("window", { ya: {
    olderBotChanges,
    botPage: async () => ({ before: 50, turns: [], olderChangePaths: ["old.txt"] }),
  } });
  const request = loadOlderChanges(store);
  const archive = bot.changeArchive!;
  await loadOlderChanges(store);
  expect(olderBotChanges).toHaveBeenCalledExactlyOnceWith(bot.id, 100, undefined);
  if (action === "switch") store.currentBot = createBot(store);
  if (action === "cleanup") clearBotPage(bot);
  if (action === "timeline") await loadBotPage(bot, 100);
  pending.resolve({ changes: [{
    id: "old", seq: 75, position: 0, turnId: "oldTurn", path: "old.txt", operation: "edit", additions: 1, deletions: 0,
  }] });
  await request;
  expect(archive.changes).toEqual([]);
  expect(store.currentBot.changeArchive).toBeUndefined();
});
