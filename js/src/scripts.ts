import { setTimeout, URL } from "./intrinsics.js";
import type { Frames } from "./frames.js";
import { define, ownerOf, type Page } from "./page.js";
import { describe, report } from "./report.js";

export type ScriptKind = "classic" | "module" | "data";

/** The JavaScript MIME types, with the ASCII whitespace allowed around them. */
const JAVASCRIPT = /^[\t\n\f\r ]*((text|application)\/(x-)?(java|ecma)script|text\/(javascript1\.[0-5]|jscript|livescript))[\t\n\f\r ]*$/i;

/** How a browser treats a script element with this type attribute. */
export function scriptKind(type: string | null): ScriptKind {
  if (type?.toLowerCase() === "module") return "module";
  return !type || JAVASCRIPT.test(type) ? "classic" : "data";
}

/** A script in the page's HTML, for the embedding program to load and run. */
export interface ScriptInfo {
  index: number;
  module: boolean;
  /** Absolute URL, or empty for an inline script. */
  src: string;
  code: string;
  /** Runs after the parser-blocking scripts. */
  late: boolean;
}

/**
 * Matches code that may declare a name such as Map for all scripts. That would
 * hide the built-in object also from the engine's timers and streams and from
 * this environment, which look it up by name. The match can be in a function too.
 */
const HIDES_BUILT_IN = new RegExp(
  `\\b(?:class|const|let)(?:\\s+|\\s*\\{(?:[^{}]*[^{}\\w$])?)(?:${Object.getOwnPropertyNames(globalThis).filter((name) => /^\w+$/.test(name)).join("|")})(?![\\w$])`,
);

export class Scripts {
  readonly #page: Page;
  readonly #parsed: HTMLScriptElement[];
  /** Elements that already had their one chance to load. */
  readonly #seen = new WeakSet<Element>();
  /** Scripts from a parser that does not run them. Unlike the others they pass that on to their clones. */
  readonly #inert = new WeakSet<Element>();
  #hasInert = false;
  #parsing = false;
  readonly #frames: Frames;

  constructor(page: Page, frames: Frames) {
    this.#page = page;
    this.#frames = frames;
    const { document } = page;
    for (const element of document.querySelectorAll("script,link")) this.#seen.add(element);
    this.#parsed = [...document.querySelectorAll("script")].filter(
      (s) => scriptKind(s.getAttribute("type")) !== "data" && !s.hasAttribute("nomodule"),
    );
    this.#installParser();
    this.#installCopies();
    this.#installInsertion();
  }

  list(): ScriptInfo[] {
    return this.#parsed.map((script, index) => {
      const src = script.getAttribute("src");
      return {
        index,
        module: scriptKind(script.getAttribute("type")) === "module",
        src: src === null ? "" : resolve(src, this.#page.baseURL()),
        code: src === null ? script.textContent! : "",
        late: src !== null && (script.hasAttribute("defer") || script.hasAttribute("async")),
      };
    });
  }

  /** Runs a classic script from the page's HTML. */
  runParsed(index: number, code: string, url: string): void {
    this.#run(code, url, this.#parsed[index] ?? null, true);
  }

  #run(code: string, url: string, element: Element | null, shared: boolean): void {
    const { document } = this.#page;
    const current = (value: Element | null) => Object.defineProperty(document, "currentScript", { value, configurable: true });
    current(element);
    try {
      const named = `${code}\n//# sourceURL=${url}`;
      if (shared && !HIDES_BUILT_IN.test(code)) this.#page.host.evaluate(named);
      else (0, eval)(named);
    } finally {
      current(null);
    }
  }

  #fire(element: Element, type: "load" | "error"): void {
    const event = new this.#page.win.Event(type);
    report(() => element.dispatchEvent(event));
  }

  async #load(script: Element, src: string, kind: ScriptKind): Promise<void> {
    const { host, baseURL } = this.#page;
    try {
      const url = new URL(src, baseURL()).href;
      if (kind === "module") await host.importModule(url);
      else {
        const code = await host.fetchText(url);
        report(() => this.#run(code, url, script, true));
      }
      this.#fire(script, "load");
    } catch (error) {
      console.error("page script failed:", src, describe(error));
      this.#fire(script, "error");
    }
  }

  /** Loads what page code inserted, such as the chunks of webpack and Vite. */
  #visit(node: Node): void {
    if (node.nodeType !== 1) return;
    const element = node as Element;
    for (const child of [...element.children]) this.#visit(child);
    if (element.localName === "iframe") this.#frames.attach(element);
    if (this.#seen.has(element) || this.#inert.has(element) || !element.isConnected) return;
    if (element.localName === "script") {
      const kind = scriptKind(element.getAttribute("type"));
      const src = element.getAttribute("src");
      const code = element.textContent!;
      // An empty script may still get its content later.
      if (src === null && code === "") return;
      this.#seen.add(element);
      if (kind === "data") return;
      if (src !== null) void this.#page.activity.track(this.#load(element, src, kind));
      // The code that inserts the script is still running, and its promise callbacks have to wait for it.
      else if (kind === "classic") report(() => this.#run(code, this.#page.document.URL, element, false));
    } else if (element.localName === "link" && /\b(stylesheet|preload|modulepreload)\b/i.test(element.getAttribute("rel") ?? "")) {
      this.#seen.add(element);
      setTimeout(() => this.#fire(element, "load"), 0);
    }
  }

  /**
   * Scripts parsed from an HTML string never run, not even once inserted.
   * linkedom parses the strings of insertAdjacentHTML through innerHTML too.
   */
  #installParser(): void {
    const scripts = this;
    const owner = ownerOf(this.#page.document.createElement("div"), "innerHTML")!;
    const { get, set } = Object.getOwnPropertyDescriptor(owner, "innerHTML")!;
    Object.defineProperty(owner, "innerHTML", {
      configurable: true,
      get(this: Element) { return get!.call(this); },
      set(this: Element, html: string) {
        scripts.#parsing = true;
        try {
          set!.call(this, html);
        } finally {
          scripts.#parsing = false;
        }
        scripts.#disable(this);
        scripts.#frames.attachAll(this);
      },
    });
  }

  #disable(root: ParentNode): void {
    for (const script of root.querySelectorAll("script")) {
      this.#inert.add(script);
      this.#hasInert = true;
    }
  }

  /** The other parser, and the copies of what the parsers made. */
  #installCopies(): void {
    const scripts = this;
    const { win, document } = this.#page;
    const { prototype } = win.DOMParser;
    const parse = prototype.parseFromString;
    define(prototype, "parseFromString", function (this: DOMParser, source: string, type: DOMParserSupportedType) {
      const parsed = parse.call(this, source, type);
      scripts.#disable(parsed);
      return parsed;
    });
    const all = (node: Node) => [node, ...((node as Partial<ParentNode>).querySelectorAll?.("script") ?? [])] as Element[];
    for (const owner of new Set([document.head, document.createDocumentFragment()].map((node) => ownerOf(node, "cloneNode")!))) {
      const clone = Reflect.get(owner, "cloneNode") as Node["cloneNode"];
      define(owner, "cloneNode", function (this: Node, deep = false) {
        const copy = clone.call(this, deep);
        if (!scripts.#hasInert) return copy;
        const originals = all(this);
        for (const [i, script] of all(copy).entries()) if (scripts.#inert.has(originals[i]!)) scripts.#inert.add(script);
        return copy;
      });
    }
  }

  /** All ways to insert a node end in one of linkedom's insertBefore. */
  #installInsertion(): void {
    const scripts = this;
    const { document } = this.#page;
    for (const owner of new Set([document.head, document].map((node) => ownerOf(node, "insertBefore")!))) {
      const original = Reflect.get(owner, "insertBefore") as Node["insertBefore"];
      define(owner, "insertBefore", function (this: Node, node: Node, before: Node | null) {
        const nodes = node.nodeType === 11 ? [...node.childNodes] : [node];
        const result = original.call(this, node, before);
        if (!scripts.#parsing) for (const inserted of nodes) scripts.#visit(inserted);
        return result;
      });
    }
  }
}

function resolve(url: string, base: string): string {
  return URL.canParse(url, base) ? new URL(url, base).href : url;
}
