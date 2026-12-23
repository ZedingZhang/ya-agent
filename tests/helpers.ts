import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The TEMP to give a shell. Git Bash processes that run at the same time share one mount table, so the first
 * one's TEMP becomes /tmp for all of them, in other test files too. A folder that a test deletes would make
 * the others print "could not find /tmp" to stderr.
 */
export const SHELL_TEMP = tmpdir();

export interface TempHome {
  path: string;
  cleanup(): void;
}

export function tempHome(prefix = "ya-test-"): TempHome {
  const previous = process.env.YA_HOME;
  const path = mkdtempSync(join(tmpdir(), prefix));
  process.env.YA_HOME = path;
  return {
    path,
    cleanup: () => {
      if (previous === undefined) delete process.env.YA_HOME;
      else process.env.YA_HOME = previous;
      rmSync(path, { recursive: true, force: true });
    },
  };
}
