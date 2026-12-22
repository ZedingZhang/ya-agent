import type { ToolDefinition, ToolHandler } from "./types";

const MAX_OPTIONS = 5;
const MAX_QUESTION_CHARS = 2_000;

export interface UserQuestion {
  question: string;
  /** Suggested answers. The user can always write another one. */
  options: string[];
}

/** Resolves to undefined when the user skips the question. */
export type AskUser = (question: UserQuestion) => Promise<string | undefined>;

export const ASK_USER_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "ask_user",
    description: "Ask the user one question and wait for the answer. Use it only when the answer changes what you do next and neither the files nor a sensible default can settle it. It does not replace the approval of file changes and commands.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", minLength: 1, maxLength: MAX_QUESTION_CHARS },
        options: {
          type: "array", maxItems: MAX_OPTIONS, items: { type: "string", minLength: 1, maxLength: 200 },
          description: "Suggested answers, the one you recommend first. The user can also write their own.",
        },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
};

export function askUserHandler(ask: AskUser): ToolHandler {
  return async ({ question, options = [] }) => {
    if (typeof question !== "string" || !question.trim() || question.length > MAX_QUESTION_CHARS) throw new Error("A question is required.");
    if (!Array.isArray(options) || options.length > MAX_OPTIONS || !options.every((option) => typeof option === "string" && option.trim())) {
      throw new Error(`options must be a list of at most ${MAX_OPTIONS} answers.`);
    }
    const answer = await ask({ question: question.trim(), options });
    return JSON.stringify(answer ? { answer } : { answer: null, note: "The user skipped the question. Use your best judgment and state the assumption you made." });
  };
}
