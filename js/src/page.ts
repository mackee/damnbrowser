import type { LayoutHost } from "./layout.js";

/** The global object once linkedom's DOM classes are on it. */
export type Win = Window & typeof globalThis;

/** What the page needs from the program that embeds the engine. */
export interface Host {
  /** Fetches the source of a script. */
  fetchText(url: string): string | Promise<string>;
  importModule(url: string): Promise<unknown>;
  /**
   * Runs a classic script. Unlike with eval, others see what it declares with const, let and class. If no other code
   * is running, promise callbacks run before it returns.
   */
  evaluate(code: string): void;
  /** Supplies the tags that an HTML document leaves out. */
  parse(html: string): string;
  /** Loads another document once the code that is running has finished. Returns false if that would open a window. */
  navigate(request: Navigation): boolean;
  /** The value of document.cookie at a URL of the document. */
  cookies(href: string): string;
  setCookie(line: string, href: string): void;
  local: Local;
  /** Shows an alert, confirm or prompt. Returns the text that the user enters as JSON, or null if they cancel. */
  dialog(kind: "alert" | "confirm" | "prompt", message: string, text: string): string;
  /** Is there if damnbrowser has a layout engine. */
  layout?: LayoutHost;
  /** Is there if iframes are loaded. */
  frames?: FrameHost;
}

/** What frames.ts needs. Windows of the page have numbers. */
export interface FrameHost {
  /** Loads the document of an iframe, and returns the number of its window, or 0 if there are too many. id is 0 for a new one. */
  show(id: number, content: FrameContent): number;
  remove(id: number): void;
  /** Sends a serialized message to a window if it is from the origin, or from any one for "*". */
  post(id: number, message: string, origin: string): void;
  /** The window around another one, which is the same for the outermost. */
  parent(id: number): number;
  closed(id: number): boolean;
}

export interface FrameContent {
  readonly name: string;
  readonly sandbox: string | null;
  /** Absolute, or empty for an empty frame. */
  readonly url: string;
  readonly srcdoc: string | null;
  /** The URL and the base URL of this document. */
  readonly from: string;
  readonly base: string;
}

/** The place of a document if iframes are loaded. */
export interface FrameInfo {
  /** The numbers of the windows. The outermost has no parent. */
  readonly id: number;
  readonly parent?: number;
  readonly top: number;
  readonly name: string;
  /** The base URL of a document whose own URL cannot be one. */
  readonly base?: string;
  readonly origin: string;
  /** The document has an origin of its own. */
  readonly opaque: boolean;
  /** Whether scripts may run and forms may be sent. */
  readonly scripting: boolean;
  readonly forms: boolean;
}

/**
 * localStorage, which other pages can use at the same time. Keys and values are
 * encoded; see storage.ts. The operations are
 * - get: the value of a key or null
 * - set: false if there is no room
 * - remove, clear
 * - size: the number of keys
 * - key: the key at an index or null
 * - keys: all keys as JSON
 */
export type Local = (operation: "get" | "set" | "remove" | "clear" | "size" | "key" | "keys", key?: string | number, value?: string) => unknown;

/** A way out of the document. */
export interface Navigation {
  readonly url?: string;
  /** The URL of the document, or empty to keep it from the server. */
  readonly from: string;
  /** The body of a POST request. */
  readonly body?: string;
  readonly contentType?: string;
  /** Takes the place of the current entry in the history. */
  readonly replace?: boolean;
  /** Loads the current entry again. */
  readonly reload?: boolean;
  /** Goes to another document in the history; see Session.beyond. */
  readonly delta?: number;
  /** The window that leaves: a target attribute or a number. */
  readonly target?: string;
  readonly window?: number;
}

export interface Page {
  readonly win: Win;
  readonly document: Document;
  readonly host: Host;
  readonly activity: Activity;
  readonly info?: FrameInfo | undefined;
  readonly userAgent: string;
  /** The URL that relative URLs are resolved against. */
  readonly baseURL: () => string;
}

/** Counts the network requests in flight. */
export class Activity {
  #pending = 0;

  get pending(): number {
    return this.#pending;
  }

  track<T>(work: Promise<T>): Promise<T> {
    this.#pending++;
    const done = () => { this.#pending--; };
    work.then(done, done);
    return work;
  }
}

/** Defines a global the way browsers do: page code may replace it. */
export function define(target: object, name: PropertyKey, value: unknown): void {
  Object.defineProperty(target, name, { value, configurable: true, writable: true });
}

/** The object in the prototype chain of start that has name itself. */
export function ownerOf(start: object, name: string): object | undefined {
  for (let o: object | null = start; o; o = Object.getPrototypeOf(o)) if (Object.hasOwn(o, name)) return o;
  return undefined;
}
