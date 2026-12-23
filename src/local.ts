import { existsSync, linkSync, lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createTwoFilesPatch } from "diff";
import { appendAuditRecord } from "./audit-log";
import { abortable } from "./cancellation";
import {
  BackgroundCommands, DEFAULT_COMMAND_TIMEOUT_SECONDS, DEFAULT_OUTPUT_WAIT_SECONDS, MAX_COMMAND_TIMEOUT_SECONDS, MAX_OUTPUT_WAIT_SECONDS,
  runCommand, validateCommand, type CommandResult,
} from "./commands";
import { BOT_PERMISSIONS_DIR, dataHome } from "./config";
import { textRevision } from "./edits";
import { createFileChange } from "./file-diff";
import { expandHome } from "./fs-utils";
import { errorMessage } from "./guards";
import { readImageUrl } from "./images";
import {
  MAX_SEARCH_CONTEXT, MAX_TEXT_BYTES, isSensitive, listDirectory, outsideWorkspace, physicalWorkspacePath, readText, readWindow, readWindowOptions, searchFiles,
} from "./local-files";
import {
  isApproved, LOCAL_OUTPUT_TOOL, LOCAL_RUN_TOOL, LOCAL_TOOLS, refusal,
  type ApprovalDecision, type ConfirmEdit, type LocalAction, type LocalActivity,
  type LocalActivityObserver, type LocalConfirmation, type LocalWorkspaceOptions, type ScopedFolderIO, type UndoStep,
} from "./local-tools";
import { editText, writeText } from "./publish-edit";
import { TODO_TOOL, todoHandler } from "./todos";
import type { AttachImage, ToolArguments, ToolDefinition, ToolHandler } from "./types";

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
    return scoped.list(this.scopedPath(cwd), this.options.signal, (path) => { resolved = join(this.root, path); }).then(() => {
      this.options.assertAccess?.();
      return resolved;
    });
  }

  private operationSignal(signal?: AbortSignal): AbortSignal | undefined {
    return this.options.signal && signal ? AbortSignal.any([this.options.signal, signal]) : this.options.signal ?? signal;
  }

  private finishReadOnly(operation: "list" | "search", root: string, result: string): string {
    this.activity(operation, [root], "success");
    this.options.assertAccess?.();
    return result;
  }

  list(this: LocalWorkspace<undefined>, arguments_: ToolArguments, signal?: AbortSignal): string;
  list(arguments_: ToolArguments, signal?: AbortSignal): string | Promise<string>;
  list(arguments_: ToolArguments, signal?: AbortSignal): string | Promise<string> {
    let path = this.resolveInput(arguments_.path ?? ".");
    if (isSensitive(path)) throw new Error("Listing sensitive directories is blocked in local mode.");
    const relative = this.relativePath(path);
    if (this.options.scopedFolder) {
      return this.options.scopedFolder.list(this.scopedPath(path), this.operationSignal(signal),
        (resolved) => { path = join(this.root, resolved); }).then((result) => this.finishReadOnly("list", path, result));
    }
    if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`Not a directory: ${path}`);
    return this.finishReadOnly("list", path, listDirectory(path, relative));
  }

  read(this: LocalWorkspace<undefined>, arguments_: ToolArguments, signal?: AbortSignal, attach?: AttachImage): string;
  read(arguments_: ToolArguments, signal?: AbortSignal, attach?: AttachImage): string | Promise<string>;
  read(arguments_: ToolArguments, signal?: AbortSignal, attach?: AttachImage): string | Promise<string> {
    let path = this.resolveInput(arguments_.path);
    const requested = path;
    if (isSensitive(path)) throw new Error("Reading sensitive files is blocked in local mode.");
    if (/\.(?:png|jpe?g|gif|webp)$/iu.test(path)) {
      if (!attach) throw new Error("This model cannot see images. The user can switch to deepseek-flash.");
      const show = (url: string): string => {
        this.options.assertAccess?.();
        attach({ type: "image_url", image_url: { url, detail: "auto" } });
        this.activity("read", [path], "success");
        return JSON.stringify({ path: this.relativePath(path), image: "Shown after the tool results." });
      };
      return this.options.scopedFolder
        ? this.options.scopedFolder.image(this.scopedPath(path), this.operationSignal(signal),
          (resolved) => { path = join(this.root, resolved); }).then(show)
        : show(readImageUrl(path));
    }
    const range = readWindowOptions(arguments_.offset, arguments_.limit);
    const finish = (content: string): string => {
      this.activity("read", [path], "success");
      this.options.assertAccess?.();
      // The revision always covers the whole file, so local_edit works after a partial read.
      return JSON.stringify({ path: this.relativePath(path), ...readWindow(content, range), revision: this.remember(content, requested, path) });
    };
    return this.options.scopedFolder
      ? this.options.scopedFolder.read(this.scopedPath(path), this.operationSignal(signal),
        (resolved) => { path = join(this.root, resolved); }).then(finish)
      : finish(readText(path));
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
    let root = this.resolveInput(arguments_.path ?? ".");
    if (isSensitive(root)) throw new Error("Searching sensitive directories is blocked in local mode.");
    if (this.options.scopedFolder) {
      const active = this.operationSignal(signal);
      return this.options.scopedFolder.search(this.scopedPath(root), query, active,
        (resolved) => { root = join(this.root, resolved); }, regex, glob, context).then((result) => {
        active?.throwIfAborted();
        return this.finishReadOnly("search", root, result);
      });
    }
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`Not a directory: ${root}`);
    const result = this.options.searchFolder
      ? this.options.searchFolder(this.relativePath(root), query, regex, glob, context)
      : searchFiles(root, query, regex, (path) => this.relativePath(path), this.options.assertAccess, undefined, glob, context);
    return this.finishReadOnly("search", root, result);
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
      const confirm = (resolved?: string): Promise<boolean> => {
        if (resolved !== undefined) path = this.approvalPath(resolved);
        return this.confirmed({ operation: "mkdir", paths: [path], summary: `Create directory: ${path}` });
      };
      return this.options.scopedFolder
        ? await this.options.scopedFolder.mkdir(this.scopedPath(path), confirm, this.options.signal)
        : await this.mkdirUnscoped(path, confirm);
    });
    if (approved) this.options.undoSteps?.push({ path });
    return this.finishMutation("mkdir", [path], approved);
  }

  private async mkdirUnscoped(path: string, confirm: () => Promise<boolean>): Promise<boolean> {
    if (existsSync(path)) throw new Error(`Path already exists: ${path}`);
    if (!existsSync(dirname(path)) || !statSync(dirname(path)).isDirectory()) throw new Error("Parent directory does not exist; create it first.");
    if (!await confirm()) return false;
    if (this.resolveInput(path) !== path) throw new Error("Folder changed during approval.");
    mkdirSync(path);
    return true;
  }

  write(arguments_: ToolArguments): Promise<string> {
    return this.waitForMutation(this.applyWrite(arguments_), "write", [arguments_.path]);
  }

  private async applyWrite(arguments_: ToolArguments): Promise<string> {
    let path = this.resolveInput(arguments_.path);
    const requested = path;
    const content = arguments_.content;
    if (typeof content !== "string") throw new Error("Text content is required.");
    const { approved, previous, cleanupWarning } = await this.runAudited<{
      approved: boolean;
      previous?: string;
      cleanupWarning?: string;
    }>("write", () => [path], async () => {
      if (isSensitive(path)) throw new Error("Writing sensitive files is blocked in local mode.");
      if (Buffer.byteLength(content, "utf8") > MAX_TEXT_BYTES) throw new Error("Text content larger than 1 MiB cannot be written.");
      const confirm = async (prior?: string, resolved?: string, newFolder?: string): Promise<boolean> => {
        if (resolved !== undefined) path = this.approvalPath(resolved);
        const action: LocalAction = prior === undefined
          ? { operation: "write", paths: [path], summary: `Create text file: ${path}${newFolder ? `\nCreate missing folder: ${newFolder}` : ""}` }
          : { operation: "write", paths: [path], summary: `Replace text file: ${path}`, diff: limitedDiff(path, prior, content) };
        return this.confirmed(action);
      };
      return this.options.scopedFolder
        ? await this.options.scopedFolder.write(this.scopedPath(path), content, confirm, this.options.signal)
        : await this.writeUnscoped(path, arguments_.path, content, confirm);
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

  /** Approval may take minutes; the path must still lead to the file the user saw. */
  private assertSamePath(input: unknown, path: string): void {
    if (this.resolveInput(input) !== path || this.resolveInput(path) !== path) {
      throw new Error("File changed during approval. Read again before changing it.");
    }
  }

  private async writeUnscoped(
    path: string,
    input: unknown,
    content: string,
    confirm: (previous?: string, resolved?: string, newFolder?: string) => Promise<boolean>,
  ): Promise<{ approved: boolean; previous?: string; cleanupWarning?: string }> {
    if (existsSync(path) && statSync(path).isDirectory()) throw new Error(`Path is a directory: ${path}`);
    const missing: string[] = [];
    let parent = dirname(path);
    for (; !existsSync(parent); parent = dirname(parent)) missing.push(parent);
    if (!statSync(parent).isDirectory()) throw new Error(`Parent path is not a directory: ${parent}`);
    if (missing.some(isSensitive)) throw new Error("Creating sensitive directories is blocked in local mode.");
    const check = (): void => this.assertSamePath(input, path);
    // Linking a new file into place never overwrites one that a concurrent writer created.
    return writeText(path, content, check, async (previous) => {
      if (!await confirm(previous, undefined, missing[0])) return false;
      check();
      if (missing.length) mkdirSync(dirname(path), { recursive: true });
      this.options.undoSteps?.push(...missing.toReversed().map((folder) => ({ path: folder })));
      return true;
    }, linkSync);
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
      const confirm: ConfirmEdit = (prior, next, replacements, resolved) => {
        path = this.approvalPath(resolved);
        return this.confirmed({
          operation: "edit", paths: [path], summary: `Edit text file: ${path} (${replacements} replacements)`,
          diff: limitedDiff(path, prior, next),
        });
      };
      return this.options.scopedFolder
        ? await this.options.scopedFolder.edit(this.scopedPath(path), revision, arguments_.edits, confirm, this.options.signal)
        : await editText(path, revision, arguments_.edits, () => this.assertSamePath(arguments_.path, path),
          (previous, content, count) => confirm(previous, content, count, path));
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
      const confirm = (resolvedSource?: string, resolvedDestination?: string): Promise<boolean> => {
        if (resolvedSource !== undefined && resolvedDestination !== undefined) {
          source = this.approvalPath(resolvedSource);
          destination = this.approvalPath(resolvedDestination);
        }
        return this.confirmed({ operation: "move", paths: [source, destination], summary: `Move: ${source} -> ${destination}` });
      };
      return this.options.scopedFolder
        ? await this.options.scopedFolder.move(this.scopedPath(source), this.scopedPath(destination), confirm, this.options.signal)
        : await this.moveUnscoped(arguments_, source, destination, confirm);
    });
    if (approved) this.options.undoSteps?.push({ path: destination, source });
    return this.finishMutation("move", [source, destination], approved,
      { source: this.relativePath(source), destination: this.relativePath(destination) });
  }

  private async moveUnscoped(arguments_: ToolArguments, source: string, destination: string, confirm: () => Promise<boolean>): Promise<boolean> {
    if (source === this.root || !existsSync(source)) throw new Error(`Source does not exist: ${source}`);
    // Moving a parent of the grant store would also move the authority for future tasks.
    if (existsSync(join(dataHome(), BOT_PERMISSIONS_DIR))) {
      const grants = realpathSync(join(dataHome(), BOT_PERMISSIONS_DIR));
      const fromSource = relative(source, grants);
      if (fromSource !== ".." && !fromSource.startsWith(`..${sep}`) && !isAbsolute(fromSource)) {
        throw new Error("Moving a directory containing bot folder permissions is blocked.");
      }
    }
    if (existsSync(destination)) throw new Error(`Destination already exists: ${destination}`);
    if (!existsSync(dirname(destination)) || !statSync(dirname(destination)).isDirectory()) {
      throw new Error("Destination parent directory does not exist.");
    }
    if (lstatSync(source).isDirectory()) {
      const fromSource = relative(source, destination);
      if (fromSource === "" || (!fromSource.startsWith(`..${sep}`) && fromSource !== ".." && !isAbsolute(fromSource))) {
        throw new Error("Cannot move a directory into itself.");
      }
    }
    if (!await confirm()) return false;
    if (this.resolveInput(arguments_.source) !== source || this.resolveInput(arguments_.destination) !== destination
      || this.resolveInput(source) !== source || this.resolveInput(destination) !== destination) {
      throw new Error("Move paths changed during approval. Request approval again.");
    }
    renameSync(source, destination);
    return true;
  }

  /** Call before a tool with hooks, and the result after them: undo then recognizes a file that a hook reformatted. */
  undoCheckpoint(): () => Promise<void> {
    const steps = this.options.undoSteps ?? [];
    const start = steps.length;
    return async () => {
      for (const step of steps.slice(start)) {
        if (step.content === undefined) continue;
        try { step.content = await this.options.scopedFolder?.read(this.scopedPath(step.path)) ?? readText(step.path); } catch { /* undo() will report that the file changed. */ }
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
    const folder = this.options.scopedFolder;
    if (folder) {
      this.assertAccess();
      // The desktop worker checks the grant and the path, and refuses a path that now leads elsewhere.
      const [name, origin] = [this.scopedPath(path), source && this.scopedPath(source)];
      const undone = origin ? await folder.move(name, origin, async (from, to) => from === name && to === origin)
        : content !== undefined && previous !== undefined
          ? (await folder.write(name, previous, async (current, resolved) => resolved === name && current === content)).approved
          : await folder.remove(name, content);
      if (!undone) throw new Error("it changed after Ya wrote it");
      return;
    }
    const check = (): void => this.assertSamePath(path, path);
    check();
    if (source) {
      if (this.resolveInput(source) !== source || existsSync(source)) throw new Error("the original path is in use");
      renameSync(path, source);
    } else if (content === undefined) {
      rmdirSync(path);
    } else {
      const unchanged = previous === undefined ? existsSync(path) && readText(path) === content
        : (await writeText(path, previous, check, async (current) => current === content, linkSync)).approved;
      if (!unchanged) throw new Error("it changed after Ya wrote it");
      if (previous === undefined) rmSync(path);
    }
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

function limitedDiff(path: string, previous: string, next: string): string {
  const patch = createTwoFilesPatch(path, path, previous, next, "", "", { context: 3 });
  const lines = patch.split(/(?<=\n)/u);
  if (lines.length <= MAX_DIFF_LINES) return patch;
  return `${lines.slice(0, MAX_DIFF_LINES).join("")}... diff truncated ...\n`;
}
