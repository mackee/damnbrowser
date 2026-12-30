import { URL } from "./intrinsics.js";

export interface Entry {
  readonly state: unknown;
  readonly href: string;
}

/** The entries of one document in the history of the page. */
export interface Visit {
  readonly entries: readonly Entry[];
  readonly index: number;
  /** How many entries of other documents surround them. */
  readonly before: number;
  readonly after: number;
}

/** The session history of the page. Its current entry is the page's URL. */
export class Session {
  #entries: readonly Entry[];
  #index: number;
  readonly #before: number;
  #after: number;

  constructor(href: string, visit: Partial<Visit> = {}) {
    const { entries = [{ state: null, href: new URL(href).href }], index = 0, before = 0, after = 0 } = visit;
    this.#entries = entries;
    this.#index = index;
    this.#before = before;
    this.#after = after;
  }

  get #current(): Entry {
    return this.#entries[this.#index]!;
  }
  get href(): string {
    return this.#current.href;
  }
  get state(): unknown {
    return this.#current.state;
  }
  get length(): number {
    return this.#before + this.#entries.length + this.#after;
  }
  /** What the next documents need to know. */
  get visit(): Visit {
    return { entries: this.#entries, index: this.#index, before: this.#before, after: this.#after };
  }

  /** Adds an entry after the current one and drops the ones that followed. */
  push(state: unknown, href: string): void {
    this.#entries = [...this.#entries.slice(0, this.#index + 1), { state, href }];
    this.#index++;
    this.#after = 0;
  }

  replace(state: unknown, href: string): void {
    this.#entries = this.#entries.with(this.#index, { state, href });
  }

  /** Moves by delta and reports whether this document had an entry there. */
  traverse(delta: number): boolean {
    if (!this.#entries[this.#index + delta]) return false;
    this.#index += delta;
    return true;
  }

  /**
   * The place of the entry at delta if it belongs to another document: -1 is
   * the last one before this document and 1 the first one after it. Otherwise 0.
   */
  beyond(delta: number): number {
    const target = this.#index + delta;
    if (target < 0) return target >= -this.#before ? target : 0;
    const past = target - this.#entries.length + 1;
    return past > 0 && past <= this.#after ? past : 0;
  }
}

/** Whether going from one URL to the other only moves within the document. */
export function isFragmentNavigation(from: string, to: string): boolean {
  const [before] = from.split("#");
  const [after] = to.split("#");
  return before === after && to.includes("#");
}
