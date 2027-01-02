// The document as HTML that looks the same without its scripts. The HTML of the
// DOM alone lacks what scripts and users changed elsewhere: CSS rules, the state
// of form controls and shadow trees.
import { isCheckable, isChecked, selectedOf, selectOf, typeOf, valueOf } from "./controls.js";
import { define, type Page } from "./page.js";
import type { installSheets } from "./sheets.js";

const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/;
/** Elements that show nothing. They stay, without content, as selectors may count them. */
const EMPTY = /^(script|noscript|template|iframe|noembed|noframes)$/;
/** What a parser takes for one name. */
const NAME = /^[^\s"'<>/=\0]+$/;
const TAG = /^[a-z][^\s/>\0]*$/i;
/** The attribute with the index of an element in the array that the caller gets. */
const NUMBER = "data-damnbrowser-id";
const SVG = "http://www.w3.org/2000/svg";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "\xa0": "&nbsp;" };
const escape = (text: string): string => text.replace(/[&<>"\xa0]/g, (c) => ENTITIES[c]!);

export function installSnapshot({ win, document, baseURL }: Page, sheetOf: ReturnType<typeof installSheets>): (numbered?: Element[]) => string {
  // element.shadowRoot hides closed trees.
  const shadows = new WeakMap<Element, { root: ShadowRoot; mode: string }>();
  const { attachShadow } = win.Element.prototype;
  define(win.Element.prototype, "attachShadow", function (this: Element, init: ShadowRootInit) {
    const mode = String(init.mode);
    if (mode !== "open" && mode !== "closed") throw new TypeError(`invalid shadow root mode ${mode}`);
    const root = attachShadow.call(this, { mode });
    shadows.set(this, { root, mode });
    return root;
  });

  return (numbered) => {
    const base = document.querySelector("base[href]");
    const selected = new Map<Element, Set<Element>>();
    const isSelected = (option: Element): boolean => {
      const select = selectOf(option);
      if (!select) return option.hasAttribute("selected");
      if (!selected.has(select)) selected.set(select, new Set(selectedOf(select)));
      return selected.get(select)!.has(option);
    };

    const attributesOf = (element: Element): Map<string, string> => {
      const attributes = new Map([...element.attributes].map(({ name, value }) => [name, value]));
      const flag = (name: string, on: boolean) => { if (on) attributes.set(name, ""); else attributes.delete(name); };
      if (element === base) attributes.set("href", baseURL());
      if (element.localName === "option") flag("selected", isSelected(element));
      if (isCheckable(element)) flag("checked", isChecked(element));
      else if (element.localName === "input") {
        const value = valueOf(element);
        // A browser does not show passwords either.
        if (typeOf(element) === "password") attributes.set("value", "•".repeat(value.length));
        else if (value !== "" || attributes.has("value")) attributes.set("value", value);
      }
      if (/^(style|link)$/.test(element.localName)) {
        const sheet = sheetOf(element);
        const media = sheet?.disabled ? "not all" : sheet?.media.mediaText;
        if (media) attributes.set("media", media);
      }
      return attributes;
    };

    let out = "";
    // Strings are done; nodes still have to be written. The last one is next.
    // Pages can nest elements deeper than the engine can nest calls.
    const todo: (Node | string)[] = [document.documentElement];
    const push = (items: Iterable<Node | string>) => { todo.push(...[...items].reverse()); };

    const write = (element: Element) => {
      // Parsers ignore case, and scripts run in SVG too.
      const name = element.localName.toLowerCase();
      if (!TAG.test(name)) return push(element.childNodes);
      const isHTML = element.namespaceURI !== SVG;
      if (name === "script") {
        out += "<script></script>";
        return;
      }
      out += `<${element.localName}`;
      for (const [attribute, value] of attributesOf(element)) if (NAME.test(attribute)) out += ` ${attribute}="${escape(value)}"`;
      if (numbered) out += ` ${NUMBER}="${numbered.push(element) - 1}"`;
      out += ">";
      if (isHTML && VOID.test(name)) return;
      const end = `</${element.localName}>`;
      const shadow = shadows.get(element);
      if (shadow) push([`<template shadowrootmode="${shadow.mode}">`, ...shadow.root.childNodes, "</template>", ...element.childNodes, end]);
      else if (isHTML && name === "style") {
        const css = sheetOf(element)?.toCSS() ?? element.textContent!;
        out += css.replace(/<\/(?=style)/gi, "<\\/") + end;
      } else if (isHTML && name === "textarea") out += `\n${escape(valueOf(element))}${end}`;
      else if (name === "template" && element.hasAttribute("shadowrootmode")) push([...(element as HTMLTemplateElement).content.childNodes, end]);
      else if (isHTML && EMPTY.test(name)) out += end;
      else {
        // Parsers skip a newline at the start of pre.
        if (name === "pre" && element.textContent!.startsWith("\n")) out += "\n";
        push([...element.childNodes, end]);
        if (element === document.head && !base) out += `<base href="${escape(baseURL())}">`;
      }
    };

    while (todo.length > 0) {
      const next = todo.pop()!;
      if (typeof next === "string") out += next;
      else if (next.nodeType === 1) write(next as Element);
      else if (next.nodeType === 3) out += escape(next.nodeValue!);
    }
    return `${document.doctype ? "<!DOCTYPE html>" : ""}${out}`;
  };
}
