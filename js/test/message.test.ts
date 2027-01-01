import * as fc from "fast-check";
import { expect, test } from "vitest";
import { deserialize, serialize } from "../src/message.js";
import { openPage } from "./page.js";

const { win, document } = openPage();
const copy = (value: unknown) => deserialize(serialize(win, value));

test("any plain value arrives as it was sent", () => {
  const value = fc.anything({ withBigInt: true, withDate: true, withMap: true, withSet: true, withTypedArray: true, withSparseArray: true, withBoxedValues: true });
  fc.assert(fc.property(value, (v) => {
    expect(copy(v)).toEqual(structuredClone(v));
  }));
});

test("strings that JSON and Go have trouble with", () => {
  for (const text of ["\0", "\ud800", "😀", "\u2028", "__proto__"]) expect(copy(text)).toBe(text);
  expect(Object.keys(copy(JSON.parse(`{"__proto__": 1}`)) as object)).toEqual(["__proto__"]);
});

test("numbers that JSON lacks", () => {
  for (const n of [NaN, Infinity, -Infinity, -0, 0, 1.5]) expect(copy(n)).toBe(n);
});

test("cycles and shared objects stay so", () => {
  const shared = { a: 1 };
  const value: Record<string, unknown> = { x: shared, y: [shared], map: new Map<unknown, unknown>(), set: new Set() };
  value.self = value;
  (value.map as Map<unknown, unknown>).set(shared, value);
  (value.set as Set<unknown>).add(value);
  const got = copy(value) as { x: object; y: object[]; self: unknown; map: Map<unknown, unknown>; set: Set<unknown> };
  expect(got.self).toBe(got);
  expect(got.y[0]).toBe(got.x);
  expect(got.map.get(got.x)).toBe(got);
  expect(got.set.has(got)).toBe(true);
});

test("views share their buffer", () => {
  const { buffer } = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const got = copy([new Uint16Array(buffer, 2, 2), new DataView(buffer, 1, 3), buffer]) as [Uint16Array, DataView, ArrayBuffer];
  expect(got[0]).toEqual(new Uint16Array(buffer, 2, 2));
  expect([got[1].byteOffset, got[1].byteLength, got[1].getUint8(0)]).toEqual([1, 3, 2]);
  expect(got[0].buffer).toBe(got[2]);
  expect(got[1].buffer).toBe(got[2]);
  const large = new Uint8Array(100_000).map((_, i) => i);
  expect(copy(large)).toEqual(large);
});

test("regular expressions and errors", () => {
  expect(copy(/a\/b/gi)).toEqual(/a\/b/gi);
  const got = copy(Object.assign(new RangeError("no", { cause: { a: 1 } }), { extra: 1 })) as RangeError & { extra?: unknown };
  expect(got).toBeInstanceOf(RangeError);
  expect([got.message, got.cause, got.extra]).toEqual(["no", { a: 1 }, undefined]);
  const custom = copy(Object.assign(new Error(), { name: "Custom", stack: "here" })) as Error;
  expect([custom.name, Object.hasOwn(custom, "message"), Object.hasOwn(custom, "cause"), custom.stack]).toEqual(["Error", false, false, "here"]);
});

test("instances of classes become plain objects", () => {
  class Point { x = 1; get y() { return 2; } }
  const got = copy(new Point());
  expect(got).toEqual({ x: 1 });
  expect(Object.getPrototypeOf(got)).toBe(Object.prototype);
  expect(copy({ get a() { return 3; } })).toEqual({ a: 3 });
});

test.each<[string, unknown]>([
  ["a function", () => 1], ["a symbol", Symbol("x")], ["a node", document.body], ["an event", new win.Event("x")], ["a promise", Promise.resolve()],
  ["a weak map", new WeakMap()], ["the window", win], ["a blob", new Blob([])], ["a boxed symbol", Object(Symbol("x"))],
])("%s cannot be sent", (_, value) => {
  for (const v of [value, { deep: [value] }]) {
    expect(() => serialize(win, v)).toThrow(expect.objectContaining({ name: "DataCloneError", message: expect.stringMatching(/^an? .+ cannot be sent in a message$/) }));
  }
});

test("only the own message of an error is sent", () => {
  const error = Object.defineProperty(new Error(), "message", { get: () => "computed" });
  expect((copy(error) as Error).message).toBe("");
});

test("a buffer of shared memory cannot be sent", () => {
  expect(() => serialize(win, new Uint8Array(new SharedArrayBuffer(1)))).toThrow("a Uint8Array cannot be sent");
});

test("buffers around the size of a part", () => {
  for (const size of [0, 0x7fff, 0x8000, 0x8001]) expect((copy(new ArrayBuffer(size)) as ArrayBuffer).byteLength).toBe(size);
});

test("an array keeps its length and its other properties", () => {
  const sparse = Object.assign(new Array(3), { extra: 1 });
  const got = copy(sparse) as unknown[];
  expect([got.length, 0 in got, Reflect.get(got, "extra")]).toEqual([3, false, 1]);
});
