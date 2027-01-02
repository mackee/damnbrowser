import { describe, expect, test, vi } from "vitest";
import { createLocators, isVisible, roleOf, type Step } from "../src/locator.js";
import { openPage } from "./page.js";

function open(html: string) {
  const { document } = openPage(html);
  const locators = createLocators(document);
  const ids = (...chain: Step[]) => locators.find(chain).map((e) => e.id).join(" ");
  const get = (id: string) => document.getElementById(id)!;
  return { document, locators, ids, get };
}
const role = (value: string, name?: string, exact?: boolean): Step => ({ by: "role", value, ...(name !== undefined && { name }), ...(exact && { exact }) });

test.each([
  ["<a id=x href=/>", "link"], ["<a id=x>", ""], ["<area id=x href=/>", "link"],
  ["<img id=x>", "img"], ["<img id=x alt=a>", "img"], ["<img id=x alt=''>", "presentation"],
  ["<input id=x>", "textbox"], ["<input id=x type=EMAIL>", "textbox"], ["<input id=x type=password>", "textbox"], ["<input id=x type=checkbox>", "checkbox"],
  ["<input id=x type=number>", "spinbutton"], ["<input id=x type=hidden>", ""], ["<input id=x list=l>", "combobox"], ["<input id=x type=number list=l>", "spinbutton"],
  ["<select id=x></select>", "combobox"], ["<select id=x multiple></select>", "listbox"], ["<select id=x size=2></select>", "listbox"], ["<select id=x size=1></select>", "combobox"],
  ["<table><tr><th id=x></th></tr></table>", "columnheader"], ["<table><tr><th id=x scope=row></th></tr></table>", "rowheader"],
  ["<header id=x></header>", "banner"], ["<footer id=x></footer>", "contentinfo"], ["<article><header id=x></header></article>", ""],
  ["<form id=x></form>", ""], ["<form id=x aria-label=a></form>", "form"], ["<section id=x aria-labelledby=a></section>", "region"], ["<section id=x></section>", ""],
  ["<h2 id=x></h2>", "heading"], ["<div id=x></div>", ""], ["<div id=x role=' tab  button'></div>", "tab"], ["<button id=x role=menuitem></button>", "menuitem"],
])("the role of %s is %j", (html, want) => {
  expect(roleOf(open(html).get("x"))).toBe(want);
});

test.each([
  ["<p id=x></p>", true], ["<p id=x hidden></p>", false], ["<div hidden><p id=x></p></div>", false],
  ["<p id=x style='color:red; DISPLAY : none'></p>", false], ["<p id=x style='--display:none'></p>", true], ["<p id=x style='display:block'></p>", true],
  ["<p id=x style='visibility:hidden'></p>", false], ["<p id=x style='visibility:collapse'></p>", false],
  ["<div style='visibility:hidden'><p id=x></p></div>", false], ["<div style='visibility:hidden'><p id=x style='visibility:visible'></p></div>", true],
  ["<input id=x type=hidden>", false], ["<input id=x>", true], ["<p id=x type=hidden></p>", true],
  ["<dialog><p id=x></p></dialog>", false], ["<dialog open><p id=x></p></dialog>", true],
  ["<details><p id=x></p></details>", false], ["<details open><p id=x></p></details>", true], ["<details><summary id=x></summary></details>", true], ["<details id=x></details>", true],
  ["<style id=x></style>", false],
])("whether %s is visible: %j", (html, want) => {
  expect(isVisible(open(html).get("x"))).toBe(want);
});

test("a removed element is not visible", () => {
  const { get } = open("<p id=x></p>");
  const element = get("x");
  element.remove();
  expect(isVisible(element)).toBe(false);
});

describe("names", () => {
  test.each([
    ["<button id=x>  Save\n all </button>", "button", "Save all"],
    ["<button id=x>a<div>b</div><b>c</b>d</button>", "button", "a b cd"],
    ["<button id=x aria-label=L title=T>text</button>", "button", "L"],
    ["<i id=a>one</i><i id=b aria-label=two>2</i><button id=x aria-labelledby='a none b' aria-label=L></button>", "button", "one two"],
    ["<button id=x><svg aria-hidden=true>no</svg><img alt=Close><i aria-label=it>no</i><b hidden>no</b></button>", "button", "Closeit"],
    ["<button id=x title=T></button>", "button", "T"],
    ["<input id=x type=submit value=Send>", "button", "Send"],
    ["<label for=x>Mail</label><input id=x placeholder=P>", "textbox", "Mail"],
    ["<label>Mail <input id=x></label>", "textbox", "Mail"],
    ["<input id=x placeholder=P>", "textbox", "P"],
    ["<img id=x alt=A title=T>", "img", "A"],
    ["<fieldset id=x><legend>L</legend>c</fieldset>", "group", "L"],
    ["<table id=x><caption>C</caption></table>", "table", "C"],
    ["<ul><li id=x>c</li></ul>", "listitem", ""],
    ["<div id=x role=dialog>c</div>", "dialog", ""],
  ])("the name of %s", (html, by, name) => {
    const { ids } = open(html);
    expect(ids(role(by, name, true))).toBe("x");
    expect(ids(role(by, `${name}!`, true))).toBe("");
  });

  test("match a part in any case unless they are exact", () => {
    const { ids } = open("<button id=a>Delete</button><button id=b>Delete all</button>");
    expect(ids(role("button"))).toBe("a b");
    expect(ids(role("button", "delete"))).toBe("a b");
    expect(ids(role("button", "Delete", true))).toBe("a");
    expect(ids(role("button", "delete", true))).toBe("");
  });
});

test("a role does not find what is hidden", () => {
  const { ids } = open("<button id=a hidden></button><div aria-hidden=true><button id=b></button></div><div aria-hidden=false><button id=c></button></div>");
  expect(ids(role("button"))).toBe("c");
});

test("text finds the innermost elements", () => {
  const { ids } = open("<div id=a>Hello <b id=b>big</b> world</div><p id=c>HELLO</p><script id=d>hello</script><input id=e type=submit value='Say hello'><input id=f value=hello>");
  expect(ids({ by: "text", value: "hello" })).toBe("a c e");
  expect(ids({ by: "text", value: "big" })).toBe("b");
  expect(ids({ by: "text", value: "hello  big world" })).toBe("a");
  expect(ids({ by: "text", value: "Hello big world", exact: true })).toBe("a");
  expect(ids({ by: "text", value: "Hello", exact: true })).toBe("");
});

test("labels find their controls", () => {
  const { ids } = open(`<label for=a>User name</label><input id=a><label>Mail <span><input id=b></span></label><i id=l>Age</i><input id=c aria-labelledby=l>
    <input id=d aria-label='Mail again'><label for=none>Nothing</label><label>Empty</label><input id=e>`);
  expect(ids({ by: "label", value: "name" })).toBe("a");
  expect(ids({ by: "label", value: "mail" })).toBe("b d");
  expect(ids({ by: "label", value: "Mail", exact: true })).toBe("b");
  expect(ids({ by: "label", value: "age" })).toBe("c");
  expect(ids({ by: "label", value: "nothing" })).toBe("");
  expect(ids({ by: "label", value: "empty" })).toBe("");
});

test("attributes", () => {
  const { ids } = open("<i id=a data-testid=item></i><i id=b data-testid=item-2></i><input id=c placeholder='Your Name'><i id=d title=Help></i><img id=e alt=Logo>");
  expect(ids({ by: "testid", value: "item" })).toBe("a");
  expect(ids({ by: "placeholder", value: "name" })).toBe("c");
  expect(ids({ by: "placeholder", value: "name", exact: true })).toBe("");
  expect(ids({ by: "title", value: "help" })).toBe("d");
  expect(ids({ by: "title", value: "" })).toBe("d");
  expect(ids({ by: "alt", value: "logo" })).toBe("e");
});

test("steps narrow down what is found", () => {
  const { ids } = open("<ul id=u><li id=a>one <b id=x>1</b></li><li id=b>two</li><li id=c>three <b id=y>3</b></li></ul>");
  const items: Step = { by: "css", value: "li" };
  expect(ids(items)).toBe("a b c");
  expect(ids({ by: "css", value: "html li" }, { by: "nth", index: 0 })).toBe("a");
  expect(ids(items, { by: "nth", index: -1 })).toBe("c");
  expect(ids(items, { by: "nth", index: 3 })).toBe("");
  expect(ids(items, { by: "hasText", value: "TWO" })).toBe("b");
  expect(ids(items, { by: "hasText", value: "two", exact: true })).toBe("b");
  expect(ids(items, { by: "has", chain: [{ by: "css", value: "b" }] })).toBe("a c");
  expect(ids(items, { by: "has", chain: [{ by: "text", value: "3" }] })).toBe("c");
  expect(ids(items, { by: "css", value: "b" })).toBe("x y");
  expect(ids({ by: "css", value: "ul, li" }, { by: "css", value: "b" })).toBe("x y");
});

test("open shadow trees are part of the page", () => {
  const { document, ids, get } = open("<div id=host></div>");
  const root = get("host").attachShadow({ mode: "open" });
  root.innerHTML = "<button id=in>Inside</button>";
  expect(document.getElementById("in")).toBeNull();
  expect(ids(role("button", "inside"))).toBe("in");
  expect(ids({ by: "text", value: "inside" })).toBe("in");
  get("host").setAttribute("hidden", "");
  expect(ids(role("button"))).toBe("");
});

test("the text is read anew each time", () => {
  const { ids, get } = open("<p id=a>old</p><label id=l for=i>old</label><input id=i>");
  expect(ids({ by: "text", value: "new" })).toBe("");
  expect(ids({ by: "label", value: "old" })).toBe("i");
  get("a").textContent = "new";
  get("l").setAttribute("for", "a");
  expect(ids({ by: "text", value: "new" })).toBe("a");
  expect(ids({ by: "label", value: "old" })).toBe("a");
});

test("one element is wanted", () => {
  const { locators, get } = open(`<p id=x></p>${"<i></i>".repeat(5)}${"<b></b>".repeat(6)}`);
  expect(locators.one([{ by: "css", value: "p" }])).toBe(get("x"));
  expect(locators.one([{ by: "css", value: "u" }])).toBe("no element matches");
  expect(() => locators.one([{ by: "css", value: "i" }])).toThrow(/^5 elements match:(\n {2}<i><\/i>){5}$/);
  expect(() => locators.one([{ by: "css", value: "b" }])).toThrow(/^6 elements match:(\n {2}<b><\/b>){5}\n {2}\.\.\.$/);
});

test("actions get a visible element", () => {
  const { locators, get } = open("<p id=x></p><p id=y hidden></p>");
  const action = vi.fn((target: () => Element | string) => { const e = target(); return typeof e === "string" ? e : `did ${e.id}`; });
  expect(locators.act([{ by: "css", value: "#x" }], action)).toBe("did x");
  expect(locators.act([{ by: "css", value: "#y" }], action)).toBe("the element is hidden");
  expect(locators.act([{ by: "css", value: "#z" }], action)).toBe("no element matches");
  expect(locators.call([{ by: "css", value: "#y" }], (e) => e === get("y"))).toBe("=true");
  expect(locators.call([{ by: "css", value: "#z" }], () => 1)).toBe("no element matches");
});

describe("expectations", () => {
  const html = `<p id=p>a  b</p><p id=h hidden></p><input id=i value=v><input id=c type=checkbox checked><input id=u type=checkbox>
    <i id=s role=switch aria-checked=true></i><i id=o role=switch aria-checked=false></i><button id=d disabled></button><button id=e></button><i id=ad aria-disabled=true></i>
    <fieldset disabled><legend><input id=fl></legend><p><input id=fi></p></fieldset><select id=sel disabled></select><fieldset><input id=ff></fieldset>`;
  test.each([
    ["p", "visible", ""], ["h", "visible", "the element is hidden"], ["none", "visible", "no element matches"],
    ["p", "hidden", "the element is visible"], ["h", "hidden", ""], ["none", "hidden", ""],
    ["e", "enabled", ""], ["d", "enabled", "the element is disabled"], ["ad", "enabled", "the element is disabled"], ["fi", "enabled", "the element is disabled"],
    ["sel", "enabled", "the element is disabled"], ["fl", "enabled", ""], ["ff", "enabled", ""],
    ["d", "disabled", ""], ["e", "disabled", "the element is enabled"], ["none", "disabled", "no element matches"],
    ["c", "checked", ""], ["u", "checked", "the element is not checked"], ["s", "checked", ""], ["o", "checked", "the element is not checked"], ["p", "checked", "the element cannot be checked"],
    ["i", "checked", "the element cannot be checked"],
    ["u", "unchecked", ""], ["c", "unchecked", "the element is checked"], ["o", "unchecked", ""], ["p", "unchecked", "the element cannot be checked"],
  ])("%s is %s: %j", (id, what, want) => {
    expect(open(html).locators.expect([{ by: "css", value: `#${id}` }], what)).toBe(want);
  });

  test.each([
    ["p", "text", "a b", "", ""], ["p", "text", "a", "", 'the text is "a b"'], ["p", "contained text", "b", "", ""], ["p", "contained text", "B", "", 'the text is "a b"'],
    ["i", "value", "v", "", ""], ["i", "value", "w", "", 'the value is "v"'],
    ["p", "attribute", "p", "id", ""], ["p", "attribute", "q", "id", 'the id is "p"'], ["p", "attribute", "", "title", "the title is null"],
    ["p", "count", "1", "", ""], ["p", "count", "2", "", "the count is 1"], ["none", "count", "0", "", ""],
  ])("%s has the %s %j (%s): %j", (id, what, want, name, answer) => {
    expect(open(html).locators.expect([{ by: "css", value: `#${id}` }], what, want, name)).toBe(answer);
  });

  test("the focus", () => {
    const { locators, get } = open(html);
    const focused = () => locators.expect([{ by: "css", value: "#i" }], "focused");
    expect(focused()).toBe("the element is not focused");
    get("i").focus();
    expect(focused()).toBe("");
  });

  test("mistakes of the test are errors", () => {
    const { locators } = open(html);
    expect(() => locators.expect([{ by: "css", value: "#p" }], "value")).toThrow("a p element has no value");
    expect(() => locators.expect([{ by: "css", value: "#p" }], "nonsense")).toThrow('unknown expectation "nonsense"');
    expect(() => locators.expect([{ by: "css", value: "p" }], "hidden")).toThrow("3 elements match");
  });
});

test("the text of the page is what a user can read", () => {
  const { locators } = open("<h1>Title</h1><p>a<b>b</b></p><p hidden>no</p><script>no</script>");
  expect(locators.text()).toBe("Title ab");
});

test("every element with a role of its own has it", () => {
  const roles = {
    article: "article", button: "button summary", cell: "td", combobox: "select", complementary: "aside", definition: "dd", dialog: "dialog", figure: "figure",
    group: "fieldset optgroup", heading: "h1 h2 h3 h4 h5 h6", list: "ul ol menu", listbox: "datalist", listitem: "li", main: "main", math: "math", meter: "meter",
    navigation: "nav", option: "option", paragraph: "p", progressbar: "progress", row: "tr", rowgroup: "thead tbody tfoot", separator: "hr", status: "output",
    table: "table", term: "dt", textbox: "textarea",
  };
  const { document } = open("");
  for (const [want, tags] of Object.entries(roles)) for (const tag of tags.split(" ")) expect([tag, roleOf(document.createElement(tag))]).toEqual([tag, want]);
  const inputs = { button: "button file image reset submit", checkbox: "checkbox", radio: "radio", searchbox: "search", slider: "range", spinbutton: "number", textbox: "email tel text url" };
  for (const [want, types] of Object.entries(inputs)) {
    for (const type of types.split(" ")) {
      const input = document.createElement("input");
      input.setAttribute("type", type);
      expect([type, roleOf(input)]).toEqual([type, want]);
    }
  }
});

test.each([
  ["display:none", false], [" display:none", false], ["color:red;display:none", false], ["display  :  none", false],
  ["visibility:hidden", false], ["color:red; visibility : hidden", false], ["visibility", true], ["color:red", true],
])("the style %j leaves an element visible: %j", (style, want) => {
  const { get } = open("<p id=x></p>");
  get("x").setAttribute("style", style);
  expect(isVisible(get("x"))).toBe(want);
});

test("a control in a disabled fieldset is only on in the first legend", () => {
  const { locators } = open("<fieldset disabled><legend>a</legend><legend><input id=x></legend></fieldset><div disabled><input id=y></div>");
  expect(locators.expect([{ by: "css", value: "#x" }], "enabled")).toBe("the element is disabled");
  expect(locators.expect([{ by: "css", value: "#y" }], "enabled")).toBe("");
});

test("long elements are cut in messages", () => {
  const { locators } = open(`<p>${"x".repeat(500)}</p><p></p>`);
  expect(() => locators.one([{ by: "css", value: "p" }])).toThrow(/^2 elements match:\n {2}<p>x{117}\n {2}<p><\/p>$/);
});
