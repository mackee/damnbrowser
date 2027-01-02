import * as fc from "fast-check";
import { expect, test, vi } from "vitest";
import type { Host } from "../src/page.js";
import { openPage, tick } from "./page.js";

/** Opens a page and logs events of these types as "type#id". */
function watch(html: string, ...types: string[]) {
  const page = openPage(html);
  const log: string[] = [];
  for (const type of types) page.document.addEventListener(type, (e) => log.push(`${type}#${(e.target as Element).id}`), true);
  const $ = <T extends Element = HTMLInputElement>(selector: string) => page.document.querySelector<T>(selector)!;
  return { ...page, ...page.env.actions, log, $ };
}

test("a click is a sequence of events", () => {
  const types = ["pointerover", "mouseover", "mouseenter", "pointermove", "mousemove", "pointerdown", "mousedown", "focus", "focusin", "pointerup", "mouseup", "click"];
  const { click, log, document } = watch("<button id=b><i id=i></i></button>", ...types);
  const details: unknown[] = [];
  document.addEventListener("click", (e) => details.push(e.button, e.detail, e.pointerType, e.cancelable));
  expect(click("#i")).toBe("");
  expect(log.filter((entry) => entry !== "mouseenter#")).toEqual([
    "pointerover#i", "mouseover#i", "mouseenter#b", "mouseenter#i", "pointermove#i", "mousemove#i",
    "pointerdown#i", "mousedown#i", "focus#b", "focusin#b", "pointerup#i", "mouseup#i", "click#i",
  ]);
  expect(details).toEqual([0, 1, "mouse", true]);
});

test("the pointer leaves the element it was on", () => {
  const { click, log } = watch("<p id=p><b id=a></b><b id=b></b></p>", "mouseout", "mouseleave", "mouseover", "mouseenter");
  click("#a");
  log.length = 0;
  click("#b");
  expect(log).toEqual(["mouseout#a", "mouseleave#a", "mouseover#b", "mouseenter#b"]);
  log.length = 0;
  click("#b");
  expect(log).toEqual([]);
});

test("mousedown can keep the focus where it is", () => {
  const { click, document, $ } = watch("<input id=i><button id=b></button><p id=p></p>");
  click("#i");
  expect(document.activeElement).toBe($("#i"));
  $("#b").addEventListener("mousedown", (e) => e.preventDefault());
  click("#b");
  expect(document.activeElement).toBe($("#i"));
  click("#p");
  expect(document.activeElement).toBe(document.body);
});

test("without its default action, pointerdown is not followed by mouse events", () => {
  const { click, document, log, $ } = watch("<input id=i><button id=b></button>", "pointerdown", "mousedown", "pointerup", "mouseup", "click");
  click("#i");
  log.length = 0;
  $("#b").addEventListener("pointerdown", (e) => e.preventDefault());
  click("#b");
  expect(log).toEqual(["pointerdown#b", "pointerup#b", "click#b"]);
  expect(document.activeElement).toBe($("#i"));
});

test("a click ends when its first half removes or disables the element", () => {
  const { click, log, $ } = watch("<button id=a></button><button id=b></button>", "click");
  $("#a").addEventListener("pointerdown", () => $("#a").remove());
  $("#b").addEventListener("mouseup", () => { $("#b").disabled = true; });
  expect([click("#a"), click("#b")]).toEqual(["", ""]);
  expect(log).toEqual([]);
});

test("what cannot be done yet", () => {
  const { click, fill, press, select } = watch("<button disabled></button><input readonly><fieldset disabled><legend><p></p></legend><textarea></textarea></fieldset><select><option disabled>a</option></select>");
  expect(click("i")).toBe("no element matches");
  expect(click("button")).toBe("the element is disabled");
  expect(press("textarea", "a")).toBe("the element is disabled");
  expect(fill("input", "a")).toBe("the element is read-only");
  expect(select("select", "a")).toBe('no enabled option is "a"');
});

test("what cannot be done at all", () => {
  const { fill, press, select } = watch("<p></p><input type=checkbox><input type=number><select><option>a</option></select>");
  expect(() => fill("p", "a")).toThrow("a p element cannot be filled");
  expect(() => fill("[type=checkbox]", "a")).toThrow("a checkbox input cannot be filled");
  expect(() => fill("[type=number]", "a")).toThrow('"a" is not a value of a number input');
  expect(() => press("p", "Hyper")).toThrow('unknown key "Hyper"');
  expect(() => press("p", "")).toThrow("unknown key");
  expect(() => select("p", "a")).toThrow("a p element has no options");
  expect(() => select("select")).toThrow("exactly one option");
  expect(() => select("select", "a", "a")).toThrow("exactly one option");
});

test("checkboxes change before click listeners run, which can undo it", () => {
  const { click, log, $ } = watch("<input type=checkbox id=c>", "click", "input", "change");
  const seen: boolean[] = [];
  const cancel = (e: Event) => { seen.push($("#c").checked); e.preventDefault(); };
  click("#c");
  expect([$("#c").checked, log]).toEqual([true, ["click#c", "input#c", "change#c"]]);
  $("#c").addEventListener("click", cancel);
  $("#c").click();
  expect([seen, $("#c").checked, log.length]).toEqual([[false], true, 4]);
});

test("radio buttons report changes only", () => {
  const { click, log, $ } = watch("<input type=radio name=r id=a checked><input type=radio name=r id=b>", "change");
  click("#a");
  click("#b");
  expect(log).toEqual(["change#b"]);
  $("#a").addEventListener("click", (e) => e.preventDefault());
  click("#a");
  expect([$("#a").checked, $("#b").checked]).toEqual([false, true]);
});

test("a label passes the click on", () => {
  const { click, log, document, $ } = watch(
    "<label id=l>x<input type=checkbox id=c></label><label id=m for=t></label><input id=t><label id=n><output id=o></output></label><label id=e></label>", "click");
  click("#l");
  expect([log, $("#c").checked]).toEqual([["click#l", "click#c"], true]);
  click("#c");
  expect($("#c").checked).toBe(false);
  click("#m");
  expect(document.activeElement).toBe($("#t"));
  log.length = 0;
  click("#n");
  click("#o");
  click("#e");
  expect(log).toEqual(["click#n", "click#o", "click#o", "click#o", "click#e"]);
});

test("disabled controls ignore clicks from scripts", () => {
  const { log, win, $ } = watch("<form><button id=b disabled></button></form>", "click", "submit");
  $("#b").click();
  $("#b").dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
  expect(log).toEqual(["click#b"]);
});

test("buttons submit and reset their form", () => {
  const { click, log, document, $ } = watch(
    "<form id=f><input id=i value=a><button id=s><b id=x></b></button><input type=submit id=t><button type=reset id=r></button><button type=button id=n></button></form><button id=o></button>", "submit", "reset");
  document.addEventListener("submit", (e) => e.preventDefault());
  $("#i").value = "b";
  for (const id of ["#x", "#t", "#n", "#o"]) click(id);
  expect([log, $("#i").value]).toEqual([["submit#f", "submit#f"], "b"]);
  click("#r");
  expect([log.at(-1), $("#i").value]).toEqual(["reset#f", "a"]);
});

test("links within the page", async () => {
  const { click, win, $ } = watch("<a href='#x' id=a><b id=b></b></a><a id=none></a>");
  const events: string[] = [];
  for (const type of ["popstate", "hashchange"]) win.addEventListener(type, () => events.push(type));
  click("#b");
  await tick();
  expect([win.location.hash, events]).toEqual(["#x", ["popstate", "hashchange"]]);
  $("#a").setAttribute("href", "#y");
  $("#a").addEventListener("click", (e) => e.preventDefault());
  click("#a");
  click("#none");
  expect(win.location.hash).toBe("#x");
});

test("other links", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { click, win, navigate, $ } = watch("<a></a>");
  const { href } = win.location;
  const marks = (globalThis as unknown as { marks: unknown[] }).marks;
  marks.length = 0;
  const follow = (attributes: Record<string, string>) => {
    for (const name of ["href", "target", "download"]) $("a").removeAttribute(name);
    for (const [name, value] of Object.entries(attributes)) $("a").setAttribute(name, value);
    click("a");
  };
  follow({ href: "JavaScript:marks.push('a%20b')" });
  expect(marks).toEqual(["a b"]);
  follow({ href: "mailto:a@b" });
  follow({ href: "http://[" });
  expect(warn).not.toHaveBeenCalled();
  follow({ href: "/new", target: "_blank" });
  follow({ href: "/new", download: "" });
  expect(warn).toHaveBeenCalledTimes(2);
  expect(win.location.href).toBe(href);
  follow({ href: "/new", target: "_self" });
  expect(win.location.href).toBe(href);
  expect(navigate.mock.calls).toEqual([[{ url: "https://example.com/new", from: href, replace: false }]]);
  expect(warn).toHaveBeenCalledTimes(2);
  warn.mockRestore();
});

test("a summary opens and closes its details", () => {
  const { click, log, $ } = watch("<details id=d><summary id=s></summary></details><summary id=t></summary>", "toggle");
  click("#s");
  expect($("#d").hasAttribute("open")).toBe(true);
  click("#s");
  click("#t");
  expect([$("#d").hasAttribute("open"), log]).toEqual([false, ["toggle#d", "toggle#d"]]);
});

test("filling replaces the text, past accessors of the page", () => {
  const { fill, press, click, log, document, $ } = watch("<input id=i value=old maxlength=5><textarea id=t></textarea>", "beforeinput", "input", "change");
  const assigned = vi.fn();
  Object.defineProperty($("#i"), "value", { configurable: true, set: assigned });
  const data: unknown[] = [];
  document.addEventListener("input", (e) => data.push((e as InputEvent).data, (e as InputEvent).inputType));
  fill("#i", "long text");
  delete ($("#i") as { value?: string }).value;
  expect([$("#i").value, assigned.mock.calls.length, data]).toEqual(["long ", 0, ["long ", "insertText"]]);
  expect(document.activeElement).toBe($("#i"));
  fill("#i", "long ");
  expect(log).toEqual(["beforeinput#i", "input#i"]);
  fill("#t", "a\r\nb");
  expect([$("#t").value, log.slice(2)]).toEqual(["a\nb", ["change#i", "beforeinput#t", "input#t"]]);
  click("#t");
  expect(log.length).toBe(5);
  $("#t").addEventListener("beforeinput", (e) => e.preventDefault());
  press("#t", "x");
  expect($("#t").value).toBe("a\nb");
  fill("#i", "");
  expect($("#i").value).toBe("");
});

test("dates and other picked values change at once", () => {
  const { fill, log, $ } = watch("<input type=date id=d>", "input", "change");
  fill("#d", "2026-01-31");
  expect([$("#d").value, log]).toEqual(["2026-01-31", ["input#d", "change#d"]]);
});

test("editable elements", () => {
  const { fill, press, log, $ } = watch("<p id=p contenteditable>old</p><p id=q contenteditable=false></p>", "input");
  fill("#p", "new");
  press("#p", "!");
  expect([$("#p").textContent, log]).toEqual(["new!", ["input#p", "input#p"]]);
  expect(() => fill("#q", "a")).toThrow("cannot be filled");
});

test("typing the text that is selected moves the caret", () => {
  const { press, fill, log, $ } = watch("<input id=i value=aab maxlength=3>", "input");
  const input = $("#i");
  input.setSelectionRange(1, 2);
  press("#i", "a");
  expect([input.value, input.selectionStart, input.selectionEnd, log.length]).toEqual(["aab", 2, 2, 1]);
  press("#i", "a");
  expect([input.selectionStart, log.length]).toEqual([2, 1]);
  fill("#i", "aab");
  expect(log.length).toBe(1);
});

test("typing edits the text at the caret", async () => {
  const key = fc.oneof(fc.constantFrom("Backspace", "Delete"), fc.constantFrom("a", " ", "é", "1"));
  await fc.assert(fc.property(fc.string({ maxLength: 5 }), fc.nat(5), fc.nat(5), fc.array(key), (text, from, to, keys) => {
    const { press, $ } = watch("<textarea maxlength=6></textarea>");
    const area = $("textarea");
    area.value = text;
    area.setSelectionRange(from, to);
    let [before, selected, after] = [text.slice(0, area.selectionStart!), text.slice(area.selectionStart!, area.selectionEnd!), text.slice(area.selectionEnd!)];
    for (const k of keys) {
      press("textarea", k);
      if (k.length === 1) before += (before + after).length < 6 ? k : "";
      else if (selected === "" && k === "Delete") after = after.slice(1);
      else if (selected === "") before = before.slice(0, -1);
      selected = "";
      expect([area.value, area.selectionStart]).toEqual([before + after, before.length]);
    }
  }));
});

test("keys", () => {
  const { press, document, $ } = watch("<input id=i>");
  const keys: unknown[] = [];
  for (const type of ["keydown", "keypress", "keyup"]) document.addEventListener(type, (e) => { const k = e as KeyboardEvent; keys.push([type, k.key, k.code, k.keyCode, k.charCode]); });
  press("#i", "a");
  press("#i", "ArrowDown");
  press("#i", "7");
  press("#i", "?");
  expect(keys).toEqual([
    ["keydown", "a", "KeyA", 65, 0], ["keypress", "a", "KeyA", 97, 97], ["keyup", "a", "KeyA", 65, 0],
    ["keydown", "ArrowDown", "ArrowDown", 40, 0], ["keyup", "ArrowDown", "ArrowDown", 40, 0],
    ["keydown", "7", "Digit7", 55, 0], ["keypress", "7", "Digit7", 55, 55], ["keyup", "7", "Digit7", 55, 0],
    ["keydown", "?", "", 0, 0], ["keypress", "?", "", 63, 63], ["keyup", "?", "", 0, 0],
  ]);
  $("#i").addEventListener("keydown", (e) => e.preventDefault());
  press("#i", "b");
  expect($("#i").value).toBe("a7?");
  $("#i").setAttribute("readonly", "");
  press("#i", "Backspace");
  press("#i", "c");
  expect($("#i").value).toBe("a7?");
});

test("Enter commits the text and submits the form", () => {
  const html = (more: string) => `<form id=f><input id=i>${more}</form>`;
  const enter = (more: string) => {
    const { fill, press, log, document } = watch(html(more), "change", "click", "submit");
    document.addEventListener("submit", (e) => e.preventDefault());
    fill("#i", "a");
    press("#i", "Enter");
    return log;
  };
  expect(enter("")).toEqual(["change#i", "submit#f"]);
  expect(enter("<button id=n type=button></button><button id=b></button>")).toEqual(["change#i", "click#b", "submit#f"]);
  expect(enter("<button id=b disabled></button>")).toEqual(["change#i"]);
  expect(enter("<input>")).toEqual(["change#i"]);
  expect(enter("<input type=checkbox>")).toEqual(["change#i", "submit#f"]);
});

test("Enter elsewhere", async () => {
  const { press, log, win, $ } = watch("<textarea id=t></textarea><button id=b></button><a href='#x' id=a></a><input id=i>", "click", "submit");
  press("#t", "Enter");
  expect($("#t").value).toBe("\n");
  press("#b", "Enter");
  press("#a", "Enter");
  press("#i", "Enter");
  expect(log).toEqual(["click#b", "click#a"]);
  expect(win.location.hash).toBe("#x");
});

test("Space clicks buttons and checkboxes when released", () => {
  const { press, log, $ } = watch("<button id=b></button><input type=checkbox id=c><input id=i>", "keyup", "click");
  for (const id of ["#b", "#c", "#i"]) press(id, " ");
  expect(log).toEqual(["keyup#b", "click#b", "keyup#c", "click#c", "keyup#i"]);
  expect([$("#c").checked, $("#i").value]).toEqual([true, " "]);
  $("#b").addEventListener("keyup", (e) => e.preventDefault());
  press("#b", " ");
  expect(log.at(-1)).toBe("keyup#b");
});

test("Tab moves the focus", () => {
  const { press, document, $ } = watch("<input id=a><input disabled><input type=hidden><p tabindex=-1></p><a></a><p id=b tabindex=0></p><a href=x id=c></a>");
  for (const [from, to] of [["#a", "#b"], ["#b", "#c"]] as const) {
    press(from, "Tab");
    expect(document.activeElement).toBe($(to));
  }
});

test("selecting options by value or label", () => {
  const { select, log, document, $ } = watch("<select id=s><option value=1>One</option><option value=2>1</option></select><select id=m multiple><option>a</option><option>b</option></select>", "input", "change");
  select("#s", "1");
  expect(log).toEqual([]);
  select("#s", "2");
  expect([$("#s").value, log]).toEqual(["2", ["input#s", "change#s"]]);
  select("#s", "One");
  expect($("#s").value).toBe("1");
  expect(document.activeElement).toBe($("#s"));
  select("#m", "a", "b");
  expect($<HTMLSelectElement>("#m").selectedOptions.length).toBe(2);
  select("#m");
  expect($<HTMLSelectElement>("#m").selectedOptions.length).toBe(0);
  expect(log.length).toBe(8);
});

test("focus events", () => {
  const { log, document, $ } = watch("<input id=a><input id=b><p id=p></p>", "focus", "focusin", "blur", "focusout");
  const related: unknown[] = [];
  document.addEventListener("focusin", (e) => related.push(e.relatedTarget));
  document.addEventListener("focusout", (e) => related.push(e.relatedTarget));
  expect(document.activeElement).toBe(document.body);
  $("#a").focus();
  $("#a").focus();
  $("#p").focus();
  $("#b").focus();
  expect(log).toEqual(["focus#a", "focusin#a", "blur#a", "focusout#a", "focus#b", "focusin#b"]);
  expect(related).toEqual([null, $("#b"), $("#a")]);
  expect([$("#b").matches(":focus"), $("#a").matches(":focus"), document.querySelector("body:focus-within")]).toEqual([true, false, document.body]);
  expect(document.querySelector(":hover")).toBeNull();
  $("#a").blur();
  expect(document.activeElement).toBe($("#b"));
  $("#b").blur();
  expect(document.activeElement).toBe(document.body);
  $("#b").focus();
  $("#b").remove();
  expect(document.activeElement).toBe(document.body);
});

test("a blur listener can send the focus elsewhere", () => {
  const { document, $ } = watch("<input id=a><input id=b><input id=c>");
  $("#a").focus();
  $("#a").addEventListener("blur", () => $("#c").focus());
  $("#b").focus();
  expect(document.activeElement).toBe($("#c"));
});

test("tabIndex", () => {
  const { $ } = watch("<input disabled><p></p><a href=x></a><i tabindex=3></i><summary></summary>");
  expect(["input", "p", "a", "i", "summary"].map((s) => $(s).tabIndex)).toEqual([0, -1, 0, 3, -1]);
  $("p").tabIndex = -1;
  expect($("p").getAttribute("tabindex")).toBe("-1");
});

test("dialogs", () => {
  const dialog = vi.fn<Host["dialog"]>(() => "null");
  const { win } = openPage("", { dialog });
  expect([win.alert(), win.confirm(), win.prompt()]).toEqual([undefined, false, null]);
  expect(dialog.mock.calls).toEqual([["alert", "", ""], ["confirm", "", ""], ["prompt", "", ""]]);
  dialog.mockReturnValue('""');
  expect([win.alert("a"), win.confirm("b"), win.prompt("c", "d")]).toEqual([undefined, true, ""]);
  expect(dialog.mock.calls.slice(3)).toEqual([["alert", "a", ""], ["confirm", "b", ""], ["prompt", "c", "d"]]);
  dialog.mockReturnValue('"text"');
  expect(win.prompt(1 as unknown as string)).toBe("text");
  expect(dialog.mock.lastCall).toEqual(["prompt", "1", ""]);
});

test("pages can ask the user to stay", () => {
  const asks = (install: (win: ReturnType<typeof openPage>["win"]) => void) => {
    const { win, env } = openPage();
    install(win);
    return env.asksToStay();
  };
  const listen = (listener: (event: BeforeUnloadEvent) => unknown) => asks((win) => win.addEventListener("beforeunload", listener));
  const handle = (handler: (event: BeforeUnloadEvent) => unknown) => asks((win) => { win.onbeforeunload = handler; });
  expect(asks((win) => expect(win.onbeforeunload).toBeNull())).toBe(false);
  expect([listen(() => {}), listen((e) => e.preventDefault()), listen((e) => { e.returnValue = "x"; }), listen((e) => { e.returnValue = ""; }), listen(() => "x")]).toEqual([false, true, true, false, false]);
  expect([handle(() => {}), handle(() => null), handle(() => ""), handle(() => "x"), handle(() => false), handle((e) => e.preventDefault())]).toEqual([false, false, true, true, true, true]);
  // In other handlers only false counts.
  const { win } = openPage();
  win.onhashchange = () => "x";
  expect(win.dispatchEvent(new win.Event("hashchange", { cancelable: true }))).toBe(true);
});

/** Records properties of the events that reach the document. */
function record(document: Document, types: string[], ...names: string[]) {
  const out: unknown[][] = [];
  for (const type of types) document.addEventListener(type, (e) => out.push([type, ...names.map((name) => Reflect.get(e, name))]));
  return out;
}

test("the details of pointer events", () => {
  const { click, document, win } = watch("<b id=a></b><b id=b></b>");
  click("#a");
  const events = record(document, ["pointerout", "mouseover", "pointerdown", "mousedown", "pointerup", "mouseup", "click"], "buttons", "detail", "composed", "isPrimary");
  const related = record(document, ["mouseout", "mouseover"], "relatedTarget");
  const classes: boolean[] = [];
  for (const type of ["pointerdown", "mousedown", "click"]) document.addEventListener(type, (e) => classes.push(e instanceof win.PointerEvent));
  click("#b");
  expect(events).toEqual([
    ["pointerout", 0, 0, true, true], ["mouseover", 0, 0, true, undefined], ["pointerdown", 1, 0, true, true], ["mousedown", 1, 1, true, undefined],
    ["pointerup", 0, 0, true, true], ["mouseup", 0, 1, true, undefined], ["click", 0, 1, true, true],
  ]);
  expect(related).toEqual([["mouseout", document.querySelector("#b")], ["mouseover", document.querySelector("#a")]]);
  expect(classes).toEqual([true, false, true]);
});

test("input events say what happened", () => {
  const { fill, press, document } = watch("<textarea id=t></textarea><p id=p contenteditable></p>");
  const events = record(document, ["beforeinput", "input"], "inputType", "data", "composed");
  fill("#t", "ab");
  for (const key of ["c", "Enter", "Backspace"]) press("#t", key);
  document.querySelector("textarea")!.setSelectionRange(0, 0);
  press("#t", "Delete");
  fill("#p", "x");
  press("#p", "y");
  expect(events.filter(([type]) => type === "input").map((e) => e.slice(1))).toEqual([
    ["insertText", "ab", true], ["insertText", "c", true], ["insertLineBreak", null, true], ["deleteContentBackward", null, true],
    ["deleteContentForward", null, true], ["insertText", "x", true], ["insertText", "y", true],
  ]);
});

test("change and input events bubble wherever they come from", () => {
  const { fill, click, select, document, $ } = watch("<input id=i><input type=checkbox id=c><select id=s><option>a</option><option>b</option></select>");
  const events = record(document, ["input", "change"], "composed");
  fill("#i", "x");
  click("#c");
  select("#s", "b");
  expect(events).toEqual([["input", true], ["change", false], ["input", true], ["change", false], ["input", true], ["change", false]]);
  $("#c").click();
  expect(events.length).toBe(8);
});

test("the click method sends a composed, cancelable click", () => {
  const { document, $ } = watch("<p></p>");
  const events = record(document, ["click"], "cancelable", "composed", "detail");
  $("p").click();
  expect(events).toEqual([["click", true, true, 0]]);
});

test("actions report success, and what they wait for", () => {
  const { fill, press, select } = watch("<p id=p contenteditable></p><input id=i type=date><select id=s><option>a</option></select><select id=d disabled></select><input id=o disabled>");
  expect([fill("#p", "x"), fill("#i", "2026-01-01"), press("#i", "Tab"), select("#s", "a")]).toEqual(["", "", "", ""]);
  expect([select("#x", "a"), select("#d", "a"), press("#x", "a"), fill("#x", "a"), fill("#o", "a")]).toEqual([
    "no element matches", "the element is disabled", "no element matches", "no element matches", "the element is disabled",
  ]);
});

test("read-only fields and other elements keep their text", () => {
  const { press, log, $ } = watch("<input id=i value=ab readonly><button id=b>x</button><p id=p tabindex=0>t</p><input type=checkbox id=c>", "input", "click");
  for (const key of ["Backspace", "Delete", "z"]) for (const id of ["#i", "#b", "#p", "#c"]) press(id, key);
  press("#p", "Enter");
  press("#p", " ");
  expect([$("#i").value, $("#b").textContent, $("#p").textContent, log]).toEqual(["ab", "x", "t", []]);
});

test("the maxlength of typed text", () => {
  const typed = (max: string) => {
    const { fill, $ } = watch(`<input maxlength="${max}">`);
    fill("input", "abcdefghijklmn");
    return $("input").value.length;
  };
  expect(["12", "x1", "1x", "", "0"].map(typed)).toEqual([12, 14, 14, 14, 0]);
});

test("key codes", () => {
  const { press, document } = watch("<input>");
  const events = record(document, ["keydown", "keypress", "keyup"], "code", "keyCode", "cancelable", "composed");
  for (const key of ["Enter", " ", "Z"]) press("input", key);
  expect(events).toEqual([
    ["keydown", "Enter", 13, true, true], ["keypress", "Enter", 13, true, true], ["keyup", "Enter", 13, true, true],
    ["keydown", "Space", 32, true, true], ["keypress", "Space", 32, true, true], ["keyup", "Space", 32, true, true],
    ["keydown", "KeyZ", 90, true, true], ["keypress", "KeyZ", 90, true, true], ["keyup", "KeyZ", 90, true, true],
  ]);
});

test("Space does not click what got the focus meanwhile", () => {
  const { press, log, $ } = watch("<button id=a></button><button id=b></button>", "click");
  $("#a").addEventListener("keydown", () => $("#b").focus());
  $("#b").addEventListener("keyup", () => $("#a").focus());
  press("#a", " ");
  expect(log).toEqual([]);
});

test("Enter in a field uses the buttons of its own form", () => {
  const { press, log, document } = watch("<form id=f><button id=x></button></form><form id=g><input id=i><button id=y></button></form>", "submit", "click");
  document.addEventListener("submit", (e) => e.preventDefault());
  press("#i", "Enter");
  expect(log).toEqual(["click#y", "submit#g"]);
});

test("several options replace the ones before", () => {
  const { select, log, $ } = watch("<select multiple><option>a</option><option>b</option><option>c</option></select>", "change");
  select("select", "a", "b");
  select("select", "a", "c");
  select("select", "c", "a");
  expect([[...$<HTMLSelectElement>("select").selectedOptions].map((o) => o.value), log.length]).toEqual([["a", "c"], 2]);
});

test("where clicks and the focus go", () => {
  const { click, win, document, $ } = watch(`<map><area href="#area" id=a></map><p href="#p" id=p></p><label id=l><select id=s></select></label>
    <label id=m><input type=checkbox id=c></label><details><summary id=u></summary><p id=q></p></details><div><summary id=v></summary></div><abbr href=x id=z></abbr>`);
  click("#a");
  expect([win.location.hash, document.activeElement]).toEqual(["#area", $("#a")]);
  click("#p");
  expect([win.location.hash, document.activeElement]).toEqual(["#area", document.body]);
  $("#l").click();
  expect(document.activeElement).toBe($("#s"));
  $("#m").click();
  expect(document.activeElement).toBe($("#s"));
  click("#u");
  expect(document.activeElement).toBe($("#u"));
  click("#q");
  expect($("details").hasAttribute("open")).toBe(true);
  click("#v");
  click("#z");
  expect(document.activeElement).toBe(document.body);
});

test("links with spaces and other schemes", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { click, win, navigate, $ } = watch("<a></a>");
  const follow = (href: string) => { $("a").setAttribute("href", href); click("a"); return win.location.href; };
  expect(follow("  #a ")).toMatch(/#a$/);
  expect(follow("#javascript:x")).toMatch(/#javascript:x$/);
  follow("http://other.example/");
  for (const href of ["xhttp:a", "httpx:a"]) follow(href);
  expect(navigate.mock.calls.map(([to]) => to.url)).toEqual(["http://other.example/"]);
  $("a").setAttribute("target", "_blank");
  follow("/x");
  expect(warn.mock.lastCall![0]).toContain("/x was not followed");
  warn.mockRestore();
});

test("focus events bubble, or not, and are composed", () => {
  const { document, $ } = watch("<input>");
  const events = record(document, ["focus", "focusin", "blur", "focusout"], "composed");
  $("input").focus();
  $("input").blur();
  expect(events).toEqual([["focusin", true], ["focusout", true]]);
});

test("a focus listener can send the focus elsewhere", () => {
  const { log, $ } = watch("<input id=a><input id=b>", "focusin");
  $("#a").addEventListener("focus", () => $("#b").focus());
  $("#a").focus();
  expect(log).toEqual(["focusin#b"]);
});

test("selectors about the focus and the state", () => {
  const { document, $ } = watch("<p id=p><input id=a checked></p><p id=q><input id=b></p><i checked selected></i><focus-x></focus-x>");
  const ids = (selector: string) => [...document.querySelectorAll(selector)].map((e) => e.id);
  expect([ids(":focus-visible"), ids("p:focus-within")]).toEqual([[], []]);
  $("#a").focus();
  expect([ids("input:focus-visible"), ids("input:not(:focus-visible)"), ids("p:focus-within")]).toEqual([["a"], ["b"], ["p"]]);
  expect(ids("i[checked][selected]:not(:checked)").length).toBe(1);
  expect(ids("i[checked]:not(:focus)").length).toBe(1);
  expect(ids("i[selected]:not(:focus)").length).toBe(1);
  expect(document.querySelectorAll("input[id]:not(:focus)").length).toBe(1);
  expect(() => document.querySelector(":focus-unknown")).toThrow();
});

test("a function can choose the element of an action", () => {
  const { env, document } = openPage("<button disabled></button><input>");
  const { actions } = env;
  expect(actions.fill(() => document.querySelector("input")!, "a")).toBe("");
  expect(document.querySelector("input")!.value).toBe("a");
  expect(actions.click(() => "not yet")).toBe("not yet");
  expect(actions.click(() => document.querySelector("button")!)).toBe("the element is disabled");
});
