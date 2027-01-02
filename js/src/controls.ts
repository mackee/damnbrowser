// The state and the properties of form controls. What a user or a script enters
// is kept apart from the attributes, which only hold the initial state.
import { address } from "./address.js";
import { DOMException, FormData as EngineFormData, URL, URLSearchParams } from "./intrinsics.js";
import { leave, windowOf } from "./navigation.js";
import { define, type Navigation, type Page } from "./page.js";

/** How often the state of a control has changed, for layout.ts. */
let changes = 0;
export const controlChanges = (): number => changes;
class States<T> extends WeakMap<Element, T> {
  override set(element: Element, state: T): this {
    changes++;
    return super.set(element, state);
  }
  override delete(element: Element): boolean {
    changes++;
    return super.delete(element);
  }
}
const values = new States<string>();
const checks = new States<boolean>();
const selections = new States<boolean>();
const customErrors = new WeakMap<Element, string>();
const carets = new WeakMap<Element, [start: number, end: number]>();

const CONTROLS = "button,fieldset,input,object,output,select,textarea";
const INPUT_TYPES = new Set([
  "hidden", "text", "search", "tel", "url", "email", "password", "date", "month", "week", "time", "datetime-local",
  "number", "range", "color", "checkbox", "radio", "file", "submit", "image", "reset", "button",
]);
const TEXT_TYPES = new Set(["text", "search", "tel", "url", "email", "password", "number"]);
/** The types whose value is the attribute, whatever the page assigns. */
const FIXED_TYPES = new Set(["hidden", "submit", "image", "reset", "button"]);
const FORMATS: Record<string, RegExp> = {
  number: /^-?(\d+(\.\d+)?|\.\d+)(e[+-]?\d+)?$/i, range: /^-?(\d+(\.\d+)?|\.\d+)(e[+-]?\d+)?$/i, color: /^#[\da-f]{6}$/i,
  date: /^\d{4,}-\d\d-\d\d$/, month: /^\d{4,}-\d\d$/, week: /^\d{4,}-W\d\d$/, time: /^\d\d:\d\d(:\d\d(\.\d{1,3})?)?$/,
  "datetime-local": /^\d{4,}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d{1,3})?)?$/,
};

export function typeOf(control: Element): string {
  const type = control.getAttribute("type")?.toLowerCase() ?? "";
  if (control.localName === "input") return INPUT_TYPES.has(type) ? type : "text";
  if (control.localName === "button") return type === "reset" || type === "button" ? type : "submit";
  return control.localName;
}

export const isCheckable = (element: Element): boolean =>
  element.localName === "input" && /^(checkbox|radio)$/.test(typeOf(element));

/** Whether a user types into the control. */
export const isTextControl = (element: Element): boolean =>
  element.localName === "textarea" || element.localName === "input" && TEXT_TYPES.has(typeOf(element));

/** Whether the control takes a value that a user enters, by typing or picking. */
export const takesValue = (element: Element): boolean => isTextControl(element) || element.localName === "input" && typeOf(element) in FORMATS;

/** The value a control of this type takes for text: empty if it is malformed. */
export function sanitize(type: string, text: string): string {
  if (type === "textarea") return text.replace(/\r\n?/g, "\n");
  const line = text.replace(/[\r\n]/g, "");
  if (type === "url" || type === "email") return line.trim();
  return FORMATS[type]?.test(line) === false ? "" : line;
}

export function valueOf(control: Element): string {
  const type = typeOf(control);
  if (type === "file") return "";
  if (isCheckable(control)) return control.getAttribute("value") ?? "on";
  if (FIXED_TYPES.has(type)) return control.getAttribute("value") ?? "";
  return sanitize(type, rawValue(control));
}

/** The text in the control, which may not be a valid value yet. */
export const rawValue = (control: Element): string =>
  values.get(control) ?? (control.localName === "textarea" ? control.textContent! : control.getAttribute("value") ?? "");

export function setValue(control: Element, value: string): void {
  const type = typeOf(control);
  if (type === "file") {
    if (value !== "") throw new DOMException("the value of a file input can only be cleared", "InvalidStateError");
  } else if (isCheckable(control) || FIXED_TYPES.has(type)) control.setAttribute("value", value);
  else {
    values.set(control, value);
    carets.delete(control);
  }
}

export function caretOf(control: Element): [start: number, end: number] {
  const { length } = rawValue(control);
  const [start, end] = carets.get(control) ?? [length, length];
  return [Math.min(start, length), Math.min(end, length)];
}

export function setCaret(control: Element, start: number, end: number): void {
  const { length } = rawValue(control);
  const last = Math.min(end, length);
  carets.set(control, [Math.min(start, last), last]);
}

export const isChecked = (input: Element): boolean => checks.get(input) ?? input.hasAttribute("checked");

/** The checked radio buttons that checking this one turns off. */
export function rivals(input: Element): Element[] {
  const name = input.getAttribute("name");
  if (typeOf(input) !== "radio" || !name) return [];
  return [...rootOf(input).querySelectorAll("input")].filter((other) =>
    other !== input && typeOf(other) === "radio" && other.getAttribute("name") === name && formOf(other) === formOf(input) && isChecked(other));
}

export function setChecked(input: Element, checked: boolean): void {
  if (checked) for (const other of rivals(input)) checks.set(other, false);
  checks.set(input, checked);
}

export function selectOf(option: Element): HTMLSelectElement | null {
  const parent = option.parentElement?.localName === "optgroup" ? option.parentElement.parentElement : option.parentElement;
  return parent?.localName === "select" ? parent as HTMLSelectElement : null;
}

const optionsOf = (select: Element): HTMLOptionElement[] => [...select.querySelectorAll("option")].filter((option) => selectOf(option) === select);

/** Whether a user can pick several options. */
const isMultiple = (select: Element): boolean => select.hasAttribute("multiple");

export function selectedOf(select: Element): HTMLOptionElement[] {
  const options = optionsOf(select);
  const selected = options.filter((option) => selections.get(option) ?? option.hasAttribute("selected"));
  if (isMultiple(select)) return selected;
  if (selected.length > 0) return selected.slice(-1);
  // A drop-down always shows an option, unless a script cleared it.
  if (cleared.has(select) || Number(select.getAttribute("size")) > 1) return [];
  return options.filter((option) => !isOptionDisabled(option)).slice(0, 1);
}

/** The selects where a script assigned a value that no option has. */
const cleared = new WeakSet<Element>();

const isOptionDisabled = (option: Element): boolean =>
  option.hasAttribute("disabled") || option.parentElement?.localName === "optgroup" && option.parentElement.hasAttribute("disabled");

export function selectOptions(select: Element, chosen: readonly Element[]): void {
  for (const option of optionsOf(select)) selections.set(option, chosen.includes(option));
  if (chosen.length === 0) cleared.add(select);
  else cleared.delete(select);
}

/** The enabled options with these values, or else these labels. A string is one that is missing. */
export function findOptions(select: Element, wanted: readonly string[]): HTMLOptionElement[] | string {
  const options = optionsOf(select).filter((option) => !isOptionDisabled(option));
  const found: HTMLOptionElement[] = [];
  for (const text of wanted) {
    const option = options.find(({ value }) => value === text) ?? options.find((o) => labelOf(o) === text);
    if (!option) return text;
    found.push(option);
  }
  return found;
}

const labelOf = (option: Element): string => option.getAttribute("label") || textOf(option);
const textOf = (option: Element): string => option.textContent!.replace(/[\t\n\f\r ]+/g, " ").trim();

export const isControl = (element: Element): boolean => /^(button|input|select|textarea)$/.test(element.localName);

export function isDisabled(element: Element): boolean {
  if (element.localName === "option") return isOptionDisabled(element);
  if (!isControl(element) && element.localName !== "fieldset") return false;
  if (element.hasAttribute("disabled")) return true;
  for (let child = element, parent = element.parentElement; parent; child = parent, parent = parent.parentElement) {
    if (parent.localName !== "fieldset" || !parent.hasAttribute("disabled")) continue;
    // Controls in the legend can turn the rest of the fieldset on.
    if ([...parent.children].find(({ localName }) => localName === "legend") !== child) return true;
  }
  return false;
}

function rootOf(element: Element): ParentNode {
  let root: Node = element;
  while (root.parentNode) root = root.parentNode;
  return root as Node & ParentNode;
}

export function formOf(control: Element): HTMLFormElement | null {
  const id = control.getAttribute("form");
  if (id !== null && control.isConnected) {
    const form = control.ownerDocument.getElementById(id);
    return form?.localName === "form" ? form as HTMLFormElement : null;
  }
  for (let e = control.parentElement; e; e = e.parentElement) if (e.localName === "form") return e as HTMLFormElement;
  return null;
}

const controlsOf = (form: Element): HTMLElement[] =>
  [...rootOf(form).querySelectorAll<HTMLElement>(CONTROLS)].filter((control) => formOf(control) === form && typeOf(control) !== "image");

export const isSubmitter = (element: Element): boolean =>
  element.localName === "button" && typeOf(element) === "submit" || element.localName === "input" && /^(submit|image)$/.test(typeOf(element));

export function labeledControl(label: Element): HTMLElement | null {
  const id = label.getAttribute("for");
  const labelable = "button,input:not([type=hidden]),meter,output,progress,select,textarea";
  if (id === null) return label.querySelector<HTMLElement>(labelable);
  const element = label.ownerDocument.getElementById(id);
  return element?.matches(labelable) ? element : null;
}

function entriesOf(form: Element, submitter: Element | null): [string, string][] {
  const out: [string, string][] = [];
  for (const control of controlsOf(form)) {
    const name = control.getAttribute("name");
    if (!name || !isControl(control) || isDisabled(control)) continue;
    if (control.localName === "select") {
      for (const option of selectedOf(control)) if (!isOptionDisabled(option)) out.push([name, option.value]);
      continue;
    }
    if (isCheckable(control) && !isChecked(control)) continue;
    if (/^(submit|reset|button|file)$/.test(typeOf(control)) && control !== submitter) continue;
    out.push([name, valueOf(control)]);
  }
  return out;
}

function encodeForm(entries: [string, string][], enctype: string): { body: string; contentType: string } {
  if (enctype === "text/plain") return { body: entries.map(([name, value]) => `${name}=${value}\r\n`).join(""), contentType: enctype };
  if (enctype !== "multipart/form-data") {
    return { body: String(new URLSearchParams(entries)), contentType: "application/x-www-form-urlencoded" };
  }
  const boundary = `----FormBoundary${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  const escape = (name: string) => name.replace(/\r\n/g, "%0D%0A").replace(/"/g, "%22");
  const parts = entries.map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${escape(name)}"\r\n\r\n${value}\r\n`);
  return { body: `${parts.join("")}--${boundary}--\r\n`, contentType: `${enctype}; boundary=${boundary}` };
}

type Flag = "customError" | "valueMissing" | "typeMismatch" | "patternMismatch" | "rangeUnderflow" | "rangeOverflow";
const MESSAGES: Record<Exclude<Flag, "customError">, string> = {
  valueMissing: "Please fill out this field.", typeMismatch: "Please enter a valid value.",
  patternMismatch: "Please match the requested format.", rangeUnderflow: "The value is too low.", rangeOverflow: "The value is too high.",
};

const willValidate = (control: Element): boolean =>
  isControl(control) && !isDisabled(control) && !/^(hidden|reset|button)$/.test(typeOf(control)) && !control.hasAttribute("readonly");

function problems(control: Element): Flag[] {
  const out: Flag[] = [];
  if (customErrors.get(control)) out.push("customError");
  if (!willValidate(control)) return out;
  const type = typeOf(control);
  if (control.localName === "button" || FIXED_TYPES.has(type)) return out;
  const value = control.localName === "select" ? selectedOf(control)[0]?.value ?? "" : valueOf(control);
  if (control.hasAttribute("required")) {
    const missing = isCheckable(control) ? !isChecked(control) && rivals(control).length === 0 : value === "";
    if (missing) out.push("valueMissing");
  }
  if (value === "" || control.localName !== "input" || isCheckable(control)) return out;
  if (type === "url" && !URL.canParse(value)) out.push("typeMismatch");
  if (type === "email") {
    const addresses = control.hasAttribute("multiple") ? value.split(",").map((address) => address.trim()) : [value];
    if (!addresses.every((address) => /^[\w.!#$%&'*+/=?^`{|}~-]+@[a-z\d](-*[a-z\d])*(\.[a-z\d](-*[a-z\d])*)*$/i.test(address))) out.push("typeMismatch");
  }
  const pattern = control.getAttribute("pattern");
  if (pattern && TEXT_TYPES.has(type) && type !== "number") {
    try {
      if (!new RegExp(`^(?:${pattern})$`, "v").test(value)) out.push("patternMismatch");
    } catch {
      // Browsers ignore invalid patterns.
    }
  }
  if (type in FORMATS && type !== "color") {
    const compare = (limit: string) => (type === "number" || type === "range" ? Number(value) - Number(limit) : value.localeCompare(limit));
    const [min, max] = [control.getAttribute("min"), control.getAttribute("max")];
    if (min && sanitize(type, min) && compare(min) < 0) out.push("rangeUnderflow");
    if (max && sanitize(type, max) && compare(max) > 0) out.push("rangeOverflow");
  }
  return out;
}

/** Whether a control, or all of a form or fieldset, is valid. Undefined for other elements. */
export function isValid(element: Element): boolean | undefined {
  if (element.localName === "form") return controlsOf(element).every((control) => isValid(control) !== false);
  if (element.localName === "fieldset") return [...element.querySelectorAll(CONTROLS)].every((control) => control.localName === "fieldset" || isValid(control) !== false);
  return willValidate(element) ? problems(element).length === 0 : undefined;
}

/** What a page can do with a form, for the elements that submit one. */
export interface Forms {
  requestSubmit(form: HTMLFormElement, submitter: HTMLElement | null): void;
  reset(form: HTMLFormElement): void;
}

/** A list of elements that can also be read by name or id. */
function collection(elements: HTMLElement[]): HTMLElement[] {
  const namedItem = (name: string) => {
    const found = elements.filter((e) => name !== "" && (e.getAttribute("name") === name || e.id === name));
    if (found.length < 2) return found[0] ?? null;
    return Object.defineProperty([...found], "value", {
      get: () => { const chosen = found.find((e) => isCheckable(e) && isChecked(e)); return chosen ? valueOf(chosen) : ""; },
      set: (value: string) => { for (const e of found) if (isCheckable(e) && valueOf(e) === String(value)) setChecked(e, true); },
    });
  };
  const list = [...elements];
  define(list, "item", (index: number) => list[index] ?? null);
  define(list, "namedItem", namedItem);
  for (const element of elements) {
    for (const name of [element.getAttribute("name"), element.id]) if (name && !(name in list)) define(list, name, namedItem(name));
  }
  return list;
}

export function installControls(page: Page): Forms {
  const { win, document } = page;
  type Accessor<T> = { get(this: Element): T; set?(this: Element, value: never): void };
  const properties = (tags: string[], accessors: Record<string, Accessor<unknown>>) => {
    for (const tag of tags) {
      const proto = Object.getPrototypeOf(document.createElement(tag)) as object;
      for (const [name, accessor] of Object.entries(accessors)) Object.defineProperty(proto, name, { configurable: true, enumerable: true, ...accessor });
    }
  };
  const methods = (tags: string[], members: Record<string, unknown>) => {
    for (const tag of tags) {
      const proto = Object.getPrototypeOf(document.createElement(tag)) as object;
      for (const [name, value] of Object.entries(members)) define(proto, name, value);
    }
  };
  const string = (attribute: string): Accessor<string> => ({
    get() { return this.getAttribute(attribute) ?? ""; },
    set(value: unknown) { this.setAttribute(attribute, String(value)); },
  });
  const flag = (attribute: string): Accessor<boolean> => ({
    get() { return this.hasAttribute(attribute); },
    set(value: unknown) { this.toggleAttribute(attribute, !!value); },
  });
  const length = (attribute: string): Accessor<number> => ({
    get() { return /^\d+$/.test(this.getAttribute(attribute) ?? "") ? Number(this.getAttribute(attribute)) : -1; },
    set(value: unknown) { this.setAttribute(attribute, String(Number(value))); },
  });

  const fields = ["input", "textarea"];
  const controls = ["button", "input", "select", "textarea"];
  properties([...controls, "fieldset", "form", "output"], { name: string("name") });
  properties([...controls, "fieldset", "output"], { form: { get() { return formOf(this); } } });
  properties(["label"], {
    htmlFor: string("for"),
    control: { get() { return labeledControl(this); } },
    form: { get() { const control = labeledControl(this); return control && formOf(control); } },
  });
  properties(["fieldset", "optgroup"], { disabled: flag("disabled") });
  properties(["details"], { open: flag("open") });
  properties([...controls, "output"], {
    labels: { get() { return [...rootOf(this).querySelectorAll("label")].filter((label) => labeledControl(label) === this); } },
  });

  const assign = (control: Element, value: unknown) => setValue(control, value === null ? "" : String(value));
  properties(fields, {
    value: { get() { return valueOf(this); }, set(value: unknown) { assign(this, value); } },
    readOnly: flag("readonly"), required: flag("required"),
    placeholder: string("placeholder"), autocomplete: string("autocomplete"),
    maxLength: length("maxlength"), minLength: length("minlength"),
    selectionStart: {
      get() { return hasSelection(this) ? caretOf(this)[0] : null; },
      set(start: number) { setCaret(this, start, Math.max(start, caretOf(this)[1])); },
    },
    selectionEnd: {
      get() { return hasSelection(this) ? caretOf(this)[1] : null; },
      set(end: number) { setCaret(this, caretOf(this)[0], end); },
    },
    selectionDirection: { get() { return hasSelection(this) ? "none" : null; }, set() {} },
  });
  const hasSelection = (control: Element) => isTextControl(control) && !/^(email|number)$/.test(typeOf(control));
  methods(fields, {
    select(this: Element) { if (isTextControl(this)) setCaret(this, 0, Infinity); },
    setSelectionRange(this: Element, start: number, end: number) {
      if (!hasSelection(this)) throw new DOMException("the control has no selection", "InvalidStateError");
      setCaret(this, start, end);
    },
  });
  properties(["input"], {
    type: { get() { return typeOf(this); }, set(value: unknown) { this.setAttribute("type", String(value)); } },
    defaultValue: string("value"), defaultChecked: flag("checked"), multiple: flag("multiple"),
    checked: { get() { return isChecked(this); }, set(value: unknown) { setChecked(this, !!value); } },
    min: string("min"), max: string("max"), step: string("step"), pattern: string("pattern"), accept: string("accept"),
    files: { get() { return typeOf(this) === "file" ? [] : null; }, set() {} },
    valueAsNumber: {
      get() { return /^(number|range)$/.test(typeOf(this)) && valueOf(this) !== "" ? Number(valueOf(this)) : NaN; },
      set(value: number) { setValue(this, Number.isNaN(value) ? "" : String(value)); },
    },
  });
  properties(["button"], {
    type: { get() { return typeOf(this); }, set(value: unknown) { this.setAttribute("type", String(value)); } },
    value: string("value"),
  });
  properties(["textarea"], {
    type: { get() { return "textarea"; } },
    defaultValue: { get() { return this.textContent; }, set(value: unknown) { this.textContent = String(value); } },
  });

  const change = (option: Element, selected: boolean) => {
    const select = selectOf(option);
    if (!select || isMultiple(select)) selections.set(option, selected);
    else if (selected) selectOptions(select, [option]);
    else {
      selections.set(option, false);
      cleared.delete(select);
    }
  };
  properties(["option"], {
    value: { get() { return this.getAttribute("value") ?? textOf(this); }, set(value: unknown) { this.setAttribute("value", String(value)); } },
    text: { get() { return textOf(this); }, set(value: unknown) { this.textContent = String(value); } },
    label: { get() { return labelOf(this); }, set(value: unknown) { this.setAttribute("label", String(value)); } },
    selected: {
      get() {
        const select = selectOf(this);
        return select ? selectedOf(select).includes(this as HTMLOptionElement) : selections.get(this) ?? this.hasAttribute("selected");
      },
      set(value: unknown) { change(this, !!value); },
    },
    defaultSelected: flag("selected"),
    index: { get() { const select = selectOf(this); return select ? optionsOf(select).indexOf(this as HTMLOptionElement) : 0; } },
    form: { get() { const select = selectOf(this); return select && formOf(select); } },
  });
  properties(["select"], {
    value: {
      get() { return selectedOf(this)[0]?.value ?? ""; },
      set(value: unknown) { selectOptions(this, optionsOf(this).filter((option) => option.value === String(value)).slice(0, 1)); },
    },
    selectedIndex: {
      get() { const [first] = selectedOf(this); return first ? optionsOf(this).indexOf(first) : -1; },
      set(index: number) { selectOptions(this, optionsOf(this).filter((_, i) => i === Number(index))); },
    },
    options: { get() { return collection(optionsOf(this)); } },
    selectedOptions: { get() { return collection(selectedOf(this)); } },
    length: { get() { return optionsOf(this).length; } },
    type: { get() { return isMultiple(this) ? "select-multiple" : "select-one"; } },
    multiple: flag("multiple"), required: flag("required"),
  });

  methods(["select"], {
    add(this: Element, option: Element, before: Element | number | null = null) {
      const next = typeof before === "number" ? optionsOf(this)[before] ?? null : before;
      (next?.parentNode ?? this).insertBefore(option, next);
    },
    remove(this: Element, index?: number) {
      if (index === undefined) win.Element.prototype.remove.call(this);
      else optionsOf(this)[index]?.remove();
    },
  });
  define(win, "Option", function Option(text = "", value?: string, defaultSelected = false, selected = false) {
    const option = document.createElement("option");
    option.textContent = text;
    if (value !== undefined) option.value = value;
    option.defaultSelected = defaultSelected;
    if (selected) selections.set(option, true);
    return option;
  });
  Object.defineProperty(document, "forms", { configurable: true, get: () => collection([...document.querySelectorAll("form")]) });

  const invalid = (control: Element) => {
    if (!willValidate(control) || problems(control).length === 0) return false;
    control.dispatchEvent(new win.Event("invalid", { cancelable: true }));
    return true;
  };
  properties(controls, {
    willValidate: { get() { return willValidate(this); } },
    validity: {
      get() {
        const found = problems(this);
        const flags = Object.fromEntries([...Object.keys(MESSAGES), "customError", "tooLong", "tooShort", "stepMismatch", "badInput"]
          .map((name) => [name, found.includes(name as Flag)]));
        return { ...flags, valid: found.length === 0 };
      },
    },
    validationMessage: {
      get() {
        const [first] = willValidate(this) ? problems(this) : [];
        if (!first) return "";
        return first === "customError" ? customErrors.get(this)! : MESSAGES[first];
      },
    },
  });
  methods(controls, {
    checkValidity(this: Element) { return !invalid(this); },
    reportValidity(this: Element) { return !invalid(this); },
    setCustomValidity(this: Element, message: string) { customErrors.set(this, String(message)); },
  });

  const validate = (form: Element) => controlsOf(form).filter(invalid).length === 0;
  const submit = (form: Element, submitter: Element | null) => {
    const setting = (name: string) => submitter?.getAttribute(`form${name}`) ?? form.getAttribute(name) ?? "";
    const method = setting("method").toLowerCase();
    if (method === "dialog" || !form.isConnected) return;
    const action = new URL(setting("action") || document.URL, page.baseURL());
    if (page.info?.forms === false) {
      console.warn(`the form was not sent to ${address(action.href)}: the sandbox of the iframe does not allow it`);
      return;
    }
    const target = setting("target");
    const where = windowOf(page, target);
    const go = (url: string, request?: Partial<Navigation>) => {
      if (where !== "new" && leave(page, url, { ...request, ...(where === "other" && { target }) })) return;
      console.warn(`the form was not sent to ${address(action.href)}: it opens another window`);
    };
    const entries = entriesOf(form, submitter).map((pair) => pair.map((text) => text.replace(/\r\n?|\n/g, "\r\n")) as [string, string]);
    if (method === "post") go(action.href, encodeForm(entries, setting("enctype").toLowerCase()));
    else {
      action.search = String(new URLSearchParams(entries));
      go(action.href);
    }
  };
  const forms: Forms = {
    requestSubmit(form, submitter) {
      if (!form.isConnected) return;
      const unchecked = form.hasAttribute("novalidate") || submitter?.hasAttribute("formnovalidate");
      if (!unchecked && !validate(form)) return;
      if (form.dispatchEvent(new win.SubmitEvent("submit", { bubbles: true, cancelable: true, submitter }))) submit(form, submitter);
    },
    reset(form) {
      if (!form.dispatchEvent(new win.Event("reset", { bubbles: true, cancelable: true }))) return;
      for (const control of controlsOf(form)) {
        for (const state of [values, checks, carets]) state.delete(control);
        if (control.localName !== "select") continue;
        cleared.delete(control);
        for (const option of optionsOf(control)) selections.delete(option);
      }
    },
  };
  properties(["form"], {
    elements: { get() { return collection(controlsOf(this)); } },
    length: { get() { return controlsOf(this).length; } },
    action: {
      get() { const action = this.getAttribute("action"); return action && URL.canParse(action, page.baseURL()) ? new URL(action, page.baseURL()).href : action || document.URL; },
      set(value: unknown) { this.setAttribute("action", String(value)); },
    },
    method: {
      get() { return /^(post|dialog)$/i.exec(this.getAttribute("method") ?? "")?.[0].toLowerCase() ?? "get"; },
      set(value: unknown) { this.setAttribute("method", String(value)); },
    },
    target: string("target"), noValidate: flag("novalidate"),
  });
  methods(["form"], {
    submit(this: Element) { submit(this, null); },
    requestSubmit(this: HTMLFormElement, submitter: HTMLElement | null = null) {
      if (submitter && !isSubmitter(submitter)) throw new TypeError("the submitter is not a submit button");
      if (submitter && formOf(submitter) !== this) throw new DOMException("the submitter belongs to another form", "NotFoundError");
      forms.requestSubmit(this, submitter);
    },
    reset(this: HTMLFormElement) { forms.reset(this); },
    checkValidity(this: Element) { return validate(this); },
    reportValidity(this: Element) { return validate(this); },
  });
  installNamedControls(page);
  define(win, "FormData", class FormData extends EngineFormData {
    constructor(form?: HTMLFormElement, submitter: HTMLElement | null = null) {
      super();
      if (form === undefined) return;
      if (form?.localName !== "form") throw new TypeError("FormData needs a form");
      for (const [name, value] of entriesOf(form, submitter)) this.append(name, value);
    }
  });
  return forms;
}

/**
 * Makes form.email the control named email, for names that forms do not have.
 * linkedom looks for host in every node, which only shadow roots may have.
 */
function installNamedControls({ win, document }: Page): void {
  const proto = Object.getPrototypeOf(document.createElement("form")) as object;
  Object.setPrototypeOf(proto, new Proxy(Object.create(win.HTMLElement.prototype) as object, {
    get(target, key, form: unknown) {
      if (typeof key === "symbol" || key === "host" || key in target || (form as Element | undefined)?.localName !== "form") return Reflect.get(target, key, form);
      const { elements } = form as HTMLFormElement;
      return (/^\d+$/.test(key) ? elements[Number(key)] : elements.namedItem(key)) ?? undefined;
    },
  }));
}
