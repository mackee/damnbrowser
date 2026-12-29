/** The global object once linkedom's DOM classes are on it. */
export type Win = Window & typeof globalThis;

/** What the page needs from the program that embeds the engine. */
export interface Host {
  /** Fetches the source of a script. */
  fetchText(url: string): string | Promise<string>;
  importModule(url: string): Promise<unknown>;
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
export function define(target: object, name: string, value: unknown): void {
  Object.defineProperty(target, name, { value, configurable: true, writable: true });
}

/** The object in the prototype chain of start that has name itself. */
export function ownerOf(start: object, name: string): object | undefined {
  for (let o: object | null = start; o; o = Object.getPrototypeOf(o)) if (Object.hasOwn(o, name)) return o;
  return undefined;
}
