import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverAgents } from "../src/agents";
import { ModelConfig } from "../src/config";
import { DeepSeekClient, type FetchLike } from "../src/deepseek";
import { LocalWorkspace, type LocalAction } from "../src/local";
import type { UndoStep } from "../src/local-tools";
import { singleAgent } from "../src/orchestrator";
import type { ChatMessage, SubagentProgress, ToolDefinition } from "../src/types";
import { tempHome, type TempHome } from "./helpers";

describe("custom subagents", () => {
  let home: TempHome;
  let root: string;
  const install = (folder: string, name: string, header: string, body = "Work carefully."): void => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${name}.md`), `---\nname: ${name}\ndescription: Does ${name}.\n${header}---\n${body}`);
  };
  const project = (): string => join(root, ".agents", "agents");
  beforeEach(() => {
    home = tempHome();
    root = join(home.path, "repo");
    mkdirSync(root);
  });
  afterEach(() => home.cleanup());

  it("are read from Ya's home and the workspace, read-only by default, and skipped when invalid", async () => {
    install(join(home.path, "agents"), "review", "", "Personal.");
    install(project(), "review", "", "Project.");
    install(project(), "fixer", "tools: local_read, local_edit\n");
    install(project(), "runner", "tools:\n  - local_run\n");
    install(project(), "typo", "tools: local_reed\n");
    install(project(), "Bad Name", "");
    const agents = await discoverAgents(new LocalWorkspace(root, () => false));
    expect([...agents.keys()]).toEqual(["review", "fixer", "runner"]);
    expect(agents.get("review")).toMatchObject({ instructions: "Personal.", tools: ["local_list", "local_read", "local_search", "web_search", "web_fetch"] });
    expect(agents.get("fixer")!.tools).toEqual(["local_read", "local_edit"]);
    expect([...(await discoverAgents()).keys()]).toEqual(["review"]);
  });

  interface Payload { messages: ChatMessage[]; tools?: ToolDefinition[] }
  const names = ({ tools }: Payload): string[] => (tools ?? []).map((tool) => tool.function.name);
  const message = (content: string, ...calls: Array<[string, object]>): Response => Response.json({ choices: [{ message: {
    role: "assistant", content, ...(calls.length ? { tool_calls: calls.map(([name, args], index) => ({ id: `c${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) } : {}),
  } }] });
  /** The main agent makes these task calls once; a subagent writes a file named after its prompt, if it can. */
  const delegate = async (workspace: LocalWorkspace, ...tasks: object[]) => {
    const [main, subagents]: [Payload[], Payload[]] = [[], []];
    const fetcher: FetchLike = async (_url, init) => {
      const payload = JSON.parse(String(init?.body)) as Payload;
      if (names(payload).includes("task")) {
        main.push(payload);
        return main.length === 1 ? message("", ...tasks.map((task): [string, object] => ["task", task])) : message("done");
      }
      subagents.push(payload);
      const last = payload.messages.at(-1)!;
      return last.role === "user" && names(payload).includes("local_write")
        ? message("", ["local_write", { path: `${String(last.content)}.txt`, content: "x" }]) : message("report");
    };
    const progress: SubagentProgress[] = [];
    await singleAgent(new DeepSeekClient("key", fetcher), "go", new ModelConfig(), "auto", undefined, workspace,
      undefined, [], [], undefined, undefined, { onSubagent: (event) => progress.push(event) });
    return { main, subagents, progress, results: main[1]!.messages.filter(({ role }) => role === "tool").map(({ content }) => String(content)) };
  };

  it("get their instructions and only their tools, and change files one after the other with the user's approval", async () => {
    install(project(), "writer", "tools: local_read, local_write\n", "Write one file.");
    const undoSteps: UndoStep[] = [];
    const actions: LocalAction[] = [];
    let open = 0;
    const workspace = new LocalWorkspace(root, async (action) => {
      actions.push(action);
      expect(++open).toBe(1);
      await new Promise((done) => setTimeout(done, 20));
      open -= 1;
      return true;
    }, undefined, { commandsEnabled: true, undoSteps });
    const { main, subagents, progress, results } = await delegate(workspace,
      { description: "Write a", prompt: "a", agent: "writer" }, { description: "Write b", prompt: "b", agent: "writer" });
    expect(JSON.stringify(main[0]!.messages)).toContain("Does writer.");
    expect(names(subagents[0]!)).toEqual(["local_read", "local_write"]);
    expect(subagents[0]!.messages[0]!.content).toContain("Write one file.");
    expect(subagents[0]!.messages[0]!.content).not.toMatch(/todo_write|local_run/u);
    expect(actions).toHaveLength(2);
    expect(["a.txt", "b.txt"].map((name) => readFileSync(join(root, name), "utf8"))).toEqual(["x", "x"]);
    expect(undoSteps).toHaveLength(2);
    expect(progress.map(({ description, status }) => `${description} ${status}`)).toEqual([
      "writer: Write a running", "writer: Write a completed", "writer: Write b running", "writer: Write b completed"]);
    expect(results).toEqual(['{"report":"report"}', '{"report":"report"}']);
  });

  it("cannot change anything in plan mode, and unknown names are an error", async () => {
    install(project(), "writer", "tools: local_read, local_write, local_run\n");
    const workspace = new LocalWorkspace(root, () => true, undefined, { readOnly: true });
    const { subagents, results } = await delegate(workspace, { description: "Write", prompt: "a", agent: "writer" }, { description: "?", prompt: "b", agent: "nobody" });
    expect(subagents.map(names)).toEqual([["local_read"]]);
    expect(results[1]).toContain("Unknown agent. Available: writer");
  });
});
