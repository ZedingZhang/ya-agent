import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allowCommand, commandPrefix, commandRulesPath, isCommandAllowed } from "../src/cli/command-rules";
import { tempHome, type TempHome } from "./helpers";

describe("saved command rules", () => {
  let home: TempHome;
  beforeEach(() => { home = tempHome(); });
  afterEach(() => home.cleanup());

  it.each([
    ["npm test", "npm test"],
    ["npm test -- --run 'a b'", "npm test"],
    ["npm run build --silent", "npm run build"],
    ["python -m pytest tests", "python -m pytest"],
    ["git status --short", "git status"],
    ["make", "make"],
  ])("derives a prefix from %s", (command, prefix) => expect(commandPrefix(command)).toBe(prefix));

  it.each([
    "npm test && rm notes", "npm test; ls", "npm test | tee log", "npm test > log", "npm test\nls", "echo $(ls)", "echo `ls`",
    "echo $HOME", "echo %PATH%", "npm test ^& ls", "node -e 1", "npm run", "npm --prefix x test", "A=1 npm test",
    "rm notes.txt", "sudo npm test", "C:\\Windows\\System32\\cmd.exe /c", "bash build.sh", "\"npm\" test", " ",
  ])("offers no prefix for %j", (command) => expect(commandPrefix(command)).toBeUndefined());

  it("matches whole prefixes in the same workspace only", () => {
    allowCommand("/a", "npm run build");
    allowCommand("/a", "make");
    expect(isCommandAllowed("/a", "npm run build --silent")).toBe(true);
    expect(isCommandAllowed("/a", "npm run build-and-publish")).toBe(false);
    expect(isCommandAllowed("/a", "npm run build && npm publish")).toBe(false);
    expect(isCommandAllowed("/a", "make install")).toBe(false);
    expect(isCommandAllowed("/b", "npm run build")).toBe(false);
    expect(isCommandAllowed("constructor", "npm run build")).toBe(false);
  });

  it("allows nothing from an unreadable file and does not overwrite it", () => {
    writeFileSync(commandRulesPath(), "{ broken");
    expect(isCommandAllowed("/a", "npm test")).toBe(false);
    expect(() => allowCommand("/a", "npm test")).toThrow();
  });
});
