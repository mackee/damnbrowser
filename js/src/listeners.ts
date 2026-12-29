import { report } from "./report.js";

type Listener = EventListenerOrEventListenerObject;
type Options = boolean | AddEventListenerOptions | undefined;

interface Entry {
  readonly listener: Listener;
  readonly capture: boolean;
  readonly once: boolean;
  removed: boolean;
}

const isCapture = (options: Options): boolean => (typeof options === "boolean" ? options : !!options?.capture);

/** Event listeners of an object that is not a DOM node, such as window. */
export class Listeners {
  readonly #entries = new Map<string, Entry[]>();

  add(type: string, listener: Listener | null, options?: Options): void {
    const capture = isCapture(options);
    const { once = false, signal } = typeof options === "object" ? options : {};
    const entries = this.#entries.get(type) ?? [];
    if (!listener || signal?.aborted || entries.some((e) => e.listener === listener && e.capture === capture)) return;
    this.#entries.set(type, [...entries, { listener, capture, once, removed: false }]);
    signal?.addEventListener("abort", () => this.remove(type, listener, capture));
  }

  remove(type: string, listener: Listener | null, options?: Options): void {
    const capture = isCapture(options);
    const entries = this.#entries.get(type) ?? [];
    const found = entries.find((e) => e.listener === listener && e.capture === capture);
    if (!found) return;
    found.removed = true;
    this.#entries.set(type, entries.filter((e) => e !== found));
  }

  /**
   * Calls the listeners present now, except those removed meanwhile, then the
   * on<type> handler of target.
   */
  emit(target: object, event: Event): void {
    for (const entry of this.#entries.get(event.type) ?? []) {
      if (entry.removed) continue;
      if (entry.once) this.remove(event.type, entry.listener, entry.capture);
      const { listener } = entry;
      report(() => (typeof listener === "function" ? listener.call(target, event) : listener.handleEvent(event)));
      if (stopped(event)) return;
    }
    const handler: unknown = Reflect.get(target, `on${event.type}`);
    if (typeof handler === "function") report(() => handler.call(target, event));
  }
}

/** linkedom keeps the stopImmediatePropagation flag in this property. */
const stopped = (event: Event): boolean => !!(event as { _stopImmediatePropagationFlag?: boolean })._stopImmediatePropagationFlag;
