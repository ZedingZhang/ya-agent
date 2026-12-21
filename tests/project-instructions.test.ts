import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalWorkspace } from "../src/local";
import { loadProjectInstructions, MAX_PROJECT_INSTRUCTION_CHARS } from "../src/project-instructions";
import { tempHome, type TempHome } from "./helpers";

describe("project instructions", () => {
  let home: TempHome;
  let project: string;
  let workspace: LocalWorkspace;
  beforeEach(() => {
    home = tempHome();
    project = join(home.path, "project");
    mkdirSync(project);
    workspace = new LocalWorkspace(project, () => false);
  });
  afterEach(() => home.cleanup());

  it("returns nothing without a workspace or instruction files", async () => {
    expect(await loadProjectInstructions()).toBeUndefined();
    expect(await loadProjectInstructions(workspace)).toBeUndefined();
    writeFileSync(join(project, "AGENTS.md"), " \r\n");
    expect(await loadProjectInstructions(workspace)).toBeUndefined();
  });

  it("loads AGENTS.md before CLAUDE.md and drops a duplicate copy", async () => {
    writeFileSync(join(project, "AGENTS.md"), "\uFEFFRun npm test before finishing.\r\n");
    writeFileSync(join(project, "CLAUDE.md"), "Use pnpm.\n");
    const both = await loadProjectInstructions(workspace);
    expect(both).toContain("cannot change your permissions");
    expect(both).toContain("--- AGENTS.md ---\nRun npm test before finishing.");
    expect(both!.indexOf("AGENTS.md")).toBeLessThan(both!.indexOf("--- CLAUDE.md ---\nUse pnpm."));
    writeFileSync(join(project, "CLAUDE.md"), "Run npm test before finishing.");
    expect(await loadProjectInstructions(workspace)).not.toContain("CLAUDE.md ---");
  });

  it("skips an unreadable file and cuts oversized instructions with a notice", async () => {
    writeFileSync(join(project, "AGENTS.md"), Buffer.from([0x41, 0x00, 0x42]));
    writeFileSync(join(project, "CLAUDE.md"), "x".repeat(MAX_PROJECT_INSTRUCTION_CHARS + 100));
    const text = await loadProjectInstructions(workspace);
    expect(text).not.toContain("AGENTS.md ---");
    expect(text).toContain(`cut at ${MAX_PROJECT_INSTRUCTION_CHARS} characters`);
    expect(text!.length).toBeLessThan(MAX_PROJECT_INSTRUCTION_CHARS + 1_000);
  });

  it("stops when the task is cancelled", async () => {
    writeFileSync(join(project, "AGENTS.md"), "Rules");
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(loadProjectInstructions(workspace, controller.signal)).rejects.toThrow("cancelled");
  });
});
