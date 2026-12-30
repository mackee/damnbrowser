import * as fc from "fast-check";
import { describe, expect, test } from "vitest";
import { createStorage as create, decode, encode, Items, QUOTA, SharedItems, StorageInterface } from "../src/storage.js";
import { localStore } from "./page.js";

// localStorage and sessionStorage must behave alike.
describe.each([["sessionStorage", () => new Items()], ["localStorage", () => new SharedItems(localStore())]])("%s", (_, items) => {
  const createStorage = () => create(items());


  const METHODS = ["getItem", "setItem", "removeItem", "clear", "key", "length"];
  // Few distinct keys, so that operations meet; some look like Object members.
  const key = fc.constantFrom("a", "b", "", "0", "__proto__", "toString", "constructor", "ключ", ...METHODS);
  const operation = fc.oneof(
    { weight: 4, arbitrary: fc.record({ op: fc.constant("setItem" as const), key, value: fc.string() }) },
    { weight: 2, arbitrary: fc.record({ op: fc.constant("removeItem" as const), key }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant("clear" as const) }) },
  );

  test("storage behaves like a Map of strings", async () => {
    await fc.assert(fc.property(fc.array(operation), (operations) => {
      const storage = createStorage();
      const model = new Map<string, string>();
      for (const o of operations) {
        if (o.op === "setItem") { storage.setItem(o.key, o.value); model.set(o.key, o.value); }
        if (o.op === "removeItem") { storage.removeItem(o.key); model.delete(o.key); }
        if (o.op === "clear") { storage.clear(); model.clear(); }
        expect(storage.length).toBe(model.size);
        expect(Array.from({ length: storage.length + 1 }, (_, i) => storage.key(i))).toEqual([...model.keys(), null]);
        for (const k of ["a", "b", "", "__proto__", "toString", "length", "absent"]) expect(storage.getItem(k)).toBe(model.get(k) ?? null);
        expect(Reflect.ownKeys(storage)).toEqual([...model.keys()]);
      }
    }));
  });

  test("properties and items are the same thing", async () => {
    const name = fc.string().filter((k) => !METHODS.includes(k) && !(k in {}));
    await fc.assert(fc.property(name, fc.oneof(fc.string(), fc.integer(), fc.constant(null)), (k, value) => {
      const storage = createStorage();
      expect(k in storage).toBe(false);
      expect(storage[k]).toBeUndefined();
      storage[k] = value;
      expect(storage.getItem(k)).toBe(String(value));
      expect(storage[k]).toBe(String(value));
      expect(k in storage).toBe(true);
      expect({ ...storage }).toEqual({ [k]: String(value) });
      delete storage[k];
      expect(storage.getItem(k)).toBeNull();
    }));
  });

  test("an item does not hide a method", () => {
    const storage = createStorage();
    storage.setItem("getItem", "x");
    storage.setItem("length", "y");
    expect(storage.getItem("getItem")).toBe("x");
    expect(storage.length).toBe(2);
    expect("length" in storage && "clear" in storage).toBe(true);
  });

  test("keys and values become strings", () => {
    const storage = createStorage();
    storage.setItem(1 as never, { toString: () => "text" } as never);
    expect(storage.getItem("1")).toBe("text");
    expect(storage.getItem(1 as never)).toBe("text");
    storage.removeItem(1 as never);
    expect(storage.length).toBe(0);
  });

  test("symbols are not items", () => {
    const storage = createStorage() as unknown as Record<symbol, unknown>;
    const symbol = Symbol("s");
    storage[symbol] = 1;
    expect(storage[symbol]).toBe(1);
    expect(symbol in storage).toBe(true);
    expect(Object.keys(storage)).toEqual([]);
    expect(Object.getOwnPropertyDescriptor(createStorage(), symbol)).toBeUndefined();
    expect(delete storage[symbol]).toBe(true);
    expect(symbol in storage).toBe(false);
    Object.defineProperty(storage, symbol, { value: 2 });
    expect([storage[symbol], Object.getOwnPropertyDescriptor(storage, symbol)!.configurable]).toEqual([2, false]);
    expect(Reflect.ownKeys(storage)).toEqual([symbol]);
    expect(delete storage[Symbol("other")]).toBe(true);
  });

  test("the quota counts keys and values, and a refused item changes nothing", () => {
    const storage = createStorage();
    const full = expect.objectContaining({ name: "QuotaExceededError" });
    storage.setItem("ab", "x".repeat(QUOTA - 2));
    expect(() => storage.setItem("c", "")).toThrow(full);
    expect(() => storage.setItem("ab", "x".repeat(QUOTA - 1))).toThrow(full);
    expect([storage.length, storage.getItem("ab")!.length]).toEqual([1, QUOTA - 2]);
    storage.setItem("ab", "x".repeat(QUOTA - 3));
    storage.setItem("c", "");
    storage.removeItem("absent");
    storage.removeItem("c");
    storage.setItem("d", "");
    expect(() => storage.setItem("e", "")).toThrow(full);
    storage.clear();
    storage.setItem("ab", "x".repeat(QUOTA - 2));
  });

  test("the interface", () => {
    const storage = createStorage();
    expect(() => new StorageInterface()).toThrow(TypeError);
    expect(StorageInterface.name).toBe("Storage");
    expect(String(storage)).toBe("[object Storage]");
    expect(storage).toBeInstanceOf(StorageInterface);
    expect(() => StorageInterface.prototype.getItem.call({}, "a")).toThrow("Illegal invocation");
    const call = (name: string, ...args: unknown[]) => () => (storage[name] as (...args: unknown[]) => unknown)(...args);
    for (const [name, ...args] of [["key"], ["getItem"], ["setItem"], ["setItem", "a"], ["removeItem"]]) expect(call(name!, ...args)).toThrow(TypeError);
    Object.defineProperty(storage, "a", { value: 1 });
    expect(storage.getItem("a")).toBe("1");
    expect(Object.keys(StorageInterface.prototype).sort()).toEqual([...METHODS].sort());
    const child = Object.create(storage);
    child.b = 2;
    expect([child.b, storage.getItem("b")]).toEqual([2, null]);
  });

  test("the size of removed items becomes free", async () => {
    await fc.assert(fc.property(fc.string({ minLength: 1, maxLength: 9 }), fc.string({ maxLength: 9 }), (k, v) => {
      const storage = createStorage();
      storage.setItem(k, v);
      storage.removeItem(k);
      const rest = "x".repeat(QUOTA - 1);
      storage.setItem("r", rest);
      expect(() => storage.setItem("r", `${rest}x`)).toThrow();
    }), { numRuns: 20 });
  });

  test("properties made through symbols and children are ordinary", () => {
    const storage = createStorage();
    const symbol = Symbol("s");
    const child = Object.create(storage);
    child.a = 1;
    (storage as unknown as Record<symbol, unknown>)[symbol] = 1;
    const plain = { value: 1, configurable: true, enumerable: true, writable: true };
    expect(Object.getOwnPropertyDescriptor(child, "a")).toEqual(plain);
    expect(Object.getOwnPropertyDescriptor(storage, symbol)).toEqual(plain);
    storage.setItem("k", "v");
    expect(Object.getOwnPropertyDescriptor(storage, "k")).toEqual({ ...plain, value: "v" });
    expect(Object.getOwnPropertyDescriptor(storage, "absent")).toBeUndefined();
    expect(storage.key(-1)).toBeNull();
  });
});

test("strings keep every UTF-16 unit on their way through Go", async () => {
  const text = fc.string({ unit: fc.nat(0xffff).map((c) => String.fromCharCode(c)) });
  await fc.assert(fc.property(fc.oneof(text, fc.string({ unit: "grapheme" })), (s) => {
    expect(encode(s).isWellFormed() && !encode(s).includes("\0")).toBe(true);
    expect(decode(encode(s))).toBe(s);
  }));
  expect(["", "j", "a\0", "é😀", "\ud83d", "\ude00\ud83d"].map(encode)).toEqual(["s", "sj", 'j"a\\u0000"', "sé😀", 'j"\\ud83d"', 'j"\\ude00\\ud83d"']);
});

test("storages with the same items see each other's changes", () => {
  const local = localStore();
  const [a, b] = [create(new SharedItems(local)), create(new SharedItems(local))];
  a.setItem("k", "1");
  b.k = "2";
  expect([a.getItem("k"), a.k, a.length, Object.keys(a)]).toEqual(["2", "2", 1, ["k"]]);
  b.clear();
  expect([a.length, a.key(0), "k" in a]).toEqual([0, null, false]);
});
