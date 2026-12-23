import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { dataHome, SESSIONS_DIR } from "./config";
import type { DeepSeekCredential } from "./credentials";
import { startsWithSummary } from "./deepseek";
import { expandHome } from "./fs-utils";
import { isRecord } from "./guards";
import type { HistoryEntry } from "./history";
import type { ChatMessage } from "./types";

const ROLES = ["user", "assistant", "tool"];

export function redactSecrets(message: string, credential?: DeepSeekCredential): string {
  const secret = typeof credential === "string" ? credential.trim() : credential?.token?.trim();
  const clean = secret ? message.split(secret).join("[redacted]") : message;
  // Matches only what can be a token: the arguments of a saved tool call must stay valid JSON.
  return clean.replace(/(Bearer\s+|x-dsh-auth-token\s*[:=]\s*)[\w.~+/=-]{16,}/giu, "$1[redacted]");
}

/** A session belongs to the directory it ran in: the --workspace root, or the current directory. */
export function sessionDirectory(workspace?: string): string {
  return resolve(workspace ? expandHome(workspace) : process.cwd());
}

/** Every saved session, or those of one directory. A file changed since it was listed gets another ID. */
function sessionFiles(directory?: string): Array<HistoryEntry & { path: string; timestamp: number }> {
  const root = join(dataHome(), SESSIONS_DIR);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const prefix = directory === undefined ? "" : `${directoryKey(directory)}.`;
  return names.filter((name) => name.startsWith(prefix) && /\.jsonl?$/u.test(name)).flatMap((name) => {
    const path = join(root, name);
    const file = statSync(path, { throwIfNoEntry: false });
    return file?.isFile() ? [{ path, id: `${name}:${file.mtimeMs}`, timestamp: file.mtimeMs, bytes: file.size }] : [];
  });
}

function directoryKey(directory: string): string {
  return createHash("sha256").update(directory).digest("hex").slice(0, 32);
}

export function sessionEntries(): HistoryEntry[] {
  return sessionFiles().map(({ id, timestamp, bytes }) => ({ id, timestamp, bytes }));
}

export function deleteSessions(ids: readonly string[]): number {
  const selected = sessionFiles().filter(({ id }) => ids.includes(id));
  for (const { path } of selected) rmSync(path, { force: true });
  return selected.length;
}

/** One line of a log. Ya 0.8.0 and earlier kept a whole conversation without tool calls in one such line. */
function readEntry(line: string): ChatMessage[] | undefined {
  try {
    const entry: unknown = JSON.parse(line);
    if (isRecord(entry) && Array.isArray(entry.messages) && entry.messages.every((message) => isRecord(message) && ROLES.includes(message.role as string))) {
      return entry.messages as ChatMessage[];
    }
  } catch { /* A crash can cut the last line short. */ }
  return undefined;
}

/** A CLI conversation in an append-only JSONL file, with one line for each turn. */
export class SessionLog {
  /** What the model sees of the earlier turns, tool calls and results included. */
  messages: ChatMessage[] = [];

  constructor(
    readonly directory: string,
    private readonly path = join(dataHome(), SESSIONS_DIR, `${directoryKey(directory)}.${randomUUID()}.jsonl`),
  ) {}

  /** The session of this directory that was used last. */
  static latest(directory: string): SessionLog | undefined {
    const [file] = sessionFiles(directory).sort((a, b) => b.timestamp - a.timestamp);
    if (!file) return undefined;
    const session = new SessionLog(directory, file.path);
    for (const line of readFileSync(file.path, "utf8").split("\n")) session.add(readEntry(line) ?? []);
    if (!session.messages.length) throw new Error(`The saved session at ${file.path} is unreadable. Run without --continue to start a new one.`);
    return session;
  }

  private add(messages: ChatMessage[]): void {
    // A summary stands in for everything before it.
    this.messages = startsWithSummary(messages) ? messages : [...this.messages, ...messages];
  }

  append(messages: ChatMessage[], credential?: DeepSeekCredential): void {
    this.add(messages);
    const entry = JSON.stringify({ directory: this.directory, updatedAt: new Date().toISOString(), messages },
      (_key, value: unknown) => typeof value === "string" ? redactSecrets(value, credential) : value);
    mkdirSync(join(dataHome(), SESSIONS_DIR), { recursive: true, mode: 0o700 });
    // The line break comes first, so that a line cut short by a crash does not spoil the next one.
    appendFileSync(this.path, `\n${entry}`, { mode: 0o600 });
  }
}
