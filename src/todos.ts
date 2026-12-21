import type { ToolArguments, ToolDefinition } from "./types";

export const TODO_STATUSES = ["pending", "in_progress", "completed"] as const;
export type TodoStatus = typeof TODO_STATUSES[number];
export interface TodoItem { content: string; status: TodoStatus }

export const MAX_TODOS = 30;
const MAX_TODO_CHARS = 200;

export const TODO_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "todo_write",
    description: `Keep a short plan for a multi-step task. Send the whole list each time (it replaces the previous one): at most ${MAX_TODOS} items, each a short imperative step. Keep exactly one item in_progress while working, mark an item completed as soon as it is done, and add or drop items when the plan changes. Skip it for one-step requests. The user sees the list.`,
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          maxItems: MAX_TODOS,
          items: {
            type: "object",
            properties: {
              content: { type: "string", minLength: 1, maxLength: MAX_TODO_CHARS },
              status: { type: "string", enum: [...TODO_STATUSES] },
            },
            required: ["content", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["todos"],
      additionalProperties: false,
    },
  },
};

export function parseTodos(arguments_: ToolArguments): TodoItem[] {
  const { todos } = arguments_;
  if (!Array.isArray(todos) || todos.length > MAX_TODOS) throw new Error(`todos must be a list of at most ${MAX_TODOS} items.`);
  const items = todos.map((todo): TodoItem => {
    const content = typeof todo === "object" && todo !== null ? (todo as Record<string, unknown>).content : undefined;
    const status = typeof todo === "object" && todo !== null ? (todo as Record<string, unknown>).status : undefined;
    if (typeof content !== "string" || !content.trim() || content.length > MAX_TODO_CHARS) {
      throw new Error(`Each todo needs content of 1 to ${MAX_TODO_CHARS} characters.`);
    }
    if (!TODO_STATUSES.includes(status as TodoStatus)) throw new Error(`Todo status must be one of ${TODO_STATUSES.join(", ")}.`);
    return { content: content.replace(/\s+/gu, " ").trim(), status: status as TodoStatus };
  });
  if (items.filter((item) => item.status === "in_progress").length > 1) throw new Error("Keep at most one todo in_progress.");
  return items;
}

/** Validates the plan, shows it to the user and echoes it back so the model keeps its own progress in view. */
export function todoHandler(onTodos?: (todos: TodoItem[]) => void) {
  return (arguments_: ToolArguments): string => {
    const todos = parseTodos(arguments_);
    try { onTodos?.(todos); } catch { /* Display problems must not fail the model's plan. */ }
    const done = todos.filter((todo) => todo.status === "completed").length;
    return JSON.stringify({ status: "ok", completed: done, total: todos.length, todos });
  };
}

/** Plain-text checklist for terminals and logs. */
export function formatTodos(todos: TodoItem[]): string {
  const mark: Record<TodoStatus, string> = { completed: "[x]", in_progress: "[>]", pending: "[ ]" };
  return todos.map((todo) => `${mark[todo.status]} ${todo.content}`).join("\n");
}
