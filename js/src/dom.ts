// Corrections to linkedom, and the parts of Element that need layout.
import { DOMException, setTimeout } from "./intrinsics.js";
import { report } from "./report.js";
import { define, type Host, ownerOf, type Page, type Win } from "./page.js";

const rect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON() { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; } });

export function installDOM({ win, document, host }: Page): void {
  installParser(win, host);
  installPositions(win);
  installObservers(win);
  installGeometry(win);
  installInsertAdjacent(win);
  installSetters(document);
  installTokenList(document);
  installStylePriority(document);
  installCreateElement(document);
  installConstructors(win, document);
  installAdoption(document);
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

/** linkedom takes the first element for the root. Sanitizers parse text that has no html element. */
function installParser(win: Win, host: Host): void {
  const { prototype } = win.DOMParser;
  const { parseFromString } = prototype;
  define(prototype, "parseFromString", function (this: DOMParser, source: string, type: DOMParserSupportedType) {
    const text = String(source);
    return parseFromString.call(this, type === "text/html" ? host.parse(text.replaceAll("\0", "\ufffd")) : text, type);
  });
}

const POSITIONS = { DISCONNECTED: 1, PRECEDING: 2, FOLLOWING: 4, CONTAINS: 8, CONTAINED_BY: 16, IMPLEMENTATION_SPECIFIC: 32 };

/** linkedom lacks these constants, and compares how deep nodes are instead of their order. */
function installPositions(win: Win): void {
  for (const [name, value] of Object.entries(POSITIONS)) {
    for (const target of [win.Node, win.Node.prototype]) define(target, `DOCUMENT_POSITION_${name}`, value);
  }
  const trees = new WeakMap<Node, number>();
  let count = 0;
  const number = (root: Node) => {
    if (!trees.has(root)) trees.set(root, ++count);
    return trees.get(root)!;
  };
  define(win.Node.prototype, "compareDocumentPosition", function (this: Node, other: Node): number {
    if (this === other) return 0;
    const [own, others] = [pathTo(this), pathTo(other)];
    const { PRECEDING, FOLLOWING } = POSITIONS;
    if (own[0] !== others[0]) {
      return POSITIONS.DISCONNECTED + POSITIONS.IMPLEMENTATION_SPECIFIC + (number(own[0]!) < number(others[0]!) ? FOLLOWING : PRECEDING);
    }
    let depth = 1;
    while (own[depth] && own[depth] === others[depth]) depth++;
    const [from, to] = [own[depth], others[depth]];
    if (!from) return POSITIONS.CONTAINED_BY + FOLLOWING;
    if (!to) return POSITIONS.CONTAINS + PRECEDING;
    return isBefore(from, to) ? FOLLOWING : PRECEDING;
  });
}

/** A node and those around it, the outermost first. */
function pathTo(node: Node): Node[] {
  const path = [];
  for (let at: Node | null = node; at; at = at.parentNode) path.unshift(at);
  return path;
}

/** Looks in both directions at once, as siblings are mostly near to each other. */
function isBefore(node: Node, sibling: Node): boolean {
  let [next, previous]: (Node | null)[] = [node, node];
  while (next && previous) {
    next = next.nextSibling;
    previous = previous.previousSibling;
    if (next === sibling) return true;
    if (previous === sibling) return false;
  }
  return next !== null;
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

/** linkedom lacks adoptNode. */
function installAdoption(document: Document): void {
  const adopt = (node: Node, owner: Document) => {
    Object.assign(node, { ownerDocument: owner });
    for (const child of node.childNodes) adopt(child, owner);
  };
  define(ownerOf(document, "createTextNode")!, "adoptNode", function (this: Document, node: Node) {
    if (node.nodeType === 9) throw new DOMException("a document cannot be adopted", "NotSupportedError");
    node.parentNode?.removeChild(node);
    adopt(node, this);
    return node;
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
          boundingClientRect: target.getBoundingClientRect(), intersectionRect: target.getBoundingClientRect(), rootBounds: null,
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
