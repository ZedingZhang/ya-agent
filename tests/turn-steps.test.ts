import { describe, expect, it } from "vitest";
import { activityStep, addStep, narrationBefore, stepCounts } from "../src/gui/renderer/turn-steps";
import type { ConversationTurn, TurnStep } from "../src/gui/transcript";

describe("turn steps", () => {
  it("joins consecutive reads and keeps the order of everything else", () => {
    const steps: TurnStep[] = [];
    expect(addStep(steps, { kind: "read", paths: ["a", "a"] })).toBe(false);
    expect(addStep(steps, { kind: "read", paths: ["b", "a"] })).toBe(true);
    addStep(steps, { kind: "command", id: "test" });
    expect(addStep(steps, { kind: "read", paths: ["a"] })).toBe(false);
    expect(steps).toEqual([{ kind: "read", paths: ["a", "b"] }, { kind: "command", id: "test" }, { kind: "read", paths: ["a"] }]);
  });

  it("skips activity that a command or a change already shows", () => {
    const step = (operation: "read" | "write" | "run" | "mkdir", status: "success" | "denied" | "error" | "pending") =>
      activityStep({ operation, paths: ["x"], status })?.kind;
    expect([step("write", "success"), step("run", "success"), step("run", "error"), step("mkdir", "pending"), step("read", "error")])
      .toEqual(Array(5).fill(undefined));
    expect([step("read", "success"), step("mkdir", "success"), step("write", "denied"), step("write", "error"), step("run", "denied")])
      .toEqual(["read", "action", "action", "action", "action"]);
  });

  it("separates narration from the reply it was streamed with", () => {
    expect(narrationBefore("Let me search.\n\nThe answer.", "The answer.")).toBe("Let me search.");
    expect(narrationBefore("The answer.", "The answer.")).toBe("");
    expect(narrationBefore("", "Not streamed.")).toBe("");
    expect(narrationBefore("Something else", "The answer.")).toBe("");
  });

  it("counts tool steps and distinct files", () => {
    const change = { operation: "edit", additions: 1, deletions: 0, hunks: [], truncated: false } as const;
    const turn: ConversationTurn = { task: "", images: [], answer: "", status: "complete", commands: [],
      changes: [{ ...change, id: "1", path: "a", hunks: [] }, { ...change, id: "2", path: "a", hunks: [] }],
      steps: [{ kind: "text", text: "x" }, { kind: "change", id: "1" }, { kind: "change", id: "2" }, { kind: "command", id: "c" }] };
    expect(stepCounts(turn)).toEqual({ steps: 3, commands: 1, files: 1 });
  });
});
