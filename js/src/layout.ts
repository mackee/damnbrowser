// What scripts can find out about the layout if damnbrowser has a layout
// engine. Nobody scrolls, and animations and transitions take no time.
import { controlChanges } from "./controls.js";
import { setTimeout } from "./intrinsics.js";
import { define, type Page } from "./page.js";
import { describe, report } from "./report.js";
import { sheetChanges } from "./sheets.js";

/** See Layout in layout.go. */
export interface LayoutHost {
  readonly width: number;
  readonly height: number;
  matches(media: string): boolean;
  arrange(html: string, base: string): void;
  /** The fields of Box with spaces between them. */
  box(id: number): string;
  style(id: number, property: string): string;
  at(x: number, y: number): number;
}

const FIELDS = [
  "x", "y", "width", "height", "offsetLeft", "offsetTop", "offsetWidth", "offsetHeight",
  "clientLeft", "clientTop", "clientWidth", "clientHeight", "scrollWidth", "scrollHeight", "visible",
] as const;
type Box = Record<(typeof FIELDS)[number], number>;
const NOWHERE = Object.fromEntries(FIELDS.map((name) => [name, 0])) as Box;

/** Scripts wait for the events at the end of animations, which never come. */
const STILL: Record<string, string> = {
  "animation-name": "none", "animation-duration": "0s", "animation-delay": "0s", "transition-duration": "0s", "transition-delay": "0s",
};

/** What damntest wants to know about an element. */
export interface Inspection {
  readonly X: number;
  readonly Y: number;
  readonly Width: number;
  readonly Height: number;
  readonly Visible: boolean;
  readonly InWindow: boolean;
  readonly CoveredBy: string;
}

export class Layout {
  readonly #host: LayoutHost;
  readonly #page: Page;
  readonly #snapshot: (elements: Element[]) => string;
  /** How often the document has changed. */
  #changes = 0;
  /** Making a snapshot creates elements, which does not count. */
  #busy = false;
  #version = "";
  #html = "";
  #elements: Element[] = [];
  #ids = new Map<Element, number>();
  #boxes = new Map<number, Box>();
  #error: unknown;

  /** snapshot numbers the elements by adding them to an array. */
  constructor(page: Page, host: LayoutHost, snapshot: (elements: Element[]) => string, changed: () => void) {
    this.#page = page;
    this.#host = host;
    this.#snapshot = snapshot;
    onChange(page.document, () => {
      if (this.#busy) return;
      this.#changes++;
      changed();
    });
  }

  /** Lays out the document if it has changed. */
  #update(): void {
    const version = `${this.#changes} ${controlChanges()} ${sheetChanges()}`;
    if (version === this.#version) return;
    const elements: Element[] = [];
    this.#busy = true;
    let html: string;
    try {
      html = this.#snapshot(elements);
    } finally {
      this.#busy = false;
    }
    this.#version = version;
    this.#elements = elements;
    this.#ids = new Map(elements.map((element, id) => [element, id]));
    if (html === this.#html) return;
    this.#html = html;
    this.#boxes.clear();
    this.#error = undefined;
    try {
      this.#host.arrange(html, this.#page.baseURL());
    } catch (error) {
      this.#error = error;
      console.warn("no layout:", describe(error));
    }
  }

  /** The number of an element that is part of the layout. */
  #id(element: Element): number | undefined {
    this.#update();
    return this.#error === undefined ? this.#ids.get(element) : undefined;
  }

  box(element: Element): Box {
    const id = this.#id(element);
    if (id === undefined) return NOWHERE;
    let box = this.#boxes.get(id);
    if (!box) {
      const values = this.#host.box(id).split(" ").map(Number);
      box = Object.fromEntries(FIELDS.map((name, i) => [name, values[i]!])) as Box;
      if (element === this.#page.document.documentElement) {
        const { width, height } = this.#host;
        box = { ...box, clientWidth: width, clientHeight: height, scrollWidth: Math.max(width, box.scrollWidth), scrollHeight: Math.max(height, box.height, box.scrollHeight) };
      }
      this.#boxes.set(id, box);
    }
    return box;
  }

  rect(element: Element): DOMRect {
    const { x, y, width, height } = this.box(element);
    const values = { x, y, width, height, top: y, left: x, right: x + width, bottom: y + height };
    return { ...values, toJSON: () => values };
  }

  style(element: Element, property: string): string {
    const id = this.#id(element);
    return id === undefined ? "" : STILL[property] ?? this.#host.style(id, property);
  }

  at(x: number, y: number): Element | null {
    this.#update();
    return this.#error === undefined ? this.#elements[this.#host.at(x, y)] ?? null : null;
  }

  inspect(element: Element): Inspection {
    const { x, y, width, height, visible } = this.box(element);
    if (this.#error !== undefined) throw this.#error;
    // The engine does not look into shadow trees.
    if (element.getRootNode() !== this.#page.document) throw new Error("the layout lacks elements in shadow trees");
    const over = visible ? this.at(x + width / 2, y + height / 2) : null;
    // An element around it is no obstacle: this one is out of its sight or lets
    // clicks through then, which browsers deal with before they click.
    const covered = over !== null && !over.contains(element) && !element.contains(over);
    return {
      X: x, Y: y, Width: width, Height: height, Visible: visible === 1,
      InWindow: visible === 1 && x < this.#host.width && x + width > 0 && y < this.#host.height && y + height > 0,
      CoveredBy: covered ? startTag(over) : "",
    };
  }
}

function startTag(element: Element): string {
  const attributes = ["id", "role", "class"].filter((name) => element.getAttribute(name));
  return `<${[element.localName, ...attributes.map((name) => `${name}="${element.getAttribute(name)!.slice(0, 60)}"`)].join(" ")}>`;
}

/**
 * Calls a function for each change of a document. MutationObserver would report them too late,
 * and linkedom's misses some. But linkedom looks at every change whether there
 * are observers, and makes a text of every changed style.
 */
function onChange(document: Document, change: () => void): void {
  void document.defaultView!.MutationObserver; // makes the object below
  const key = Object.getOwnPropertySymbols(document).find(({ description }) => description === "MutationObserver")!;
  const observers = Reflect.get(document, key) as { active: boolean };
  let { active } = observers;
  Object.defineProperty(observers, "active", {
    get() { change(); return active; },
    set(value: boolean) { active = value; },
  });
  const style = Object.getPrototypeOf(document.createElement("div").style) as object;
  const { toString } = style;
  define(style, "toString", function (this: object) {
    change();
    return toString.call(this);
  });
}

export function installLayout(page: Page, host: LayoutHost, snapshot: (elements: Element[]) => string): Layout {
  const { win, document } = page;
  const observers = new Set<() => void>();
  let waiting = false;
  const layout = new Layout(page, host, snapshot, () => {
    if (waiting || observers.size === 0) return;
    waiting = true;
    setTimeout(() => {
      waiting = false;
      for (const check of observers) check();
    }, 16);
  });

  const proto = win.Element.prototype;
  define(proto, "getBoundingClientRect", function (this: Element) { return layout.rect(this); });
  define(proto, "getClientRects", function (this: Element) {
    const { width, height } = layout.box(this);
    return width > 0 || height > 0 ? [layout.rect(this)] : [];
  });
  const getter = (name: string, get: (element: Element) => unknown) =>
    Object.defineProperty(proto, name, { configurable: true, get(this: Element) { return get(this); }, set() {} });
  for (const name of FIELDS) if (/^(offset|client|scroll)/.test(name)) getter(name, (element) => Math.round(layout.box(element)[name]));
  for (const name of ["scrollTop", "scrollLeft"]) getter(name, () => 0);
  getter("offsetParent", (element) => {
    if (layout.box(element) === NOWHERE || layout.style(element, "display") === "none" || layout.style(element, "position") === "fixed") return null;
    let parent = element.parentElement;
    while (parent && !/^(body|td|th|table)$/.test(parent.localName) && layout.style(parent, "position") === "static") parent = parent.parentElement;
    return parent;
  });
  define(document, "elementFromPoint", (x: number, y: number) => layout.at(Number(x), Number(y)));

  define(win, "getComputedStyle", (element: Element, pseudo?: string | null) => {
    const value = (name: string) => (pseudo ? "" : layout.style(element, name));
    return new Proxy({}, {
      get(_, key) {
        if (typeof key === "symbol") return undefined;
        if (key === "getPropertyValue") return (name: string) => value(String(name).startsWith("--") ? String(name) : String(name).toLowerCase());
        if (key === "getPropertyPriority") return () => "";
        if (key === "length") return 0;
        return value(key === "cssFloat" ? "float" : key.replace(/^webkit/, "Webkit").replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));
      },
    });
  });
  define(win, "matchMedia", (media: string) => ({
    media: String(media), matches: host.matches(String(media)), onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }));

  define(win, "ResizeObserver", class {
    readonly #callback: ResizeObserverCallback;
    readonly #sizes = new Map<Element, string>();
    constructor(callback: ResizeObserverCallback) { this.#callback = callback; }
    readonly #check = () => {
      const entries: ResizeObserverEntry[] = [];
      for (const [target, size] of this.#sizes) {
        const entry = measure(layout, target);
        const now = `${entry.borderBoxSize[0]!.inlineSize} ${entry.borderBoxSize[0]!.blockSize}`;
        if (now === size) continue;
        this.#sizes.set(target, now);
        entries.push(entry);
      }
      if (entries.length > 0) report(() => this.#callback(entries, this as unknown as ResizeObserver));
    };
    observe(target: Element) {
      if (this.#sizes.has(target)) return;
      this.#sizes.set(target, "");
      observers.add(this.#check);
      setTimeout(this.#check);
    }
    unobserve(target: Element) {
      this.#sizes.delete(target);
      if (this.#sizes.size === 0) observers.delete(this.#check);
    }
    disconnect() {
      this.#sizes.clear();
      observers.delete(this.#check);
    }
  });
  return layout;
}

function measure(layout: Layout, target: Element): ResizeObserverEntry {
  const { offsetWidth, offsetHeight, clientWidth, clientHeight } = layout.box(target);
  const padding = (side: string) => Number.parseFloat(layout.style(target, `padding-${side}`)) || 0;
  const [top, right, bottom, left] = ["top", "right", "bottom", "left"].map(padding) as [number, number, number, number];
  const width = Math.max(0, clientWidth - left - right);
  const height = Math.max(0, clientHeight - top - bottom);
  const border = [{ inlineSize: offsetWidth, blockSize: offsetHeight }];
  const content = [{ inlineSize: width, blockSize: height }];
  const rect = { x: left, y: top, left, top, width, height, right: left + width, bottom: top + height };
  return { target, contentRect: { ...rect, toJSON: () => rect }, borderBoxSize: border, contentBoxSize: content, devicePixelContentBoxSize: content };
}
