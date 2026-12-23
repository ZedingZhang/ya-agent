import { DEFAULT_OUTPUT_WAIT_SECONDS, MAX_COMMAND_LINES, MAX_COMMAND_TIMEOUT_SECONDS, MAX_OUTPUT_WAIT_SECONDS, type BackgroundCommands, type CommandEvent, type CommandResult } from "./commands";
import { MAX_EDITS } from "./edits";
import { MAX_READ_LINES, MAX_SEARCH_CONTEXT, MAX_SEARCH_RESULTS } from "./local-files";
import type { FileChange } from "./file-diff";
import type { TodoItem } from "./todos";
import type { ChatMessage, ToolDefinition } from "./types";

export interface LocalAction {
  operation: "mkdir" | "write" | "edit" | "move" | "run";
  paths: string[];
  summary: string;
  diff?: string;
  /** Set when a "write" creates the file; its diff then holds the content. */
  newFile?: boolean;
  /** The missing folder that a "write" creates first. */
  newFolder?: string;
  /** The exact command of a "run" action. */
  command?: string;
  background?: boolean;
}

export interface LocalActivity {
  operation: "list" | "read" | "search" | "mkdir" | "write" | "edit" | "move" | "run";
  paths: string[];
  status: "success" | "denied" | "error" | "pending";
  auditWarning?: string;
  auditError?: string;
}

/** "task" approves this action and every later one like it in the same task: any file change, or the same command in the same directory. */
export type ApprovalDecision = boolean | "task" | { /** Not approved: what the user wrote instead. */ reply: string };

/** An object is truthy, so a decision must never be tested for truth alone. */
export function isApproved(decision: ApprovalDecision): decision is true | "task" {
  return decision === true || decision === "task";
}

/** What the model reads after a refusal. */
export function refusal(decision: ApprovalDecision | undefined, reason: string): string {
  return typeof decision === "object" ? `${reason} The user said: ${decision.reply}` : reason;
}

export type LocalConfirmation = (action: LocalAction) => ApprovalDecision | Promise<ApprovalDecision>;
export type LocalActivityObserver = (activity: LocalActivity) => void;

export interface EditResult {
  approved: boolean;
  previous: string;
  content: string;
  count: number;
}

export type ConfirmEdit = (previous: string, content: string, count: number, path: string) => Promise<boolean>;

/** File operations on paths relative to the workspace. Those that change something ask `confirm` first, with the path they really use. */
export interface ScopedFolderIO {
  list(directory: string, signal?: AbortSignal, onResolved?: (path: string) => void): string | Promise<string>;
  read(file: string, signal?: AbortSignal, onResolved?: (path: string) => void): string | Promise<string>;
  /** Returns the image as a data URL. */
  image(file: string, signal?: AbortSignal, onResolved?: (path: string) => void): string | Promise<string>;
  search(directory: string, query: string, signal?: AbortSignal, onResolved?: (path: string) => void, regex?: boolean, glob?: string, context?: number): string | Promise<string>;
  write(file: string, content: string, confirm: (previous: string | undefined, path: string, newFolder?: string) => Promise<boolean>, signal?: AbortSignal): Promise<{ approved: boolean; previous?: string; cleanupWarning?: string }>;
  mkdir(path: string, confirm: (path: string) => Promise<boolean>, signal?: AbortSignal): Promise<boolean>;
  edit(path: string, revision: string, edits: unknown, confirm: ConfirmEdit, signal?: AbortSignal): Promise<EditResult>;
  move(source: string, destination: string, confirm: (source: string, destination: string) => Promise<boolean>, signal?: AbortSignal): Promise<boolean>;
  /** Removes a file that still has this content, or an empty folder without `content`. */
  remove(path: string, content?: string): Promise<boolean>;
}

/** One applied file change, with what is needed to take it back. A move goes from `source` to `path`. */
export interface UndoStep {
  path: string;
  source?: string;
  previous?: string;
  /** What Ya wrote, or undefined for a new folder or a move. */
  content?: string;
}

export interface LocalWorkspaceOptions<Scope extends ScopedFolderIO | undefined = undefined> {
  scopedFolder?: Scope;
  assertAccess?: () => void;
  assertPreviewAccess?: () => void;
  commandsEnabled?: boolean;
  /** Offers only the tools that list, read and search. */
  readOnly?: boolean;
  /** Offers only those of the workspace's tools that are in this list. */
  allowedTools?: readonly string[];
  signal?: AbortSignal;
  onCommandEvent?: (event: CommandEvent) => void;
  onFileChange?: (change: FileChange) => void;
  /** Shows the model's todo_write plan; the tool is offered with every workspace. */
  onTodos?: (todos: TodoItem[]) => void;
  appendAudit?: (record: Record<string, unknown>) => void;
  /** Approvals the user extended to the rest of the task; shared by copies made with withSignal. */
  taskApprovals?: Set<string>;
  /** Revision of each file as the model last saw it; a chat passes one map to all its turns. */
  revisions?: Map<string, string>;
  /** Holds the background commands of a whole chat, which must stop them itself. Otherwise they end with the task. */
  background?: BackgroundCommands;
  /** Collects the results of finished commands. */
  commandResults?: CommandResult[];
  /** Collects the applied file changes for undo(). */
  undoSteps?: UndoStep[];
}

/** Tells the model, in its history, that the user undid its last file changes. */
export function undoNotice(report: string[]): ChatMessage {
  return { role: "user", content: `[Ya: the user undid your last file changes. Read these files again before you rely on their content.]\n${report.join("\n")}` };
}

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required?: string[],
  additionalProperties?: boolean,
): ToolDefinition {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties,
        ...(required ? { required } : {}),
        ...(additionalProperties !== undefined ? { additionalProperties } : {}),
      },
    },
  };
}

export const LOCAL_RUN_TOOL = tool(
  "local_run",
  "Run an approved shell command to check, test, or build the project. Use the syntax of the shell named in your instructions; cmd.exe takes only one line (join steps with &&), and Git Bash needs // before the flags of Windows programs, as in taskkill //F. stdin is closed, so use non-interactive commands. Set background for a server or watcher, and only for those: the call returns after the first seconds, and local_output reads what follows. Returns status, exit code, stdout and stderr tails (64 KiB each), truncation flags and duration. cwd must be inside the workspace; this is not a sandbox. Commands run with the user's permissions after separate approval.",
  {
    command: { type: "string", minLength: 1, maxLength: 8_192, description: `At most ${MAX_COMMAND_LINES} lines, one with cmd.exe. Consecutive blank or whitespace-only lines are refused.` },
    cwd: { type: "string", description: "Working directory relative to the workspace (default: .)." },
    timeout_seconds: { type: "integer", minimum: 1, maximum: MAX_COMMAND_TIMEOUT_SECONDS, description: "Timeout in seconds (default: 120, max: 600). Does not apply in the background." },
    background: { type: "boolean", description: "Keep the command running while you go on. It stops when the task ends, or in an interactive chat when the chat ends." },
  },
  ["command"],
  false,
);

export const LOCAL_OUTPUT_TOOL = tool(
  "local_output",
  "Read what a background command printed since you last read it, with its status and exit code. Set stop to end the command.",
  {
    id: { type: "string", description: "The id that local_run returned." },
    wait_seconds: { type: "integer", minimum: 0, maximum: MAX_OUTPUT_WAIT_SECONDS, description: `Wait up to this long for the command to exit (default: ${DEFAULT_OUTPUT_WAIT_SECONDS}).` },
    stop: { type: "boolean" },
  },
  ["id"],
  false,
);

const pathProperty = { path: { type: "string" } };

export const LOCAL_TOOLS: ToolDefinition[] = [
  tool("local_list", "List up to 200 entries in a directory inside the authorized workspace.", pathProperty),
  tool(
    "local_read",
    `Read a UTF-8 text file up to 1 MiB inside the authorized workspace. Returns exact content. Read a file before editing it. At most ${MAX_READ_LINES} lines or 256 KiB are returned per call; a partial result adds startLine, endLine, totalLines and truncated, so read the rest with offset. A JPEG, PNG, GIF or WebP file is shown to you as an image, if the model supports images. Sensitive files are blocked.`,
    {
      ...pathProperty,
      offset: { type: "integer", minimum: 1, description: "First line to return, counted from 1 (default: 1)." },
      limit: { type: "integer", minimum: 1, maximum: MAX_READ_LINES, description: `Most lines to return (default and max: ${MAX_READ_LINES}).` },
    },
    ["path"],
  ),
  tool(
    "local_search",
    `Search file names and lines of non-sensitive UTF-8 text files inside the authorized workspace; at most ${MAX_SEARCH_RESULTS} results. By default query is a case-insensitive substring. With regex: true it is a case-sensitive regular expression run in linear time: no lookarounds or backreferences, so write [Tt]odo for either case. With glob and no query, lists the matching files. Skips paths matched by .gitignore files at or below the search root, plus node_modules, dist, .next, .venv and __pycache__; choose one of them as path to search inside it.`,
    {
      query: { type: "string" },
      regex: { type: "boolean", description: "Treat query as a regular expression (default: false)." },
      glob: { type: "string", description: "Only search files that match, such as *.ts, src/**/*.test.ts or *.{ts,tsx}. A pattern with / is relative to path." },
      context: { type: "integer", minimum: 0, maximum: MAX_SEARCH_CONTEXT, description: "Lines to show before and after each match (default: 0). text then starts at startLine." },
      ...pathProperty,
    },
  ),
  tool("local_mkdir", "Create one directory inside the workspace. Its parent must already exist. The client asks the user before writing.", pathProperty, ["path"]),
  tool(
    "local_write",
    "Create a non-sensitive UTF-8 text file, or replace an entire non-sensitive file only when explicitly needed. Prefer local_edit for changes to existing files. Missing parent folders are created, except in a desktop folder, where local_mkdir must create them first. The client shows a diff and asks before writing.",
    { ...pathProperty, content: { type: "string" } },
    ["path", "content"],
  ),
  tool(
    "local_edit",
    "Edit an existing non-sensitive writable UTF-8 file with exact old_text/new_text replacements. Read the file first; a file you just wrote or edited needs no new read. Each old_text must occur exactly once in the original file, with enough context to disambiguate, unless replace_all is set; ranges cannot overlap. No fuzzy matching; \\n also matches the line breaks of a CRLF file. A batch is approved and applied as a whole; read-only files and files that changed since you read them are rejected. On conflict, read again and rebuild the edits.",
    {
      ...pathProperty,
      edits: {
        type: "array",
        minItems: 1,
        maxItems: MAX_EDITS,
        items: {
          type: "object",
          properties: {
            old_text: { type: "string", minLength: 1 },
            new_text: { type: "string" },
            replace_all: { type: "boolean", description: "Replace every occurrence, for example to rename something (default: false)." },
          },
          required: ["old_text", "new_text"],
          additionalProperties: false,
        },
      },
    },
    ["path", "edits"],
    false,
  ),
  tool(
    "local_move",
    "Move or rename a non-sensitive file or directory between non-sensitive paths inside the workspace without replacing a destination. The client asks before writing.",
    { source: { type: "string" }, destination: { type: "string" } },
    ["source", "destination"],
  ),
];
