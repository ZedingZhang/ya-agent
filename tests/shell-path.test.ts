import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import { loadLoginShellPath, mergeLoginPath } from "../src/gui/shell-path";

const joined = (...entries: string[]): string => entries.join(delimiter);

describe("login shell PATH", () => {
  it("puts login-shell entries first, keeps the rest once and ignores output before the marker", () => {
    const output = `Welcome! PATH=${joined("/noise")}\n__YA_LOGIN_ENV__\nHOME=/Users/me\nPATH=${joined("/opt/homebrew/bin", "/usr/bin", "/bin")}\nSHELL=/bin/zsh\n`;
    expect(mergeLoginPath(output, joined("/usr/bin", "/Applications/Ya.app/bin"))).toBe(joined("/opt/homebrew/bin", "/usr/bin", "/bin", "/Applications/Ya.app/bin"));
  });

  it("changes nothing when the shell printed no marker or no PATH", () => {
    expect(mergeLoginPath(`PATH=${joined("/opt/homebrew/bin")}\n`, "/usr/bin")).toBeUndefined();
    expect(mergeLoginPath("__YA_LOGIN_ENV__\nHOME=/Users/me\n", "/usr/bin")).toBeUndefined();
  });

  it("leaves Windows PATH alone", async () => {
    const environment = { PATH: "C:\\Windows" };
    await loadLoginShellPath("win32", environment);
    expect(environment.PATH).toBe("C:\\Windows");
  });
});
