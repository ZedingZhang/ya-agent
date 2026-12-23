import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalWorkspace } from "../src/local";
import { discoverSkills } from "../src/skills";
import { tempHome, type TempHome } from "./helpers";

describe("skill discovery", () => {
  let home: TempHome;
  let project: string;
  beforeEach(() => {
    home = tempHome();
    project = join(home.path, "project");
    mkdirSync(project);
  });
  afterEach(() => home.cleanup());

  function install(root: string, name: string, document: string): string {
    const directory = join(root, name);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, "SKILL.md");
    writeFileSync(path, document);
    return path;
  }
  const document = "\uFEFF---\r\nname: notes\r\ndescription: >-\r\n  Organize\r\n  meeting notes.\r\n---\r\nList decisions first.";

  it("parses YAML frontmatter and skips invalid siblings without shadowing personal skills", async () => {
    const root = join(home.path, "skills");
    install(root, "notes", document);
    install(root, "mismatch", document);
    install(root, "bad-yaml", "---\nname: bad-yaml\ndescription: [\n---\nBody");
    install(root, "empty", "---\nname: empty\ndescription: Blank\n---\n  ");
    install(root, "large", "---\nname: large\ndescription: Long\n---\n" + "a".repeat(32 * 1024));
    const projectSkills = join(project, ".agents", "skills");
    install(projectSkills, "notes", document.replace("decisions", "risks"));
    install(projectSkills, "release", document.replace("name: notes", "name: release"));
    expect([...(await discoverSkills()).keys()]).toEqual(["notes"]);
    const skills = await discoverSkills(new LocalWorkspace(project, () => false));
    expect([...skills.keys()]).toEqual(["notes", "release"]);
    expect(skills.get("notes")?.description).toBe("Organize meeting notes.");
    expect(JSON.parse(await skills.get("notes")!.load())).toEqual({ name: "notes", scope: "personal", instructions: "List decisions first." });
    expect(JSON.parse(await skills.get("release")!.load())).toMatchObject({ scope: "workspace", directory: join(".agents", "skills", "release") });
  });

  it("also finds the skills of Claude Code, after those in .agents", async () => {
    install(join(project, ".agents", "skills"), "notes", document);
    install(join(project, ".claude", "skills"), "notes", document.replace("decisions", "risks"));
    install(join(project, ".claude", "skills"), "release", document.replace("name: notes\r\n", ""));
    const skills = await discoverSkills(new LocalWorkspace(project, () => false));
    expect([...skills.keys()]).toEqual(["notes", "release"]);
    expect(await skills.get("notes")!.load()).toContain("decisions");
    expect(JSON.parse(await skills.get("release")!.load())).toMatchObject({ directory: join(".claude", "skills", "release") });
  });

  it("revalidates both the grant and the revision before loading a workspace skill", async () => {
    const path = install(join(project, ".agents", "skills"), "notes", document);
    let granted = true;
    const workspace = new LocalWorkspace(project, () => false, undefined, {
      assertAccess: () => { if (!granted) throw new Error("Folder access has changed."); },
    });
    const notes = (await discoverSkills(workspace)).get("notes")!;
    writeFileSync(path, document.replace("decisions", "risks"));
    await expect(notes.load()).rejects.toThrow(/changed/u);
    granted = false;
    await expect(notes.load()).rejects.toThrow("Folder access has changed");
    await expect(discoverSkills(workspace, AbortSignal.abort(new Error("Stopped")))).rejects.toThrow("Stopped");
  });

  it("keeps discovery inside the selected workspace when the skills root is a link", async () => {
    const external = join(home.path, "outside");
    install(external, "notes", document);
    mkdirSync(join(project, ".agents"));
    symlinkSync(external, join(project, ".agents", "skills"), process.platform === "win32" ? "junction" : "dir");
    expect((await discoverSkills(new LocalWorkspace(project, () => false))).size).toBe(0);
  });
});
