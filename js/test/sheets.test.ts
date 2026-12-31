import * as fc from "fast-check";
import { describe, expect, test } from "vitest";
import { openPage } from "./page.js";

const css = (sheet: CSSStyleSheet | null | undefined) => [...sheet!.cssRules].map((rule) => rule.cssText);

describe("document.styleSheets", () => {
  test("lists styles and style sheet links in document order", () => {
    const { document } = openPage(`
      <link rel="stylesheet" href="/a.css"><style title="t">a{color:red}</style>
      <link rel="preload stylesheet" href="b.css"><link rel="preload" href="c.css"><link rel="stylesheet">
      <link rel="stylesheet" href="d.css" disabled><style type="text/tailwindcss">x</style><style type="TEXT/CSS"></style>`);
    const list = document.styleSheets;
    expect([...list].map(({ href }) => href)).toEqual(["https://example.com/a.css", null, "https://example.com/dir/b.css", null]);
    expect(list).toHaveLength(4);
    expect(list[1]).toBe(document.querySelector("style")!.sheet);
    expect(list.item(0)).toBe(document.querySelector("link")!.sheet);
    expect(list[0]!.ownerNode).toBe(document.querySelector("link"));
    expect([list[0]!.title, list[1]!.title]).toEqual([null, "t"]);
    expect([list[4], list.item(4)]).toEqual([undefined, null]);
    expect([0 in list, 4 in list, "length" in list, "x" in list]).toEqual([true, false, true, false]);
    expect(Object.keys(list)).toEqual(["0", "1", "2", "3"]);
    expect(css(list[0])).toEqual([]);
    expect(document.querySelectorAll("link")[2]!.sheet).toBeNull();
    expect(document.querySelectorAll("style")[1]!.sheet).toBeNull();
  });

  test("only whole numbers are indexes", () => {
    const { document } = openPage("<style></style>".repeat(12));
    const list = document.styleSheets as unknown as Record<string, unknown>;
    expect(list["10"]).toBe(document.querySelectorAll("style")[10]!.sheet);
    expect([list["1x"], list["x1"]]).toEqual([undefined, undefined]);
    expect(Object.getOwnPropertyDescriptor(list, "length")!.enumerable).toBe(false);
  });

  test("the list is live", () => {
    const { document } = openPage();
    const list = document.styleSheets;
    expect(list).toHaveLength(0);
    const link = document.createElement("link");
    Object.assign(link, { rel: "stylesheet", href: "https://cdn.example/x.css" });
    document.head.append(link);
    expect(document.styleSheets).toBe(list);
    expect(list[0]!.href).toBe("https://cdn.example/x.css");
    link.remove();
    expect(list).toHaveLength(0);
  });
});

describe("the sheet of a style element", () => {
  test("rules can be inserted and deleted", () => {
    const { document } = openPage("<style>a{color:red}</style>");
    const sheet = document.querySelector("style")!.sheet!;
    expect(sheet.insertRule("b{color:blue}", 1)).toBe(1);
    expect(sheet.insertRule("i{color:lime}")).toBe(0);
    expect(css(sheet)).toEqual(["i { color: lime; }", "a { color: red; }", "b { color: blue; }"]);
    sheet.deleteRule(1);
    expect(sheet.rules).toHaveLength(2);
    sheet.addRule("u", "color: red");
    sheet.removeRule(0);
    expect(css(sheet)).toEqual(["b { color: blue; }", "u { color: red; }"]);
    expect(() => sheet.insertRule("a{", 9)).toThrow();
  });

  test.each<[string, (style: HTMLStyleElement) => void, string[]]>([
    ["text is appended", (style) => style.append("b{color:blue}"), ["a { color: red; }", "b { color: blue; }"]],
    ["the content is assigned", (style) => { style.textContent = "b{color:blue}"; }, ["b { color: blue; }"]],
    ["the text node changes", (style) => { (style.firstChild as Text).data = "b{color:blue}"; }, ["b { color: blue; }"]],
    ["the same content is assigned", (style) => { style.textContent = "a{color:red}"; }, ["a { color: red; }"]],
  ])("is a new one when %s", (_, change, expected) => {
    const { document } = openPage("<style>a{color:red}</style>");
    const style = document.querySelector("style")!;
    const old = style.sheet!;
    old.insertRule("i{color:lime}");
    expect(style.sheet).toBe(old);
    change(style);
    expect(style.sheet).not.toBe(old);
    expect(css(style.sheet)).toEqual(expected);
  });

  test("is a new one when an empty style is emptied", () => {
    const { document } = openPage("<style></style>");
    const style = document.querySelector("style")!;
    style.sheet!.insertRule("a{color:red}");
    expect(css(style.sheet)).toHaveLength(1);
    style.textContent = "";
    expect(css(style.sheet)).toEqual([]);
  });

  test("media follows the attribute", () => {
    const { document } = openPage(`<link rel="stylesheet" href="a.css" media="print"><style></style>`);
    const link = document.querySelector("link")!;
    const sheet = link.sheet!;
    expect([link.media, sheet.media.mediaText]).toEqual(["print", "print"]);
    link.media = "all";
    expect([link.getAttribute("media"), sheet.media.mediaText]).toEqual(["all", "all"]);
    sheet.media.mediaText = "screen";
    expect(sheet.media.mediaText).toBe("screen");
    const style = document.querySelector("style")!;
    expect([style.media, style.sheet!.media.mediaText]).toEqual(["", ""]);
    (style.sheet as unknown as { media: string }).media = "print";
    expect(style.sheet!.media.mediaText).toBe("print");
  });
});

test("inserting and deleting rules behaves like an array", () => {
  const operation = fc.record({ insert: fc.boolean(), at: fc.nat(6), name: fc.constantFrom("a", "b", "i", "u") });
  fc.assert(fc.property(fc.array(operation), (operations) => {
    const { document } = openPage("<style></style>");
    const { sheet } = document.querySelector("style")!;
    const model: string[] = [];
    for (const { insert, at, name } of operations) {
      if (insert) {
        const index = Math.min(at, model.length);
        sheet!.insertRule(`${name}{color:red}`, index);
        model.splice(index, 0, `${name} { color: red; }`);
      } else if (at < model.length) {
        sheet!.deleteRule(at);
        model.splice(at, 1);
      }
      expect(css(document.styleSheets[0])).toEqual(model);
    }
  }), { numRuns: 50 });
});
