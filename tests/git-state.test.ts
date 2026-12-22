import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitState } from "../src/git-state";
import { tempHome, type TempHome } from "./helpers";

describe("git state", () => {
  let home: TempHome;
  const git = (...args: string[]) => execFileSync("git", ["-C", home.path, ...args], { stdio: "ignore" });
  beforeEach(() => { home = tempHome(); });
  afterEach(() => home.cleanup());

  it("reports the branch and changed files, and nothing outside a repository", async () => {
    expect(await gitState(home.path)).toBeUndefined();
    git("init", "-b", "topic");
    writeFileSync(join(home.path, "notes.txt"), "x");
    const state = await gitState(home.path);
    expect(state).toContain("topic");
    expect(state).toContain("?? notes.txt");
  });

  it("does not run programs the repository configures", async () => {
    git("init");
    writeFileSync(join(home.path, "notes.txt"), "x");
    const marker = join(home.path, "ran").replaceAll("\\", "/");
    git("config", "core.fsmonitor", `touch '${marker}'`);
    expect(await gitState(home.path)).toContain("notes.txt");
    expect(existsSync(marker)).toBe(false);
    git("config", "filter.evil.clean", `touch '${marker}'`);
    expect(await gitState(home.path)).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  });
});
