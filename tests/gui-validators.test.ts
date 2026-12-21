import { describe, expect, it } from "vitest";
import {
  assertTrustedSender,
  isTrustedRendererUrl,
  validateSettings,
  validateTaskOptions,
  validateWorkspaceModelSelection,
  validBotId,
} from "../src/gui/main/validators";

describe("GUI main IPC validators (without Electron mocks)", () => {
  const expectedUrl = "file:///app/dist/typescript/gui/index.html";

  it("validates trusted renderer URLs and sender frames", () => {
    expect(isTrustedRendererUrl(`${expectedUrl}#settings`, expectedUrl)).toBe(true);
    expect(isTrustedRendererUrl("https://evil.example/index.html", expectedUrl)).toBe(false);
    expect(isTrustedRendererUrl("not-a-url", expectedUrl)).toBe(false);

    expect(() => assertTrustedSender({
      sender: { getURL: () => expectedUrl },
      senderFrame: { url: expectedUrl },
    } as never, expectedUrl)).not.toThrow();

    expect(() => assertTrustedSender({
      sender: { getURL: () => expectedUrl },
      senderFrame: { url: "https://evil.example/" },
    } as never, expectedUrl)).toThrow("Untrusted renderer request.");
  });

  it("validates bot IDs, task options, settings, and model selections", () => {
    expect(validBotId("bot-1")).toBe(true);
    expect(validBotId(" padded ")).toBe(false);
    expect(validBotId("bad\ncontrol")).toBe(false);

    const parsedTask = validateTaskOptions({
      sessionId: " bot-1 ",
      task: "  Summarize changes ",
      webMode: "off",
      toaWorkers: 1,
      history: [{ role: "user", content: "hi" }],
    });
    expect(parsedTask).toMatchObject({
      sessionId: "bot-1",
      task: "Summarize changes",
      webMode: "off",
      toaWorkers: 1,
      history: [{ role: "user", content: "hi" }],
    });

    const ordinary = { task: "hi", webMode: "off", toaWorkers: 1 };
    expect(validateTaskOptions({ ...ordinary, mcpServers: ["notes", "issues"] }).mcpServers).toEqual(["notes", "issues"]);
    expect(validateTaskOptions(ordinary)).not.toHaveProperty("mcpServers");
    for (const mcpServers of [{ command: "node" }, "notes", [], ["notes", "notes"]]) {
      expect(() => validateTaskOptions({ ...ordinary, mcpServers })).toThrow("Invalid MCP server selection.");
    }
    expect(() => validateTaskOptions({ task: "hi", webMode: "off", toaWorkers: 1, exec: true }))
      .toThrow("Shell commands require local tools.");
    expect(validateTaskOptions({ ...ordinary, local: true, exec: true })).toMatchObject({ local: true, exec: true });
    expect(validateTaskOptions({ ...ordinary, local: true, exec: false })).not.toHaveProperty("exec");
    expect(() => validateTaskOptions({ task: "hi", webMode: "off", toaWorkers: 3 }))
      .toThrow("ToA workers must be 1 or 2.");

    expect(validateSettings({
      language: "zh-CN",
      stream: false,
      thinkingEnabled: true,
      toaTokenBudget: 4000,
      toaTimeout: 90,
      keyStorage: "keychain",
    })).toEqual({
      language: "zh-CN",
      stream: false,
      thinkingEnabled: true,
      toaTokenBudget: 4000,
      toaTimeout: 90,
      keyStorage: "keychain",
    });
    expect(() => validateSettings({ language: "fr" })).toThrow("Invalid language.");

    expect(validateWorkspaceModelSelection({ field: "model", model: "deepseek-flash", reasoningEffort: "max" })).toEqual({
      field: "model",
      model: "deepseek-flash",
    });
    expect(validateWorkspaceModelSelection({ field: "reasoningEffort", model: "unknown", reasoningEffort: "max" })).toEqual({
      field: "reasoningEffort",
      reasoningEffort: "max",
    });
    expect(() => validateWorkspaceModelSelection({ field: "model", model: "unknown" })).toThrow("Invalid model.");
    expect(() => validateWorkspaceModelSelection({ model: "deepseek-flash", reasoningEffort: "high" })).toThrow("Invalid workspace model selection.");
  });
});
