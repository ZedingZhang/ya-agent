import type { OutputFormat } from "./types";

export const HEADING = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u;
export const HORIZONTAL_RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/u;
export const UNORDERED_LIST = /^(\s*)[-+*]\s+(.+)$/u;
export const ORDERED_LIST = /^(\s*)\d+[.)]\s+(.+)$/u;
export const BLOCK_QUOTE = /^(\s*)>\s?(.*)$/u;
export const IMAGE = /!\[([^\]]*)\]\(([^\s)]+)(?:\s+[^)]*)?\)/gu;
export const LINK = /\[([^\]]+)\]\(([^\s)]+)(?:\s+[^)]*)?\)/gu;
export const INLINE_CODE = /`([^`]+)`/gu;
export const BOLD = /(?:\*\*|__)(.+?)(?:\*\*|__)/gu;
export const ITALIC = /(?<!\*)\*([^*\n]+)\*(?!\*)|(?<!_)_([^_\n]+)_(?!_)/gu;

export function stripTerminalControls(text: string): string {
  return new TerminalControlFilter().write(text);
}

/** Carry escape state across chunks without retaining control-string payloads. */
export class TerminalControlFilter {
  private state: "text" | "escape" | "intermediate" | "csi" | "string" | "string-escape" = "text";

  write(text: string): string {
    const output: string[] = [];
    for (const character of text) {
      const code = character.charCodeAt(0);
      if (this.state === "text") this.plain(character, code, output);
      else if (this.state === "string" || this.state === "string-escape") {
        if (code === 0x07 || code === 0x9c || (this.state === "string-escape" && character === "\\")) this.state = "text";
        else if (code === 0x1b) this.state = "string-escape";
        else this.state = "string";
      } else if (code === 0x1b) this.state = "escape";
      else if (code < 0x20 || code === 0x7f) continue;
      else if (this.state === "escape") {
        if ("]PX^_".includes(character)) this.state = "string";
        else if (character === "[") this.state = "csi";
        else if (code >= 0x20 && code <= 0x2f) this.state = "intermediate";
        else {
          this.state = "text";
          if (code < 0x30 || code > 0x7e) this.plain(character, code, output);
        }
      } else if (this.state === "csi") {
        if (code >= 0x40 && code <= 0x7e) this.state = "text";
        else if (code < 0x20 || code > 0x3f) { this.state = "text"; this.plain(character, code, output); }
      } else if (this.state === "intermediate") {
        if (code >= 0x30 && code <= 0x7e) this.state = "text";
        else if (code < 0x20 || code > 0x2f) { this.state = "text"; this.plain(character, code, output); }
      }
    }
    return output.join("");
  }

  private plain(character: string, code: number, output: string[]): void {
    if (code === 0x1b) this.state = "escape";
    else if (code === 0x9b) this.state = "csi";
    else if ([0x90, 0x98, 0x9d, 0x9e, 0x9f].includes(code)) this.state = "string";
    else if (code === 0x09 || code === 0x0a || (code >= 0x20 && (code < 0x7f || code > 0x9f))) output.push(character);
  }
}

/** Show untrusted approval text without allowing it to move or erase the cursor. */
export function escapeTerminalControls(text: string): string {
  return text.replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function style(text: string, code: string, color: boolean): string {
  return color ? `\u001b[${code}m${text}\u001b[0m` : text;
}

function renderInline(text: string, color: boolean): string {
  return text
    .replace(IMAGE, (_match, alt: string, url: string) => `${alt} <${url}>`)
    .replace(LINK, (_match, label: string, url: string) => `${label} <${url}>`)
    .replace(INLINE_CODE, (_match, code: string) => style(code, "7", color))
    .replace(BOLD, (_match, bold: string) => style(bold, "1", color))
    .replace(ITALIC, (_match, star: string | undefined, underscore: string | undefined) => style(star ?? underscore ?? "", "3", color));
}

export function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/u, "").replace(/\|$/u, "").split("|").map((cell) => cell.trim());
}

export function isTableSeparator(line: string): boolean {
  const cells = tableCells(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/u.test(cell));
}

function formatTableRow(headers: string[], line: string, color: boolean): string {
  const cells = tableCells(line);
  const pairs = headers.slice(0, cells.length).map((header, index) =>
    `${renderInline(header, color)}: ${renderInline(cells[index] ?? "", color)}`,
  );
  return `- ${pairs.join("; ")}`;
}

function renderTable(lines: string[], start: number, color: boolean): [string[], number] {
  const headers = tableCells(lines[start] ?? "");
  let index = start + 2;
  const rendered = [style(headers.map((header) => renderInline(header, color)).join(" | "), "1", color)];
  while (index < lines.length && (lines[index] ?? "").includes("|") && (lines[index] ?? "").trim()) {
    rendered.push(formatTableRow(headers, lines[index] ?? "", color));
    index += 1;
  }
  return [rendered, index];
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function hasClosingFence(lines: string[], from: number): boolean {
  return lines.slice(from).some((candidate) => candidate.trimStart().startsWith("```"));
}

export function renderMarkdown(text: string, color = false): string {
  const lines = splitLines(stripTerminalControls(text));
  const rendered: string[] = [];
  let inCodeBlock = false;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trimStart().startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      index += 1;
      continue;
    }
    if (inCodeBlock && HEADING.test(line) && !hasClosingFence(lines, index + 1)) inCodeBlock = false;
    if (inCodeBlock) {
      rendered.push(`  ${line}`);
      index += 1;
      continue;
    }
    if (index + 1 < lines.length && line.includes("|") && isTableSeparator(lines[index + 1] ?? "")) {
      const [table, next] = renderTable(lines, index, color);
      rendered.push(...table);
      index = next;
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) rendered.push(style(renderInline(heading[1] ?? "", color), "1;36", color));
    else if (HORIZONTAL_RULE.test(line)) rendered.push("-".repeat(40));
    else {
      const quote = line.match(BLOCK_QUOTE);
      const unordered = line.match(UNORDERED_LIST);
      const ordered = line.match(ORDERED_LIST);
      if (quote) rendered.push(`${quote[1] ?? ""}| ${renderInline(quote[2] ?? "", color)}`);
      else if (unordered) rendered.push(`${unordered[1] ?? ""}- ${renderInline(unordered[2] ?? "", color)}`);
      else if (ordered) rendered.push(`${ordered[1] ?? ""}- ${renderInline(ordered[2] ?? "", color)}`);
      else rendered.push(renderInline(line, color));
    }
    index += 1;
  }
  return rendered.join("\n");
}

export function formatOutput(text: string, outputFormat: OutputFormat, isTty: boolean): string {
  const sanitized = stripTerminalControls(text);
  if (outputFormat === "markdown" || (outputFormat === "auto" && !isTty)) return sanitized;
  return renderMarkdown(sanitized, isTty && !("NO_COLOR" in process.env));
}

export class StreamingMarkdownRenderer {
  private readonly controls = new TerminalControlFilter();
  private pending = "";
  private previous?: string;
  private code = false;
  private codeHoldback?: string[];
  readonly color: boolean;

  constructor(color = false) {
    this.color = color;
  }

  write(chunk: string): string {
    this.pending += this.controls.write(chunk);
    const output: string[] = [];
    while (this.pending.includes("\n")) {
      const newline = this.pending.indexOf("\n");
      const line = this.pending.slice(0, newline);
      this.pending = this.pending.slice(newline + 1);
      output.push(...this.line(line));
    }
    return output.length > 0 ? `${output.join("\n")}\n` : "";
  }

  finish(): string {
    const output: string[] = [];
    if (this.pending) {
      output.push(...this.line(this.pending));
      this.pending = "";
    }
    if (this.codeHoldback !== undefined) {
      const held = this.codeHoldback;
      this.codeHoldback = undefined;
      this.code = false;
      for (const heldLine of held) output.push(...this.line(heldLine));
    }
    if (this.previous !== undefined) {
      output.push(...this.renderPlain(this.previous));
      this.previous = undefined;
    }
    return output.join("\n");
  }

  private line(line: string): string[] {
    if (line.trimStart().startsWith("```")) {
      const previous = this.previous === undefined ? [] : this.renderPlain(this.previous);
      this.previous = undefined;
      const held = this.codeHoldback?.map((heldLine) => `  ${heldLine}`) ?? [];
      this.codeHoldback = undefined;
      this.code = !this.code;
      return [...previous, ...held];
    }
    if (this.codeHoldback !== undefined) {
      this.codeHoldback.push(line);
      return [];
    }
    if (this.code && HEADING.test(line)) {
      this.codeHoldback = [line];
      return [];
    }
    if (this.code) return [`  ${line}`];
    if (this.previous !== undefined && isTableSeparator(line) && this.previous.includes("|")) {
      this.previous = `\u0000TABLE:${tableCells(this.previous).join("\u001f")}`;
      return [];
    }
    let previous: string[] = [];
    if (this.previous?.startsWith("\u0000TABLE:")) {
      if (line.includes("|") && line.trim()) {
        return [formatTableRow(this.previous.slice("\u0000TABLE:".length).split("\u001f"), line, this.color)];
      }
    } else if (this.previous !== undefined) {
      previous = this.renderPlain(this.previous);
    }
    this.previous = line;
    return previous;
  }

  private renderPlain(line: string): string[] {
    if (line.startsWith("\u0000TABLE:")) return [];
    const rendered = renderMarkdown(line, this.color);
    return rendered ? rendered.split("\n") : [""];
  }
}
