import { describe, expect, it } from "vitest";
import { BOT_HISTORY_BYTES, compactBotHistory } from "../src/bot-history";
import type { ConversationMessage } from "../src/types";

function exchange(task: string, answer: string): ConversationMessage[] {
  return [{ role: "user", content: task }, { role: "assistant", content: answer }];
}

describe("persistent bot history", () => {
  it("passes short conversations through verbatim, including consecutive user requests", () => {
    const history: ConversationMessage[] = [
      { role: "user", content: "先前中断的请求" }, ...exchange("继续", "完成。"),
    ];
    expect(compactBotHistory([], "Hello")).toEqual([]);
    expect(compactBotHistory(history, "下一步")).toBe(history);
  });

  it("recalls an older passage for the current task while keeping the opening and recent turns in order", () => {
    const opening = exchange("Start the project notebook", "Ready.");
    const contract = exchange("核对最初的合同", "背景资料。".repeat(300) + "交付窗口定在冬至后三天。" + "其他条款。".repeat(300));
    const release = exchange("Prepare the Finch release", "The Finch build is v8.4.");
    const recent: ConversationMessage[] = [
      ...exchange("What remains?", "Only the tests."), { role: "user", content: "Resume the interrupted check" },
    ];
    const history = [...opening, ...contract, ...release,
      ...Array.from({ length: 120 }, (_, n) => exchange("之前约定的例行检查 " + n, "Routine detail. ".repeat(100))).flat(),
      ...recent];
    const original = structuredClone(history);
    const question = "之前约定的交付窗口是什么时候？";
    const selected = compactBotHistory(history, question);
    expect(selected.slice(0, 3)).toEqual([...opening, contract[0]]);
    expect(selected[3]).toMatchObject({ role: "assistant", content: expect.stringContaining("交付窗口定在冬至后三天。") });
    expect(selected[3]!.content).toContain("[…]");
    expect(selected).not.toContainEqual(release[1]);
    expect(selected.slice(-recent.length)).toEqual(recent);
    expect(Buffer.byteLength(JSON.stringify(selected))).toBeLessThanOrEqual(BOT_HISTORY_BYTES);
    expect(compactBotHistory(selected, question)).toBe(selected);

    const switched = compactBotHistory(history, "Revisit FINCH");
    expect(switched).toContainEqual(release[1]);
    expect(switched).not.toContainEqual(contract[0]);
    const followUp = [...history, ...exchange("Revisit FINCH", "I can check the build."), ...exchange("Continue.", "Checking.")];
    expect(compactBotHistory(followUp, "继续")).toContainEqual(release[1]);
    expect(history).toEqual(original);
    const afterDeletion = history.filter((message) => !release.includes(message));
    expect(compactBotHistory(afterDeletion, "Revisit FINCH")).not.toContainEqual(release[1]);
  });

  it("keeps both ends and the original roles of an oversized exchange without splitting Unicode characters", () => {
    const history = exchange("起点" + "🙂".repeat(20_000) + "请求结尾", "答复开头" + "𠮷".repeat(20_000) + "下一步");
    const selected = compactBotHistory(history, "继续");
    const [user, assistant] = selected.slice(-2);
    expect(user).toMatchObject({ role: "user", content: expect.stringMatching(/^起点🙂+\[…\]🙂+请求结尾$/u) });
    expect(assistant).toMatchObject({ role: "assistant", content: expect.stringMatching(/^答复开头𠮷+\[…\]𠮷+下一步$/u) });
    expect(Buffer.byteLength(JSON.stringify(selected))).toBeLessThanOrEqual(BOT_HISTORY_BYTES);
  });

  it("recovers the outcome of an explicit continuation even when its answer does not name the project", () => {
    const sundial = exchange("Estimate Sundial", "The preliminary estimate is 96 hours.");
    const revised = exchange("继续。", "The signed estimate is 73 hours.");
    const other = exchange("Estimate Finch", "The other project needs 15 hours.");
    const history = [...exchange("Start a notebook", "Ready"), ...sundial, ...revised, ...other,
      ...Array.from({ length: 100 }, (_, n) => exchange("Daily log " + n, "Routine. ".repeat(150))).flat()];
    const recalled = compactBotHistory(history, "Sundial");
    expect(recalled.slice(2, 6)).toEqual([...sundial, ...revised]);
    expect(recalled).not.toContainEqual(other[1]);

    const active = [...history, ...exchange("Revisit Sundial", "Checking the version"),
      ...Array.from({ length: 40 }, () => exchange("Continue", "Checking. ".repeat(120))).flat()];
    expect(compactBotHistory(active, "接着写")).toContainEqual(revised[1]);
    const huge = compactBotHistory([...history, ...exchange("Expand the report", "Long answer. ".repeat(10_000))], "下一步");
    expect(huge).toContainEqual(history.at(-1));
    expect(Buffer.byteLength(JSON.stringify(huge))).toBeLessThanOrEqual(BOT_HISTORY_BYTES);
  });

  it("bounds the number of tiny turns as well as their text", () => {
    const history: ConversationMessage[] = Array.from({ length: 5_000 }, (_, n) => ({ role: "user", content: String(n) }));
    const selected = compactBotHistory(history, "Continue");
    expect(selected[0]).toEqual(history[0]);
    expect(selected.at(-1)).toEqual(history.at(-1));
    expect(Buffer.byteLength(JSON.stringify(selected))).toBeLessThanOrEqual(BOT_HISTORY_BYTES);
  });
});
