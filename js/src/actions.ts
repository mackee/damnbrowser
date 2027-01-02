// What a user does to the page, for Page.Click and its siblings in Go.
import {
  caretOf, findOptions, formOf, type Forms, isDisabled, isSubmitter, isTextControl, rawValue, sanitize, selectOptions, setCaret, setValue, takesValue,
  typeOf,
} from "./controls.js";
import { type Focus, isEditingHost, isFocusable } from "./focus.js";
import type { Page } from "./page.js";

/**
 * Each action returns why it cannot happen yet, such as a missing element, or
 * an empty string once done. It throws if waiting cannot help.
 */
export interface Actions {
  click(target: Target): string;
  fill(target: Target, text: string): string;
  press(target: Target, key: string): string;
  select(target: Target, ...options: string[]): string;
}

/** A CSS selector, or a function that returns the element or why there is none. */
export type Target = string | (() => Element | string);

/** The keyCode of keys that do not type a character. */
const KEYS: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
};

function codeOf(key: string): string {
  if (key === " ") return "Space";
  if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`;
  if (/^\d$/.test(key)) return `Digit${key}`;
  return key in KEYS ? key : "";
}

export function createActions({ win, document }: Page, focus: Focus, forms: Forms): Actions {
  const DISABLED = "the element is disabled";
  let hovered: Element | undefined;

  const find = (target: Target): HTMLElement | string => {
    const element = typeof target === "function" ? target() : document.querySelector(target) ?? "no element matches";
    if (typeof element === "string") return element;
    return isDisabled(element) ? DISABLED : element as HTMLElement;
  };
  const ancestors = (element: Element | undefined): Element[] => {
    const out: Element[] = [];
    for (let e: Element | null = element ?? null; e; e = e.parentElement) out.push(e);
    return out;
  };

  const point = (element: Element, type: string, init: PointerEventInit = {}) => {
    const Class = type.startsWith("pointer") || type === "click" ? win.PointerEvent : win.MouseEvent;
    const enters = /(enter|leave)$/.test(type);
    return element.dispatchEvent(new Class(type, {
      bubbles: !enters, cancelable: !enters, composed: true, view: win, pointerId: 1, pointerType: "mouse", isPrimary: true, ...init,
    }));
  };
  const hover = (element: Element) => {
    if (hovered !== element) {
      const [before, after] = [ancestors(hovered?.isConnected ? hovered : undefined), ancestors(element)];
      const both = (kind: string, target: Element, relatedTarget: Element | null) => {
        for (const device of ["pointer", "mouse"]) point(target, device + kind, { relatedTarget });
      };
      const [from, to] = [before[0] ?? null, element];
      if (from) both("out", from, to);
      for (const e of before) if (!after.includes(e)) both("leave", e, to);
      both("over", to, from);
      for (const e of after.toReversed()) if (!before.includes(e)) both("enter", e, from);
      hovered = element;
    }
    for (const type of ["pointermove", "mousemove"]) point(element, type);
  };

  const input = (element: Element, inputType: string, data: string | null, change: () => void) => {
    const init = { bubbles: true, composed: true, view: win, inputType, data };
    if (!element.dispatchEvent(new win.InputEvent("beforeinput", { ...init, cancelable: true }))) return;
    change();
    element.dispatchEvent(new win.InputEvent("input", init));
  };
  /**
   * Changes the control past the page's own accessors, which React uses to tell its changes from the user's.
   * Text that replaces a selection counts as a change even if it is the same.
   */
  const edit = (control: Element, text: string, caret: number, inputType: string, data: string | null, replaces = false) => {
    if (text === rawValue(control) && !replaces) return;
    input(control, inputType, data, () => {
      setValue(control, text);
      setCaret(control, caret, caret);
      focus.edited = control;
    });
  };
  const limit = (control: Element, text: string, kept = 0) => {
    const max = control.getAttribute("maxlength") ?? "";
    return /^\d+$/.test(max) ? text.slice(0, Math.max(0, Number(max) - kept)) : text;
  };

  const type = (element: Element, text: string) => {
    if (isTextControl(element)) {
      if (element.hasAttribute("readonly")) return;
      const value = rawValue(element);
      const [start, end] = caretOf(element);
      const added = limit(element, text, value.length - (end - start));
      const inputType = text === "\n" ? "insertLineBreak" : "insertText";
      edit(element, value.slice(0, start) + added + value.slice(end), start + added.length, inputType, text === "\n" ? null : added, start !== end && added !== "");
    } else if (isEditingHost(element)) input(element, "insertText", text, () => element.append(text));
  };
  const erase = (element: Element, forward: boolean) => {
    if (!isTextControl(element) || element.hasAttribute("readonly")) return;
    const value = rawValue(element);
    let [start, end] = caretOf(element);
    if (start === end) [start, end] = forward ? [start, end + 1] : [Math.max(0, start - 1), end];
    edit(element, value.slice(0, start) + value.slice(end), start, forward ? "deleteContentForward" : "deleteContentBackward", null);
  };

  /** Submits the form of a text field as Enter does. */
  const submitImplicitly = (field: Element) => {
    const form = formOf(field);
    if (!form) return;
    const controls = [...document.querySelectorAll<HTMLElement>("button,input")].filter((control) => formOf(control) === form);
    const button = controls.find(isSubmitter);
    if (button) button.click();
    else if (controls.filter(takesValue).length === 1) forms.requestSubmit(form, null);
  };
  const tab = () => {
    const stops = [...document.querySelectorAll<HTMLElement>("*")].filter((e) => isFocusable(e) && !(Number(e.getAttribute("tabindex")) < 0));
    focus.move(stops[focus.element ? stops.indexOf(focus.element) + 1 : 0]);
  };
  const isButton = (element: Element) => /^(button|summary)$/.test(element.localName) || /^(submit|image|reset|button)$/.test(typeOf(element));

  const enter = (element: HTMLElement) => {
    if (element.localName === "textarea" || isEditingHost(element)) type(element, "\n");
    else if (isButton(element) || element.localName === "a") element.click();
    else if (element.localName === "input") {
      focus.commit();
      submitImplicitly(element);
    }
  };

  return {
    click(target) {
      const element = find(target);
      if (typeof element === "string") return element;
      hover(element);
      // A page that cancels pointerdown gets no mouse events until the button is up, and the focus stays.
      const mouse = point(element, "pointerdown", { buttons: 1 });
      if (mouse && point(element, "mousedown", { buttons: 1, detail: 1 })) focus.move(ancestors(element).find(isFocusable) as HTMLElement | undefined);
      point(element, "pointerup");
      if (mouse) point(element, "mouseup", { detail: 1 });
      // Pressing the button may have removed the element or disabled it.
      if (element.isConnected && !isDisabled(element)) point(element, "click", { detail: 1 });
      return "";
    },

    fill(target, text) {
      const element = find(target);
      if (typeof element === "string") return element;
      const editable = isEditingHost(element);
      if (!editable && !takesValue(element)) throw new TypeError(`a ${describe(element)} cannot be filled`);
      if (element.hasAttribute("readonly")) return "the element is read-only";
      if (!editable && text !== "" && sanitize(typeOf(element), text) === "") throw new TypeError(`${JSON.stringify(text)} is not a value of a ${describe(element)}`);
      focus.move(element);
      if (editable) {
        input(element, "insertText", text, () => { element.textContent = text; });
        return "";
      }
      const value = limit(element, sanitize(typeOf(element), text));
      edit(element, value, value.length, "insertText", value);
      // Pickers, unlike text fields, report the change at once.
      if (!isTextControl(element)) focus.commit();
      return "";
    },

    press(target, key) {
      if ([...key].length !== 1 && !(key in KEYS)) throw new TypeError(`unknown key ${JSON.stringify(key)}`);
      const element = find(target);
      if (typeof element === "string") return element;
      focus.move(element);
      const code = KEYS[key] ?? (/^[a-z\d ]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0);
      const fire = (name: string, keyCode: number) => {
        const target = focus.element ?? document.body;
        const charCode = name === "keypress" ? keyCode : 0;
        const init = { key, code: codeOf(key), keyCode, which: keyCode, charCode, bubbles: true, cancelable: true, composed: true, view: win };
        return target.dispatchEvent(new win.KeyboardEvent(name, init));
      };
      const types = key === "Enter" || !(key in KEYS);
      let proceeds = fire("keydown", code);
      if (proceeds && types) proceeds = fire("keypress", key === "Enter" ? 13 : key.codePointAt(0)!);
      const active = focus.element;
      if (proceeds) {
        if (key === "Tab") tab();
        else if (active && key === "Enter") enter(active);
        else if (active && (key === "Backspace" || key === "Delete")) erase(active, key === "Delete");
        else if (active && types) type(active, key);
      }
      const released = fire("keyup", code);
      const focused = focus.element;
      if (key === " " && proceeds && released && focused && focused === active && (isButton(focused) || /^(checkbox|radio)$/.test(typeOf(focused)))) focused.click();
      return "";
    },

    select(target, ...options) {
      const element = find(target);
      if (typeof element === "string") return element;
      if (element.localName !== "select") throw new TypeError(`a ${describe(element)} has no options`);
      if (options.length !== 1 && !element.hasAttribute("multiple")) throw new TypeError("the element takes exactly one option");
      const found = findOptions(element, options);
      if (typeof found === "string") return `no enabled option is ${JSON.stringify(found)}`;
      focus.move(element);
      const before = [...(element as HTMLSelectElement).selectedOptions];
      selectOptions(element, found);
      const after = [...(element as HTMLSelectElement).selectedOptions];
      if (before.length === after.length && before.every((option) => after.includes(option))) return "";
      element.dispatchEvent(new win.Event("input", { bubbles: true, composed: true }));
      element.dispatchEvent(new win.Event("change", { bubbles: true }));
      return "";
    },
  };

  function describe(element: Element): string {
    return element.localName === "input" ? `${typeOf(element)} input` : `${element.localName} element`;
  }
}
