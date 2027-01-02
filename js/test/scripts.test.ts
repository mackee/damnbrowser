import * as fc from "fast-check";
import { beforeEach, expect, test, vi } from "vitest";
import { scriptKind } from "../src/scripts.js";
import { marks, openPage, tick } from "./page.js";

beforeEach(() => void (marks.length = 0));

test.each([
  [null, "classic"], ["", "classic"], ["text/javascript", "classic"], [" Text/JavaScript\n", "classic"],
  ["application/x-javascript", "classic"], ["application/ecmascript", "classic"], ["module", "module"], ["MODULE", "module"],
  ["text/javascript1.5", "classic"], ["text/jscript", "classic"], ["text/livescript", "classic"], ["\ttext/x-ecmascript", "classic"],
  [" ", "data"], ["module ", "data"], ["text/javascript\u00a0", "data"], ["\u000btext/javascript", "data"], ["text/javascript1.6", "data"], ["text/javascript1x5", "data"], ["application/jscript", "data"],
  ["application/json", "data"], ["text/template", "data"], ["importmap", "data"], ["text/javascript2", "data"], ["xtext/javascript", "data"],
])("a script of type %j is %s", (type, kind) => expect(scriptKind(type)).toBe(kind));

test("lists the scripts of the page", () => {
  const { env } = openPage(`<base href="/b/">
    <script>one</script><script src="two.js"></script><script type=module>three</script><script src=four.js defer></script>
    <script src=five.js async></script><script type=module src=six.js></script><script defer>seven</script>
    <script nomodule>no</script><script type=application/json>{}</script><script src="https://["></script>`);
  const rows = env.scripts.map((s) => [s.index, s.module, s.src, s.code, s.late]);
  expect(rows).toEqual([
    [0, false, "", "one", false],
    [1, false, "https://example.com/b/two.js", "", false],
    [2, true, "", "three", false],
    [3, false, "https://example.com/b/four.js", "", true],
    [4, false, "https://example.com/b/five.js", "", true],
    [5, true, "https://example.com/b/six.js", "", false],
    [6, false, "", "seven", false],
    [7, false, "https://[", "", false],
  ]);
});

test("a running script is document.currentScript", () => {
  const { env, document } = openPage("<script id=s></script>");
  (globalThis as Record<string, unknown>).peek = () => marks.push(document.currentScript?.id);
  env.runScript(0, "peek()", "https://example.com/s.js");
  expect(() => env.runScript(0, "peek(); throw new Error('boom')", "x.js")).toThrow("boom");
  env.runScript(5, "peek()", "x.js");
  expect(marks).toEqual(["s", "s", undefined]);
  expect(document.currentScript).toBeNull();
});

test("scripts share declarations unless they hide what is built in", () => {
  const evaluate = vi.fn();
  const { env, document } = openPage("<script></script>", { evaluate });
  const shared = (code: string) => {
    evaluate.mockClear();
    env.runScript(0, code, "https://example.com/s.js");
    return evaluate.mock.calls.length === 1;
  };
  expect(["const a = 1", "let Mapped = 1", "class C {}", "var x = Map", "const { a, b: c } = {}", "0"].map(shared)).toEqual([true, true, true, true, true, true]);
  expect(evaluate).toHaveBeenLastCalledWith("0\n//# sourceURL=https://example.com/s.js");
  expect(["class Map {}", "0;const  Set = 1", "let\nURL", "const { a, Promise } = {}", "const{Map:m}={}"].map(shared)).toEqual([false, false, false, false, false]);
  const inline = document.createElement("script");
  inline.textContent = "const a = 1";
  evaluate.mockClear();
  document.body.append(inline);
  expect(evaluate).not.toHaveBeenCalled();
});

type Insert = (parent: Element, node: Node, reference: Element) => void;
const INSERTIONS: Record<string, Insert> = {
  appendChild: (p, n) => p.appendChild(n),
  insertBefore: (p, n, r) => p.insertBefore(n, r),
  "insertBefore null": (p, n) => p.insertBefore(n, null),
  replaceChild: (p, n, r) => p.replaceChild(n, r),
  append: (p, n) => p.append("text", n),
  prepend: (p, n) => p.prepend(n),
  before: (_, n, r) => r.before(n),
  after: (_, n, r) => r.after(n),
  replaceWith: (_, n, r) => r.replaceWith(n),
  replaceChildren: (p, n) => p.replaceChildren(n),
};

test("a script made by the page runs exactly once, when it is connected", async () => {
  const way = fc.constantFrom(...Object.keys(INSERTIONS));
  const wrap = fc.constantFrom("none", "element", "fragment", "detached");
  await fc.assert(fc.property(way, wrap, fc.array(way, { maxLength: 3 }), (first, wrapping, moves) => {
    marks.length = 0;
    const { document } = openPage("<main><hr></main>");
    const main = document.querySelector("main")!;
    const script = document.createElement("script");
    script.textContent = "marks.push('ran')";
    let node: Node = script;
    if (wrapping !== "none") {
      node = wrapping === "fragment" ? document.createDocumentFragment() : document.createElement("div");
      node.appendChild(script);
    }
    expect(marks).toEqual([]);
    if (wrapping === "detached") return;
    INSERTIONS[first]!(main, node, main.querySelector("hr")!);
    expect(marks).toEqual(["ran"]);
    for (const move of moves) {
      main.innerHTML = "<hr>";
      INSERTIONS[move]!(main, script, main.querySelector("hr")!);
    }
    expect(marks).toEqual(["ran"]);
  }));
});

test("scripts in HTML strings never run", () => {
  const html = "<div><script>marks.push('ran')</script></div>";
  const { document } = openPage("<main><hr></main>");
  const main = document.querySelector("main")!;
  main.innerHTML = html;
  main.insertAdjacentHTML("beforeend", html);
  main.insertAdjacentHTML("afterend", html);
  const detached = document.createElement("div");
  detached.innerHTML = html;
  main.append(detached);
  main.append(main.querySelector("script")!);
  expect(document.querySelectorAll("script")).toHaveLength(4);
  expect(marks).toEqual([]);
});

test("scripts of the page's own HTML are left to the caller", () => {
  const { document } = openPage("<script>marks.push('ran')</script><link rel=stylesheet>");
  document.body.append(document.querySelector("script")!, document.querySelector("link")!);
  expect(marks).toEqual([]);
});

test("a chunk is fetched, run and announced", async () => {
  let resolve!: (code: string) => void;
  const fetchText = vi.fn(() => new Promise<string>((r) => { resolve = r; }));
  const { env, document } = openPage("", { fetchText });
  const script = document.createElement("script");
  script.src = "chunk.js";
  script.onload = () => marks.push("onload");
  script.addEventListener("load", () => marks.push("load"));
  script.onerror = () => marks.push("onerror");
  document.head.append(script);
  expect(fetchText).toHaveBeenCalledExactlyOnceWith("https://example.com/dir/chunk.js");
  expect(env.pending()).toBe(1);
  resolve("marks.push('ran')");
  await tick();
  expect(marks).toEqual(["ran", "onload", "load"]);
  expect(env.pending()).toBe(0);
});

test("a chunk that throws still loads; one that is missing does not", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const insert = async (fetchText: () => string) => {
    marks.length = 0;
    const { document } = openPage("", { fetchText });
    const script = document.createElement("script");
    script.setAttribute("src", "chunk.js");
    script.onload = () => marks.push("load");
    script.onerror = () => marks.push("error");
    document.body.append(script);
    await tick();
    return [...marks];
  };
  expect(await insert(() => "throw new Error('inside')")).toEqual(["load"]);
  expect(error.mock.calls.join()).toContain("inside");
  expect(await insert(() => { throw new Error("not found"); })).toEqual(["error"]);
  expect(error.mock.calls.join()).toContain("not found");
  error.mockRestore();
});

test("module, data and empty scripts", async () => {
  const importModule = vi.fn(async () => undefined);
  const fetchText = vi.fn(() => "");
  const { document } = openPage("", { importModule, fetchText });
  const add = (attributes: Record<string, string>, code = "") => {
    const script = document.createElement("script");
    for (const [k, v] of Object.entries(attributes)) script.setAttribute(k, v);
    script.textContent = code;
    document.body.append(script);
    return script;
  };
  add({ type: "module", src: "/m.js" });
  add({ type: "module" }, "marks.push('module')");
  add({ type: "application/json", src: "/data.js" }, "marks.push('data')");
  const empty = add({});
  empty.textContent = "marks.push('later')";
  document.body.append(empty);
  await tick();
  expect(importModule).toHaveBeenCalledExactlyOnceWith("https://example.com/m.js");
  expect(fetchText).not.toHaveBeenCalled();
  expect(marks).toEqual(["later"]);
});

test("inserted stylesheets and preloads announce themselves", async () => {
  const { document } = openPage();
  for (const rel of ["stylesheet", "alternate Stylesheet", "preload", "modulepreload", "icon", "mystylesheets"]) {
    const link = document.createElement("link");
    link.setAttribute("rel", rel);
    link.addEventListener("load", () => marks.push(rel));
    document.head.append(link);
    document.body.append(link);
  }
  document.head.append(document.createElement("link"));
  expect(marks).toEqual([]);
  await tick();
  expect(marks).toEqual(["stylesheet", "alternate Stylesheet", "preload", "modulepreload"]);
});

test("scripts made after an HTML string was parsed still run", () => {
  const { document } = openPage("<main></main>");
  const main = document.querySelector("main")!;
  main.innerHTML = "<p>text</p>";
  expect(main.innerHTML).toBe("<p>text</p>");
  main.insertAdjacentHTML("beforeend", "<i></i>");
  const script = document.createElement("script");
  script.textContent = "marks.push('ran')";
  main.append(script);
  expect(marks).toEqual(["ran"]);
});

test("an inserted script is current while it runs, and only then", () => {
  const { document } = openPage();
  const script = document.createElement("script");
  script.id = "inserted";
  script.textContent = "marks.push(document.currentScript.id)";
  (globalThis as Record<string, unknown>).document = document;
  document.body.append(script);
  delete (globalThis as Record<string, unknown>).document;
  expect(marks).toEqual(["inserted"]);
  expect(document.currentScript).toBeNull();
});

test("other elements do not load", async () => {
  const { document } = openPage();
  const element = document.createElement("a");
  element.setAttribute("rel", "stylesheet");
  element.addEventListener("load", () => marks.push("load"));
  document.body.append(element, "text");
  await tick();
  expect(marks).toEqual([]);
});

test("scripts of parsers stay inert in other documents and as copies", () => {
  const { win, document } = openPage("<template><script>marks.push('template')</script></template>");
  marks.length = 0;
  const html = "<div><script>marks.push('inert')</script></div>";
  const parsed = () => new win.DOMParser().parseFromString(`<html><head></head><body>${html}</body></html>`, "text/html").querySelector("div")!;
  document.body.append(document.importNode(parsed(), true), parsed().cloneNode(true), document.adoptNode(parsed()), parsed().querySelector("script")!);
  const holder = document.createElement("p");
  holder.innerHTML = html;
  document.body.append(holder.cloneNode(true), holder.querySelector("script")!.cloneNode(true));
  const fragment = document.createDocumentFragment();
  fragment.append(holder.querySelector("script")!);
  document.body.append(fragment.cloneNode(true));
  expect(marks).toEqual([]);
  const own = document.createElement("script");
  own.textContent = "marks.push('own')";
  document.body.append(own.cloneNode(true), document.querySelector("template")!.content.cloneNode(true));
  expect(marks).toEqual(["own", "template"]);
});
