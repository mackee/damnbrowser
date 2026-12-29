import { expect, test, vi } from "vitest";
import { describe as describeError, report } from "../src/report.js";
import { openPage, tick } from "./page.js";

test("window is the global object, and document belongs to it", () => {
  const { win, document } = openPage();
  for (const name of ["window", "self", "top", "parent", "frames"] as const) expect(win[name]).toBe(win);
  expect(document.defaultView).toBe(win);
  expect(document.createElement("div")).toBeInstanceOf(win.HTMLElement);
  expect(win.HTMLCanvasElement).toBeTypeOf("function");
  expect(new win.Image().localName).toBe("img");
});

test("ready fires the events in order", () => {
  const { win, env, document } = openPage();
  const log: string[] = [];
  expect(document.readyState).toBe("loading");
  document.addEventListener("readystatechange", () => log.push(document.readyState));
  document.addEventListener("DOMContentLoaded", (e) => log.push(`document ${e.bubbles}`));
  win.addEventListener("DOMContentLoaded", () => log.push("window"));
  win.addEventListener("load", () => log.push("load"));
  win.onload = () => log.push("onload");
  env.ready();
  expect(log).toEqual(["interactive", "document true", "window", "complete", "load", "onload"]);
});

test("window events", () => {
  const { win } = openPage();
  const cancel = (e: Event) => e.preventDefault();
  win.addEventListener("x", cancel);
  expect(win.dispatchEvent(new win.Event("x", { cancelable: true }))).toBe(false);
  win.removeEventListener("x", cancel);
  expect(win.dispatchEvent(new win.Event("x", { cancelable: true }))).toBe(true);
});

test("events carry what their constructor was given", () => {
  const { win } = openPage();
  const event = new win.KeyboardEvent("keydown", { key: "a", bubbles: true });
  expect([event.type, event.key, event.bubbles]).toEqual(["keydown", "a", true]);
  expect(new win.MouseEvent("click")).toBeInstanceOf(win.Event);
  expect(new win.PopStateEvent("popstate", { state: 1 }).state).toBe(1);
});

test("cookies and storage", () => {
  const { win, document } = openPage();
  document.cookie = "a=1; path=/";
  document.cookie = "b=2";
  expect(document.cookie).toBe("a=1; b=2");
  win.localStorage.setItem("k", "v");
  expect(win.sessionStorage.getItem("k")).toBeNull();
});

test("html returns the changed document", () => {
  const { env, document } = openPage("<p>a</p>");
  document.querySelector("p")!.textContent = "b";
  expect(env.html()).toBe("<html><head></head><body><p>b</p></body></html>");
});

test("callbacks for frames and idle time", async () => {
  const { win } = openPage();
  const [frame, idle, never] = [vi.fn(), vi.fn(), vi.fn()];
  win.requestAnimationFrame(frame);
  win.requestIdleCallback(idle);
  win.cancelAnimationFrame(win.requestAnimationFrame(never));
  win.cancelIdleCallback(win.requestIdleCallback(never));
  await tick(40);
  expect(frame).toHaveBeenCalledExactlyOnceWith(expect.any(Number));
  const [deadline] = idle.mock.calls[0]!;
  expect([deadline.didTimeout, deadline.timeRemaining() > 0]).toEqual([false, true]);
  expect(never).not.toHaveBeenCalled();
});

test("what frameworks ask of window", () => {
  const { win, document } = openPage(`<p style="color: red"></p>`);
  expect(win.navigator).toMatchObject({ userAgent: "test-agent", onLine: true, cookieEnabled: true });
  expect(win.navigator.languages).toContain(win.navigator.language);
  expect(win.navigator.sendBeacon("/")).toBe(true);
  expect([win.innerWidth, win.innerHeight]).toEqual([win.screen.width, win.screen.height]);
  expect([win.devicePixelRatio, win.scrollY, win.name, win.isSecureContext, win.origin]).toEqual([1, 0, "", true, "https://example.com"]);
  expect(win.scrollTo(0, 0)).toBeNull();
  const query = win.matchMedia("(min-width: 1px)");
  expect([query.media, query.matches]).toEqual(["(min-width: 1px)", false]);
  query.addEventListener("change", () => {});
  query.addListener(() => {});
  const style = win.getComputedStyle(document.querySelector("p")!);
  expect([style.color, style.getPropertyValue("color"), style.width, style.getPropertyValue("width")]).toEqual(["red", "red", "", ""]);
  expect(win.CSS.escape("a.b:c")).toBe("a\\.b\\:c");
  expect(win.CSS.supports("color", "red")).toBe(false);
  expect(win.getSelection()).toMatchObject({ rangeCount: 0 });
  expect(String(win.getSelection())).toBe("");
  expect([document.hidden, document.visibilityState, document.hasFocus()]).toEqual([false, "visible", true]);
});

test("report returns the result or logs the error with its message", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(report(() => 1)).toBe(1);
  expect(report(() => { throw "text"; })).toBeUndefined();
  expect(error.mock.calls).toEqual([["page error:", "text"]]);
  error.mockRestore();
  const e = new TypeError("message");
  expect(describeError(e)).toBe(e.stack);
  e.stack = "f@file:1";
  expect(describeError(e)).toBe("TypeError: message\nf@file:1");
  delete e.stack;
  expect(describeError(e)).toBe("TypeError: message\n");
});

test("nodes are instances of the classes on window", () => {
  const { win, document } = openPage();
  const classes = win as unknown as Record<string, new () => unknown>;
  const elements = {
    HTMLAnchorElement: "a", HTMLButtonElement: "button", HTMLCanvasElement: "canvas",
    HTMLImageElement: "img", HTMLInputElement: "input", HTMLLinkElement: "link",
    HTMLOptionElement: "option", HTMLScriptElement: "script", HTMLSelectElement: "select", HTMLStyleElement: "style",
    HTMLTemplateElement: "template", HTMLTextAreaElement: "textarea", HTMLElement: "main", Element: "p", Node: "p",
  };
  for (const [name, tag] of Object.entries(elements)) expect(document.createElement(tag), name).toBeInstanceOf(classes[name]);
  const nodes = {
    Text: document.createTextNode(""), CharacterData: document.createTextNode(""), Comment: document.createComment(""),
    DocumentFragment: document.createDocumentFragment(), Attr: document.createAttribute("a"),
    SVGElement: document.createElementNS("http://www.w3.org/2000/svg", "svg"), CustomEvent: new win.CustomEvent("x"),
  };
  for (const [name, node] of Object.entries(nodes)) expect(node, name).toBeInstanceOf(classes[name]);
});

test("code that only checks for a class finds it", () => {
  const { win } = openPage();
  const names = [
    "Document", "ShadowRoot", "NodeList", "NodeFilter", "MutationObserver", "InputEvent", "XMLSerializer", "Range", "DocumentType",
    "HTMLDivElement", "HTMLMediaElement", "HTMLVideoElement", "HTMLSlotElement", "HTMLFormElement", "HTMLIFrameElement", "HTMLUnknownElement", "Storage",
    "UIEvent", "FocusEvent", "PointerEvent", "TouchEvent", "HashChangeEvent", "ErrorEvent", "MessageEvent", "StorageEvent",
  ];
  expect(names.filter((name) => Reflect.get(win, name) === undefined)).toEqual([]);
});

test("methods without effect exist", () => {
  const { win } = openPage();
  const names = ["scrollTo", "scrollBy", "scroll", "focus", "blur", "alert", "print", "open", "close", "postMessage"];
  expect(names.map((name) => (Reflect.get(win, name) as () => unknown)())).toEqual(names.map(() => null));
  expect(win.document.execCommand("copy")).toBe(false);
  expect(win.screen).toMatchObject({ width: 1280, height: 720, orientation: { type: "landscape-primary" } });
});
