import { el, element } from "./dom";
import { interpolate, translate, type TextKey } from "./i18n";
import { clearSearchReveal, selectSettingsTab } from "./settings";
import { t, type RendererStore } from "./state";
import type { Language, SettingsSearchItem, SettingsTab } from "./types";

const TAB_KEYS: Record<SettingsTab, TextKey> = {
  general: "settingsTabGeneral",
  providers: "settingsTabProviders",
  storage: "settingsTabStorage",
  shortcuts: "settingsTabShortcuts",
  about: "settingsTabAbout",
};

const PAGE_KEYWORDS: Array<[SettingsTab, string]> = [
  ["general", "general interface reasoning toa preferences 常规 界面 推理"],
  ["providers", "account api key deepseek login auth credentials 账号 密钥 开放平台 登录"],
  ["storage", "storage history cleanup delete conversations tasks audit 存储 管理 清理 历史"],
  ["shortcuts", "shortcuts keybinds keyboard hotkeys 快捷键 键盘"],
  ["about", "about version license electron platform github 关于 版本 协议"],
];

const SETTING_SPECS: Array<[id: string, tab: SettingsTab, target: string | undefined, title: TextKey, keywords: string, darwinOnly?: boolean]> = [
  ["setting.language", "general", "language", "language", "language locale english chinese zh-cn menu 语言 英文 中文 菜单"],
  ["setting.stream", "general", "stream", "stream", "stream streaming answers simple chat replies 流式 输出 简单回答"],
  ["setting.thinking", "general", "thinking", "thinking", "thinking reasoning extended deepseek 思考 推理"],
  ["setting.budget", "general", "budget", "budget", "toa token budget limit workers 预算 限制 工作"],
  ["setting.timeout", "general", "timeout", "timeout", "toa timeout seconds duration abort 超时 秒"],
  ["setting.account", "providers", "account", "deepseekAccount", "deepseek platform account oauth login sign in out 开放平台 账号 登录 退出"],
  ["setting.api-key", "providers", "api-key", "apiKey", "api key secret token deepseek_api_key password 密钥"],
  ["setting.keychain", "providers", "keychain", "keychain", "macos keychain key storage persist restart 钥匙串 保存", true],
  ["setting.storage-kind", "storage", "storage-kind", "storageCategory", "storage category chats conversations tasks audit logs 记录 类型 对话 任务 审计"],
  ["setting.storage-period", "storage", "storage-period", "dateRange", "date range 30 90 days custom undated all delete cleanup 日期 范围 自定义 删除 清理"],
  ["setting.shortcuts", "shortcuts", "shortcut-open-settings", "shortcutOpenSettings", "shortcut open settings cmd ctrl comma 快捷键 打开 设置"],
  ["setting.version", "about", undefined, "about", "version copy license github docs issues 版本 复制 开源协议 文档"],
];

export function settingsSearchCatalog(language: Language = "en", platform: string = "linux"): SettingsSearchItem[] {
  const label = (key: TextKey) => translate(language, key);
  const pages: SettingsSearchItem[] = PAGE_KEYWORDS.map(([tab, keywords]) => ({
    id: `page.${tab}`, kind: "page", tab, title: label(TAB_KEYS[tab]), pageLabel: label(TAB_KEYS[tab]), keywords,
  }));
  const settings: SettingsSearchItem[] = SETTING_SPECS
    .filter(([, , , , , darwinOnly]) => !darwinOnly || platform === "darwin")
    .map(([id, tab, target, title, keywords]) => ({
      id, kind: "setting", tab, ...(target ? { target } : {}), title: label(title), pageLabel: label(TAB_KEYS[tab]), keywords,
    }));
  return [...pages, ...settings];
}

export function rankSettingsSearch(query: string, items: SettingsSearchItem[]): SettingsSearchItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const tokens = normalized.split(/\s+/u).filter(Boolean);
  const scored: Array<{ item: SettingsSearchItem; score: number }> = [];
  for (const item of items) {
    const title = item.title.toLowerCase();
    const haystack = `${title} ${item.pageLabel.toLowerCase()} ${item.keywords.toLowerCase()}`;
    if (!tokens.every((token) => haystack.includes(token))) continue;
    let score = 0;
    if (title === normalized) score += 100;
    else if (title.startsWith(normalized)) score += 60;
    else if (title.includes(normalized)) score += 40;
    else if (tokens.every((token) => title.includes(token))) score += 25;
    if (item.kind === "page" && title.includes(normalized)) score += 10;
    scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.item);
}

function appendHighlightedText(parent: HTMLElement, text: string, query: string): void {
  const needle = query.trim().split(/\s+/u)[0]?.toLowerCase() ?? "";
  if (!needle) {
    parent.append(document.createTextNode(text));
    return;
  }
  const lower = text.toLowerCase();
  let position = 0;
  while (position < text.length) {
    const index = lower.indexOf(needle, position);
    if (index === -1) {
      parent.append(document.createTextNode(text.slice(position)));
      break;
    }
    if (index > position) parent.append(document.createTextNode(text.slice(position, index)));
    const mark = document.createElement("mark");
    mark.textContent = text.slice(index, index + needle.length);
    parent.append(mark);
    position = index + needle.length;
  }
}

function settingsIconClone(tab: SettingsTab): SVGSVGElement | undefined {
  const button = document.querySelector<HTMLButtonElement>(`[data-settings-tab="${tab}"]`);
  const svg = button?.querySelector("svg");
  if (!svg) return undefined;
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.classList.add("settings-search-result-icon");
  return clone;
}

export function setHighlightedSearchResult(store: RendererStore, index: number): void {
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>("#settings-search-results .settings-search-result"));
  if (buttons.length === 0) {
    store.highlightedSearchIndex = -1;
    return;
  }
  store.highlightedSearchIndex = ((index % buttons.length) + buttons.length) % buttons.length;
  buttons.forEach((button, idx) => {
    const active = idx === store.highlightedSearchIndex;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
    if (active) button.scrollIntoView({ block: "nearest" });
  });
}

export function revealSettingTarget(store: RendererStore, tab: SettingsTab, target?: string): void {
  const narrow = (document.querySelector<HTMLElement>(".settings-screen")?.clientWidth ?? 1000) < 800;
  selectSettingsTab(store, tab, { preserveSearch: !narrow });
  if (narrow) clearSettingsSearch(store, false);
  const panel = document.querySelector<HTMLElement>(`[data-settings-panel="${tab}"]`);
  if (!panel) return;
  const control = target
    ? panel.querySelector<HTMLElement>(`[data-setting-id="${CSS.escape(target)}"]`)
    : panel.querySelector<HTMLElement>(".settings-tab-header-row, .settings-about-intro");
  if (!control) return;
  clearSearchReveal(store);
  control.scrollIntoView({ block: "center", inline: "nearest" });
  control.setAttribute("data-search-target", target ? "row" : "header");
  store.activeSearchTarget = control;
  const finish = () => {
    if (store.activeSearchTarget === control) clearSearchReveal(store);
  };
  control.addEventListener("animationend", (event) => {
    if (event.target === control && event.animationName === "settings-search-reveal") finish();
  }, { once: true });
  store.searchRevealTimer = window.setTimeout(finish, 1900);
}

export function renderSettingsSearch(store: RendererStore): void {
  const input = element<HTMLInputElement>("settings-search");
  const container = input.closest<HTMLElement>(".settings-search");
  const resultsEl = element<HTMLDivElement>("settings-search-results");
  const clearBtn = element<HTMLButtonElement>("settings-search-clear");
  const rawQuery = input.value;
  const hasQuery = rawQuery.trim().length > 0;
  if (container) container.dataset.hasQuery = String(hasQuery);
  clearBtn.hidden = !hasQuery;
  resultsEl.replaceChildren();
  store.renderedSearchItems = [];
  store.highlightedSearchIndex = -1;
  if (!hasQuery) {
    resultsEl.hidden = true;
    return;
  }
  resultsEl.hidden = false;
  const matches = rankSettingsSearch(rawQuery, settingsSearchCatalog(store.state?.language ?? "en", store.state?.platform));
  if (matches.length === 0) {
    resultsEl.append(el("div", "settings-search-empty", interpolate(t(store, "searchEmpty"), { query: rawQuery.trim() })));
    return;
  }
  const pages = matches.filter((item) => item.kind === "page");
  const settings = matches.filter((item) => item.kind === "setting");
  const groups: Array<{ label: string; items: SettingsSearchItem[] }> = [];
  if (pages.length > 0) groups.push({ label: t(store, "searchGroupPages"), items: pages });
  if (settings.length > 0) groups.push({ label: t(store, "searchGroupSettings"), items: settings });
  for (const group of groups) {
    resultsEl.append(el("div", "settings-search-group-label", group.label));
    for (const item of group.items) {
      const index = store.renderedSearchItems.length;
      store.renderedSearchItems.push({ tab: item.tab, target: item.target });
      const title = el("span", "settings-search-result-title");
      appendHighlightedText(title, item.title, rawQuery);
      resultsEl.append(el("button", {
        type: "button",
        className: "settings-search-result",
        attrs: { role: "option", "aria-selected": "false" },
        dataset: { searchResultTab: item.tab, searchResultTarget: item.target },
        onClick: () => {
          setHighlightedSearchResult(store, index);
          revealSettingTarget(store, item.tab, item.target);
        },
      }, settingsIconClone(item.tab), title, item.kind === "setting" && el("span", "settings-search-result-page", item.pageLabel)));
    }
  }
  setHighlightedSearchResult(store, 0);
}

export function clearSettingsSearch(store: RendererStore, focusInput = false): void {
  const input = element<HTMLInputElement>("settings-search");
  input.value = "";
  renderSettingsSearch(store);
  if (focusInput) input.focus({ preventScroll: true });
}
