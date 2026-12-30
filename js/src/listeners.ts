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

/** Runs page code and deals with what it throws. */
export type Run = typeof report;

/** The event listeners of an object. */
export class Listeners {
  readonly #entries = new Map<string, Entry[]>();
  readonly #run: Run;

  constructor(run: Run = report) {
    this.#run = run;
  }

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
   * Calls the listeners present now, except those removed meanwhile. With
   * capture set, only the listeners of that phase.
   */
  call(target: object, event: Event, capture?: boolean): void {
    for (const entry of this.#entries.get(event.type) ?? []) {
      if (entry.removed || (capture ?? entry.capture) !== entry.capture) continue;
      if (entry.once) this.remove(event.type, entry.listener, entry.capture);
      const { listener } = entry;
      const result = this.#run(() => (typeof listener === "function" ? listener.call(target, event) as unknown : listener.handleEvent(event)));
      // Handlers in properties, which linkedom adds as listeners, cancel this way.
      if (result === false && Reflect.get(target, `on${event.type}`) === listener) event.preventDefault();
      if (stopped(event)) return;
    }
  }

  /** Calls the listeners, then the on<type> handler of target. */
  emit(target: object, event: Event): void {
    this.call(target, event);
    if (stopped(event)) return;
    const handler: unknown = Reflect.get(target, `on${event.type}`);
    if (typeof handler === "function") this.#run(() => handler.call(target, event));
  }
}

/** linkedom keeps the stopImmediatePropagation flag in this property. */
const stopped = (event: Event): boolean => !!(event as { _stopImmediatePropagationFlag?: boolean })._stopImmediatePropagationFlag;
