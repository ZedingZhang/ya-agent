import type { ConversationMessage } from "./types";

// Budget only past dialogue. The profile, approved memory and current input have their own place in the request.
export const BOT_HISTORY_BYTES = 32 * 1024;
/** Limit for turns kept with their tool results: roughly a third of DeepSeek's 1M-token context, which leaves room for the next turn. */
export const MAX_TRANSCRIPT_CHARS = 600_000;
const RECENT_BYTES = BOT_HISTORY_BYTES * 3 / 4;
const OLDER_TURN_BYTES = 1024;
export const MAX_OLDER_TOPICS = 8;
const MESSAGE_OVERHEAD = 48;
const GAP = "[…]";
const boundary: ConversationMessage = {
  role: "assistant", content: "Bot history has been shortened. Recent turns follow. […] marks omitted text.",
};
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const gapBytes = encoder.encode(GAP).length;
const continuation = /^(?:continue|go on|继续|接着[说写做]?)[.!?。！？]*$/iu;
const words = new Intl.Segmenter("und", { granularity: "word" });

export function startsHistoryTopic(task: string): boolean {
  return Boolean(task.trim()) && !continuation.test(task.trim());
}

export function botRecallQuery(task: string, previousTopic: () => string | undefined): string {
  return continuation.test(task.trim()) ? previousTopic() ?? task : task;
}

export function historyRecallQuery(task: string, history: ConversationMessage[]): string {
  return botRecallQuery(task, () => history.findLast(({ role, content }) => role === "user" && startsHistoryTopic(content))?.content);
}

export interface HistoryHit {
  seq: number;
  topic: number | null;
}

export interface HistoryTurn extends HistoryHit {
  messages: ConversationMessage[];
}

export interface HistoryMatch extends HistoryHit {
  terms: string[];
}

export interface HistoryArchive {
  newest(before: number): Iterable<HistoryTurn>;
  opening(): number | undefined;
  messages(seq: number): ConversationMessage[];
  ranked(terms: string[], before: number): HistoryMatch[];
  latestReply(topic: number, before: number): number | undefined;
}

function historyBytes(messages: ConversationMessage[], stopAfter = Infinity): number {
  let total = 0;
  for (const { content } of messages) {
    total += MESSAGE_OVERHEAD + encoder.encode(content).length;
    if (total > stopAfter) break;
  }
  return total;
}

export function historyTerms(text: string, limit = Infinity): string[] {
  const terms = new Set<string>();
  for (const { segment, isWordLike } of words.segment(text)) {
    if (isWordLike && segment.length <= 128 && (segment.length > 1 || /\p{Script=Han}/u.test(segment))) {
      terms.add(segment.toLowerCase());
    }
    if (terms.size === limit) break;
  }
  return [...terms];
}

function literalPattern(term: string): RegExp {
  return new RegExp(term.replace(/[.*+?^$(){}|[\]\\]/gu, "\\$&"), "iu");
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

export function recallBotHistory(task: string, query: string, archive: HistoryArchive): ConversationMessage[] {
  const window: HistoryTurn[] = [];
  let bytes = 0;
  for (const turn of archive.newest(Number.MAX_SAFE_INTEGER)) {
    window.push(turn);
    bytes += historyBytes(turn.messages);
    if (bytes > BOT_HISTORY_BYTES) break;
  }
  if (bytes <= BOT_HISTORY_BYTES) return window.reverse().flatMap((turn) => turn.messages);

  function* recentCandidates(): Iterable<HistoryTurn> {
    yield* window;
    // Clipping one very large reply can leave space for turns older than the size probe.
    yield* archive.newest(window.at(-1)!.seq);
  }
  const terms = historyTerms(query.slice(0, 4096), 16);
  const patterns = terms.map(literalPattern);
  const recent: ConversationMessage[][] = [];
  let recentBytes = 0;
  let before = window[0]!.seq;
  for (const { seq, messages } of recentCandidates()) {
    const room = RECENT_BYTES - recentBytes;
    if (room < OLDER_TURN_BYTES && historyBytes(messages) > room) break;
    const kept = fitTurn(messages, room, patterns);
    recent.push(kept);
    recentBytes += historyBytes(kept);
    before = seq;
  }

  let room = BOT_HISTORY_BYTES - recentBytes - historyBytes([boundary]);
  const older = new Map<number, ConversationMessage[]>();
  const add = (seq: number | undefined, matches: RegExp[]): void => {
    if (seq === undefined || seq >= before || older.has(seq) || room < OLDER_TURN_BYTES) return;
    const kept = fitTurn(archive.messages(seq), OLDER_TURN_BYTES, matches);
    const size = historyBytes(kept);
    older.set(seq, kept);
    room -= size;
  };
  const ranked = terms.length ? archive.ranked(terms, before) : [];
  const opening = archive.opening();
  add(opening, (ranked.find((hit) => hit.seq === opening)?.terms ?? []).map(literalPattern));
  if (query !== task && window[0]!.topic !== null) add(window[0]!.topic, patterns);
  for (const hit of ranked) {
    if (room < OLDER_TURN_BYTES) break;
    const matches = hit.terms.map(literalPattern);
    add(hit.seq, matches);
    if (hit.topic !== null) {
      add(archive.latestReply(hit.topic, before), matches);
      add(hit.topic, matches);
    }
  }
  const excerpts = [...older].sort(([a], [b]) => a - b).flatMap(([, messages]) => messages);
  return [...excerpts, { ...boundary }, ...recent.reverse().flat()];
}

/** Direct service callers can supply a transcript in memory. The desktop uses its SQLite index. */
export function compactBotHistory(history: ConversationMessage[], task: string): ConversationMessage[] {
  if (historyBytes(history, BOT_HISTORY_BYTES) <= BOT_HISTORY_BYTES) return history;

  const turns: HistoryTurn[] = [];
  let topic: number | null = null;
  for (const message of history) {
    const last = turns.at(-1);
    if (message.role === "assistant" && last?.messages.length === 1 && last.messages[0]!.role === "user") {
      last.messages.push(message);
    } else {
      const seq = turns.length;
      if (message.role === "user" && startsHistoryTopic(message.content)) topic = seq;
      turns.push({ seq, topic, messages: [message] });
    }
  }
  return recallBotHistory(task, historyRecallQuery(task, history), {
    *newest(before) {
      for (let i = Math.min(before, turns.length) - 1; i >= 0; i--) yield turns[i]!;
    },
    opening: () => 0,
    messages: (seq) => turns[seq]!.messages,
    ranked(terms, before) {
      const frequency = new Map<string, number>();
      const hits: HistoryMatch[] = [];
      const query = new Set(terms);
      for (let seq = 0; seq < before; seq++) {
        const turn = turns[seq]!;
        const matched = historyTerms(turn.messages.map((message) => message.content).join("\n")).filter((term) => query.has(term));
        if (!matched.length) continue;
        for (const term of matched) frequency.set(term, (frequency.get(term) ?? 0) + 1);
        hits.push({ seq, topic: turn.topic, terms: matched });
      }
      const ranked = hits.map((hit) => ({
        ...hit, terms: hit.terms.sort((a, b) => frequency.get(a)! - frequency.get(b)! || (a < b ? -1 : 1)),
        score: hit.terms.reduce((sum, term) => sum + 1 / frequency.get(term)!, 0),
      })).sort((a, b) => b.score - a.score || b.seq - a.seq);
      const best = new Map<number, HistoryMatch>();
      for (const hit of ranked) {
        const topic = hit.topic ?? hit.seq;
        if (!best.has(topic)) best.set(topic, hit);
        if (best.size === MAX_OLDER_TOPICS) break;
      }
      return [...best.values()];
    },
    latestReply(root, before) {
      let latest: number | undefined;
      for (let i = root; i < before && turns[i]!.topic === root; i++) {
        if (turns[i]!.messages.some((message) => message.role === "assistant")) latest = i;
      }
      return latest;
    },
  });
}
