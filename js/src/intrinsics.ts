// The engine's own globals, taken before page code runs. Pages replace globals
// with polyfills that can lack features (core-js does so with URL), so the
// other modules import these names from here.
export const {
  AbortController, Blob, clearTimeout, DOMException, FormData, Headers, queueMicrotask, ReadableStream, Request, Response, setTimeout, structuredClone, TextDecoder, URL,
  URLSearchParams,
} = globalThis;
export type AbortController = globalThis.AbortController;
export type Headers = globalThis.Headers;
export type Response = globalThis.Response;
export type URL = InstanceType<typeof globalThis.URL>;
