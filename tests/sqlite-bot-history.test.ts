import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileChange } from "../src/file-diff";
import { BotHistoryStore } from "../src/gui/main/bot-history";
import { BOT_PAGE_SIZE, type BotMetadata, type ConversationTurn } from "../src/gui/transcript";

const profile: BotMetadata = { id: "writer", title: "Writer", instructions: "Review patches", draft: "", updatedAt: 1, activities: [] };
function turn(i: number): ConversationTurn {
  return { turnId: `t${i}`, task: `task ${i}`, answer: `answer ${i}`, status: "complete", images: [], commands: [], changes: [] };
}

describe("SQLite bot history", () => {
  let home: string;
  let path: string;
  let store: BotHistoryStore;
  let inspect: DatabaseSync;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ya-bot-history-"));
    path = join(home, "bot-history.sqlite");
    store = new BotHistoryStore(path);
    inspect = new DatabaseSync(path);
  });
  afterEach(() => {
    inspect.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("imports old profiles and turns atomically, retries a failed import and never resurrects deleted history", () => {
    const data = JSON.stringify({ activeId: "owned", sidebarCollapsed: true, sessions: [
      { ...profile, id: "owned", turns: null },
      { ...profile, id: "owned", draft: "旧草稿", turns: [
        { ...turn(0), turnId: undefined, status: "running", commands: [{ invalid: true }] },
        { ...turn(1), turnId: "same" }, { ...turn(2), turnId: "same" },
      ] },
    ] });
    inspect.exec("CREATE TRIGGER stop_import BEFORE INSERT ON turns WHEN NEW.task = 'task 1' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => store.importLegacy(data)).toThrow("disk full");
    expect(store.index()).toBeUndefined();
    expect(inspect.prepare("SELECT count(*) AS n FROM bots").get()?.n).toBe(0);
    inspect.exec("DROP TRIGGER stop_import");
    const index = store.importLegacy(data);
    expect(index.bots).toHaveLength(1);
    expect(index.bots[0]).toMatchObject({ id: index.activeId, draft: "旧草稿", turnCount: 3 });
    expect(index.activeId).not.toBe("owned");
    expect(index.sidebarCollapsed).toBe(true);
    const saved = store.page(index.activeId).turns;
    expect(saved[0]).toMatchObject({ task: "task 0", status: "interrupted", commands: [] });
    expect(new Set(saved.map((item) => item.turnId)).size).toBe(3);
    store.deleteEntries(store.entries().map(({ id }) => id));
    store.close();
    store = new BotHistoryStore(path);
    expect(store.importLegacy(data).bots[0]).toMatchObject({ id: index.activeId, turnCount: 0 });
  });

  it("checkpoints only the changed turn in a long bot and retains model context outside the displayed page", () => {
    const total = 2_000;
    const change = createFileChange("notes.txt", "before", "after", "edit");
    const output = "x".repeat(4096);
    const turns = Array.from({ length: total }, (_, i) => ({
      ...turn(i), commands: [{ id: "cmd", command: "check", cwd: ".", stdout: output, stderr: "" }],
      changes: i === 3 ? [change] : [],
    }));
    const other = { ...profile, id: "other" };
    store.importLegacy(null);
    const update = { activeId: profile.id, sidebarCollapsed: false };
    store.save({ ...update, bots: [{ profile, turns }, { profile: other, turns: [turn(0)] }] });
    // Any update to a completed row will abort the whole transaction. Work at the tail must still succeed.
    inspect.exec(`CREATE TRIGGER protect_history BEFORE UPDATE ON turns
      WHEN OLD.bot_id = 'writer' AND OLD.turn_id <> 't1999' BEGIN SELECT RAISE(ABORT, 'rewrote history'); END`);
    const draft = { ...profile, draft: "Next change" };
    store.save({ ...update, bots: [{ profile: draft, turns: [] }] });
    store.save({ ...update, bots: [{ profile: draft, turns: [{ ...turn(total - 1), answer: "checkpoint" }] }] });
    const newest = store.page(profile.id);
    expect(newest.turns).toHaveLength(BOT_PAGE_SIZE);
    expect(newest.turns.at(-1)?.answer).toBe("checkpoint");
    expect(newest.olderChangePaths).toEqual(["notes.txt"]);
    expect(store.olderChanges(profile.id, newest.before!)).toEqual([change]);
    const next = store.page(profile.id, newest.before);
    expect(next.turns.at(-1)?.task).toBe("task 1949");
    expect(newest.turns[0]?.task).toBe("task 1950");
    expect(store.index()?.bots.find((bot) => bot.id === profile.id)).toMatchObject({ draft: "Next change", turnCount: total });
    expect(store.messages(profile.id)).toHaveLength(total * 2);
    expect(store.messages(profile.id)[0]).toEqual({ role: "user", content: "task 0" });
    expect(store.messages(other.id)).toEqual([{ role: "user", content: "task 0" }, { role: "assistant", content: "answer 0" }]);
    expect(store.findTurn(profile.id, "t3")?.turn.commands[0]?.stdout).toBe(output);
    expect(store.entries()).toHaveLength(total + 1);
  });

  it("keeps independent writers' appends in order and cleans only the confirmed rows and their activities", () => {
    const activity = { operation: "read", paths: ["a"], status: "success" } as const;
    const bot = { ...profile, activities: [{ ...activity, paths: ["a"] }] };
    const update = { activeId: bot.id, sidebarCollapsed: false };
    store.importLegacy(null);
    store.save({ ...update, bots: [{ profile: bot, turns: [{ ...turn(0), taskId: "linked", status: "error" }] }] });
    const selected = store.entries()[0]!.id;
    const otherWriter = new BotHistoryStore(path);
    try {
      otherWriter.save({ ...update, bots: [{ profile: bot, turns: [turn(1)] }] });
      store.restoreDates([{ id: "linked", timestamp: 100, bytes: 10 }]);
      expect(store.entries().find((entry) => entry.id === selected)?.timestamp).toBe(100);
      expect(store.needsDates()).toBe(false);
      expect(store.messages(bot.id)).toEqual([
        { role: "user", content: "task 0" }, { role: "user", content: "task 1" }, { role: "assistant", content: "answer 1" },
      ]);
      expect(store.deleteEntries([selected, selected])).toBe(1);
      expect(otherWriter.findTurn(bot.id, "t0")).toBeUndefined();
      expect(otherWriter.index()?.bots.find(({ id }) => id === bot.id)?.activities).toEqual(bot.activities);
      const remaining = otherWriter.entries()[0]!.id;
      expect(store.deleteEntries([remaining])).toBe(1);
      expect(store.deleteEntries([remaining])).toBe(0);
      expect(otherWriter.index()?.bots.find(({ id }) => id === bot.id)?.activities).toEqual([]);
      otherWriter.save({ ...update, bots: [{ profile, turns: [turn(2)] }] });
      expect(store.deleteEntries([selected, remaining])).toBe(0);
      expect(store.findTurn(bot.id, "t2")?.latest).toBe(true);
    } finally { otherWriter.close(); }
  });
});
