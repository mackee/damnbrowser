// The entry point of the bundle that damnbrowser.go runs before a page.
import { createEnvironment, type Carried, type Environment } from "./environment.js";
import { createFetch, type Wire } from "./fetch.js";
import type { LayoutHost } from "./layout.js";
import { moduleName } from "./module-name.js";
import type { FrameHost, Host, Navigation, Win } from "./page.js";

declare global {
  var __browser: Environment;
}

/** Takes a function of damnbrowser.go away from the page. */
function take<T>(name: string): T {
  const key = `__browser_${name}`;
  const value = Reflect.get(globalThis, key) as T;
  Reflect.deleteProperty(globalThis, key);
  return value;
}

const wire: Wire = { send: take("send"), receive: take("receive"), end: take("end") };
const navigate = take<(request: string) => boolean>("navigate");
const frame = take<(operation: keyof FrameHost, id: number, ...args: string[]) => unknown>("frame");
const frames: FrameHost = {
  show: (id, content) => frame("show", id, JSON.stringify(content)) as number,
  remove: (id) => void frame("remove", id),
  post: (id, message, origin) => void frame("post", id, message, origin),
  parent: (id) => frame("parent", id) as number,
  closed: (id) => frame("closed", id) as boolean,
};
const layout = take<(operation: keyof LayoutHost | "window", ...args: (string | number)[]) => unknown>("layout");
const [width, height] = (layout("window") as string).split(" ").map(Number);
const layoutHost: LayoutHost | undefined = height ? {
  width: width!,
  height,
  matches: (media) => layout("matches", media) as boolean,
  arrange: (html, base) => void layout("arrange", html, base),
  box: (id) => layout("box", id) as string,
  style: (id, property) => layout("style", id, property) as string,
  at: (x, y) => layout("at", x, y) as number,
} : undefined;
const host: Host = {
  ...(layoutHost && { layout: layoutHost }),
  fetchText: take("script"),
  parse: take("parse"),
  importModule: (src) => import(moduleName(src)),
  evaluate: take("evaluate"),
  navigate: (request: Navigation) => navigate(JSON.stringify(request)),
  cookies: take("cookies"),
  setCookie: take("setCookie"),
  local: take("local"),
  dialog: take("dialog"),
};

/** Returns the page's scripts as JSON. */
function boot(html: string, url: string, userAgent: string, carried: Carried): string {
  // A page could make itself an environment without the limits of its iframe.
  Reflect.deleteProperty(globalThis, "__browser_boot");
  const { fetch, abort } = createFetch(wire, () => location.href);
  Object.assign(globalThis, { __native_fetch: fetch, __native_fetch_abort: abort });
  globalThis.__browser = createEnvironment(globalThis as Win, carried.frame ? { ...host, frames } : host, html, url, userAgent, carried);
  return JSON.stringify(__browser.scripts);
}

Object.assign(globalThis, { __browser_boot: boot });
