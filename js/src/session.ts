import { URL } from "./intrinsics.js";

interface Entry {
  readonly state: unknown;
  readonly href: string;
}

/** The session history of the page. Its current entry is the page's URL. */
export class Session {
  #entries: Entry[];
  #index = 0;

  constructor(href: string) {
    this.#entries = [{ state: null, href: new URL(href).href }];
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
    return this.#entries.length;
  }

  /** Adds an entry after the current one and drops the ones that followed. */
  push(state: unknown, href: string): void {
    this.#entries = [...this.#entries.slice(0, this.#index + 1), { state, href }];
    this.#index++;
  }

  replace(state: unknown, href: string): void {
    this.#entries[this.#index] = { state, href };
  }

  /** Moves by delta and reports whether there was an entry to move to. */
  traverse(delta: number): boolean {
    if (!this.#entries[this.#index + delta]) return false;
    this.#index += delta;
    return true;
  }
}

/** Whether going from one URL to the other only moves within the document. */
export function isFragmentNavigation(from: string, to: string): boolean {
  const [before] = from.split("#");
  const [after] = to.split("#");
  return before === after && to.includes("#");
}
