import { DOMParser, parseHTML } from "linkedom";
import { vi } from "vitest";
import { type Carried, createEnvironment } from "../src/environment.js";
import type { Host, Local, Win } from "../src/page.js";
import { decode, encode, Items } from "../src/storage.js";

// In production every page has an interpreter of its own. Here all pages share
// linkedom's classes, so each page starts by undoing the previous one's changes.
const pristine = new Map<object, PropertyDescriptorMap>();
{
  const { document } = parseHTML("<html><head></head><body></body></html>");
  const samples = [document, new DOMParser(), document.createDocumentFragment(), document.createTextNode(""), document.createElement("div").classList, document.createElement("div").style,
    ...["div", "select", "option", "script", "style", "link", "template", "input", "a", "textarea", "button",
      "form", "label", "fieldset", "details", "optgroup", "output", "iframe"].map((tag) => document.createElement(tag))];
  for (const sample of samples) {
    for (let o = Object.getPrototypeOf(sample); o && o !== Object.prototype && o !== Set.prototype && o !== Map.prototype; o = Object.getPrototypeOf(o)) {
      pristine.set(o, Object.getOwnPropertyDescriptors(o));
    }
  }
}
function restoreClasses() {
  for (const [proto, descriptors] of pristine) {
    for (const key of Reflect.ownKeys(proto)) if (!Object.hasOwn(descriptors, key)) Reflect.deleteProperty(proto, key);
    Object.defineProperties(proto, descriptors);
  }
}

/** Does what storage.go does. */
export function localStore(): Local {
  const items = new Items();
  return (operation, key, value) => {
    const name = typeof key === "string" ? decode(key) : "";
    const found = operation === "get" ? items.get(name) : operation === "key" ? items.key(key as number) : undefined;
    switch (operation) {
      case "set": return items.set(name, decode(value!));
      case "remove": return items.delete(name);
      case "clear": return items.clear();
      case "size": return items.size;
      case "keys": return JSON.stringify(items.keys().map(encode));
      default: return found === undefined ? null : encode(found);
    }
  };
}

/** A page on an object of its own, so tests do not share globals. */
export function openPage(html = "", options: Partial<Host> & { url?: string; fetch?: typeof fetch; carried?: Carried } = {}) {
  const { url = "https://example.com/dir/page?q=1", fetch = () => Promise.reject(new TypeError("offline")), carried, ...host } = options;
  restoreClasses();
  const { timeOrigin } = performance;
  const timers = { timeOrigin, now: () => performance.now(), measure: performance.measure.bind(performance) };
  const win = { fetch, performance: timers } as unknown as Win;
  const navigate = vi.fn<Host["navigate"]>();
  const env = createEnvironment(
    win,
    { fetchText: () => "", parse: (source) => source, importModule: async () => undefined, evaluate: (code) => void (0, eval)(code), navigate, cookies: () => "", setCookie() {}, local: localStore(), dialog: () => "null", ...host },
    `<!DOCTYPE html><html><head></head><body>${html}</body></html>`,
    url,
    "test-agent",
    carried,
  );
  return { win, env, navigate, document: win.document };
}

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Where scripts under test leave their marks. */
export const marks: unknown[] = ((globalThis as Record<string, unknown>).marks = []);
