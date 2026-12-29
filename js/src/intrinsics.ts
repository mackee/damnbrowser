// The engine's own globals, taken before page code runs. Pages replace globals
// with polyfills that can lack features (core-js does so with URL), so the
// other modules import these names from here.
export const {
  AbortController, Blob, clearTimeout, DOMException, Headers, queueMicrotask, Request, setTimeout, structuredClone, TextDecoder, URL,
} = globalThis;
export type AbortController = globalThis.AbortController;
export type Headers = globalThis.Headers;
export type URL = InstanceType<typeof globalThis.URL>;
