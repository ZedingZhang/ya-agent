import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { FAILSAFE_SCHEMA, load } from "js-yaml";
import { dataHome } from "./config";
import { isRecord } from "./guards";
import { LocalWorkspace, type TaskWorkspace } from "./local";
import type { ToolDefinition } from "./types";

export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const MAX_CANDIDATES_PER_ROOT = 32;
const MAX_SKILL_BYTES = 32 * 1024;

interface Skill {
  name: string;
  description: string;
  scope: "personal" | "workspace";
  load(signal?: AbortSignal): Promise<string>;
}

export const LOAD_SKILL_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "load_skill",
    description: "Read the instructions for a relevant skill from this task's catalog.",
    parameters: {
      type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false,
    },
  },
};

/** A Markdown file whose YAML header names and describes it; undefined when it is not valid. */
export function parseDocument(name: string, content: string): { metadata: Record<string, unknown>; description: string; body: string } | undefined {
  if (Buffer.byteLength(content) > MAX_SKILL_BYTES) return;
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(content);
  if (!header) return;
  const metadata: unknown = load(header[1]!, { schema: FAILSAFE_SCHEMA });
  if (!isRecord(metadata) || (metadata.name ?? name) !== name || typeof metadata.description !== "string") return;
  const description = metadata.description.trim().replace(/\s+/gu, " ");
  const body = content.slice(header[0].length).trim();
  if (!description || description.length > 1024 || !body) return;
  return { metadata, description, body };
}

async function readSkill(files: TaskWorkspace, directory: string, scope: Skill["scope"], signal?: AbortSignal): Promise<Skill | undefined> {
  const name = basename(directory);
  const path = join(directory, "SKILL.md");
  const read = async (active?: AbortSignal): Promise<{ content: string; revision: string }> => {
    active?.throwIfAborted();
    return JSON.parse(await files.read({ path }, active));
  };
  const { content, revision } = await read(signal);
  const document = parseDocument(name, content);
  if (!document) return;
  return {
    name, description: document.description, scope,
    async load(active) {
      // Reopen through the original grant. Revocation and edits take effect before disclosure.
      const current = await read(active);
      if (current.revision !== revision) throw new Error(`Skill '${name}' changed. Start a new task to reload it.`);
      return JSON.stringify({
        name, scope, directory: scope === "workspace" ? directory : undefined,
        instructions: document.body,
      });
    },
  };
}

export async function discoverSkills(workspace?: TaskWorkspace, signal?: AbortSignal): Promise<Map<string, Skill>> {
  const skills = new Map<string, Skill>();
  async function scan(files: TaskWorkspace, root: string, scope: Skill["scope"]): Promise<void> {
    let entries: { path: string; type: string }[];
    try {
      entries = JSON.parse(await files.list({ path: root }, signal)).entries;
    } catch {
      signal?.throwIfAborted();
      return; // An absent or unreadable skills directory is optional.
    }
    const directories = entries.filter((entry) => entry.type === "directory").slice(0, MAX_CANDIDATES_PER_ROOT);
    for (const entry of directories) {
      signal?.throwIfAborted();
      const name = basename(entry.path);
      if (name.length > 64 || !SKILL_NAME.test(name) || skills.has(name)) continue;
      try {
        const skill = await readSkill(files, join(root, name), scope, signal);
        if (skill) skills.set(name, skill);
      } catch {
        signal?.throwIfAborted(); // One malformed or unreadable skill must not hide its siblings.
      }
    }
  }
  signal?.throwIfAborted();
  const home = dataHome();
  if (existsSync(join(home, "skills"))) await scan(new LocalWorkspace(home, () => false), "skills", "personal");
  if (workspace) {
    for (const root of [".agents", ".claude"]) await scan(workspace, join(root, "skills"), "workspace");
    workspace.assertAccess();
  }
  signal?.throwIfAborted();
  return skills;
}
