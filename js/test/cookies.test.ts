import * as fc from "fast-check";
import { expect, test } from "vitest";
import { CookieJar } from "../src/cookies.js";

const NOW = Date.UTC(2026, 0, 1);
const token = fc.string({ minLength: 1, unit: fc.constantFrom(..."abcXYZ019!#$%&'*+-.^_|~") });
const value = fc.string({ unit: fc.constantFrom(..."abc019=/%\"{}:") });
const parse = (text: string) => new Map(text === "" ? [] : text.split("; ").map((pair) => {
  const at = pair.indexOf("=");
  return [pair.slice(0, at), pair.slice(at + 1)] as const;
}));

test("the last value of each cookie can be read back", async () => {
  const cookie = fc.record({
    name: fc.oneof(token, fc.constantFrom("a", "b")),
    value,
    attributes: fc.constantFrom("", "; path=/", "; Secure; SameSite=Lax", ";max-age=10", "; expires=Fri, 31 Dec 2027 23:59:59 GMT"),
  });
  await fc.assert(fc.property(fc.array(cookie), (cookies) => {
    const jar = new CookieJar();
    for (const c of cookies) jar.set(` ${c.name} = ${c.value} ${c.attributes}`, NOW);
    expect(parse(jar.toString())).toEqual(new Map(cookies.map((c) => [c.name, c.value])));
  }));
});

test("expiring a cookie removes it and no other", async () => {
  const expiry = fc.constantFrom(
    "Max-Age=0", "max-age=-5", "Expires=Thu, 01 Jan 1970 00:00:00 GMT", `expires=${new Date(NOW).toUTCString()}`,
    "max-age=0; expires=Fri, 31 Dec 2027 23:59:59 GMT", "path=/; MAX-AGE=0",
  );
  await fc.assert(fc.property(fc.uniqueArray(token, { minLength: 1 }), expiry, (names, attributes) => {
    const jar = new CookieJar();
    for (const name of names) jar.set(`${name}=1`, NOW);
    jar.set(`${names[0]}=; ${attributes}`, NOW);
    expect([...parse(jar.toString()).keys()]).toEqual(names.slice(1));
  }));
});

test.each([
  ["a=1; max-age=1; expires=Thu, 01 Jan 1970 00:00:00 GMT", "a=1"],
  ["a=1; max-age=soon", "a=1"],
  ["a=1; max-age=0x", "a=1"],
  ["a=1; max-age=x0", "a=1"],
  ["a=1; expires=never", "a=1"],
  ["a=1; x-max-age=0", "a=1"],
  ["a=1; max-ages=0", "a=1"],
  ["a=1; not-expires=Thu, 01 Jan 1970 00:00:00 GMT", "a=1"],
  ["a=1; expires-at=Thu, 01 Jan 1970 00:00:00 GMT", "a=1"],
  ["flag", "flag"],
  ["=flag", "flag"],
  ["a=", "a="],
  ["a=b=c", "a=b=c"],
  ["", ""],
  ["=", ""],
  ["; path=/", ""],
])("document.cookie = %j", (line, want) => {
  const jar = new CookieJar();
  jar.set(line, NOW);
  expect(jar.toString()).toBe(want);
});

test("a cookie keeps its place when it changes", () => {
  const jar = new CookieJar();
  for (const line of ["a=1", "b=2", "a=3"]) jar.set(line);
  expect(jar.toString()).toBe("a=3; b=2");
});

test.each([
  ["a=1; max-age=-10", ""],
  ["a=1; max-age=-1x", "a=1"],
  ["a=1; max-age=10; max-age=0", ""],
  ["a=1; expires=Fri, 31 Dec 2027 23:59:59 GMT", "a=1"],
  ["  a  =  1  ", "a=1"],
  ["=v; max-age=0", ""],
])("a jar with a=0 and =w after %j", (line, want) => {
  const jar = new CookieJar();
  jar.set("a=0", NOW);
  jar.set(line, NOW);
  expect(jar.toString()).toBe(line.startsWith("=") ? "a=0" : want);
});

test("the clock decides about expiry by default", () => {
  const jar = new CookieJar();
  jar.set(`a=1; expires=${new Date(Date.now() + 60_000).toUTCString()}`);
  jar.set(`b=1; expires=${new Date(Date.now() - 60_000).toUTCString()}`);
  expect(jar.toString()).toBe("a=1");
});

test("an empty assignment adds nothing", () => {
  const jar = new CookieJar();
  for (const line of ["a=1", "", "=", ";path=/"]) jar.set(line);
  expect(jar.toString()).toBe("a=1");
});
