// Pseudo-classes that depend on the state of an element. linkedom's selectors
// only see attributes and throw for pseudo-classes they do not know.
import { isChecked, isValid } from "./controls.js";
import type { Focus } from "./focus.js";
import { define, ownerOf, type Page } from "./page.js";

const STATEFUL = /:(focus-visible|focus-within|focus|invalid|valid|hover|active)(?![\w-])/g;
const PREFIX = "-state-";

const wrapped = new WeakSet<object>();

export function installSelectors({ document }: Page, focus: Focus): void {
  const states: Record<string, (element: Element) => boolean> = {
    focus: (element) => element === focus.element,
    "focus-visible": (element) => element === focus.element,
    "focus-within": (element) => !!focus.element && element.contains(focus.element),
    valid: (element) => isValid(element) === true,
    invalid: (element) => isValid(element) === false,
  };
  const elements = ownerOf(document.createElement("div"), "hasAttribute")! as Element;
  const { hasAttribute } = elements;
  const answer = (element: Element, name: string): boolean => {
    if (name.startsWith(PREFIX)) return states[name.slice(PREFIX.length)]?.(element) ?? false;
    if (name === "checked" && element.localName === "input") return isChecked(element);
    if (name === "selected" && element.localName === "option") return (element as HTMLOptionElement).selected;
    return hasAttribute.call(element, name);
  };
  /** Answers for the state while a selector with such a pseudo-class is matched. */
  const current = function (this: Element, name: string) {
    // The state itself depends on what the attributes really are.
    elements.hasAttribute = hasAttribute;
    try {
      return answer(this, name);
    } finally {
      elements.hasAttribute = current;
    }
  };
  for (const node of [document, document.createElement("div"), document.createDocumentFragment()]) {
    for (const name of ["querySelector", "querySelectorAll", "matches", "closest"]) {
      const owner = ownerOf(node, name);
      if (!owner) continue;
      const original = Reflect.get(owner, name) as (selectors: string) => unknown;
      if (wrapped.has(original)) continue;
      const wrapper = function (this: Node, selectors: string) {
        const text = String(selectors).replace(STATEFUL, `[${PREFIX}$1]`);
        if (text === String(selectors) && !text.includes(":checked")) return original.call(this, selectors);
        elements.hasAttribute = current;
        try {
          return original.call(this, text);
        } finally {
          elements.hasAttribute = hasAttribute;
        }
      };
      wrapped.add(wrapper);
      define(owner, name, wrapper);
    }
  }
}
