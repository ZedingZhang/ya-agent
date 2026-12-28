import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { FileChange } from "../../file-diff";
import { isRecord } from "../../guards";
import type { HistoryEntry } from "../../history";
import { BOT_CHANGE_PAGE_SIZE, BOT_PAGE_SIZE, readSavedTurn, savedActivities, validSavedFileChange, type ArchivedChangeCursor, type ArchivedChangePage, type ArchivedChangeSummary, type BotIndex, type BotMetadata, type BotPage, type ConversationTurn, type HistoryUpdate } from "../transcript";
import { indexBotTurn, installBotRecall, readBotContext } from "./bot-recall";
import { restoreBotIds, validBotId } from "./validators";

type Row = Record<string, SQLOutputValue>;
const SCHEMA_VERSION = 2;

function readMetadata(value: unknown, id: string): BotMetadata {
  if (!isRecord(value) || typeof value.title !== "string" || typeof value.draft !== "string"
    || typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) throw new Error("Invalid bot profile.");
  return { id, title: value.title.trim() || "Ya", instructions: typeof value.instructions === "string" ? value.instructions : "",
    draft: value.draft, updatedAt: value.updatedAt, activities: savedActivities(value.activities), ...(value.pinned === true ? { pinned: true } : {}) };
}

function decodeTurn(row: Row): ConversationTurn {
  const details = JSON.parse(String(row.details)) as Pick<ConversationTurn, "images" | "commands" | "partial" | "committedActivities" | "steps" | "durationMs" | "tokens">;
  const status = row.status as ConversationTurn["status"];
  return {
    ...details, turnId: String(row.turn_id), task: String(row.task), answer: String(row.answer),
    changes: JSON.parse(String(row.changes)) as FileChange[], status: status === "running" ? "interrupted" : status,
    ...(row.created_at === null ? {} : { createdAt: Number(row.created_at) }),
    ...(row.task_id === null ? {} : { taskId: String(row.task_id) }),
  };
}

export class BotHistoryStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
      const version = () => {
        const current = Number(this.db.prepare("PRAGMA user_version").get()!.user_version);
        if (current < 0 || current > SCHEMA_VERSION) throw new Error("Unsupported bot history schema version.");
        return current;
      };
      const initial = version();
      this.db.exec("PRAGMA journal_mode = WAL");
      if (initial !== SCHEMA_VERSION) this.transaction(() => {
        const current = version(); // Another opener may have finished the migration while we waited.
        if (current === SCHEMA_VERSION) return;
        if (current === 0) this.db.exec(`
          CREATE TABLE IF NOT EXISTS bots (id TEXT PRIMARY KEY, profile TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS workspace (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1), active_id TEXT NOT NULL, collapsed INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS turns (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL REFERENCES bots(id),
            turn_id TEXT NOT NULL, task TEXT NOT NULL, answer TEXT NOT NULL, status TEXT NOT NULL,
            created_at INTEGER, task_id TEXT, details TEXT NOT NULL, changes TEXT NOT NULL,
            change_paths TEXT NOT NULL, bytes INTEGER NOT NULL, UNIQUE(bot_id, turn_id)
          );
          CREATE INDEX IF NOT EXISTS turns_by_bot ON turns(bot_id, seq);
          CREATE INDEX IF NOT EXISTS turns_with_changes ON turns(bot_id, seq, change_paths) WHERE change_paths <> '[]';
          CREATE INDEX IF NOT EXISTS turns_with_answers ON turns(bot_id, seq) WHERE status = 'complete' AND answer <> '';
          CREATE INDEX IF NOT EXISTS turns_without_date ON turns(task_id) WHERE created_at IS NULL AND task_id IS NOT NULL;
        `);
        installBotRecall(this.db);
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  private transaction<T>(operation: () => T, mode: "write" | "read" = "write"): T {
    this.db.exec(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  index(): BotIndex | undefined {
    const workspace = this.db.prepare("SELECT active_id, collapsed FROM workspace").get();
    if (!workspace) return undefined;
    const bots = this.db.prepare(`SELECT profile, (SELECT count(*) FROM turns WHERE bot_id = bots.id) AS count
      FROM bots ORDER BY rowid`).all().map((row) => ({ ...JSON.parse(String(row.profile)) as BotMetadata, turnCount: Number(row.count) }));
    return { bots, activeId: String(workspace.active_id), sidebarCollapsed: Boolean(workspace.collapsed) };
  }

  private putProfile(profile: BotMetadata): void {
    this.db.prepare(`INSERT INTO bots (id, profile) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET profile = excluded.profile
      WHERE profile <> excluded.profile`).run(profile.id, JSON.stringify(profile));
  }

  private putTurn(botId: string, turn: ConversationTurn): void {
    const { turnId, createdAt, taskId, task, answer, status, changes, ...details } = turn;
    if (!validBotId(turnId)) throw new Error("Invalid turn ID.");
    const reply = status === "complete" ? answer : "";
    const prior = this.db.prepare(`SELECT task, (CASE WHEN status = 'complete' THEN answer ELSE '' END) <> ? AS reply_changed
      FROM turns WHERE bot_id = ? AND turn_id = ?`).get(reply, botId, turnId);
    const row = this.db.prepare(`INSERT INTO turns (bot_id, turn_id, task, answer, status, created_at, task_id, details, changes, change_paths, bytes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(bot_id, turn_id) DO UPDATE SET
      task = excluded.task, answer = excluded.answer, status = excluded.status, created_at = coalesce(excluded.created_at, turns.created_at),
      task_id = excluded.task_id, details = excluded.details, changes = excluded.changes,
      change_paths = excluded.change_paths, bytes = excluded.bytes RETURNING seq`).get(botId, turnId, task, answer, status, createdAt ?? null,
      taskId ?? null, JSON.stringify(details), JSON.stringify(changes), JSON.stringify([...new Set(changes.map((change) => change.path))]),
      Buffer.byteLength(JSON.stringify(turn)));
    if (!prior || prior.task !== task || prior.reply_changed) {
      indexBotTurn(this.db, botId, Number(row!.seq), task, reply, prior?.task as string | undefined);
    }
  }

  // A committed workspace row is the import marker. A second opener or a retry after a crash sees the same IDs.
  importLegacy(raw: string | null): BotIndex {
    this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM workspace").get()) return;
      const saved: unknown = raw === null ? { sessions: [] } : JSON.parse(raw);
      if (!isRecord(saved) || !Array.isArray(saved.sessions)) throw new Error("Invalid saved bot history.");
      // A damaged profile can still own a folder grant, so count its ID before dropping it.
      const ids = restoreBotIds(saved.sessions.map((bot: unknown) => isRecord(bot) ? bot.id : undefined));
      let activeId: string | undefined;
      let firstId: string | undefined;
      for (const [index, bot] of saved.sessions.entries()) {
        if (!isRecord(bot) || typeof bot.title !== "string" || typeof bot.draft !== "string" || !Number.isFinite(bot.updatedAt)
          || !Array.isArray(bot.turns)) continue;
        const id = ids[index]!;
        firstId ??= id;
        if (bot.id === saved.activeId) activeId ??= id;
        this.putProfile(readMetadata(bot, id));
        const turnIds = new Set<string>();
        for (const value of bot.turns) {
          const turn = readSavedTurn(value);
          if (!turn) continue;
          if (!validBotId(turn.turnId) || turnIds.has(turn.turnId)) turn.turnId = randomUUID();
          turnIds.add(turn.turnId);
          this.putTurn(id, turn);
        }
      }
      if (!firstId) {
        firstId = randomUUID();
        this.putProfile({ id: firstId, title: "Ya", instructions: "", draft: "", updatedAt: Date.now(), activities: [] });
      }
      this.db.prepare("INSERT INTO workspace VALUES (1, ?, ?)").run(activeId ?? firstId, Number(saved.sidebarCollapsed === true));
    });
    return this.index()!;
  }

  save(update: HistoryUpdate): void {
    if (!validBotId(update?.activeId) || typeof update.sidebarCollapsed !== "boolean" || !Array.isArray(update.bots)) {
      throw new Error("Invalid bot history update.");
    }
    this.transaction(() => {
      for (const { profile, turns } of update.bots) {
        if (!validBotId(profile?.id) || !Array.isArray(turns)) throw new Error("Invalid bot update.");
        this.putProfile(readMetadata(profile, profile.id));
        for (const value of turns) {
          const turn = readSavedTurn(value);
          if (!turn) throw new Error("Invalid conversation turn.");
          this.putTurn(profile.id, turn);
        }
      }
      const collapsed = Number(update.sidebarCollapsed);
      this.db.prepare("UPDATE workspace SET active_id = ?, collapsed = ? WHERE active_id <> ? OR collapsed <> ?")
        .run(update.activeId, collapsed, update.activeId, collapsed);
    });
  }

  page(id: string, before = Number.MAX_SAFE_INTEGER): BotPage {
    const rows = this.db.prepare(`SELECT * FROM turns WHERE bot_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`)
      .all(id, before, BOT_PAGE_SIZE + 1);
    const more = rows.length > BOT_PAGE_SIZE;
    if (more) rows.pop();
    const turns = rows.reverse().map(decodeTurn);
    if (!more) return { turns, olderChangePaths: [] };
    const cursor = Number(rows[0]!.seq);
    const paths = this.db.prepare(`SELECT DISTINCT path.value FROM turns, json_each(change_paths) AS path
      WHERE bot_id = ? AND seq < ? AND change_paths <> '[]'`).all(id, cursor);
    return { turns, before: cursor, olderChangePaths: paths.map((row) => String(row.value)) };
  }

  findTurn(id: string, turnId: string): { turn: ConversationTurn; latest: boolean } | undefined {
    const row = this.db.prepare(`SELECT *, seq = (SELECT max(seq) FROM turns WHERE bot_id = ?) AS latest
      FROM turns WHERE bot_id = ? AND turn_id = ?`).get(id, id, turnId);
    if (row) return { turn: decodeTurn(row), latest: Boolean(row.latest) };
  }

  archivedChangePage(id: string, before: number, cursor?: ArchivedChangeCursor, pageSize = BOT_CHANGE_PAGE_SIZE): ArchivedChangePage {
    if (!validBotId(id) || !Number.isSafeInteger(before) || before <= 0
      || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > BOT_CHANGE_PAGE_SIZE
      || (cursor !== undefined && (!Number.isSafeInteger(cursor.seq) || cursor.seq <= 0 || cursor.seq >= before
        || !Number.isSafeInteger(cursor.position) || cursor.position < 0))) {
      throw new Error("Invalid archived change page request.");
    }

    if (cursor) {
      const anchor = this.db.prepare(`SELECT 1 FROM turns
        WHERE bot_id = ? AND seq = ? AND seq < ?
          AND EXISTS (SELECT 1 FROM json_each(turns.changes) AS item WHERE CAST(item.key AS INTEGER) = ?)`)
        .get(id, cursor.seq, before, cursor.position);
      if (!anchor) throw new Error("Invalid archived change cursor.");
    }

    // Limit the source turns before expanding their JSON arrays. Only summary fields cross IPC.
    const rows = this.db.prepare(`WITH page_turns AS (
        SELECT seq, turn_id, changes FROM turns
        WHERE bot_id = ? AND seq < ? AND change_paths <> '[]'
          AND (? IS NULL OR seq <= ?)
        ORDER BY seq DESC LIMIT ?
      )
      SELECT page_turns.seq, page_turns.turn_id, CAST(item.key AS INTEGER) AS position,
        json_extract(item.value, '$.id') AS id, json_extract(item.value, '$.path') AS path,
        json_extract(item.value, '$.operation') AS operation,
        json_extract(item.value, '$.additions') AS additions, json_extract(item.value, '$.deletions') AS deletions
      FROM page_turns CROSS JOIN json_each(page_turns.changes) AS item
      WHERE (? IS NULL OR page_turns.seq < ? OR
        (page_turns.seq = ? AND CAST(item.key AS INTEGER) < ?))
      ORDER BY page_turns.seq DESC, CAST(item.key AS INTEGER) DESC LIMIT ?`)
      .all(id, before, cursor?.seq ?? null, cursor?.seq ?? null, pageSize + (cursor ? 2 : 1),
        cursor?.seq ?? null, cursor?.seq ?? null, cursor?.seq ?? null, cursor?.position ?? null, pageSize + 1);

    const changes: ArchivedChangeSummary[] = rows.map((row) => {
      const operation = String(row.operation);
      const additions = row.additions === null ? null : Number(row.additions);
      const deletions = row.deletions === null ? null : Number(row.deletions);
      if (typeof row.id !== "string" || !validBotId(row.id) || typeof row.path !== "string" || !row.path
        || !["create", "write", "edit"].includes(operation) || typeof row.turn_id !== "string" || !validBotId(row.turn_id)
        || !Number.isSafeInteger(Number(row.seq)) || !Number.isSafeInteger(Number(row.position))
        || (additions !== null && (!Number.isSafeInteger(additions) || additions < 0))
        || (deletions !== null && (!Number.isSafeInteger(deletions) || deletions < 0))) {
        throw new Error("Invalid archived change summary.");
      }
      return {
        id: row.id, path: row.path, operation: operation as ArchivedChangeSummary["operation"],
        additions, deletions, seq: Number(row.seq), turnId: row.turn_id, position: Number(row.position),
      };
    });
    const hasMore = changes.length > pageSize;
    const page = changes.slice(0, pageSize);
    const last = page.at(-1);
    return {
      changes: page,
      ...(hasMore && last ? { cursor: { seq: last.seq, position: last.position } } : {}),
      hasMore,
    };
  }

  archivedChangeDetail(id: string, seq: number, turnId: string, position: number, changeId: string): FileChange | undefined {
    if (!validBotId(id) || !Number.isSafeInteger(seq) || seq <= 0 || !validBotId(turnId)
      || !Number.isSafeInteger(position) || position < 0 || !validBotId(changeId)) {
      throw new Error("Invalid archived change detail request.");
    }
    const row = this.db.prepare(`SELECT item.value AS snapshot
      FROM turns AS turn CROSS JOIN json_each(turn.changes) AS item
      WHERE turn.bot_id = ? AND turn.seq = ? AND turn.turn_id = ?
        AND CAST(item.key AS INTEGER) = ? AND json_extract(item.value, '$.id') = ? LIMIT 1`)
      .get(id, seq, turnId, position, changeId);
    if (!row) return undefined;
    const detail: unknown = JSON.parse(String(row.snapshot));
    if (!validSavedFileChange(detail)) throw new Error("Invalid archived file change.");
    return detail;
  }

  /** Leaves out the turns in `kept`, provided they still are the bot's latest saved turns; `live` tells whether they are. */
  context(id: string, task: string, kept: string[] = []) {
    // Keep the recent window and all subsequent lookups on the same snapshot during cleanup or edits.
    return this.transaction(() => {
      const latest = this.db.prepare("SELECT seq, turn_id FROM turns WHERE bot_id = ? ORDER BY seq DESC LIMIT ?").all(id, kept.length).reverse();
      const live = latest.length === kept.length && latest.every((row, index) => row.turn_id === kept[index]);
      return { history: readBotContext(this.db, id, task, live && kept.length ? Number(latest[0]!.seq) : undefined), live };
    }, "read");
  }

  needsDates(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM turns WHERE created_at IS NULL AND task_id IS NOT NULL LIMIT 1").get());
  }

  restoreDates(tasks: Array<{ id: string; timestamp: number }>): void {
    if (!tasks.length || !this.needsDates()) return;
    const update = this.db.prepare("UPDATE turns SET created_at = ? WHERE created_at IS NULL AND task_id = ?");
    this.transaction(() => {
      for (const { id, timestamp } of tasks) if (Number.isFinite(timestamp)) update.run(timestamp, id);
    });
  }

  entries(): HistoryEntry[] {
    const rows = this.db.prepare(`WITH latest AS MATERIALIZED (
        SELECT (SELECT max(seq) FROM turns WHERE bot_id = bots.id) AS seq,
               length(CAST(json_extract(profile, '$.activities') AS BLOB)) - 2 AS activity_bytes FROM bots
      ) SELECT turns.seq, created_at, bytes + coalesce(latest.activity_bytes, 0) AS size
      FROM turns LEFT JOIN latest ON latest.seq = turns.seq`).all();
    return rows.map((row) => ({ id: String(row.seq), timestamp: row.created_at === null ? null : Number(row.created_at), bytes: Number(row.size) }));
  }

  deleteEntries(ids: string[]): number {
    const selected = JSON.stringify(ids);
    return this.transaction(() => {
      this.db.prepare(`UPDATE bots SET profile = json_set(profile, '$.activities', json('[]'))
        WHERE (SELECT max(seq) FROM turns WHERE bot_id = bots.id) IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`).run(selected);
      return Number(this.db.prepare("DELETE FROM turns WHERE seq IN (SELECT CAST(value AS INTEGER) FROM json_each(?))").run(selected).changes);
    });
  }
}
