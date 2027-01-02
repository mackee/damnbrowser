import * as fc from "fast-check";
import { describe, expect, test, vi } from "vitest";
import type { LayoutHost } from "../src/layout.js";
import { openPage } from "./page.js";

const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/** A layout in which the attribute data-box has the box of an element: x y width height. */
function open(html: string, options: Partial<LayoutHost> = {}) {
  let tags: string[] = [];
  const of = (id: number, name: string) => new RegExp(` ${name}="([^"]*)"`).exec(tags[id]!)?.[1];
  const host = Object.assign({
    width: 800, height: 600,
    matches: (media: string) => media === "(min-width: 700px)",
    arrange: vi.fn((source: string, _base: string) => { tags = source.match(/<[a-z][^>]* data-damnbrowser-id="\d+">/g)!; }),
    box: vi.fn((id: number) => {
      const [x, y, width, height] = (of(id, "data-box") ?? "0 0 0 0").split(" ").map(Number) as [number, number, number, number];
      return [x, y, width, height, x + 1, y + 1, width, height, 2, 3, width - 4, height - 6, width + 50.6, height + 60, of(id, "hidden") === undefined && width > 0 ? 1 : 0].join(" ");
    }),
    style: vi.fn((id: number, property: string) => new RegExp(`(?:^|;)${property}:([^;]*)`).exec(of(id, "style") ?? "")?.[1] ?? (property === "position" ? "static" : "")),
    at: () => -1,
  }, options);
  return { ...openPage(html, { layout: host }), host, tags: () => tags };
}

test("elements have a size", () => {
  const { document, host } = open('<p data-box="10 20 300.5 40">text</p><i></i>');
  const p = document.querySelector("p")!;
  const rect = { x: 10, y: 20, left: 10, top: 20, width: 300.5, height: 40, right: 310.5, bottom: 60 };
  expect(p.getBoundingClientRect()).toMatchObject(rect);
  expect(JSON.parse(JSON.stringify(p.getBoundingClientRect()))).toEqual(rect);
  expect(p.getClientRects()).toHaveLength(1);
  expect(document.querySelector("i")!.getClientRects()).toHaveLength(0);
  expect([p.offsetLeft, p.offsetTop, p.offsetWidth, p.offsetHeight]).toEqual([11, 21, 301, 40]);
  expect([p.clientLeft, p.clientTop, p.clientWidth, p.clientHeight]).toEqual([2, 3, 297, 34]);
  expect([p.scrollWidth, p.scrollHeight, p.scrollTop, p.scrollLeft]).toEqual([351, 100, 0, 0]);
  p.scrollTop = 5;
  expect(p.scrollTop).toBe(0);
  expect(host.arrange).toHaveBeenCalledTimes(1);
  expect(host.arrange.mock.calls[0]![1]).toBe("https://example.com/dir/page?q=1");
  expect(host.box).toHaveBeenCalledTimes(2);
  const { documentElement } = document;
  expect([documentElement.clientWidth, documentElement.clientHeight, documentElement.scrollWidth, documentElement.scrollHeight]).toEqual([800, 600, 800, 600]);
});

test("the window has the size of the layout", () => {
  const { win } = open("");
  expect([win.innerWidth, win.innerHeight, win.screen.width]).toEqual([800, 600, 800]);
  expect(win.matchMedia("(min-width: 700px)").matches).toBe(true);
  expect(win.matchMedia("print").matches).toBe(false);
});

test("elements that are not in the document have no size", () => {
  const { win, document } = open("");
  const div = document.createElement("div");
  div.setAttribute("data-box", "1 2 3 4");
  expect(div.getBoundingClientRect()).toMatchObject({ x: 0, width: 0 });
  expect(win.getComputedStyle(div).display).toBe("");
  document.body.append(div);
  expect(div.getBoundingClientRect()).toMatchObject({ x: 1, width: 3 });
  div.remove();
  expect(div.getBoundingClientRect()).toMatchObject({ x: 0, width: 0 });
});

test("getComputedStyle asks the layout", () => {
  const { win, document, host } = open('<p style="z-index:50;animation-name:enter;transition-duration:3s;-webkit-box-orient:x;--Own:y;float:left"></p>');
  const p = document.querySelector("p")!;
  const style = win.getComputedStyle(p);
  expect([style.zIndex, style.getPropertyValue("Z-INDEX"), style.cssFloat, style.getPropertyValue("--Own"), style.webkitBoxOrient, Reflect.get(style, "WebkitBoxOrient")]).toEqual(["50", "50", "left", "y", "x", "x"]);
  expect([style.animationName, style.transitionDuration, style.getPropertyPriority("z-index"), style.length]).toEqual(["none", "0s", "", 0]);
  expect(win.getComputedStyle(p, "::before").zIndex).toBe("");
  p.style.zIndex = "60";
  expect(style.zIndex).toBe("60");
  expect(host.arrange).toHaveBeenCalledTimes(2);
  expect(String(Object.prototype.toString.call(style))).toBe("[object Object]");
});

test("offsetParent is the next positioned element", () => {
  const { document } = open('<div id=a style="position:relative"><div><p></p></div><i style="position:fixed"></i><b style="display:none"></b></div><u></u>');
  const parent = (selector: string) => document.querySelector<HTMLElement>(selector)!.offsetParent;
  expect(parent("p")).toBe(document.querySelector("#a"));
  expect(parent("u")).toBe(document.body);
  expect([parent("i"), parent("b")]).toEqual([null, null]);
  expect(document.createElement("div").offsetParent).toBeNull();
});

test("a change that the layout does not see needs none", () => {
  const { document, host } = open("<p></p>");
  document.body.getBoundingClientRect();
  document.querySelector("p")!.setAttribute("title", "a");
  document.querySelector("p")!.removeAttribute("title");
  document.body.getBoundingClientRect();
  expect(host.arrange).toHaveBeenCalledTimes(1);
});

test("measuring again costs nothing", async () => {
  const { win, document, host, env } = open("<style>a { color: red }</style><p data-box='0 0 1 1'></p>");
  document.querySelector("style")!.sheet!.insertRule("b { color: blue }");
  const numbered = vi.spyOn(Array.prototype, "push");
  const measure = () => {
    const before = numbered.mock.calls.length;
    document.body.getBoundingClientRect();
    return numbered.mock.calls.length - before;
  };
  expect(measure()).toBeGreaterThan(0);
  expect(measure()).toBe(0);
  numbered.mockRestore();
  const callback = vi.fn();
  new win.ResizeObserver(callback).observe(document.querySelector("p")!);
  const timer = vi.spyOn(globalThis, "setTimeout");
  await wait(100);
  expect(timer.mock.calls.filter(([, ms]) => ms === 16)).toHaveLength(0);
  timer.mockRestore();
  expect(callback).toHaveBeenCalledTimes(1);
  expect(host.arrange).toHaveBeenCalledTimes(1);
  expect(env.snapshot()).toContain("blue");
});

test("an element without width or height has a rectangle", () => {
  const { document } = open('<p data-box="0 0 5 0"></p><i data-box="0 0 0 5"></i>');
  expect(document.querySelector("p")!.getClientRects()).toHaveLength(1);
  expect(document.querySelector("i")!.getClientRects()).toHaveLength(1);
});

test("state outside of the DOM counts", () => {
  const { document, tags, host } = open("<input type=checkbox><input id=t><select><option>a<option>b</select><style>a { color: red }</style>");
  document.body.getBoundingClientRect();
  document.querySelector("input")!.checked = true;
  document.body.getBoundingClientRect();
  expect(tags().join()).toContain("checked");
  document.querySelector<HTMLInputElement>("#t")!.value = "typed";
  document.body.getBoundingClientRect();
  expect(tags().join()).toContain("typed");
  const { sheet } = document.querySelector("style")!;
  sheet!.insertRule("b { color: blue }");
  document.body.getBoundingClientRect();
  expect(host.arrange.mock.lastCall![0]).toContain("blue");
  sheet!.deleteRule(0);
  document.body.getBoundingClientRect();
  expect(host.arrange.mock.lastCall![0]).not.toContain("blue");
  sheet!.disabled = true;
  document.body.getBoundingClientRect();
  expect(host.arrange.mock.lastCall![0]).toContain("not all");
});

/** Everything that changes a document has to be noticed before the next measurement. */
test("the layout is that of the current document", () => {
  const change = fc.oneof(
    ...[
      (e: HTMLElement, v: string) => e.setAttribute("title", v),
      (e: HTMLElement) => e.removeAttribute("title"),
      (e: HTMLElement, v: string) => { e.className = v; },
      (e: HTMLElement, v: string) => e.classList.toggle(v),
      (e: HTMLElement, v: string) => { e.id = v; },
      (e: HTMLElement, v: string) => { e.dataset.key = v; },
      (e: HTMLElement, v: string) => { e.style.width = v; },
      (e: HTMLElement, v: string) => e.style.setProperty("height", v),
      (e: HTMLElement) => e.style.removeProperty("width"),
      (e: HTMLElement, v: string) => { e.style.cssText = `top:${v}`; },
      (e: HTMLElement, v: string) => { const a = e.getAttributeNode("title"); if (a) a.value = v; },
      (e: HTMLElement) => { e.hidden = !e.hidden; },
      (e: HTMLElement, v: string) => { e.textContent = v; },
      (e: HTMLElement, v: string) => { e.innerHTML = `<b>${v}</b>${v}`; },
      (e: HTMLElement, v: string) => { if (e.firstChild?.nodeType === 3) e.firstChild.nodeValue = v; },
      (e: HTMLElement, v: string) => { if (e.firstChild?.nodeType === 3) (e.firstChild as Text).appendData(v); },
      (e: HTMLElement, v: string) => e.append(v),
      (e: HTMLElement) => e.prepend(e.ownerDocument.createElement("u")),
      (e: HTMLElement) => e.before(e.ownerDocument.createElement("s")),
      (e: HTMLElement) => e.replaceChildren(),
      (e: HTMLElement, v: string) => e.insertAdjacentHTML("beforeend", `<i>${v}</i>`),
      (e: HTMLElement) => e.firstChild?.remove(),
      (e: HTMLElement) => { if (e.lastChild && e.firstChild !== e.lastChild) e.insertBefore(e.lastChild, e.firstChild); },
      (e: HTMLElement) => e.firstElementChild?.replaceWith("new"),
      (e: HTMLElement) => e.normalize(),
    ].map((apply) => fc.constant(apply)),
  );
  fc.assert(fc.property(fc.array(fc.tuple(change, fc.nat(3), fc.constantFrom("a", "bb", "ccc")), { maxLength: 12 }), (changes) => {
    const { document, env, host } = open("<div><p>one</p><p>two</p></div>");
    const main = document.querySelector("div")!;
    for (const [apply, index, value] of changes) {
      const all = [main, ...main.querySelectorAll<HTMLElement>("*")];
      const target = all[index % all.length]!;
      if (target === main && !main.parentNode) continue;
      apply(target, value);
      document.body.getBoundingClientRect();
      expect(host.arrange.mock.lastCall![0].replace(/ data-damnbrowser-id="\d+"/g, "")).toBe(env.snapshot());
    }
  }), { numRuns: 150 });
});

describe("inspect", () => {
  const inspect = (html: string, selector: string, over?: string) => {
    const page = open(html, { at: (x, y) => { expect([x, y]).toEqual([25, 40]); return over ? page.tags().findIndex((tag) => tag.includes(`id="${over}"`)) : -1; } });
    return JSON.parse(page.env.inspect(page.document.querySelector(selector)!));
  };
  test("tells where an element is", () => {
    expect(inspect('<p data-box="10 20 30 40"></p>', "p")).toEqual({ X: 10, Y: 20, Width: 30, Height: 40, Visible: true, InWindow: true, CoveredBy: "" });
    expect(inspect("<p></p>", "p")).toMatchObject({ Visible: false, InWindow: false, CoveredBy: "" });
    expect(inspect('<p hidden data-box="10 20 30 40"></p>', "p")).toMatchObject({ Visible: false, InWindow: false, CoveredBy: "" });
  });
  test("names what covers it", () => {
    const html = '<div id=around><p data-box="10 20 30 40"><b id=inside></b></p></div><i id=other role=dialog class="c"></i>';
    expect(inspect(html, "p", "other").CoveredBy).toBe('<i id="other" role="dialog" class="c">');
    for (const id of ["around", "inside"]) expect(inspect(html, "p", id).CoveredBy).toBe("");
  });
  test("shortens long attributes of what covers it", () => {
    expect(inspect(`<p data-box="10 20 30 40"></p><i id=other class="${"c".repeat(80)}"></i>`, "p", "other").CoveredBy).toBe(`<i id="other" class="${"c".repeat(60)}">`);
  });
  test("knows the edges of the window", () => {
    const at = (box: string) => {
      const page = open(`<p data-box="${box}"></p>`);
      return JSON.parse(page.env.inspect(page.document.querySelector("p")!)).InWindow;
    };
    expect(["799 0 10 10", "0 599 10 10", "-9 0 10 10", "0 -9 10 10"].map(at)).toEqual([true, true, true, true]);
    expect(["800 0 10 10", "0 600 10 10", "-10 0 10 10", "0 -10 10 10"].map(at)).toEqual([false, false, false, false]);
  });
  test("fails for what the layout lacks", () => {
    const { document, env } = open("<p></p>");
    const inner = document.createElement("i");
    document.querySelector("p")!.attachShadow({ mode: "open" }).append(inner);
    expect(() => env.inspect(inner)).toThrow("shadow");
    expect(openPage("<p></p>").env.inspect(document.body)).toBe("");
  });
});

test("elementFromPoint", () => {
  const { document } = open("<p></p>", { at: (x, y) => (x === 1 && y === 2 ? 3 : -1) });
  expect(document.elementFromPoint(1, 2)).toBe(document.querySelector("p"));
  expect(document.elementFromPoint(2, 2)).toBeNull();
});

test("without a working engine elements have no size", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let broken = true;
  const { document, env } = open('<p data-box="1 1 1 1"></p>', { arrange() { if (broken) throw new Error("broken"); } });
  const p = document.querySelector("p")!;
  expect(p.getBoundingClientRect().width).toBe(0);
  expect(document.elementFromPoint(1, 1)).toBeNull();
  expect(() => env.inspect(p)).toThrow("broken");
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]!.join(" ")).toMatch(/^no layout: .*broken/);
  broken = false;
  p.id = "changed";
  expect(() => env.inspect(p)).not.toThrow("broken");
  warn.mockRestore();
});

test("ResizeObserver reports sizes and their changes", async () => {
  const { win, document } = open('<p data-box="0 0 100 50" style="padding-left:7px;padding-top:5px;padding-right:2px;padding-bottom:1px"></p><i data-box="0 0 1 1"></i>');
  const [p, i] = [document.querySelector("p")!, document.querySelector("i")!];
  const seen: [string, number, number, number][][] = [];
  const rects: unknown[] = [];
  const observer = new win.ResizeObserver((entries) => {
    seen.push(entries.map(({ target, contentRect, borderBoxSize, contentBoxSize }) => {
      const { x, width, height } = contentRect;
      expect(contentBoxSize[0]).toEqual({ inlineSize: width, blockSize: height });
      expect(x).toBe(target === p ? 7 : 0);
      rects.push(JSON.parse(JSON.stringify(contentRect)));
      return [target.localName, width, height, borderBoxSize[0]!.inlineSize];
    }));
  });
  observer.observe(p);
  observer.observe(p);
  observer.observe(i);
  expect(seen).toEqual([]);
  await wait();
  expect(seen).toEqual([[["p", 87, 38, 100], ["i", 0, 0, 1]]]);
  expect(rects[0]).toEqual({ x: 7, y: 5, left: 7, top: 5, width: 87, height: 38, right: 94, bottom: 43 });
  p.title = "no change of size";
  await wait();
  expect(seen).toHaveLength(1);
  p.dataset.box = "0 0 200 50";
  await wait();
  expect(seen[1]).toEqual([["p", 187, 38, 200]]);
  observer.unobserve(p);
  p.dataset.box = "0 0 300 50";
  await wait();
  expect(seen).toHaveLength(2);
  i.dataset.box = "0 0 2 2";
  await wait();
  expect(seen[2]).toEqual([["i", 0, 0, 2]]);
  observer.unobserve(i);
  observer.observe(i);
  await wait();
  expect(seen).toHaveLength(4);
  observer.disconnect();
  i.dataset.box = "0 0 5 5";
  await wait();
  expect(seen).toHaveLength(4);
});

test("IntersectionObserver reports the place", async () => {
  const { win, document } = open('<p data-box="1 2 3 4"></p>');
  const seen = vi.fn<IntersectionObserverCallback>();
  new win.IntersectionObserver(seen).observe(document.querySelector("p")!);
  await wait();
  expect(seen.mock.calls[0]![0][0]).toMatchObject({ isIntersecting: true, boundingClientRect: { x: 1, height: 4 } });
});
