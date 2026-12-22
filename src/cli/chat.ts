import { conversationDirectory, loadConversation, saveConversation } from "./conversation";
import { runAskCommand, type ChatSession } from "./ask";
import { write } from "./io";
import type { AskOptions, CliIo, CliRuntime } from "./types";

/** Multi-turn chat in a terminal. Each turn runs like `ya ask` with every earlier turn as history. */
export async function runChatCommand(options: AskOptions, io: CliIo, runtime: CliRuntime): Promise<void> {
  if (!io.stdin.isTTY) throw new Error("ya chat needs an interactive terminal. In scripts, use ya ask --continue.");
  const directory = conversationDirectory(options.workspace);
  const session: ChatSession = { directory, history: options.continue ? loadConversation(directory) : [], revisions: new Map() };
  const earlier = session.history.length / 2;
  write(io.stderr, `Ya chat${earlier ? ` · continuing ${earlier} earlier turn${earlier === 1 ? "" : "s"}` : ""}. /new starts over; /exit, Ctrl+D or Ctrl+C at the prompt quits.\n`);
  for (;;) {
    let line: string;
    try {
      line = await io.prompt("\n› ");
    } catch {
      break; // End of input or Ctrl+C while waiting for a message.
    }
    const task = line.trim();
    if (!task) continue;
    if (task === "/exit" || task === "/quit") break;
    if (task === "/new") {
      session.history = [];
      session.transcript = undefined;
      saveConversation(directory, []);
      write(io.stderr, "Started a new conversation.\n");
      continue;
    }
    try {
      // Feedback prompts would interrupt the conversation; memory review stays available through `ya memory`.
      await runAskCommand(task, { ...options, feedback: false }, io, runtime, session);
    } catch (error) {
      write(io.stderr, `Ya error: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}
