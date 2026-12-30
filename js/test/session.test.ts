import * as fc from "fast-check";
import { expect, test } from "vitest";
import { isFragmentNavigation, Session } from "../src/session.js";

/** The history as two stacks around the current entry. */
interface Model {
  back: Entry[];
  current: Entry;
  forward: Entry[];
}
type Entry = { state: unknown; href: string };
type Command = fc.Command<Model, Session>;

const check = (m: Model, s: Session) => {
  expect({ href: s.href, state: s.state, length: s.length }).toEqual({
    ...m.current,
    length: m.back.length + 1 + m.forward.length,
  });
};

const entry = fc.record({ state: fc.jsonValue(), href: fc.webUrl({ withFragments: true }) });
const push = entry.map((e): Command => ({
  check: () => true,
  run(m, s) {
    m.back.push(m.current);
    m.current = e;
    m.forward = [];
    s.push(e.state, e.href);
    check(m, s);
  },
  toString: () => `push(${JSON.stringify(e)})`,
}));
const replace = entry.map((e): Command => ({
  check: () => true,
  run(m, s) {
    m.current = e;
    s.replace(e.state, e.href);
    check(m, s);
  },
  toString: () => `replace(${JSON.stringify(e)})`,
}));
const traverse = fc.integer({ min: -4, max: 4 }).map((delta): Command => ({
  check: () => true,
  run(m, s) {
    const possible = delta < 0 ? m.back.length >= -delta : m.forward.length >= delta;
    if (possible) {
      for (let i = delta; i < 0; i++) { m.forward.unshift(m.current); m.current = m.back.pop()!; }
      for (let i = delta; i > 0; i--) { m.back.push(m.current); m.current = m.forward.shift()!; }
    }
    expect(s.traverse(delta)).toBe(possible);
    check(m, s);
  },
  toString: () => `traverse(${delta})`,
}));

test("the session history behaves like two stacks", async () => {
  await fc.assert(fc.property(fc.commands([push, replace, traverse], { size: "+1" }), (commands) => {
    const start = "https://example.com/";
    fc.modelRun(() => ({
      model: { back: [], current: { state: null, href: start }, forward: [] },
      real: new Session(start),
    }), commands);
  }));
});

test("only a URL with another or the same fragment stays in the document", async () => {
  const page = fc.webUrl({ withQueryParameters: true });
  const fragment = fc.webFragments();
  await fc.assert(fc.property(page, page, fragment, fragment, (a, b, x, y) => {
    expect(isFragmentNavigation(`${a}#${x}`, `${a}#${y}`)).toBe(true);
    expect(isFragmentNavigation(a, `${a}#${y}`)).toBe(true);
    expect(isFragmentNavigation(`${a}#${x}`, a)).toBe(false);
    expect(isFragmentNavigation(`${a}#${x}`, `${b}#${y}`)).toBe(a === b);
  }));
});

test("entries of other documents", () => {
  const entries = ["a", "b", "c"].map((name) => ({ state: name, href: `https://example.com/${name}` }));
  const session = new Session("https://example.com/", { entries, index: 1, before: 2, after: 2 });
  expect([session.length, session.state, session.href]).toEqual([7, "b", "https://example.com/b"]);
  expect([-4, -3, -2, -1, 0, 1, 2, 3, 4].map((delta) => session.beyond(delta))).toEqual([0, -2, -1, 0, 0, 0, 1, 2, 0]);
  expect(session.visit).toEqual({ entries, index: 1, before: 2, after: 2 });
  session.push("d", "https://example.com/d");
  expect([session.length, session.beyond(1), session.beyond(-3)]).toEqual([5, 0, -1]);
  expect(session.visit).toMatchObject({ index: 2, before: 2, after: 0 });
});
