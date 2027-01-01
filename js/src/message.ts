// Structured clones as text. Each document has an interpreter of its own, so
// messages between them go through Go.
import { DOMException } from "./intrinsics.js";
import { ownerOf, type Win } from "./page.js";

/**
 * A value: itself if JSON has it, or a pair of a tag and
 * - u: nothing, for undefined
 * - n: a number that JSON lacks
 * - b: the digits of a BigInt
 * - r: the index of an object in the list
 */
type Value = string | number | boolean | null | ["u"] | ["n" | "b", string] | ["r", number];
type Properties = [key: string, value: Value][];
type Stored =
  | { t: "Object"; p: Properties }
  | { t: "Array"; n: number; p: Properties }
  | { t: "Date"; v: Value }
  | { t: "RegExp"; s: string; f: string }
  | { t: "Boxed"; v: Value }
  | { t: "Map"; e: [Value, Value][] }
  | { t: "Set"; e: Value[] }
  | { t: "Error"; n: string; m: string | null; s: string; c?: Value }
  | { t: "ArrayBuffer"; d: string }
  | { t: "View"; k: string; b: Value; o: number; n: number };

const VIEWS: Record<string, { new (buffer: ArrayBuffer, offset: number, length: number): ArrayBufferView }> = {
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView,
};
const ERRORS: Record<string, ErrorConstructor> = { Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError };

/** The class that an object has for the engine, whatever its prototype is. */
const kindOf = (value: object): string => Object.prototype.toString.call(value).slice(8, -1);

const refuse = (what: string): never => {
  throw new DOMException(`${what} cannot be sent in a message`, "DataCloneError");
};

const CHUNK = 0x8000;
function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += CHUNK) text += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(text);
}
const fromBase64 = (text: string): ArrayBuffer => Uint8Array.from(atob(text), (c) => c.charCodeAt(0)).buffer;

/** Whether calling a method of a built-in class on the value works, which only its instances allow. */
function is(probe: () => unknown): boolean {
  try {
    probe();
    return true;
  } catch {
    return false;
  }
}
const sizeOf = (proto: object, name: string) => Object.getOwnPropertyDescriptor(ownerOf(proto, name)!, name)!.get!;
const mapSize = sizeOf(Map.prototype, "size");
const setSize = sizeOf(Set.prototype, "size");
const bufferSize = sizeOf(ArrayBuffer.prototype, "byteLength");

/** Writes a value as JSON. Objects that only work in their own document throw. */
export function serialize(win: Win, value: unknown): string {
  const list: (Stored | undefined)[] = [];
  const known = new Map<object, number>();
  const properties = (object: object): Properties => {
    const out: Properties = [];
    for (const key of Object.keys(object)) if (Object.hasOwn(object, key)) out.push([key, write(Reflect.get(object, key))]);
    return out;
  };
  const store = (object: object): Stored => {
    if (typeof object === "function") return refuse("a function");
    if (is(() => Date.prototype.getTime.call(object))) return { t: "Date", v: write(Date.prototype.getTime.call(object)) };
    if (is(() => mapSize.call(object))) return { t: "Map", e: [...Map.prototype.entries.call(object)].map(([k, v]) => [write(k), write(v)]) };
    if (is(() => setSize.call(object))) return { t: "Set", e: [...Set.prototype.values.call(object)].map(write) };
    if (is(() => bufferSize.call(object))) return { t: "ArrayBuffer", d: toBase64(new Uint8Array(object as ArrayBuffer)) };
    if (ArrayBuffer.isView(object)) {
      const name = object instanceof DataView ? "DataView" : kindOf(object);
      if (!VIEWS[name] || !is(() => bufferSize.call(object.buffer))) return refuse(`a ${name}`);
      return { t: "View", k: name, b: write(object.buffer), o: object.byteOffset, n: name === "DataView" ? object.byteLength : (object as Uint8Array).length };
    }
    if (Array.isArray(object)) return { t: "Array", n: object.length, p: properties(object) };
    const kind = kindOf(object);
    if (object instanceof RegExp) return { t: "RegExp", s: object.source, f: object.flags };
    if (object instanceof Error) {
      const message = Object.getOwnPropertyDescriptor(object, "message");
      const name = String(object.name);
      return {
        t: "Error", n: name in ERRORS ? name : "Error", m: message && "value" in message ? String(message.value) : null, s: String(object.stack ?? ""),
        ...(Object.hasOwn(object, "cause") && { c: write(object.cause) }),
      };
    }
    if (object instanceof Boolean || object instanceof Number || object instanceof String || object instanceof BigInt) return { t: "Boxed", v: write(object.valueOf()) };
    const own = [win.Node, win.Event, Promise, WeakMap, WeakSet, WeakRef, Symbol, globalThis.Blob, globalThis.Response, globalThis.Request, globalThis.Headers, globalThis.ReadableStream];
    if (object === win || own.some((Class) => Class && object instanceof Class)) return refuse(`a ${kind === "Object" ? object.constructor.name : kind}`);
    return { t: "Object", p: properties(object) };
  };
  const write = (v: unknown): Value => {
    switch (typeof v) {
      case "undefined": return ["u"];
      case "bigint": return ["b", String(v)];
      case "symbol": return refuse("a symbol");
      case "number": return Number.isFinite(v) && !Object.is(v, -0) ? v : ["n", Object.is(v, -0) ? "-0" : String(v)];
      case "string":
      case "boolean": return v;
    }
    if (v === null) return null;
    const object = v as object;
    let index = known.get(object);
    if (index === undefined) {
      index = list.length;
      known.set(object, index);
      list.push(undefined);
      list[index] = store(object);
    }
    return ["r", index];
  };
  const root = write(value);
  return JSON.stringify([root, list]);
}

/** Makes the value that serialize wrote. */
export function deserialize(text: string): unknown {
  const [root, list] = JSON.parse(text) as [Value, Stored[]];
  const made: unknown[] = [];
  const read = (v: Value): unknown => {
    if (!Array.isArray(v)) return v;
    switch (v[0]) {
      case "u": return undefined;
      case "n": return Number(v[1]);
      case "b": return BigInt(v[1]);
      case "r": return v[1] in made ? made[v[1]] : make(v[1]);
    }
  };
  const fill = (object: object, properties: Properties) => {
    for (const [key, value] of properties) {
      Object.defineProperty(object, key, { value: read(value), configurable: true, enumerable: true, writable: true });
    }
    return object;
  };
  const make = (index: number): unknown => {
    const s = list[index]!;
    // Objects can contain themselves, so each is known before its content.
    const keep = <T>(object: T): T => {
      made[index] = object;
      return object;
    };
    switch (s.t) {
      case "Object": return fill(keep({}), s.p);
      case "Array": return fill(keep(new Array(s.n)), s.p);
      case "Date": return keep(new Date(read(s.v) as number));
      case "RegExp": return keep(new RegExp(s.s, s.f));
      case "Boxed": return keep(Object(read(s.v)));
      case "Map": {
        const map = keep(new Map());
        for (const [key, value] of s.e) map.set(read(key), read(value));
        return map;
      }
      case "Set": {
        const set = keep(new Set());
        for (const value of s.e) set.add(read(value));
        return set;
      }
      case "Error": {
        const error = keep(s.m === null ? new ERRORS[s.n]!() : new ERRORS[s.n]!(s.m));
        Object.defineProperty(error, "stack", { value: s.s, configurable: true, writable: true });
        if (s.c !== undefined) Object.defineProperty(error, "cause", { value: read(s.c), configurable: true, writable: true });
        return error;
      }
      case "ArrayBuffer": return keep(fromBase64(s.d));
      case "View": return keep(new VIEWS[s.k]!(read(s.b) as ArrayBuffer, s.o, s.n));
    }
  };
  return read(root);
}
