import { element } from "./dom";
import { interpolate, translate } from "./i18n";
import { clearSearchReveal, selectSettingsTab } from "./settings";
import { t, type RendererStore } from "./state";
import type { Language, SettingsSearchItem, SettingsTab } from "./types";

/*
 * Settings search: the searchable catalog of settings pages and rows, the
 * ranking used for queries, and the results list under the search box.
 */

export function settingsSearchCatalog(language: Language = "en", platform: string = "linux"): SettingsSearchItem[] {
  const label = (key: Parameters<typeof translate>[1]) => translate(language, key);
  const items: SettingsSearchItem[] = [
    {
      id: "page.general",
      kind: "page",
      tab: "general",
      title: label("settingsTabGeneral"),
      pageLabel: label("settingsTabGeneral"),
      keywords: "general interface reasoning toa preferences 常规 界面 推理",
    },
    {
      id: "page.providers",
      kind: "page",
      tab: "providers",
      title: label("settingsTabProviders"),
      pageLabel: label("settingsTabProviders"),
      keywords: "account api key deepseek login auth credentials 账号 密钥 开放平台 登录",
    },
    {
      id: "page.storage",
      kind: "page",
      tab: "storage",
      title: label("settingsTabStorage"),
      pageLabel: label("settingsTabStorage"),
      keywords: "storage history cleanup delete conversations tasks audit 存储 管理 清理 历史",
    },
    {
      id: "page.shortcuts",
      kind: "page",
      tab: "shortcuts",
      title: label("settingsTabShortcuts"),
      pageLabel: label("settingsTabShortcuts"),
      keywords: "shortcuts keybinds keyboard hotkeys 快捷键 键盘",
    },
    {
      id: "page.about",
      kind: "page",
      tab: "about",
      title: label("settingsTabAbout"),
      pageLabel: label("settingsTabAbout"),
      keywords: "about version license electron platform github 关于 版本 协议",
    },
    {
      id: "setting.language",
      kind: "setting",
      tab: "general",
      target: "language",
      title: label("language"),
      pageLabel: label("settingsTabGeneral"),
      keywords: "language locale english chinese zh-cn menu 语言 英文 中文 菜单",
    },
    {
      id: "setting.stream",
      kind: "setting",
      tab: "general",
      target: "stream",
      title: label("stream"),
      pageLabel: label("settingsTabGeneral"),
      keywords: "stream streaming answers simple chat replies 流式 输出 简单回答",
    },
    {
      id: "setting.thinking",
      kind: "setting",
      tab: "general",
      target: "thinking",
      title: label("thinking"),
      pageLabel: label("settingsTabGeneral"),
      keywords: "thinking reasoning extended deepseek 思考 推理",
    },
    {
      id: "setting.budget",
      kind: "setting",
      tab: "general",
      target: "budget",
      title: label("budget"),
      pageLabel: label("settingsTabGeneral"),
      keywords: "toa token budget limit workers 预算 限制 工作",
    },
    {
      id: "setting.timeout",
      kind: "setting",
      tab: "general",
      target: "timeout",
      title: label("timeout"),
      pageLabel: label("settingsTabGeneral"),
      keywords: "toa timeout seconds duration abort 超时 秒",
    },
    {
      id: "setting.account",
      kind: "setting",
      tab: "providers",
      target: "account",
      title: label("deepseekAccount"),
      pageLabel: label("settingsTabProviders"),
      keywords: "deepseek platform account oauth login sign in out 开放平台 账号 登录 退出",
    },
    {
      id: "setting.api-key",
      kind: "setting",
      tab: "providers",
      target: "api-key",
      title: label("apiKey"),
      pageLabel: label("settingsTabProviders"),
      keywords: "api key secret token deepseek_api_key password 密钥",
    },
    {
      id: "setting.storage-kind",
      kind: "setting",
      tab: "storage",
      target: "storage-kind",
      title: label("storageCategory"),
      pageLabel: label("settingsTabStorage"),
      keywords: "storage category chats conversations tasks audit logs 记录 类型 对话 任务 审计",
    },
    {
      id: "setting.storage-period",
      kind: "setting",
      tab: "storage",
      target: "storage-period",
      title: label("dateRange"),
      pageLabel: label("settingsTabStorage"),
      keywords: "date range 30 90 days custom undated all delete cleanup 日期 范围 自定义 删除 清理",
    },
    {
      id: "setting.shortcuts",
      kind: "setting",
      tab: "shortcuts",
      target: "shortcut-open-settings",
      title: label("shortcutOpenSettings"),
      pageLabel: label("settingsTabShortcuts"),
      keywords: "shortcut open settings cmd ctrl comma 快捷键 打开 设置",
    },
    {
      id: "setting.version",
      kind: "setting",
      tab: "about",
      title: label("about"),
      pageLabel: label("settingsTabAbout"),
      keywords: "version copy license github docs issues 版本 复制 开源协议 文档",
    },
  ];
  if (platform === "darwin") {
    items.splice(12, 0, {
      id: "setting.keychain",
      kind: "setting",
      tab: "providers",
      target: "keychain",
      title: label("keychain"),
      pageLabel: label("settingsTabProviders"),
      keywords: "macos keychain key storage persist restart 钥匙串 保存",
    });
  }
  return items;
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
    const empty = document.createElement("div");
    empty.className = "settings-search-empty";
    empty.textContent = interpolate(t(store, "searchEmpty"), { query: rawQuery.trim() });
    resultsEl.append(empty);
    return;
  }
  const pages = matches.filter((item) => item.kind === "page");
  const settings = matches.filter((item) => item.kind === "setting");
  const groups: Array<{ label: string; items: SettingsSearchItem[] }> = [];
  if (pages.length > 0) groups.push({ label: t(store, "searchGroupPages"), items: pages });
  if (settings.length > 0) groups.push({ label: t(store, "searchGroupSettings"), items: settings });
  for (const group of groups) {
    const heading = document.createElement("div");
    heading.className = "settings-search-group-label";
    heading.textContent = group.label;
    resultsEl.append(heading);
    for (const item of group.items) {
      const index = store.renderedSearchItems.length;
      store.renderedSearchItems.push({ tab: item.tab, target: item.target });
      const button = document.createElement("button");
      button.type = "button";
      button.className = "settings-search-result";
      button.setAttribute("role", "option");
      button.setAttribute("aria-selected", "false");
      button.dataset.searchResultTab = item.tab;
      if (item.target) button.dataset.searchResultTarget = item.target;
      const icon = settingsIconClone(item.tab);
      if (icon) button.append(icon);
      const title = document.createElement("span");
      title.className = "settings-search-result-title";
      appendHighlightedText(title, item.title, rawQuery);
      button.append(title);
      if (item.kind === "setting") {
        const page = document.createElement("span");
        page.className = "settings-search-result-page";
        page.textContent = item.pageLabel;
        button.append(page);
      }
      button.addEventListener("click", () => {
        setHighlightedSearchResult(store, index);
        revealSettingTarget(store, item.tab, item.target);
      });
      resultsEl.append(button);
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
