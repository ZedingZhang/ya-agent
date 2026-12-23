import { el, element, errorText, getBridge } from "./dom";
import { setStatus } from "./status";
import { interpolate, translate } from "./i18n";
import { t, type RendererStore } from "./state";
import type { DiffDisplayLine, FileChange, Language } from "./types";

export function botChanges(store: RendererStore): FileChange[] {
  const bot = store.currentBot;
  return bot ? [...(bot.olderChanges ?? []), ...bot.turns.flatMap((turn) => turn.changes ?? [])] : [];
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

export function fileChangeCard(store: RendererStore, change: FileChange, open = false): HTMLDetailsElement {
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
  let loaded = false;
  const load = (): void => {
    if (loaded) return;
    loaded = true;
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
  card.addEventListener("toggle", () => { if (card.open) load(); });
  if (open) load();
  return card;
}

export function renderChanges(store: RendererStore): void {
  const bot = store.currentBot;
  const before = bot?.before;
  if (store.drawerPage === "changes" && before !== undefined && bot.olderChangePaths.length
    && !bot.olderChanges && !bot.olderChangesRequest) {
    const request = getBridge().olderBotChanges(bot.id, before);
    bot.olderChangesRequest = request;
    void request.then((changes) => {
      if (bot.olderChangesRequest !== request) return;
      bot.olderChanges = changes;
      if (store.currentBot === bot) renderChanges(store);
    }).catch((error: unknown) => {
      if (store.currentBot === bot && bot.olderChangesRequest === request) setStatus(store, errorText(error), "error");
    }).finally(() => { if (bot.olderChangesRequest === request) bot.olderChangesRequest = undefined; });
  }
  const changes = botChanges(store);
  const count = element<HTMLSpanElement>("changes-count");
  const files = new Set([...(bot?.olderChangePaths ?? []), ...changes.map((change) => change.path)]).size;
  count.hidden = files === 0;
  count.textContent = String(files);
  element<HTMLDivElement>("changes-summary").textContent = changes.length === 0 ? ""
    : interpolate(t(store, "changesSummary"), { files, changes: changes.length });
  const list = element<HTMLDivElement>("change-list");
  const open = new Set(Array.from(list.querySelectorAll<HTMLDetailsElement>(".file-change[open]"), (card) => card.dataset.changeId));
  list.replaceChildren();
  if (changes.length === 0) {
    list.append(el("p", "empty", t(store, "noChanges")));
  } else {
    // Each entry is the diff at the time of the operation, including repeated edits to one path.
    for (const change of changes.toReversed()) list.append(fileChangeCard(store, change, open.has(change.id)));
  }
}
