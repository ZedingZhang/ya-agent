import {
  basename,
  dirname,
  join,
} from "node:path";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_FILE_DIFF_CHARS } from "../src/file-diff";
import { textRevision } from "../src/edits";
import {
  MAX_AUDIT_ARCHIVES,
  MAX_DIFF_LINES,
  MAX_SEARCH_RESULTS,
  MAX_TEXT_BYTES,
  LocalWorkspace,
  appendAuditRecord,
  auditHistoryEntries,
  auditLogFiles,
  auditLogTotalBytes,
  clearAuditLogs,
  deleteAuditHistory,
  setAuditLogMaxBytesForTesting,
  type LocalAction,
  type LocalActivity,
} from "../src/local";
import { tempHome, type TempHome } from "./helpers";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, linkSync: vi.fn(actual.linkSync), readdirSync: vi.fn(actual.readdirSync), readFileSync: vi.fn(actual.readFileSync), writeFileSync: vi.fn(actual.writeFileSync) };
});

describe("local workspace", () => {
  let home: TempHome;
  let root: string;
  let actions: LocalAction[];
  let workspace: LocalWorkspace;

  beforeEach(() => {
    home = tempHome();
    root = join(home.path, "workspace");
    mkdirSync(root);
    actions = [];
    workspace = new LocalWorkspace(root, (action) => {
      actions.push(action);
      return true;
    });
  });

  afterEach(() => {
    setAuditLogMaxBytesForTesting(1024 * 1024);
    home.cleanup();
  });

  it("reads a file in line windows while keeping the whole-file revision", () => {
    const content = Array.from({ length: 2_500 }, (_, index) => `line ${index + 1}\r\n`).join("");
    writeFileSync(join(root, "long.txt"), content, "utf8");
    const whole = JSON.parse(workspace.read({ path: "long.txt", offset: 1, limit: 2_000 })) as Record<string, unknown>;
    expect(whole).toMatchObject({ startLine: 1, endLine: 2_000, totalLines: 2_500, truncated: true });
    expect(String(whole.content).split("\r\n")[1999]).toBe("line 2000");
    const rest = JSON.parse(workspace.read({ path: "long.txt", offset: 2_001 })) as Record<string, unknown>;
    expect(rest).toMatchObject({ startLine: 2_001, endLine: 2_500, totalLines: 2_500, truncated: false, revision: whole.revision });
    expect(String(whole.content) + String(rest.content)).toBe(content);
    expect(() => workspace.read({ path: "long.txt", limit: 2_001 })).toThrow(/limit must be an integer/u);
    expect(() => workspace.read({ path: "long.txt", offset: 0 })).toThrow(/offset must be an integer/u);
    writeFileSync(join(root, "wide.txt"), "x".repeat(300 * 1024), "utf8");
    const wide = JSON.parse(workspace.read({ path: "wide.txt" })) as Record<string, unknown>;
    expect(wide).toMatchObject({ startLine: 1, endLine: 1, totalLines: 1, truncated: true });
    expect(String(wide.content)).toHaveLength(256 * 1024);
  });

  it("lists, reads, and searches file names and text", () => {
    writeFileSync(join(root, "notes.txt"), "Hello Ya\nFind this line\n", "utf8");
    const listing = JSON.parse(workspace.list({})) as { entries: Array<{ path: string }> };
    expect(listing.entries[0]!.path).toBe("notes.txt");
    expect((JSON.parse(workspace.read({ path: "notes.txt" })) as { content: string }).content).toBe("Hello Ya\nFind this line\n");
    const textResults = (JSON.parse(workspace.search({ query: "find" })) as { results: Array<Record<string, unknown>> }).results;
    expect(textResults[0]).toMatchObject({ match: "text", line: 2 });
    const nameResults = (JSON.parse(workspace.search({ query: "notes" })) as { results: Array<Record<string, unknown>> }).results;
    expect(nameResults[0]).toMatchObject({ match: "filename" });
  });

  it.each(["text", "filename"])("stops traversal immediately when a %s match reaches the limit", (kind) => {
    const first = join(workspace.root, "a-first.txt");
    const lineCount = MAX_SEARCH_RESULTS - (kind === "filename" ? 1 : 0);
    writeFileSync(first, "needle\n".repeat(lineCount));
    if (kind === "filename") writeFileSync(join(workspace.root, "b-needle.txt"), "not read");
    const later = join(workspace.root, "z-later");
    mkdirSync(later);
    writeFileSync(join(later, "later.txt"), "needle");
    vi.mocked(readdirSync).mockClear();
    vi.mocked(readFileSync).mockClear();
    const result = JSON.parse(workspace.search({ query: "needle" }));
    expect(result.results).toHaveLength(MAX_SEARCH_RESULTS);
    expect(result.limited).toBe(true);
    expect(result.results.at(-1).match).toBe(kind);
    expect(vi.mocked(readdirSync).mock.calls.map(([path]) => String(path))).toEqual([workspace.root]);
    expect(vi.mocked(readFileSync).mock.calls.map(([path]) => String(path))).toEqual([first]);
  });

  it.each([1, MAX_SEARCH_RESULTS])("discards %i matches if access expires during a search", (count) => {
    const first = join(workspace.root, "a.txt");
    writeFileSync(first, "needle\n".repeat(count));
    writeFileSync(join(root, "z.txt"), "needle");
    const reads = vi.mocked(readFileSync);
    reads.mockClear();
    const activity = vi.fn();
    const scoped = new LocalWorkspace(root, () => false, activity, {
      assertAccess: () => {
        if (reads.mock.calls.some(([path]) => path === first)) throw new Error("Folder access has changed.");
      },
    });
    expect(() => scoped.search({ query: "needle" })).toThrow("Folder access has changed");
    expect(reads.mock.calls.map(([path]) => path)).toEqual([first]);
    expect(activity).not.toHaveBeenCalled();
  });

  it("preserves depth-first search ordering below the limit", () => {
    mkdirSync(join(root, "a"));
    writeFileSync(join(root, "a", "one.txt"), "context\nneedle");
    writeFileSync(join(root, "b-needle.txt"), "needle");
    writeFileSync(join(root, "c.txt"), "needle");
    const result = JSON.parse(workspace.search({ query: "needle" }));
    expect(result.limited).toBe(false);
    expect(result.results.map(({ path, match, line }: { path: string; match: string; line?: number }) => ({ path, match, line })))
      .toEqual([
        { path: join("a", "one.txt"), match: "text", line: 2 },
        { path: "b-needle.txt", match: "filename", line: undefined },
        { path: "b-needle.txt", match: "text", line: 1 },
        { path: "c.txt", match: "text", line: 1 },
      ]);
  });

  it.each(["needle", "target"])("skips dependency and build directories for query %s at every depth", (query) => {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "target.txt"), "needle");
    for (const parent of [root, join(root, "src")]) {
      for (const name of ["node_modules", "dist", ".next"]) {
        mkdirSync(join(parent, name));
        writeFileSync(join(parent, name, "target.txt"), "needle");
      }
    }
    vi.mocked(readdirSync).mockClear();
    vi.mocked(readFileSync).mockClear();
    const result = JSON.parse(workspace.search({ query }));
    expect(result.results).toHaveLength(1);
    expect(result.results[0].path).toBe(join("src", "target.txt"));
    expect(result.limited).toBe(false);
    expect(vi.mocked(readdirSync).mock.calls.map(([path]) => String(path)))
      .toEqual([workspace.root, join(workspace.root, "src")]);
    expect(vi.mocked(readFileSync).mock.calls.map(([path]) => String(path)))
      .toEqual([join(workspace.root, "src", "target.txt")]);
  });

  it.each(["node_modules", "dist", ".next"])("searches an explicitly selected %s root", (path) => {
    mkdirSync(join(root, path));
    writeFileSync(join(root, path, "target.txt"), "needle");
    mkdirSync(join(root, path, "node_modules"));
    writeFileSync(join(root, path, "node_modules", "nested.txt"), "needle");
    const result = JSON.parse(workspace.search({ query: "needle", path }));
    expect(result).toMatchObject({ limited: false, results: [{ path: join(path, "target.txt"), match: "text", line: 1 }] });
  });

  it("keeps similarly named directories and ordinary files searchable", () => {
    mkdirSync(join(root, "src"));
    for (const name of ["node_modules", "dist", ".next"]) writeFileSync(join(root, "src", name), "needle");
    for (const name of ["node_modules-copy", "dist-src", ".next-source"]) {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, "target.txt"), "needle");
    }
    const result = JSON.parse(workspace.search({ query: "needle" }));
    expect(result.results.map(({ path }: { path: string }) => path).sort()).toEqual([
      join("src", "node_modules"), join("src", "dist"), join("src", ".next"),
      join("node_modules-copy", "target.txt"), join("dist-src", "target.txt"), join(".next-source", "target.txt"),
    ].sort());
    expect(result.limited).toBe(false);
  });

  it("keeps sensitive, binary, invalid and oversized files out of text search", () => {
    writeFileSync(join(root, ".env"), "needle");
    writeFileSync(join(root, "binary.bin"), Buffer.from("needle\0"));
    writeFileSync(join(root, "invalid.txt"), Buffer.from([0xff]));
    writeFileSync(join(root, "large.txt"), "needle".padEnd(MAX_TEXT_BYTES + 1, "x"));
    writeFileSync(join(root, "ordinary.txt"), "needle");
    const result = JSON.parse(workspace.search({ query: "needle" }));
    expect(result).toMatchObject({ limited: false, results: [{ path: "ordinary.txt", match: "text", line: 1 }] });
  });

  it("preserves UTF-8 BOM bytes when reading and writing back a file", async () => {
    const path = join(root, "script.ps1");
    const content = '\ufeffWrite-Output "你好"\n';
    const original = Buffer.from(content, "utf8");
    writeFileSync(path, original);
    const result = JSON.parse(workspace.read({ path: "script.ps1" })) as { content: string };
    expect(result.content).toBe(content);
    await workspace.write({ path: "script.ps1", content: result.content });
    expect(readFileSync(path)).toEqual(original);
  });

  it("includes the original BOM in approval diffs when it is explicitly removed", async () => {
    writeFileSync(join(root, "script.ps1"), '\ufeffWrite-Output "你好"\n', "utf8");
    await workspace.write({ path: "script.ps1", content: 'Write-Output "你好"\n' });
    expect(actions.at(-1)?.diff).toContain('-\ufeffWrite-Output "你好"');
    expect(actions.at(-1)?.diff).toContain('+Write-Output "你好"');
  });

  it("reports activity metadata without file contents", () => {
    writeFileSync(join(root, "notes.txt"), "very private local text", "utf8");
    const observed: LocalActivity[] = [];
    const observedWorkspace = new LocalWorkspace(root, () => true, (activity) => observed.push(activity));
    observedWorkspace.list({});
    observedWorkspace.read({ path: "notes.txt" });
    observedWorkspace.search({ query: "private" });
    expect(observed).toEqual([
      { operation: "list", paths: ["."], status: "success" },
      { operation: "read", paths: ["notes.txt"], status: "success" },
      { operation: "search", paths: ["."], status: "success" },
    ]);
    expect(JSON.stringify(observed)).not.toContain("very private local text");
  });

  it.skipIf(process.platform === "win32")("blocks escapes, symlinks, binary, large, and sensitive reads", () => {
    const outside = join(home.path, "outside.txt");
    writeFileSync(outside, "outside", "utf8");
    symlinkSync(outside, join(root, "link"));
    writeFileSync(join(root, "binary.bin"), Buffer.from([0x61, 0x00, 0x62]));
    writeFileSync(join(root, "large.txt"), Buffer.alloc(MAX_TEXT_BYTES + 1, "x"));
    writeFileSync(join(root, ".env"), "SECRET=value", "utf8");
    for (const path of ["../outside.txt", "link", "binary.bin", "large.txt", ".env"]) {
      expect(() => workspace.read({ path }), path).toThrow();
    }
    const results = JSON.parse(workspace.search({ query: "SECRET" })) as { results: unknown[] };
    expect(results.results).toEqual([]);
  });

  it("creates missing parents for write after approval, but not for mkdir", async () => {
    await expect(workspace.mkdir({ path: "missing/child" })).rejects.toThrow(/Parent directory/u);
    workspace.confirm = () => false;
    await workspace.write({ path: "missing/deep/file.txt", content: "x" });
    expect(existsSync(join(root, "missing"))).toBe(false);
    workspace.confirm = (action) => { actions.push(action); return true; };
    await workspace.write({ path: "missing/deep/file.txt", content: "x" });
    expect(readFileSync(join(root, "missing", "deep", "file.txt"), "utf8")).toBe("x");
    expect(actions.at(-1)!.summary).toContain(`Create missing folder: ${join(workspace.root, "missing", "deep")}`);
    await expect(workspace.write({ path: "missing/deep/file.txt/child.txt", content: "x" })).rejects.toThrow(/not a directory/u);
    await expect(workspace.write({ path: "new/credentials/file.txt", content: "x" })).rejects.toThrow(/sensitive/u);
    expect(existsSync(join(root, "new"))).toBe(false);
    const result = JSON.parse(await workspace.mkdir({ path: "created" })) as { status: string };
    expect(result.status).toBe("ok");
    expect(statSync(join(root, "created")).isDirectory()).toBe(true);
  });

  it("shows overwrite diffs and does not write after denial", async () => {
    const path = join(root, "answer.txt");
    writeFileSync(path, "old\n", "utf8");
    expect(JSON.parse(await workspace.write({ path: "answer.txt", content: "new\n" }))).toMatchObject({ status: "ok" });
    expect(actions.at(-1)?.diff).toContain("-old");
    expect(readFileSync(path, "utf8")).toBe("new\n");
    workspace.confirm = () => false;
    expect(JSON.parse(await workspace.write({ path: "answer.txt", content: "nope\n" }))).toMatchObject({ status: "denied" });
    expect(readFileSync(path, "utf8")).toBe("new\n");
    const audit = readFileSync(join(home.path, "actions.jsonl"), "utf8");
    expect(audit).toContain('"status":"denied"');
    expect(audit).not.toContain("nope");
  });

  it.skipIf(process.platform === "win32").each(["inside", "outside"])("rejects a dangling symlink to a missing %s target before approval", async (location) => {
    const target = join(location === "inside" ? root : home.path, "missing.txt");
    symlinkSync(target, join(root, "notes.txt"));
    await expect(workspace.write({ path: "notes.txt", content: "unapproved" })).rejects.toThrow();
    expect(existsSync(target)).toBe(false);
    expect(actions).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("displays the real target for an existing symlink inside the workspace", async () => {
    writeFileSync(join(root, "actual.txt"), "old");
    symlinkSync(join(root, "actual.txt"), join(root, "notes.txt"));
    await workspace.write({ path: "notes.txt", content: "approved" });
    expect(actions[0]?.paths).toEqual([join(workspace.root, "actual.txt")]);
    expect(readFileSync(join(root, "actual.txt"), "utf8")).toBe("approved");
  });

  it.skipIf(process.platform === "win32")("refuses a symlink planted immediately before new-file creation", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const target = join(home.path, "outside.txt");
    vi.mocked(linkSync).mockImplementationOnce((stage, destination) => {
      symlinkSync(target, String(destination));
      actual.linkSync(stage, destination);
    });
    await expect(workspace.write({ path: "notes.txt", content: "unapproved" })).rejects.toThrow(/EEXIST/u);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(root)).toEqual(["notes.txt"]);
  });

  it.each([".env", ".env.local", "credentials.json", "mcp.json", "id_rsa", "client.key", ".git/config", ".git-credentials", ".NETRC", ".NpmRc", "cli-conversations/a.jsonl"])(
    "blocks creating or replacing sensitive file %s before approval", async (path) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      await expect(workspace.write({ path, content: "synthetic-new-value" })).rejects.toThrow(/sensitive/u);
      expect(existsSync(join(root, path))).toBe(false);
      writeFileSync(join(root, path), "synthetic-old-value", "utf8");
      await expect(workspace.write({ path, content: "synthetic-new-value" })).rejects.toThrow(/sensitive/u);
      expect(actions).toEqual([]);
      expect(readFileSync(join(root, path), "utf8")).toBe("synthetic-old-value");
      expect(() => workspace.read({ path })).toThrow(/sensitive/u);
      const audit = readFileSync(join(home.path, "actions.jsonl"), "utf8");
      expect(audit).not.toContain("synthetic-old-value");
      expect(audit).not.toContain("synthetic-new-value");
    },
  );

  it.each([".GIT", ".Git", ".gIt"])("blocks every local file operation inside %s", async (directory) => {
    mkdirSync(join(root, directory));
    writeFileSync(join(root, directory, "config"), "synthetic-credential");
    writeFileSync(join(root, "ordinary.txt"), "ordinary");
    expect(() => workspace.read({ path: `${directory}/config` })).toThrow(/sensitive/u);
    expect(() => workspace.list({ path: directory })).toThrow(/sensitive/u);
    expect(() => workspace.search({ path: directory, query: "synthetic" })).toThrow(/sensitive/u);
    expect(JSON.parse(workspace.search({ query: "synthetic" })).results).toEqual([]);
    await expect(workspace.write({ path: `${directory}/config`, content: "changed" })).rejects.toThrow(/sensitive/u);
    await expect(workspace.edit({ path: `${directory}/config`, expected_revision: "0".repeat(64), edits: [] })).rejects.toThrow(/sensitive/u);
    await expect(workspace.mkdir({ path: `${directory}/hooks` })).rejects.toThrow(/sensitive/u);
    await expect(workspace.move({ source: directory, destination: "metadata" })).rejects.toThrow(/sensitive/u);
    await expect(workspace.move({ source: "ordinary.txt", destination: `${directory}/hook` })).rejects.toThrow(/sensitive/u);
    expect(actions).toEqual([]);
    expect(readFileSync(join(root, directory, "config"), "utf8")).toBe("synthetic-credential");
  });

  it("blocks alternate casing of an on-disk .git directory on a case-insensitive filesystem", async (context) => {
    mkdirSync(join(root, ".git"));
    if (!existsSync(join(root, ".GIT"))) { context.skip(); return; }
    writeFileSync(join(root, ".git", "config"), "synthetic-credential");
    for (const directory of [".GIT", ".Git", ".gIt"]) {
      expect(() => workspace.read({ path: `${directory}/config` })).toThrow(/sensitive/u);
      expect(() => workspace.search({ path: directory, query: "synthetic" })).toThrow(/sensitive/u);
      await expect(workspace.write({ path: `${directory}/config`, content: "changed" })).rejects.toThrow(/sensitive/u);
      await expect(workspace.edit({ path: `${directory}/config`, expected_revision: "0".repeat(64), edits: [] })).rejects.toThrow(/sensitive/u);
      await expect(workspace.mkdir({ path: `${directory}/hooks` })).rejects.toThrow(/sensitive/u);
      await expect(workspace.move({ source: directory, destination: "metadata" })).rejects.toThrow(/sensitive/u);
    }
    expect(actions).toEqual([]);
  });

  it("blocks writes through an alias into a sensitive directory", async () => {
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "config"), "synthetic-old-value", "utf8");
    symlinkSync(join(root, ".git"), join(root, "metadata"), process.platform === "win32" ? "junction" : "dir");
    await expect(workspace.write({ path: "metadata/config", content: "synthetic-new-value" })).rejects.toThrow(/sensitive/u);
    expect(actions).toEqual([]);
    expect(readFileSync(join(root, ".git", "config"), "utf8")).toBe("synthetic-old-value");
  });

  it("moves within the workspace without overwriting", async () => {
    writeFileSync(join(root, "from.txt"), "x", "utf8");
    expect(JSON.parse(await workspace.move({ source: "from.txt", destination: "to.txt" }))).toMatchObject({ status: "ok" });
    writeFileSync(join(root, "other.txt"), "x", "utf8");
    await expect(workspace.move({ source: "to.txt", destination: "other.txt" })).rejects.toThrow(/already exists/u);
  });

  it.each([".env", ".env.local", "credentials.json", "mcp.json", "id_rsa", "private.pem", ".git/config"])(
    "blocks moving sensitive source %s before ordinary approval", async (source) => {
      mkdirSync(dirname(join(root, source)), { recursive: true });
      writeFileSync(join(root, source), "synthetic-credential", "utf8");
      await expect(workspace.move({ source, destination: "notes.txt" })).rejects.toThrow(/sensitive/u);
      expect(actions).toEqual([]);
      expect(readFileSync(join(root, source), "utf8")).toBe("synthetic-credential");
      expect(existsSync(join(root, "notes.txt"))).toBe(false);
      expect(readFileSync(join(home.path, "actions.jsonl"), "utf8")).not.toContain("synthetic-credential");
    },
  );

  it.each([".env", ".env.production", "credentials.json", "mcp.json", "id_ed25519", "client.key", ".git/config"])(
    "blocks moving into sensitive destination %s before ordinary approval", async (destination) => {
      mkdirSync(dirname(join(root, destination)), { recursive: true });
      writeFileSync(join(root, "notes.txt"), "ordinary text", "utf8");
      await expect(workspace.move({ source: "notes.txt", destination })).rejects.toThrow(/sensitive/u);
      expect(actions).toEqual([]);
      expect(readFileSync(join(root, "notes.txt"), "utf8")).toBe("ordinary text");
      expect(existsSync(join(root, destination))).toBe(false);
    },
  );

  it("blocks renaming the entire .git directory", async () => {
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "config"), "synthetic-credential", "utf8");
    await expect(workspace.move({ source: ".git", destination: "metadata" })).rejects.toThrow(/sensitive/u);
    expect(actions).toEqual([]);
    expect(readFileSync(join(root, ".git", "config"), "utf8")).toBe("synthetic-credential");
    expect(existsSync(join(root, "metadata"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("checks resolved move paths for sensitive aliases", async () => {
    writeFileSync(join(root, ".env"), "synthetic-credential", "utf8");
    symlinkSync(join(root, ".env"), join(root, "alias.txt"));
    await expect(workspace.move({ source: "alias.txt", destination: "notes.txt" })).rejects.toThrow(/sensitive/u);
    mkdirSync(join(root, ".git"));
    symlinkSync(join(root, ".git"), join(root, "metadata"), "dir");
    writeFileSync(join(root, "ordinary.txt"), "ordinary text", "utf8");
    await expect(workspace.move({ source: "ordinary.txt", destination: "metadata/config" })).rejects.toThrow(/sensitive/u);
    expect(actions).toEqual([]);
    expect(readFileSync(join(root, ".env"), "utf8")).toBe("synthetic-credential");
    expect(existsSync(join(root, ".git", "config"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("rejects a destination redirected into .git during approval", async () => {
    mkdirSync(join(root, "target"));
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, "ordinary.txt"), "ordinary text", "utf8");
    workspace.confirm = () => {
      renameSync(join(root, "target"), join(root, "original-target"));
      symlinkSync(join(root, ".git"), join(root, "target"), "dir");
      return true;
    };
    await expect(workspace.move({ source: "ordinary.txt", destination: "target/config" }))
      .rejects.toThrow(/changed during approval/u);
    expect(readFileSync(join(root, "ordinary.txt"), "utf8")).toBe("ordinary text");
    expect(existsSync(join(root, ".git", "config"))).toBe(false);
  });

  it("shows the content of a new file in its approval", async () => {
    await workspace.write({ path: "fresh/new.txt", content: "one\ntwo\n" });
    expect(actions.at(-1)).toMatchObject({ operation: "write", newFile: true, newFolder: join(workspace.root, "fresh") });
    expect(actions.at(-1)?.diff).toMatch(/--- \/dev\/null\n[\s\S]*\n\+one\n\+two\n$/u);
    await workspace.write({ path: "fresh/new.txt", content: "three\n" });
    expect(actions.at(-1)?.newFile).toBeUndefined();
    await workspace.write({ path: "fresh/empty.txt", content: "" });
    expect(actions.at(-1)?.newFile).toBe(true);
    expect(actions.at(-1)?.diff).not.toContain("@@");
  });

  it("truncates an approval's diff that is long in a single line", async () => {
    await workspace.write({ path: "minified.js", content: "x".repeat(MAX_FILE_DIFF_CHARS * 2) });
    const diff = actions.at(-1)?.diff ?? "";
    expect(diff.length).toBeLessThan(MAX_FILE_DIFF_CHARS + 100);
    expect(diff).toMatch(/x\n\.\.\. diff truncated \.\.\.\n$/u);
  });

  it("truncates large overwrite diffs", async () => {
    writeFileSync(join(root, "large-diff.txt"), Array.from({ length: 300 }, (_, index) => `old ${index}\n`).join(""));
    await workspace.write({ path: "large-diff.txt", content: Array.from({ length: 300 }, (_, index) => `new ${index}\n`).join("") });
    const diff = actions.at(-1)?.diff ?? "";
    expect(diff).toContain("diff truncated");
    expect(diff.trimEnd().split("\n").length).toBeLessThanOrEqual(MAX_DIFF_LINES + 1);
  });

  it("rotates audit logs and evicts the oldest records", () => {
    setAuditLogMaxBytesForTesting(120);
    for (let number = 0; number < 10; number += 1) appendAuditRecord({ record: number, value: "x".repeat(20) });
    const logs = auditLogFiles();
    expect(logs.map((path) => basename(path))).toEqual(["actions.jsonl", "actions.1.jsonl", "actions.2.jsonl", "actions.3.jsonl"]);
    expect(auditLogTotalBytes()).toBeLessThanOrEqual(120 * (MAX_AUDIT_ARCHIVES + 1));
    const records = logs.flatMap((path) => readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { record: number }).record));
    expect(records).not.toContain(0);
    expect(records).not.toContain(1);
    expect([...records].sort((left, right) => left - right)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("keeps complete records when rotating a legacy oversized log", () => {
    const active = join(home.path, "actions.jsonl");
    writeFileSync(active, Array.from({ length: 6 }, (_, number) => `${JSON.stringify({ record: number, value: "x".repeat(20) })}\n`).join(""));
    setAuditLogMaxBytesForTesting(120);
    appendAuditRecord({ record: 6, value: "x".repeat(20) });
    const archive = join(home.path, "actions.1.jsonl");
    expect(statSync(archive).size).toBeLessThanOrEqual(120);
    const text = readFileSync(archive, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    for (const line of text.trim().split("\n")) expect(() => JSON.parse(line)).not.toThrow();
  });

  it("clears active and archived audit logs", () => {
    appendAuditRecord({ record: 1 });
    writeFileSync(join(home.path, "actions.1.jsonl"), '{"record":0}\n');
    expect(clearAuditLogs().map((path) => basename(path))).toEqual(["actions.jsonl", "actions.1.jsonl"]);
    expect(auditLogFiles()).toEqual([]);
  });

  it("deletes previewed audit lines even after rotation and preserves later or undated bytes", () => {
    const first = { timestamp: "2025-02-01T23:59:59Z", operation: "写入" };
    const next = { timestamp: "2025-02-02T00:00:00Z", operation: "read" };
    appendAuditRecord(first);
    appendAuditRecord(next);
    const [entry] = auditHistoryEntries();
    expect(entry).toMatchObject({ timestamp: Date.parse(first.timestamp), bytes: Buffer.byteLength(JSON.stringify(first)) + 1 });
    renameSync(join(home.path, "actions.jsonl"), join(home.path, "actions.1.jsonl"));
    appendAuditRecord(first);
    const damaged = Buffer.from([0xff, 0x0a]);
    writeFileSync(join(home.path, "actions.2.jsonl"), damaged);
    expect(deleteAuditHistory([entry!.id])).toBe(1);
    expect(deleteAuditHistory([entry!.id])).toBe(0);
    expect(readFileSync(join(home.path, "actions.jsonl"), "utf8")).toBe(JSON.stringify(first) + "\n");
    expect(auditHistoryEntries().map((item) => item.timestamp)).toEqual([Date.parse(first.timestamp), Date.parse(next.timestamp), null]);
    expect(readFileSync(join(home.path, "actions.2.jsonl"))).toEqual(damaged);
  });

  it("reports a committed write accurately when the success audit append throws", async () => {
    const activities: LocalActivity[] = [];
    const changes: Array<{ id: string; path: string }> = [];
    const recorded: Array<Record<string, unknown>> = [];
    const gated = new LocalWorkspace(root, () => true, (item) => activities.push(item), {
      onFileChange: (change) => changes.push({ id: change.id, path: change.path }),
      appendAudit: (record) => {
        if (record.status === "success") throw new Error("audit disk full");
        recorded.push(record);
      },
    });

    const result = JSON.parse(await gated.write({ path: "committed.txt", content: "saved bytes\n" })) as Record<string, unknown>;
    expect(readFileSync(join(root, "committed.txt"), "utf8")).toBe("saved bytes\n");
    expect(changes).toHaveLength(1);
    expect(result).toMatchObject({
      status: "ok",
      operation: "write",
      path: "committed.txt",
      committed: true,
      audit_logged: false,
      audit_error: "audit disk full",
      change_id: changes[0]!.id,
    });
    expect(String(result.warning)).toContain("already applied");
    expect(String(result.warning)).toContain("Do not repeat");
    expect(activities).toEqual([
      {
        operation: "write",
        paths: ["committed.txt"],
        status: "success",
        auditWarning: result.warning,
        auditError: "audit disk full",
      },
    ]);
    // No contradictory failed-operation audit record is emitted after the write committed.
    expect(recorded).toEqual([]);
  });

  it("handles total audit sink failures across write, mkdir, declined actions, and filesystem errors", async () => {
    const activities: LocalActivity[] = [];
    const changes: Array<{ id: string }> = [];
    const auditAttempts: string[] = [];
    let allow = true;
    const failingAudit = new LocalWorkspace(root, () => allow, (item) => activities.push(item), {
      onFileChange: (change) => changes.push({ id: change.id }),
      appendAudit: (record) => {
        auditAttempts.push(`${String(record.operation)}:${String(record.status)}`);
        throw new Error("audit lock timeout");
      },
    });

    // 1. Committed mkdir with failing audit sink.
    const mkdirResult = JSON.parse(await failingAudit.mkdir({ path: "created-dir" })) as Record<string, unknown>;
    expect(existsSync(join(root, "created-dir"))).toBe(true);
    expect(mkdirResult).toMatchObject({
      status: "ok",
      operation: "mkdir",
      path: "created-dir",
      committed: true,
      audit_logged: false,
      audit_error: "audit lock timeout",
    });
    expect(activities.at(-1)).toMatchObject({ operation: "mkdir", status: "success" });
    expect(activities.at(-1)?.auditWarning).toContain("audit lock timeout");

    // 2. Declined write preserves denied outcome and emits no file change.
    allow = false;
    const deniedResult = JSON.parse(await failingAudit.write({ path: "declined.txt", content: "nope" })) as Record<string, unknown>;
    expect(existsSync(join(root, "declined.txt"))).toBe(false);
    expect(deniedResult).toEqual({
      status: "denied",
      operation: "write",
      path: "declined.txt",
      reason: "User declined this action.",
    });
    expect(changes).toHaveLength(0);
    expect(activities.at(-1)).toMatchObject({ operation: "write", status: "denied" });

    // 3. Actual filesystem failure preserves primary cause and reports audit failure separately without recursion.
    allow = true;
    await expect(failingAudit.mkdir({ path: "created-dir" })).rejects.toThrow(/Path already exists.*Audit log write also failed: audit lock timeout/);
    expect(activities.at(-1)).toMatchObject({ operation: "mkdir", status: "error" });
    expect(activities.at(-1)?.auditWarning).toContain("audit lock timeout");
    expect(auditAttempts).toEqual(["mkdir:success", "write:denied", "mkdir:error"]);

    // 4. Ordinary successful operation with a healthy audit sink keeps standard payload.
    const okActivities: LocalActivity[] = [];
    const okRecords: Array<Record<string, unknown>> = [];
    const healthy = new LocalWorkspace(root, () => true, (item) => okActivities.push(item), {
      appendAudit: (record) => okRecords.push(record),
    });
    const okResult = JSON.parse(await healthy.write({ path: "normal.txt", content: "ok" })) as Record<string, unknown>;
    expect(okResult).toEqual({ status: "ok", operation: "write", path: "normal.txt", revision: textRevision("ok") });
    expect(okRecords).toHaveLength(1);
    expect(okRecords[0]).toMatchObject({ operation: "write", status: "success" });
    expect(okActivities).toEqual([{ operation: "write", paths: ["normal.txt"], status: "success" }]);
  });

  it("keeps command execution status separate from audit failure on spawn error, non-zero exit, cancellation, timeout, and success", async () => {
    const activities: LocalActivity[] = [];
    const cwdDir = join(root, "vanishing");
    mkdirSync(cwdDir);
    let renameOnStart = true;

    const runner = new LocalWorkspace(root, () => true, (item) => activities.push(item), {
      commandsEnabled: true,
      appendAudit: () => { throw new Error("audit disk full"); },
      onCommandEvent: (event) => {
        if (renameOnStart && event.type === "start") {
          renameOnStart = false;
          renameSync(cwdDir, join(root, "vanishing-moved"));
        }
      },
    });

    // 1. Spawn failure (shell never started) must never claim committed: true or "already ran".
    const spawnResult = JSON.parse(await runner.run({ command: "echo hi", cwd: "vanishing" })) as Record<string, unknown>;
    expect(spawnResult.status).toBe("error");
    expect(String(spawnResult.error)).toMatch(/ENOENT/u);
    expect(spawnResult.committed).toBeUndefined();
    expect(spawnResult.audit_logged).toBe(false);
    expect(spawnResult.audit_error).toBe("audit disk full");
    expect(String(spawnResult.warning)).toContain("execution error");
    expect(String(spawnResult.warning)).not.toMatch(/already ran|succeeded/iu);
    expect(activities.at(-1)).toMatchObject({
      operation: "run",
      status: "error",
      auditWarning: spawnResult.warning,
      auditError: "audit disk full",
    });

    // 2. Non-zero exit ("failed") must not claim committed: true or assert side effects.
    const failedResult = JSON.parse(await runner.run({ command: `"${process.execPath}" -e "process.exit(1)"` })) as Record<string, unknown>;
    expect(failedResult.status).toBe("failed");
    expect(failedResult.exitCode).toBe(1);
    expect(failedResult.committed).toBeUndefined();
    expect(failedResult.audit_logged).toBe(false);
    expect(failedResult.audit_error).toBe("audit disk full");
    expect(String(failedResult.warning)).toContain("exited with an error");
    expect(String(failedResult.warning)).not.toMatch(/already ran|succeeded/iu);

    // 3. Timed-out command must not claim committed: true or assert side effects.
    const timedOutResult = JSON.parse(await runner.run({
      command: `"${process.execPath}" -e "setTimeout(() => {}, 10000)"`,
      timeout_seconds: 1,
    })) as Record<string, unknown>;
    expect(timedOutResult.status).toBe("timed_out");
    expect(timedOutResult.committed).toBeUndefined();
    expect(timedOutResult.audit_logged).toBe(false);
    expect(timedOutResult.audit_error).toBe("audit disk full");
    expect(String(timedOutResult.warning)).toContain("timed out");
    expect(String(timedOutResult.warning)).not.toMatch(/already ran|succeeded/iu);

    // 4. Cancelled command must not claim committed: true or assert side effects.
    const controller = new AbortController();
    const cancelRunner = new LocalWorkspace(root, () => true, (item) => activities.push(item), {
      commandsEnabled: true,
      signal: controller.signal,
      appendAudit: () => { throw new Error("audit disk full"); },
      onCommandEvent: (event) => {
        if (event.type === "start") setTimeout(() => controller.abort(new Error("stop")), 50);
      },
    });
    const cancelledResult = JSON.parse(await cancelRunner.run({
      command: `"${process.execPath}" -e "setTimeout(() => {}, 10000)"`,
    })) as Record<string, unknown>;
    expect(cancelledResult.status).toBe("cancelled");
    expect(cancelledResult.committed).toBeUndefined();
    expect(cancelledResult.audit_logged).toBe(false);
    expect(cancelledResult.audit_error).toBe("audit disk full");
    expect(String(cancelledResult.warning)).toContain("was cancelled");
    expect(String(cancelledResult.warning)).not.toMatch(/already ran|succeeded/iu);

    // 5. Confirmed successful command (exitCode 0) marks committed: true with a separate audit warning.
    const okResult = JSON.parse(await runner.run({ command: `"${process.execPath}" -e "console.log('ok')"` })) as Record<string, unknown>;
    expect(okResult.status).toBe("success");
    expect(okResult.exitCode).toBe(0);
    expect(okResult.committed).toBe(true);
    expect(okResult.audit_logged).toBe(false);
    expect(okResult.audit_error).toBe("audit disk full");
    expect(String(okResult.warning)).toContain("succeeded");
    expect(activities.at(-1)).toMatchObject({
      operation: "run",
      status: "success",
      auditWarning: okResult.warning,
      auditError: "audit disk full",
    });
  });
});
