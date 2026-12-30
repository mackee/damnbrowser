import * as fc from "fast-check";
import { expect, test, vi } from "vitest";
import { openPage } from "./page.js";

const $ = <T extends Element = HTMLInputElement>(document: Document, selector: string) => document.querySelector<T>(selector)!;

test("what is entered is kept apart from the attribute", async () => {
  const { document } = openPage("<input value=a><textarea>b</textarea>");
  for (const [tag, initial] of [["input", "a"], ["textarea", "b"]] as const) {
    const field = $(document, tag);
    expect([field.value, field.defaultValue]).toEqual([initial, initial]);
    fc.assert(fc.property(fc.string(), (text) => {
      field.value = text;
      expect(field.value).toBe(tag === "input" ? text.replace(/[\r\n]/g, "") : text.replace(/\r\n?/g, "\n"));
      expect(field.defaultValue).toBe(initial);
    }));
    field.value = null as unknown as string;
    expect(field.value).toBe("");
  }
  $(document, "textarea").defaultValue = "c";
  expect($(document, "textarea").textContent).toBe("c");
});

test("values depend on the type", () => {
  const { document } = openPage("<input>");
  const value = (type: string, text: string) => {
    const input = document.createElement("input");
    input.type = type;
    input.value = text;
    return [input.value, input.getAttribute("value")];
  };
  for (const [type, good, bad] of [
    ["number", "-1.5e3", "1x"], ["range", "3", "x"], ["color", "#aabbcc", "red"], ["date", "2026-01-31", "1/2/2026"], ["month", "2026-01", "2026"],
    ["week", "2026-W01", "2026-1"], ["time", "09:30", "9:30"], ["datetime-local", "2026-01-31T09:30", "2026-01-31"],
  ] as const) {
    expect(value(type, good)).toEqual([good, null]);
    expect(value(type, bad)).toEqual(["", null]);
  }
  expect(value("url", " http://a/ ")).toEqual(["http://a/", null]);
  expect(value("text", " a ")).toEqual([" a ", null]);
  for (const type of ["hidden", "submit", "image", "reset", "button", "checkbox", "radio"]) expect(value(type, "v")).toEqual(["v", "v"]);
  const input = $(document, "input");
  expect(input.type).toBe("text");
  input.type = "nonsense";
  expect(input.type).toBe("text");
  input.type = "CHECKBOX";
  expect([input.type, input.value]).toEqual(["checkbox", "on"]);
  input.type = "submit";
  expect(input.value).toBe("");
  input.type = "file";
  expect([input.value, input.files]).toEqual(["", []]);
  input.value = "";
  expect(() => { input.value = "x"; }).toThrow(expect.objectContaining({ name: "InvalidStateError" }));
  input.type = "number";
  expect(input.files).toBeNull();
  expect(input.valueAsNumber).toBeNaN();
  input.valueAsNumber = 4;
  expect([input.value, input.valueAsNumber]).toEqual(["4", 4]);
  input.valueAsNumber = NaN;
  expect(input.value).toBe("");
});

test("attributes show as properties", () => {
  const { document } = openPage("<input><textarea></textarea><button></button><fieldset></fieldset><label></label><details></details>");
  const input = $(document, "input");
  expect([input.name, input.placeholder, input.required, input.readOnly, input.maxLength, input.min]).toEqual(["", "", false, false, -1, ""]);
  Object.assign(input, { name: "n", required: true, maxLength: 5, min: 1 });
  expect(input.outerHTML).toBe('<input min="1" maxlength="5" required name="n">');
  expect(input.maxLength).toBe(5);
  input.required = false;
  expect(input.hasAttribute("required")).toBe(false);
  expect([$(document, "textarea").type, $(document, "button").type, $(document, "button").value]).toEqual(["textarea", "submit", ""]);
  $(document, "button").type = "reset";
  expect($(document, "button").type).toBe("reset");
  $<HTMLLabelElement>(document, "label").htmlFor = "x";
  expect($(document, "label").getAttribute("for")).toBe("x");
  $<HTMLDetailsElement>(document, "details").open = true;
  expect($(document, "details").hasAttribute("open")).toBe(true);
});

test("the selection of a text field", async () => {
  const { document } = openPage("<input value=abcdef><input type=number>");
  const [text, number] = [...document.querySelectorAll("input")];
  expect([text!.selectionStart, text!.selectionEnd, text!.selectionDirection]).toEqual([6, 6, "none"]);
  await fc.assert(fc.property(fc.nat(9), fc.nat(9), (start, end) => {
    text!.setSelectionRange(start, end);
    expect(text!.selectionEnd).toBe(Math.min(end, 6));
    expect(text!.selectionStart).toBe(Math.min(start, end, 6));
  }));
  text!.select();
  expect([text!.selectionStart, text!.selectionEnd]).toEqual([0, 6]);
  text!.selectionStart = 2;
  text!.selectionEnd = 4;
  expect([text!.selectionStart, text!.selectionEnd]).toEqual([2, 4]);
  text!.value = "x";
  expect(text!.selectionStart).toBe(1);
  expect([number!.selectionStart, number!.selectionEnd, number!.selectionDirection]).toEqual([null, null, null]);
  expect(() => number!.setSelectionRange(0, 0)).toThrow(expect.objectContaining({ name: "InvalidStateError" }));
});

test("one radio button of a group is checked", async () => {
  const html = '<form><input type=radio name=a><input type=radio name=a checked><input type=radio name=b checked></form><input type=radio name=a checked><input type=radio checked><input type=checkbox name=a checked>';
  await fc.assert(fc.property(fc.array(fc.nat(2)), (clicks) => {
    const { document } = openPage(html);
    const inputs = [...document.querySelectorAll("input")];
    let current = 1;
    for (const i of clicks) {
      inputs[i]!.checked = true;
      if (i < 2) current = i;
      expect(inputs.map((input) => input.checked)).toEqual([current === 0, current === 1, true, true, true, true]);
    }
    inputs[current]!.checked = false;
    expect(inputs.slice(0, 2).some((input) => input.checked)).toBe(false);
    expect(inputs[1]!.defaultChecked).toBe(true);
  }));
});

test("the options of a select", () => {
  const { win, document } = openPage(`<form><select name=s><option disabled>no</option><optgroup label=g><option value=1>One</option></optgroup>
    <optgroup disabled><option>gone</option></optgroup><option label=L selected> t  w </option></select></form>`);
  const select = $<HTMLSelectElement>(document, "select");
  const options = [...select.options];
  expect([select.length, select.type, select.value, select.selectedIndex]).toEqual([4, "select-one", "t w", 3]);
  expect(options.map((o) => [o.index, o.text, o.label])).toEqual([[0, "no", "no"], [1, "One", "One"], [2, "gone", "gone"], [3, "t w", "L"]]);
  expect(options[1]!.form).toBe($(document, "form"));
  options[1]!.selected = true;
  expect([select.value, options[3]!.selected, options[3]!.defaultSelected]).toEqual(["1", false, true]);
  options[1]!.selected = false;
  expect(select.selectedIndex).toBe(1);
  select.selectedIndex = 3;
  expect([...select.selectedOptions]).toEqual([options[3]]);
  select.value = "nothing";
  expect([select.selectedIndex, select.value]).toEqual([-1, ""]);
  options[3]!.selected = false;
  expect(select.selectedIndex).toBe(1);
  select.add(new win.Option("new", "n"), 0);
  expect(select.options[0]!.outerHTML).toBe('<option value="n">new</option>');
  select.add(new win.Option("last", undefined, true, true));
  expect([select.value, select.options[5]!.defaultSelected]).toEqual(["last", true]);
  select.remove(0);
  expect(select.length).toBe(5);
  select.remove();
  expect(select.isConnected).toBe(false);
  const loose = document.createElement("option");
  expect([loose.index, loose.form, loose.selected]).toEqual([0, null, false]);
  loose.selected = true;
  expect(loose.selected).toBe(true);
});

test("a select that takes several options, or shows several", () => {
  const { document } = openPage("<select multiple><option selected>a</option><option>b</option></select><select size=2><option>a</option></select>");
  const [multiple, list] = [...document.querySelectorAll("select")];
  multiple!.options[1]!.selected = true;
  expect([multiple!.type, multiple!.selectedOptions.length, multiple!.value]).toEqual(["select-multiple", 2, "a"]);
  multiple!.options[0]!.selected = false;
  expect(multiple!.value).toBe("b");
  expect(list!.selectedIndex).toBe(-1);
});

test("which form a control belongs to", () => {
  const { document } = openPage(`<form id=f name=n><input name=a><fieldset><input id=b></fieldset><input type=image></form>
    <input name=c form=f><form id=g><input name=d form=f><input name=e form=x></form><input name=h form=b>`);
  const form = $<HTMLFormElement>(document, "#f");
  expect([...form.elements].map((e) => e.getAttribute("name") ?? (e.id || e.localName))).toEqual(["a", "fieldset", "b", "c", "d"]);
  expect([form.length, $(document, "[name=e]").form, $(document, "[name=h]").form]).toEqual([5, null, null]);
  expect(form.elements.namedItem("b")).toBe($(document, "#b"));
  expect(form.elements.namedItem("zz")).toBeNull();
  expect(form.elements.namedItem("")).toBeNull();
  expect(form.elements.item(9)).toBeNull();
  const named = form as unknown as Record<string, unknown>;
  expect([named["a"], named["0"], named["zz"], named["99"]]).toEqual([$(document, "[name=a]"), $(document, "[name=a]"), undefined, undefined]);
  expect(Reflect.get(document.forms, "n")).toBe(form);
  expect(document.forms.length).toBe(2);
});

test("a form outside of the document", () => {
  const { document } = openPage();
  const form = document.createElement("form");
  form.innerHTML = "<input name=host><input form=x name=a>";
  const [host, other] = [...form.querySelectorAll("input")];
  expect([form.isConnected, form.elements.length, host!.form, other!.form]).toEqual([false, 2, form, form]);
  expect(form.elements.namedItem("host")).toBe(host);
});

test("a name with several radio buttons gives a list with a value", () => {
  const { document } = openPage("<form><input type=radio name=r value=1><input type=radio name=r value=2></form>");
  const list = $<HTMLFormElement>(document, "form").elements.namedItem("r") as RadioNodeList;
  expect([list.length, list.value]).toEqual([2, ""]);
  list.value = "2";
  expect([list.value, (list[1] as HTMLInputElement).checked]).toEqual(["2", true]);
});

test("labels and their controls", () => {
  const { document } = openPage("<label id=a>x<input type=hidden><input id=i></label><label id=b for=i></label><label id=c for=p></label><label id=d></label><p id=p></p>");
  const input = $(document, "#i");
  const control = (id: string) => $<HTMLLabelElement>(document, id).control;
  expect(["#a", "#b", "#c", "#d"].map(control)).toEqual([input, input, null, null]);
  expect([...input.labels!].map((l) => l.id)).toEqual(["a", "b"]);
  expect($<HTMLLabelElement>(document, "#a").form).toBeNull();
});

test("FormData and submitted forms take the controls that count", () => {
  const { win, document, navigate } = openPage(`<form action="/go?old=1"><input name=a value=1><input value=x><input name=off disabled value=x>
    <input type=checkbox name=c checked><input type=checkbox name=d><input type=file name=f><input type=reset name=r value=x>
    <select name=s multiple><option selected>p</option><option selected disabled>q</option><option selected>r</option></select>
    <fieldset name=fs disabled><legend><input name=l value=2></legend><input name=m></fieldset>
    <textarea name=t>x</textarea><button name=b value=3>B</button><button name=n value=4 formaction=/other>N</button></form>`);
  const form = $<HTMLFormElement>(document, "form");
  const [b, n] = [...document.querySelectorAll("button")];
  const entries = (data: FormData) => [...data].map((entry) => entry.join("=")).join("&");
  expect(entries(new win.FormData(form))).toBe("a=1&c=on&s=p&s=r&l=2&t=x");
  expect(entries(new win.FormData(form, b))).toBe("a=1&c=on&s=p&s=r&l=2&t=x&b=3");
  expect(entries(new win.FormData())).toBe("");
  expect(() => new win.FormData(b as unknown as HTMLFormElement)).toThrow(TypeError);
  const submitted = vi.fn((e: SubmitEvent) => e.submitter);
  win.addEventListener("submit", submitted);
  form.requestSubmit(n);
  form.submit();
  const from = win.location.href;
  expect(navigate.mock.calls).toEqual([
    [{ url: "https://example.com/other?a=1&c=on&s=p&s=r&l=2&t=x&n=4", from }],
    [{ url: "https://example.com/go?a=1&c=on&s=p&s=r&l=2&t=x", from }],
  ]);
  expect(submitted.mock.results.map((r) => r.value)).toEqual([n]);
  expect(() => form.requestSubmit(form)).toThrow(TypeError);
  const other = document.createElement("button");
  expect(() => form.requestSubmit(other)).toThrow(expect.objectContaining({ name: "NotFoundError" }));
});

test("forms that are not sent", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { win, document, navigate } = openPage("<form method=POST action=/x><input name=a></form>");
  const form = $<HTMLFormElement>(document, "form");
  const { href } = win.location;
  expect([form.method, form.action]).toEqual(["post", "https://example.com/x"]);
  form.target = "other";
  form.submit();
  expect(warn.mock.calls[0]![0]).toContain("https://example.com/x");
  form.target = "_SELF";
  form.method = "dialog";
  form.submit();
  form.method = "other";
  expect(form.method).toBe("get");
  form.onsubmit = () => false;
  form.requestSubmit();
  form.onsubmit = null;
  form.remove();
  form.requestSubmit();
  form.submit();
  expect(navigate).not.toHaveBeenCalled();
  form.removeAttribute("action");
  expect(form.action).toBe(href);
  warn.mockRestore();
});

test("resetting a form", () => {
  const { document } = openPage("<form><input value=a><input type=checkbox checked><textarea>t</textarea><select><option>1</option><option>2</option></select></form>");
  const form = $<HTMLFormElement>(document, "form");
  const state = () => [$(document, "input").value, $(document, "[type=checkbox]").checked, $(document, "textarea").value, $(document, "select").value];
  const change = () => {
    $(document, "input").value = "b";
    $(document, "[type=checkbox]").checked = false;
    $(document, "textarea").value = "u";
    $(document, "select").value = "2";
  };
  change();
  form.onreset = () => false;
  form.reset();
  expect(state()).toEqual(["b", false, "u", "2"]);
  form.onreset = null;
  form.reset();
  expect(state()).toEqual(["a", true, "t", "1"]);
  $(document, "select").value = "none";
  form.reset();
  expect(state()[3]).toBe("1");
});

test("validity", () => {
  const { document } = openPage();
  const problems = (html: string, value?: string) => {
    document.body.innerHTML = html;
    const control = document.body.firstElementChild as HTMLInputElement;
    if (value !== undefined) control.value = value;
    const { validity } = control;
    expect(validity.valid).toBe(control.matches(":valid") || !control.willValidate);
    expect(control.matches(":invalid")).toBe(!validity.valid);
    expect(control.checkValidity()).toBe(validity.valid);
    expect(control.validationMessage === "").toBe(validity.valid);
    return ["valueMissing", "typeMismatch", "patternMismatch", "rangeUnderflow", "rangeOverflow"].filter((name) => Reflect.get(validity, name));
  };
  expect(problems("<input required>")).toEqual(["valueMissing"]);
  expect(problems("<input required>", "x")).toEqual([]);
  expect(problems("<input required disabled>")).toEqual([]);
  expect(problems("<input required readonly>")).toEqual([]);
  expect(problems("<input type=checkbox required>")).toEqual(["valueMissing"]);
  expect(problems("<input type=checkbox required checked>")).toEqual([]);
  expect(problems("<input type=radio name=r required><input type=radio name=r checked>")).toEqual([]);
  expect(problems("<select required><option value=''>-</option></select>")).toEqual(["valueMissing"]);
  expect(problems("<textarea required></textarea>")).toEqual(["valueMissing"]);
  expect(problems("<button></button>")).toEqual([]);
  expect(problems("<input type=email>", "a@b")).toEqual([]);
  expect(problems("<input type=email>", "a")).toEqual(["typeMismatch"]);
  expect(problems("<input type=email multiple>", "a@b, c@d.e")).toEqual([]);
  expect(problems("<input type=email>", "a@b, c@d.e")).toEqual(["typeMismatch"]);
  expect(problems("<input type=url>", "a")).toEqual(["typeMismatch"]);
  expect(problems("<input type=url>", "a:b")).toEqual([]);
  expect(problems("<input pattern='a|b'>", "ab")).toEqual(["patternMismatch"]);
  expect(problems("<input pattern='a|b'>", "b")).toEqual([]);
  expect(problems("<input pattern='('>", "b")).toEqual([]);
  expect(problems("<input type=number min=9 max=10>", "10")).toEqual([]);
  expect(problems("<input type=number min=9 max=10>", "8")).toEqual(["rangeUnderflow"]);
  expect(problems("<input type=number min=9 max=10>", "11")).toEqual(["rangeOverflow"]);
  expect(problems("<input type=date min=2026-01-02 max=x>", "2026-01-01")).toEqual(["rangeUnderflow"]);
});

test("custom errors, and forms with invalid controls", () => {
  const { document } = openPage("<form><fieldset><input></fieldset></form>");
  const [form, input] = [$<HTMLFormElement>(document, "form"), $(document, "input")];
  const [submit, invalid] = [vi.fn((e: Event) => e.preventDefault()), vi.fn()];
  form.addEventListener("submit", submit);
  input.addEventListener("invalid", invalid);
  input.setCustomValidity("bad");
  expect([input.validationMessage, input.validity.customError, form.checkValidity(), form.reportValidity(), input.reportValidity()]).toEqual(["bad", true, false, false, false]);
  expect(document.querySelectorAll(":invalid").length).toBe(3);
  form.requestSubmit();
  expect([submit.mock.calls.length, invalid.mock.calls.length]).toEqual([0, 4]);
  form.noValidate = true;
  form.requestSubmit();
  form.noValidate = false;
  input.setCustomValidity("");
  form.requestSubmit();
  expect(submit).toHaveBeenCalledTimes(2);
  expect(document.querySelectorAll(":valid").length).toBe(3);
});

test(":checked is about the current state", () => {
  const { document } = openPage("<input type=checkbox checked id=a><input type=checkbox id=b><select><option>1</option><option id=o>2</option></select>");
  $(document, "#a").checked = false;
  $(document, "#b").checked = true;
  $(document, "select").value = "2";
  expect([...document.querySelectorAll(":checked")].map((e) => e.id)).toEqual(["b", "o"]);
  expect([$(document, "#a").matches(":checked"), $(document, "#a").hasAttribute("checked")]).toEqual([false, true]);
  expect(document.querySelectorAll("[checked]").length).toBe(1);
});

const accepts = (type: string, text: string) => {
  const input = openPage().document.createElement("input");
  input.type = type;
  input.value = text;
  return input.value === text;
};

test("the formats of values", () => {
  const formats: Record<string, [good: string[], bad: string[]]> = {
    number: [["12", "-0.25", ".25", "1.5", "2E10", "1e+12", "1e-3"], ["x1", "1x", "1.", "+1", "1.x", ".x", "1ex", "--1"]],
    range: [["12", "-0.25", ".25", "1e12"], ["x1", "1x", "1.x", ".x", "1ex"]],
    color: [["#012abc", "#FFFFFF"], ["x#aabbcc", "#aabbccd", "#aabbc", "#gggggg"]],
    date: [["12026-01-31"], ["x2026-01-31", "2026-01-311", "202-01-01"]],
    month: [["12026-01"], ["x2026-01", "2026-011"]],
    week: [["12026-W01"], ["x2026-W01", "2026-W011"]],
    time: [["09:30:15", "09:30:15.5", "09:30:15.123"], ["x09:30", "09:300", "09:30:xx", "09:30:1x", "09:30:15.x", "09:30:15.1234"]],
    "datetime-local": [["2026-01-31 09:30:15.25"], ["x2026-01-31T09:30", "2026-01-31T09:300"]],
  };
  for (const [type, [good, bad]] of Object.entries(formats)) {
    expect(good.filter((text) => !accepts(type, text)), type).toEqual([]);
    expect(bad.filter((text) => accepts(type, text)), type).toEqual([]);
  }
  expect([accepts("email", " a@b "), accepts("search", " a "), accepts("tel", "a\nb")]).toEqual([false, true, false]);
  const { document } = openPage("<textarea></textarea><input>");
  $(document, "textarea").value = "a\rb";
  $(document, "input").value = "a\r\nb";
  expect([$(document, "textarea").value, $(document, "input").value]).toEqual(["a\nb", "ab"]);
});

test("all reflected attributes", () => {
  const { document } = openPage();
  const reflected: Record<string, [string[], string[]]> = {
    input: [["name", "placeholder", "autocomplete", "min", "max", "step", "pattern", "accept"], ["readOnly", "required", "multiple"]],
    textarea: [["name", "placeholder", "autocomplete"], ["readOnly", "required"]],
    select: [["name"], ["multiple", "required"]],
    button: [["name", "value"], []],
    fieldset: [["name"], ["disabled"]], optgroup: [[], ["disabled"]], output: [["name"], []], option: [["label"], []],
    form: [["name", "target"], ["noValidate"]], details: [[], ["open"]],
  };
  for (const [tag, [strings, flags]] of Object.entries(reflected)) {
    const element = document.createElement(tag);
    for (const name of strings) {
      expect(Reflect.get(element, name), `${tag}.${name}`).toBe("");
      Reflect.set(element, name, "v");
      expect([element.getAttribute(name), Reflect.get(element, name)], `${tag}.${name}`).toEqual(["v", "v"]);
    }
    for (const name of flags) {
      expect(Reflect.get(element, name), `${tag}.${name}`).toBe(false);
      Reflect.set(element, name, true);
      expect([element.hasAttribute(name.toLowerCase()), Reflect.get(element, name)], `${tag}.${name}`).toEqual([true, true]);
    }
  }
  const input = document.createElement("input");
  const lengths = ["12", "x1", "1x", ""].map((text) => { input.setAttribute("minlength", text); return input.minLength; });
  expect(lengths).toEqual([12, -1, -1, -1]);
  const option = document.createElement("option");
  option.text = "t";
  expect(option.textContent).toBe("t");
});

test("every kind of control knows its form, labels and validity", () => {
  for (const tag of ["button", "input", "select", "textarea", "output", "fieldset"]) {
    const { document } = openPage(`<form><label for=x></label><${tag} id=x></${tag}></form>`);
    const control = $(document, "#x");
    expect(control.form, tag).toBe($(document, "form"));
    if (tag === "fieldset") continue;
    expect(control.labels!.length, tag).toBe(1);
    if (tag !== "output") expect([control.checkValidity(), control.willValidate, control.validity.valid], tag).toEqual([true, true, true]);
  }
  const { document } = openPage("<form id=f><label id=l><input></label></form>");
  expect($<HTMLLabelElement>(document, "#l").form).toBe($(document, "form"));
  const { validity } = $(document, "input");
  expect(Object.values({ ...validity }).filter((flag) => flag !== false)).toEqual([true]);
  expect(["tooLong", "tooShort", "stepMismatch", "badInput", "customError"].map((name) => Reflect.get(validity, name))).toEqual([false, false, false, false, false]);
});

test("radio buttons only affect their own kind and group", () => {
  const { document } = openPage("<input type=radio name=a id=r><input type=checkbox name=a id=c checked><input type=radio name=b id=o checked><input type=radio name=a id=s checked>");
  const state = () => ["#r", "#c", "#o", "#s"].map((id) => $(document, id).checked);
  $(document, "#r").checked = false;
  expect(state()).toEqual([false, true, true, true]);
  $(document, "#c").checked = true;
  expect(state()).toEqual([false, true, true, true]);
  $(document, "#r").checked = true;
  expect(state()).toEqual([true, true, true, false]);
});

test("details of selects", () => {
  const { document } = openPage(`<select id=a><option selected>1</option><option selected>2</option></select>
    <select id=b size=1><option>1</option></select><select id=c><optgroup disabled><option>1</option></optgroup><optgroup><option>2</option></optgroup></select>
    <div><option id=loose selected>x</option></div>`);
  const select = (id: string) => $<HTMLSelectElement>(document, id);
  expect([select("#a").selectedOptions.length, select("#a").value]).toEqual([1, "2"]);
  expect([select("#b").value, select("#c").value]).toEqual(["1", "2"]);
  select("#a").value = "none";
  expect(select("#a").selectedOptions.length).toBe(0);
  select("#a").value = "1";
  expect(select("#a").selectedOptions.length).toBe(1);
  select("#a").options[0]!.selected = false;
  expect(select("#a").value).toBe("1");
  select("#a").selectedIndex = 1;
  expect(select("#a").value).toBe("2");
  expect(select("#a").options.item(1)!.value).toBe("2");
  const loose = $<HTMLOptionElement>(document, "#loose");
  expect([loose.selected, loose.index, loose.form]).toEqual([true, 0, null]);
  select("#a").remove(9);
  const added = document.createElement("option");
  select("#a").add(added, select("#a").options[1]!);
  expect(added.index).toBe(1);
  expect(added.outerHTML).toBe("<option></option>");
});

test("the Option constructor", () => {
  const { win } = openPage();
  const plain = new win.Option();
  expect([plain.outerHTML, plain.selected]).toEqual(["<option></option>", false]);
  const chosen = new win.Option("a", "b", false, true);
  expect([chosen.defaultSelected, chosen.selected]).toEqual([false, true]);
});

test("submit buttons of all kinds", () => {
  const { document } = openPage("<form action=javascript: ><input type=submit name=a value=1><input type=image name=b><input name=t type=submitx><input type=button name=c><a name=submit></a></form>");
  const form = $<HTMLFormElement>(document, "form");
  form.onsubmit = () => false;
  for (const [name, submits] of [["a", true], ["b", true], ["t", false], ["c", false], ["submit", false]] as const) {
    const attempt = () => form.requestSubmit($(document, `[name=${name}]`));
    if (submits) expect(attempt, name).not.toThrow();
    else expect(attempt, name).toThrow("not a submit button");
  }
  expect(() => form.requestSubmit(document.createElement("button"))).toThrow("another form");
});

test("formnovalidate, reset events and bubbling", () => {
  const { document } = openPage("<form><input required><button formnovalidate></button></form>");
  const form = $<HTMLFormElement>(document, "form");
  const [submit, reset, invalid] = [vi.fn((e: Event) => e.preventDefault()), vi.fn(), vi.fn((e: Event) => e.cancelable)];
  document.addEventListener("submit", submit);
  document.addEventListener("reset", reset);
  $(document, "input").addEventListener("invalid", invalid);
  form.requestSubmit();
  expect([submit.mock.calls.length, invalid.mock.results[0]!.value]).toEqual([0, true]);
  form.requestSubmit($(document, "button"));
  form.reset();
  expect([submit.mock.calls.length, reset.mock.calls.length]).toEqual([1, 1]);
  form.action = "/z";
  expect(form.getAttribute("action")).toBe("/z");
  for (const method of ["xpost", "postx"]) {
    form.method = method;
    expect(form.method).toBe("get");
  }
});

test("more validity", () => {
  const { document } = openPage();
  const valid = (html: string, value?: string) => {
    document.body.innerHTML = html;
    const control = document.body.firstElementChild as HTMLInputElement;
    if (value !== undefined) control.value = value;
    return control.checkValidity();
  };
  expect(valid("<input type=hidden required>")).toBe(true);
  expect(valid("<input type=submit required>")).toBe(true);
  expect(valid("<button required></button>")).toBe(true);
  expect(valid("<select required></select>")).toBe(false);
  expect(valid("<select required><option>a</option></select>")).toBe(true);
  expect(valid("<input type=email>", "")).toBe(true);
  expect(valid("<input type=url>", "")).toBe(true);
  expect(valid("<input pattern=a>", "")).toBe(true);
  expect(valid("<textarea pattern=a></textarea>", "b")).toBe(true);
  expect(valid("<input type=number pattern=a>", "1")).toBe(true);
  expect(valid("<input type=email multiple>", "a@b, c")).toBe(false);
  expect(["a.b+c@d-e.f-g.example", "a@b."].map((address) => valid("<input type=email>", address))).toEqual([true, false]);
  expect(valid("<input type=range min=9 max=100>", "10")).toBe(true);
  expect([valid("<input type=number min=5 max=5>", "5"), valid("<input type=number min=x max=y>", "5"), valid("<input type=text min=5>", "1")]).toEqual([true, true, true]);
  expect(valid("<input type=color min='#111111'>", "#000000")).toBe(true);
});

test("form.0 and similar names", () => {
  const { document } = openPage(`<form>${"<input>".repeat(12)}<input name=x1><input name=1x></form>`);
  const form = $<HTMLFormElement>(document, "form");
  expect(form[11]).toBe(form.elements[11]);
  expect([form["x1"], form["1x"]]).toEqual([form.elements[12], form.elements[13]]);
});

test("the body of a POST form", () => {
  const { document, navigate } = openPage("<form method=post action=/x><input name='a\"' value='é &'><textarea name=t></textarea></form>");
  const form = $<HTMLFormElement>(document, "form");
  $<HTMLTextAreaElement>(document, "textarea").value = "1\n2\r3\r\n4";
  const sent = (enctype?: string) => {
    if (enctype) form.setAttribute("enctype", enctype);
    form.submit();
    const { url, from, ...rest } = navigate.mock.lastCall![0];
    expect([url, from]).toEqual(["https://example.com/x", document.URL]);
    return rest;
  };
  const urlencoded = { body: "a%22=%C3%A9+%26&t=1%0D%0A2%0D%0A3%0D%0A4", contentType: "application/x-www-form-urlencoded" };
  expect(sent()).toEqual(urlencoded);
  expect(sent("other")).toEqual(urlencoded);
  expect(sent("TEXT/plain")).toEqual({ body: 'a"=é &\r\nt=1\r\n2\r\n3\r\n4\r\n', contentType: "text/plain" });
  const { body, contentType } = sent("multipart/form-data");
  const boundary = /^multipart\/form-data; boundary=(-{4}FormBoundary[a-z0-9]{10,})$/.exec(contentType!)![1];
  expect(body).toBe([
    `--${boundary}`, 'Content-Disposition: form-data; name="a%22"', "", "é &",
    `--${boundary}`, 'Content-Disposition: form-data; name="t"', "", "1\r\n2\r\n3\r\n4", `--${boundary}--`, "",
  ].join("\r\n"));
  expect(sent().contentType).not.toBe(contentType);
  $(document, "input").setAttribute("name", "a\nb");
  expect(sent().body).toContain('name="a%0D%0Ab"');
});
