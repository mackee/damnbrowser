// Corrections to linkedom, and the parts of Element that need layout.
import { DOMException, setTimeout } from "./intrinsics.js";
import { report } from "./report.js";
import { define, ownerOf, type Page, type Win } from "./page.js";

const rect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON() { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; } });

export function installDOM({ win, document }: Page): void {
  installObservers(win);
  installGeometry(win);
  installInsertAdjacent(win);
  installSetters(document);
  installTokenList(document);
  installStylePriority(document);
  installCreateElement(document);
  installConstructors(win, document);
  installEventDefaults(win);
  installCustomElementChecks(win);
  define(document, "implementation", {
    hasFeature: () => true,
    createHTMLDocument(title?: string) {
      const created = new win.DOMParser().parseFromString("<!DOCTYPE html><html><head></head><body></body></html>", "text/html");
      if (title !== undefined) created.head.append(Object.assign(created.createElement("title"), { textContent: String(title) }));
      return created;
    },
  });
  define(document, "getElementsByName", (name: string) =>
    [...document.querySelectorAll("[name]")].filter((element) => element.getAttribute("name") === String(name)));
}

/** linkedom keeps the case of names. It also makes the elements of createElementNS, which must, with createElement. */
function installCreateElement(document: Document): void {
  const { createElement, createElementNS } = document;
  let exact = false;
  define(document, "createElement", (name: string, options?: ElementCreationOptions) =>
    createElement.call(document, exact ? name : String(name).replace(/[A-Z]+/g, (letters) => letters.toLowerCase()), options));
  define(document, "createElementNS", (namespace: string | null, name: string, options?: ElementCreationOptions) => {
    exact = true;
    try {
      return createElementNS.call(document, namespace, name, options);
    } finally {
      exact = false;
    }
  });
}

/** linkedom only makes these nodes with the methods of document. */
function installConstructors(win: Win, document: Document): void {
  const create: Record<string, (data?: unknown) => object> = {
    Text: (data = "") => document.createTextNode(String(data)),
    Comment: (data = "") => document.createComment(String(data)),
    DocumentFragment: () => document.createDocumentFragment(),
  };
  for (const [name, make] of Object.entries(create)) {
    const Class = Reflect.get(win, name) as { prototype: object };
    define(win, name, new Proxy(Class as new () => object, {
      construct(_, [data], target) {
        const node = make(data);
        // A subclass.
        if (target.prototype !== Class.prototype) Object.setPrototypeOf(node, target.prototype as object);
        return node;
      },
    }));
    define(Class.prototype, "constructor", Reflect.get(win, name));
  }
}

/** linkedom lets listeners cancel events that cannot be canceled. */
function installEventDefaults(win: Win): void {
  define(win.Event.prototype, "preventDefault", function (this: { cancelable: boolean; defaultPrevented: boolean }) {
    if (this.cancelable) this.defaultPrevented = true;
  });
  // Outside of dispatch linkedom leaves this undefined.
  define(win.Event.prototype, "currentTarget", null);
}

const RESERVED = /^(annotation-xml|color-profile|font-face(-src|-uri|-format|-name)?|missing-glyph)$/;

export function isCustomElementName(name: string): boolean {
  return /^[a-z][^\0\t\n\f\r />A-Z]*$/.test(name) && name.includes("-") && !RESERVED.test(name);
}

function installCustomElementChecks({ customElements }: Win): void {
  const original = customElements.define;
  const classes = new Set<unknown>();
  define(customElements, "define", (name: string, constructor: CustomElementConstructor, options?: ElementDefinitionOptions) => {
    if (typeof constructor !== "function") throw new TypeError("the constructor of a custom element must be a function");
    if (!isCustomElementName(String(name))) throw new DOMException(`invalid custom element name ${name}`, "SyntaxError");
    if (customElements.get(name) || classes.has(constructor)) throw new DOMException(`${name} or its class is already defined`, "NotSupportedError");
    original.call(customElements, name, constructor, options);
    classes.add(constructor);
  });
}

function installObservers(win: Win): void {
  define(win, "DOMRect", class { constructor() { Object.assign(this, rect()); } });
  // Everything counts as in view, so lazily loaded content is requested.
  define(win, "IntersectionObserver", class {
    readonly #callback: IntersectionObserverCallback;
    readonly #targets = new Set<Element>();
    constructor(callback: IntersectionObserverCallback) { this.#callback = callback; }
    observe(target: Element) {
      if (this.#targets.has(target)) return;
      this.#targets.add(target);
      // Browsers report in a task of its own, after pending promise callbacks.
      setTimeout(() => {
        if (!this.#targets.has(target)) return;
        const entry = {
          target, isIntersecting: true, intersectionRatio: 1, time: performance.now(),
          boundingClientRect: rect(), intersectionRect: rect(), rootBounds: null,
        };
        report(() => this.#callback([entry], this as unknown as IntersectionObserver));
      });
    }
    unobserve(target: Element) { this.#targets.delete(target); }
    disconnect() { this.#targets.clear(); }
    takeRecords() { return []; }
  });
  define(win, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
}

function installGeometry(win: Win): void {
  const proto = win.Element.prototype;
  define(proto, "getBoundingClientRect", rect);
  const animation = () => ({ finished: Promise.resolve(), cancel() {}, play() {}, pause() {}, addEventListener() {} });
  const missing = { getClientRects: () => [], scrollIntoView() {}, scrollTo() {}, animate: animation };
  for (const [name, value] of Object.entries(missing)) if (!(name in proto)) define(proto, name, value);
}

/** linkedom compares the position case-sensitively; browsers do not. */
function installInsertAdjacent(win: Win): void {
  const proto = win.Element.prototype;
  for (const name of ["insertAdjacentHTML", "insertAdjacentElement", "insertAdjacentText"] as const) {
    const original = proto[name] as (where: string, content: unknown) => unknown;
    define(proto, name, function (this: Element, where: string, content: unknown) {
      return original.call(this, String(where).toLowerCase(), content);
    });
  }
}

/**
 * Properties that linkedom only lets pages read. Assigning them throws in
 * strict code, which aborts a framework's whole render.
 */
function installSetters(document: Document): void {
  const accessor = <T extends HTMLElement>(tag: string, name: string, get: (element: T) => string, set: (element: T, value: string) => void) => {
    const owner = ownerOf(document.createElement(tag), name)!;
    Object.defineProperty(owner, name, {
      configurable: true,
      get(this: T) { return get(this); },
      set(this: T, value: unknown) { set(this, String(value)); },
    });
  };
  accessor<HTMLElement>(
    "div", "innerText",
    (element) => element.textContent!,
    (element, text) => { element.textContent = text; },
  );
}

const PRIORITY = /\s*!\s*important\s*$/i;

/** linkedom keeps "!important" as a part of the value. */
function installStylePriority(document: Document): void {
  const proto = Object.getPrototypeOf(document.createElement("div").style) as CSSStyleDeclaration;
  const { getPropertyValue, setProperty, removeProperty } = proto;
  define(proto, "getPropertyValue", function (this: CSSStyleDeclaration, name: string) {
    return getPropertyValue.call(this, name).replace(PRIORITY, "");
  });
  define(proto, "getPropertyPriority", function (this: CSSStyleDeclaration, name: string) {
    return PRIORITY.test(getPropertyValue.call(this, name)) ? "important" : "";
  });
  define(proto, "setProperty", function (this: CSSStyleDeclaration, name: string, value: string | null, priority?: string | null) {
    const text = String(value ?? "").trim();
    if (text === "") removeProperty.call(this, name);
    else if (!priority) setProperty.call(this, name, text);
    else if (/^important$/i.test(priority)) setProperty.call(this, name, `${text} !important`);
  });
  define(proto, "removeProperty", function (this: CSSStyleDeclaration, name: string) {
    const old = this.getPropertyValue(name);
    removeProperty.call(this, name);
    return old;
  });
}

const INDEXES = 64;

/**
 * core-js replaces the iterator of DOMTokenList with one that reads indexes.
 * linkedom's is a Set without indexes, and it iterates itself to build the
 * class attribute, so every class would vanish.
 */
function installTokenList(document: Document): void {
  const proto = Object.getPrototypeOf(document.createElement("div").classList);
  const { forEach } = Set.prototype;
  const tokens = (list: Set<string>) => {
    const out: string[] = [];
    forEach.call(list, (token) => out.push(token));
    return out;
  };
  Object.defineProperty(proto, "value", {
    configurable: true,
    get(this: Set<string>) { return tokens(this).join(" "); },
  });
  define(proto, "item", function (this: Set<string>, index: number) { return tokens(this)[index] ?? null; });
  for (let i = 0; i < INDEXES; i++) {
    Object.defineProperty(proto, i, { configurable: true, get(this: Set<string>) { return tokens(this)[i]; } });
  }
}
