// Finds elements as a user would describe them, and compares them with what a
// test expects. This is a bundle of its own, which the Go package damntest adds
// to the pages it opens, so it only relies on what every page offers.

/** A step narrows down the elements that the steps before it found. */
export type Step =
  | { by: "css"; value: string }
  | { by: "testid" | "text" | "label" | "placeholder" | "title" | "alt"; value: string; exact?: boolean }
  | { by: "role"; value: string; name?: string; exact?: boolean }
  | { by: "hasText"; value: string; exact?: boolean }
  | { by: "has"; chain: Step[] }
  | { by: "nth"; index: number };

export interface Locators {
  find(chain: Step[]): Element[];
  /** The only element that matches, or why there is none. Throws if there are several. */
  one(chain: Step[]): Element | string;
  /** Runs an action on the visible element that matches. Returns why it cannot happen yet, or an empty string. */
  act(chain: Step[], action: (target: () => Element | string) => string): string;
  /** Returns "=" and the result of the function for the element that matches, or why there is none. */
  call(chain: Step[], of: (element: Element) => unknown): string;
  /** Returns an empty string if the element is as expected, or else what it is. */
  expect(chain: Step[], what: string, want?: string, name?: string): string;
  /** The text of the page, for messages. */
  text(): string;
}

const SKIPPED = /^(script|style|noscript|template|head|title)$/;
const INLINE = /^(a|abbr|b|bdi|bdo|cite|code|data|em|font|i|img|kbd|label|mark|q|s|samp|small|span|strong|sub|sup|svg|time|u|var)$/;
const LABELABLE = /^(button|input|meter|output|progress|select|textarea)$/;
/** Roles whose name comes from their content. */
const NAMED_BY_CONTENT =
  /^(button|cell|checkbox|columnheader|gridcell|heading|link|menuitem|menuitemcheckbox|menuitemradio|option|radio|row|rowheader|switch|tab|tooltip|treeitem)$/;

const TAG_ROLES: Record<string, string> = {
  article: "article", aside: "complementary", button: "button", datalist: "listbox", dd: "definition", dialog: "dialog", dt: "term", fieldset: "group",
  figure: "figure", h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading", hr: "separator", li: "listitem",
  main: "main", math: "math", menu: "list", meter: "meter", nav: "navigation", ol: "list", optgroup: "group", option: "option", output: "status",
  p: "paragraph", progress: "progressbar", summary: "button", table: "table", tbody: "rowgroup", td: "cell", textarea: "textbox", tfoot: "rowgroup",
  thead: "rowgroup", tr: "row", ul: "list",
};
const INPUT_ROLES: Record<string, string> = {
  button: "button", checkbox: "checkbox", file: "button", hidden: "", image: "button", number: "spinbutton", radio: "radio", range: "slider",
  reset: "button", search: "searchbox", submit: "button",
};

const normalize = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
const quote = (text: string | null) => JSON.stringify(text);

/** Whether text contains want in any case, or equals it. */
function matches(text: string | null | undefined, want: string, exact?: boolean): boolean {
  if (exact) return normalize(text) === normalize(want);
  return normalize(text).toLowerCase().includes(normalize(want).toLowerCase());
}

const typeOf = (element: Element) => (element.getAttribute("type") ?? "text").toLowerCase();
const isButtonInput = (element: Element) => element.localName === "input" && /^(button|reset|submit)$/.test(typeOf(element));
/** The children of an element, including those in its open shadow tree. */
const childrenOf = (node: Node): Node[] => [...((node as Element).shadowRoot?.childNodes ?? []), ...node.childNodes];
const parentOf = (element: Element): Element | null => element.parentElement ?? (element.getRootNode() as ShadowRoot).host ?? null;
const isElement = (node: Node): node is Element => node.nodeType === 1;
const isText = (node: Node): node is Text => node.nodeType === 3;

function descendants(root: Element): Element[] {
  const out: Element[] = [];
  const visit = (node: Node) => {
    for (const child of childrenOf(node)) {
      if (!isElement(child)) continue;
      out.push(child);
      visit(child);
    }
  };
  visit(root);
  return out;
}

function hides(element: Element, inside: Element | undefined): boolean {
  if (element.hasAttribute("hidden") || SKIPPED.test(element.localName)) return true;
  if (element.localName === "input" && typeOf(element) === "hidden") return true;
  if (element.localName === "dialog" && !element.hasAttribute("open")) return true;
  if (element.localName === "details" && !element.hasAttribute("open") && inside && inside.localName !== "summary") return true;
  return /(^|;)\s*display\s*:\s*none/i.test(element.getAttribute("style") ?? "");
}

/** There is no layout and no cascade, so only what the elements themselves say counts. */
export function isVisible(element: Element): boolean {
  if (!element.isConnected) return false;
  let visibility: string | undefined;
  let inside: Element | undefined;
  for (let e: Element | null = element; e; inside = e, e = parentOf(e)) {
    if (hides(e, inside)) return false;
    visibility ??= /(?:^|;)\s*visibility\s*:\s*([a-z]+)/i.exec(e.getAttribute("style") ?? "")?.[1]?.toLowerCase();
  }
  return visibility !== "hidden" && visibility !== "collapse";
}

function isDisabled(element: Element): boolean {
  if (element.getAttribute("aria-disabled") === "true") return true;
  return element.matches(":disabled, [disabled]:is(button, input, select, textarea, option, optgroup, fieldset)")
    || LABELABLE.test(element.localName) && inDisabledFieldset(element);
}
function inDisabledFieldset(element: Element): boolean {
  let child = element;
  for (let parent = element.parentElement; parent; child = parent, parent = parent.parentElement) {
    if (parent.localName !== "fieldset" || !parent.hasAttribute("disabled")) continue;
    if ([...parent.children].find((e) => e.localName === "legend") !== child) return true;
  }
  return false;
}

const checkedOf = (element: Element): boolean | undefined => {
  if (element.localName === "input" && /^(checkbox|radio)$/.test(typeOf(element))) return (element as HTMLInputElement).checked;
  const state = element.getAttribute("aria-checked");
  return state === null ? undefined : state === "true";
};

export function roleOf(element: Element): string {
  const own = normalize(element.getAttribute("role")).split(" ")[0];
  if (own) return own;
  const tag = element.localName;
  switch (tag) {
    case "a":
    case "area":
      return element.hasAttribute("href") ? "link" : "";
    case "img":
      return element.getAttribute("alt") === "" ? "presentation" : "img";
    case "input":
      if (element.hasAttribute("list") && /^(email|search|tel|text|url)$/.test(typeOf(element))) return "combobox";
      return INPUT_ROLES[typeOf(element)] ?? "textbox";
    case "select":
      return element.hasAttribute("multiple") || Number(element.getAttribute("size")) > 1 ? "listbox" : "combobox";
    case "th":
      return element.getAttribute("scope") === "row" ? "rowheader" : "columnheader";
    case "header":
    case "footer":
      if (element.closest("article, aside, main, nav, section")) return "";
      return tag === "header" ? "banner" : "contentinfo";
    case "form":
    case "section":
      if (!element.hasAttribute("aria-label") && !element.hasAttribute("aria-labelledby")) return "";
      return tag === "form" ? "form" : "region";
    default:
      return TAG_ROLES[tag] ?? "";
  }
}

export function createLocators(document: Document): Locators {
  // What is known while one chain is evaluated.
  let texts = new Map<Element, string>();
  let labels: Map<Element, Element[]> | undefined;

  const textOf = (element: Element): string => {
    let text = texts.get(element);
    if (text === undefined) {
      text = isButtonInput(element) ? (element as HTMLInputElement).value : "";
      if (!SKIPPED.test(element.localName)) for (const n of childrenOf(element)) text += isText(n) ? n.data : isElement(n) ? textOf(n) : "";
      texts.set(element, text);
    }
    return text;
  };
  const labelsOf = (element: Element): Element[] => {
    if (!labels) {
      labels = new Map();
      for (const label of document.querySelectorAll("label")) {
        const id = label.getAttribute("for");
        const target = id === null ? descendants(label).find((e) => LABELABLE.test(e.localName)) : document.getElementById(id);
        if (target) labels.set(target, [...(labels.get(target) ?? []), label]);
      }
    }
    return labels.get(element) ?? [];
  };
  const labelledBy = (element: Element): Element[] =>
    normalize(element.getAttribute("aria-labelledby")).split(" ").flatMap((id) => (id && document.getElementById(id)) || []);

  const contentOf = (element: Element): string => {
    let out = "";
    for (const n of childrenOf(element)) {
      if (isText(n)) out += n.data;
      if (!isElement(n) || n.getAttribute("aria-hidden") === "true" || hides(n, undefined)) continue;
      const text = n.getAttribute("aria-label") || (n.localName === "img" ? n.getAttribute("alt") : contentOf(n)) || "";
      out += INLINE.test(n.localName) ? text : ` ${text} `;
    }
    return out;
  };
  const nameOf = (element: Element): string => {
    const by = labelledBy(element);
    if (by.length) return normalize(by.map((e) => e.getAttribute("aria-label") || contentOf(e)).join(" "));
    const caption: Record<string, string> = { fieldset: "legend", figure: "figcaption", table: "caption" };
    const part = [...element.children].find((e) => e.localName === caption[element.localName]);
    return normalize(element.getAttribute("aria-label"))
      || normalize(labelsOf(element).map(contentOf).join(" "))
      || normalize(isButtonInput(element) ? (element as HTMLInputElement).value : "")
      || normalize(part && contentOf(part))
      || normalize(NAMED_BY_CONTENT.test(roleOf(element)) ? contentOf(element) : "")
      || normalize(element.getAttribute("alt"))
      || normalize(element.getAttribute("title"))
      || normalize(element.getAttribute("placeholder"));
  };

  /** The elements whose text matches, without those around them. */
  const innermost = (root: Element, test: (text: string) => boolean): Element[] => {
    const out: Element[] = [];
    const visit = (element: Element): boolean => {
      if (SKIPPED.test(element.localName)) return false;
      let inner = false;
      for (const n of childrenOf(element)) if (isElement(n) && visit(n)) inner = true;
      if (inner) return true;
      if (!test(textOf(element))) return false;
      out.push(element);
      return true;
    };
    for (const n of childrenOf(root)) if (isElement(n)) visit(n);
    return out;
  };

  const ATTRIBUTES = { testid: "data-testid", placeholder: "placeholder", title: "title", alt: "alt" };
  const apply = (found: Element[], step: Step): Element[] => {
    switch (step.by) {
      case "css":
        return found.flatMap((e) => [...(e === document.documentElement ? document : e).querySelectorAll(step.value)]);
      case "text":
        return found.flatMap((e) => innermost(e, (text) => matches(text, step.value, step.exact)));
      case "label":
        return found.flatMap(descendants).filter((e) =>
          [...labelsOf(e), ...labelledBy(e)].some((label) => matches(textOf(label), step.value, step.exact))
          || e.hasAttribute("aria-label") && matches(e.getAttribute("aria-label"), step.value, step.exact));
      case "role":
        return found.flatMap(descendants).filter((e) => roleOf(e) === step.value && isVisible(e) && !isAriaHidden(e)
          && (step.name === undefined || matches(nameOf(e), step.name, step.exact)));
      case "hasText":
        return found.filter((e) => matches(textOf(e), step.value, step.exact));
      case "has":
        return found.filter((e) => run(step.chain, e).length > 0);
      case "nth": {
        const element = found.at(step.index);
        return element ? [element] : [];
      }
      default: {
        const name = ATTRIBUTES[step.by];
        return found.flatMap(descendants).filter((e) => e.hasAttribute(name) && matches(e.getAttribute(name), step.value, step.exact || step.by === "testid"));
      }
    }
  };
  const isAriaHidden = (element: Element) => {
    for (let e: Element | null = element; e; e = parentOf(e)) if (e.getAttribute("aria-hidden") === "true") return true;
    return false;
  };
  /** Elements below several of the found ones are only counted once. */
  const run = (chain: Step[], root: Element) => chain.reduce((found, step) => [...new Set(apply(found, step))], [root]);

  const find = (chain: Step[]) => {
    texts = new Map();
    labels = undefined;
    return run(chain, document.documentElement);
  };
  const one = (chain: Step[]) => {
    const found = find(chain);
    if (found.length > 1) {
      const some = found.slice(0, 5).map((e) => `\n  ${e.outerHTML.slice(0, 120)}`).join("");
      throw new Error(`${found.length} elements match:${some}${found.length > 5 ? "\n  ..." : ""}`);
    }
    return found[0] ?? "no element matches";
  };

  const STATES: Record<string, (element: Element) => string> = {
    visible: (e) => isVisible(e) ? "" : "the element is hidden",
    enabled: (e) => isDisabled(e) ? "the element is disabled" : "",
    disabled: (e) => isDisabled(e) ? "" : "the element is enabled",
    checked: (e) => checkedOf(e) ? "" : checkedOf(e) === undefined ? "the element cannot be checked" : "the element is not checked",
    unchecked: (e) => checkedOf(e) === false ? "" : checkedOf(e) ? "the element is checked" : "the element cannot be checked",
    focused: (e) => (e.getRootNode() as Document).activeElement === e ? "" : "the element is not focused",
  };
  const expect = (chain: Step[], what: string, want = "", name = ""): string => {
    if (what === "count") {
      const count = find(chain).length;
      return String(count) === want ? "" : `the count is ${count}`;
    }
    const element = one(chain);
    if (what === "hidden") return typeof element === "string" || !isVisible(element) ? "" : "the element is visible";
    if (typeof element === "string") return element;
    const state = STATES[what];
    if (state) return state(element);
    const is = (got: string | null, equal: boolean) => equal ? "" : `the ${name || what} is ${quote(got)}`;
    switch (what) {
      case "text":
        return is(normalize(textOf(element)), normalize(textOf(element)) === normalize(want));
      case "contained text":
        return normalize(textOf(element)).includes(normalize(want)) ? "" : `the text is ${quote(normalize(textOf(element)))}`;
      case "value": {
        const { value } = element as HTMLInputElement;
        if (value === undefined) throw new TypeError(`a ${element.localName} element has no value`);
        return is(value, value === want);
      }
      case "attribute":
        return is(element.getAttribute(name), element.getAttribute(name) === want);
      default:
        throw new TypeError(`unknown expectation ${quote(what)}`);
    }
  };

  const act: Locators["act"] = (chain, action) => action(() => {
    const element = one(chain);
    return typeof element === "string" || isVisible(element) ? element : "the element is hidden";
  });
  const call: Locators["call"] = (chain, of) => {
    const element = one(chain);
    return typeof element === "string" ? element : `=${of(element)}`;
  };

  const text = () => {
    texts = new Map();
    return normalize(document.body && contentOf(document.body));
  };
  return { find, one, act, call, expect, text };
}
