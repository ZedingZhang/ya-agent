import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalWorkspace } from "../src/local";
import { loadProjectInstructions, MAX_PROJECT_INSTRUCTION_CHARS, withFolderInstructions } from "../src/project-instructions";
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

  it("puts the user's own instructions first, also without a workspace", async () => {
    writeFileSync(join(home.path, "AGENTS.md"), "Answer in Chinese.");
    expect(await loadProjectInstructions()).toMatch(/personal instructions[\s\S]*Answer in Chinese\./u);
    writeFileSync(join(project, "AGENTS.md"), "Use pnpm.");
    expect(await loadProjectInstructions(workspace)).toMatch(/Answer in Chinese\.[\s\S]*from the workspace root[\s\S]*Use pnpm\./u);
  });

  it("adds a folder's instructions once, outer folders first, and none from installed packages", async () => {
    const write = (path: string, content: string): void => {
      mkdirSync(join(project, path, ".."), { recursive: true });
      writeFileSync(join(project, path), content);
    };
    write("AGENTS.md", "Root rule");
    write("services/AGENTS.md", "Service rule");
    write("services/api/CLAUDE.md", "API rule");
    write("services/api/src/a.ts", "a");
    write("node_modules/pkg/AGENTS.md", "Package rule");
    const handlers = withFolderInstructions(workspace.toolHandlers, workspace);
    const read = async (path: string): Promise<string> => String(await handlers.local_read!({ path }));
    expect(await handlers.local_list!({})).not.toContain("rule");
    expect(await read("AGENTS.md")).not.toContain("[Ya]");
    expect(await handlers.local_list!({ path: "node_modules/pkg" })).not.toContain("Package rule");
    await expect(read("services/missing.ts")).rejects.toThrow();
    const first = await read("services/api/src/a.ts");
    expect(first).toMatch(/^\{.*\}\n\n\[Ya\][\s\S]*--- services\/AGENTS\.md ---\nService rule[\s\S]*--- services\/api\/CLAUDE\.md ---\nAPI rule$/u);
    expect(await read("services/api/src/a.ts")).not.toContain("rule");
  });
});
