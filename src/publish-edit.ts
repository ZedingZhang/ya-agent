import { randomUUID } from "node:crypto";
import {
  accessSync, closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, openSync, renameSync, rmSync, writeFileSync, type BigIntStats, type Stats,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { applyTextEdits, textRevision } from "./edits";
import { errorMessage } from "./guards";
import { MAX_TEXT_BYTES, openRegularFile, readOpenedText } from "./local-files";
import type { EditResult } from "./local-tools";

interface PublishEditOptions {
  /** Remove the staging entry after `publish` succeeds (for publishers like `linkSync` that leave the stage path behind). */
  cleanupStageAfterPublish?: boolean;
  /** Number of post-publish stage cleanup attempts before returning a warning. */
  cleanupAttempts?: number;
}

interface PublishEditResult {
  cleanupWarning?: string;
}

/** Stage next to the original so that publication replaces the whole file atomically. */
function publishEdit(
  path: string,
  content: string,
  identity: Pick<Stats, "uid" | "gid" | "mode"> | undefined,
  checkUnchanged: () => void,
  publish: (stage: string, destination: string) => void = renameSync,
  options: PublishEditOptions = {},
): PublishEditResult {
  const temporary = join(dirname(path), `.ya-edit-${randomUUID()}.tmp`);
  let descriptor: number | undefined = openSync(temporary, "wx", identity ? 0o600 : 0o666);
  let staged: BigIntStats | undefined;
  let published = false;
  let cleanupWarning: string | undefined;
  const closeStage = (): void => {
    if (descriptor === undefined) return;
    closeSync(descriptor);
    descriptor = undefined;
  };
  const isStagedEntry = (): boolean => {
    if (!staged) return false;
    const entry = lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
    return Boolean(entry?.isFile() && entry.dev === staged.dev && entry.ino === staged.ino);
  };
  const cleanupStageAfterPublish = (): string | undefined => {
    const attempts = Math.max(1, options.cleanupAttempts ?? 2);
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        if (!isStagedEntry()) return undefined;
        rmSync(temporary, { force: true });
        if (!isStagedEntry()) return undefined;
      } catch (error) {
        lastError = error;
      }
    }
    try {
      if (!isStagedEntry()) return undefined;
    } catch (error) {
      lastError = error;
    }
    const detail = lastError !== undefined ? `: ${errorMessage(lastError)}` : "";
    return `File was written, but temporary staging file ${basename(temporary)} could not be removed${detail}`;
  };
  try {
    staged = fstatSync(descriptor, { bigint: true });
    writeFileSync(descriptor, content, "utf8");
    // A rename publishes a new inode. Restore the original owner and group
    // only when they differ, since even an unnecessary chown can be denied.
    if (identity && (Number(staged.uid) !== identity.uid || Number(staged.gid) !== identity.gid)) {
      try {
        fchownSync(descriptor, identity.uid, identity.gid);
      } catch {
        throw new Error(`Cannot preserve the owner of ${path}. The edit was not applied; ask the user to change its owner.`);
      }
    }
    if (identity) fchmodSync(descriptor, identity.mode & 0o777);
    fsyncSync(descriptor);
    checkUnchanged();
    // Windows can refuse a rename while the source handle is open.
    if (process.platform === "win32") closeStage();
    if (!isStagedEntry()) throw new Error("The staged edit changed before publication.");
    publish(temporary, path);
    published = true;
    closeStage();
    if (options.cleanupStageAfterPublish) {
      cleanupWarning = cleanupStageAfterPublish();
    }
  } finally {
    try {
      if (process.platform === "win32") closeStage();
      if (!published && isStagedEntry()) rmSync(temporary, { force: true });
    } finally { closeStage(); }
  }
  return cleanupWarning ? { cleanupWarning } : {};
}

function snapshot(name: string): { stat: BigIntStats; content: string } {
  const fd = openRegularFile(name, constants.O_RDWR);
  try {
    // Filesystem IDs can exceed Number.MAX_SAFE_INTEGER on Windows.
    return { stat: fstatSync(fd, { bigint: true }), content: readOpenedText(fd) };
  } finally { closeSync(fd); }
}

/**
 * Remembers an existing file, so that an approved change never replaces content the user did not see.
 * No handle stays open meanwhile: on Windows it would block other edits and folder renames.
 * `check` throws once the path may no longer be used.
 */
function existingText(name: string, operation: "write" | "edit", check: () => void) {
  // Publishing replaces the file, and a rename needs only directory write permission, so without
  // these checks Ya would silently rewrite files the user marked read-only.
  try {
    accessSync(name, constants.W_OK);
  } catch (error) {
    if (!lstatSync(name, { throwIfNoEntry: false })) throw error;
    throw new Error(`Read-only files cannot be ${operation === "write" ? "written" : "edited"}: ${name}. Ask the user to change its permissions.`);
  }
  const { stat, content: previous } = snapshot(name);
  if (!stat.ino) throw new Error(`Cannot verify file identity: ${name}`);
  const checkUnchanged = (): void => {
    check();
    let current: ReturnType<typeof snapshot> | undefined;
    try { current = snapshot(name); } catch { /* A file that can no longer be read has changed. */ }
    if (operation === "write" && current && current.stat.nlink > 1n) {
      throw new Error("Use local_edit to replace a hard-linked file without altering its other links.");
    }
    if (!current || current.content !== previous || (["dev", "ino", "mode", "uid", "gid"] as const).some((key) => current.stat[key] !== stat[key])) {
      throw new Error("File changed during approval. Read again before changing it.");
    }
  };
  checkUnchanged();
  const replace = (content: string): void => {
    checkUnchanged();
    publishEdit(name, content, { uid: Number(stat.uid), gid: Number(stat.gid), mode: Number(stat.mode) }, checkUnchanged);
  };
  return { previous, replace };
}

/** Creates or replaces a text file after approval. `publishNew` must fail if the destination exists. */
export async function writeText(
  name: string,
  content: string,
  check: () => void,
  confirm: (previous?: string) => Promise<boolean>,
  publishNew: (stage: string, destination: string) => void,
): Promise<{ approved: boolean; previous?: string; cleanupWarning?: string }> {
  if (lstatSync(name, { throwIfNoEntry: false })) {
    const { previous, replace } = existingText(name, "write", check);
    const approved = await confirm(previous);
    if (approved) replace(content);
    return { approved, previous };
  }
  const checkAbsent = (): void => {
    check();
    if (lstatSync(name, { throwIfNoEntry: false })) throw new Error("File changed during approval. Read again before changing it.");
  };
  checkAbsent();
  if (!await confirm()) return { approved: false };
  checkAbsent();
  return { approved: true, ...publishEdit(name, content, undefined, checkAbsent, publishNew, { cleanupStageAfterPublish: true }) };
}

/** Applies exact replacements after approval, if the file still has the revision they were written for. */
export async function editText(
  name: string,
  revision: string,
  edits: unknown,
  check: () => void,
  confirm: (previous: string, content: string, count: number) => Promise<boolean>,
): Promise<EditResult> {
  const { previous, replace } = existingText(name, "edit", check);
  if (textRevision(previous) !== revision) throw new Error("File revision changed. Read again before editing.");
  const { content, count } = applyTextEdits(previous, edits, MAX_TEXT_BYTES);
  const approved = await confirm(previous, content, count);
  if (approved) replace(content);
  return { approved, previous, content, count };
}
