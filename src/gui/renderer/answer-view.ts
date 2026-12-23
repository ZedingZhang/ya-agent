import { el, getBridge } from "./dom";
import { translate } from "./i18n";
import type { Language } from "./types";

export type InlineToken =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "italic"; text: string }
  | { kind: "link"; text: string; url?: string };

export interface MarkdownListItem {
  text: string;
  /** Set on "[ ]" and "[x]" items. */
  checked?: boolean;
  lists?: MarkdownList[];
}

export interface MarkdownList {
  kind: "list";
  /** The first number of an ordered list. */
  start?: number;
  items: MarkdownListItem[];
}

export type MarkdownBlock =
  | { kind: "code"; lines: string[] }
  | { kind: "heading"; level: number; text: string }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "hr" }
  | MarkdownList
  | { kind: "quote"; text: string }
  | { kind: "paragraph"; text: string };

export type MarkdownRenderer = (container: HTMLElement, markdown: string) => void;

export function answerDisplayText(text: string): string {
  return text.replace(/[\x00-\x08\x0B-\x1F\x7F]/gu, "");
}

export class StreamingAnswerPreview {
  private readonly paragraph = document.createElement("p");
  private pending = "";
  private frame?: number;

  constructor(container: HTMLElement, private readonly onPaint: () => void) {
    container.classList.remove("busy-answer");
    container.replaceChildren(this.paragraph);
  }

  append(chunk: string): void {
    this.pending += answerDisplayText(chunk);
    if (this.frame !== undefined || !this.pending) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      this.paragraph.append(this.pending);
      this.pending = "";
      this.onPaint();
    });
  }

  cancel(): void {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
  }
}

function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/u, "").replace(/\|$/u, "").split("|").map((cell) => cell.trim());
}

function tableSeparator(line: string): boolean {
  const cells = tableCells(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/u.test(cell));
}

const RULE_PATTERN = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/u;

interface ListLine {
  indent: number;
  start?: number;
  text: string;
}

function listLine(line: string): ListLine | undefined {
  const match = RULE_PATTERN.test(line) ? null : line.match(/^(\s*)(?:[-+*]|(\d{1,9})[.)])\s+(.+)$/u);
  if (!match) return undefined;
  return {
    indent: (match[1] ?? "").replaceAll("\t", "    ").length,
    ...(match[2] === undefined ? {} : { start: Number(match[2]) }),
    text: match[3] ?? "",
  };
}

function listItem(text: string): MarkdownListItem {
  const task = text.match(/^\[([ xX])\]\s+(.+)$/u);
  return task ? { text: task[2] ?? "", checked: task[1] !== " " } : { text };
}

/** Nests items by indentation: two or more columns past the enclosing item start a list inside it. */
function buildLists(lines: ListLine[]): MarkdownList[] {
  const roots: MarkdownList[] = [];
  const levels: Array<{ indent: number; lists: MarkdownList[] }> = [];
  for (const { indent, start, text } of lines) {
    while (levels.length > 1 && indent < levels.at(-2)!.indent + 2) levels.pop();
    let level = levels.at(-1);
    if (!level) levels.push(level = { indent, lists: roots });
    else if (indent >= level.indent + 2) {
      const parent = level.lists.at(-1)!.items.at(-1)!;
      levels.push(level = { indent, lists: parent.lists ??= [] });
    }
    let list = level.lists.at(-1);
    if (!list || (list.start === undefined) !== (start === undefined)) {
      level.lists.push(list = { kind: "list", ...(start === undefined ? {} : { start }), items: [] });
    }
    list.items.push(listItem(text));
  }
  return roots;
}

export function parseInlineTokens(text: string): InlineToken[] {
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|(?<!\*)\*[^*]+\*(?!\*)|\[[^\]]+\]\([^\s)]+\))/gu;
  const tokens: InlineToken[] = [];
  let position = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    if (start > position) tokens.push({ kind: "text", text: text.slice(position, start) });
    const token = match[0];
    if (token.startsWith("`")) {
      tokens.push({ kind: "code", text: token.slice(1, -1) });
    } else if (token.startsWith("**") || token.startsWith("__")) {
      tokens.push({ kind: "bold", text: token.slice(2, -2) });
    } else if (token.startsWith("*")) {
      tokens.push({ kind: "italic", text: token.slice(1, -1) });
    } else {
      const link = token.match(/^\[([^\]]+)\]\(([^\s)]+)\)$/u);
      tokens.push({ kind: "link", text: link?.[1] ?? token, url: link?.[2] });
    }
    position = start + token.length;
  }
  if (position < text.length) tokens.push({ kind: "text", text: text.slice(position) });
  return tokens;
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = answerDisplayText(markdown).split(/\r?\n/u);
  const blocks: MarkdownBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trimStart().startsWith("```")) {
      const code: string[] = [];
      const hasClosingFence = lines.slice(index + 1).some((candidate) => candidate.trimStart().startsWith("```"));
      index += 1;
      while (index < lines.length && !(lines[index] ?? "").trimStart().startsWith("```")) {
        if (!hasClosingFence && /^\s{0,3}#{1,6}\s+/u.test(lines[index] ?? "") && code.length > 0) break;
        code.push(lines[index] ?? "");
        index += 1;
      }
      if ((lines[index] ?? "").trimStart().startsWith("```")) index += 1;
      blocks.push({ kind: "code", lines: code });
      continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u);
    if (heading) {
      blocks.push({ kind: "heading", level: Math.min(6, heading[1]?.length ?? 2), text: heading[2] ?? "" });
      index += 1;
      continue;
    }
    if (line.includes("|") && index + 1 < lines.length && tableSeparator(lines[index + 1] ?? "")) {
      const headers = tableCells(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && (lines[index] ?? "").includes("|") && (lines[index] ?? "").trim()) {
        rows.push(tableCells(lines[index] ?? ""));
        index += 1;
      }
      blocks.push({ kind: "table", headers, rows });
      continue;
    }
    if (RULE_PATTERN.test(line)) {
      blocks.push({ kind: "hr" });
      index += 1;
      continue;
    }
    if (listLine(line)) {
      const items: ListLine[] = [];
      while (index < lines.length) {
        // Blank lines between items do not end the list.
        let next = index;
        while (next < lines.length && !(lines[next] ?? "").trim()) next += 1;
        const item = listLine(lines[next] ?? "");
        if (!item) break;
        items.push(item);
        index = next + 1;
      }
      blocks.push(...buildLists(items));
      continue;
    }
    const quote = line.match(/^\s*>\s?(.*)$/u);
    if (quote) {
      blocks.push({ kind: "quote", text: quote[1] ?? "" });
    } else {
      blocks.push({ kind: "paragraph", text: line });
    }
    index += 1;
  }
  return blocks;
}

function appendInline(parent: HTMLElement, text: string): void {
  const inlineTag = { code: "code", bold: "strong", italic: "em" } as const;
  for (const token of parseInlineTokens(text)) {
    if (token.kind === "text") parent.append(document.createTextNode(token.text));
    else if (token.kind === "link") {
      parent.append(el("a", {
        href: "#",
        onClick: (event) => {
          event.preventDefault();
          if (token.url) void getBridge().openExternal(token.url);
        },
      }, token.text));
    } else {
      parent.append(el(inlineTag[token.kind], undefined, token.text));
    }
  }
}

function inlineNode<K extends keyof HTMLElementTagNameMap>(tag: K, text: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  appendInline(node, text);
  return node;
}

function listNode(list: MarkdownList): HTMLElement {
  const node = el(list.start === undefined ? "ul" : "ol", undefined, ...list.items.map((item) => {
    const line = item.checked === undefined ? inlineNode("li", item.text)
      : el("li", "task-item", el("input", { type: "checkbox", checked: item.checked, disabled: true, attrs: { "aria-label": item.text } }), inlineNode("span", item.text));
    line.append(...(item.lists ?? []).map(listNode));
    return line;
  }));
  if (list.start !== undefined && list.start !== 1) node.setAttribute("start", String(list.start));
  return node;
}

export function defaultRenderMarkdown(container: HTMLElement, markdown: string): void {
  container.replaceChildren();
  for (const block of parseMarkdownBlocks(markdown)) {
    if (block.kind === "code") {
      const label = translate(document.documentElement.lang as Language, "copyCode");
      container.append(el("div", "code-block",
        el("button", { type: "button", className: "code-copy", title: label, attrs: { "aria-label": label }, dataset: { i18nLabel: "copyCode" } }),
        el("pre", undefined, el("code", undefined, block.lines.join("\n")))));
    } else if (block.kind === "heading") {
      container.append(inlineNode(`h${block.level}` as "h1", block.text));
    } else if (block.kind === "table") {
      container.append(el("table", undefined,
        el("thead", undefined, el("tr", undefined, ...block.headers.map((header) => inlineNode("th", header)))),
        el("tbody", undefined, ...block.rows.map((values) => el("tr", undefined, ...values.map((value) => inlineNode("td", value))))),
      ));
    } else if (block.kind === "hr") {
      container.append(el("hr"));
    } else if (block.kind === "list") {
      container.append(listNode(block));
    } else {
      container.append(inlineNode(block.kind === "quote" ? "blockquote" : "p", block.text));
    }
  }
}

let activeMarkdownRenderer: MarkdownRenderer = defaultRenderMarkdown;

export function renderMarkdown(container: HTMLElement, markdown: string): void {
  activeMarkdownRenderer(container, markdown);
}

export function getMarkdownRenderer(): MarkdownRenderer {
  return activeMarkdownRenderer;
}

export function setMarkdownRenderer(renderer: MarkdownRenderer): void {
  activeMarkdownRenderer = renderer;
}
