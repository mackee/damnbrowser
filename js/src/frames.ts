// The windows of iframes and messages between windows. Each document has an
// interpreter of its own, so a window only offers what browsers allow documents
// of different origins.
import { address } from "./address.js";
import { DOMException, setTimeout, URL } from "./intrinsics.js";
import { deserialize, serialize } from "./message.js";
import { leave } from "./navigation.js";
import { define, type FrameHost, ownerOf, type Page } from "./page.js";
import { report } from "./report.js";

/** Whether code looks at the property to find out what an object is, as await and console.log do. */
const isProbe = (key: PropertyKey): boolean => typeof key === "symbol" || key === "then";

const denied = (what: string) =>
  new DOMException(`${what} of another window is not accessible: each document has an interpreter of its own, so use postMessage`, "SecurityError");

export class Frames {
  readonly #page: Page;
  readonly #host: FrameHost | undefined;
  readonly #windows = new Map<number, Window>();
  /** The iframes that are in the document, by the number of their window. */
  readonly #elements = new Map<number, Element>();
  readonly #ids = new WeakMap<Element, number>();

  constructor(page: Page) {
    this.#page = page;
    const { win, info, host } = page;
    this.#host = host.frames;
    define(win, "postMessage", (...args: unknown[]) => this.#post(undefined, args));
    if (!info || !this.#host) return;
    this.#windows.set(info.id, win);
    if (info.parent !== undefined) {
      define(win, "parent", this.#window(info.parent));
      define(win, "top", this.#window(info.top));
      define(win, "name", info.name);
      define(win, "frameElement", null);
    }
    Object.defineProperty(win, "length", { configurable: true, get: () => this.#attached().length, set: (value) => define(win, "length", value) });
    this.#installElement();
  }

  /** Loads the iframe if it is in the document. */
  attach(element: Element): void {
    if (!this.#host || !element.isConnected) return;
    const { win, baseURL } = this.#page;
    const srcdoc = element.getAttribute("srcdoc");
    const src = element.getAttribute("src")?.trim() ?? "";
    const base = baseURL();
    let url = src && URL.canParse(src, base) ? new URL(src, base).href : "";
    if (srcdoc === null && url && !/^https?:/.test(url)) {
      if (!/^about:blank\b/.test(url)) console.warn(`the iframe ${address(url)} was not loaded: only http and https URLs are`);
      url = "";
    }
    const id = this.#host.show(this.#ids.get(element) ?? 0, {
      name: element.getAttribute("name") ?? "", sandbox: element.getAttribute("sandbox"), url, srcdoc, from: win.location.href, base,
    });
    if (!id) return;
    this.#ids.set(element, id);
    this.#elements.set(id, element);
  }

  attachAll(root: ParentNode): void {
    if (this.#host && (root as Node).isConnected) for (const element of root.querySelectorAll("iframe")) this.attach(element);
  }

  /** Ends the windows of iframes that were removed. */
  sweep(): void {
    for (const [id, element] of this.#elements) {
      if (element.isConnected) continue;
      this.#elements.delete(id);
      this.#ids.delete(element);
      this.#host!.remove(id);
    }
  }

  /** Tells an iframe that its document has loaded. */
  loaded(id: number): void {
    const element = this.#elements.get(id);
    if (element) report(() => element.dispatchEvent(new this.#page.win.Event("load")));
  }

  /** Returns the number of the window of an iframe, or what is in the way. */
  find(selector: string): string {
    const element = this.#page.document.querySelector(selector);
    if (!element) return "no element matches";
    if (element.localName !== "iframe") return `it is a ${element.localName}, not an iframe`;
    return String(this.#ids.get(element) ?? "the iframe has no window");
  }

  /** Delivers a message from another window. */
  receive(message: string, origin: string, source: number): void {
    this.#deliver(deserialize(message), origin, this.#window(source));
  }

  #deliver(data: unknown, origin: string, source: Window): void {
    const { win } = this.#page;
    win.dispatchEvent(new win.MessageEvent("message", { data, origin, source }));
  }

  #attached(): Element[] {
    this.sweep();
    return [...this.#elements.values()];
  }

  /** postMessage of the window with this number, or of the own one. */
  #post(to: number | undefined, args: unknown[]): void {
    if (args.length === 0) throw new TypeError("1 argument required, but only 0 present");
    const { win, info } = this.#page;
    const [message, second, third] = args;
    const options = typeof second === "object" && second !== null ? (second as WindowPostMessageOptions) : { targetOrigin: second, transfer: third };
    const wanted = options.targetOrigin === undefined ? "/" : String(options.targetOrigin);
    const origin = info?.origin ?? win.location.origin;
    if (wanted !== "*" && wanted !== "/" && !URL.canParse(wanted)) throw new DOMException(`invalid target origin ${wanted}`, "SyntaxError");
    const transfer = [...(options.transfer as Iterable<unknown> | undefined) ?? []];
    if (!transfer.every((object) => object instanceof ArrayBuffer)) {
      throw new DOMException("only an ArrayBuffer can be transferred to a window", "DataCloneError");
    }
    const text = serialize(win, message);
    for (const buffer of transfer) buffer.transfer();
    const target = wanted === "*" ? "*" : wanted === "/" ? origin : new URL(wanted).origin;
    if (to !== undefined && to !== info?.id) {
      // No other document has an origin that is not one.
      if (target !== "null") this.#host!.post(to, text, target);
      return;
    }
    if (target !== "*" && wanted !== "/" && target !== origin) {
      console.warn(`message lost: the window is from ${origin}, not from ${target}`);
      return;
    }
    setTimeout(() => this.#deliver(deserialize(text), origin, win), 0);
  }

  /** The window with a number. It is always the same object, as code compares event.source with others. */
  #window(id: number): Window {
    const known = this.#windows.get(id);
    if (known) return known;
    const host = this.#host!;
    const go = (url: string | URL, replace = false) => {
      const { baseURL } = this.#page;
      if (!URL.canParse(String(url), baseURL())) throw new DOMException(`invalid URL ${url}`, "SyntaxError");
      leave(this.#page, new URL(url, baseURL()).href, { window: id, replace });
    };
    const location = new Proxy({ replace: (url: string) => go(url, true) }, {
      get(target, key) {
        if (key === "replace" || isProbe(key)) return Reflect.get(target, key);
        throw denied(`location.${String(key)}`);
      },
      set(_, key, value) {
        if (key !== "href") throw denied(`location.${String(key)}`);
        go(value as string);
        return true;
      },
    });
    const nothing = () => undefined;
    const members: Record<string, unknown> = {
      postMessage: (...args: unknown[]) => this.#post(id, args),
      location, length: 0, opener: null, focus: nothing, blur: nothing, close: nothing,
    };
    const created = new Proxy(Object.create(null) as Window, {
      get: (_, key) => {
        switch (key) {
          case "window": case "self": case "frames": return created;
          case "closed": return host.closed(id);
          case "top": return this.#window(this.#page.info!.top);
          case "parent": return this.#window(host.parent(id) || id);
        }
        if (isProbe(key)) return undefined;
        if (Object.hasOwn(members, key)) return members[key as string];
        throw denied(String(key));
      },
      set: (_, key, value) => {
        if (key !== "location") throw denied(String(key));
        go(value as string);
        return true;
      },
      getOwnPropertyDescriptor: () => undefined,
      defineProperty: (_, key) => { throw denied(String(key)); },
      deleteProperty: (_, key) => { throw denied(String(key)); },
    });
    this.#windows.set(id, created);
    return created;
  }

  #installElement(): void {
    const frames = this;
    const { document } = this.#page;
    const proto = Object.getPrototypeOf(document.createElement("iframe")) as Element;
    const contentWindow = (element: Element): Window | null => {
      const id = element.isConnected ? frames.#ids.get(element) : undefined;
      return id === undefined ? null : frames.#window(id);
    };
    Object.defineProperty(proto, "contentWindow", { configurable: true, get(this: Element) { return contentWindow(this); } });
    // Browsers also say null for documents of other origins.
    Object.defineProperty(proto, "contentDocument", { configurable: true, get: () => null });
    Object.defineProperty(proto, "src", {
      configurable: true,
      get(this: Element) {
        const src = this.getAttribute("src");
        const base = frames.#page.baseURL();
        return src && URL.canParse(src, base) ? new URL(src, base).href : src ?? "";
      },
      set(this: Element, value: unknown) { this.setAttribute("src", String(value)); },
    });
    Object.defineProperty(proto, "sandbox", {
      configurable: true,
      get(this: Element) { return this.getAttribute("sandbox") ?? ""; },
      set(this: Element, value: unknown) { this.setAttribute("sandbox", String(value)); },
    });
    for (const method of ["setAttribute", "removeAttribute"] as const) {
      const original = Reflect.get(ownerOf(proto, method)!, method) as (this: Element, name: string, value?: string) => void;
      define(proto, method, function (this: Element, name: string, value?: string) {
        const had = this.hasAttribute(name);
        original.call(this, name, value);
        const key = String(name).toLowerCase();
        // A removed src leaves the document as it is.
        const loads = (key === "src" && method === "setAttribute" && !this.hasAttribute("srcdoc")) || (key === "srcdoc" && (had || method === "setAttribute"));
        if (loads && frames.#ids.has(this)) frames.attach(this);
      });
    }
  }
}
