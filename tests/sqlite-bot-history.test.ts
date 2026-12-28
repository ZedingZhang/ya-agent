import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_HISTORY_BYTES } from "../src/bot-history";
import { createFileChange } from "../src/file-diff";
import { BotHistoryStore } from "../src/gui/main/bot-history";
import { readBotContext } from "../src/gui/main/bot-recall";
import { BOT_CHANGE_PAGE_SIZE, BOT_PAGE_SIZE, type BotMetadata, type ConversationTurn } from "../src/gui/transcript";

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

  it("keeps a bot pinned until it is unpinned", () => {
    const { activeId } = store.importLegacy(JSON.stringify({ sessions: [{ ...profile, turns: [] }] }));
    const save = (pinned?: boolean) => store.save({ activeId, sidebarCollapsed: false, bots: [{ profile: { ...profile, id: activeId, ...(pinned ? { pinned } : {}) }, turns: [] }] });
    save(true);
    expect(store.index()!.bots[0]!.pinned).toBe(true);
    save();
    expect(store.index()!.bots[0]).not.toHaveProperty("pinned");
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

  it("keeps the order of a turn's steps and drops damaged ones", () => {
    const steps = [
      { kind: "text" as const, text: "First I look." }, { kind: "read" as const, paths: ["a.ts"] }, { kind: "command" as const, id: "cmd" },
      { kind: "action" as const, operation: "edit" as const, paths: ["a.ts"], status: "denied" as const },
    ];
    const damaged = [{ kind: "read", paths: [1] }, { kind: "later" }, null] as unknown as typeof steps;
    const saved = { ...turn(1), steps: [...steps, ...damaged], durationMs: 1_500, tokens: { input: 900, output: 20 } };
    store.importLegacy(null);
    store.save({ activeId: profile.id, sidebarCollapsed: false, bots: [{ profile, turns: [saved, turn(2)] }] });
    const [ordered, plain] = store.page(profile.id).turns;
    expect(ordered).toMatchObject({ steps, durationMs: 1_500, tokens: { input: 900, output: 20 } });
    expect(ordered!.steps).toHaveLength(steps.length);
    expect(plain).not.toHaveProperty("steps");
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
    const page = store.archivedChangePage(profile.id, newest.before!);
    expect(page.changes.map(({ id }) => id)).toEqual([change.id]);
    expect(page.cursor).toBeUndefined();
    expect(store.archivedChangeDetail(profile.id, page.changes[0]!.seq, "t3", 0, change.id)).toEqual(change);
    const next = store.page(profile.id, newest.before);
    expect(next.turns.at(-1)?.task).toBe("task 1949");
    expect(newest.turns[0]?.task).toBe("task 1950");
    expect(store.index()?.bots.find((bot) => bot.id === profile.id)).toMatchObject({ draft: "Next change", turnCount: total });
    const { history: context } = store.context(profile.id, "task 1234");
    expect(context).toContainEqual({ role: "assistant", content: "answer 1234" });
    expect(context[0]).toEqual({ role: "user", content: "task 0" });
    expect(store.context(other.id, "anything").history).toEqual([{ role: "user", content: "task 0" }, { role: "assistant", content: "answer 0" }]);
    expect(store.findTurn(profile.id, "t3")?.turn.commands[0]?.stdout).toBe(output);
    expect(store.entries()).toHaveLength(total + 1);
  });

  it("pages summaries across and within turns and decodes only a selected historical snapshot", () => {
    const edits = Array.from({ length: 6 }, (_, i) => ({
      ...createFileChange("notes.txt", "before", `revision ${i}`, "edit"), id: ` legacy ${i} `,
    }));
    const turns = [turn(0), turn(1), turn(2), turn(3), turn(4), turn(5)];
    turns[0]!.changes = edits.slice(0, 1);
    turns[1]!.changes = edits.slice(1, 2);
    turns[3]!.changes = edits.slice(2, 5);
    turns[4]!.changes = edits.slice(5);
    turns[5]!.changes = [createFileChange("live.txt", "a", "b", "edit")];
    store.importLegacy(null);
    store.save({ activeId: profile.id, sidebarCollapsed: false, bots: [
      { profile: { ...profile, id: "other" }, turns: [turns[3]!] }, { profile, turns },
    ] });
    const before = Number(inspect.prepare("SELECT max(seq) AS n FROM turns").get()!.n);
    const parse = vi.spyOn(JSON, "parse");
    try {
      const first = store.archivedChangePage(profile.id, before, undefined, 2);
      const second = store.archivedChangePage(profile.id, before, first.cursor, 2);
      const third = store.archivedChangePage(profile.id, before, second.cursor, 2);
      expect(parse).not.toHaveBeenCalled();
      expect(first.cursor).toEqual({ seq: first.changes[1]!.seq, position: 2 });
      expect(second.cursor).toEqual({ seq: first.cursor!.seq, position: 0 });
      expect(third.cursor).toBeUndefined();
      const summaries = [first, second, third].flatMap((page) => page.changes);
      expect(summaries.map((change) => change.id)).toEqual(edits.map((change) => change.id).reverse());
      expect(summaries.every((change) => !("hunks" in change))).toBe(true);
      const { seq, turnId, position, id } = second.changes[0]!;
      expect(store.archivedChangeDetail(profile.id, seq, turnId, position, id)).toEqual(edits[3]);
      expect(store.archivedChangeDetail("other", seq, turnId, position, id)).toBeUndefined();
      expect(store.archivedChangeDetail(profile.id, seq, "t1", position, id)).toBeUndefined();
      expect(store.archivedChangeDetail(profile.id, seq, turnId, 0, id)).toBeUndefined();
      expect(store.archivedChangeDetail(profile.id, seq, turnId, position, "wrong")).toBeUndefined();
      expect(parse).toHaveBeenCalledTimes(1);
      store.deleteEntries([String(seq)]);
      expect(store.archivedChangeDetail(profile.id, seq, turnId, position, id)).toBeUndefined();
      expect(() => store.archivedChangePage(profile.id, before, first.cursor)).toThrow("cursor");
    } finally { parse.mockRestore(); }
  });

  it("limits source turns before expanding changes and rejects invalid page requests", () => {
    const turns = Array.from({ length: 6 }, (_, i) => ({ ...turn(i), changes: [createFileChange("file", "a", String(i), "edit")] }));
    store.importLegacy(null);
    store.save({ activeId: profile.id, sidebarCollapsed: false, bots: [{ profile, turns }] });
    // An unbounded JSON scan would fail on the oldest turn even when only the newest two are requested.
    inspect.exec("UPDATE turns SET changes = 'unreadable' WHERE turn_id = 't0'");
    const page = store.archivedChangePage(profile.id, 100, undefined, 2);
    expect(page.changes.map((row) => row.turnId)).toEqual(["t5", "t4"]);
    for (const size of [0, 1.5, BOT_CHANGE_PAGE_SIZE + 1]) {
      expect(() => store.archivedChangePage(profile.id, 100, undefined, size)).toThrow("page request");
    }
    const { seq } = page.cursor!;
    for (const cursor of [{ seq, position: -1 }, { seq, position: 1 }, { seq: 100, position: 0 }]) {
      expect(() => store.archivedChangePage(profile.id, 100, cursor)).toThrow("Invalid archived change");
    }
    expect(() => store.archivedChangePage("other", 100, page.cursor)).toThrow("cursor");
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
      store.restoreDates([{ id: "linked", timestamp: 100 }]);
      expect(store.entries().find((entry) => entry.id === selected)?.timestamp).toBe(100);
      expect(store.needsDates()).toBe(false);
      expect(store.context(bot.id, "continue").history).toEqual([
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

  it("retrieves a task and its latest continuation from a long bot with bounded dialogue reads", () => {
    const update = { activeId: profile.id, sidebarCollapsed: false };
    const work = [
      turn(0),
      { ...turn(1), task: "核对交付窗口", answer: "初稿预留五天。" },
      { ...turn(2), task: "继续", answer: "签字版改成三天。" },
      { ...turn(3), task: "Estimate the Finch shipment", answer: "The first estimate was provisional." },
      { ...turn(4), task: "Continue.", answer: "The signed estimate is 42 hours." },
    ];
    store.importLegacy(null);
    store.save({ ...update, bots: [
      { profile, turns: work },
      { profile: { ...profile, id: "other" }, turns: [{ ...work[1]!, answer: "另一个 bot 的私有结论。" }] },
    ] });
    let read = 0;
    inspect.function("count_dialogue_read", (task) => { read++; return task; });
    inspect.exec(`CREATE TEMP VIEW turns AS SELECT seq, bot_id, count_dialogue_read(task) AS task, answer, status FROM main.turns`);
    const addRoutine = (start: number, count: number) => store.save({ ...update, bots: [{ profile,
      turns: Array.from({ length: count }, (_, i) => ({ ...turn(i + start), task: "Daily log", answer: "Routine detail. ".repeat(100) })),
    }] });
    const context = () => {
      read = 0;
      const result = readBotContext(inspect, profile.id, "查一下交付窗口");
      const contents = result.map((message) => message.content);
      expect(contents.slice(0, 6)).toEqual([work[0]!.task, work[0]!.answer, work[1]!.task, work[1]!.answer, "继续", work[2]!.answer]);
      expect(contents).not.toContain(work[4]!.answer);
      expect(contents).not.toContain("另一个 bot 的私有结论。");
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(BOT_HISTORY_BYTES);
      return read;
    };
    addRoutine(5, 195);
    const firstReads = context();
    expect(firstReads).toBeGreaterThan(0);
    expect(firstReads).toBeLessThan(32);
    addRoutine(200, 1800);
    expect(context()).toBe(firstReads);
    // Both query words occur in many newer tasks. Their conjunction still points to the older estimate.
    store.save({ ...update, bots: [{ profile, turns: Array.from({ length: 120 }, (_, i) => ({
      ...turn(2000 + i), task: i % 2 ? "Finch design" : "Weekly shipment", answer: "Unrelated details. ".repeat(80),
    })) }] });
    const { history: switched } = store.context(profile.id, "Finch shipment");
    expect(switched).toContainEqual({ role: "assistant", content: work[4]!.answer });
    expect(switched).not.toContainEqual({ role: "assistant", content: work[2]!.answer });
  });

  it("rebuilds a v1 index atomically and keeps lookup current across checkpoints, edits and deletion", () => {
    const save = (...turns: ConversationTurn[]) => store.save({ activeId: profile.id, sidebarCollapsed: false, bots: [{ profile, turns }] });
    const root = { ...turn(1), task: "Sundial estimate", answer: "Initial estimate" };
    const follow = { ...turn(2), task: "继续", answer: "Final figure is 73" };
    const draft = { ...turn(3), task: "Go on", status: "running" as const, answer: "UnfinishedWord" };
    store.importLegacy(null);
    save(turn(0), root, follow, draft);
    store.close();
    inspect.exec(`DROP TABLE turn_terms; DROP TABLE turn_recall; PRAGMA user_version = 1;
      CREATE INDEX terms_by_turn ON turns(seq);`);
    try {
      expect(() => new BotHistoryStore(path)).toThrow("already exists");
      expect(inspect.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
      expect(inspect.prepare("SELECT name FROM sqlite_master WHERE name = 'turn_recall'").get()).toBeUndefined();
    } finally {
      inspect.exec("DROP INDEX terms_by_turn");
      store = new BotHistoryStore(path);
    }
    const terms = () => inspect.prepare("SELECT term FROM turn_terms ORDER BY term").all().map((row) => row.term);
    const topicOf = (id: string) => inspect.prepare(`SELECT topic FROM turn_recall r JOIN turns t ON t.seq = r.seq WHERE t.turn_id = ?`).get(id)?.topic;
    expect(terms()).toContain("sundial");
    expect(terms()).not.toContain("unfinishedword");
    expect(topicOf("t2")).toBe(topicOf("t1"));
    inspect.exec("CREATE TRIGGER protect_terms BEFORE DELETE ON turn_terms BEGIN SELECT RAISE(ABORT, 'reindexed checkpoint'); END");
    save({ ...draft, answer: "MorePartialText" });
    save({ ...follow, changes: [createFileChange("notes", "a", "b", "edit")] });
    inspect.exec("DROP TRIGGER protect_terms");
    save({ ...draft, status: "complete", answer: "VerifiedWord" });
    expect(terms()).toContain("verifiedword");
    expect(terms()).not.toContain("morepartialtext");
    save({ ...follow, task: "Finch revision" });
    expect(topicOf("t2")).not.toBe(topicOf("t1"));
    expect(topicOf("t3")).toBe(topicOf("t2"));
    save(follow, { ...root, task: "Meridian estimate" });
    expect(topicOf("t3")).toBe(topicOf("t1"));
    expect(terms()).not.toContain("sundial");
    expect(terms()).toContain("meridian");
    store.deleteEntries([String(topicOf("t1"))]);
    expect(terms()).not.toContain("meridian");
    expect(topicOf("t2")).toBeNull();
    expect(topicOf("t3")).toBeNull();
    store.close();
    store = new BotHistoryStore(path);
    expect(topicOf("t2")).toBeNull();
    expect(store.findTurn(profile.id, "t2")?.turn.answer).toBe(follow.answer);
  });
});
