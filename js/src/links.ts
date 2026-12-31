// The URL parts of links. linkedom only has href, and does not resolve it.
// String(link) stays its HTML, because linkedom serializes with it.
import { URL } from "./intrinsics.js";
import type { Page } from "./page.js";

const PARTS = ["protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"] as const;

export function installLinks({ document, baseURL }: Page): void {
  const parse = (link: Element): URL | undefined => {
    const href = link.getAttribute("href");
    if (href === null) return undefined;
    // Finding the base is slow, and absolute URLs do not need it.
    if (URL.canParse(href)) return new URL(href);
    const base = baseURL();
    return URL.canParse(href, base) ? new URL(href, base) : undefined;
  };
  const accessor = (name: string, get: (link: Element) => string, set: (link: Element, value: string) => void, tag = "a") => {
    Object.defineProperty(Object.getPrototypeOf(document.createElement(tag)), name, {
      configurable: true,
      get(this: Element) { return get(this); },
      set(this: Element, value: unknown) { set(this, String(value)); },
    });
  };
  for (const tag of ["a", "link"]) {
    accessor("href", (link) => parse(link)?.href ?? link.getAttribute("href") ?? "", (link, value) => link.setAttribute("href", value), tag);
  }
  accessor("origin", (link) => parse(link)?.origin ?? "", () => {});
  for (const part of PARTS) {
    accessor(part, (link) => parse(link)?.[part] ?? (part === "protocol" ? ":" : ""), (link, value) => {
      const url = parse(link);
      if (!url) return;
      url[part] = value;
      link.setAttribute("href", url.href);
    });
  }
}
