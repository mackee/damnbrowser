import * as fc from "fast-check";
import { expect, test, vi } from "vitest";
import { openPage, tick } from "./page.js";

const PARTS = ["href", "origin", "pathname", "search", "hash", "host", "hostname", "port", "protocol"] as const;
const parts = (o: URL | Location) => Object.fromEntries(PARTS.map((p) => [p, o[p]]));

test("location agrees with URL", async () => {
  const step = fc.oneof(
    fc.record({ part: fc.constantFrom("pathname" as const, "search" as const, "hash" as const, "port" as const), value: fc.oneof(fc.string(), fc.constantFrom("", "?a=b", "#x", "8080", "/p/q")) }),
    fc.record({ part: fc.constant("href" as const), value: fc.oneof(fc.webPath(), fc.webUrl(), fc.constantFrom("", "../up", "#only", "?q")) }),
  );
  let { win, navigate } = openPage();
  const start = win.location.href;
  await fc.assert(fc.property(fc.array(step, { maxLength: 5 }), (steps) => {
    let model = new URL(start);
    ({ win, navigate } = openPage());
    for (const { part, value } of steps) {
      if (part === "href" && !URL.canParse(value, model)) {
        expect(() => { win.location.href = value; }).toThrow(expect.objectContaining({ name: "SyntaxError" }));
        continue;
      }
      if (part === "href") model = new URL(value, model);
      else model[part] = value;
      const from = win.location.href;
      win.location[part] = value;
      // Within a document only the fragment changes. The host loads others.
      if (from.split("#")[0] !== model.href.split("#")[0] || !model.href.includes("#")) {
        if (/^https?:/.test(model.href)) expect(navigate).toHaveBeenLastCalledWith({ url: model.href, from, replace: from === model.href });
        expect(win.location.href).toBe(from);
        ({ win, navigate } = openPage("", { url: model.href }));
      }
      expect(parts(win.location)).toEqual(parts(model));
      expect(String(win.location)).toBe(model.href);
      expect([win.document.URL, win.document.documentURI, win.document.baseURI]).toEqual([model.href, model.href, model.href]);
    }
  }));
});

test("pushState and traversal", async () => {
  const { win } = openPage();
  const popstate = vi.fn();
  win.addEventListener("popstate", (e) => popstate(e.state, win.location.pathname));
  const state = { n: 1 };
  win.history.pushState(state, "", "one");
  state.n = 2;
  expect(win.history.state).toEqual({ n: 1 });
  expect([win.location.pathname, win.history.length]).toEqual(["/dir/one", 2]);
  win.history.replaceState("r", "", "/two");
  win.history.pushState(null, "");
  expect([win.location.pathname, win.history.length, win.history.state]).toEqual(["/two", 3, null]);
  win.history.back();
  win.history.back();
  await tick();
  expect(popstate.mock.calls.at(-1)).toEqual([null, "/dir/page"]);
  win.history.back();
  win.history.go(9);
  await tick();
  expect(popstate).toHaveBeenCalledTimes(2);
  win.history.forward();
  expect(win.history.state).toBe("r");
});

test("pushState refuses another origin and an invalid URL", () => {
  const { win } = openPage();
  for (const url of ["https://other.example/", "http://example.com/", "https://["]) {
    for (const method of ["pushState", "replaceState"] as const) {
      expect(() => win.history[method](null, "", url)).toThrow(expect.objectContaining({ name: "SecurityError" }));
    }
  }
  expect(win.history.length).toBe(1);
  expect(win.location.href).toBe("https://example.com/dir/page?q=1");
});

test("hashchange follows a changed fragment only", async () => {
  const { win } = openPage();
  const change = vi.fn();
  win.addEventListener("hashchange", (e) => change(e.oldURL, e.newURL));
  const [page] = win.location.href.split("#");
  win.location.hash = "a";
  expect(change).not.toHaveBeenCalled();
  await tick();
  expect(change.mock.calls).toEqual([[page, `${page}#a`]]);
  win.location.hash = "#a";
  await tick();
  expect(change).toHaveBeenCalledOnce();
  expect(win.history.length).toBe(2);
  win.location.replace("#c");
  await tick();
  expect(change).toHaveBeenCalledTimes(2);
  expect(win.history.length).toBe(2);
  win.history.pushState(null, "", "#d");
  await tick();
  expect(change).toHaveBeenCalledTimes(2);
  win.history.back();
  await tick();
  expect(change.mock.calls.at(-1)).toEqual([`${page}#d`, `${page}#c`]);
});

test("base sets what relative URLs refer to", () => {
  const { win, document } = openPage(`<base href="/base/">`);
  expect(document.baseURI).toBe("https://example.com/base/");
  win.history.pushState(null, "", "x");
  expect(win.location.pathname).toBe("/base/x");
  win.history.pushState(null, "", "");
  expect(win.location.pathname).toBe("/base/x");
  document.querySelector("base")!.setAttribute("href", "https://[");
  expect(document.baseURI).toBe(win.location.href);
  expect(document.referrer).toBe("");
  expect(win.history.scrollRestoration).toBe("auto");
});

test("location can be enumerated and is the document's", () => {
  const { win, document } = openPage();
  expect(document.location).toBe(win.location);
  expect(Object.keys(win.location)).toEqual(expect.arrayContaining([...PARTS, "assign", "replace", "reload"]));
});

test("traversal without a changed fragment fires popstate only", async () => {
  const { win } = openPage();
  const change = vi.fn();
  win.addEventListener("hashchange", change);
  win.history.pushState(null, "", "/a");
  win.history.back();
  await tick();
  expect(change).not.toHaveBeenCalled();
});

test("ways to other documents", async () => {
  const { win, navigate } = openPage("", { carried: { entries: [{ state: 1, href: "https://example.com/a#x" }, { state: 2, href: "https://example.com/b" }], index: 1, before: 2, after: 1 } });
  const popstate = vi.fn();
  win.addEventListener("popstate", popstate);
  const from = "https://example.com/b";
  const asked = (go: () => void) => {
    navigate.mockClear();
    go();
    return navigate.mock.calls.map(([{ from, ...request }]) => (expect(from).toBe(win.location.href), request));
  };
  expect([win.location.href, win.history.state, win.history.length]).toEqual([from, 2, 5]);
  expect(asked(() => win.location.replace("/c"))).toEqual([{ url: "https://example.com/c", replace: true }]);
  expect(asked(() => win.location.assign("/b"))).toEqual([{ url: from, replace: true }]);
  for (const reload of [() => win.location.reload(), () => win.history.go(0), () => win.history.go()]) {
    expect(asked(reload)).toEqual([{ url: from, reload: true }]);
  }
  expect(asked(() => win.history.go(-3))).toEqual([{ delta: -2 }]);
  expect(asked(() => win.history.go(-2))).toEqual([{ delta: -1 }]);
  expect(asked(() => win.history.forward())).toEqual([{ delta: 1 }]);
  expect(asked(() => { win.history.go(-4); win.history.go(2); })).toEqual([]);
  await tick();
  expect(popstate).not.toHaveBeenCalled();
  expect(asked(() => win.history.back())).toEqual([]);
  expect(asked(() => win.history.go(2))).toEqual([{ delta: 1 }]);
  win.history.pushState(null, "", "/d");
  expect([win.history.length, asked(() => win.history.forward())]).toEqual([4, []]);
});

test("only http and https lead to other documents", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { win, navigate } = openPage();
  for (const url of ["mailto:a@b", "about:blank", "javascript:0", "xhttp://a/"]) win.location.assign(url);
  expect(navigate).not.toHaveBeenCalled();
  expect(warn.mock.calls[0]![0]).toContain("mailto: was not loaded");
  expect(warn).toHaveBeenCalledTimes(4);
  warn.mockRestore();
});
