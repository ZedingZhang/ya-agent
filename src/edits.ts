import { createHash } from "node:crypto";

export const MAX_EDITS = 100;

export function textRevision(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** All ranges refer to the original text; replacements cannot affect later matches. */
export function applyTextEdits(original: string, edits: unknown, maxBytes: number): { content: string; count: number } {
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > MAX_EDITS) {
    throw new Error(`edits must contain 1–${MAX_EDITS} replacements.`);
  }
  // Models usually write LF. In a file that only uses CRLF, read such edits as CRLF instead of failing or mixing endings.
  const crlf = original.includes("\r\n") && !/(?<!\r)\n/u.test(original);
  const ranges = edits.flatMap((edit: unknown, index) => {
    if (!edit || typeof edit !== "object" || Array.isArray(edit)) throw new Error(`Edit ${index + 1} must be an object.`);
    const { old_text: old, new_text: replacement, replace_all: all = false } = edit as Record<string, unknown>;
    if (typeof old !== "string" || !old || typeof replacement !== "string") {
      throw new Error(`Edit ${index + 1} requires non-empty old_text and string new_text.`);
    }
    if (typeof all !== "boolean") throw new Error(`Edit ${index + 1}: replace_all must be true or false.`);
    const [oldText, newText] = crlf && !old.includes("\r") && !replacement.includes("\r")
      ? [old.replaceAll("\n", "\r\n"), replacement.replaceAll("\n", "\r\n")] : [old, replacement];
    if (Buffer.byteLength(newText, "utf8") > maxBytes) throw new Error("Edited text larger than 1 MiB cannot be written.");
    if ([oldText, newText].some((text) => text.includes("\0") || Buffer.from(text, "utf8").toString("utf8") !== text)) {
      throw new Error(`Edit ${index + 1} must contain valid UTF-8 text without NUL bytes.`);
    }
    const start = original.indexOf(oldText);
    if (start < 0) throw new Error(`Edit ${index + 1} has no exact match. Read the file again and include exact context.`);
    if (!all && original.indexOf(oldText, start + 1) >= 0) {
      throw new Error(`Edit ${index + 1} matches more than once. Include more surrounding context, or set replace_all to change every match.`);
    }
    if (oldText === newText) throw new Error(`Edit ${index + 1} does not change the text.`);
    const found: Array<{ start: number; end: number; newText: string }> = [];
    for (let at = start; at >= 0; at = all ? original.indexOf(oldText, at + oldText.length) : -1) {
      found.push({ start: at, end: at + oldText.length, newText });
    }
    return found;
  }).sort((left, right) => left.start - right.start);
  const resultBytes = ranges.reduce((bytes, range) => bytes - Buffer.byteLength(original.slice(range.start, range.end), "utf8") + Buffer.byteLength(range.newText, "utf8"), Buffer.byteLength(original, "utf8"));
  if (resultBytes > maxBytes) throw new Error("Edited text larger than 1 MiB cannot be written.");
  let position = 0;
  const parts: string[] = [];
  for (const range of ranges) {
    if (range.start < position) throw new Error("Edit ranges overlap. Use disjoint original-text replacements.");
    parts.push(original.slice(position, range.start), range.newText);
    position = range.end;
  }
  parts.push(original.slice(position));
  const content = parts.join("");
  if (content === original) throw new Error("Edits do not change the file.");
  return { content, count: ranges.length };
}
