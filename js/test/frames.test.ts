import { expect, test, vi } from "vitest";
import type { FrameHost, FrameInfo } from "../src/page.js";
import { deserialize, serialize } from "../src/message.js";
import { openPage, tick } from "./page.js";

/** A page whose windows are 1, the outermost, and those of its iframes from 10. In an iframe it is 3 inside of 2. */
function open(html = "", { inner = false, ...changes }: Partial<FrameInfo> & { inner?: boolean } = {}) {
  let last = 9;
  const frames = {
    show: vi.fn<FrameHost["show"]>((id) => id || ++last), remove: vi.fn<FrameHost["remove"]>(), post: vi.fn<FrameHost["post"]>(),
    parent: vi.fn<FrameHost["parent"]>((id) => (id === 2 ? 1 : id)), closed: vi.fn<FrameHost["closed"]>(() => false),
  };
  const place = inner ? { id: 3, parent: 2, top: 1, name: "box" } : { id: 1, top: 1, name: "" };
  const frame: FrameInfo = { ...place, origin: "https://example.com", opaque: false, scripting: true, forms: true, ...changes };
  const navigate = vi.fn(() => true);
  const page = openPage(html, { frames, carried: { frame }, navigate });
  const messages: MessageEvent[] = [];
  page.win.addEventListener("message", (event) => messages.push(event));
  const shown = () => frames.show.mock.calls.map(([id, { url, srcdoc }]) => [id, srcdoc ?? url]);
  return { ...page, navigate, frames, messages, shown };
}
const thrown = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as Error).name;
  }
  return undefined;
};
const first = (document: Document) => document.querySelector("iframe")!;

test("iframes of the HTML are loaded", () => {
  const { frames, shown } = open(`<iframe name=n sandbox="allow-scripts" src="a?b"></iframe><iframe src=" https://other.com/ "></iframe><iframe></iframe>
<iframe src="about:blank"></iframe><iframe src="data:text/html,x"></iframe><iframe src=x srcdoc=""></iframe><iframe src="http://["></iframe>`);
  expect(frames.show).toHaveBeenNthCalledWith(1, 0, {
    name: "n", sandbox: "allow-scripts", url: "https://example.com/dir/a?b", srcdoc: null, from: "https://example.com/dir/page?q=1", base: "https://example.com/dir/page?q=1",
  });
  expect(shown().slice(1)).toEqual([[0, "https://other.com/"], [0, ""], [0, ""], [0, ""], [0, ""], [0, ""]]);
  expect(frames.show.mock.calls[2]![1]).toMatchObject({ name: "", sandbox: null });
});

test("iframes are loaded once they are in the document", () => {
  const { document, shown } = open("<div id=a></div>");
  const box = document.createElement("div");
  box.innerHTML = "<iframe src=/1></iframe>";
  expect(shown()).toEqual([]);
  document.body.append(box);
  document.querySelector("#a")!.innerHTML = "<p><iframe src=/2></iframe></p>";
  expect(shown()).toEqual([[0, "https://example.com/1"], [0, "https://example.com/2"]]);
});

test("changes of the attributes", () => {
  const { document, shown, frames } = open("<iframe></iframe>");
  const frame = first(document);
  frames.show.mockClear();
  frame.src = "/1";
  frame.setAttribute("SRC", "/1");
  frame.setAttribute("title", "x");
  frame.removeAttribute("src");
  frame.removeAttribute("srcdoc");
  expect(shown()).toEqual([[10, "https://example.com/1"], [10, "https://example.com/1"]]);
  frame.srcdoc = "<p>";
  frame.src = "/2";
  frame.removeAttribute("srcdoc");
  expect(shown().slice(2)).toEqual([[10, "<p>"], [10, "https://example.com/2"]]);
  expect(frame.src).toBe("https://example.com/2");
  const loose = document.createElement("iframe");
  expect(loose.src).toBe("");
  loose.src = "http://[";
  loose.sandbox = "allow-forms" as unknown as DOMTokenList & string;
  expect([loose.src, loose.getAttribute("sandbox"), String(loose.sandbox), String(frame.sandbox)]).toEqual(["http://[", "allow-forms", "allow-forms", ""]);
  expect(shown()).toHaveLength(4);
});

test("windows of iframes", () => {
  const { win, document, frames, navigate } = open("<iframe></iframe><iframe></iframe>");
  const frame = first(document);
  const inner = frame.contentWindow!;
  expect(frame.contentWindow).toBe(inner);
  expect(document.querySelectorAll("iframe")[1]!.contentWindow === inner).toBe(false);
  expect(frame.contentDocument).toBe(null);
  expect([inner.self, inner.window, inner.frames].every((w) => w === inner)).toBe(true);
  expect([inner.length, inner.opener, inner.closed, inner.focus(), inner.blur(), inner.close()]).toEqual([0, null, false, undefined, undefined, undefined]);
  frames.parent.mockReturnValueOnce(1);
  expect(inner.parent).toBe(win);
  expect(inner.top).toBe(win);
  expect(win.length).toBe(2);
  expect(Object.prototype.toString.call(inner)).toBe("[object Object]");

  const any = inner as unknown as Record<string, unknown>;
  for (const access of [() => inner.document, () => { any.x = 1; }, () => delete any.x, () => Object.defineProperty(any, "x", {}), () => inner.location.href, () => { inner.location.hash = "x"; }]) {
    expect(thrown(access)).toBe("SecurityError");
  }
  inner.location.href = "/1";
  any.location = "2";
  inner.location.replace("https://other.com/");
  expect(navigate.mock.calls.map(([request]: unknown[]) => request)).toMatchObject([
    { url: "https://example.com/1", window: 10, replace: false }, { url: "https://example.com/dir/2", window: 10 }, { url: "https://other.com/", window: 10, replace: true },
  ]);
  expect(thrown(() => { inner.location.href = "http://["; })).toBe("SyntaxError");

  frame.remove();
  expect(frame.contentWindow).toBe(null);
  expect(win.length).toBe(1);
  expect(frames.remove.mock.calls).toEqual([[10]]);
  (win as unknown as Record<string, unknown>).length = 7;
  expect(win.length).toBe(7);
});

test("the window in an iframe", () => {
  const { win, frames } = open("", { inner: true });
  expect([win.parent === win, win.top === win, win.parent === win.top, win.name, win.frameElement]).toEqual([false, false, false, "box", null]);
  expect(win.parent.parent).toBe(win.top);
  expect(win.top!.parent).toBe(win.top);
  frames.parent.mockReturnValueOnce(0);
  expect(win.parent.parent).toBe(win.parent);
});

test("the load event and the search for an iframe", () => {
  const { document, env, frames } = open("<p></p><iframe></iframe>");
  const load = vi.fn();
  first(document).addEventListener("load", load);
  env.frames.loaded(10);
  env.frames.loaded(11);
  expect(load).toHaveBeenCalledTimes(1);
  expect(["iframe", "p", "b"].map((s) => env.frames.find(s))).toEqual(["10", "it is a p, not an iframe", "no element matches"]);
  frames.show.mockReturnValueOnce(0);
  document.body.prepend(document.createElement("iframe"));
  expect(env.frames.find("iframe")).toBe("the iframe has no window");
});

test("messages to other windows", () => {
  const { win, document, frames } = open("<iframe></iframe>");
  const post = first(document).contentWindow!.postMessage as (...args: unknown[]) => void;
  const buffer = new ArrayBuffer(2);
  post({ a: 1 }, "*");
  post(1, "https://Other.com:443/path");
  post(2, "/");
  post(3);
  post(4, { targetOrigin: "*" });
  post(5, {});
  post(buffer, "*", [buffer]);
  expect(frames.post.mock.calls.map(([id, text, origin]) => [id, deserialize(text), origin])).toEqual([
    [10, { a: 1 }, "*"], [10, 1, "https://other.com"], [10, 2, "https://example.com"], [10, 3, "https://example.com"], [10, 4, "*"], [10, 5, "https://example.com"],
    [10, new ArrayBuffer(2), "*"],
  ]);
  expect(buffer.byteLength).toBe(0);
  expect(thrown(() => post(1, "nonsense"))).toBe("SyntaxError");
  expect(thrown(() => post(1, "*", [{}]))).toBe("DataCloneError");
  expect(thrown(() => post(() => 1, "*"))).toBe("DataCloneError");
  expect(thrown(() => post())).toBe("TypeError");
  expect(win.document).toBe(document);
});

test("messages from other windows", () => {
  const { win, document, env, messages } = open("<iframe></iframe>");
  win.onmessage = vi.fn();
  env.frames.receive(serialize(win, { a: [1] }), "https://other.com", 10);
  expect(messages[0]).toMatchObject({ data: { a: [1] }, origin: "https://other.com" });
  expect(messages[0]!.source).toBe(first(document).contentWindow);
  expect(win.onmessage).toHaveBeenCalledTimes(1);
});

test("messages to the own window", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  for (const page of [open(), { ...openPage(), messages: [] as MessageEvent[] }]) {
    const { win, messages } = page;
    if (messages.length === 0) win.addEventListener("message", (event) => { if (!messages.includes(event)) messages.push(event); });
    const sent = { a: 1 };
    win.postMessage(sent, "*");
    sent.a = 2;
    win.postMessage("b");
    win.postMessage("c", "https://example.com/x");
    win.postMessage("lost", "https://other.com");
    expect(messages).toEqual([]);
    await tick(5);
    expect(messages.map(({ data }) => data)).toEqual([{ a: 1 }, "b", "c"]);
    expect(messages[0]!.origin).toBe("https://example.com");
    expect(messages[0]!.source).toBe(win);
  }
  expect(warn).toHaveBeenCalledTimes(2);
  warn.mockRestore();
});

test("a document with an origin of its own", async () => {
  const { win, document, frames, messages } = open("", { inner: true, opaque: true, origin: "null" });
  expect(win.origin).toBe("null");
  for (const access of [() => win.localStorage, () => win.sessionStorage, () => document.cookie, () => { document.cookie = "a=1"; }]) expect(thrown(access)).toBe("SecurityError");
  win.parent.postMessage(1, "/");
  expect(frames.post).not.toHaveBeenCalled();
  win.parent.postMessage(1, "*");
  expect(frames.post).toHaveBeenCalledTimes(1);
  win.postMessage(2, "/");
  await tick(5);
  expect(messages[0]).toMatchObject({ data: 2, origin: "null" });
});

test("the base URL of HTML in an attribute", () => {
  const { document } = open("<a href=x></a><base href=y/>", { inner: true, base: "https://example.com/other/" });
  expect([document.baseURI, document.querySelector("a")!.href]).toEqual(["https://example.com/other/y/", "https://example.com/other/y/x"]);
});

test("targets of links and forms", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const html = `<a href=/a></a><form action=/f method=post><button></button></form>`;
  const go = (page: ReturnType<typeof open>, target: string) => {
    page.navigate.mockClear();
    for (const selector of ["a", "form"]) page.document.querySelector(selector)!.setAttribute("target", target);
    for (const selector of ["a", "button"]) page.document.querySelector<HTMLElement>(selector)!.click();
    return page.navigate.mock.calls.map(([request]: unknown[]) => (request as { url: string; target?: string }).target);
  };
  const outer = open(html);
  for (const own of ["", "_self", "_top", "_parent"]) expect(go(outer, own)).toEqual([undefined, undefined]);
  expect(go(outer, "box")).toEqual(["box", "box"]);
  expect(go(outer, "_blank")).toEqual([]);
  expect(warn).toHaveBeenCalledTimes(2);
  outer.navigate.mockReturnValue(false);
  go(outer, "unknown");
  expect(warn).toHaveBeenCalledTimes(4);
  const inner = open(html, { inner: true });
  expect(go(inner, "_self")).toEqual([undefined, undefined]);
  expect(go(inner, "_TOP")).toEqual(["_TOP", "_TOP"]);
  const closed = open(html, { inner: true, forms: false });
  expect(go(closed, "_top")).toEqual(["_top"]);
  warn.mockRestore();
});

test("handlers and javascript: links do not run without scripts", () => {
  for (const scripting of [true, false]) {
    const { document } = open(`<p onclick="this.title = 1"></p><a href="javascript:void (marks[0] = 'ran')"></a>`, { inner: true, scripting });
    (globalThis as unknown as { marks: unknown[] }).marks.length = 0;
    for (const selector of ["p", "a"]) document.querySelector<HTMLElement>(selector)!.click();
    expect([document.querySelector("p")!.title, (globalThis as unknown as { marks: unknown[] }).marks[0]]).toEqual(scripting ? ["1", "ran"] : ["", undefined]);
  }
});

test("without support for iframes nothing happens", () => {
  const { win, document, env } = openPage("<iframe src=/x></iframe>");
  document.body.append(document.createElement("iframe"));
  env.frames.sweep();
  expect(first(document).contentWindow).toBe(undefined);
  expect([win.parent, win.top]).toEqual([win, win]);
});

test("the two stages of loading", () => {
  const { win, document, env } = open();
  const events: string[] = [];
  document.addEventListener("DOMContentLoaded", () => events.push(document.readyState));
  win.addEventListener("load", () => events.push(`load ${document.readyState}`));
  env.ready("interactive");
  expect(events).toEqual(["interactive"]);
  env.ready("complete");
  expect(events).toEqual(["interactive", "load complete"]);
});

test("what is not loaded is reported", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { shown, win } = open(`<iframe src="about:blank#x"></iframe><iframe src="data:text/html,secret"></iframe><iframe src="ftp://x/https://y"></iframe>
<iframe src="data:text/html,x" srcdoc="y"></iframe><iframe src="http://plain.example/"></iframe>`);
  expect(shown().map(([, what]) => what)).toEqual(["", "", "", "y", "http://plain.example/"]);
  expect(warn.mock.calls).toEqual(["data:", "ftp://x/https://y"].map((url) => [`the iframe ${url} was not loaded: only http and https URLs are`]));
  warn.mockClear();
  win.postMessage(1, "https://other.com");
  expect(warn.mock.calls).toEqual([["message lost: the window is from https://example.com, not from https://other.com"]]);
  warn.mockRestore();
});

test("errors say what is wrong", async () => {
  const { win, document } = open("<iframe></iframe>");
  const inner = first(document).contentWindow!;
  expect(() => inner.document).toThrow(/^document of another window is not accessible: .*use postMessage/);
  expect(() => inner.location.host).toThrow(/^location.host of/);
  expect(() => { inner.location.host = "x"; }).toThrow(/^location.host of/);
  expect(() => { inner.location.href = "http://["; }).toThrow("invalid URL http://[");
  expect(() => win.postMessage(1, "x y")).toThrow("invalid target origin x y");
  expect(() => win.postMessage(1, "*", [{} as Transferable])).toThrow("only an ArrayBuffer can be transferred");
  expect(() => (win.postMessage as () => void)()).toThrow("1 argument required");
  // Promises look for then.
  expect(await Promise.resolve(inner) === inner).toBe(true);
});

test("an iframe that is removed and comes back gets a new window", () => {
  const { document, env, shown, frames } = open("<iframe></iframe>");
  const frame = first(document);
  frame.remove();
  env.frames.sweep();
  env.frames.sweep();
  expect(frames.remove).toHaveBeenCalledTimes(1);
  env.frames.loaded(10);
  document.body.append(frame);
  expect(shown()).toEqual([[0, ""], [0, ""]]);
});

test("null as the target origin is not one", () => {
  const { win } = open();
  expect(thrown(() => win.postMessage(1, null as unknown as string))).toBe("SyntaxError");
});
