import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { dataHome } from "../config";
import { atomicWriteFileSync } from "../fs-utils";
import { isRecord } from "../guards";

// One plain command: no character that chains, redirects, substitutes or expands in sh or cmd.exe.
const PLAIN_COMMAND = /^[\p{L}\p{N} _./\\:=@,+"'-]+$/u;
const PLAIN_WORD = /^[\p{L}\p{N}_./\\@][\p{L}\p{N}_./\\:@-]*$/u;
// Their first words say little about what they do: they delete, or run whatever follows.
const NEVER_REMEMBERED = new Set([
  "sudo", "doas", "env", "xargs", "find", "rm", "rmdir", "rd", "del", "erase", "eval", "exec",
  "sh", "bash", "zsh", "cmd", "powershell", "pwsh", "ssh", "curl", "wget",
]);
const RUNNERS = new Set(["run", "exec", "x", "dlx", "-m"]);

const words = (command: string): string[] => command.trim().split(/ +/u);

/** The words a user can allow for good, such as `npm test` or `npm run build`; undefined when no safe prefix exists. */
export function commandPrefix(command: string): string | undefined {
  if (!PLAIN_COMMAND.test(command)) return undefined;
  const all = words(command);
  const program = basename(all[0]!.replaceAll("\\", "/")).toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/u, "");
  if (NEVER_REMEMBERED.has(program)) return undefined;
  const length = all.length === 1 ? 1 : RUNNERS.has(all[1]!) ? 3 : 2;
  const prefix = all.slice(0, length);
  // A flag in the prefix, as in `node -e`, would allow arbitrary code.
  if (prefix.length < length || !prefix.every((word) => word === "-m" || PLAIN_WORD.test(word))) return undefined;
  return prefix.join(" ");
}

export function commandRulesPath(): string {
  // Kept in Ya's home, not in the workspace, so a cloned repository cannot allow its own commands.
  return join(dataHome(), "command-rules.json");
}

function loadRules(): Record<string, string[]> {
  let text: string;
  try {
    text = readFileSync(commandRulesPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const rules: unknown = JSON.parse(text);
  if (!isRecord(rules) || !Object.values(rules).every((list) => Array.isArray(list) && list.every((rule) => typeof rule === "string"))) {
    throw new Error(`Expected lists of command prefixes in ${commandRulesPath()}.`);
  }
  return rules as Record<string, string[]>;
}

export function isCommandAllowed(root: string, command: string): boolean {
  // Comparing whole prefixes keeps `npm run build` from also allowing `npm run build-and-publish`.
  const prefix = commandPrefix(command);
  if (prefix === undefined) return false;
  try {
    const rules = loadRules();
    return Object.hasOwn(rules, root) && rules[root]!.includes(prefix);
  } catch {
    return false; // Unreadable rules allow nothing; the user is asked instead.
  }
}

export function allowCommand(root: string, prefix: string): void {
  const rules = loadRules();
  const saved = Object.hasOwn(rules, root) ? rules[root]! : [];
  if (saved.includes(prefix)) return;
  atomicWriteFileSync(commandRulesPath(), `${JSON.stringify({ ...rules, [root]: [...saved, prefix] }, null, 2)}\n`, { mode: 0o600 });
}
