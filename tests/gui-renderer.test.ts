import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createTwoFilesPatch } from "diff";
import { describe, expect, it } from "vitest";
import { createFileChange } from "../src/file-diff";
import { formatActivityAuditWarning, renderActivities } from "../src/gui/renderer/approvals";
import { diffDisplayLines, fileChangeText, patchHunks } from "../src/gui/renderer/diff-view";
import { interpolate, translate } from "../src/gui/renderer/i18n";
import { createRendererStore } from "../src/gui/renderer/state";
import { savedActivities, validSavedCommand, validSavedFileChange } from "../src/gui/transcript";
import { rankSettingsSearch, settingsSearchCatalog } from "../src/gui/renderer/settings-search";

describe("GUI renderer modules", () => {
  it("translates and interpolates localized copy", () => {
    expect(translate("en", "settingsTabGeneral")).toBe("General");
    expect(translate("zh-CN", "settingsTabGeneral")).toBe("常规");
    expect(interpolate(translate("en", "changesSummary"), { files: 2, changes: 5 })).toBe("2 files · 5 changes");
  });

  it("validates persisted commands, file changes, and activities", () => {
    const change = createFileChange("notes.txt", "before\n", "after\n", "edit");
    expect(validSavedFileChange(change)).toBe(true);
    expect(validSavedFileChange({ ...change, additions: -1 })).toBe(false);

    expect(validSavedCommand({ id: "1", command: "npm test", cwd: ".", stdout: "", stderr: "" })).toBe(true);
    expect(validSavedCommand({ id: "1", command: "npm test", cwd: ".", stdout: "", stderr: "", result: { status: "bogus" } })).toBe(false);

    expect(savedActivities([
      { operation: "read", paths: ["a.txt"], status: "success" },
      { operation: "write", paths: ["b.txt"], status: "success", auditWarning: "warn", auditError: "disk full" },
      { operation: "write", paths: ["c.txt"], status: "success", auditWarning: 123 },
      { bad: true },
    ])).toEqual([
      { operation: "read", paths: ["a.txt"], status: "success" },
      { operation: "write", paths: ["b.txt"], status: "success", auditWarning: "warn", auditError: "disk full" },
    ]);
  });

  it("renders localized audit warnings exactly once in desktop Activity for committed and declined actions", () => {
    expect(formatActivityAuditWarning({
      operation: "write",
      paths: ["a.txt"],
      status: "success",
      auditWarning: "The write change was already applied on disk, but recording it to the audit log failed (disk full).",
      auditError: "disk\x1b[31m full\nnow",
    }, "en")).toBe("Audit log could not be saved (action completed): disk full now");
    expect(formatActivityAuditWarning({
      operation: "write",
      paths: ["a.txt"],
      status: "denied",
      auditWarning: "Audit log write failed (permission denied) while recording the declined write action.",
      auditError: "permission denied",
    }, "zh-CN")).toBe("未能保存审计日志（操作已拒绝）：permission denied");
    expect(formatActivityAuditWarning({ operation: "read", paths: ["a.txt"], status: "success" }, "en")).toBeUndefined();

    type FakeEl = {
      tag: string;
      className: string;
      textContent: string;
      children: Array<FakeEl | string>;
      append: (...nodes: Array<FakeEl | string>) => void;
      replaceChildren: (...nodes: Array<FakeEl | string>) => void;
    };
    const makeEl = (tag: string): FakeEl => {
      const node: FakeEl = {
        tag,
        className: "",
        textContent: "",
        children: [],
        append(...nodes) { this.children.push(...nodes); },
        replaceChildren(...nodes) { this.children = [...nodes]; },
      };
      return node;
    };
    const list = makeEl("div");
    const previousDocument = globalThis.document;
    globalThis.document = {
      createElement: (tag: string) => makeEl(tag),
      getElementById: (id: string) => (id === "activity-list" ? list : null),
    } as unknown as Document;
    try {
      const store = createRendererStore();
      store.state = { language: "en" } as typeof store.state;
      store.activities = [
        { operation: "write", paths: ["saved.txt"], status: "success", auditWarning: "write warning", auditError: "disk full" },
        { operation: "write", paths: ["declined.txt"], status: "denied", auditWarning: "denied warning", auditError: "read-only fs" },
        { operation: "read", paths: ["ok.txt"], status: "success" },
      ];
      renderActivities(store);
      expect(list.children).toHaveLength(3);
      const rows = list.children as FakeEl[];
      const warningsFor = (row: FakeEl) => row.children.filter(
        (child): child is FakeEl => typeof child !== "string" && child.className === "activity-warning",
      );
      expect(warningsFor(rows[0]!)).toHaveLength(1);
      expect(warningsFor(rows[0]!)[0]!.children).toEqual(["Audit log could not be saved (action completed): disk full"]);
      expect(warningsFor(rows[1]!)).toHaveLength(1);
      expect(warningsFor(rows[1]!)[0]!.children).toEqual(["Audit log could not be saved (action declined): read-only fs"]);
      expect(warningsFor(rows[2]!)).toHaveLength(0);

      store.state = { language: "zh-CN" } as typeof store.state;
      renderActivities(store);
      const zhRows = list.children as FakeEl[];
      expect(warningsFor(zhRows[0]!)[0]!.children).toEqual(["未能保存审计日志（操作已完成）：disk full"]);
      expect(warningsFor(zhRows[1]!)[0]!.children).toEqual(["未能保存审计日志（操作已拒绝）：read-only fs"]);
    } finally {
      globalThis.document = previousDocument;
    }
  });

  it("formats diff lines and clipboard text cleanly", () => {
    const change = createFileChange("src/a.ts", "one\n", "one\ntwo\n", "edit");
    const rows = diffDisplayLines(change, "en");
    expect(rows[0]).toEqual({ kind: "hunk", text: "@@ -1,1 +1,2 @@" });
    expect(rows.at(-1)).toMatchObject({ kind: "addition", newLine: 2, text: "two" });
    expect(fileChangeText(change, "en")).toContain("--- src/a.ts\n+++ src/a.ts");
  });

  it("reads the hunks of a proposed change from its patch", () => {
    const patch = createTwoFilesPatch("a.sql", "a.sql", "-- old\nkeep\nlast", "++ new\nkeep\nlast", "", "", { context: 3 });
    const { hunks, truncated } = patchHunks(patch);
    expect(truncated).toBe(false);
    // Changed lines that look like file headers stay content.
    expect(hunks).toEqual([{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3,
      lines: ["--- old", "+++ new", " keep", " last", "\\ No newline at end of file"] }]);
    expect(patchHunks("@@ -1 +1,2 @@\n a\n+b\n... diff truncated ...\n")).toEqual({ truncated: true,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [" a", "+b"] }] });
    expect(patchHunks('{ "query": "- not a patch" }')).toEqual({ hunks: [], truncated: false });
  });

  it("hides carriage returns only in a file that uses CRLF throughout", () => {
    const text = (before: string, after: string): string[] =>
      diffDisplayLines(patchHunks(createTwoFilesPatch("a", "a", before, after))).slice(1).map((line) => line.text);
    expect(text("a\r\nb\r\n", "a\r\nc\r\n")).toEqual(["a", "b", "c"]);
    expect(text("a\r\n", "a\n")).toEqual(["a\r", "a"]);
  });

  it("ranks settings search queries across English and Chinese labels", () => {
    const catalog = settingsSearchCatalog("zh-CN", "darwin");
    const matches = rankSettingsSearch("流式", catalog);
    expect(matches[0]?.id).toBe("setting.stream");
    expect(catalog.some((item) => item.id === "setting.keychain")).toBe(true);
    expect(settingsSearchCatalog("en", "linux").some((item) => item.id === "setting.keychain")).toBe(false);
  });

  it("keeps production build clean of smoke-test code and bundles renderer.js", () => {
    const mainJs = resolve("dist/typescript/gui/main.js");
    const rendererJs = resolve("dist/typescript/gui/renderer.js");
    const markdownJs = resolve("dist/typescript/gui/markdown.js");
    expect(existsSync(mainJs)).toBe(true);
    expect(existsSync(rendererJs)).toBe(true);
    expect(existsSync(markdownJs)).toBe(false);
    const mainSource = readFileSync(mainJs, "utf8");
    expect(mainSource).not.toContain("verifyRenderer");
    expect(mainSource).not.toContain("--smoke-test");
  });
});
