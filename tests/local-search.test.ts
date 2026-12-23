import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isIgnored, parseGitignore } from "../src/local-files";
import { LocalWorkspace } from "../src/local";
import { tempHome, type TempHome } from "./helpers";

interface SearchResult { path: string; match: "filename" | "text"; line?: number; text?: string }

describe("local_search", () => {
  let home: TempHome;
  let root: string;
  const put = (path: string, content = ""): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const search = (query: string, extra: Record<string, unknown> = {}): SearchResult[] =>
    (JSON.parse(new LocalWorkspace(root, () => false).search({ query, ...extra })) as { results: SearchResult[] }).results;
  const paths = (results: SearchResult[]): string[] => [...new Set(results.map((result) => result.path.replace(/\\/gu, "/")))].sort();

  beforeEach(() => {
    home = tempHome();
    root = join(home.path, "repo");
    mkdirSync(root);
  });
  afterEach(() => home.cleanup());

  it("limits a search to files that match glob, and lists them without a query", () => {
    for (const path of ["a.ts", "src/b.ts", "src/c.tsx", "src/deep/d.test.ts", "src/e.md"]) put(path, "needle");
    expect(paths(search("needle", { glob: "*.ts" }))).toEqual(["a.ts", "src/b.ts", "src/deep/d.test.ts"]);
    expect(paths(search("needle", { glob: "*.{tsx,md}" }))).toEqual(["src/c.tsx", "src/e.md"]);
    expect(paths(search("needle", { glob: "./src/*.ts" }))).toEqual(["src/b.ts"]);
    expect(paths(search("needle", { glob: "deep/**/*.ts", path: "src" }))).toEqual(["src/deep/d.test.ts"]);
    expect(search("", { glob: "src/**/*.test.ts" }).map(({ match }) => match)).toEqual(["filename"]);
    expect(() => search("")).toThrow("non-empty search query");
    expect(() => search("x", { glob: "!*.ts" })).toThrow("cannot start with");
    expect(() => search("x", { glob: "{a,b}".repeat(20) })).toThrow("too many");
  });

  it("shows lines around a match, and bounds the text of all results", () => {
    put("a.txt", "1\n2\n3 needle\n4\n5\n6 needle");
    expect(search("needle", { context: 1 })).toEqual([
      { path: "a.txt", match: "text", line: 3, startLine: 2, text: "2\n3 needle\n4" },
      { path: "a.txt", match: "text", line: 6, startLine: 5, text: "5\n6 needle" },
    ]);
    for (const context of [-1, 6, 1.5, "1"]) expect(() => search("needle", { context })).toThrow("context must be an integer from 0 to 5");
    put("long.txt", `needle${"x".repeat(500)}\n`.repeat(90));
    const output = new LocalWorkspace(root, () => false).search({ query: "needle", glob: "long.txt", context: 5 });
    expect(output.length).toBeLessThan(100_000);
    expect(JSON.parse(output)).toMatchObject({ limited: true });
  });

  it("matches case-sensitive regular expressions in lines and file names", () => {
    put("src/parser.ts", "export function parseConfig() {}\nconst PARSE_LIMIT = 3;\n// parse later\n");
    put("src/report-2024.md", "nothing here\n");
    expect(search("function\\s+parse\\w+", { regex: true })).toEqual([
      { path: join("src", "parser.ts"), match: "text", line: 1, text: "export function parseConfig() {}" },
    ]);
    expect(search("PARSE", { regex: true }).map((result) => result.line)).toEqual([2]);
    expect(search("PARSE").map((result) => result.line)).toEqual([undefined, 1, 2, 3]);
    expect(paths(search("report-\\d{4}\\.md$", { regex: true }))).toEqual(["src/report-2024.md"]);
    expect(search("report-\\d{4}")).toEqual([]);
  });

  it("rejects patterns the linear-time engine cannot run, and finishes hostile ones quickly", () => {
    put("a.txt", `${"a".repeat(50_000)}c\n`);
    expect(() => search("foo(?=bar)", { regex: true })).toThrow("lookarounds or backreferences");
    expect(() => search("(\\w)\\1", { regex: true })).toThrow("Unsupported regular expression");
    expect(() => search("(", { regex: true })).toThrow("Unsupported regular expression");
    expect(() => search("x".repeat(501), { regex: true })).toThrow("500 characters");
    expect(() => search("x", { regex: "yes" })).toThrow("regex must be true or false");
    const started = Date.now();
    expect(search("(a+)+b", { regex: true })).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("skips paths matched by .gitignore files at and below the search root", () => {
    put(".gitignore", "# build output\nbuild/\n*.log\n!keep.log\n/root-only.txt\ndocs/**/*.tmp\n");
    for (const path of ["build/out.js", "debug.log", "keep.log", "root-only.txt", "src/root-only.txt", "docs/a/b/c.tmp", "docs/c.tmp",
      "docs/readme.md", "lib/build/x.js", "lib/build.js", ".venv/lib.py", "pkg/__pycache__/m.pyc", "pkg/ok.py"]) put(path, "needle\n");
    put("pkg/.gitignore", "generated/\n");
    put("pkg/generated/g.py", "needle\n");
    put("other/generated/g.py", "needle\n");
    expect(paths(search("needle"))).toEqual([
      "docs/readme.md", "keep.log", "lib/build.js", "other/generated/g.py", "pkg/ok.py", "src/root-only.txt",
    ]);
    expect(paths(search("needle", { path: "build" }))).toEqual(["build/out.js"]);
    expect(paths(search("needle", { path: ".venv" }))).toEqual([".venv/lib.py"]);
  });
});

describe(".gitignore matching", () => {
  const ignored = (rules: string, path: string, isDirectory = false): boolean => isIgnored(parseGitignore(rules), path, isDirectory);

  it("follows gitignore anchoring, directory-only, negation and glob rules", () => {
    expect(ignored("*.log", "a/b/x.log")).toBe(true);
    expect(ignored("/x.log", "a/x.log")).toBe(false);
    expect(ignored("a/*.js", "a/x.js")).toBe(true);
    expect(ignored("a/*.js", "a/b/x.js")).toBe(false);
    expect(ignored("a/**/x.js", "a/x.js")).toBe(true);
    expect(ignored("a/**/x.js", "a/b/c/x.js")).toBe(true);
    expect(ignored("**/cache", "deep/er/cache", true)).toBe(true);
    expect(ignored("out/", "out")).toBe(false);
    expect(ignored("out/", "out", true)).toBe(true);
    expect(ignored("file?.[ch]", "file1.c")).toBe(true);
    expect(ignored("file[!0-9].c", "file1.c")).toBe(false);
    expect(ignored("*.log\n!keep.log", "keep.log")).toBe(false);
    expect(ignored("\\#notes", "#notes")).toBe(true);
    expect(ignored("# comment\n\n", "# comment")).toBe(false);
    expect(isIgnored(parseGitignore("gen/", "pkg"), "pkg/gen", true)).toBe(true);
    expect(isIgnored(parseGitignore("gen/", "pkg"), "gen", true)).toBe(false);
  });
});
