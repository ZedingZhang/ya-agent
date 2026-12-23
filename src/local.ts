import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createTwoFilesPatch } from "diff";
import { appendAuditRecord } from "./audit-log";
import { abortable } from "./cancellation";
import {
  BackgroundCommands, DEFAULT_COMMAND_TIMEOUT_SECONDS, DEFAULT_OUTPUT_WAIT_SECONDS, MAX_COMMAND_TIMEOUT_SECONDS, MAX_OUTPUT_WAIT_SECONDS,
  runCommand, validateCommand, type CommandResult,
} from "./commands";
import { textRevision } from "./edits";
import { createFileChange, MAX_FILE_DIFF_CHARS } from "./file-diff";
import { expandHome } from "./fs-utils";
import { errorMessage } from "./guards";
import {
  MAX_SEARCH_CONTEXT, MAX_TEXT_BYTES, isSensitive, outsideWorkspace, physicalWorkspacePath, readWindow, readWindowOptions,
} from "./local-files";
import {
  isApproved, LOCAL_OUTPUT_TOOL, LOCAL_RUN_TOOL, LOCAL_TOOLS, refusal,
  type ApprovalDecision, type LocalAction, type LocalActivity,
  type LocalActivityObserver, type LocalConfirmation, type LocalWorkspaceOptions, type ScopedFolderIO, type UndoStep,
} from "./local-tools";
import { TODO_TOOL, todoHandler } from "./todos";
import type { AttachImage, ToolArguments, ToolDefinition, ToolHandler } from "./types";
import { WorkspaceFiles } from "./workspace-files";

export {
  AUDIT_LOG_MAX_BYTES, MAX_AUDIT_ARCHIVES, appendAuditRecord, auditHistoryEntries, auditLogFiles,
  auditLogPath, auditLogTotalBytes, clearAuditLogs, deleteAuditHistory, setAuditLogMaxBytesForTesting,
} from "./audit-log";
export {
  MAX_LIST_ENTRIES, MAX_SEARCH_RESULTS, MAX_TEXT_BYTES, isSensitive, listDirectory,
  openRegularFile, physicalWorkspacePath, readOpenedText, readRegularText, searchFiles,
} from "./local-files";
export { LOCAL_RUN_TOOL, LOCAL_TOOLS } from "./local-tools";
export type {
  ApprovalDecision, ConfirmEdit, EditResult, LocalAction, LocalActivity, LocalActivityObserver,
  LocalConfirmation, LocalWorkspaceOptions, ScopedFolderIO,
} from "./local-tools";

export const MAX_DIFF_LINES = 200;

// Task runners accept both the synchronous CLI workspace and desktop folder tools.
export type TaskWorkspace = LocalWorkspace<ScopedFolderIO | undefined>;

export class LocalWorkspace<Scope extends ScopedFolderIO | undefined = undefined> {
  readonly root: string;
  confirm: LocalConfirmation;
  readonly onActivity?: LocalActivityObserver;
  readonly commandResults: CommandResult[];
  private readonly background: BackgroundCommands;
  private readonly taskApprovals: Set<string>;
  /** Changes and commands run one at a time, so this belongs to the current one. */
  private decision?: ApprovalDecision;
  private readonly revisions: Map<string, string>;

  constructor(root: string, confirm: LocalConfirmation, onActivity?: LocalActivityObserver, private readonly options: LocalWorkspaceOptions<Scope> = {}) {
    const expanded = resolve(expandHome(root));
    if (options.scopedFolder) {
      // Desktop workers verify the picker’s canonical root before touching it.
      this.root = expanded;
    } else {
      if (!existsSync(expanded)) throw new Error(`Workspace does not exist: ${expanded}`);
      this.root = realpathSync(expanded);
      if (!statSync(this.root).isDirectory()) throw new Error(`Workspace is not a directory: ${this.root}`);
    }
    this.confirm = confirm;
    this.onActivity = onActivity;
    this.taskApprovals = options.taskApprovals ?? new Set();
    this.revisions = options.revisions ?? new Map();
    this.commandResults = options.commandResults ?? [];
    this.background = options.background ?? new BackgroundCommands();
  }

  get folderScoped(): boolean { return Boolean(this.options.scopedFolder); }

  get commandsEnabled(): boolean { return this.options.commandsEnabled === true; }

  /** Bind cancellation without changing the workspace supplied by the caller. */
  withSignal(signal?: AbortSignal): LocalWorkspace<Scope> {
    if (!signal || signal === this.options.signal) return this;
    return new LocalWorkspace(this.root, this.confirm, this.onActivity, {
      ...this.options,
      taskApprovals: this.taskApprovals,
      revisions: this.revisions,
      signal: this.options.signal ? AbortSignal.any([this.options.signal, signal]) : signal,
    });
  }

  get isReadOnly(): boolean { return this.options.readOnly === true; }

  /** A copy for a subagent. Files it reads do not count as read by the main agent, which must read them before editing. */
  readOnly(): LocalWorkspace<Scope> {
    return new LocalWorkspace(this.root, () => false, this.onActivity, {
      ...this.options, readOnly: true, commandsEnabled: false, taskApprovals: undefined, revisions: undefined,
    });
  }

  /** A copy for a subagent that may change files. Approvals, undo and commands stay those of the task. */
  withTools(allowedTools: readonly string[]): LocalWorkspace<Scope> {
    const commandsEnabled = this.commandsEnabled && allowedTools.includes("local_run");
    return new LocalWorkspace(this.root, this.confirm, this.onActivity, {
      ...this.options, commandsEnabled, allowedTools: commandsEnabled ? [...allowedTools, "local_output"] : allowedTools,
      taskApprovals: this.taskApprovals, revisions: undefined, background: this.background, commandResults: this.commandResults,
    });
  }

  get tools(): ToolDefinition[] {
    const { toolHandlers } = this;
    return [...LOCAL_TOOLS, LOCAL_RUN_TOOL, LOCAL_OUTPUT_TOOL, TODO_TOOL].filter((tool) => Object.hasOwn(toolHandlers, tool.function.name));
  }

  get toolHandlers(): Record<string, ToolHandler> {
    const { allowedTools } = this.options;
    const handlers = this.allToolHandlers();
    return allowedTools ? Object.fromEntries(Object.entries(handlers).filter(([name]) => allowedTools.includes(name))) : handlers;
  }

  private allToolHandlers(): Record<string, ToolHandler> {
    const reading: Record<string, ToolHandler> = {
      local_list: (arguments_, signal) => this.list(arguments_, signal),
      local_read: (arguments_, signal, attach) => this.read(arguments_, signal, attach),
      local_search: (arguments_, signal) => this.search(arguments_, signal),
    };
    if (this.isReadOnly) return reading;
    return {
      ...reading,
      local_mkdir: (arguments_) => this.mkdir(arguments_),
      local_write: (arguments_) => this.write(arguments_),
      local_edit: (arguments_) => this.edit(arguments_),
      local_move: (arguments_) => this.move(arguments_),
      ...(this.commandsEnabled ? {
        local_run: (arguments_: ToolArguments) => this.run(arguments_),
        local_output: (arguments_: ToolArguments) => this.commandOutput(arguments_),
      } : {}),
      todo_write: todoHandler(this.options.onTodos),
    };
  }

  private activity(
    operation: LocalActivity["operation"],
    paths: string[],
    status: LocalActivity["status"],
    auditWarning?: string,
    auditError?: string,
  ): void {
    if (!this.onActivity) return;
    try {
      this.onActivity({
        operation,
        paths: paths.map((path) => this.relativePath(path)),
        status,
        ...(auditWarning ? { auditWarning } : {}),
        ...(auditError ? { auditError } : {}),
      });
    } catch {
      // Presentation observers cannot affect the agent operation.
    }
  }

  private fileChanged(path: string, before: string | undefined, after: string, operation: "write" | "edit"): string | undefined {
    if (!this.options.onFileChange || isSensitive(path) || after.includes("\0")
      || Buffer.from(after, "utf8").toString("utf8") !== after) return undefined;
    try {
      (this.options.assertPreviewAccess ?? this.options.assertAccess)?.();
      const change = createFileChange(this.relativePath(path), before, after, operation);
      this.options.onFileChange(change);
      return change.id;
    } catch {
      // A failed preview or presentation observer must not turn a committed write into an error.
      return undefined;
    }
  }

  assertAccess(): void {
    this.options.assertAccess?.();
    this.options.signal?.throwIfAborted();
  }

  private resolveInput(value: unknown): string {
    this.assertAccess();
    if (typeof value !== "string" || !value.trim()) throw new Error("A non-empty path is required.");
    const expanded = expandHome(value);
    const candidate = resolve(isAbsolute(expanded) ? expanded : join(this.root, expanded));
    if (!this.options.scopedFolder) return physicalWorkspacePath(this.root, candidate);
    if (isAbsolute(expanded)) return candidate; // The worker checks the physical root, including filesystem aliases.
    const fromRoot = relative(this.root, candidate);
    if (outsideWorkspace(fromRoot)) {
      throw new Error("Path must remain inside the authorized workspace.");
    }
    return candidate;
  }

  /** Lets local_edit check for changes since the model last saw a file, without the model repeating its revision. */
  private remember(content: string, ...paths: string[]): string {
    const revision = textRevision(content);
    for (const path of paths) this.revisions.set(path, revision);
    return revision;
  }

  private scopedPath(path: string): string {
    const rel = this.relativePath(path);
    return resolve(this.root, rel) === path && !outsideWorkspace(rel) ? rel : path;
  }

  /** A desktop grant does its file operations in a worker, and the CLI in this process. `inputs` are the paths as the model wrote them. */
  private folder(...inputs: unknown[]): ScopedFolderIO {
    return this.options.scopedFolder ?? new WorkspaceFiles(this.root, (path) => this.resolveInput(path), this.options, inputs);
  }

  private relativePath(path: string): string {
    return relative(this.root, path) || ".";
  }

  private approvalPath(resolved: string): string {
    return this.resolveInput(resolve(this.root, resolved));
  }

  private tryAudit(
    operation: string,
    paths: string[],
    status: string,
    error?: string,
    metadata: Record<string, unknown> = {},
  ): string | undefined {
    const record: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      workspace: this.root,
      operation,
      paths: paths.map((path) => this.relativePath(path)),
      status,
      ...metadata,
    };
    if (error) record.error = error;
    try {
      (this.options.appendAudit ?? appendAuditRecord)(record);
      return undefined;
    } catch (auditError) {
      return errorMessage(auditError);
    }
  }

  private async confirmed(action: LocalAction): Promise<boolean> {
    this.options.signal?.throwIfAborted();
    this.options.assertAccess?.();
    // The user can extend an approval to the rest of the task: any file change, or the same command in the same directory.
    const key = action.operation === "run" ? `run\0${action.paths[0]}\0${action.background ? "background" : ""}\0${action.command}` : "files";
    if (this.taskApprovals.has(key)) return true;
    const decision = this.decision = await abortable(Promise.resolve(this.confirm(action)), this.options.signal);
    this.options.signal?.throwIfAborted();
    this.options.assertAccess?.();
    if (decision === "task") this.taskApprovals.add(key);
    if (isApproved(decision)) return true;
    const auditError = this.tryAudit(action.operation, action.paths, "denied");
    const auditWarning = auditError
      ? `Audit log write failed (${auditError}) while recording the declined ${action.operation} action.`
      : undefined;
    this.activity(action.operation, action.paths, "denied", auditWarning, auditError);
    return false;
  }

  private async runAudited<T>(
    operation: "mkdir" | "write" | "edit" | "move" | "run",
    paths: () => string[],
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const current = paths();
      const primary = errorMessage(error);
      const auditError = this.tryAudit(operation, current, "error", primary);
      const auditWarning = auditError
        ? `Audit log write failed (${auditError}) while recording the ${operation} error.`
        : undefined;
      this.activity(operation, current, "error", auditWarning, auditError);
      if (auditError) {
        throw new Error(`${primary} (Audit log write also failed: ${auditError})`, { cause: error });
      }
      throw error;
    }
  }

  private finishMutation(
    operation: "mkdir" | "write" | "edit" | "move",
    paths: string[],
    approved: boolean,
    payload: Record<string, unknown> = { path: this.relativePath(paths[0]!) },
    metadata?: Record<string, unknown>,
    changeId?: string,
  ): string {
    if (!approved) {
      return JSON.stringify({ status: "denied", operation, path: this.relativePath(paths[0]!), reason: refusal(this.decision, "User declined this action.") });
    }
    const auditError = this.tryAudit(operation, paths, "success", undefined, metadata);
    if (auditError) {
      const auditWarning = `The ${operation} change was already applied on disk, but recording it to the audit log failed (${auditError}). Do not repeat this operation.`;
      this.activity(operation, paths, "success", auditWarning, auditError);
      return JSON.stringify({
        status: "ok",
        operation,
        committed: true,
        audit_logged: false,
        audit_error: auditError,
        warning: auditWarning,
        ...(changeId ? { change_id: changeId } : {}),
        ...payload,
      });
    }
    this.activity(operation, paths, "success");
    return JSON.stringify({ status: "ok", operation, ...payload });
  }

  async run(arguments_: ToolArguments): Promise<string> {
    if (!this.commandsEnabled) throw new Error("Command execution is not enabled for this task.");
    const command = arguments_.command;
    validateCommand(command);
    const timeout = arguments_.timeout_seconds ?? DEFAULT_COMMAND_TIMEOUT_SECONDS;
    if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > MAX_COMMAND_TIMEOUT_SECONDS) {
      throw new Error(`Command timeout must be an integer from 1 to ${MAX_COMMAND_TIMEOUT_SECONDS} seconds.`);
    }
    const { background = false } = arguments_;
    if (typeof background !== "boolean") throw new Error("background must be true or false.");
    if (background) this.background.assertRoom();
    const cwdInput = arguments_.cwd ?? ".";
    const cwd = this.resolveInput(cwdInput);
    const outcome = await this.runAudited("run", () => [cwd], async () => {
      // The CLI checks synchronously, so approval is requested in the same turn as before.
      const checked = this.commandDirectory(cwd);
      const directory = typeof checked === "string" ? checked : await checked;
      const lineCount = command.split("\n").length;
      const action: LocalAction = {
        operation: "run", paths: [cwd], command, ...(background ? { background } : {}),
        summary: `Run command${background ? " in the background" : ""} (${lineCount} ${lineCount === 1 ? "line" : "lines"}):\n${command}\nDirectory: ${cwd}\n${background ? "Runs until it exits or this task or chat ends." : `Timeout: ${timeout}s`}\nRuns with your account permissions and can modify files or access the network.`,
      };
      if (!(await this.confirmed(action))) {
        return { approved: false as const };
      }
      // Approval may take minutes; resolve the original path again before spawning.
      const current = this.resolveInput(cwdInput) === cwd
        ? await Promise.resolve().then(() => this.commandDirectory(cwd)).catch(() => undefined) : undefined;
      if (current !== directory) {
        throw new Error("Command directory changed while awaiting approval. Request approval again.");
      }
      const options = { command, cwd: directory, displayCwd: this.relativePath(cwd), signal: this.options.signal, onEvent: this.options.onCommandEvent };
      if (background) {
        const auditError = this.tryAudit("run", [cwd], "started");
        const id = this.background.start(options, (result) => {
          this.commandResults.push(result);
          this.tryAudit("run", [cwd], result.status, result.error, { exitCode: result.exitCode, durationMs: result.durationMs });
        });
        return { approved: true as const, background: id, auditError };
      }
      const result = await runCommand({ ...options, timeoutSeconds: timeout });
      this.commandResults.push(result);
      return { approved: true as const, result };
    });
    if (!outcome.approved) {
      return JSON.stringify({ status: "denied", command, cwd: this.relativePath(cwd), reason: refusal(this.decision, "User declined this command. It was not executed.") });
    }
    if (outcome.background !== undefined) {
      const auditWarning = outcome.auditError && `The command started, but recording it to the audit log failed (${outcome.auditError}).`;
      this.activity("run", [cwd], "success", auditWarning, outcome.auditError);
      return JSON.stringify({ ...await this.background.read(outcome.background, 2, false, this.options.signal), ...(auditWarning ? { warning: auditWarning } : {}) });
    }
    const { result } = outcome;
    const auditError = this.tryAudit("run", [cwd], result.status, result.error, { exitCode: result.exitCode, durationMs: result.durationMs });
    const auditWarning = auditError ? commandAuditWarning(result.status, auditError) : undefined;
    this.activity("run", [cwd], result.status === "success" ? "success" : "error", auditWarning, auditError);
    return JSON.stringify(auditError
      ? {
          ...result,
          ...(result.status === "success" ? { committed: true } : {}),
          audit_logged: false,
          audit_error: auditError,
          warning: auditWarning,
        }
      : result);
  }

  private async commandOutput({ id, wait_seconds: wait = DEFAULT_OUTPUT_WAIT_SECONDS, stop = false }: ToolArguments): Promise<string> {
    if (typeof id !== "string" || typeof stop !== "boolean") throw new Error("local_output needs an id; stop must be true or false.");
    if (typeof wait !== "number" || !(wait >= 0 && wait <= MAX_OUTPUT_WAIT_SECONDS)) throw new Error(`wait_seconds must be from 0 to ${MAX_OUTPUT_WAIT_SECONDS}.`);
    return JSON.stringify(await this.background.read(id, wait, stop, this.options.signal));
  }

  /** Ends the commands that still run in the background, unless they belong to a longer chat. */
  async stopCommands(): Promise<void> { if (!this.options.background) await this.background.stopAll(); }

  /** The directory a command starts in. A desktop grant checks it through the folder worker, like every file operation. */
  private commandDirectory(cwd: string): string | Promise<string> {
    const scoped = this.options.scopedFolder;
    if (!scoped) {
      if (this.resolveInput(cwd) !== cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`Not a directory: ${cwd}`);
      return cwd;
    }
    let resolved = cwd;
    return Promise.resolve(scoped.list(this.scopedPath(cwd), this.options.signal, (path) => { resolved = join(this.root, path); })).then(() => {
      this.options.assertAccess?.();
      return resolved;
    });
  }

  /** Runs an operation that only reads. `finish` gets the path that it really used, at once in the CLI. */
  private reading(
    path: string, signal: AbortSignal | undefined,
    work: (folder: ScopedFolderIO, name: string, signal: AbortSignal | undefined, onResolved: (path: string) => void) => string | Promise<string>,
    finish: (result: string, path: string) => string,
  ): string | Promise<string> {
    const active = this.options.signal && signal ? AbortSignal.any([this.options.signal, signal]) : this.options.signal ?? signal;
    const result = work(this.folder(), this.scopedPath(path), active, (resolved) => { path = join(this.root, resolved); });
    return typeof result === "string" ? finish(result, path) : result.then((value) => finish(value, path));
  }

  private finishReadOnly(operation: "list" | "search", root: string, result: string): string {
    this.activity(operation, [root], "success");
    this.options.assertAccess?.();
    return result;
  }

  list(this: LocalWorkspace<undefined>, arguments_: ToolArguments, signal?: AbortSignal): string;
  list(arguments_: ToolArguments, signal?: AbortSignal): string | Promise<string>;
  list(arguments_: ToolArguments, signal?: AbortSignal): string | Promise<string> {
    const path = this.resolveInput(arguments_.path ?? ".");
    if (isSensitive(path)) throw new Error("Listing sensitive directories is blocked in local mode.");
    return this.reading(path, signal, (folder, ...rest) => folder.list(...rest), (result, resolved) => this.finishReadOnly("list", resolved, result));
  }

  read(this: LocalWorkspace<undefined>, arguments_: ToolArguments, signal?: AbortSignal, attach?: AttachImage): string;
  read(arguments_: ToolArguments, signal?: AbortSignal, attach?: AttachImage): string | Promise<string>;
  read(arguments_: ToolArguments, signal?: AbortSignal, attach?: AttachImage): string | Promise<string> {
    const requested = this.resolveInput(arguments_.path);
    if (isSensitive(requested)) throw new Error("Reading sensitive files is blocked in local mode.");
    if (/\.(?:png|jpe?g|gif|webp)$/iu.test(requested)) {
      if (!attach) throw new Error("This model cannot see images. The user can switch to deepseek-flash.");
      return this.reading(requested, signal, (folder, ...rest) => folder.image(...rest), (url, path) => {
        this.options.assertAccess?.();
        attach({ type: "image_url", image_url: { url, detail: "auto" } });
        this.activity("read", [path], "success");
        return JSON.stringify({ path: this.relativePath(path), image: "Shown after the tool results." });
      });
    }
    const range = readWindowOptions(arguments_.offset, arguments_.limit);
    return this.reading(requested, signal, (folder, ...rest) => folder.read(...rest), (content, path) => {
      this.activity("read", [path], "success");
      this.options.assertAccess?.();
      // The revision always covers the whole file, so local_edit works after a partial read.
      return JSON.stringify({ path: this.relativePath(path), ...readWindow(content, range), revision: this.remember(content, requested, path) });
    });
  }

  search(this: LocalWorkspace<undefined>, arguments_: ToolArguments, signal?: AbortSignal): string;
  search(arguments_: ToolArguments, signal?: AbortSignal): string | Promise<string>;
  search(arguments_: ToolArguments, signal?: AbortSignal): string | Promise<string> {
    const { query = "", glob, context = 0 } = arguments_;
    if (glob !== undefined && (typeof glob !== "string" || !glob.trim())) throw new Error("glob must be a non-empty string.");
    if (typeof query !== "string" || (!query.trim() && (query || glob === undefined))) throw new Error("A non-empty search query is required.");
    if (arguments_.regex !== undefined && typeof arguments_.regex !== "boolean") throw new Error("regex must be true or false.");
    const regex = arguments_.regex === true;
    if (typeof context !== "number" || !Number.isInteger(context) || context < 0 || context > MAX_SEARCH_CONTEXT) {
      throw new Error(`context must be an integer from 0 to ${MAX_SEARCH_CONTEXT}.`);
    }
    const root = this.resolveInput(arguments_.path ?? ".");
    if (isSensitive(root)) throw new Error("Searching sensitive directories is blocked in local mode.");
    return this.reading(root, signal, (folder, name, active, onResolved) => folder.search(name, query, active, onResolved, regex, glob, context),
      (result, resolved) => this.finishReadOnly("search", resolved, result));
  }

  // Keep observing the approved operation after a slow mount has outlived
  // cancellation. Its own callbacks still report the actual outcome.
  private waitForMutation(work: Promise<string>, operation: LocalActivity["operation"], inputs: unknown[]): Promise<string> {
    const signal = this.options.signal;
    if (!this.options.scopedFolder || !signal) return work;
    return new Promise((resolveWork, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const stop = (): void => {
        timer = setTimeout(() => {
          const paths = inputs.filter((value): value is string => typeof value === "string")
            .map((value) => resolve(this.root, expandHome(value)));
          this.activity(operation, paths, "pending");
          reject(new Error("Stopped waiting for an approved file operation. Its outcome is pending."));
        }, 1_000);
      };
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
      const cleanup = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      };
      work.then((value) => { cleanup(); resolveWork(value); }, (error: unknown) => { cleanup(); reject(error); });
    });
  }

  mkdir(arguments_: ToolArguments): Promise<string> {
    return this.waitForMutation(this.applyMkdir(arguments_), "mkdir", [arguments_.path]);
  }

  private async applyMkdir(arguments_: ToolArguments): Promise<string> {
    let path = this.resolveInput(arguments_.path);
    const approved = await this.runAudited("mkdir", () => [path], async () => {
      if (isSensitive(path)) throw new Error("Creating sensitive directories is blocked in local mode.");
      return this.folder().mkdir(this.scopedPath(path), (resolved) => {
        path = this.approvalPath(resolved);
        return this.confirmed({ operation: "mkdir", paths: [path], summary: `Create directory: ${path}` });
      }, this.options.signal);
    });
    if (approved) this.options.undoSteps?.push({ path });
    return this.finishMutation("mkdir", [path], approved);
  }

  write(arguments_: ToolArguments): Promise<string> {
    return this.waitForMutation(this.applyWrite(arguments_), "write", [arguments_.path]);
  }

  private async applyWrite(arguments_: ToolArguments): Promise<string> {
    let path = this.resolveInput(arguments_.path);
    const requested = path;
    const content = arguments_.content;
    if (typeof content !== "string") throw new Error("Text content is required.");
    const { approved, previous, cleanupWarning } = await this.runAudited("write", () => [path], async () => {
      if (isSensitive(path)) throw new Error("Writing sensitive files is blocked in local mode.");
      if (Buffer.byteLength(content, "utf8") > MAX_TEXT_BYTES) throw new Error("Text content larger than 1 MiB cannot be written.");
      return this.folder(arguments_.path).write(this.scopedPath(path), content, (prior, resolved, newFolder) => {
        path = this.approvalPath(resolved);
        return this.confirmed(prior === undefined
          ? { operation: "write", paths: [path], summary: `Create text file: ${path}${newFolder ? `\nCreate missing folder: ${newFolder}` : ""}`,
            diff: limitedDiff(path, undefined, content), newFile: true, ...(newFolder ? { newFolder } : {}) }
          : { operation: "write", paths: [path], summary: `Replace text file: ${path}`, diff: limitedDiff(path, prior, content) });
      }, this.options.signal);
    });
    if (approved) {
      this.remember(content, requested, path);
      this.options.undoSteps?.push({ path, previous, content });
    }
    const changeId = approved ? this.fileChanged(path, previous, content, "write") : undefined;
    return this.finishMutation(
      "write",
      [path],
      approved,
      // The revision lets the model edit the file it just wrote without reading it again.
      { path: this.relativePath(path), revision: textRevision(content), ...(cleanupWarning ? { cleanup_warning: cleanupWarning } : {}) },
      cleanupWarning ? { cleanupWarning } : undefined,
      changeId,
    );
  }

  edit(arguments_: ToolArguments): Promise<string> {
    return this.waitForMutation(this.applyEdit(arguments_), "edit", [arguments_.path]);
  }

  private async applyEdit(arguments_: ToolArguments): Promise<string> {
    let path = this.resolveInput(arguments_.path);
    const requested = path;
    const { approved, previous, content, count } = await this.runAudited("edit", () => [path], async () => {
      const revision = arguments_.expected_revision ?? this.revisions.get(requested);
      if (isSensitive(path)) throw new Error("Editing sensitive files is blocked in local mode.");
      if (typeof revision !== "string" || !/^[a-f0-9]{64}$/u.test(revision)) {
        throw new Error("Read the file with local_read before editing it.");
      }
      return this.folder(arguments_.path).edit(this.scopedPath(path), revision, arguments_.edits, (prior, next, replacements, resolved) => {
        path = this.approvalPath(resolved);
        return this.confirmed({
          operation: "edit", paths: [path], summary: `Edit text file: ${path} (${replacements} replacements)`,
          diff: limitedDiff(path, prior, next),
        });
      }, this.options.signal);
    });
    if (approved) {
      this.remember(content, requested, path);
      this.options.undoSteps?.push({ path, previous, content });
    }
    const changeId = approved ? this.fileChanged(path, previous, content, "edit") : undefined;
    return this.finishMutation("edit", [path], approved,
      { path: this.relativePath(path), applied_edits: count, revision: textRevision(content) }, { replacements: count }, changeId);
  }

  move(arguments_: ToolArguments): Promise<string> {
    return this.waitForMutation(this.applyMove(arguments_), "move", [arguments_.source, arguments_.destination]);
  }

  private async applyMove(arguments_: ToolArguments): Promise<string> {
    let source = this.resolveInput(arguments_.source);
    let destination = this.resolveInput(arguments_.destination);
    const approved = await this.runAudited("move", () => [source, destination], async () => {
      if (isSensitive(source) || isSensitive(destination)) {
        throw new Error("Moving sensitive files or directories is blocked in local mode.");
      }
      return this.folder(arguments_.source, arguments_.destination).move(this.scopedPath(source), this.scopedPath(destination), (from, to) => {
        source = this.approvalPath(from);
        destination = this.approvalPath(to);
        return this.confirmed({ operation: "move", paths: [source, destination], summary: `Move: ${source} -> ${destination}` });
      }, this.options.signal);
    });
    if (approved) this.options.undoSteps?.push({ path: destination, source });
    return this.finishMutation("move", [source, destination], approved,
      { source: this.relativePath(source), destination: this.relativePath(destination) });
  }

  /** Call before a tool with hooks, and the result after them: undo then recognizes a file that a hook reformatted. */
  undoCheckpoint(): () => Promise<void> {
    const steps = this.options.undoSteps ?? [];
    const start = steps.length;
    return async () => {
      for (const step of steps.slice(start)) {
        if (step.content === undefined) continue;
        try { step.content = await this.folder().read(this.scopedPath(step.path)); } catch { /* undo() will report that the file changed. */ }
      }
    };
  }

  /** Takes changes back, newest first, and reports each one. Anything that changed since stays as it is. */
  async undo(steps: UndoStep[]): Promise<string[]> {
    const report: string[] = [];
    for (const step of steps.toReversed()) {
      const { path, source } = step;
      const name = this.relativePath(path);
      this.revisions.delete(path);
      let error: string | undefined;
      try {
        await this.undoStep(step);
        report.push(source ? `Moved back: ${name} -> ${this.relativePath(source)}` : `${step.previous === undefined ? "Removed" : "Restored"}: ${name}`);
      } catch (reason) {
        error = errorMessage(reason);
        report.push(`Not undone: ${name} (${error})`);
      }
      this.tryAudit("undo", source ? [path, source] : [path], error ? "error" : "success", error);
    }
    return report;
  }

  private async undoStep({ path, source, previous, content }: UndoStep): Promise<void> {
    this.assertAccess();
    // The folder checks its access and the path, and a path that now leads elsewhere is refused.
    const [folder, name] = [this.folder(), this.scopedPath(path)];
    const same = (resolved: string, expected: string): boolean => resolve(this.root, resolved) === expected;
    const undone = source ? await folder.move(name, this.scopedPath(source), async (from, to) => same(from, path) && same(to, source))
      : content !== undefined && previous !== undefined
        ? (await folder.write(name, previous, async (current, resolved) => same(resolved, path) && current === content)).approved
        : await folder.remove(name, content);
    if (!undone) throw new Error("it changed after Ya wrote it");
  }
}

function commandAuditWarning(status: CommandResult["status"], auditError: string): string {
  switch (status) {
    case "success":
      return `The command succeeded, but recording it to the audit log failed (${auditError}). Do not repeat this command solely because audit logging failed.`;
    case "failed":
      return `The command exited with an error, and recording the outcome to the audit log failed (${auditError}). Check the workspace before retrying.`;
    case "timed_out":
      return `The command timed out, and recording the outcome to the audit log failed (${auditError}). Check the workspace before retrying.`;
    case "cancelled":
      return `The command was cancelled, and recording the outcome to the audit log failed (${auditError}). Check the workspace before retrying.`;
    case "error":
      return `The command encountered an execution error, and recording the outcome to the audit log failed (${auditError}).`;
  }
}

function limitedDiff(path: string, previous: string | undefined, next: string): string {
  const patch = createTwoFilesPatch(previous === undefined ? "/dev/null" : path, path, previous ?? "", next, "", "", { context: 3 });
  const lines = patch.split(/(?<=\n)/u);
  if (lines.length <= MAX_DIFF_LINES && patch.length <= MAX_FILE_DIFF_CHARS) return patch;
  const shown = lines.slice(0, MAX_DIFF_LINES).join("").slice(0, MAX_FILE_DIFF_CHARS);
  return `${shown}${shown.endsWith("\n") ? "" : "\n"}... diff truncated ...\n`;
}
