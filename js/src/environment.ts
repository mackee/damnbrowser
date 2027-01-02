// The page environment: linkedom's DOM plus the browser globals it lacks.
// Without a layout engine geometry is zero and everything is "visible".
import { clearTimeout, DOMException, setTimeout, URL } from "./intrinsics.js";
import { parseHTML } from "linkedom";
import { type Actions, createActions } from "./actions.js";
import { createActivation, installClick } from "./activation.js";
import { ELEMENT_CLASSES } from "./classes.js";
import { type Forms, installControls } from "./controls.js";
import { installDOM } from "./dom.js";
import { installEventClasses, installEvents } from "./events.js";
import { Focus } from "./focus.js";
import { Frames } from "./frames.js";
import { installLayout } from "./layout.js";
import { installLinks } from "./links.js";
import { followRefresh, installNavigation } from "./navigation.js";
import { installNetwork } from "./network.js";
import { Activity, define, type FrameInfo, type Host, type Page, type Win } from "./page.js";
import { report } from "./report.js";
import { Scripts, type ScriptInfo } from "./scripts.js";
import { installSelectors } from "./selectors.js";
import type { Visit } from "./session.js";
import { installSheets } from "./sheets.js";
import { installSnapshot } from "./snapshot.js";
import { createStorage, type Entries, Items, SharedItems, StorageInterface } from "./storage.js";
import { installTiming } from "./timing.js";

const DOM_GLOBALS = [
  "Node", "Element", "HTMLElement", "SVGElement", "Text", "Comment", "Document", "DocumentFragment",
  "ShadowRoot", "NodeList", "NodeFilter", "MutationObserver", "Event",
  "DOMParser", "XMLSerializer", "customElements", "Range", "Attr", "CharacterData", "DocumentType",
  "HTMLAnchorElement", "HTMLButtonElement", "HTMLCanvasElement", "HTMLDivElement",
  "HTMLIFrameElement", "HTMLImageElement", "HTMLInputElement", "HTMLLinkElement", "HTMLMediaElement",
  "HTMLOptionElement", "HTMLScriptElement", "HTMLSelectElement", "HTMLSlotElement", "HTMLStyleElement",
  "HTMLTemplateElement", "HTMLTextAreaElement", "HTMLVideoElement", "HTMLUnknownElement",
  ...Object.values(ELEMENT_CLASSES),
];

export interface Environment {
  readonly scripts: ScriptInfo[];
  readonly actions: Actions;
  /** Requests in flight. */
  pending(): number;
  html(): string;
  /** The HTML that looks the same without scripts. */
  snapshot(): string;
  /** What a layout engine says about an element, as JSON, or an empty string without one. */
  inspect(element: Element): string;
  runScript(index: number, code: string, url: string): void;
  /** Fires the events that follow the scripts of the page: those before its iframes have loaded, those after that, or all. */
  ready(stage?: "interactive" | "complete"): void;
  readonly frames: Frames;
  /** Fires beforeunload and returns whether the page wants the user to confirm that they leave. */
  asksToStay(): boolean;
  /** Says goodbye to the page and returns as JSON what the next document gets. */
  leave(): string;
}

/** What a document gets from those before it. */
export interface Carried extends Partial<Visit> {
  /** The items of sessionStorage. */
  readonly session?: Entries;
  readonly referrer?: string;
  readonly frame?: FrameInfo;
}

/** Turns win, the engine's global object, into the window of a page. */
export function createEnvironment(win: Win, host: Host, html: string, url: string, userAgent: string, carried: Carried = {}): Environment {
  const { window, document } = parseHTML(html) as unknown as { window: Record<string, unknown>; document: Document };
  installClasses(win, window);
  for (const name of ["window", "self", "top", "parent", "frames"]) define(win, name, win);
  define(win, "document", document);

  const info = carried.frame;
  const baseURL = () => {
    const own = info?.base || win.location.href;
    const base = document.querySelector("base[href]")?.getAttribute("href");
    return base && URL.canParse(base, own) ? new URL(base, own).href : own;
  };
  const page: Page = { win, document, host, activity: new Activity(), userAgent, baseURL, info };
  let forms: Forms;
  let focus: Focus;
  installEvents(page, createActivation(page, { forms: () => forms, focus: () => focus }));
  const visit = installNavigation(page, url, carried, carried.referrer);
  installNetwork(page);
  installDOM(page);
  const snapshot = installSnapshot(page, installSheets(page));
  installLinks(page);
  forms = installControls(page);
  focus = new Focus(page);
  installSelectors(page, focus);
  installClick(page);
  const happens = installTiming(win);
  installWindow(win, host, userAgent, info?.origin ?? win.location.origin);
  const layout = host.layout && installLayout(page, host.layout, (elements) => withoutNUL(snapshot(elements)));
  const session = new Items(carried.session);
  if (info?.opaque) for (const name of ["localStorage", "sessionStorage"]) deny(win, name);
  else {
    define(win, "localStorage", createStorage(new SharedItems(host.local)));
    define(win, "sessionStorage", createStorage(session));
  }
  installDocument(page);
  if (info?.opaque) deny(document, "cookie");
  const frames = new Frames(page);
  const scripts = new Scripts(page, frames);
  frames.attachAll(document);

  return {
    scripts: scripts.list(),
    actions: createActions(page, focus, forms),
    frames,
    pending: () => page.activity.pending,
    html: () => withoutNUL(document.documentElement.outerHTML),
    snapshot: () => withoutNUL(snapshot()),
    inspect: (element) => (layout ? JSON.stringify(layout.inspect(element)) : ""),
    runScript: (index, code, src) => scripts.runParsed(index, code, src),
    ready(stage) {
      const state = (value: DocumentReadyState) => {
        define(document, "readyState", value);
        report(() => document.dispatchEvent(new win.Event("readystatechange")));
      };
      if (stage !== "complete") {
        happens("domInteractive");
        state("interactive");
        happens("domContentLoadedEventStart");
        report(() => document.dispatchEvent(new win.Event("DOMContentLoaded", { bubbles: true })));
        happens("domContentLoadedEventEnd");
      }
      if (stage === "interactive") return;
      happens("domComplete");
      state("complete");
      happens("loadEventStart");
      win.dispatchEvent(new win.Event("load"));
      happens("loadEventEnd");
      followRefresh(page);
    },
    asksToStay() {
      const event = new win.Event("beforeunload", { cancelable: true }) as BeforeUnloadEvent;
      define(event, "returnValue", "");
      report(() => win.dispatchEvent(event));
      return event.defaultPrevented || String(event.returnValue) !== "";
    },
    leave() {
      for (const type of ["pagehide", "unload"]) report(() => win.dispatchEvent(new win.Event(type)));
      const { entries, ...place } = visit();
      const states = entries.map(({ state, href }) => ({ state: asJSON(state), href }));
      return JSON.stringify({ ...place, entries: states, session: session.entries() });
    },
  };
}

/** Makes access to a property throw, as in a document that has an origin of its own. */
function deny(target: object, name: string): void {
  const refuse = () => {
    throw new DOMException(`the sandbox of the iframe has no access to ${name}`, "SecurityError");
  };
  Object.defineProperty(target, name, { configurable: true, get: refuse, set: refuse });
}

/** NUL would cut the string off on its way to Go. HTML cannot contain it anyway. */
const withoutNUL = (html: string): string => html.replaceAll("\0", "\ufffd");

/** The state of a history entry as far as JSON can hold it. */
function asJSON(state: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(state) ?? "null");
  } catch {
    return null;
  }
}

function installClasses(win: Win, linkedom: Record<string, unknown>): void {
  for (const name of DOM_GLOBALS) {
    let value: unknown;
    try {
      value = linkedom[name];
    } catch {
      // linkedom throws for some classes it lacks.
    }
    define(win, name, value ?? class {});
  }
  installEventClasses(win);
}

function installWindow(win: Win, { layout, dialog }: Host, userAgent: string, origin: string): void {
  define(win, "navigator", {
    userAgent, language: "ja", languages: ["ja", "en"], platform: "", vendor: "", onLine: true,
    cookieEnabled: true, maxTouchPoints: 0, hardwareConcurrency: 4, sendBeacon: () => true, clipboard: {},
  });
  define(win, "Storage", StorageInterface);
  const { width, height } = layout ?? { width: 1280, height: 720 };
  define(win, "screen", {
    width, height, availWidth: width, availHeight: height, colorDepth: 24,
    orientation: { type: "landscape-primary", angle: 0, addEventListener() {} },
  });
  const constants = {
    innerWidth: width, innerHeight: height, outerWidth: width, outerHeight: height, devicePixelRatio: 1,
    scrollX: 0, scrollY: 0, pageXOffset: 0, pageYOffset: 0, name: "", isSecureContext: true, origin,
  };
  for (const [name, value] of Object.entries(constants)) define(win, name, value);
  for (const name of ["scrollTo", "scrollBy", "scroll", "focus", "blur", "print", "open", "close"]) {
    define(win, name, () => null);
  }
  // Spread arguments would pass through an iterator that the page can replace.
  const answer = (kind: Parameters<Host["dialog"]>[0], message: string, text: string) => JSON.parse(dialog(kind, message, text)) as string | null;
  define(win, "alert", (message: unknown = "") => void answer("alert", String(message), ""));
  define(win, "confirm", (message: unknown = "") => answer("confirm", String(message), "") !== null);
  define(win, "prompt", (message: unknown = "", text: unknown = "") => answer("prompt", String(message), String(text)));
  // The engine rounds intervals up to 1 ms. Timers only keep their order if timeouts are rounded too.
  define(win, "setTimeout", (handler: TimerHandler, delay?: number, ...args: unknown[]) => setTimeout(handler, Math.max(1, Number(delay) || 0), ...args));
  define(win, "requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 16));
  define(win, "cancelAnimationFrame", (id: number) => clearTimeout(id));
  define(win, "requestIdleCallback", (callback: IdleRequestCallback) =>
    setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 50 }), 1));
  define(win, "cancelIdleCallback", (id: number) => clearTimeout(id));
  define(win, "matchMedia", (media: string) => ({
    media, matches: false, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }));
  define(win, "getComputedStyle", (element: HTMLElement) => new Proxy({}, {
    get: (_, key) => (key === "getPropertyValue"
      ? (name: string) => element.style.getPropertyValue(name) ?? ""
      : Reflect.get(element.style, key) ?? ""),
  }));
  define(win, "getSelection", () => ({ rangeCount: 0, removeAllRanges() {}, addRange() {}, toString: () => "" }));
  define(win, "CSS", { supports: () => false, escape: (text: string) => String(text).replace(/[^\w-]/g, (c) => `\\${c}`) });
  define(win, "Image", function Image() { return win.document.createElement("img"); });
}

function installDocument({ win, document, host }: Page): void {
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: () => host.cookies(document.URL),
    set: (line: string) => host.setCookie(String(line), document.URL),
  });
  Object.defineProperty(document, "defaultView", { value: win, configurable: true });
  Object.defineProperty(document, "scrollingElement", { get: () => document.documentElement, configurable: true });
  const properties = { readyState: "loading", hidden: false, visibilityState: "visible", hasFocus: () => true, execCommand: () => false };
  for (const [name, value] of Object.entries(properties)) define(document, name, value);
}
