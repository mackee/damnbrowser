import * as fc from "fast-check";
import { parseHTML } from "linkedom";
import { describe, expect, test } from "vitest";
import { openPage } from "./page.js";

const BASE = '<base href="https://example.com/dir/page?q=1">';
const page = (body: string, head = BASE) => `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`;

/** The snapshot of a page after a script changed it. */
function snapshot(html: string, change: (document: Document) => void = () => {}): string {
  const { document, env } = openPage(html);
  change(document);
  return env.snapshot();
}

test.each([
  ["text and attributes", `<p title="a &amp; &quot;b&quot;">1 &lt; 2 &amp;&nbsp;3</p>`],
  ["void elements", `<img src="a.png" alt=""><br><input type="submit">`],
  ["names that only begin or end like a special one", `<table><colgroup><col></colgroup></table><link-card media="x">a</link-card><my-template>b</my-template><iframe-x>c</iframe-x><my-link media="y">d</my-link>`],
  ["pre without a newline at the start", `<pre>a\n</pre>`],
  ["attributes named like the state of a control", `<p selected="" checked="" value="v">x</p>`],
  ["SVG", `<svg viewBox="0 0 1 1"><path d="M0 0"></path></svg>`],
  ["styles as they are written", `<style>a>b{color:red;unknown:1}</style>`],
  ["declarative shadow trees", `<div><template shadowrootmode="open"><b>x</b></template></div>`],
])("keeps %s", (_, html) => {
  expect(snapshot(html)).toBe(page(html));
});

test("elements that show nothing stay without content", () => {
  expect(snapshot(`<!-- c --><script type="text/data" id="s">1</script><noscript><p>n</p></noscript><template><p>t</p></template><iframe src="/x">f</iframe>`))
    .toBe(page(`<script></script><noscript></noscript><template></template><iframe src="/x"></iframe>`));
});

test("empties scripts whatever their namespace and case", () => {
  expect(snapshot(`<svg><script>1</script></svg>`, (document) => {
    for (const element of [document.createElement("SCRIPT"), document.createElementNS("http://www.w3.org/1999/xhtml", "SCRIPT"), document.createElementNS("http://www.w3.org/2000/svg", "Script")]) {
      element.setAttribute("src", "data:,1");
      element.append("2");
      document.body.append(element);
    }
  })).toBe(page(`<svg><script></script></svg>${"<script></script>".repeat(3)}`));
});

test("hides the password in an input created in upper case", () => {
  expect(snapshot("", (document) => {
    const input = document.createElement("INPUT") as HTMLInputElement;
    input.type = "password";
    input.value = "abc";
    document.body.append(input);
  })).toBe(page(`<input type="password" value="•••">`));
});

test.each(['open"><img src=x>', "", undefined])("rejects the shadow root mode %j", (mode) => {
  snapshot("<div></div>", (document) => {
    expect(() => document.querySelector("div")!.attachShadow({ mode: mode as ShadowRootMode })).toThrow(TypeError);
  });
});

test("escapes styles in SVG, which parsers read as text", () => {
  expect(snapshot("<svg><style>a > b{}</style></svg>")).toBe(page("<svg><style>a &gt; b{}</style></svg>"));
});

test("a page without a doctype has none in the snapshot", () => {
  expect(snapshot("", (document) => { Object.defineProperty(document, "doctype", { value: null }); })).toMatch(/^<html>/);
});

test("relative URLs resolve as in the page", () => {
  expect(snapshot("", (document) => {
    const base = document.createElement("base");
    base.setAttribute("href", "/assets/");
    document.head.append("x", base);
  })).toBe(page("", 'x<base href="https://example.com/assets/">'));
});

test("a newline at the start survives parsing", () => {
  expect(snapshot("", (document) => {
    const [pre, area] = [document.createElement("pre"), document.createElement("textarea")];
    pre.textContent = "\na";
    area.textContent = "\nb";
    document.body.append(pre, area);
  })).toBe(page("<pre>\n\na</pre><textarea>\n\nb</textarea>"));
});

test("names that a parser would read differently are left out", () => {
  expect(snapshot("", (document) => {
    const odd = document.createElement("a><script");
    odd.append("text");
    document.body.append(odd);
    document.body.setAttribute('x"><script', "1");
  })).toBe(page("text"));
});

describe("styles", () => {
  test("include the rules that scripts changed", () => {
    expect(snapshot("<style>a{color:red}</style>", (document) => {
      const sheet = document.querySelector("style")!.sheet!;
      sheet.insertRule("b{color:blue}", 1);
      (sheet.cssRules[0] as CSSStyleRule).style.color = "lime";
    })).toBe(page("<style>a { color: lime; }\nb { color: blue; }</style>"));
  });

  test("stay as they are if a script only read them", () => {
    const html = "<style>a{color:red}/* c */</style>";
    expect(snapshot(html, (document) => { void document.styleSheets[0]!.cssRules.length; })).toBe(page(html));
  });

  test("cannot end early", () => {
    expect(snapshot("<style></style>", (document) => {
      document.querySelector("style")!.sheet!.insertRule(`a{content:"</style><b>"}`);
    })).toBe(page(`<style>a { content: "<\\/style><b>"; }</style>`));
  });

  test("apply to the media that scripts chose", () => {
    expect(snapshot(`<link rel="stylesheet" href="a.css" media="print"><style></style><style media="print"></style><style type="x" media="y"></style>`, (document) => {
      document.querySelector("link")!.media = "all";
      const [first, second] = document.querySelectorAll("style");
      first!.sheet!.disabled = true;
      second!.sheet!.media.mediaText = "screen";
    })).toBe(page(`<link rel="stylesheet" href="a.css" media="all"><style media="not all"></style><style media="screen"></style><style type="x" media="y"></style>`));
  });
});

describe("forms", () => {
  test("show what is entered", () => {
    expect(snapshot(`<input value="a"><input><input><input type="number"><textarea>c</textarea><input type="hidden" value="h">`, (document) => {
      const inputs = document.querySelectorAll("input");
      inputs[0]!.value = "";
      inputs[1]!.value = `"b"`;
      inputs[3]!.value = "7";
      document.querySelector("textarea")!.value = "<d>";
    })).toBe(page(`<input value=""><input value="&quot;b&quot;"><input><input type="number" value="7"><textarea>\n&lt;d&gt;</textarea><input type="hidden" value="h">`));
  });

  test("hide passwords", () => {
    expect(snapshot(`<input type="password" value="old"><input type="password">`, (document) => {
      document.querySelectorAll("input")[1]!.value = "hunter2";
    })).toBe(page(`<input type="password" value="•••"><input type="password" value="•••••••">`));
  });

  test("show what is checked", () => {
    expect(snapshot(`<input type="checkbox" checked=""><input type="checkbox" value="v"><input type="radio" name="r" checked=""><input type="radio" name="r">`, (document) => {
      const inputs = document.querySelectorAll("input");
      inputs[0]!.checked = false;
      inputs[1]!.checked = true;
      inputs[3]!.checked = true;
    })).toBe(page(`<input type="checkbox"><input type="checkbox" value="v" checked=""><input type="radio" name="r"><input type="radio" name="r" checked="">`));
  });

  test("show what is selected", () => {
    expect(snapshot(`<select><option selected="">a</option><option>b</option></select><select><option>c</option><option>d</option></select><datalist><option selected="">e</option><option>f</option></datalist>`, (document) => {
      document.querySelector("select")!.value = "b";
    })).toBe(page(`<select><option>a</option><option selected="">b</option></select><select><option selected="">c</option><option>d</option></select><datalist><option selected="">e</option><option>f</option></datalist>`));
  });
});

test.each(["open", "closed"] as const)("includes %s shadow trees", (mode) => {
  expect(snapshot("<div>light</div>", (document) => {
    const root = document.querySelector("div")!.attachShadow({ mode });
    root.innerHTML = "<style></style><p><slot></slot></p>";
    root.querySelector("style")!.sheet!.insertRule("p{color:red}");
    root.querySelector("p")!.attachShadow({ mode: "open" }).innerHTML = "<i>x</i>";
  })).toBe(page(`<div><template shadowrootmode="${mode}"><style>p { color: red; }</style><p><template shadowrootmode="open"><i>x</i></template><slot></slot></p></template>light</div>`));
});

test("copes with deep nesting", () => {
  const depth = 20_000;
  expect(snapshot("", (document) => {
    let parent: Element = document.body;
    for (let i = 0; i < depth; i++) {
      const child = document.createElement("b");
      parent.append(child);
      parent = child;
    }
  })).toBe(page("<b>".repeat(depth) + "</b>".repeat(depth)));
}, 30_000);

test("a parser reads the text and attributes back", () => {
  const text = fc.string({ unit: "grapheme" }).map((s) => s.replace(/[\0\r]/g, ""));
  fc.assert(fc.property(text, text, (content, title) => {
    const html = snapshot("<p></p>", (document) => {
      document.querySelector("p")!.textContent = content;
      document.querySelector("p")!.setAttribute("title", title);
    });
    const p = parseHTML(html).document.querySelector("p")!;
    expect([p.textContent, p.getAttribute("title")]).toEqual([content, title]);
  }), { numRuns: 100 });
});

test("one element can be marked", () => {
  const { env, document } = openPage("<p></p><p></p>");
  const marked = document.querySelectorAll("p")[1]!;
  expect(env.snapshot(marked)).toContain('<p></p><p data-damnbrowser-marked=""></p>');
  expect(marked.attributes.length).toBe(0);
  expect(env.snapshot()).not.toContain("marked");
});
