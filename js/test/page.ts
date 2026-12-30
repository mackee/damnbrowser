import { parseHTML } from "linkedom";
import { vi } from "vitest";
import { type Carried, createEnvironment } from "../src/environment.js";
import type { Host, Win } from "../src/page.js";

// In production every page has an interpreter of its own. Here all pages share
// linkedom's classes, so each page starts by undoing the previous one's changes.
const pristine = new Map<object, PropertyDescriptorMap>();
{
  const { document } = parseHTML("<html><head></head><body></body></html>");
  const samples = [document, document.createDocumentFragment(), document.createTextNode(""), document.createElement("div").classList, document.createElement("div").style,
    ...["div", "select", "option", "script", "link", "template", "input", "a", "textarea", "button",
      "form", "label", "fieldset", "details", "optgroup", "output"].map((tag) => document.createElement(tag))];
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
    { fetchText: () => "", importModule: async () => undefined, navigate, cookies: () => "", setCookie() {}, ...host },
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
