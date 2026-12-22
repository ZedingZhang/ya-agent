import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli";
import type { CliIo } from "../src/cli/types";
import type { DeepSeekClient, ModelReply } from "../src/deepseek";
import { LocalWorkspace } from "../src/local";
import { formatTodos, MAX_TODOS, parseTodos, TODO_TOOL, todoHandler, type TodoItem } from "../src/todos";
import type { ToolHandler } from "../src/types";
import { tempHome, type TempHome } from "./helpers";

describe("todo_write", () => {
  it("validates the plan and echoes it back with progress", async () => {
    const shown: TodoItem[][] = [];
    const result = await todoHandler((todos) => shown.push(todos))({ todos: [
      { content: "  Read   the failing test ", status: "completed" },
      { content: "Fix the parser", status: "in_progress" },
      { content: "Run the suite", status: "pending" },
    ] });
    const expected: TodoItem[] = [
      { content: "Read the failing test", status: "completed" },
      { content: "Fix the parser", status: "in_progress" },
      { content: "Run the suite", status: "pending" },
    ];
    expect(JSON.parse(String(result))).toEqual({ status: "ok", completed: 1, total: 3, todos: expected });
    expect(shown).toEqual([expected]);
    expect(formatTodos(expected)).toBe("[x] Read the failing test\n[>] Fix the parser\n[ ] Run the suite");
  });

  it.each([
    [{}, "list"],
    [{ todos: Array.from({ length: MAX_TODOS + 1 }, () => ({ content: "x", status: "pending" })) }, "list"],
    [{ todos: [{ content: " ", status: "pending" }] }, "content"],
    [{ todos: [{ content: "x".repeat(201), status: "pending" }] }, "content"],
    [{ todos: ["step"] }, "content"],
    [{ todos: [{ content: "x", status: "done" }] }, "status"],
    [{ todos: [{ content: "a", status: "in_progress" }, { content: "b", status: "in_progress" }] }, "one todo"],
  ])("rejects an invalid plan %#", (arguments_, message) => {
    expect(() => parseTodos(arguments_ as never)).toThrow(message);
  });

  it("keeps the plan when showing it fails", () => {
    const handler = todoHandler(() => { throw new Error("display gone"); });
    expect(JSON.parse(String(handler({ todos: [] })))).toMatchObject({ status: "ok", total: 0 });
  });

  it("is offered with every local workspace, with or without commands", () => {
    for (const commandsEnabled of [false, true]) {
      const workspace = new LocalWorkspace(process.cwd(), () => false, undefined, { commandsEnabled });
      expect(workspace.tools.map((tool) => tool.function.name)).toContain(TODO_TOOL.function.name);
      expect(workspace.toolHandlers.todo_write).toBeTypeOf("function");
    }
  });
});

class Capture extends Writable {
  output = "";
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: () => void): void {
    this.output += chunk.toString();
    callback();
  }
}

describe("CLI plan display", () => {
  let home: TempHome;
  beforeEach(() => { home = tempHome(); });
  afterEach(() => home.cleanup());

  it("prints each plan update to stderr and keeps the answer on stdout", async () => {
    const workspace = join(home.path, "repo");
    mkdirSync(workspace);
    const client = {
      runWithTools: async (_messages: unknown, _config: unknown, _tokens: number, _tools: unknown, handlers: Record<string, ToolHandler>): Promise<ModelReply> => {
        await handlers.todo_write!({ todos: [{ content: "Inspect \u001b[31mfiles", status: "in_progress" }, { content: "Report", status: "pending" }] });
        await handlers.todo_write!({ todos: [{ content: "Inspect files", status: "completed" }, { content: "Report", status: "completed" }] });
        return { content: "done", toolCalls: [], usage: {}, assistantMessage: { role: "assistant", content: "done" } };
      },
    } as unknown as DeepSeekClient;
    const stdout = new Capture();
    const stderr = new Capture();
    const io: CliIo = { stdin: Object.assign(new PassThrough(), { isTTY: false }), stdout, stderr, prompt: async () => "" };
    const runtime = { loadApiKey: () => "key", loadAccountCredential: () => undefined, createClient: () => client };
    expect(await main(["ask", "--local", "--workspace", workspace, "--no-feedback", "--web", "off", "Summarize"], { io, runtime })).toBe(0);
    expect(stderr.output).toContain("[Plan 0/2]\n  [>] Inspect ");
    expect(stderr.output).not.toContain("\u001b[31m");
    expect(stderr.output).toContain("[Plan 2/2]\n  [x] Inspect files\n  [x] Report\n");
    expect(stdout.output).toContain("done");
    expect(stdout.output).not.toContain("[Plan");
  });
});
