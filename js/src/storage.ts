import { DOMException } from "./intrinsics.js";

/** Characters that the keys and values of one Storage may have in total. */
export const QUOTA = 5 * 1024 * 1024;

class Data {
  readonly items = new Map<string, string>();
  #size = 0;

  set(key: string, value: string): void {
    const old = this.items.get(key);
    const size = this.#size + value.length + (old === undefined ? key.length : -old.length);
    if (size > QUOTA) throw new DOMException("the storage is full", "QuotaExceededError");
    this.items.set(key, value);
    this.#size = size;
  }

  delete(key: string): void {
    const old = this.items.get(key);
    if (old === undefined) return;
    this.items.delete(key);
    this.#size -= key.length + old.length;
  }

  clear(): void {
    this.items.clear();
    this.#size = 0;
  }
}

const contents = new WeakMap<object, Data>();

function dataOf(storage: object, given = 0, needed = 0): Data {
  const data = contents.get(storage);
  if (!data) throw new TypeError("Illegal invocation");
  if (given < needed) throw new TypeError(`${needed} arguments required, but only ${given} present`);
  return data;
}

/** The interface object. Pages can extend its prototype, but not construct it. */
export class StorageInterface {
  constructor() {
    throw new TypeError("Illegal constructor");
  }
  get length() { return dataOf(this).items.size; }
  key(index: number) { return [...dataOf(this, arguments.length, 1).items.keys()][index >>> 0] ?? null; }
  getItem(key: string) { return dataOf(this, arguments.length, 1).items.get(String(key)) ?? null; }
  setItem(key: string, value: string) { dataOf(this, arguments.length, 2).set(String(key), String(value)); }
  removeItem(key: string) { dataOf(this, arguments.length, 1).delete(String(key)); }
  clear() { dataOf(this).clear(); }
}
for (const name of ["length", "key", "getItem", "setItem", "removeItem", "clear"]) {
  Object.defineProperty(StorageInterface.prototype, name, { enumerable: true });
}
Object.defineProperty(StorageInterface, "name", { value: "Storage" });
Object.defineProperty(StorageInterface.prototype, Symbol.toStringTag, { value: "Storage", configurable: true });

export type Items = readonly (readonly [key: string, value: string])[];

export const itemsOf = (storage: Storage): Items => [...dataOf(storage).items];

/** A Storage, whose items are also its properties (localStorage.key). */
export function createStorage(items: Items = []): Storage {
  const data = new Data();
  for (const [key, value] of items) data.set(key, value);
  const storage = new Proxy(Object.create(StorageInterface.prototype) as object, {
    // Members of the prototype hide items of the same name.
    get(target, key, receiver) {
      if (typeof key === "symbol" || key in target) return Reflect.get(target, key, receiver);
      return data.items.get(key);
    },
    set(target, key, value, receiver) {
      if (typeof key === "symbol") return Reflect.defineProperty(target, key, { value, configurable: true, enumerable: true, writable: true });
      if (receiver !== storage) return Reflect.defineProperty(receiver, key, { value, configurable: true, enumerable: true, writable: true });
      data.set(key, String(value));
      return true;
    },
    has: (target, key) => key in target || (typeof key === "string" && data.items.has(key)),
    deleteProperty(target, key) {
      if (typeof key === "symbol") return Reflect.deleteProperty(target, key);
      data.delete(key);
      return true;
    },
    defineProperty(target, key, descriptor) {
      if (typeof key === "symbol") return Reflect.defineProperty(target, key, descriptor);
      data.set(key, String(descriptor.value));
      return true;
    },
    ownKeys: (target) => [...data.items.keys(), ...Reflect.ownKeys(target)],
    getOwnPropertyDescriptor(target, key) {
      if (typeof key === "symbol") return Reflect.getOwnPropertyDescriptor(target, key);
      const value = key in target ? undefined : data.items.get(key);
      return value === undefined ? undefined : { value, configurable: true, enumerable: true, writable: true };
    },
  });
  contents.set(storage, data);
  return storage as Storage;
}
