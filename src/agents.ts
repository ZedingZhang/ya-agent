import type { TaskWorkspace } from "./local";
import { discover, parseDocument } from "./skills";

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
export function discoverAgents(workspace?: TaskWorkspace, signal?: AbortSignal): Promise<Map<string, AgentProfile>> {
  return discover("agents", ".md", [".agents"], workspace, signal, async (files, path, name) => {
    const document = parseDocument(name, JSON.parse(await files.read({ path }, signal)).content);
    const tools = document && toolList(document.metadata.tools);
    return tools && { name, description: document.description, instructions: document.body, tools };
  });
}
