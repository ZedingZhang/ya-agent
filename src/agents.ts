import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { dataHome } from "./config";
import { LocalWorkspace, type TaskWorkspace } from "./local";
import { parseDocument, SKILL_NAME } from "./skills";

const MAX_AGENTS_PER_ROOT = 32;
const WEB_TOOLS = ["web_search", "web_fetch"];
const READING_TOOLS = ["local_list", "local_read", "local_search"];
const CHANGING_TOOLS = ["local_mkdir", "local_write", "local_edit", "local_move", "local_run"];

/** A subagent that the user or the project describes in a Markdown file. */
export interface AgentProfile {
  name: string;
  description: string;
  instructions: string;
  /** The only tools it may get. It never gets one that the task itself does not have. */
  tools: string[];
}

export function canChange(agent?: AgentProfile): boolean {
  return Boolean(agent?.tools.some((tool) => CHANGING_TOOLS.includes(tool)));
}

export function usesWeb(agent?: AgentProfile): boolean {
  return !agent || agent.tools.some((tool) => WEB_TOOLS.includes(tool));
}

function toolList(value: unknown): string[] | undefined {
  if (value === undefined) return [...READING_TOOLS, ...WEB_TOOLS];
  const names = typeof value === "string" ? value.split(",").map((name) => name.trim()) : value;
  const known = [...READING_TOOLS, ...WEB_TOOLS, ...CHANGING_TOOLS];
  // A misspelled tool must not silently give the agent another scope than its author meant.
  return Array.isArray(names) && names.length && names.every((name) => known.includes(name)) ? names : undefined;
}

/** Reads `agents/<name>.md` in Ya's home and `.agents/agents/<name>.md` in the workspace. Personal agents come first; invalid files are skipped. */
export async function discoverAgents(workspace?: TaskWorkspace, signal?: AbortSignal): Promise<Map<string, AgentProfile>> {
  const agents = new Map<string, AgentProfile>();
  const scan = async (files: TaskWorkspace, root: string): Promise<void> => {
    let entries: { path: string; type: string }[];
    try {
      entries = JSON.parse(await files.list({ path: root }, signal)).entries;
    } catch {
      signal?.throwIfAborted();
      return; // The folder is optional.
    }
    for (const entry of entries.filter(({ path, type }) => type === "file" && path.endsWith(".md")).slice(0, MAX_AGENTS_PER_ROOT)) {
      const name = basename(entry.path, ".md");
      if (name.length > 64 || !SKILL_NAME.test(name) || agents.has(name)) continue;
      try {
        const document = parseDocument(name, JSON.parse(await files.read({ path: join(root, `${name}.md`) }, signal)).content);
        const tools = document && toolList(document.metadata.tools);
        if (tools) agents.set(name, { name, description: document.description, instructions: document.body, tools });
      } catch {
        signal?.throwIfAborted(); // One unreadable file must not hide the others.
      }
    }
  };
  const home = dataHome();
  if (existsSync(join(home, "agents"))) await scan(new LocalWorkspace(home, () => false), "agents");
  if (workspace) {
    await scan(workspace, join(".agents", "agents"));
    workspace.assertAccess();
  }
  return agents;
}
