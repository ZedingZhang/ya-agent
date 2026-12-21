import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { dataHome } from "../config";
import { atomicWriteFileSync, expandHome } from "../fs-utils";
import { isRecord } from "../guards";
import type { ConversationMessage } from "../types";

/** Older turns are dropped from the file; the model only sees a compacted recent window anyway. */
export const MAX_SAVED_TURNS = 200;

/** A conversation belongs to the directory it ran in: the --workspace root, or the current directory. */
export function conversationDirectory(workspace?: string): string {
  return resolve(workspace ? expandHome(workspace) : process.cwd());
}

export function conversationPath(directory: string): string {
  const key = createHash("sha256").update(directory).digest("hex").slice(0, 32);
  return join(dataHome(), "cli-conversations", `${key}.json`);
}

export function loadConversation(directory: string): ConversationMessage[] {
  let text: string;
  try {
    text = readFileSync(conversationPath(directory), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const stored: unknown = JSON.parse(text);
  const messages = isRecord(stored) ? stored.messages : undefined;
  if (!Array.isArray(messages) || !messages.every((message) => isRecord(message)
    && (message.role === "user" || message.role === "assistant") && typeof message.content === "string")) {
    throw new Error(`The saved conversation at ${conversationPath(directory)} is unreadable. Run without --continue to start a new one.`);
  }
  return messages.map(({ role, content }) => ({ role, content }) as ConversationMessage);
}

export function saveConversation(directory: string, messages: ConversationMessage[]): void {
  const path = conversationPath(directory);
  if (!messages.length) {
    rmSync(path, { force: true });
    return;
  }
  const kept = messages.slice(-2 * MAX_SAVED_TURNS);
  atomicWriteFileSync(path, `${JSON.stringify({ directory, updatedAt: new Date().toISOString(), messages: kept })}\n`, { mode: 0o600, dirMode: 0o700 });
}
