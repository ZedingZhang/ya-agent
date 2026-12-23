import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setFlagsFromString } from "node:v8";
import { BOT_PERMISSIONS_DIR, SESSIONS_DIR } from "./config";

export const MAX_TEXT_BYTES = 1024 * 1024;
export const MAX_LIST_ENTRIES = 200;
export const MAX_SEARCH_RESULTS = 100;
export const MAX_SEARCH_CONTEXT = 5;
/** Text of all results together, so that context lines cannot flood the model's context. */
const MAX_SEARCH_CHARS = 64 * 1024;
const MAX_SEARCH_LINE_CHARS = 400;
export const MAX_READ_LINES = 2_000;
export const MAX_READ_CHARS = 256 * 1024;

/** Validates local_read offset (1-based first line) and limit (line count) before any file is opened. */
export function readWindowOptions(offset: unknown, limit: unknown): { offset: number; limit: number } {
  const value = (input: unknown, name: string, fallback: number, max: number): number => {
    if (input === undefined || input === null) return fallback;
    if (typeof input !== "number" || !Number.isInteger(input) || input < 1 || input > max) {
      throw new Error(`${name} must be an integer from 1 to ${max}.`);
    }
    return input;
  };
  return { offset: value(offset, "offset", 1, Number.MAX_SAFE_INTEGER), limit: value(limit, "limit", MAX_READ_LINES, MAX_READ_LINES) };
}

/** Returns the requested lines of `content`; a whole small file keeps the original `{ content }` shape. */
export function readWindow(content: string, { offset, limit }: { offset: number; limit: number }): Record<string, unknown> {
  const lines = content.split(/(?<=\n)/u);
  const totalLines = content ? lines.length : 0;
  const parts: string[] = [];
  let chars = 0;
  let lineCut = false;
  for (let index = offset - 1; index < totalLines && parts.length < limit; index += 1) {
    const line = lines[index]!;
    if (chars + line.length > MAX_READ_CHARS) {
      // Always make progress, even through one very long line.
      if (!parts.length) {
        parts.push(line.slice(0, MAX_READ_CHARS));
        lineCut = true;
      }
      break;
    }
    parts.push(line);
    chars += line.length;
  }
  const window = parts.join("");
  if (offset === 1 && window === content) return { content };
  const endLine = offset + parts.length - 1;
  return { content: window, startLine: offset, endLine, totalLines, truncated: lineCut || endLine < totalLines };
}

// Never descended into unless chosen as the search root; .gitignore rules add to these.
const EXCLUDED_SEARCH_DIRECTORIES = new Set(["node_modules", "dist", ".next", ".venv", "__pycache__"]);
const MAX_PATTERN_CHARS = 500;
const MAX_IGNORE_RULES = 1_000;

let linearRegExpEnabled = false;

/**
 * Case-insensitive substring match by default. With `regex`, a case-sensitive regular expression on V8's
 * linear-time engine (the `l` flag), so no pattern can hang the search with catastrophic backtracking. That
 * engine has no case-insensitive mode, lookarounds or backreferences. Where it is unavailable this throws
 * instead of falling back to the backtracking engine.
 */
export function searchMatcher(query: string, regex = false): (text: string) => boolean {
  if (!regex) {
    const needle = query.toLocaleLowerCase("und");
    return (text) => text.toLocaleLowerCase("und").includes(needle);
  }
  if (query.length > MAX_PATTERN_CHARS) throw new Error(`Search patterns are limited to ${MAX_PATTERN_CHARS} characters.`);
  let pattern: RegExp;
  try {
    if (!linearRegExpEnabled) {
      setFlagsFromString("--enable-experimental-regexp-engine");
      linearRegExpEnabled = true;
    }
    pattern = new RegExp(query, "l");
  } catch (error) {
    throw new Error(`Unsupported regular expression: ${error instanceof Error ? error.message : String(error)}. `
      + "Patterns are case-sensitive and cannot use lookarounds or backreferences; write [Tt]odo for either case.");
  }
  return (text) => pattern.test(text);
}

export type GlobToken =
  | { kind: "char"; value: string }
  | { kind: "any" | "star" | "globstar" | "dirs" }
  | { kind: "class"; negated: boolean; ranges: Array<[string, string]> };

function globTokens(glob: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    const classEnd = char === "[" ? glob.indexOf("]", index + 2) : -1;
    if (char === "*" && glob[index + 1] === "*") {
      // `**/` is zero or more whole directories; any other `**` crosses `/`.
      const dirs = glob[index + 2] === "/";
      tokens.push({ kind: dirs ? "dirs" : "globstar" });
      index += dirs ? 2 : 1;
    } else if (char === "*") {
      tokens.push({ kind: "star" });
    } else if (char === "?") {
      tokens.push({ kind: "any" });
    } else if (classEnd > 0) {
      let body = glob.slice(index + 1, classEnd);
      const negated = body.startsWith("!") || body.startsWith("^");
      if (negated) body = body.slice(1);
      const ranges: Array<[string, string]> = [];
      for (let at = 0; at < body.length; at += 1) {
        const range = body[at + 1] === "-" && at + 2 < body.length;
        ranges.push([body[at]!, body[range ? at + 2 : at]!]);
        if (range) at += 2;
      }
      tokens.push({ kind: "class", negated, ranges });
      index = classEnd;
    } else {
      if (char === "\\" && index + 1 < glob.length) index += 1;
      tokens.push({ kind: "char", value: glob[index]! });
    }
  }
  return tokens;
}

/** Dynamic programming over (token, position): O(tokens × length), so a hostile .gitignore cannot stall the walk. */
function globMatches(tokens: GlobToken[], text: string): boolean {
  let next = new Uint8Array(text.length + 2);
  next[text.length] = 1;
  for (let tokenIndex = tokens.length - 1; tokenIndex >= 0; tokenIndex -= 1) {
    const token = tokens[tokenIndex]!;
    const row = new Uint8Array(text.length + 2);
    let laterDirectory = 0;
    for (let at = text.length; at >= 0; at -= 1) {
      const char = text[at];
      const inName = char !== undefined && char !== "/";
      if (token.kind === "star") row[at] = next[at]! || (inName ? row[at + 1]! : 0);
      else if (token.kind === "globstar") row[at] = next[at]! || (char !== undefined ? row[at + 1]! : 0);
      else if (token.kind === "dirs") {
        if (char === "/" && next[at + 1]) laterDirectory = 1;
        row[at] = next[at]! || laterDirectory;
      } else if (token.kind === "char") row[at] = char === token.value ? next[at + 1]! : 0;
      else if (token.kind === "any") row[at] = inName ? next[at + 1]! : 0;
      else if (token.kind === "class" && char !== undefined && char !== "/") {
        const inClass = token.ranges.some(([low, high]) => char >= low && char <= high);
        row[at] = inClass !== token.negated ? next[at + 1]! : 0;
      }
    }
    next = row;
  }
  return next[0] === 1;
}

export interface IgnoreRule { base: string; tokens: GlobToken[]; anchored: boolean; directoryOnly: boolean; negated: boolean }

/**
 * The parts of .gitignore that matter for skipping search noise: `*`, `?`, `[...]` and `**` globs,
 * anchoring by `/`, directory-only `dir/` and `!` negation, last match wins. `base` is the
 * .gitignore's directory relative to the search root, with `/` separators.
 */
export function parseGitignore(text: string, base = ""): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    let line = raw.replace(/(?<!\\)\s+$/u, "");
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1);
    const directoryOnly = line.endsWith("/");
    if (directoryOnly) line = line.slice(0, -1);
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (line) rules.push({ base, tokens: globTokens(line), anchored, directoryOnly, negated });
    if (rules.length >= MAX_IGNORE_RULES) break;
  }
  return rules;
}

/** `path` is relative to the search root with `/` separators. */
export function isIgnored(rules: IgnoreRule[], path: string, isDirectory: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) continue;
    if (rule.base && !path.startsWith(`${rule.base}/`)) continue;
    const local = rule.base ? path.slice(rule.base.length + 1) : path;
    if (globMatches(rule.tokens, rule.anchored ? local : local.slice(local.lastIndexOf("/") + 1))) ignored = !rule.negated;
  }
  return ignored;
}

/** A search's `glob` follows .gitignore's rules for `*`, `**` and `/`, plus {a,b} alternatives. */
function globFilter(glob: string): (path: string) => boolean {
  if (glob.length > MAX_PATTERN_CHARS || /^[!#]|[\r\n]/u.test(glob)) {
    throw new Error(`glob must be one line of at most ${MAX_PATTERN_CHARS} characters and cannot start with ! or #.`);
  }
  let patterns = [glob.replace(/^\.\//u, "")];
  while (patterns.some((pattern) => /\{[^{}]*\}/u.test(pattern))) {
    patterns = patterns.flatMap((pattern) => {
      const group = /\{([^{}]*)\}/u.exec(pattern);
      return group ? group[1]!.split(",").map((part) => pattern.slice(0, group.index) + part + pattern.slice(group.index + group[0].length)) : [pattern];
    });
    if (patterns.length > 100) throw new Error("glob has too many {a,b} alternatives.");
  }
  const rules = patterns.flatMap((pattern) => parseGitignore(pattern));
  return (path) => isIgnored(rules, path.split(sep).join("/"), false);
}

function readGitignore(directory: string, inWorker: boolean): string {
  try {
    if (inWorker) return readRegularText(".gitignore");
    const path = join(directory, ".gitignore");
    return lstatSync(path).isFile() ? readText(path) : "";
  } catch {
    return "";
  }
}

const SECRET_STORE_EXTENSIONS = new Set(["", ".json", ".yaml", ".yml", ".toml", ".ini", ".conf", ".cfg", ".properties", ".env", ".txt", ".xml", ".csv", ".bak"]);

// Secret stores such as secrets.json, client_secret.yaml or .secrets, but not source files such as secrets.ts.
function isSecretStore(name: string): boolean {
  const bare = name.replace(/^\.+/u, "");
  const dot = bare.lastIndexOf(".");
  const extension = dot < 0 ? "" : bare.slice(dot);
  if (extension === ".secret" || extension === ".secrets") return true;
  const stem = dot < 0 ? bare : bare.slice(0, dot);
  return SECRET_STORE_EXTENSIONS.has(extension) && stem.split(".").some((part) => /secrets?([_-]?keys?)?$/u.test(part));
}

/** Returns true when `path` targets sensitive credentials, secrets, or git/grant metadata. */
export function isSensitive(path: string): boolean {
  const lowered = basename(path).toLocaleLowerCase("und");
  const extension = lowered.includes(".") ? lowered.slice(lowered.lastIndexOf(".")) : "";
  const parts = path.toLocaleLowerCase("und").split(sep);
  if ([".git", BOT_PERMISSIONS_DIR, SESSIONS_DIR].some((name) => parts.includes(name))) return true;
  if (lowered === ".env" || lowered.startsWith(".env.")) return true;
  if (["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "credentials", "credentials.json", "mcp.json", "command-rules.json", "ya-hooks.json", "cli-options", ".git-credentials", ".netrc", ".npmrc"].includes(lowered)) return true;
  return [".pem", ".key", ".p12", ".pfx", ".kdbx", ".der", ".token"].includes(extension) || isSecretStore(lowered);
}

/** Reads a non-sensitive UTF-8 text file up to `MAX_TEXT_BYTES`. */
export function readText(path: string): string {
  if (isSensitive(path)) throw new Error("Reading sensitive files is blocked in local mode.");
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`Not a file: ${path}`);
  if (statSync(path).size > MAX_TEXT_BYTES) throw new Error("Text files larger than 1 MiB cannot be read or replaced.");
  return decodeText(readFileSync(path));
}

function decodeText(data: Buffer): string {
  if (data.includes(0)) throw new Error("Binary files cannot be read in local mode.");
  try {
    // Preserve the BOM as content so reads, approval diffs, and writes agree.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw new Error("Only UTF-8 text files can be read in local mode.");
  }
}

// Open the leaf without truncating or following it. Check the handle against
// its directory entry before reading data or publishing an approved change.
export function openRegularFile(name: string, flags = constants.O_RDONLY): number {
  if (!lstatSync(name).isFile()) throw new Error("Not a regular file.");
  const fd = openSync(name, flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const file = fstatSync(fd, { bigint: true });
    const entry = lstatSync(name, { bigint: true });
    if (!file.isFile() || !entry.isFile() || file.dev !== entry.dev || file.ino !== entry.ino) {
      throw new Error("Not a regular file.");
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function readOpenedText(fd: number): string {
  const size = fstatSync(fd).size;
  if (size > MAX_TEXT_BYTES) throw new Error("Text files larger than 1 MiB cannot be read or replaced.");
  // Positioned reads keep the descriptor usable across approval. Some virtual
  // files report a size of zero, so enforce the limit on bytes actually read.
  const chunkSize = Math.min(64 * 1024, Math.max(4096, size + 1));
  const chunks: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(chunkSize, MAX_TEXT_BYTES - offset + 1));
    const count = readSync(fd, chunk, 0, chunk.length, offset);
    if (!count) break;
    offset += count;
    if (offset > MAX_TEXT_BYTES) throw new Error("Text files larger than 1 MiB cannot be read or replaced.");
    chunks.push(chunk.subarray(0, count));
  }
  return decodeText(Buffer.concat(chunks, offset));
}

export function readRegularText(name: string): string {
  const fd = openRegularFile(name);
  try { return readOpenedText(fd); } finally { closeSync(fd); }
}

export function searchFiles(
  root: string, query: string, regex: boolean, displayPath: (path: string) => string, checkAccess?: () => void, verifyCwd?: (directory: string) => void,
  glob?: string, context = 0,
): string {
  const matches = query ? searchMatcher(query, regex) : () => true;
  const included = glob === undefined ? undefined : globFilter(glob);
  const results: Array<Record<string, unknown>> = [];
  let chars = 0;
  const full = (): boolean => results.length >= MAX_SEARCH_RESULTS || chars >= MAX_SEARCH_CHARS;
  for (const path of walkFiles(root, checkAccess, verifyCwd)) {
    if (included && !included(relative(root, path))) continue;
    const relativePath = displayPath(path);
    if (matches(basename(path))) {
      results.push({ path: relativePath, match: "filename" });
      if (full()) break;
    }
    if (!query) continue;
    let text: string;
    try {
      text = verifyCwd ? readRegularText(basename(path)) : readText(path);
    } catch {
      // Binary, oversized, and unreadable files are intentionally skipped.
      continue;
    }
    verifyCwd?.(dirname(path));
    const lines = text.split(/\r?\n/u);
    for (let index = 0; index < lines.length && !full(); index += 1) {
      if (!matches(lines[index]!)) continue;
      const start = Math.max(0, index - context);
      const excerpt = lines.slice(start, index + context + 1).map((line) => line.slice(0, MAX_SEARCH_LINE_CHARS)).join("\n");
      results.push({ path: relativePath, match: "text", line: index + 1, ...(context ? { startLine: start + 1 } : {}), text: excerpt });
      chars += excerpt.length;
    }
    if (full()) break;
  }
  verifyCwd?.(root);
  checkAccess?.();
  return JSON.stringify({ ...(query ? { query } : {}), ...(regex ? { regex } : {}), ...(glob === undefined ? {} : { glob }), results, limited: full() });
}

function* walkFiles(
  root: string, checkAccess?: () => void, verifyCwd?: (directory: string) => void, inherited: IgnoreRule[] = [], relativeRoot = "",
): Generator<string> {
  checkAccess?.();
  verifyCwd?.(root);
  const rules = [...inherited, ...parseGitignore(readGitignore(root, Boolean(verifyCwd)), relativeRoot)];
  const entries = readdirSync(verifyCwd ? "." : root, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
  );
  for (const entry of entries) {
    checkAccess?.();
    const path = join(root, entry.name);
    const relativePath = relativeRoot ? `${relativeRoot}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink() || isSensitive(path) || isIgnored(rules, relativePath, entry.isDirectory())) continue;
    if (entry.isDirectory()) {
      if (EXCLUDED_SEARCH_DIRECTORIES.has(entry.name)) continue;
      if (verifyCwd) process.chdir(entry.name);
      try {
        yield* walkFiles(path, checkAccess, verifyCwd, rules, relativePath);
      } finally {
        if (verifyCwd) {
          process.chdir("..");
          verifyCwd(root);
        }
      }
    } else if (entry.isFile()) {
      verifyCwd?.(root);
      yield path;
    }
  }
}

export function listDirectory(path: string, displayPath: string): string {
  const allEntries = readdirSync(path, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
  );
  const entries = allEntries.slice(0, MAX_LIST_ENTRIES).map((entry) => {
    const child = join(displayPath, entry.name);
    const type = entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : "file";
    return { path: child, type };
  });
  return JSON.stringify({ path: displayPath, entries, limited: allEntries.length > MAX_LIST_ENTRIES });
}

/** Returns true if a relative path escapes its base directory. */
export function outsideWorkspace(relativePath: string): boolean {
  return relativePath === ".." || relativePath.startsWith(".." + sep) || isAbsolute(relativePath);
}

export function physicalWorkspacePath(root: string, input: string, resolveAncestor: (path: string) => string = realpathSync): string {
  const candidate = resolve(root, input);
  let ancestor = candidate;
  // lstat sees dangling links; realpath below must reject them rather than
  // treating the link itself as a new file inside the workspace.
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const physicalAncestor = resolveAncestor(ancestor);
  const physical = resolve(physicalAncestor, relative(ancestor, candidate));
  const fromRoot = relative(root, physical);
  if (outsideWorkspace(fromRoot)) {
    throw new Error("Path must remain inside the authorized workspace.");
  }
  return physical;
}
