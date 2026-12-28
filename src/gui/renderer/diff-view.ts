import type { ArchivedChangeSummary } from "../transcript";
import { el, element, errorText, getBridge } from "./dom";
import { setStatus } from "./status";
import { interpolate, translate } from "./i18n";
import { t, type RendererStore } from "./state";
import type { DiffDisplayLine, FileChange, Language } from "./types";

export function botChanges(store: RendererStore): FileChange[] {
  const bot = store.currentBot;
  return bot?.turns.flatMap((turn) => turn.changes ?? []) ?? [];
}

/** The hunks of a unified patch, which is how an action describes a change that is not applied yet. */
export function patchHunks(patch: string): Pick<FileChange, "hunks" | "truncated"> {
  const hunks: FileChange["hunks"] = [];
  let truncated = false;
  for (const line of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (header) {
      const [oldStart, oldLines, newStart, newLines] = header.slice(1).map((value) => Number(value ?? 1)) as [number, number, number, number];
      hunks.push({ oldStart, oldLines, newStart, newLines, lines: [] });
    } else if (hunks.length > 0 && /^[ +\-\\]/u.test(line)) {
      hunks.at(-1)!.lines.push(line);
    } else if (line.startsWith("... diff truncated")) {
      truncated = true;
    }
  }
  return { hunks, truncated };
}

export function diffDisplayLines(change: Pick<FileChange, "hunks">, language: Language = "en"): DiffDisplayLine[] {
  // A file that only uses CRLF would show a carriage return on every line; mixed endings stay visible.
  const crlf = change.hunks.every((hunk) => hunk.lines.every((line) => line.startsWith("\\") || line.endsWith("\r")));
  return change.hunks.flatMap((hunk) => {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    const lines: DiffDisplayLine[] = [{ kind: "hunk", text: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@` }];
    for (const line of hunk.lines) {
      if (line.startsWith("\\")) {
        lines.push({ kind: "note", marker: "\\", text: translate(language, "noNewline") });
      } else {
        const kind = line.startsWith("+") ? "addition" : line.startsWith("-") ? "deletion" : "context";
        lines.push({
          kind,
          marker: line[0],
          text: line.slice(1, crlf ? -1 : undefined),
          ...(kind !== "addition" ? { oldLine: oldLine++ } : {}),
          ...(kind !== "deletion" ? { newLine: newLine++ } : {}),
        });
      }
    }
    return lines;
  });
}

export function fileChangeText(change: FileChange, language: Language = "en"): string {
  return [
    `--- ${change.operation === "create" ? "/dev/null" : change.path}`,
    `+++ ${change.path}`,
    ...change.hunks.flatMap((hunk) => [`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines]),
    ...(change.truncated ? [`... ${translate(language, "diffTruncated")}`] : []),
    "",
  ].join("\n");
}

export function diffRow(line: DiffDisplayLine): HTMLElement {
  if (line.kind === "hunk") return el("div", "diff-row hunk", line.text);
  const safeText = line.text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return el("div", `diff-row ${line.kind}`,
    ...[line.oldLine, line.newLine].map((n) => el("span", { className: "diff-number", attrs: { "aria-hidden": "true" } }, n === undefined ? "" : String(n))),
    el("span", "diff-marker", line.marker ?? ""),
    el("code", "diff-code", safeText),
  );
}

// Rebuilding the drawer (e.g. on a language change) can reuse an open card's pending read.
// Dropping a page releases its snapshots along with the summaries.
const snapshots = new WeakMap<ArchivedChangeSummary, Promise<FileChange | undefined>>();

export function fileChangeCard(store: RendererStore, change: FileChange | ArchivedChangeSummary, open = false): HTMLDetailsElement {
  const card = el("details", { className: "file-change", open, dataset: { changeId: change.id } });
  const summary = el("summary", undefined,
    el("span", { className: "change-path", title: change.path }, change.path),
    el("span", "change-operation", t(store, change.operation === "create" ? "createdFile" : change.operation === "edit" ? "editedFile" : "replacedFile")),
    el("span", "change-stats",
      change.additions !== null && change.deletions !== null && el("span", "diff-additions", `+${change.additions}`),
      change.additions !== null && change.deletions !== null && el("span", "diff-deletions", `−${change.deletions}`),
    ),
  );
  card.append(summary);
  const show = (change: FileChange): void => {
    const body = el("div", "diff-body");
    const language = store.state?.language ?? "en";
    const rows = diffDisplayLines(change, language);
    if (rows.length > 0) {
      const copy = el("button", {
        type: "button",
        className: "diff-copy",
        onClick: () => {
          void (async () => {
            try {
              await navigator.clipboard.writeText(fileChangeText(change, language));
              copy.textContent = t(store, "copiedDiff");
            } catch { copy.textContent = t(store, "copyDiffFailed"); }
          })();
        },
      }, t(store, "copyDiff"));
      const grid = el("div", "diff-grid");
      const scroll = el("div", {
        className: "diff-lines",
        tabIndex: 0,
        attrs: { role: "region", "aria-label": `${t(store, "changes")} · ${change.path}` },
      }, grid);
      let expanded = false;
      const appendRow = (line: DiffDisplayLine): void => grid.append(diffRow(line));
      const renderRows = (): void => {
        grid.replaceChildren();
        if (rows.length <= 16 || expanded) rows.forEach(appendRow);
        else rows.slice(0, 8).forEach(appendRow);
        if (rows.length > 16) {
          grid.append(el("button", {
            type: "button",
            className: "diff-expand",
            attrs: { "aria-expanded": String(expanded) },
            onClick: () => {
              expanded = !expanded;
              renderRows();
              grid.querySelector<HTMLButtonElement>(".diff-expand")?.focus({ preventScroll: true });
            },
          }, expanded ? t(store, "collapseDiff") : interpolate(t(store, "showDiffLines"), { count: rows.length - 16 })));
          if (!expanded) rows.slice(-8).forEach(appendRow);
        }
      };
      renderRows();
      body.append(el("div", "diff-toolbar", copy), scroll);
    } else {
      body.append(el("p", "diff-notice", t(store, change.additions === null ? "diffUnavailable" : change.operation === "create" ? "emptyFileCreated" : "noTextChanges")));
    }
    if (change.truncated && change.additions !== null) body.append(el("p", "diff-notice", t(store, "diffTruncated")));
    card.append(body);
  };
  const archive = "hunks" in change ? undefined : store.currentBot.changeArchive;
  let loaded = false;
  const load = async (): Promise<void> => {
    if (loaded) return;
    loaded = true;
    if ("hunks" in change) return show(change);
    const bot = store.currentBot;
    if (!archive || bot.changeArchive !== archive) return;
    const current = () => store.currentBot === bot && bot.changeArchive === archive && card.isConnected;
    const notice = el("p", "diff-notice", t(store, "storageLoading"));
    card.append(notice);
    try {
      const request = snapshots.get(change) ?? getBridge().botChangeDetail(bot.id, change);
      snapshots.set(change, request);
      const detail = await request;
      if (!current()) return;
      if (!detail) {
        notice.textContent = t(store, "missingChange");
        return;
      }
      notice.remove();
      show(detail);
    } catch (error) {
      snapshots.delete(change);
      if (!current()) return;
      notice.replaceChildren(errorText(error), " ", el("button", {
        type: "button", className: "small-button", onClick: () => {
          notice.remove();
          loaded = false;
          void load();
        },
      }, t(store, "retry")));
    }
  };
  card.addEventListener("toggle", () => { if (card.open) void load(); });
  if (open) void load();
  return card;
}

export async function loadOlderChanges(store: RendererStore): Promise<void> {
  const bot = store.currentBot;
  const before = bot.before;
  if (before === undefined || !bot.olderChangePaths.length || bot.changeArchive?.status === "loading") return;
  const archive = bot.changeArchive ??= { changes: [], status: "loading" };
  if (archive.status === "ready" && !archive.cursor) return;
  const current = () => store.currentBot === bot && bot.before === before && bot.changeArchive === archive;
  archive.status = "loading";
  try {
    const page = await getBridge().olderBotChanges(bot.id, before, archive.cursor);
    if (!current()) return;
    archive.changes.push(...page.changes);
    archive.cursor = page.cursor;
    archive.status = "ready";
  } catch (error) {
    if (!current()) return;
    archive.status = "failed";
    setStatus(store, errorText(error), "error");
  }
  renderChanges(store);
}

export function renderChanges(store: RendererStore): void {
  const bot = store.currentBot;
  const hasArchive = bot?.before !== undefined && bot.olderChangePaths.length > 0;
  if (store.drawerPage === "changes" && hasArchive && !bot.changeArchive) void loadOlderChanges(store);
  const archive = bot?.changeArchive;
  const more = hasArchive && (archive?.status !== "ready" || archive.cursor !== undefined);
  // Prefer the full timeline snapshot if an archived change has since entered the timeline.
  const changes = new Map<string, FileChange | ArchivedChangeSummary>();
  for (const change of [...botChanges(store).reverse(), ...(archive?.changes ?? [])]) {
    if (!changes.has(change.id)) changes.set(change.id, change);
  }
  const count = element<HTMLSpanElement>("changes-count");
  const files = new Set(bot?.olderChangePaths);
  for (const change of changes.values()) files.add(change.path);
  count.hidden = files.size === 0;
  count.textContent = String(files.size);
  element<HTMLDivElement>("changes-summary").textContent = changes.size === 0 ? ""
    : interpolate(t(store, more ? "changesShown" : "changesSummary"), { files: files.size, changes: changes.size });
  const list = element<HTMLDivElement>("change-list");
  const open = new Set(list.dataset.botId === bot?.id
    ? Array.from(list.querySelectorAll<HTMLDetailsElement>(".file-change[open]"), (card) => card.dataset.changeId) : []);
  list.dataset.botId = bot?.id ?? "";
  list.replaceChildren();
  for (const change of changes.values()) list.append(fileChangeCard(store, change, open.has(change.id)));
  if (more) {
    const button = el("button", {
      type: "button", className: "small-button older-changes", disabled: archive?.status === "loading",
      onClick: () => {
        button.disabled = true;
        button.textContent = t(store, "storageLoading");
        void loadOlderChanges(store);
      },
    }, t(store, archive?.status === "loading" ? "storageLoading" : archive?.status === "failed" ? "retry" : "olderChanges"));
    list.append(button);
  } else if (changes.size === 0) {
    list.append(el("p", "empty", t(store, "noChanges")));
  }
}
