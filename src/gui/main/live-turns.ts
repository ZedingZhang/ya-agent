import { MAX_TRANSCRIPT_CHARS } from "../../bot-history";
import type { ChatMessage } from "../../types";
import type { BotHistoryStore } from "./bot-history";

interface LiveBot {
  /** The folder grant that tool results may come from. */
  folder?: string;
  turns: Array<{ id: string; messages: ChatMessage[] }>;
  revisions: Map<string, string>;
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
    if (!bot || !live) bot = { turns: [], revisions: new Map() };
    bot.folder = folder;
    this.bots.set(botId, bot);
    return { ...saved, recentTurns: bot.turns.flatMap((turn) => turn.messages), revisions: bot.revisions };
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
