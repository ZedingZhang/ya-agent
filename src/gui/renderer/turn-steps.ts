import type { LocalActivity } from "../../local-tools";
import type { ConversationTurn, TurnStep } from "../transcript";

/*
 * What happened during a turn, in order. `turn.answer` holds the text that is being written; as soon as
 * something else happens, that text turns out to be narration and moves to the steps. What is left at the
 * end is the answer.
 */

/** Undefined for activity that needs no step: applied changes and started commands have their own. */
export function activityStep({ operation, paths, status }: LocalActivity): TurnStep | undefined {
  if (operation === "list" || operation === "read" || operation === "search") {
    return status === "success" ? { kind: "read", paths } : undefined;
  }
  if (operation === "run" ? status !== "denied" : status === "pending" || (status === "success" && operation !== "mkdir" && operation !== "move")) return undefined;
  return { kind: "action", operation, paths, status: status as "success" | "denied" | "error" };
}

/** Adds a step, or extends the last one when both only looked at files. Returns whether it was extended. */
export function addStep(steps: TurnStep[], step: TurnStep): boolean {
  const last = steps.at(-1);
  if (step.kind === "read" && last?.kind === "read") {
    last.paths = [...new Set([...last.paths, ...step.paths])];
    return true;
  }
  steps.push(step.kind === "read" ? { kind: "read", paths: [...new Set(step.paths)] } : step);
  return false;
}

/** Narration at the start of the last streamed text, when no visible step separated it from the reply. */
export function narrationBefore(streamed: string, reply: string): string {
  return streamed.endsWith(reply) ? streamed.slice(0, streamed.length - reply.length).trim() : "";
}

export function stepCounts(turn: ConversationTurn): { steps: number; commands: number; files: number } {
  const steps = turn.steps ?? [];
  return {
    steps: steps.filter((step) => step.kind !== "text").length,
    commands: steps.filter((step) => step.kind === "command").length,
    files: new Set(turn.changes.map((change) => change.path)).size,
  };
}
