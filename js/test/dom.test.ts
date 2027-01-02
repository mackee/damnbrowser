import * as fc from "fast-check";
import { expect, test, vi } from "vitest";
import { isCustomElementName } from "../src/dom.js";
import { openPage, tick } from "./page.js";

const token = fc.constantFrom("a", "b", "c", "d-e", "ü");

test("classList keeps an ordered set of tokens, also after core-js patched it", async () => {
  const operation = fc.oneof(
    fc.record({ op: fc.constantFrom("add" as const, "remove" as const), tokens: fc.array(token, { maxLength: 3 }) }),
    fc.record({ op: fc.constant("toggle" as const), tokens: fc.tuple(token) }),
    fc.record({ op: fc.constantFrom("className" as const, "attribute" as const), tokens: fc.array(token, { maxLength: 4 }) }),
  );
  await fc.assert(fc.property(fc.array(operation), fc.boolean(), (operations, patched) => {
    const { document } = openPage();
    const element = document.createElement("div");
    if (patched) {
      const proto = Object.getPrototypeOf(element.classList);
      Object.defineProperty(proto, Symbol.iterator, { value: Array.prototype.values, configurable: true });
    }
    let model = new Set<string>();
    for (const { op, tokens } of operations) {
      if (op === "add") { element.classList.add(...tokens); for (const t of tokens) model.add(t); }
      if (op === "remove") { element.classList.remove(...tokens); for (const t of tokens) model.delete(t); }
      if (op === "toggle") { element.classList.toggle(tokens[0]!); if (!model.delete(tokens[0]!)) model.add(tokens[0]!); }
      if (op === "className") { element.className = tokens.join(" "); model = new Set(tokens); }
      if (op === "attribute") { element.setAttribute("class", tokens.join("  ")); model = new Set(tokens); }
      const want = [...model];
      expect([...element.classList]).toEqual(want);
      expect(element.className).toBe(want.join(" "));
      expect(element.classList).toHaveLength(want.length);
      expect(want.map((_, i) => element.classList.item(i))).toEqual(want);
      expect(element.classList.item(want.length)).toBeNull();
      if (want.length > 0) expect(element.outerHTML).toBe(`<div class="${want.join(" ")}"></div>`);
    }
  }));
}, 20_000);

test("a select shows the first option with the assigned value", async () => {
  const values = fc.array(fc.constantFrom<string[]>("a", "b", "c", "1"), { minLength: 1, maxLength: 5 });
  await fc.assert(fc.property(values, fc.constantFrom("a", "b", "c", 1), (options, value) => {
    const { document } = openPage(`<select>${options.map((o) => `<option value="${o}">x</option>`).join("")}</select>`);
    const select = document.querySelector("select")!;
    select.value = value as string;
    const selected = [...document.querySelectorAll("option")].map((o) => o.selected);
    expect(selected.indexOf(true)).toBe(options.indexOf(String(value)));
    expect(selected.filter(Boolean).length).toBe(options.includes(String(value)) ? 1 : 0);
  }));
});

test("select and option values without attributes", () => {
  const { document } = openPage("<select><option> one </option><option value=2>two</option></select><select></select>");
  const [select, empty] = [...document.querySelectorAll("select")];
  expect([select!.value, empty!.value]).toEqual([" one ".trim(), ""]);
  select!.value = "2";
  expect(select!.value).toBe("2");
  document.querySelector("option")!.value = "1";
  expect(document.querySelector("option")!.getAttribute("value")).toBe("1");
});

test("innerText can be assigned", () => {
  const { document } = openPage("<p></p>");
  document.querySelector("p")!.innerText = "<b>";
  expect(document.querySelector("p")!.outerHTML).toBe("<p>&lt;b&gt;</p>");
});

test("insertAdjacent* accept any case", () => {
  const { document } = openPage("<p>x</p>");
  const p = document.querySelector("p")!;
  p.insertAdjacentHTML("beforeBegin" as InsertPosition, "<i></i>");
  p.insertAdjacentText("AFTERBEGIN" as InsertPosition, "t");
  expect(p.insertAdjacentElement("afterEnd" as InsertPosition, document.createElement("b"))!.localName).toBe("b");
  expect(document.body.innerHTML).toBe("<i></i><p>tx</p><b></b>");
});

test("an observed element counts as visible, once", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const { win, document } = openPage("<p></p><i></i>");
  const callback = vi.fn();
  const observer = new win.IntersectionObserver(callback);
  const [p, i] = [document.querySelector("p")!, document.querySelector("i")!];
  observer.observe(p);
  observer.observe(p);
  observer.observe(i);
  observer.unobserve(i);
  expect(callback).not.toHaveBeenCalled();
  await tick();
  expect(callback).toHaveBeenCalledOnce();
  const [[entry], self] = callback.mock.calls[0]!;
  expect(entry).toMatchObject({ target: p, isIntersecting: true, intersectionRatio: 1 });
  expect(self).toBe(observer);
  observer.observe(i);
  observer.disconnect();
  new win.IntersectionObserver(() => { throw new Error("boom"); }).observe(p);
  await tick();
  expect(callback).toHaveBeenCalledOnce();
  expect(error).toHaveBeenCalledOnce();
  expect(observer.takeRecords()).toEqual([]);
  error.mockRestore();
});

test("geometry is zero and layout methods exist", async () => {
  const { win, document } = openPage("<p></p>");
  const p = document.querySelector("p")!;
  const zero = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  expect(p.getBoundingClientRect()).toMatchObject(zero);
  expect(p.getBoundingClientRect().toJSON()).toEqual(zero);
  expect(new win.DOMRect()).toMatchObject(zero);
  expect(p.getClientRects()).toHaveLength(0);
  p.scrollIntoView();
  p.scrollTo();
  p.focus();
  p.blur();
  const animation = p.animate(null);
  await animation.finished;
  animation.play();
  animation.pause();
  animation.cancel();
  animation.addEventListener("finish", () => {});
  const resize = new win.ResizeObserver(() => {});
  resize.observe(p);
  resize.unobserve(p);
  resize.disconnect();
});

test("custom element names", async () => {
  const letter = fc.constantFrom(..."abz09._-é𠀀(");
  await fc.assert(fc.property(fc.string({ unit: letter }), fc.string({ unit: letter }), (a, b) => {
    expect(isCustomElementName(`x${a}-${b}`)).toBe(true);
    expect(isCustomElementName(`x${a}${b}`)).toBe(`${a}${b}`.includes("-"));
  }));
  const bad = fc.constantFrom(..."\0\t\n\f\r />ABZ");
  await fc.assert(fc.property(fc.string({ unit: letter }), bad, fc.string({ unit: letter }), (a, c, b) => {
    expect(isCustomElementName(`x-${a}${c}${b}`)).toBe(false);
  }));
  for (const name of ["", "-", "-a", "1-a", "A-b", "é-a", "annotation-xml", "color-profile", "font-face", "font-face-src", "font-face-uri", "font-face-format", "font-face-name", "missing-glyph"]) {
    expect([name, isCustomElementName(name)]).toEqual([name, false]);
  }
  for (const name of ["annotation-xml-custom", "x-font-face", "font-face-other"]) expect(isCustomElementName(name)).toBe(true);
});

test("customElements.define refuses what browsers refuse", () => {
  const { win, document } = openPage("<x-a></x-a>");
  class A extends win.HTMLElement { connectedCallback() { this.textContent = "up"; } }
  const define = (name: string, constructor: unknown) => () => win.customElements.define(name, constructor as CustomElementConstructor);
  expect(define("x-a", {})).toThrow(TypeError);
  expect(define("a", A)).toThrow(expect.objectContaining({ name: "SyntaxError" }));
  define("x-a", A)();
  expect(document.querySelector("x-a")!.textContent).toBe("up");
  expect(define("x-a", class extends win.HTMLElement {})).toThrow(expect.objectContaining({ name: "NotSupportedError" }));
  expect(define("x-b", A)).toThrow(expect.objectContaining({ name: "NotSupportedError" }));
});

test("only cancelable events can be canceled", () => {
  const { win } = openPage();
  for (const cancelable of [true, false]) {
    const event = new win.Event("x", { cancelable });
    expect([event.defaultPrevented, event.currentTarget]).toEqual([false, null]);
    event.preventDefault();
    expect(event.defaultPrevented).toBe(cancelable);
  }
});

test("getElementsByName compares the exact name", () => {
  const { document } = openPage(`<p name="a"></p><p name='a"'></p><p name="ab"></p><p id="a"></p>`);
  expect(document.getElementsByName("a")).toHaveLength(1);
  expect(document.getElementsByName('a"')[0]).toBe(document.querySelectorAll("p")[1]);
});

test("a long class list survives core-js", () => {
  const { document } = openPage();
  const element = document.createElement("div");
  Object.defineProperty(Object.getPrototypeOf(element.classList), Symbol.iterator, { value: Array.prototype.values, configurable: true });
  const names = Array.from({ length: 100 }, (_, i) => `c${i}`).join(" ");
  element.className = names;
  expect(element.className).toBe(names);
});

test("innerText reads the text", () => {
  const { document } = openPage("<p>a<b>b</b></p>");
  expect(document.querySelector("p")!.innerText).toBe("ab");
});

test("methods that linkedom has are kept", () => {
  const { win, document } = openPage("<button></button>");
  const button = document.querySelector("button")!;
  const focus = vi.fn();
  button.addEventListener("focus", focus);
  button.focus();
  expect(win.Element.prototype.getClientRects.call(button)).toEqual([]);
  expect(focus.mock.calls.length).toBeLessThanOrEqual(1);
});

test("style properties have a priority", () => {
  const { document } = openPage('<p style="color: red !important; margin: 0"></p>');
  const { style } = document.querySelector("p")!;
  const read = (name: string) => [style.getPropertyValue(name), style.getPropertyPriority(name)];
  expect(read("color")).toEqual(["red", "important"]);
  expect(read("margin")).toEqual(["0", ""]);
  expect(read("width")).toEqual(["", ""]);
  style.setProperty("width", " 1px ", "important");
  expect(read("width")).toEqual(["1px", "important"]);
  style.setProperty("width", "2px", "IMPORTANT");
  expect(read("width")).toEqual(["2px", "important"]);
  style.setProperty("width", "3px", "urgent");
  expect(read("width")).toEqual(["2px", "important"]);
  style.setProperty("width", "4px");
  expect(read("width")).toEqual(["4px", ""]);
  expect(style.removeProperty("color")).toBe("red");
  expect(style.removeProperty("color")).toBe("");
  style.setProperty("margin", "");
  expect(style.cssText).toBe("width:4px");
  style.setProperty("width", null);
  expect(style.length).toBe(0);
});

test("IntersectionObserver reports after pending promise callbacks", async () => {
  const { win, document } = openPage();
  const log: string[] = [];
  new win.IntersectionObserver(() => log.push("observer")).observe(document.body);
  void Promise.resolve().then(() => {}).then(() => log.push("promise"));
  await tick(5);
  expect(log).toEqual(["promise", "observer"]);
});

test("documents apart from the page", () => {
  const { document } = openPage("<p>page</p>");
  const { implementation } = document;
  const plain = implementation.createHTMLDocument();
  // jQuery decides with this whether it can parse HTML in such a document.
  plain.body.innerHTML = "<form></form><form></form>";
  expect(plain.documentElement.outerHTML).toBe("<html><head></head><body><form></form><form></form></body></html>");
  expect(implementation.createHTMLDocument("a<b").querySelector("title")!.textContent).toBe("a<b");
  expect(implementation.createHTMLDocument("").querySelectorAll("title").length).toBe(1);
  expect(document.body.innerHTML).toBe("<p>page</p>");
  expect(implementation.hasFeature()).toBe(true);
});

test("createElement ignores the case of ASCII letters", () => {
  const { document } = openPage();
  expect(["DIV", "X-Ä", "é"].map((name) => document.createElement(name).localName)).toEqual(["div", "x-Ä", "é"]);
  expect(document.createElementNS("urn:x", "Ab").localName).toBe("Ab");
  expect(document.createElement("Ab").localName).toBe("ab");
});

test("nodes that have a constructor", () => {
  const { win, document } = openPage();
  const { Text, Comment, DocumentFragment } = win as unknown as typeof globalThis;
  const made = [new Text(), new Text("a"), new Text(1 as unknown as string), new Comment(), new Comment("b")];
  expect(made.map((node) => [node.nodeType, node.data])).toEqual([[3, ""], [3, "a"], [3, "1"], [8, ""], [8, "b"]]);

  const fragment = new DocumentFragment();
  fragment.append(new Text("x"), document.createElement("b"));
  expect(fragment.ownerDocument).toBe(document);
  document.body.replaceChildren(fragment);
  expect(document.body.innerHTML).toBe("x<b></b>");

  class Special extends Text {}
  const special = new Special("s");
  expect(special).toBeInstanceOf(Special);
  expect(special.data).toBe("s");
  expect(document.createTextNode("")).toBeInstanceOf(Text);
  expect(new Text().constructor).toBe(Text);
  expect(() => (Text as unknown as () => void)()).toThrow(TypeError);
});

test("DOMParser gets the HTML with the tags that it leaves out", () => {
  const parse = vi.fn((html: string) => `<html><head></head><body>${html}</body></html>`);
  const { win } = openPage("", { parse });
  const parser = new win.DOMParser();
  expect(parser.parseFromString("<p>a\0</p>", "text/html").body.innerHTML).toBe("<p>a\ufffd</p>");
  expect(parser.parseFromString(1 as unknown as string, "text/html").body.textContent).toBe("1");
  expect(parser.parseFromString("<a></a>", "text/xml").documentElement.localName).toBe("a");
  expect(parse.mock.calls).toEqual([["<p>a\ufffd</p>"], ["1"]]);
});

test("the positions of nodes follow their order", () => {
  const { win, document } = openPage("<p>a<b>b</b></p><div><i></i></div>");
  // linkedom keeps the doctype out of the tree.
  const inOrder = (node: Node): Node[] => [node, ...[...node.childNodes].filter((child) => child.nodeType !== 10).flatMap(inOrder)];
  const nodes = inOrder(document);
  expect(nodes.map((node) => node.nodeName).join(" ")).toBe("#document HTML HEAD BODY P #text B #text DIV I");
  const contains = (a: Node, b: Node | null): boolean => b !== null && (b.parentNode === a || contains(a, b.parentNode));
  for (const [i, a] of nodes.entries()) {
    for (const [j, b] of nodes.entries()) {
      const want = i === j ? 0 : i < j ? 4 + (contains(a, b) ? 16 : 0) : 2 + (contains(b, a) ? 8 : 0);
      expect(a.compareDocumentPosition(b), `${i} ${j}`).toBe(want);
    }
  }
  const list = document.querySelector("div")!;
  list.innerHTML = "<i></i>".repeat(7);
  for (const [i, a] of [...list.children].entries()) {
    for (const [j, b] of [...list.children].entries()) if (i !== j) expect(a.compareDocumentPosition(b), `${i} ${j}`).toBe(i < j ? 4 : 2);
  }
  const apart = document.createElement("p");
  const positions = [apart.compareDocumentPosition(document.body), document.body.compareDocumentPosition(apart)];
  expect(positions.toSorted()).toEqual([35, 37]);
  expect(apart.compareDocumentPosition(document.body)).toBe(positions[0]);
  const { Node } = win as unknown as { Node: typeof globalThis.Node };
  expect([Node.DOCUMENT_POSITION_DISCONNECTED, Node.DOCUMENT_POSITION_PRECEDING, Node.DOCUMENT_POSITION_FOLLOWING, Node.DOCUMENT_POSITION_CONTAINS,
    Node.DOCUMENT_POSITION_CONTAINED_BY, apart.DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC]).toEqual([1, 2, 4, 8, 16, 32]);
});

test("adoptNode moves a node with its content between documents", () => {
  const { document } = openPage();
  const other = document.implementation.createHTMLDocument();
  other.body.innerHTML = "<p><b>b</b></p>";
  const p = other.querySelector("p")!;
  expect(document.adoptNode(p)).toBe(p);
  expect(other.body.innerHTML).toBe("");
  expect(p.parentNode).toBe(null);
  // Not toBe, which would print the documents.
  const owned = (by: Document) => [p, p.firstChild!, p.firstChild!.firstChild!].map((node) => node.ownerDocument === by);
  expect(owned(document)).toEqual([true, true, true]);
  other.adoptNode(p);
  expect(owned(other)).toEqual([true, true, true]);
  expect(() => document.adoptNode(other)).toThrow(expect.objectContaining({ name: "NotSupportedError" }));
});
