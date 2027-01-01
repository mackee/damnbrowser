import { address } from "./address.js";
import { DOMException, queueMicrotask, setTimeout, structuredClone, URL } from "./intrinsics.js";
import { define, type Navigation, type Page } from "./page.js";
import { isFragmentNavigation, Session, type Visit } from "./session.js";

const PARTS = ["pathname", "search", "hash", "host", "hostname", "port", "protocol"] as const;

/** Goes to another document, whatever its URL is. Returns false if that would open a window. */
export function leave({ win, host }: Page, url: string, request: Partial<Navigation> = {}): boolean {
  if (/^https?:/i.test(url)) return host.navigate({ url, from: win.location.href, ...request }) !== false;
  console.warn(`${address(url)} was not loaded: only http and https URLs are`);
  return true;
}

/** What a target attribute means: this window, one that is there perhaps, or a new one. */
export function windowOf({ host, info }: Page, target: string): "own" | "other" | "new" {
  if (/^(|_self)$/i.test(target) || (info?.parent === undefined && /^_(top|parent)$/i.test(target))) return "own";
  return host.frames && !/^_blank$/i.test(target) ? "other" : "new";
}

/** Installs location and history. Returns what the next document needs to know about the latter. */
export function installNavigation(page: Page, href: string, visit?: Partial<Visit>, referrer = ""): () => Visit {
  const { win, document, baseURL, host } = page;
  const session = new Session(href, visit);

  const hashChange = (oldURL: string) => {
    if (new URL(oldURL).hash === new URL(session.href).hash) return;
    win.dispatchEvent(Object.assign(new win.Event("hashchange"), { oldURL, newURL: session.href }));
  };
  const popState = () => void win.dispatchEvent(Object.assign(new win.Event("popstate"), { state: session.state }));
  const navigate = (to: string, replace = false) => {
    const from = session.href;
    if (!isFragmentNavigation(from, to)) {
      leave(page, to, { replace: replace || from === to });
      return;
    }
    if (from === to) return;
    if (replace) session.replace(null, to);
    else session.push(null, to);
    queueMicrotask(() => {
      popState();
      hashChange(from);
    });
  };

  const resolve = (url: string | URL) => {
    if (!URL.canParse(String(url), baseURL())) throw new DOMException(`invalid URL ${url}`, "SyntaxError");
    return new URL(url, baseURL()).href;
  };
  const location = {
    assign: (url: string | URL) => navigate(resolve(url)),
    replace: (url: string | URL) => navigate(resolve(url), true),
    reload: () => leave(page, session.href, { reload: true }),
    toString: () => session.href,
  };
  Object.defineProperty(location, "href", { enumerable: true, get: () => session.href, set: location.assign });
  Object.defineProperty(location, "origin", { enumerable: true, get: () => new URL(session.href).origin });
  for (const part of PARTS) {
    Object.defineProperty(location, part, {
      enumerable: true,
      get: () => new URL(session.href)[part],
      set(value: string) {
        const url = new URL(session.href);
        url[part] = value;
        navigate(url.href);
      },
    });
  }

  const go = (delta = 0) => {
    const from = session.href;
    if (!delta) {
      location.reload();
      return;
    }
    const beyond = session.beyond(delta);
    if (beyond) host.navigate({ delta: beyond, from });
    if (!session.traverse(delta)) return;
    setTimeout(() => {
      popState();
      hashChange(from);
    }, 0);
  };
  const target = (url?: string | URL | null) => {
    if (url == null || url === "") return session.href;
    const next = URL.canParse(String(url), baseURL()) ? new URL(url, baseURL()) : null;
    if (next?.origin !== new URL(session.href).origin) {
      throw new DOMException(`history cannot change the URL to ${url}`, "SecurityError");
    }
    return next.href;
  };
  define(win, "location", location);
  define(win, "history", {
    get state() { return session.state; },
    get length() { return session.length; },
    scrollRestoration: "auto",
    pushState: (state: unknown, _title: string, url?: string | URL | null) => session.push(structuredClone(state), target(url)),
    replaceState: (state: unknown, _title: string, url?: string | URL | null) => session.replace(structuredClone(state), target(url)),
    go,
    back: () => go(-1),
    forward: () => go(1),
  });

  const properties = {
    location: () => location,
    URL: () => session.href,
    documentURI: () => session.href,
    baseURI: baseURL,
    referrer: () => referrer,
  };
  for (const [name, get] of Object.entries(properties)) Object.defineProperty(document, name, { get, configurable: true });
  return () => session.visit;
}

/** Follows <meta http-equiv="refresh" content="5; url=next">. */
export function followRefresh(page: Page): void {
  for (const meta of page.document.querySelectorAll("meta[http-equiv][content]")) {
    if (meta.getAttribute("http-equiv")!.toLowerCase() !== "refresh" || meta.closest("noscript")) continue;
    const match = /^\s*(\d+)[\d.]*\s*(?:$|[;,\s]\s*(?:url\s*=\s*)?(?:"([^"]*)|'([^']*)|(.*)))/is.exec(meta.getAttribute("content")!);
    if (!match) continue;
    const to = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!URL.canParse(to, page.baseURL())) continue;
    setTimeout(() => leave(page, new URL(to || page.document.URL, page.baseURL()).href, { replace: true }), Number(match[1]) * 1000);
    return;
  }
}
