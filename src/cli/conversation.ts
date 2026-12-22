import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { compactBotHistory } from "../bot-history";
import { dataHome } from "../config";
import { elideOldToolResults } from "../deepseek";
import { atomicWriteFileSync, expandHome } from "../fs-utils";
import { isRecord } from "../guards";
import type { ChatMessage, ConversationMessage } from "../types";

/** Older turns are dropped from the file; the model only sees a compacted recent window anyway. */
export const MAX_SAVED_TURNS = 200;

/** Roughly a third of DeepSeek's 1M-token context, which leaves room for the next turn. */
export const MAX_TRANSCRIPT_CHARS = 600_000;

/**
 * The messages the next chat turn continues from. Past the limit, old tool results go first; then the oldest
 * turns are replaced by the text of the conversation. Both happen rarely, so the prompt cache stays useful.
 */
export function extendTranscript(earlier: ChatMessage[], turn: ChatMessage[], dialogue: ConversationMessage[], limit = MAX_TRANSCRIPT_CHARS): ChatMessage[] {
  const messages = [...earlier, ...turn];
  const size = (message: ChatMessage): number => JSON.stringify(message).length;
  const total = (): number => messages.reduce((sum, message) => sum + size(message), 0);
  if (total() <= limit) return messages;
  elideOldToolResults(messages, limit / 2);
  let left = total();
  if (left <= limit) return messages;
  let start = 0;
  // Only a user message can start the kept part: tool results must stay with their calls.
  while (start < messages.length && (left > limit / 2 || messages[start]!.role !== "user")) left -= size(messages[start++]!);
  return [...compactBotHistory(dialogue, ""), ...messages.slice(start)];
}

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
