import { chmodSync, existsSync, fchownSync, fstatSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { writeSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { textRevision } from "../src/edits";
import { MAX_TEXT_BYTES, LocalWorkspace, type LocalAction, type LocalActivity } from "../src/local";
import { tempHome, type TempHome } from "./helpers";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, linkSync: vi.fn(actual.linkSync), rmSync: vi.fn(actual.rmSync), writeFileSync: vi.fn(actual.writeFileSync), fchownSync: vi.fn(actual.fchownSync), fstatSync: vi.fn(actual.fstatSync), renameSync: vi.fn(actual.renameSync) };
});

describe("reliable local edits", () => {
  let home: TempHome;
  let root: string;
  let workspace: LocalWorkspace;
  let actions: LocalAction[];
  const request = (path: string, old_text: string, new_text: string) => ({
    path, expected_revision: JSON.parse(workspace.read({ path })).revision as string, edits: [{ old_text, new_text }],
  });
  beforeEach(() => {
    home = tempHome();
    root = join(home.path, "workspace");
    mkdirSync(root);
    actions = [];
    workspace = new LocalWorkspace(root, (action) => { actions.push(action); return true; });
  });
  afterEach(() => home.cleanup());

  it.each([false, true])("keeps the destination intact when staging an unscoped CLI local_write runs out of space (existing: %s)", async (existing) => {
    const path = join(root, "note.txt");
    if (existing) writeFileSync(path, "original");
    const changes: unknown[] = [];
    const tracked = new LocalWorkspace(root, (action) => { actions.push(action); return true; }, undefined, { onFileChange: (change) => changes.push(change) });
    vi.mocked(writeFileSync).mockImplementationOnce((fd) => {
      if (typeof fd !== "number") throw new Error("Expected an open stage");
      writeSync(fd, "UP");
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    await expect(tracked.write({ path: "note.txt", content: "UPDATED!" })).rejects.toThrow("disk full");
    expect(readdirSync(root)).toEqual(existing ? ["note.txt"] : []);
    if (existing) expect(readFileSync(path, "utf8")).toBe("original");
    expect(changes).toEqual([]);
  });

  it("never overwrites a file created concurrently during unscoped CLI local_write staging", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const path = join(root, "race.txt");
    const changes: unknown[] = [];
    const tracked = new LocalWorkspace(root, () => true, undefined, { onFileChange: (change) => changes.push(change) });
    vi.mocked(linkSync).mockImplementationOnce((stage, destination) => {
      actual.writeFileSync(String(destination), "created-by-other-writer", "utf8");
      actual.linkSync(stage, destination);
    });
    await expect(tracked.write({ path: "race.txt", content: "staged-content" })).rejects.toThrow(/EEXIST/u);
    expect(readFileSync(path, "utf8")).toBe("created-by-other-writer");
    expect(readdirSync(root)).toEqual(["race.txt"]);
    expect(changes).toEqual([]);
  });

  it("preserves permissions and emits one change notification on successful unscoped CLI local_write", async () => {
    const path = join(root, "script.sh");
    writeFileSync(path, "#!/bin/sh\necho old\n");
    if (process.platform !== "win32") chmodSync(path, 0o750);
    const changes: unknown[] = [];
    const tracked = new LocalWorkspace(root, () => true, undefined, { onFileChange: (change) => changes.push(change) });
    const result = JSON.parse(await tracked.write({ path: "script.sh", content: "#!/bin/sh\necho new\n" }));
    expect(result).toMatchObject({ status: "ok", operation: "write" });
    expect(readFileSync(path, "utf8")).toBe("#!/bin/sh\necho new\n");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o750);
    expect(readdirSync(root)).toEqual(["script.sh"]);
    expect(changes).toHaveLength(1);
  });

  it("returns the written file's revision so local_edit can follow without another read", async () => {
    const written = JSON.parse(await workspace.write({ path: "new.txt", content: "alpha\nbeta\n" }));
    expect(written.revision).toBe(textRevision("alpha\nbeta\n"));
    const edited = JSON.parse(await workspace.edit({ path: "new.txt", expected_revision: written.revision, edits: [{ old_text: "beta", new_text: "gamma" }] }));
    expect(edited).toMatchObject({ status: "ok", operation: "edit" });
    expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("alpha\ngamma\n");
  });

  it("applies later file changes without asking after the user allows them for the task", async () => {
    const asked: LocalAction[] = [];
    const base = new LocalWorkspace(root, (action) => { asked.push(action); return "task"; });
    const tracked = base.withSignal(new AbortController().signal);
    const written = JSON.parse(await tracked.write({ path: "a.txt", content: "one\n" }));
    await tracked.edit({ path: "a.txt", expected_revision: written.revision, edits: [{ old_text: "one", new_text: "two" }] });
    await base.mkdir({ path: "sub" });
    await tracked.move({ source: "a.txt", destination: "sub/a.txt" });
    expect(asked.map((action) => action.operation)).toEqual(["write"]);
    expect(readFileSync(join(root, "sub", "a.txt"), "utf8")).toBe("two\n");
    const fresh = new LocalWorkspace(root, (action) => { asked.push(action); return false; });
    expect(JSON.parse(await fresh.write({ path: "b.txt", content: "x" }))).toMatchObject({ status: "denied" });
    expect(asked).toHaveLength(2);
  });

  it("leaves the directory untouched on declined approval or concurrent modification during approval", async () => {
    const path = join(root, "guarded.txt");
    writeFileSync(path, "before");
    const declined = new LocalWorkspace(root, () => false);
    const declinedResult = JSON.parse(await declined.write({ path: "guarded.txt", content: "after" }));
    expect(declinedResult).toMatchObject({ status: "denied" });
    expect(readFileSync(path, "utf8")).toBe("before");
    expect(readdirSync(root)).toEqual(["guarded.txt"]);

    const raced = new LocalWorkspace(root, () => {
      writeFileSync(path, "external-edit");
      return true;
    });
    raced.read({ path: "guarded.txt" });
    await expect(raced.write({ path: "guarded.txt", content: "after" })).rejects.toThrow(/changed during approval/u);
    expect(readFileSync(path, "utf8")).toBe("external-edit");
    expect(readdirSync(root)).toEqual(["guarded.txt"]);
  });

  it("does not let a subagent's read stand in for the main agent's", async () => {
    writeFileSync(join(root, "shared.txt"), "one");
    const subagent = workspace.readOnly();
    subagent.read({ path: "shared.txt" });
    await expect(workspace.edit({ path: "shared.txt", edits: [{ old_text: "one", new_text: "two" }] })).rejects.toThrow("local_read");
    expect(subagent.tools.map((tool) => tool.function.name)).toEqual(["local_list", "local_read", "local_search"]);
    expect(Object.keys(subagent.withSignal(new AbortController().signal).toolHandlers)).toEqual(["local_list", "local_read", "local_search"]);
    expect(JSON.parse(await subagent.write({ path: "new.txt", content: "x" })).status).toBe("denied");
  });

  it("rejects replacing a hard-linked file via unscoped CLI local_write", async () => {
    const path = join(root, "primary.txt");
    const alias = join(root, "alias.txt");
    writeFileSync(path, "shared");
    linkSync(path, alias);
    await expect(workspace.write({ path: "primary.txt", content: "updated" })).rejects.toThrow(/hard-linked/u);
    expect(readFileSync(path, "utf8")).toBe("shared");
    expect(readFileSync(alias, "utf8")).toBe("shared");
  });

  it("treats a successful link as committed when the first post-link stage unlink fails transiently", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const path = join(root, "created.txt");
    const changes: unknown[] = [];
    const activities: LocalActivity[] = [];
    const tracked = new LocalWorkspace(
      root,
      () => true,
      (activity) => activities.push(activity),
      { onFileChange: (change) => changes.push(change) },
    );
    let injected = false;
    vi.mocked(rmSync).mockImplementation((target, options) => {
      if (!injected && String(target).includes(".ya-edit-")) {
        injected = true;
        throw Object.assign(new Error("transient I/O error"), { code: "EIO" });
      }
      return actual.rmSync(target, options);
    });
    try {
      const result = JSON.parse(await tracked.write({ path: "created.txt", content: "committed text" }));
      expect(injected).toBe(true);
      expect(result).toEqual({ status: "ok", operation: "write", path: "created.txt", revision: textRevision("committed text") });
      expect(readFileSync(path, "utf8")).toBe("committed text");
      expect(readdirSync(root)).toEqual(["created.txt"]);
      expect(changes).toHaveLength(1);
      expect(activities).toEqual([{ operation: "write", paths: ["created.txt"], status: "success" }]);
      const auditEntries = readFileSync(join(home.path, "actions.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(auditEntries).toHaveLength(1);
      expect(auditEntries[0]).toMatchObject({ operation: "write", status: "success", paths: ["created.txt"] });
      expect(auditEntries.some((entry) => entry.status === "error")).toBe(false);
    } finally {
      vi.mocked(rmSync).mockImplementation(actual.rmSync);
    }
  });

  it("surfaces a separate cleanup warning when post-link stage removal fails persistently", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const path = join(root, "persisted.txt");
    const changes: unknown[] = [];
    const activities: LocalActivity[] = [];
    const tracked = new LocalWorkspace(
      root,
      () => true,
      (activity) => activities.push(activity),
      { onFileChange: (change) => changes.push(change) },
    );
    let stageAttempts = 0;
    vi.mocked(rmSync).mockImplementation((target, options) => {
      if (String(target).includes(".ya-edit-")) {
        stageAttempts += 1;
        throw Object.assign(new Error("persistent I/O error"), { code: "EIO" });
      }
      return actual.rmSync(target, options);
    });
    try {
      const result = JSON.parse(await tracked.write({ path: "persisted.txt", content: "saved content" }));
      expect(stageAttempts).toBe(2);
      expect(result).toMatchObject({ status: "ok", operation: "write", path: "persisted.txt" });
      expect(result.cleanup_warning).toMatch(/temporary staging file \.ya-edit-.*\.tmp could not be removed: persistent I\/O error/u);
      expect(readFileSync(path, "utf8")).toBe("saved content");
      expect(changes).toHaveLength(1);
      expect(activities).toEqual([{ operation: "write", paths: ["persisted.txt"], status: "success" }]);
      const auditEntries = readFileSync(join(home.path, "actions.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(auditEntries).toHaveLength(1);
      expect(auditEntries[0]).toMatchObject({
        operation: "write",
        status: "success",
        paths: ["persisted.txt"],
        cleanupWarning: result.cleanup_warning,
      });
      expect(auditEntries.some((entry) => entry.status === "error")).toBe(false);
    } finally {
      vi.mocked(rmSync).mockImplementation(actual.rmSync);
    }
  });

  it("applies a disjoint batch against the original bytes and returns a new revision", async () => {
    const path = join(root, "code.ts");
    const original = '\ufeffconst first = "你好";\r\nconst second = 2;\r\n// keep 🙂';
    writeFileSync(path, original);
    const args = request("code.ts", '"你好"', '"hello"');
    args.edits.push({ old_text: "second = 2", new_text: "second = 3" });
    const result = JSON.parse(await workspace.toolHandlers.local_edit!(args));
    const expected = original.replace('"你好"', '"hello"').replace("second = 2", "second = 3");
    expect(readFileSync(path)).toEqual(Buffer.from(expected));
    expect(result).toMatchObject({ status: "ok", operation: "edit", path: "code.ts", applied_edits: 2 });
    expect(result.revision).toBe(JSON.parse(workspace.read({ path: "code.ts" })).revision);
    expect(result.revision).not.toBe(args.expected_revision);
    expect(actions[0]).toMatchObject({ operation: "edit" });
    expect(actions[0]?.diff).toContain('-const second = 2;');
    expect(actions[0]?.diff).toContain('+const second = 3;');
    expect(readdirSync(root)).toEqual(["code.ts"]);
  });

  it("supports insertion using context, deletion and replacement text matching another original range", async () => {
    writeFileSync(join(root, "code.txt"), "alpha\nbeta\ngamma\n");
    const args = request("code.txt", "alpha\n", "beta\ninserted\n");
    args.edits.push({ old_text: "beta\n", new_text: "" });
    await workspace.edit(args);
    expect(readFileSync(join(root, "code.txt"), "utf8")).toBe("beta\ninserted\ngamma\n");
  });

  it.each([
    [{ old_text: "absent", new_text: "x" }],
    [{ old_text: "repeat", new_text: "x" }],
    [{ old_text: "unique", new_text: "x" }, { old_text: "nique", new_text: "y" }],
    [{ old_text: "unique", new_text: "x" }, { old_text: "absent", new_text: "y" }],
    [{ old_text: "", new_text: "x" }],
    [{ old_text: "unique", new_text: "unique" }],
    [{ old_text: "unique", new_text: "\0" }],
    [{ old_text: "unique", new_text: "\ud800" }],
    [{ old_text: "unique" }],
    [null],
  ])("rejects invalid or ambiguous batches without approval or partial changes: %j", async (...edits) => {
    const original = "unique repeat repeat";
    writeFileSync(join(root, "code.txt"), original);
    const args = { ...request("code.txt", "unique", "x"), edits };
    await expect(workspace.edit(args)).rejects.toThrow();
    expect(actions).toEqual([]);
    expect(readFileSync(join(root, "code.txt"), "utf8")).toBe(original);
    expect(readdirSync(root)).toEqual(["code.txt"]);
  });

  it("replaces every occurrence with replace_all, together with other edits", async () => {
    writeFileSync(join(root, "code.txt"), "old one\r\nold two\r\nlast");
    const edits = [{ old_text: "old", new_text: "new", replace_all: true }, { old_text: "last", new_text: "end" }];
    expect(JSON.parse(await workspace.edit({ ...request("code.txt", "", ""), edits }))).toMatchObject({ status: "ok", applied_edits: 3 });
    expect(readFileSync(join(root, "code.txt"), "utf8")).toBe("new one\r\nnew two\r\nend");
    await expect(workspace.edit({ ...request("code.txt", "", ""), edits: [{ old_text: "new", new_text: "x", replace_all: "yes" }] })).rejects.toThrow("true or false");
    await expect(workspace.edit({ ...request("code.txt", "", ""), edits: [{ old_text: "new", new_text: "x", replace_all: true }, { old_text: "new one", new_text: "y" }] })).rejects.toThrow("overlap");
  });

  it("rejects even overlapping occurrences of the same search text", async () => {
    writeFileSync(join(root, "code.txt"), "aaa");
    await expect(workspace.edit(request("code.txt", "aa", "b"))).rejects.toThrow("more than once");
  });

  it("rejects a match that would split an emoji's surrogate pair", async () => {
    writeFileSync(join(root, "code.txt"), "keep 🙂 intact");
    await expect(workspace.edit(request("code.txt", "\ud83d", "x"))).rejects.toThrow("valid UTF-8");
    expect(readFileSync(join(root, "code.txt"), "utf8")).toBe("keep 🙂 intact");
  });

  it.each([[], Array.from({ length: 101 }, () => ({ old_text: "old", new_text: "new" }))])("bounds the number of replacements", async (edits) => {
    writeFileSync(join(root, "code.txt"), "old");
    await expect(workspace.edit({ ...request("code.txt", "old", "new"), edits })).rejects.toThrow("1–100");
    expect(actions).toEqual([]);
  });

  it("rejects stale or missing revisions before approval", async () => {
    const path = join(root, "code.txt");
    writeFileSync(path, "old");
    const args = request("code.txt", "old", "new");
    writeFileSync(path, "old plus manual changes");
    await expect(workspace.edit(args)).rejects.toThrow("revision changed");
    await expect(workspace.edit({ ...args, expected_revision: undefined })).rejects.toThrow("revision changed");
    writeFileSync(join(root, "unread.txt"), "old");
    await expect(workspace.edit({ path: "unread.txt", edits: args.edits })).rejects.toThrow("local_read");
    expect(actions).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("old plus manual changes");
  });

  it("edits files it read, wrote or edited without a revision from the model", async () => {
    writeFileSync(join(root, "read.txt"), "one");
    workspace.read({ path: "read.txt" });
    await workspace.write({ path: "written.txt", content: "one" });
    for (const path of ["read.txt", "written.txt"]) {
      await workspace.edit({ path, edits: [{ old_text: "one", new_text: "two" }] });
      await workspace.withSignal(new AbortController().signal).edit({ path, edits: [{ old_text: "two", new_text: "three" }] });
      expect(readFileSync(join(root, path), "utf8")).toBe("three");
    }
  });

  it("reads LF edits as CRLF only in a file that uses CRLF throughout", async () => {
    const edit = async (content: string, old_text: string, new_text: string): Promise<string> => {
      writeFileSync(join(root, "code.txt"), content);
      await workspace.edit(request("code.txt", old_text, new_text));
      return readFileSync(join(root, "code.txt"), "utf8");
    };
    expect(await edit("a\r\nb\r\nc\r\n", "a\nb", "a\nx\nb")).toBe("a\r\nx\r\nb\r\nc\r\n");
    expect(await edit("a\r\nb\r\n", "b", "b\nc")).toBe("a\r\nb\r\nc\r\n");
    expect(await edit("a\r\nb\r\n", "a\r\nb", "a\nb")).toBe("a\nb\r\n");
    await expect(edit("a\r\nb\nc\n", "a\nb", "x")).rejects.toThrow("no exact match");
  });

  it("refuses read-only files instead of bypassing their write protection", async () => {
    const path = join(root, "locked.txt");
    writeFileSync(path, "old");
    chmodSync(path, 0o444);
    try {
      await expect(workspace.edit(request("locked.txt", "old", "new"))).rejects.toThrow("Read-only files cannot be edited");
      await expect(workspace.write({ path: "locked.txt", content: "new" })).rejects.toThrow("Read-only files cannot be written");
      expect(actions).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe("old");
      expect(readdirSync(root)).toEqual(["locked.txt"]);
    } finally {
      chmodSync(path, 0o666);
    }
  });

  it("refuses an edit whose ownership it cannot restore", async () => {
    const path = join(root, "code.txt");
    writeFileSync(path, "old");
    const args = request("code.txt", "old", "new");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(fstatSync).mockImplementation(((fd, options) => {
      const stat = fs.fstatSync(fd, options);
      if (readdirSync(root).some((name) => name.startsWith(".ya-edit-"))) Object.assign(stat, { uid: (stat.uid as unknown as bigint) + 1n });
      return stat;
    }) as typeof fstatSync);
    vi.mocked(fchownSync).mockImplementationOnce(() => { throw new Error("EPERM: operation not permitted"); });
    try {
      await expect(workspace.edit(args)).rejects.toThrow("Cannot preserve the owner");
    } finally { vi.mocked(fstatSync).mockImplementation(fs.fstatSync); }
    expect(readFileSync(path, "utf8")).toBe("old");
    expect(readdirSync(root)).toEqual(["code.txt"]);
  });

  it("publishes a new inode, so hard links keep the previous content", async () => {
    const path = join(root, "code.txt");
    const linked = join(root, "linked.txt");
    writeFileSync(path, "old");
    linkSync(path, linked);
    expect(statSync(path).nlink).toBe(2);
    await workspace.edit(request("code.txt", "old", "new"));
    expect(readFileSync(path, "utf8")).toBe("new");
    expect(readFileSync(linked, "utf8")).toBe("old");
    expect(statSync(path).nlink).toBe(1);
  });

  it.each(["change", "replace", "delete"])("rejects a file %s during approval", async (operation) => {
    const path = join(root, "code.txt");
    writeFileSync(path, "old");
    const args = request("code.txt", "old", "new");
    workspace.confirm = () => {
      if (operation === "change") writeFileSync(path, "manual");
      if (operation === "replace") { renameSync(path, join(root, "backup.txt")); writeFileSync(path, "old"); }
      if (operation === "delete") unlinkSync(path);
      return true;
    };
    await expect(workspace.edit(args)).rejects.toThrow();
    if (operation !== "delete") expect(readFileSync(path, "utf8")).toBe(operation === "change" ? "manual" : "old");
    else expect(existsSync(path)).toBe(false);
    expect(readdirSync(root).some((name) => name.startsWith(".ya-edit-"))).toBe(false);
  });

  it("rejects a parent redirected outside the workspace during approval", async () => {
    const sub = join(root, "sub");
    const outside = join(home.path, "outside");
    mkdirSync(sub); mkdirSync(outside);
    writeFileSync(join(sub, "code.txt"), "old");
    writeFileSync(join(outside, "code.txt"), "outside");
    const args = request("sub/code.txt", "old", "new");
    workspace.confirm = () => {
      renameSync(sub, join(root, "backup"));
      symlinkSync(outside, sub, process.platform === "win32" ? "junction" : "dir");
      return true;
    };
    await expect(workspace.edit(args)).rejects.toThrow("inside");
    expect(readFileSync(join(outside, "code.txt"), "utf8")).toBe("outside");
    expect(readFileSync(join(root, "backup", "code.txt"), "utf8")).toBe("old");
  });

  it("handles concurrent approvals without overwriting an earlier edit", async () => {
    writeFileSync(join(root, "code.txt"), "old");
    const args = request("code.txt", "old", "first");
    const approvals: Array<(value: boolean) => void> = [];
    workspace.confirm = () => new Promise<boolean>((resolve) => approvals.push(resolve));
    const first = workspace.edit(args);
    const second = workspace.edit({ ...args, edits: [{ old_text: "old", new_text: "second" }] });
    approvals[0]!(true);
    await first;
    const rejected = expect(second).rejects.toThrow("changed during approval");
    approvals[1]!(true);
    await rejected;
    expect(readFileSync(join(root, "code.txt"), "utf8")).toBe("first");
  });

  it("does not write on denial or cancellation, even after late approval", async () => {
    writeFileSync(join(root, "code.txt"), "old");
    const args = request("code.txt", "old", "new");
    workspace.confirm = () => false;
    expect(JSON.parse(await workspace.edit(args)).status).toBe("denied");
    const controller = new AbortController();
    let approve!: (value: boolean) => void;
    const cancelled = new LocalWorkspace(root, () => new Promise<boolean>((resolve) => { approve = resolve; }), undefined, { signal: controller.signal });
    const task = cancelled.edit(args);
    controller.abort(new Error("Stop"));
    await expect(task).rejects.toThrow("Stop");
    approve(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(readFileSync(join(root, "code.txt"), "utf8")).toBe("old");
    expect(readdirSync(root)).toEqual(["code.txt"]);
  });

  it("blocks sensitive, binary, oversized, missing and outside files", async () => {
    writeFileSync(join(root, ".env"), "old");
    writeFileSync(join(root, "binary"), Buffer.from([0, 1]));
    writeFileSync(join(root, "large"), "x".repeat(MAX_TEXT_BYTES + 1));
    writeFileSync(join(root, "invalid"), Buffer.from([0xff]));
    for (const path of [".env", "binary", "large", "invalid", "missing", "..", "../outside"]) {
      await expect(workspace.edit({ path, expected_revision: "0".repeat(64), edits: [{ old_text: "old", new_text: "new" }] })).rejects.toThrow();
    }
    expect(actions).toEqual([]);
  });

  it("rejects oversized results without touching the original", async () => {
    writeFileSync(join(root, "code.txt"), "old");
    await expect(workspace.edit(request("code.txt", "old", "x".repeat(MAX_TEXT_BYTES + 1)))).rejects.toThrow("1 MiB");
    expect(actions).toEqual([]);
    expect(readFileSync(join(root, "code.txt"), "utf8")).toBe("old");
  });

  it("keeps the original intact and cleans staging files if publishing fails", async () => {
    writeFileSync(join(root, "code.txt"), "old");
    const args = request("code.txt", "old", "new");
    vi.mocked(renameSync).mockImplementationOnce(() => { throw new Error("Simulated rename failure"); });
    await expect(workspace.edit(args)).rejects.toThrow("Simulated rename failure");
    expect(readFileSync(join(root, "code.txt"), "utf8")).toBe("old");
    expect(readdirSync(root)).toEqual(["code.txt"]);
  });

  it.skipIf(process.platform === "win32")("preserves executable permissions", async () => {
    const path = join(root, "code.sh");
    writeFileSync(path, "echo old\n");
    chmodSync(path, 0o755);
    await workspace.edit(request("code.sh", "old", "new"));
    expect(statSync(path).mode & 0o777).toBe(0o755);
  });

  it("logs edit metadata without source or replacement contents", async () => {
    writeFileSync(join(root, "code.txt"), "private original text");
    const observed: LocalActivity[] = [];
    const instrumented = new LocalWorkspace(root, () => true, (event) => observed.push(event));
    await instrumented.edit(request("code.txt", "private original text", "private replacement text"));
    const audit = readFileSync(join(home.path, "actions.jsonl"), "utf8");
    expect(audit).toContain('"operation":"edit"');
    expect(audit).toContain('"replacements":1');
    expect(audit).not.toContain("private original text");
    expect(audit).not.toContain("private replacement text");
    expect(observed).toEqual([{ operation: "edit", paths: ["code.txt"], status: "success" }]);
  });
});
