import { execFile } from "node:child_process";
import { delimiter } from "node:path";

const MARKER = "__YA_LOGIN_ENV__";
let loading: Promise<void> | undefined;

/** Login-shell PATH entries first, then any current entries it lacks. Undefined when the output has no PATH. */
export function mergeLoginPath(output: string, current = ""): string | undefined {
  // Startup files may print before the marker; only the `env` output after it counts.
  const at = output.lastIndexOf(MARKER);
  const environment = at < 0 ? "" : output.slice(at + MARKER.length);
  const line = environment.split(/\r?\n/u).find((entry) => entry.startsWith("PATH="));
  const login = line?.slice("PATH=".length).split(delimiter).filter(Boolean) ?? [];
  if (!login.length) return undefined;
  return [...new Set([...login, ...current.split(delimiter).filter(Boolean)])].join(delimiter);
}

/**
 * Apps started from the macOS Dock or a Linux launcher get a minimal PATH without Homebrew, nvm or similar
 * tools. Before the first shell command, read the PATH the user's login shell sets, as a terminal would.
 * A failed or slow shell leaves PATH unchanged.
 */
export function loadLoginShellPath(platform: NodeJS.Platform = process.platform, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (platform === "win32") return Promise.resolve();
  loading ??= new Promise((resolve) => {
    const shell = environment.SHELL?.startsWith("/") ? environment.SHELL : "/bin/sh";
    // `env` prints PATH colon-joined in every shell, including fish.
    execFile(shell, ["-ilc", `echo ${MARKER}; env`], { timeout: 5_000, encoding: "utf8", maxBuffer: 1024 * 1024 }, (error, stdout) => {
      const merged = error ? undefined : mergeLoginPath(stdout, environment.PATH);
      if (merged) environment.PATH = merged;
      resolve();
    });
  });
  return loading;
}
