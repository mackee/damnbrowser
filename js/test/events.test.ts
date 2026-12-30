import * as fc from "fast-check";
import { expect, test, vi } from "vitest";
import { openPage } from "./page.js";

const IDS = ["a", "b", "c"];
const NEST = '<div id="a"><div id="b"><div id="c"></div></div></div>';

test("events go down to the target and up again", async () => {
  await fc.assert(fc.property(fc.constantFrom(...IDS), fc.boolean(), fc.option(fc.tuple(fc.constantFrom("window", ...IDS), fc.boolean())), (at, bubbles, stop) => {
    const { win, document } = openPage(NEST);
    const log: string[] = [];
    for (const name of ["window", ...IDS]) {
      const node = name === "window" ? win : document.getElementById(name)!;
      for (const capture of [false, true]) {
        node.addEventListener("x", (e) => {
          log.push(`${name} ${capture}`);
          expect([e.target, e.currentTarget]).toEqual([document.getElementById(at), node]);
          expect(e.eventPhase).toBe(name === at ? 2 : capture ? 1 : 3);
          if (stop?.[0] === name && stop[1] === capture) e.stopPropagation();
        }, capture);
      }
    }
    const path = ["window", ...IDS.slice(0, IDS.indexOf(at) + 1)];
    let want = path.map((name) => `${name} true`);
    want.push(...path.toReversed().filter((name) => bubbles || name === at).map((name) => `${name} false`));
    if (stop && want.includes(stop.join(" "))) want = want.slice(0, want.indexOf(stop.join(" ")) + 1);
    const event = new win.Event("x", { bubbles });
    document.getElementById(at)!.dispatchEvent(event);
    expect(log).toEqual(want);
    expect([event.currentTarget, event.eventPhase, event.composedPath()]).toEqual([null, 0, []]);
  }));
});

test("stopImmediatePropagation stops everything, and the event can be sent again", () => {
  const { win, document } = openPage(NEST);
  const node = document.getElementById("c")!;
  const later = vi.fn();
  const stop = (e: Event) => e.stopImmediatePropagation();
  node.addEventListener("x", stop);
  node.addEventListener("x", later);
  node.setAttribute("onx", "marks.push('attribute')");
  document.addEventListener("x", later);
  const event = new win.Event("x", { bubbles: true });
  node.dispatchEvent(event);
  expect(later).not.toHaveBeenCalled();
  node.removeEventListener("x", stop);
  node.removeAttribute("onx");
  node.dispatchEvent(event);
  expect(later).toHaveBeenCalledTimes(2);
});

test("an event cannot be sent while it is under way", () => {
  const { win, document } = openPage();
  let name = "";
  document.addEventListener("x", (e) => { try { document.dispatchEvent(e); } catch (error) { name = (error as Error).name; } });
  document.dispatchEvent(new win.Event("x"));
  expect(name).toBe("InvalidStateError");
});

test("only composed events leave a shadow tree, and then the host is the target", () => {
  const { win, document } = openPage("<p id=host></p>");
  const host = document.getElementById("host")!;
  const inner = document.createElement("i");
  host.attachShadow({ mode: "open" }).append(inner);
  const targets: unknown[] = [];
  document.addEventListener("x", (e) => targets.push(e.target, e.composedPath().includes(inner)));
  host.addEventListener("x", (e) => targets.push(e.eventPhase));
  inner.dispatchEvent(new win.Event("x", { bubbles: true }));
  expect(targets).toEqual([]);
  inner.dispatchEvent(new win.Event("x", { bubbles: true, composed: true }));
  expect(targets).toEqual([2, host, true]);
});

test("the load event of an element does not reach window", () => {
  const { win, document } = openPage("<img>");
  const [onDocument, onWindow] = [vi.fn(), vi.fn()];
  document.addEventListener("load", onDocument, true);
  win.addEventListener("load", onWindow, true);
  document.querySelector("img")!.dispatchEvent(new win.Event("load"));
  expect([onDocument.mock.calls.length, onWindow.mock.calls.length]).toEqual([1, 0]);
});

test("handlers in attributes and properties", () => {
  const { win, document } = openPage(`<p title=t onx="marks.push(title, event.type); return false"></p>`);
  const marks = (globalThis as unknown as { marks: unknown[] }).marks;
  marks.length = 0;
  const node = document.querySelector("p")!;
  const send = (type: string) => node.dispatchEvent(new win.Event(type, { bubbles: true, cancelable: true }));
  expect(send("x")).toBe(false);
  expect(marks).toEqual(["t", "x"]);
  node.setAttribute("onx", "marks.push(this === event.target)");
  expect(send("x")).toBe(true);
  expect(marks.at(-1)).toBe(true);
  node.setAttribute("onclick", "marks.push('attribute')");
  node.onclick = () => false;
  expect(send("click")).toBe(false);
  expect(marks.at(-1)).toBe(true);
  document.onkeydown = () => false;
  expect(send("keydown")).toBe(false);
  expect("oninput" in document && "onhashchange" in win).toBe(true);
});

test("errors in handlers reach window and do not stop the others", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { win, document } = openPage(`<p onx="}" onclick="throw 1"></p>`);
  const node = document.querySelector("p")!;
  const errors: unknown[] = [];
  const failed = new Error("boom");
  win.addEventListener("error", (e) => { errors.push(e.error, e.message); throw new Error("again"); });
  node.addEventListener("y", () => { throw failed; });
  const after = vi.fn();
  document.addEventListener("y", after);
  node.dispatchEvent(new win.Event("y", { bubbles: true }));
  expect(errors).toEqual([failed, "boom"]);
  expect(after).toHaveBeenCalledOnce();
  errors.length = 0;
  node.dispatchEvent(new win.Event("click"));
  node.dispatchEvent(new win.Event("x"));
  expect(errors[0]).toBe(1);
  expect(errors[1]).toBe("1");
  expect(errors[2]).toBeInstanceOf(SyntaxError);
  log.mockRestore();
});

test("initEvent resets an event that is not under way", () => {
  const { document } = openPage();
  const event = document.createEvent("Event");
  event.stopImmediatePropagation();
  event.initEvent("x", true, true);
  const listener = vi.fn((e: Event) => e.initEvent("y", false, false));
  document.addEventListener("x", listener);
  document.dispatchEvent(event);
  expect(listener).toHaveBeenCalledOnce();
  expect([event.type, event.bubbles]).toEqual(["x", true]);
});

test("event classes have defaults and convert what they are given", () => {
  const { win } = openPage();
  const mouse = new win.MouseEvent("click");
  expect([mouse.button, mouse.ctrlKey, mouse.relatedTarget, mouse.view, mouse.bubbles, mouse.isTrusted]).toEqual([0, false, null, null, false, false]);
  const key = new win.KeyboardEvent("keydown", { key: 1, shiftKey: 1, keyCode: "13", location: "x" } as unknown as KeyboardEventInit);
  expect([key.key, key.shiftKey, key.keyCode, key.location]).toEqual(["1", true, 13, 0]);
  expect([key.getModifierState("Shift"), key.getModifierState("Alt"), key.getModifierState("Other")]).toEqual([true, false, false]);
  expect(new win.PointerEvent("x")).toBeInstanceOf(win.MouseEvent);
  expect(new win.InputEvent("x", { data: "a" }).data).toBe("a");
  expect(win.WheelEvent.name).toBe("WheelEvent");
  expect(new win.UIEvent("x", null as unknown as UIEventInit).detail).toBe(0);
});

test("the defaults of all event classes", () => {
  const { win } = openPage();
  const base = new Set(Object.keys(new win.Event("x")));
  const defaults = (name: string) => {
    const Class = Reflect.get(win, name) as typeof Event;
    const event = new Class("x");
    return Object.fromEntries(Object.keys(event).filter((key) => !base.has(key)).map((key) => [key, Reflect.get(event, key)]));
  };
  const modifiers = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
  const ui = { view: null, detail: 0 };
  expect(defaults("KeyboardEvent")).toEqual({ ...ui, ...modifiers, key: "", code: "", location: 0, repeat: false, isComposing: false, charCode: 0, keyCode: 0, which: 0 });
  expect(defaults("PointerEvent")).toMatchObject({ ...modifiers, pointerId: 0, width: 1, height: 1, pressure: 0, pointerType: "", isPrimary: false });
  expect(defaults("WheelEvent")).toMatchObject({ clientX: 0, deltaX: 0, deltaY: 0, deltaZ: 0, deltaMode: 0 });
  expect(defaults("InputEvent")).toEqual({ ...ui, data: null, inputType: "", isComposing: false, dataTransfer: null });
  expect(defaults("CompositionEvent")).toEqual({ ...ui, data: "" });
  expect(defaults("TouchEvent")).toEqual({ ...ui, ...modifiers, touches: [], targetTouches: [], changedTouches: [] });
  expect(defaults("CustomEvent")).toEqual({ detail: null });
  expect(defaults("SubmitEvent")).toEqual({ submitter: null });
  expect(defaults("PopStateEvent")).toEqual({ state: null });
  expect(defaults("HashChangeEvent")).toEqual({ oldURL: "", newURL: "" });
  expect(defaults("ErrorEvent")).toEqual({ message: "", filename: "", lineno: 0, colno: 0, error: null });
  expect(defaults("MessageEvent")).toEqual({ data: null, origin: "", lastEventId: "", source: null, ports: [] });
  expect(defaults("StorageEvent")).toEqual({ key: null, oldValue: null, newValue: null, url: "", storageArea: null });
});

test("modifiers and the names of handlers", () => {
  const { win, document } = openPage();
  for (const [key, field] of [["Control", "ctrlKey"], ["Shift", "shiftKey"], ["Alt", "altKey"], ["Meta", "metaKey"]] as const) {
    expect(new win.MouseEvent("x", { [field]: true }).getModifierState(key)).toBe(true);
  }
  expect("getModifierState" in new win.FocusEvent("x")).toBe(false);
  for (const name of ["onhashchange", "onpopstate", "onload", "onerror", "onresize", "onscroll", "onmessage", "onstorage"]) expect(Reflect.get(win, name)).toBeNull();
  expect(document.onclick).toBeNull();
});

test("window learns of errors through an event that can be canceled", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { win, document } = openPage();
  const seen: boolean[] = [];
  win.addEventListener("error", (e) => seen.push(e.cancelable));
  document.addEventListener("x", () => { throw 1; });
  document.dispatchEvent(new win.Event("x"));
  document.dispatchEvent(new win.Event("x"));
  expect(seen).toEqual([true, true]);
  log.mockRestore();
});

test("an event keeps its cancellation until initEvent", () => {
  const { document } = openPage();
  const event = document.createEvent("Event");
  event.initEvent("x", false, true);
  document.addEventListener("x", (e) => e.preventDefault(), { once: true });
  expect([document.dispatchEvent(event), document.dispatchEvent(event)]).toEqual([false, false]);
  event.initEvent("x", false, true);
  expect([event.defaultPrevented, document.dispatchEvent(event)]).toEqual([false, true]);
});

test("a click that does not bubble leaves the ancestors alone", () => {
  const { win, document } = openPage("<a href='#x'><b></b></a>");
  document.querySelector("b")!.dispatchEvent(new win.MouseEvent("click"));
  expect(win.location.hash).toBe("");
  document.querySelector("a")!.dispatchEvent(new win.MouseEvent("click"));
  expect(win.location.hash).toBe("#x");
});
