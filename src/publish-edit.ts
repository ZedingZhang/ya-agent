import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, openSync, renameSync, rmSync, writeFileSync, type BigIntStats, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { errorMessage } from "./guards";

export interface PublishEditOptions {
  /** Remove the staging entry after `publish` succeeds (for publishers like `linkSync` that leave the stage path behind). */
  cleanupStageAfterPublish?: boolean;
  /** Number of post-publish stage cleanup attempts before returning a warning. */
  cleanupAttempts?: number;
}

export interface PublishEditResult {
  cleanupWarning?: string;
}

/** Stage next to the original so that publication replaces the whole file atomically. */
export function publishEdit(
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
