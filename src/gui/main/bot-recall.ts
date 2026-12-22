import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { botRecallQuery, historyTerms, MAX_OLDER_TOPICS, recallBotHistory, startsHistoryTopic, type HistoryHit, type HistoryTurn } from "../../bot-history";
import type { ConversationMessage } from "../../types";

type Row = Record<string, SQLOutputValue>;
const dialogue = "task, CASE WHEN status = 'complete' THEN answer ELSE '' END AS reply";

function messages(row: Row): ConversationMessage[] {
  const turn: ConversationMessage[] = [{ role: "user", content: String(row.task) }];
  if (row.reply) turn.push({ role: "assistant", content: String(row.reply) });
  return turn;
}

function hit(row: Row): HistoryHit {
  return { seq: Number(row.seq), topic: row.topic === null ? null : Number(row.topic) };
}

// These tables contain derived data only. The transcript and the reviewable Octop cards own their original content.
export function installBotRecall(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE turn_recall (
      seq INTEGER PRIMARY KEY REFERENCES turns(seq) ON DELETE CASCADE,
      bot_id TEXT NOT NULL, topic INTEGER REFERENCES turns(seq) ON DELETE SET NULL, has_reply INTEGER NOT NULL
    );
    CREATE INDEX recall_by_bot ON turn_recall(bot_id, seq);
    CREATE INDEX recall_by_topic ON turn_recall(topic, has_reply, seq);
    CREATE TABLE turn_terms (
      bot_id TEXT NOT NULL, term TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES turns(seq) ON DELETE CASCADE,
      PRIMARY KEY (bot_id, term, seq)
    ) WITHOUT ROWID;
    CREATE INDEX terms_by_turn ON turn_terms(seq);
  `);
  for (const row of db.prepare(`SELECT seq, bot_id, ${dialogue} FROM turns ORDER BY seq`).iterate()) {
    indexBotTurn(db, String(row.bot_id), Number(row.seq), String(row.task), String(row.reply));
  }
}

/** Called in the same write transaction as the source turn, only when model-visible dialogue changes. */
export function indexBotTurn(db: DatabaseSync, botId: string, seq: number, task: string, reply: string, oldTask?: string): void {
  const starts = startsHistoryTopic(task);
  if (oldTask === undefined || starts !== startsHistoryTopic(oldTask)) {
    // An explicit continuation belongs to the immediately preceding work, even across restarts.
    const topic = starts ? seq : db.prepare("SELECT topic FROM turn_recall WHERE bot_id = ? AND seq < ? ORDER BY seq DESC LIMIT 1")
      .get(botId, seq)?.topic ?? null;
    if (oldTask !== undefined) {
      // Move only this task's later continuations. A deleted root leaves its surviving turns unlinked.
      db.prepare(`UPDATE turn_recall SET topic = ? WHERE seq > ?
        AND topic = (SELECT topic FROM turn_recall WHERE seq = ?)`).run(topic, seq, seq);
    }
    db.prepare(`INSERT INTO turn_recall (seq, bot_id, topic, has_reply) VALUES (?, ?, ?, ?)
      ON CONFLICT(seq) DO UPDATE SET topic = excluded.topic, has_reply = excluded.has_reply`)
      .run(seq, botId, topic, Number(Boolean(reply)));
  } else {
    db.prepare("UPDATE turn_recall SET has_reply = ? WHERE seq = ?").run(Number(Boolean(reply)), seq);
  }
  if (oldTask !== undefined) db.prepare("DELETE FROM turn_terms WHERE seq = ?").run(seq);
  const terms = historyTerms(task + "\n" + reply);
  db.prepare("INSERT INTO turn_terms (bot_id, term, seq) SELECT ?, value, ? FROM json_each(?)")
    .run(botId, seq, JSON.stringify(terms));
}

export function readBotRecallQuery(db: DatabaseSync, botId: string, task: string): string {
  return botRecallQuery(task, () => db.prepare(`SELECT root.task FROM
    (SELECT topic FROM turn_recall WHERE bot_id = ? ORDER BY seq DESC LIMIT 1) latest
    JOIN turns root ON root.seq = latest.topic`).get(botId)?.task as string | undefined);
}

/** Recalls saved turns, only those before `end` when it is given. */
export function readBotContext(db: DatabaseSync, botId: string, task: string, end = Number.MAX_SAFE_INTEGER) {
  const memoryQuery = readBotRecallQuery(db, botId, task);
  const recent = db.prepare(`SELECT t.seq, r.topic, ${dialogue} FROM turns t
    JOIN turn_recall r ON r.seq = t.seq WHERE t.bot_id = ? AND t.seq < ? ORDER BY t.seq DESC`);
  const byId = db.prepare(`SELECT ${dialogue} FROM turns WHERE bot_id = ? AND seq = ?`);
  const last = db.prepare("SELECT seq FROM turn_recall WHERE topic = ? AND has_reply = 1 AND seq < ? ORDER BY seq DESC LIMIT 1");
  const history = recallBotHistory(task, memoryQuery, {
    *newest(before): Iterable<HistoryTurn> {
      for (const row of recent.iterate(botId, Math.min(before, end))) yield { ...hit(row), messages: messages(row) };
    },
    opening: () => db.prepare("SELECT seq FROM turns WHERE bot_id = ? ORDER BY seq LIMIT 1").get(botId)?.seq as number | undefined,
    messages: (seq) => messages(byId.get(botId, seq)!),
    ranked(terms, before) {
      // Score the matching index entries before limiting results. Two common terms together can identify one old task.
      const rows = db.prepare(`WITH hits AS MATERIALIZED (
          SELECT term, seq FROM turn_terms WHERE bot_id = ? AND term IN (SELECT value FROM json_each(?)) AND seq < ?
        ), frequency AS (
          SELECT term, count(*) AS n FROM hits GROUP BY term
        ), scored AS (
          SELECT seq, sum(1.0 / n) AS score, json_group_array(term ORDER BY n, term) AS terms
          FROM hits JOIN frequency USING(term) GROUP BY seq
        ), topics AS (
          SELECT scored.*, r.topic, row_number() OVER
            (PARTITION BY coalesce(r.topic, scored.seq) ORDER BY score DESC, scored.seq DESC) AS place
          FROM scored JOIN turn_recall r USING(seq)
        ) SELECT seq, topic, terms FROM topics WHERE place = 1 ORDER BY score DESC, seq DESC LIMIT ?`)
        .all(botId, JSON.stringify(terms), before, MAX_OLDER_TOPICS);
      return rows.map((row) => ({ ...hit(row), terms: JSON.parse(String(row.terms)) as string[] }));
    },
    latestReply: (topic, before) => last.get(topic, before)?.seq as number | undefined,
  });
  return { history, memoryQuery };
}
