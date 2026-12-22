import { MAX_TRANSCRIPT_CHARS } from "../../bot-history";
import { undoNotice, type UndoStep } from "../../local-tools";
import type { ChatMessage } from "../../types";
import type { BotHistoryStore } from "./bot-history";

interface LiveBot {
  /** The folder grant that tool results may come from. */
  folder?: string;
  turns: Array<{ id: string; messages: ChatMessage[] }>;
  revisions: Map<string, string>;
  /** The file changes of each turn, oldest first. */
  undoSteps: UndoStep[][];
}

/**
 * What each bot's turns added since the app started, with tool calls and results. This stays in memory: the saved
 * history holds only requests and answers, and stands in for every turn that is not kept here.
 */
export class LiveTurns {
  private readonly bots = new Map<string, LiveBot>();

  context(store: BotHistoryStore, botId: string, task: string, folder?: string) {
    let bot = this.bots.get(botId);
    // Results from a folder must not outlive the user's permission to read it.
    if (bot?.folder && bot.folder !== folder) bot = undefined;
    const { live, ...saved } = store.context(botId, task, bot?.turns.map((turn) => turn.id));
    // The user deleted a turn, or one was saved that is not kept here.
    if (!bot || !live) bot = { turns: [], revisions: new Map(), undoSteps: bot?.undoSteps ?? [] };
    bot.folder = folder;
    this.bots.set(botId, bot);
    const undoSteps: UndoStep[] = [];
    bot.undoSteps.push(undoSteps);
    return { ...saved, recentTurns: bot.turns.flatMap((turn) => turn.messages), revisions: bot.revisions, undoSteps };
  }

  /** The changes of the bot's last turn that changed files in this folder. Call `done` once they are undone. */
  lastChanges(botId: string, folder?: string) {
    const bot = this.bots.get(botId);
    const steps = bot?.undoSteps.findLast((turn) => turn.length);
    if (!bot || !steps || bot.folder !== folder) return undefined;
    return {
      steps, revisions: bot.revisions,
      done: (report: string[]): void => {
        bot.undoSteps = bot.undoSteps.filter((turn) => turn !== steps);
        bot.turns.at(-1)?.messages.push(undoNotice(report));
      },
    };
  }

  add(botId: string, id: string, messages: ChatMessage[], limit = MAX_TRANSCRIPT_CHARS): void {
    const turns = this.bots.get(botId)?.turns;
    if (!turns) return;
    turns.push({ id, messages });
    let size = JSON.stringify(turns).length;
    if (size <= limit) return;
    // Dropping half at once is rare, so the prompt prefix stays the same for the provider's cache.
    while (turns.length > 1 && size > limit / 2) size -= JSON.stringify(turns.shift()).length;
  }
}
