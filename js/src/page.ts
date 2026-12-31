/** The global object once linkedom's DOM classes are on it. */
export type Win = Window & typeof globalThis;

/** What the page needs from the program that embeds the engine. */
export interface Host {
  /** Fetches the source of a script. */
  fetchText(url: string): string | Promise<string>;
  importModule(url: string): Promise<unknown>;
  /** Loads another document once the code that is running has finished. */
  navigate(request: Navigation): void;
  /** The value of document.cookie at a URL of the document. */
  cookies(href: string): string;
  setCookie(line: string, href: string): void;
  local: Local;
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
}

export interface Page {
  readonly win: Win;
  readonly document: Document;
  readonly host: Host;
  readonly activity: Activity;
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
