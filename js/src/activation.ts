// What clicks do to links, buttons, checkboxes, labels and details.
import { address } from "./address.js";
import { type Forms, formOf, isChecked, isCheckable, isControl, isDisabled, isSubmitter, isTextControl, labeledControl, rivals, setChecked, typeOf } from "./controls.js";
import type { Activation } from "./events.js";
import { URL } from "./intrinsics.js";
import type { Focus } from "./focus.js";
import { leave, windowOf } from "./navigation.js";
import { define, type Page } from "./page.js";
import { report } from "./report.js";

interface Parts {
  readonly forms: () => Forms;
  readonly focus: () => Focus;
}

const nothing: Activation = { run() {} };

/** Returns what a click on an element does, or undefined to ask its parent. */
export function createActivation(page: Page, { forms, focus }: Parts): (element: Element) => Activation | undefined {
  const { win } = page;
  /** Labels whose control is being clicked. The click may bubble to them. */
  const labels = new WeakSet<Element>();

  const check = (input: Element): Activation => {
    const changed = typeOf(input) === "checkbox" || !isChecked(input);
    return {
      prepare() {
        const before = isChecked(input);
        const others = rivals(input);
        setChecked(input, typeOf(input) === "radio" || !before);
        return () => {
          setChecked(input, before);
          for (const other of others) setChecked(other, true);
        };
      },
      run() {
        if (!changed || !input.isConnected) return;
        input.dispatchEvent(new win.Event("input", { bubbles: true, composed: true }));
        input.dispatchEvent(new win.Event("change", { bubbles: true }));
      },
    };
  };

  return (element) => {
    const { localName } = element;
    if (isControl(element)) {
      if (isDisabled(element)) return nothing;
      if (isCheckable(element)) return check(element);
      const form = formOf(element);
      if (form && isSubmitter(element)) return { run: () => forms().requestSubmit(form, element as HTMLElement) };
      if (form && typeOf(element) === "reset") return { run: () => forms().reset(form) };
      return nothing;
    }
    if ((localName === "a" || localName === "area") && element.hasAttribute("href")) return { run: () => follow(page, element) };
    if (localName === "label") {
      const control = labeledControl(element);
      if (!control || labels.has(element)) return undefined;
      return {
        run() {
          if (isTextControl(control) || control.localName === "select") focus().move(control);
          labels.add(element);
          control.click();
          labels.delete(element);
        },
      };
    }
    if (localName === "summary" && element.parentElement?.localName === "details") {
      const details = element.parentElement;
      return {
        run() {
          details.toggleAttribute("open");
          details.dispatchEvent(new win.Event("toggle"));
        },
      };
    }
    return undefined;
  };
}

function follow(page: Page, link: Element): void {
  const { win, baseURL, info } = page;
  const href = link.getAttribute("href")!.trim();
  if (/^javascript:/i.test(href)) {
    if (info?.scripting === false) return;
    const code = href.slice("javascript:".length);
    report(() => (0, eval)(decodeURIComponent(code)));
    return;
  }
  const target = link.getAttribute("target") ?? "";
  const where = link.hasAttribute("download") ? "new" : windowOf(page, target);
  const known = where === "other" && URL.canParse(href, baseURL()) && leave(page, new URL(href, baseURL()).href, { target });
  if (known) return;
  if (where !== "own") {
    console.warn(`the link to ${address(href, baseURL())} was not followed: it opens another window or a file`);
    return;
  }
  if (URL.canParse(href, baseURL()) && /^https?:$/.test(new URL(href, baseURL()).protocol)) win.location.assign(href);
}

export function installClick({ win }: Page): void {
  define(win.HTMLElement.prototype, "click", function (this: HTMLElement) {
    if (isControl(this) && isDisabled(this)) return;
    this.dispatchEvent(new win.PointerEvent("click", { bubbles: true, cancelable: true, composed: true, view: win }));
  });
}
