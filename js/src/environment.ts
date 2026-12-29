// The page environment: linkedom's DOM plus the browser globals it lacks.
// Layout does not exist here, so geometry is zero and everything is "visible".
import { clearTimeout, setTimeout, URL } from "./intrinsics.js";
import { parseHTML } from "linkedom";
import { CookieJar } from "./cookies.js";
import { installDOM } from "./dom.js";
import { installLinks } from "./links.js";
import { Listeners } from "./listeners.js";
import { installNavigation } from "./navigation.js";
import { installNetwork } from "./network.js";
import { Activity, define, type Host, type Page, type Win } from "./page.js";
import { report } from "./report.js";
import { Scripts, type ScriptInfo } from "./scripts.js";
import { createStorage, StorageInterface } from "./storage.js";
import { installTiming } from "./timing.js";

const DOM_GLOBALS = [
  "Node", "Element", "HTMLElement", "SVGElement", "Text", "Comment", "Document", "DocumentFragment",
  "ShadowRoot", "NodeList", "NodeFilter", "MutationObserver", "Event", "CustomEvent", "InputEvent",
  "DOMParser", "XMLSerializer", "customElements", "Range", "Attr", "CharacterData", "DocumentType",
  "HTMLAnchorElement", "HTMLButtonElement", "HTMLCanvasElement", "HTMLDivElement", "HTMLFormElement",
  "HTMLIFrameElement", "HTMLImageElement", "HTMLInputElement", "HTMLLinkElement", "HTMLMediaElement",
  "HTMLOptionElement", "HTMLScriptElement", "HTMLSelectElement", "HTMLSlotElement", "HTMLStyleElement",
  "HTMLTemplateElement", "HTMLTextAreaElement", "HTMLVideoElement", "HTMLUnknownElement",
];

const EVENT_CLASSES = [
  "UIEvent", "MouseEvent", "KeyboardEvent", "FocusEvent", "PointerEvent", "TouchEvent",
  "PopStateEvent", "HashChangeEvent", "ErrorEvent", "MessageEvent", "StorageEvent",
];

export interface Environment {
  readonly scripts: ScriptInfo[];
  /** Requests in flight. */
  pending(): number;
  html(): string;
  runScript(index: number, code: string, url: string): void;
  /** Fires the events that follow the scripts of the page. */
  ready(): void;
}

/** Turns win, the engine's global object, into the window of a page. */
export function createEnvironment(win: Win, host: Host, html: string, url: string, userAgent: string): Environment {
  const { window, document } = parseHTML(html) as unknown as { window: Record<string, unknown>; document: Document };
  installClasses(win, window);
  for (const name of ["window", "self", "top", "parent", "frames"]) define(win, name, win);
  define(win, "document", document);

  const baseURL = () => {
    const base = document.querySelector("base[href]")?.getAttribute("href");
    return base && URL.canParse(base, win.location.href) ? new URL(base, win.location.href).href : win.location.href;
  };
  const page: Page = { win, document, host, activity: new Activity(), userAgent, baseURL };
  installEventTarget(win);
  installNavigation(page, url);
  installNetwork(page);
  installDOM(page);
  installLinks(page);
  const happens = installTiming(win);
  installWindow(win, userAgent);
  installDocument(win, document);
  const scripts = new Scripts(page);

  return {
    scripts: scripts.list(),
    pending: () => page.activity.pending,
    html: () => document.documentElement.outerHTML,
    runScript: (index, code, src) => scripts.runParsed(index, code, src),
    ready() {
      const state = (value: DocumentReadyState) => {
        define(document, "readyState", value);
        report(() => document.dispatchEvent(new win.Event("readystatechange")));
      };
      happens("domInteractive");
      state("interactive");
      happens("domContentLoadedEventStart");
      report(() => document.dispatchEvent(new win.Event("DOMContentLoaded", { bubbles: true })));
      win.dispatchEvent(new win.Event("DOMContentLoaded"));
      happens("domContentLoadedEventEnd", "domComplete");
      state("complete");
      happens("loadEventStart");
      win.dispatchEvent(new win.Event("load"));
      happens("loadEventEnd");
    },
  };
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
  for (const name of EVENT_CLASSES) {
    define(win, name, class extends win.Event {
      constructor(type: string, init: EventInit = {}) {
        super(type, init);
        Object.assign(this, init);
      }
    });
  }
}

function installEventTarget(win: Win): void {
  const listeners = new Listeners();
  define(win, "addEventListener", listeners.add.bind(listeners));
  define(win, "removeEventListener", listeners.remove.bind(listeners));
  define(win, "dispatchEvent", (event: Event) => {
    listeners.emit(win, event);
    return !event.defaultPrevented;
  });
}

function installWindow(win: Win, userAgent: string): void {
  define(win, "navigator", {
    userAgent, language: "ja", languages: ["ja", "en"], platform: "", vendor: "", onLine: true,
    cookieEnabled: true, maxTouchPoints: 0, hardwareConcurrency: 4, sendBeacon: () => true, clipboard: {},
  });
  define(win, "Storage", StorageInterface);
  define(win, "localStorage", createStorage());
  define(win, "sessionStorage", createStorage());
  const [width, height] = [1280, 720];
  define(win, "screen", {
    width, height, availWidth: width, availHeight: height, colorDepth: 24,
    orientation: { type: "landscape-primary", angle: 0, addEventListener() {} },
  });
  const constants = {
    innerWidth: width, innerHeight: height, outerWidth: width, outerHeight: height, devicePixelRatio: 1,
    scrollX: 0, scrollY: 0, pageXOffset: 0, pageYOffset: 0, name: "", isSecureContext: true, origin: win.location.origin,
  };
  for (const [name, value] of Object.entries(constants)) define(win, name, value);
  for (const name of ["scrollTo", "scrollBy", "scroll", "focus", "blur", "alert", "print", "open", "close", "postMessage"]) {
    define(win, name, () => null);
  }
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

function installDocument(win: Win, document: Document): void {
  const cookies = new CookieJar();
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: () => cookies.toString(),
    set: (line: string) => cookies.set(String(line)),
  });
  Object.defineProperty(document, "defaultView", { value: win, configurable: true });
  const properties = { readyState: "loading", hidden: false, visibilityState: "visible", hasFocus: () => true, execCommand: () => false };
  for (const [name, value] of Object.entries(properties)) define(document, name, value);
}
