import { address } from "./address.js";
import { DOMException, queueMicrotask, setTimeout, structuredClone, URL } from "./intrinsics.js";
import { define, type Page } from "./page.js";
import { isFragmentNavigation, Session } from "./session.js";

const PARTS = ["pathname", "search", "hash", "host", "hostname", "port", "protocol"] as const;

/** Installs location and history. Leaving the document only changes the URL. */
export function installNavigation({ win, document, baseURL }: Page, href: string): void {
  const session = new Session(href);

  const hashChange = (oldURL: string) => {
    if (new URL(oldURL).hash === new URL(session.href).hash) return;
    win.dispatchEvent(Object.assign(new win.Event("hashchange"), { oldURL, newURL: session.href }));
  };
  const popState = () => void win.dispatchEvent(Object.assign(new win.Event("popstate"), { state: session.state }));
  const navigate = (to: string, replace = false) => {
    const from = session.href;
    if (from === to) return;
    if (replace) session.replace(null, to);
    else session.push(null, to);
    if (isFragmentNavigation(from, to)) {
      queueMicrotask(() => {
        popState();
        hashChange(from);
      });
    } else console.warn(`${address(to)} was not loaded: leaving the page is not supported`);
  };

  const resolve = (url: string | URL) => {
    if (!URL.canParse(String(url), baseURL())) throw new DOMException(`invalid URL ${url}`, "SyntaxError");
    return new URL(url, baseURL()).href;
  };
  const location = {
    assign: (url: string | URL) => navigate(resolve(url)),
    replace: (url: string | URL) => navigate(resolve(url), true),
    reload() {},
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
    if (!delta || !session.traverse(delta)) return;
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
    referrer: () => "",
  };
  for (const [name, get] of Object.entries(properties)) Object.defineProperty(document, name, { get, configurable: true });
}
