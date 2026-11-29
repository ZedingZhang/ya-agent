import type { ConversationMessage } from "./types";

// Budget only past dialogue. The profile, approved memory and current input have their own place in the request.
export const BOT_HISTORY_BYTES = 32 * 1024;
const RECENT_BYTES = BOT_HISTORY_BYTES * 3 / 4;
const OLDER_TURN_BYTES = 1024;
const MESSAGE_OVERHEAD = 48;
const GAP = "[…]";
const boundary: ConversationMessage = {
  role: "assistant", content: "Bot history has been shortened. Recent turns follow. […] marks omitted text.",
};
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const gapBytes = encoder.encode(GAP).length;
const continuation = /^(?:continue|go on|继续|接着[说写做]?)[.!?。！？]*$/iu;

function historyBytes(messages: ConversationMessage[], stopAfter = Infinity): number {
  let total = 0;
  for (const { content } of messages) {
    total += MESSAGE_OVERHEAD + encoder.encode(content).length;
    if (total > stopAfter) break;
  }
  return total;
}

function queryTerms(task: string, history: ConversationMessage[]): RegExp[] {
  if (continuation.test(task.trim())) {
    const previous = history.findLast(({ role, content }) => role === "user" && content.trim() && !continuation.test(content.trim()));
    if (previous) task = previous.content;
  }
  const terms = new Set<string>();
  const words = new Intl.Segmenter("und", { granularity: "word" });
  for (const { segment, isWordLike } of words.segment(task.slice(0, 4096))) {
    if (isWordLike && segment.length <= 128 && (segment.length > 1 || /\p{Script=Han}/u.test(segment))) {
      terms.add(segment.toLowerCase());
    }
    if (terms.size === 16) break;
  }
  return [...terms].map((term) => new RegExp(term.replace(/[.*+?^$(){}|[\]\\]/gu, "\\$&"), "iu"));
}

function byteSlice(bytes: Uint8Array, start: number, end: number): string {
  // Move cuts inside the requested range to avoid splitting a UTF-8 character.
  while (start < end && (bytes[start]! & 0xc0) === 0x80) start++;
  while (end < bytes.length && end > start && (bytes[end]! & 0xc0) === 0x80) end--;
  return decoder.decode(bytes.subarray(start, end));
}

function excerpt(content: string, limit: number, terms: RegExp[]): string {
  const bytes = encoder.encode(content);
  if (bytes.length <= limit) return content;
  const half = Math.floor((limit - gapBytes) / 2);
  const match = terms.find((term) => term.test(content))?.exec(content);
  if (match) {
    const offset = encoder.encode(content.slice(0, match.index)).length;
    if (offset + encoder.encode(match[0]).length > half && offset < bytes.length - half) {
      const width = limit - 2 * gapBytes;
      const start = Math.max(0, Math.min(bytes.length - width, offset - Math.floor(width / 3)));
      return GAP + byteSlice(bytes, start, start + width) + GAP;
    }
  }
  return byteSlice(bytes, 0, half) + GAP + byteSlice(bytes, bytes.length - half, bytes.length);
}

function fitTurn(turn: ConversationMessage[], budget: number, terms: RegExp[]): ConversationMessage[] {
  if (historyBytes(turn) <= budget) return turn;
  const limit = Math.floor(budget / turn.length) - MESSAGE_OVERHEAD;
  return turn.map(({ role, content }) => ({ role, content: excerpt(content, limit, terms) }));
}

function rankOlderTurns(turns: ConversationMessage[][], terms: RegExp[]) {
  const frequency = new Map<RegExp, number>();
  const candidates = turns.map((turn, index) => {
    const matches = terms.filter((term) => turn.some((message) => term.test(message.content)));
    for (const term of matches) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    return { turn, index, matches };
  });
  // A project name mentioned once should outweigh words shared by many different tasks.
  const ranked = candidates.map(({ turn, index, matches }) => ({
    turn, index,
    terms: matches.sort((a, b) => frequency.get(a)! - frequency.get(b)!),
    score: matches.reduce((sum, term) => sum + 1 / frequency.get(term)!, 0),
  }));
  const [opening, ...others] = ranked;
  others.sort((a, b) => b.score - a.score || b.index - a.index);
  return opening ? [opening, ...others] : [];
}

/** Derive the request from the supplied transcript so edits and deletions apply on the next turn. */
export function compactBotHistory(history: ConversationMessage[], task: string): ConversationMessage[] {
  if (historyBytes(history, BOT_HISTORY_BYTES) <= BOT_HISTORY_BYTES) return history;

  const turns: ConversationMessage[][] = [];
  for (const message of history) {
    const last = turns.at(-1);
    if (message.role === "assistant" && last?.length === 1 && last[0]!.role === "user") last.push(message);
    else turns.push([message]);
  }
  const terms = queryTerms(task, history);
  const recent: ConversationMessage[][] = [];
  let recentBytes = 0;
  let split = turns.length;
  while (split > 0) {
    const turn = turns[split - 1]!;
    const room = RECENT_BYTES - recentBytes;
    if (room < OLDER_TURN_BYTES && historyBytes(turn) > room) break;
    const kept = fitTurn(turn, room, terms);
    recent.push(kept);
    recentBytes += historyBytes(kept);
    split--;
  }

  const tail = recent.reverse().flat();
  let room = BOT_HISTORY_BYTES - recentBytes - historyBytes([boundary]);
  const older: Array<{ index: number; messages: ConversationMessage[] }> = [];
  for (const { turn, index, terms: matches } of rankOlderTurns(turns.slice(0, split), terms)) {
    const kept = fitTurn(turn, OLDER_TURN_BYTES, matches);
    const size = historyBytes(kept);
    if (size > room) break;
    older.push({ index, messages: kept });
    room -= size;
  }
  const excerpts = older.sort((a, b) => a.index - b.index).flatMap(({ messages }) => messages);
  return [...excerpts, { ...boundary }, ...tail];
}
