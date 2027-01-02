// document.styleSheets and the sheets of style and link elements. Only the
// text of style elements is there to be read; damnbrowser loads no CSS files.
import { define, ownerOf, type Page } from "./page.js";

/** What linkedom's parser makes of CSS. */
type Rules = Pick<CSSStyleSheet, "cssRules" | "insertRule" | "deleteRule" | "addRule" | "removeRule"> & { media: MediaList | string };

/** How often scripts have changed rules, for layout.ts. */
let changes = 0;
export const sheetChanges = (): number => changes;

/**
 * The style sheet of an element. Parsing is slow, and many scripts only look
 * for a URL in document.styleSheets, so it waits until a script needs the rules.
 */
class Sheet {
  readonly type = "text/css";
  readonly parentStyleSheet = null;
  readonly ownerRule = null;
  readonly ownerNode: HTMLElement;
  #disabled = false;
  readonly #parse: (text: string) => Rules;
  readonly #text: string;
  readonly #media: Rules;
  #mediaText = "";
  #rules?: Rules;

  constructor(owner: HTMLElement, text: string, parse: (text: string) => Rules) {
    this.ownerNode = owner;
    this.#text = text;
    this.#parse = parse;
    this.#media = parse("");
  }

  get disabled(): boolean { return this.#disabled; }
  set disabled(value: boolean) {
    changes++;
    this.#disabled = Boolean(value);
  }
  #parsed(): Rules { return this.#rules ??= this.#parse(this.#text); }

  get href(): string | null {
    return this.ownerNode.localName === "link" ? (this.ownerNode as HTMLLinkElement).href : null;
  }
  get title(): string | null { return this.ownerNode.getAttribute("title") || null; }
  get media(): MediaList {
    const text = this.ownerNode.getAttribute("media") ?? "";
    if (text !== this.#mediaText) this.#media.media = this.#mediaText = text;
    return this.#media.media as MediaList;
  }
  set media(text: MediaList | string) { this.media.mediaText = String(text); }
  get cssRules(): CSSRuleList { return this.#parsed().cssRules; }
  get rules(): CSSRuleList { return this.cssRules; }
  /** For methods that change the rules. */
  #changing(): Rules {
    changes++;
    return this.#parsed();
  }
  insertRule(rule: string, index?: number): number { return this.#changing().insertRule(rule, index); }
  deleteRule(index: number): void { this.#changing().deleteRule(index); }
  addRule(selector?: string, style?: string, index?: number): number { return this.#changing().addRule(selector, style, index); }
  removeRule(index?: number): void { this.#changing().removeRule(index); }

  /** The CSS with the changes that scripts made to the rules. */
  toCSS(): string {
    if (!this.#rules) return this.#text;
    const css = serialize(this.#rules);
    // The parser drops what it does not know, so the original is better.
    return css === serialize(this.#parse(this.#text)) ? this.#text : css;
  }
}

const serialize = ({ cssRules }: Rules): string => [...cssRules].map(({ cssText }) => cssText).join("\n");

const isStyle = (element: Element): boolean => /^(text\/css)?$/i.test(element.getAttribute("type") ?? "");
const isSheetLink = (element: Element): boolean =>
  /(^|\s)stylesheet(\s|$)/i.test(element.getAttribute("rel") ?? "") && !!element.getAttribute("href") && !element.hasAttribute("disabled");

export function installSheets({ document }: Page): (element: Element) => Sheet | null {
  const styles = Object.getPrototypeOf(document.createElement("style")) as object;
  const links = Object.getPrototypeOf(document.createElement("link")) as object;
  const original = Object.getOwnPropertyDescriptor(ownerOf(styles, "sheet")!, "sheet")!.get!;
  const parse = (text: string): Rules => {
    const style = document.createElement("style");
    style.textContent = text;
    return original.call(style);
  };

  const sheets = new WeakMap<Element, { sheet: Sheet; text: string; first: Node | null; mark: unknown }>();
  const sheetOf = (element: Element): Sheet | null => {
    const isLink = element.localName === "link";
    if (!(isLink ? isSheetLink(element) : isStyle(element))) return null;
    const text = isLink ? "" : element.textContent!;
    const first = element.firstChild;
    // Assigning the content replaces the sheet, even if the text is the same.
    // Without text there is no node to tell, but linkedom has a new sheet then.
    const mark = isLink || text !== "" ? undefined : original.call(element);
    const known = sheets.get(element);
    if (known && known.text === text && known.first === first && known.mark === mark) return known.sheet;
    const sheet = new Sheet(element as HTMLElement, text, parse);
    sheets.set(element, { sheet, text, first, mark });
    return sheet;
  };

  for (const proto of [styles, links]) {
    Object.defineProperty(proto, "sheet", { configurable: true, get(this: Element) { return sheetOf(this); } });
    Object.defineProperty(proto, "media", {
      configurable: true,
      get(this: Element) { return this.getAttribute("media") ?? ""; },
      set(this: Element, value: unknown) { this.setAttribute("media", String(value)); },
    });
  }

  const list = createList(() =>
    [...document.querySelectorAll("style,link")].map(sheetOf).filter((sheet) => sheet !== null));
  Object.defineProperty(document, "styleSheets", { configurable: true, get: () => list });
  return sheetOf;
}

/** A list that always shows the current sheets, because scripts hold on to it. */
function createList(current: () => Sheet[]): object {
  const target = {};
  define(target, "item", (index: number) => current()[index] ?? null);
  define(target, Symbol.iterator, () => current().values());
  Object.defineProperty(target, "length", { configurable: true, get: () => current().length });
  const isIndex = (key: string | symbol): key is string => typeof key === "string" && /^\d+$/.test(key);
  return new Proxy(target, {
    get: (_, key) => (isIndex(key) ? current()[Number(key)] : Reflect.get(target, key)),
    has: (_, key) => (isIndex(key) ? Number(key) < current().length : key in target),
    ownKeys: () => [...current().keys()].map(String).concat(Reflect.ownKeys(target) as string[]),
    getOwnPropertyDescriptor(_, key) {
      if (!isIndex(key)) return Reflect.getOwnPropertyDescriptor(target, key);
      const value = current()[Number(key)];
      return value && { value, configurable: true, enumerable: true, writable: false };
    },
  });
}
