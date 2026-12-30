import { DOMException } from "./intrinsics.js";
import type { Local } from "./page.js";

/** Characters that the keys and values of one Storage may have in total. */
export const QUOTA = 5 * 1024 * 1024;

export type Entries = readonly (readonly [key: string, value: string])[];

/** What a Storage keeps. */
interface Data {
  readonly size: number;
  get(key: string): string | undefined;
  /** Returns false if there is no room. */
  set(key: string, value: string): boolean;
  delete(key: string): void;
  clear(): void;
  key(index: number): string | undefined;
  keys(): string[];
}

/** Items of this document alone. */
export class Items implements Data {
  readonly #items = new Map<string, string>();
  #length = 0;

  constructor(entries: Entries = []) {
    for (const [key, value] of entries) this.set(key, value);
  }

  get size() { return this.#items.size; }
  get(key: string) { return this.#items.get(key); }
  key(index: number) { return this.keys()[index]; }
  keys() { return [...this.#items.keys()]; }
  entries(): Entries { return [...this.#items]; }

  set(key: string, value: string): boolean {
    const old = this.#items.get(key);
    const length = this.#length + value.length + (old === undefined ? key.length : -old.length);
    if (length > QUOTA) return false;
    this.#items.set(key, value);
    this.#length = length;
    return true;
  }

  delete(key: string): void {
    const old = this.#items.get(key);
    if (old === undefined) return;
    this.#items.delete(key);
    this.#length -= key.length + old.length;
  }

  clear(): void {
    this.#items.clear();
    this.#length = 0;
  }
}

// Go strings are UTF-8 and cannot hold a surrogate without its partner, which
// compressed data often has, and the engine cuts strings off at a NUL. JSON has
// escapes for both.
const UNSAFE = /[\0\p{Surrogate}]/u;
export const encode = (text: string) => (UNSAFE.test(text) ? `j${JSON.stringify(text)}` : `s${text}`);
export const decode = (text: string) => (text[0] === "j" ? JSON.parse(text.slice(1)) as string : text.slice(1));

/** Items that storage.go keeps for all documents of the origin. */
export class SharedItems implements Data {
  readonly #local: Local;

  constructor(local: Local) {
    this.#local = local;
  }

  get size() { return this.#local("size") as number; }
  get(key: string) { return optional(this.#local("get", encode(key))); }
  set(key: string, value: string) { return this.#local("set", encode(key), encode(value)) as boolean; }
  delete(key: string) { this.#local("remove", encode(key)); }
  clear() { this.#local("clear"); }
  key(index: number) { return optional(this.#local("key", index)); }
  keys() { return (JSON.parse(this.#local("keys") as string) as string[]).map(decode); }
}

const optional = (text: unknown) => (text === null ? undefined : decode(text as string));

const contents = new WeakMap<object, Data>();

function dataOf(storage: object, given = 0, needed = 0): Data {
  const data = contents.get(storage);
  if (!data) throw new TypeError("Illegal invocation");
  if (given < needed) throw new TypeError(`${needed} arguments required, but only ${given} present`);
  return data;
}

function store(data: Data, key: string, value: string): void {
  if (!data.set(key, value)) throw new DOMException("the storage is full", "QuotaExceededError");
}

/** The interface object. Pages can extend its prototype, but not construct it. */
export class StorageInterface {
  constructor() {
    throw new TypeError("Illegal constructor");
  }
  get length() { return dataOf(this).size; }
  key(index: number) { return dataOf(this, arguments.length, 1).key(index >>> 0) ?? null; }
  getItem(key: string) { return dataOf(this, arguments.length, 1).get(String(key)) ?? null; }
  setItem(key: string, value: string) { store(dataOf(this, arguments.length, 2), String(key), String(value)); }
  removeItem(key: string) { dataOf(this, arguments.length, 1).delete(String(key)); }
  clear() { dataOf(this).clear(); }
}
for (const name of ["length", "key", "getItem", "setItem", "removeItem", "clear"]) {
  Object.defineProperty(StorageInterface.prototype, name, { enumerable: true });
}
Object.defineProperty(StorageInterface, "name", { value: "Storage" });
Object.defineProperty(StorageInterface.prototype, Symbol.toStringTag, { value: "Storage", configurable: true });

/** A Storage, whose items are also its properties (localStorage.key). */
export function createStorage(data: Data): Storage {
  const storage = new Proxy(Object.create(StorageInterface.prototype) as object, {
    // Members of the prototype hide items of the same name.
    get(target, key, receiver) {
      if (typeof key === "symbol" || key in target) return Reflect.get(target, key, receiver);
      return data.get(key);
    },
    set(target, key, value, receiver) {
      if (typeof key === "symbol") return Reflect.defineProperty(target, key, { value, configurable: true, enumerable: true, writable: true });
      if (receiver !== storage) return Reflect.defineProperty(receiver, key, { value, configurable: true, enumerable: true, writable: true });
      store(data, key, String(value));
      return true;
    },
    has: (target, key) => key in target || (typeof key === "string" && data.get(key) !== undefined),
    deleteProperty(target, key) {
      if (typeof key === "symbol") return Reflect.deleteProperty(target, key);
      data.delete(key);
      return true;
    },
    defineProperty(target, key, descriptor) {
      if (typeof key === "symbol") return Reflect.defineProperty(target, key, descriptor);
      store(data, key, String(descriptor.value));
      return true;
    },
    ownKeys: (target) => [...data.keys(), ...Reflect.ownKeys(target)],
    getOwnPropertyDescriptor(target, key) {
      if (typeof key === "symbol") return Reflect.getOwnPropertyDescriptor(target, key);
      const value = key in target ? undefined : data.get(key);
      return value === undefined ? undefined : { value, configurable: true, enumerable: true, writable: true };
    },
  });
  contents.set(storage, data);
  return storage as Storage;
}
