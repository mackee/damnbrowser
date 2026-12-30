import { isControl, isDisabled, typeOf } from "./controls.js";
import { define, type Page } from "./page.js";

export function isFocusable(element: Element): boolean {
  if (isDisabled(element)) return false;
  if (isControl(element)) return typeOf(element) !== "hidden";
  if (/^(a|area)$/.test(element.localName) && element.hasAttribute("href")) return true;
  if (element.localName === "summary") return element.parentElement?.localName === "details";
  return element.hasAttribute("tabindex") || isEditingHost(element);
}

export const isEditingHost = (element: Element): boolean => /^(true|plaintext-only|)$/i.test(element.getAttribute("contenteditable") ?? "false");

/** Which element has the focus. */
export class Focus {
  readonly #page: Page;
  #element: HTMLElement | undefined;
  /** The focused control if a user changed it and no change event told so yet. */
  edited: Element | undefined;

  constructor(page: Page) {
    this.#page = page;
    const { win, document } = page;
    const focus = this;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => focus.element ?? document.body });
    define(win.HTMLElement.prototype, "focus", function (this: HTMLElement) { focus.move(this); });
    define(win.HTMLElement.prototype, "blur", function (this: HTMLElement) { if (focus.element === this) focus.move(undefined); });
    Object.defineProperty(win.HTMLElement.prototype, "tabIndex", {
      configurable: true,
      get(this: HTMLElement) {
        const index = Number.parseInt(this.getAttribute("tabindex") ?? "", 10);
        if (!Number.isNaN(index)) return index;
        return isFocusable(this) || isControl(this) ? 0 : -1;
      },
      set(this: HTMLElement, index: unknown) { this.setAttribute("tabindex", String(Number(index) || 0)); },
    });
  }

  get element(): HTMLElement | undefined {
    return this.#element?.isConnected ? this.#element : undefined;
  }

  /** Focuses the element, or nothing. Elements that cannot have it are ignored. */
  move(to: HTMLElement | undefined): void {
    const from = this.element;
    if (from === to || to && (!to.isConnected || !isFocusable(to))) return;
    if (from) {
      this.commit();
      this.#element = undefined;
      this.#fire(from, "blur", to);
      this.#fire(from, "focusout", to);
      // A listener may have moved the focus elsewhere.
      if (this.#element) return;
    }
    this.#element = to;
    if (!to) return;
    this.#fire(to, "focus", from);
    if (this.#element === to) this.#fire(to, "focusin", from);
  }

  /** Fires the change event for what a user typed. */
  commit(): void {
    const { edited } = this;
    this.edited = undefined;
    edited?.dispatchEvent(new this.#page.win.Event("change", { bubbles: true }));
  }

  #fire(element: Element, type: string, relatedTarget: Element | undefined): void {
    const { win } = this.#page;
    element.dispatchEvent(new win.FocusEvent(type, { bubbles: type.startsWith("focus") && type !== "focus", composed: true, view: win, relatedTarget: relatedTarget ?? null }));
  }
}
