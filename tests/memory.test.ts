import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelConfig } from "../src/config";
import type { ApprovalDecision } from "../src/local-tools";
import { loadMemory, MAX_MEMORY_CHARS, memoryPath, rememberHandler, saveMemory } from "../src/memory";
import { singleAgent, type AgentClient } from "../src/orchestrator";
import { tempHome, type TempHome } from "./helpers";

let home: TempHome;
beforeEach(() => { home = tempHome(); });
afterEach(() => home.cleanup());

const file = (): string => readFileSync(memoryPath(), "utf8");
const remember = async (note: string, decision: ApprovalDecision = true) =>
  JSON.parse(String(await rememberHandler(() => decision)({ note }))) as { status: string; reason?: string; note?: string };

describe("remember", () => {
  it("adds an approved note as one line and keeps what the user wrote", async () => {
    writeFileSync(memoryPath(), "# Mine\r\n- Use tabs");
    expect(await remember("  Run\n  npm test  ")).toEqual({ status: "success" });
    expect(file()).toBe("# Mine\n- Use tabs\n- Run npm test\n");
  });

  it("saves nothing without approval, and passes the user's words on", async () => {
    expect(await remember("A", false)).toMatchObject({ status: "denied" });
    const refused = await remember("A", { reply: "only in this repo" });
    expect(refused.status).toBe("denied");
    expect(refused.reason).toContain("only in this repo");
    expect(existsSync(memoryPath())).toBe(false);
  });

  it("asks for every note, but not for one that is already saved", async () => {
    const confirm = vi.fn((): ApprovalDecision => "task");
    const handler = rememberHandler(confirm);
    await handler({ note: "A" });
    await handler({ note: "B" });
    expect(await handler({ note: "A" })).toContain("already saved");
    expect(confirm.mock.calls).toEqual([["A"], ["B"]]);
    expect(file()).toBe("- A\n- B\n");
  });

  it("rejects empty and oversized notes, and a full memory", async () => {
    await expect(remember(" ")).rejects.toThrow("1 to 1000 characters");
    await expect(remember("x".repeat(1_001))).rejects.toThrow("1 to 1000 characters");
    const full = "x".repeat(MAX_MEMORY_CHARS - 3);
    writeFileSync(memoryPath(), full);
    await expect(remember("one more")).rejects.toThrow("Shorten");
    expect(file()).toBe(full);
  });

  it("does not save after the task was stopped", async () => {
    const stop = new AbortController();
    const handler = rememberHandler(() => { stop.abort(new Error("Stopped")); return true; });
    await expect(handler({ note: "A" }, stop.signal)).rejects.toThrow("Stopped");
    expect(existsSync(memoryPath())).toBe(false);
  });
});

describe("saving an edit", () => {
  it("keeps notes that were added since the text was read", async () => {
    saveMemory("- A\n", "");
    await remember("B");
    expect(saveMemory("- A, edited", "- A\n")).toBe("- A, edited\n- B\n");
    expect(file()).toBe("- A, edited\n- B\n");
  });

  it("does not replace another change", () => {
    saveMemory("- A\n", "");
    writeFileSync(memoryPath(), "- Changed elsewhere\n");
    expect(() => saveMemory("- Mine\n", "- A\n")).toThrow("changed elsewhere");
    expect(file()).toBe("- Changed elsewhere\n");
  });
});

describe("importing the earlier memory cards", () => {
  /** The tables that Octop Memory 1.0.4 and Ya's adapter wrote. */
  function database(cards: Array<{ id: string; text: string; kind: string; evidence: string; status: string }>, migrated = true): void {
    const db = new DatabaseSync(join(home.path, "memory.sqlite"));
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE ya_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE ya_candidates (id TEXT PRIMARY KEY, status TEXT, assertion TEXT NOT NULL, created_at TEXT, payload TEXT NOT NULL);`);
    const meta = db.prepare("INSERT INTO ya_meta VALUES (?, ?)");
    if (migrated) meta.run("ya.memory-json.v1", "done");
    meta.run("ya.cards.v1", JSON.stringify(cards.map(({ id, status }) => ({ id, status, version: 1 }))));
    for (const { id, text, kind, evidence } of [...cards].reverse()) {
      db.prepare("INSERT INTO ya_candidates VALUES (?, 'x', ?, '2026-01-01', ?)").run(id, text, JSON.stringify({ ya_kind: kind, ya_evidence: evidence }));
    }
    db.close();
  }
  const cards = [
    { id: "1", text: "回答用中文", kind: "preference", evidence: "feedback", status: "approved" },
    { id: "2", text: "Not reviewed", kind: "preference", evidence: "feedback", status: "candidate" },
    { id: "3", text: "The API limit\nis 60", kind: "knowledge", evidence: "https://example.com", status: "approved" },
    { id: "4", text: "Withdrawn", kind: "procedure", evidence: "feedback", status: "revoked" },
  ];
  const imported = "- 回答用中文\n- The API limit is 60 (https://example.com)\n";

  it("takes the approved cards from the database once, in order, and leaves it as it is", () => {
    database(cards);
    const before = readFileSync(join(home.path, "memory.sqlite"));
    expect(loadMemory()).toBe(imported);
    expect(file()).toBe(imported);
    expect(readFileSync(join(home.path, "memory.sqlite")).equals(before)).toBe(true);
    writeFileSync(memoryPath(), "");
    expect(loadMemory()).toBe("");
  });

  it("reads memory.json when the database never took it over", () => {
    writeFileSync(join(home.path, "memory.json"), `\uFEFF${JSON.stringify(cards)}`);
    database([], false);
    expect(loadMemory()).toBe(imported);
  });

  it("imports before the first note and does not try again when nothing was approved", async () => {
    writeFileSync(join(home.path, "memory.json"), JSON.stringify(cards));
    await remember("New");
    expect(file()).toBe(`${imported}- New\n`);
  });

  it("writes an empty file when nothing was approved", () => {
    database(cards.slice(1, 2));
    expect(loadMemory()).toBe("");
    expect(file()).toBe("");
  });

  it("reports unreadable cards without stopping tasks or writing a file", async () => {
    writeFileSync(join(home.path, "memory.json"), "{");
    expect(() => loadMemory()).toThrow(/could not import .*memory\.json.*memory\.md/u);
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      const complete = vi.fn(async () => ({ content: "ok", toolCalls: [], usage: {}, assistantMessage: { role: "assistant" as const, content: "ok" } }));
      const client = { completeStream: complete, runWithTools: complete } as unknown as AgentClient;
      expect((await singleAgent(client, "Hi", new ModelConfig())).content).toBe("ok");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not import"));
    } finally { warn.mockRestore(); }
    expect(existsSync(memoryPath())).toBe(false);
  });
});
