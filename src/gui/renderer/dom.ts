import type { YaBridge } from "./types";

export function getBridge(): YaBridge {
  return (window as typeof window & { ya: YaBridge }).ya;
}

export interface ElProps {
  className?: string;
  textContent?: string;
  title?: string;
  type?: string;
  value?: string;
  checked?: boolean;
  href?: string;
  disabled?: boolean;
  hidden?: boolean;
  open?: boolean;
  tabIndex?: number;
  attrs?: Record<string, string>;
  dataset?: Record<string, string | undefined>;
  onClick?: (event: MouseEvent) => void;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: ElProps | string,
  ...children: Array<Node | string | false | undefined>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (typeof props === "string") {
    node.className = props;
  } else if (props) {
    const { attrs, dataset, onClick, ...rest } = props;
    Object.assign(node, rest);
    if (attrs) for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (dataset) for (const [k, v] of Object.entries(dataset)) if (v !== undefined) node.dataset[k] = v;
    if (onClick) node.addEventListener("click", onClick as EventListener);
  }
  for (const child of children) if (child !== false && child !== undefined) node.append(child);
  return node;
}

export function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing UI element: ${id}`);
  return value as T;
}

export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message.replace(/^Error invoking remote method '[^']+': Error:\s*/u, "");
}

export function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KiB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MiB`;
}

export function localDay(date: Date): string {
  return [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}
