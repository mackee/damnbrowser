import * as fc from "fast-check";
import { expect, test, vi } from "vitest";
import { Listeners } from "../src/listeners.js";

const event = (type: string) => ({ type }) as Event;

test("listeners fire in order of registration, once per listener and phase", async () => {
  const id = fc.integer({ min: 0, max: 2 });
  const type = fc.constantFrom("a", "b");
  const operation = fc.oneof(
    fc.record({ op: fc.constant("add" as const), type, id, capture: fc.boolean(), once: fc.boolean() }),
    fc.record({ op: fc.constant("remove" as const), type, id, capture: fc.boolean() }),
    fc.record({ op: fc.constant("emit" as const), type }),
  );
  await fc.assert(fc.property(fc.array(operation, { size: "+1" }), (operations) => {
    const listeners = new Listeners();
    const calls: number[] = [];
    const functions = [0, 1, 2].map((n) => () => void calls.push(n));
    let model: { type: string; id: number; capture: boolean; once: boolean }[] = [];
    for (const o of operations) {
      if (o.op === "add") {
        listeners.add(o.type, functions[o.id]!, { capture: o.capture, once: o.once });
        if (!model.some((m) => m.type === o.type && m.id === o.id && m.capture === o.capture)) model.push(o);
      } else if (o.op === "remove") {
        listeners.remove(o.type, functions[o.id]!, o.capture);
        model = model.filter((m) => !(m.type === o.type && m.id === o.id && m.capture === o.capture));
      } else {
        calls.length = 0;
        listeners.emit({}, event(o.type));
        expect(calls).toEqual(model.filter((m) => m.type === o.type).map((m) => m.id));
        model = model.filter((m) => m.type !== o.type || !m.once);
      }
    }
  }));
});

test("a throwing listener is reported and does not stop the others", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const listeners = new Listeners();
  const after = vi.fn();
  listeners.add("a", () => { throw new Error("boom"); });
  listeners.add("a", { handleEvent: after });
  const target = { ona: vi.fn(), onb: vi.fn(), onc: "not a function" };
  const a = event("a");
  listeners.emit(target, a);
  listeners.emit(target, event("c"));
  expect(after).toHaveBeenCalledExactlyOnceWith(a);
  expect(target.ona).toHaveBeenCalledExactlyOnceWith(a);
  expect(target.ona.mock.contexts[0]).toBe(target);
  expect(target.onb).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledOnce();
  expect(error.mock.calls[0]!.join()).toContain("boom");
  error.mockRestore();
});

test("listeners see the target as this", () => {
  const listeners = new Listeners();
  const listener = vi.fn();
  const target = {};
  listeners.add("a", listener);
  listeners.emit(target, event("a"));
  expect(listener.mock.contexts[0]).toBe(target);
});

test("changes during an event", () => {
  const listeners = new Listeners();
  const calls: string[] = [];
  const removed = () => void calls.push("removed");
  listeners.add("a", () => {
    calls.push("first");
    listeners.remove("a", removed);
    listeners.add("a", () => void calls.push("added"));
  }, { once: true });
  listeners.add("a", removed);
  listeners.emit({}, event("a"));
  expect(calls).toEqual(["first"]);
  listeners.emit({}, event("a"));
  expect(calls).toEqual(["first", "added"]);
});

test("stopImmediatePropagation skips the rest", () => {
  const listeners = new Listeners();
  const rest = vi.fn();
  listeners.add("a", (e) => Object.assign(e, { _stopImmediatePropagationFlag: true }));
  listeners.add("a", rest);
  listeners.emit({ ona: rest }, event("a"));
  expect(rest).not.toHaveBeenCalled();
});

test("an abort signal removes the listener", () => {
  const listeners = new Listeners();
  const listener = vi.fn();
  const abort = new AbortController();
  listeners.add("a", listener, { signal: abort.signal, capture: true });
  listeners.emit({}, event("a"));
  abort.abort();
  listeners.emit({}, event("a"));
  listeners.add("a", listener, { signal: abort.signal });
  listeners.emit({}, event("a"));
  expect(listener).toHaveBeenCalledOnce();
});

test("a null listener is ignored", () => {
  const listeners = new Listeners();
  listeners.add("a", null);
  listeners.remove("a", null);
  listeners.emit({}, event("a"));
});
