import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { botTime, sortBots } from "../src/gui/renderer/bot-list";

describe("bot list", () => {
  it("shows a short time since the last use, then the date", () => {
    const now = new Date(2026, 5, 20, 12).getTime();
    const minute = 60_000;
    const ago = (minutes: number) => botTime(now - minutes * minute, now, "zh-CN");
    expect([ago(0), ago(-5), ago(5), ago(59), ago(60), ago(24 * 60), ago(6 * 24 * 60)])
      .toEqual(["刚刚", "刚刚", "5 分钟前", "59 分钟前", "1 小时前", "1 天前", "6 天前"]);
    expect(botTime(now - 5 * minute, now, "en")).toBe("5m");
    expect(ago(8 * 24 * 60)).toBe("6月12日");
    expect(botTime(new Date(2025, 11, 31, 12).getTime(), now, "zh-CN")).toContain("2025");
  });

  it("puts pinned bots first and leaves the given list alone", () => {
    const bots = [{ id: "old", updatedAt: 1 }, { id: "pinned", updatedAt: 0, pinned: true }, { id: "new", updatedAt: 2 }];
    expect(sortBots(bots).map(({ id }) => id)).toEqual(["pinned", "new", "old"]);
    expect(bots[0]!.id).toBe("old");
  });
});

describe("text colors", () => {
  const css = readFileSync("src/gui/styles.css", "utf8");
  const [light, dark] = [css.slice(0, css.indexOf("prefers-color-scheme: dark")), css.slice(css.indexOf("prefers-color-scheme: dark"))];
  const token = (theme: string, name: string) => theme.match(new RegExp(`--${name}: #([0-9a-f]{6});`))![1]!;
  const luminance = (hex: string) => {
    const [r, g, b] = [0, 2, 4].map((at) => {
      const value = parseInt(hex.slice(at, at + 2), 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  it.each([["light", light], ["dark", dark]])("keeps text readable (WCAG AA) in the %s theme", (_name, theme) => {
    for (const text of ["text", "text-secondary", "muted"]) {
      for (const background of ["background", "sidebar", "surface", "surface-muted", "hover"]) {
        const [low, high] = [luminance(token(theme!, text)), luminance(token(theme!, background))].sort((a, b) => a - b);
        expect((high! + 0.05) / (low! + 0.05), `${text} on ${background}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
