import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withFileLock } from "../src/file-lock";
import { tempHome } from "./helpers";

it("waits for a live owner, takes over from an exited one and cleans up after itself", () => {
  const home = tempHome();
  try {
    const file = join(home.path, "actions.jsonl");
    const own = (pid: number): void => {
      mkdirSync(`${file}.lock`);
      writeFileSync(join(`${file}.lock`, `owner-${pid}-${randomUUID()}`), "");
    };
    own(spawnSync(process.execPath, ["-e", ""]).pid);
    expect(withFileLock(file, () => "taken over")).toBe("taken over");
    expect(() => withFileLock(file, () => { throw new Error("failed write"); })).toThrow("failed write");
    expect(readdirSync(home.path)).toEqual([]);
    own(process.pid);
    expect(() => withFileLock(file, () => "never")).toThrow("Another Ya process is using");
    expect(existsSync(`${file}.lock`)).toBe(true);
  } finally { home.cleanup(); }
}, 10_000);
