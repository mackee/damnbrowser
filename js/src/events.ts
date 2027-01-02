// Event dispatch as in the DOM standard. linkedom's has no capture phase, does
// not reach window or leave shadow trees, and knows no activation behavior.
import { DOMException } from "./intrinsics.js";
import { Listeners, type Run } from "./listeners.js";
import { define, ownerOf, type Page, type Win } from "./page.js";
import { report } from "./report.js";

/** What a click does to an element besides calling listeners. */
export interface Activation {
  /** Runs before the listeners. The result undoes it if they cancel the event. */
  prepare?(): () => void;
  run(): void;
}

interface Step {
  readonly node: EventTarget;
  readonly target: EventTarget;
  readonly atTarget: boolean;
}

/** The fields of linkedom's events that dispatching changes. */
interface Internals {
  target: EventTarget | null;
  currentTarget: EventTarget | null;
  eventPhase: number;
  cancelBubble: boolean;
  _stopImmediatePropagationFlag: boolean;
  _path: { currentTarget: EventTarget }[];
}

const enum Phase { NONE, CAPTURING, AT_TARGET, BUBBLING }

export function installEvents({ win, document, info }: Page, activationOf: (element: Element) => Activation | undefined): void {
  let failing = false;
  /** Tells window about errors in listeners, but not about those in its answer. */
  const run: Run = (fn) => report(fn, (error) => {
    if (failing) return;
    failing = true;
    const message = error instanceof Error ? error.message : String(error);
    dispatch(win, new win.ErrorEvent("error", { error, message, cancelable: true }));
    failing = false;
  });
  const listeners = new WeakMap<object, Listeners>();
  const of = (target: object) => {
    const known = listeners.get(target);
    if (known) return known;
    const created = new Listeners(run);
    listeners.set(target, created);
    return created;
  };
  const dispatching = new WeakSet<Event>();

  const pathOf = (start: EventTarget, event: Event): Step[] => {
    const steps: Step[] = [];
    let target = start;
    let atTarget = true;
    for (let node: EventTarget | null = start; node;) {
      steps.push({ node, target, atTarget });
      atTarget = false;
      if (node === win) break;
      const { parentNode, nodeType }: Node = node as Node;
      const host: Element | undefined = nodeType === 11 ? (node as ShadowRoot).host : undefined;
      if (parentNode) node = parentNode;
      else if (node === document) node = event.type === "load" ? null : win;
      else if (host && event.composed) {
        // Outside of a shadow tree its host counts as the target.
        node = target = host;
        atTarget = true;
      } else node = null;
    }
    return steps;
  };

  const dispatch = (start: EventTarget, event: Event): boolean => {
    if (dispatching.has(event)) throw new DOMException("the event is being dispatched already", "InvalidStateError");
    const inner = event as unknown as Internals;
    const path = pathOf(start, event);
    let activation: Activation | undefined;
    if (event.type === "click") {
      for (const { node, atTarget } of path) {
        if ((node as Node).nodeType === 1 && (atTarget || event.bubbles)) activation = activationOf(node as Element);
        if (activation) break;
      }
    }
    const undo = activation?.prepare?.();
    dispatching.add(event);
    inner._path = path.map(({ node }) => ({ currentTarget: node }));
    const visit = ({ node, target, atTarget }: Step, capture: boolean) => {
      if (inner.cancelBubble) return;
      inner.target = target;
      inner.currentTarget = node;
      inner.eventPhase = atTarget ? Phase.AT_TARGET : capture ? Phase.CAPTURING : Phase.BUBBLING;
      of(node).call(node, event, capture);
      if (!capture && !inner._stopImmediatePropagationFlag) callHandler(node, event, run, info?.scripting !== false);
    };
    for (const step of path.toReversed()) visit(step, true);
    for (const step of path) if (step.atTarget || event.bubbles) visit(step, false);
    Object.assign(inner, {
      target: path.at(-1)!.target, currentTarget: null, eventPhase: Phase.NONE,
      cancelBubble: false, _stopImmediatePropagationFlag: false, _path: [],
    });
    dispatching.delete(event);
    if (event.defaultPrevented) undo?.();
    else activation?.run();
    return !event.defaultPrevented;
  };

  const methods = {
    addEventListener(this: EventTarget | undefined, ...args: Parameters<Listeners["add"]>) { of(this ?? win).add(...args); },
    removeEventListener(this: EventTarget | undefined, ...args: Parameters<Listeners["remove"]>) { of(this ?? win).remove(...args); },
    dispatchEvent(this: EventTarget | undefined, event: Event) { return dispatch(this ?? win, event); },
  };
  const proto = ownerOf(document, "addEventListener")!;
  for (const [name, method] of Object.entries(methods)) {
    define(proto, name, method);
    define(win, name, method.bind(win));
  }

  const createEvent = document.createEvent;
  define(document, "createEvent", (name: string) => {
    const event = createEvent.call(document, name);
    const { initEvent } = event;
    define(event, "initEvent", (...args: Parameters<Event["initEvent"]>) => {
      if (dispatching.has(event)) return;
      initEvent.apply(event, args);
      Object.assign(event, { cancelBubble: false, _stopImmediatePropagationFlag: false, defaultPrevented: false });
    });
    return event;
  });

  define(win.Event.prototype, "isTrusted", false);
  // Libraries look for these names to find out which events exist.
  for (let o = win.HTMLElement.prototype as object; o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const name of Object.getOwnPropertyNames(o)) if (/^on[a-z]+$/.test(name)) define(document, name, null);
  }
  for (const name of ["onbeforeunload", "onhashchange", "onpopstate", "onload", "onerror", "onresize", "onscroll", "onmessage", "onstorage"]) define(win, name, null);
}

const compiled = new WeakMap<object, { code: string; handler: (event: Event) => unknown }>();

/**
 * Calls the handler in the on<type> attribute of an element, or in the property
 * of document and window. linkedom adds those in element properties as listeners.
 */
function callHandler(node: EventTarget, event: Event, run: Run, scripting: boolean): void {
  const name = `on${event.type}`;
  let handler: unknown;
  if ((node as Node).nodeType === 1) {
    const code = (node as Element).getAttribute(name);
    if (code === null || !scripting || Reflect.get(node, name)) return;
    let entry = compiled.get(node);
    if (entry?.code !== code) {
      const created = run(() => new Function("event", `with (this.ownerDocument) with (this) {\n${code}\n}`));
      if (!created) return;
      entry = { code, handler: created as (event: Event) => unknown };
      compiled.set(node, entry);
    }
    handler = entry!.handler;
  } else handler = Reflect.get(node, name);
  if (typeof handler !== "function") return;
  const result: unknown = run(() => handler.call(node, event));
  // The text that a beforeunload handler returns was once shown to the user.
  if (event.type === "beforeunload" ? result != null : result === false) event.preventDefault();
}

const MODIFIERS = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
const UI = { view: null, detail: 0 };
const MOUSE = {
  ...UI, ...MODIFIERS, screenX: 0, screenY: 0, clientX: 0, clientY: 0, pageX: 0, pageY: 0, offsetX: 0, offsetY: 0,
  button: 0, buttons: 0, relatedTarget: null,
};

/** The parent of each event class, and the properties it takes with their defaults. */
const EVENT_CLASSES: Record<string, [parent: string, properties: Record<string, unknown>]> = {
  CustomEvent: ["Event", { detail: null }],
  UIEvent: ["Event", UI],
  MouseEvent: ["UIEvent", MOUSE],
  WheelEvent: ["MouseEvent", { ...MOUSE, deltaX: 0, deltaY: 0, deltaZ: 0, deltaMode: 0 }],
  PointerEvent: ["MouseEvent", { ...MOUSE, pointerId: 0, width: 1, height: 1, pressure: 0, pointerType: "", isPrimary: false }],
  KeyboardEvent: ["UIEvent", { ...UI, ...MODIFIERS, key: "", code: "", location: 0, repeat: false, isComposing: false, charCode: 0, keyCode: 0, which: 0 }],
  FocusEvent: ["UIEvent", { ...UI, relatedTarget: null }],
  InputEvent: ["UIEvent", { ...UI, data: null, inputType: "", isComposing: false, dataTransfer: null }],
  CompositionEvent: ["UIEvent", { ...UI, data: "" }],
  TouchEvent: ["UIEvent", { ...UI, ...MODIFIERS, touches: [], targetTouches: [], changedTouches: [] }],
  SubmitEvent: ["Event", { submitter: null }],
  PopStateEvent: ["Event", { state: null }],
  HashChangeEvent: ["Event", { oldURL: "", newURL: "" }],
  ErrorEvent: ["Event", { message: "", filename: "", lineno: 0, colno: 0, error: null }],
  MessageEvent: ["Event", { data: null, origin: "", lastEventId: "", source: null, ports: [] }],
  StorageEvent: ["Event", { key: null, oldValue: null, newValue: null, url: "", storageArea: null }],
};

export function installEventClasses(win: Win): void {
  const convert = (value: unknown, fallback: unknown) => {
    if (value === undefined) return fallback;
    if (typeof fallback === "boolean") return !!value;
    if (typeof fallback === "number") return Number(value) || 0;
    return typeof fallback === "string" ? String(value) : value;
  };
  // linkedom does not know composed. A proxy keeps its events instances of the class.
  define(win, "Event", new Proxy(win.Event, {
    construct(target, [type, init]: ConstructorParameters<typeof Event>, newTarget) {
      const event = Reflect.construct(target, [type, init ?? {}], newTarget) as Event;
      return Object.defineProperty(event, "composed", { value: !!init?.composed, configurable: true });
    },
  }));
  for (const [name, [parent, properties]] of Object.entries(EVENT_CLASSES)) {
    const Parent = Reflect.get(win, parent) as typeof Event;
    const Class = class extends Parent {
      constructor(type: string, init?: EventInit | null) {
        super(type, init ?? undefined);
        for (const [key, fallback] of Object.entries(properties)) {
          Object.defineProperty(this, key, {
            value: convert(Reflect.get(init ?? {}, key), fallback), configurable: true, enumerable: true, writable: true,
          });
        }
      }
    };
    Object.defineProperty(Class, "name", { value: name });
    if ("ctrlKey" in properties) {
      define(Class.prototype, "getModifierState", function (this: object, key: string) {
        const field = { Control: "ctrlKey", Shift: "shiftKey", Alt: "altKey", Meta: "metaKey" }[key];
        return field !== undefined && Reflect.get(this, field) === true;
      });
    }
    define(win, name, Class);
  }
}
