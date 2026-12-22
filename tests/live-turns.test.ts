import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotHistoryStore } from "../src/gui/main/bot-history";
import { LiveTurns } from "../src/gui/main/live-turns";
import type { BotMetadata, ConversationTurn } from "../src/gui/transcript";
import type { ChatMessage } from "../src/types";

const profile: BotMetadata = { id: "writer", title: "Writer", instructions: "", draft: "", updatedAt: 1, activities: [] };
const saved = (i: number) => [{ role: "user", content: `task ${i}` }, { role: "assistant", content: `answer ${i}` }];
const full = (i: number, result = `file ${i}`): ChatMessage[] => [
  { role: "user", content: `task ${i}` },
  { role: "assistant", content: "", tool_calls: [{ id: "call", type: "function", function: { name: "local_read", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "call", content: result },
  { role: "assistant", content: `answer ${i}` },
];

describe("live desktop turns", () => {
  let home: string;
  let store: BotHistoryStore;
  let turns: LiveTurns;
  const save = (i: number): void => {
    const turn: ConversationTurn = { turnId: `t${i}`, task: `task ${i}`, answer: `answer ${i}`, status: "complete", images: [], commands: [], changes: [] };
    store.save({ activeId: profile.id, sidebarCollapsed: false, bots: [{ profile, turns: [turn] }] });
  };
  const context = (folder?: string) => turns.context(store, profile.id, "continue", folder);
  const run = (i: number, folder?: string): void => {
    context(folder);
    save(i);
    turns.add(profile.id, `t${i}`, full(i));
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ya-live-turns-"));
    store = new BotHistoryStore(join(home, "bot-history.sqlite"));
    store.importLegacy(null);
    turns = new LiveTurns();
    save(0);
  });
  afterEach(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("follows saved text with the full turns of this run, each turn once", () => {
    expect(context()).toMatchObject({ history: saved(0), recentTurns: [] });
    run(1);
    run(2);
    expect(context()).toMatchObject({ history: saved(0), recentTurns: [...full(1), ...full(2)] });
    expect(turns.context(store, "other", "continue").recentTurns).toEqual([]);
  });

  it("keeps file revisions between turns", () => {
    run(1);
    context().revisions.set("a.txt", "revision");
    expect(context().revisions.get("a.txt")).toBe("revision");
  });

  it("falls back to saved text after a turn is deleted or saved elsewhere", () => {
    run(1);
    run(2);
    store.deleteEntries([store.entries()[1]!.id]);
    expect(context()).toMatchObject({ history: [...saved(0), ...saved(2)], recentTurns: [] });
    run(3);
    save(4);
    expect(context()).toMatchObject({ history: [0, 2, 3, 4].flatMap(saved), recentTurns: [] });
  });

  it("forgets folder contents when the folder grant changes, but not when the first one is added", () => {
    run(1);
    expect(context("first").recentTurns).toEqual(full(1));
    run(2, "first");
    expect(context("second")).toMatchObject({ history: [0, 1, 2].flatMap(saved), recentTurns: [] });
    run(3, "second");
    expect(context().recentTurns).toEqual([]);
  });

  it("hands out the changes of the last turn that changed files, once and only in the same folder", () => {
    run(1, "first");
    context("first").undoSteps.push({ path: "a.txt" });
    run(2, "first");
    expect(turns.lastChanges(profile.id, "second")).toBeUndefined();
    const changes = turns.lastChanges(profile.id, "first")!;
    expect(changes.steps).toEqual([{ path: "a.txt" }]);
    changes.done(["Removed: a.txt"]);
    expect(turns.lastChanges(profile.id, "first")).toBeUndefined();
    expect(JSON.stringify(context("first").recentTurns.at(-1))).toContain("Removed: a.txt");
    context("first").undoSteps.push({ path: "b.txt" });
    store.deleteEntries(store.entries().map(({ id }) => id));
    expect(context("first").recentTurns).toEqual([]);
    expect(turns.lastChanges(profile.id, "first")?.steps).toEqual([{ path: "b.txt" }]);
    context("second");
    expect(turns.lastChanges(profile.id, "second")).toBeUndefined();
  });

  it("drops the turns that a summary replaces, and the summary with any of them", () => {
    run(1);
    run(2);
    context();
    save(3);
    const summary: ChatMessage[] = [{ role: "user", content: "[Ya: summary of the earlier conversation, which was removed to keep the context small]\nNotes" }, ...full(3)];
    turns.add(profile.id, "t3", summary);
    run(4);
    expect(context()).toMatchObject({ history: saved(0), recentTurns: [...summary, ...full(4)] });
    store.deleteEntries([store.entries()[1]!.id]);
    expect(context()).toMatchObject({ history: [0, 2, 3, 4].flatMap(saved), recentTurns: [] });
  });
});
