import * as fc from "fast-check";
import { afterEach, expect, test, vi } from "vitest";
import { openPage, tick } from "./page.js";

afterEach(() => void vi.useRealTimers());

const respond = (body: BodyInit | null, init?: ResponseInit) => vi.fn(async (..._: Parameters<typeof fetch>) => new Response(body, init));

/** A fetch that only ends when it is aborted. */
const never: typeof fetch = (_, init) =>
  new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("", "AbortError"))));

/** Sends one request and records what a page can observe. */
async function request(fetch: typeof globalThis.fetch, setup: (xhr: XMLHttpRequest) => void = () => {}, body?: XMLHttpRequestBodyInit) {
  const { win, env } = openPage("", { fetch });
  const xhr = new win.XMLHttpRequest();
  const log: string[] = [];
  for (const type of ["loadstart", "progress", "load", "error", "abort", "timeout", "loadend"]) {
    xhr.addEventListener(type, (e) => log.push(`${type} ${(e as ProgressEvent).loaded}`));
  }
  xhr.onreadystatechange = () => log.push(`state ${xhr.readyState}`);
  xhr.open("POST", "api");
  setup(xhr);
  const done = new Promise((resolve) => xhr.addEventListener("loadend", resolve));
  xhr.send(body);
  expect(env.pending()).toBe(1);
  await done;
  await tick();
  expect(env.pending()).toBe(0);
  return { xhr, log, win };
}

test("a response arrives unchanged in every response type", async () => {
  await fc.assert(fc.asyncProperty(fc.uint8Array(), fc.jsonValue(), async (bytes, json) => {
    const raw = await request(respond(bytes as Uint8Array<ArrayBuffer>), (x) => { x.responseType = "arraybuffer"; });
    expect(new Uint8Array(raw.xhr.response)).toEqual(bytes);
    const blob = await request(respond(bytes as Uint8Array<ArrayBuffer>, { headers: { "content-type": "image/png" } }), (x) => { x.responseType = "blob"; });
    expect(new Uint8Array(await blob.xhr.response.arrayBuffer())).toEqual(bytes);
    expect(blob.xhr.response.type).toBe("image/png");
    const text = JSON.stringify(json);
    const parsed = await request(respond(text), (x) => { x.responseType = "json"; });
    expect(parsed.xhr.response).toEqual(JSON.parse(text));
    for (const type of ["", "text"] as const) {
      const plain = await request(respond(text), (x) => { x.responseType = type; });
      expect([plain.xhr.response, plain.xhr.responseText]).toEqual([text, text]);
    }
  }), { numRuns: 30 });
});

test("events of a successful request", async () => {
  const { xhr, log } = await request(respond("héllo", { status: 201, statusText: "Created", headers: { "X-A": "1" } }));
  expect(log).toEqual(["state 1", "loadstart 0", "state 2", "state 3", "progress 6", "state 4", "load 6", "loadend 6"]);
  expect([xhr.status, xhr.statusText, xhr.responseText]).toEqual([201, "Created", "héllo"]);
  expect(xhr.getResponseHeader("x-a")).toBe("1");
  expect(xhr.getResponseHeader("x-b")).toBeNull();
  expect(xhr.getAllResponseHeaders()).toContain("x-a: 1\r\n");
});

test("events of a failed request", async () => {
  const { xhr, log } = await request(() => Promise.reject(new TypeError("offline")));
  expect(log).toEqual(["state 1", "loadstart 0", "state 4", "error 0", "loadend 0"]);
  expect([xhr.status, xhr.statusText, xhr.response, xhr.responseURL, xhr.getAllResponseHeaders()]).toEqual([0, "", "", "", ""]);
});

test("the request carries method, headers and body", async () => {
  const fetch = respond("");
  await request(fetch, (x) => { x.setRequestHeader("A", "1"); x.setRequestHeader("a", "2"); }, "body");
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe("https://example.com/dir/api");
  expect([init!.method, new Headers(init!.headers).get("a"), init!.body]).toEqual(["POST", "1, 2", "body"]);
  for (const [method, sent] of [["get", "GET"], ["HEAD", "HEAD"], ["patch", "patch"], ["Put", "PUT"], ["xget", "xget"], ["getx", "getx"]] as const) {
    await request(fetch, (x) => x.open(method, "/x"), "body");
    const last = fetch.mock.calls.at(-1)![1]!;
    expect([last.method, last.body]).toEqual([sent, /^(GET|HEAD)$/.test(sent) ? undefined : "body"]);
  }
});

test("abort", async () => {
  const { xhr, log } = await request(never, (x) => setTimeout(() => x.abort(), 5));
  expect(log).toEqual(["state 1", "loadstart 0", "state 4", "abort 0", "loadend 0"]);
  expect(xhr.readyState).toBe(0);
  xhr.abort();
  expect(log).toHaveLength(5);
});

test("abort after the end keeps quiet", async () => {
  const { xhr, log } = await request(respond("x"));
  const before = log.length;
  xhr.abort();
  expect([xhr.readyState, log.length]).toEqual([0, before]);
});

test("timeout", async () => {
  const { xhr, log } = await request(never, (x) => { x.timeout = 5; });
  expect(log).toEqual(["state 1", "loadstart 0", "state 4", "timeout 0", "loadend 0"]);
  expect(xhr.status).toBe(0);
});

test("a fast response cancels the timeout", async () => {
  const { log } = await request(respond("x"), (x) => { x.timeout = 5; });
  await tick(15);
  expect(log.filter((l) => l.startsWith("timeout"))).toEqual([]);
});

test("a request reopened in flight reports only the new one", async () => {
  const slow = new Promise<Response>((resolve) => setTimeout(() => resolve(new Response("old")), 5));
  const fetch = vi.fn().mockReturnValueOnce(slow).mockResolvedValueOnce(new Response("new"));
  const { win, env } = openPage("", { fetch });
  const xhr = new win.XMLHttpRequest();
  const load = vi.fn(() => xhr.responseText);
  xhr.onload = load;
  xhr.open("GET", "/old");
  xhr.send();
  xhr.open("GET", "/new");
  xhr.send();
  await tick(20);
  expect(load.mock.results.map((r) => r.value)).toEqual(["new"]);
  expect(env.pending()).toBe(0);
});

test("misuse throws", () => {
  const { win } = openPage();
  const xhr = new win.XMLHttpRequest();
  const named = (name: string) => expect.objectContaining({ name });
  expect(() => xhr.send()).toThrow(named("InvalidStateError"));
  expect(() => xhr.setRequestHeader("a", "b")).toThrow(named("InvalidStateError"));
  for (const method of ["", "G T", "GET "]) expect(() => xhr.open(method, "/")).toThrow(named("SyntaxError"));
  for (const method of ["TRACE", "connect", "Track"]) expect(() => xhr.open(method, "/")).toThrow(named("SecurityError"));
  expect(() => xhr.open("GET", "https://[")).toThrow(named("SyntaxError"));
  xhr.open("TRACER", "/");
  xhr.open("XTRACE", "/");
  xhr.send();
  expect(() => xhr.send()).toThrow(named("InvalidStateError"));
  expect(() => xhr.setRequestHeader("a", "b")).toThrow(named("InvalidStateError"));
  xhr.responseType = "json";
  expect(() => xhr.responseText).toThrow(named("InvalidStateError"));
  expect(xhr.response).toBeNull();
  xhr.overrideMimeType("text/plain");
});

test("text is decoded with the charset of the response", async () => {
  const bytes = new Uint8Array([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]);
  const read = async (type: string) => (await request(respond(bytes, { headers: { "content-type": type } }))).xhr.responseText;
  expect(await read("text/plain; charset=Shift_JIS")).toBe("テスト");
  expect(await read('text/plain;charset="shift_jis"; x=y')).toBe("テスト");
  expect(await read("text/plain; charset=unknown")).toBe(new TextDecoder().decode(bytes));
});

test("documents and invalid JSON", async () => {
  const doc = await request(respond("<p>hi</p>", { headers: { "content-type": "text/html" } }), (x) => { x.responseType = "document"; });
  expect(doc.xhr.response.querySelector("p").textContent).toBe("hi");
  const xml = await request(respond("<A><b/></A>", { headers: { "content-type": "application/xml" } }), (x) => { x.responseType = "document"; });
  expect(xml.xhr.response.documentElement.tagName).toBe("A");
  const bad = await request(respond("{"), (x) => { x.responseType = "json"; });
  expect([bad.xhr.status, bad.xhr.response]).toEqual([200, null]);
});

test("state constants and events", async () => {
  const { win, xhr } = await request(respond(""));
  const names = ["UNSENT", "OPENED", "HEADERS_RECEIVED", "LOADING", "DONE"] as const;
  expect(names.map((n) => win.XMLHttpRequest[n])).toEqual([0, 1, 2, 3, 4]);
  expect(names.map((n) => xhr[n])).toEqual([0, 1, 2, 3, 4]);
  const listener = vi.fn();
  xhr.addEventListener("x", listener);
  const event = new win.Event("x", { cancelable: true });
  expect(xhr.dispatchEvent(event)).toBe(true);
  expect([event.target, event.currentTarget]).toEqual([xhr, xhr]);
  xhr.removeEventListener("x", listener);
  xhr.dispatchEvent(new win.Event("x"));
  expect(listener).toHaveBeenCalledOnce();
  const progress = new win.ProgressEvent("p", { lengthComputable: true, loaded: 1, total: 2 });
  expect([progress.type, progress.lengthComputable, progress.loaded, progress.total]).toEqual(["p", true, 1, 2]);
  const plain = new win.ProgressEvent("p");
  expect([plain.lengthComputable, plain.loaded, plain.total]).toEqual([false, 0, 0]);
});

test("fetch resolves against the page and counts as activity", async () => {
  const fetch = respond("x");
  const { win, env } = openPage(`<base href="/base/">`, { fetch });
  const pending = win.fetch("a?b");
  expect(env.pending()).toBe(1);
  await pending;
  await tick();
  expect(env.pending()).toBe(0);
  await win.fetch(new URL("https://other.example/"));
  await win.fetch({ toString: () => "/polyfilled" } as URL);
  const request = new Request("https://example.com/r");
  await win.fetch(request, { method: "PUT" });
  expect(fetch.mock.calls.map(([target]) => target)).toEqual(["https://example.com/base/a?b", "https://other.example/", "https://example.com/polyfilled", request]);
  expect(fetch.mock.calls[3]![1]).toMatchObject({ method: "PUT" });
});

test("a failed fetch stops counting", async () => {
  const { win, env } = openPage();
  await expect(win.fetch("/")).rejects.toThrow("offline");
  await tick();
  expect(env.pending()).toBe(0);
});

test.each([
  ["headers", 2],
  ["body", 3],
])("aborting when the %s arrive ends the request", async (_, state) => {
  const { win, env } = openPage("", { fetch: respond("x") });
  const xhr = new win.XMLHttpRequest();
  const log: string[] = [];
  xhr.onreadystatechange = () => { log.push(`state ${xhr.readyState}`); if (xhr.readyState === state) xhr.abort(); };
  for (const type of ["load", "abort", "loadend", "error"]) xhr.addEventListener(type, () => log.push(type));
  xhr.open("GET", "/");
  xhr.send();
  await tick(5);
  expect(log.slice(log.indexOf(`state ${state}`))).toEqual([`state ${state}`, "state 4", "abort", "loadend"]);
  expect([xhr.readyState, xhr.status, xhr.response, env.pending()]).toEqual([0, 0, "", 0]);
});

test("aborting in loadstart sends nothing", async () => {
  const fetch = respond("x");
  const { win, env } = openPage("", { fetch });
  const xhr = new win.XMLHttpRequest();
  xhr.addEventListener("loadstart", () => xhr.abort());
  xhr.open("GET", "/");
  xhr.send();
  await tick();
  expect(fetch).not.toHaveBeenCalled();
  expect(env.pending()).toBe(0);
});

test("a late answer to a replaced request changes nothing", async () => {
  let answer!: (response: Response) => void;
  const fetch = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; }));
  const { win } = openPage("", { fetch });
  const xhr = new win.XMLHttpRequest();
  xhr.open("GET", "/old");
  xhr.send();
  xhr.open("GET", "/new");
  const change = vi.fn();
  xhr.onreadystatechange = change;
  answer(new Response("old"));
  await tick();
  expect(change).not.toHaveBeenCalled();
  expect([xhr.readyState, xhr.status]).toEqual([1, 0]);
});

test("abort before send keeps the request open", () => {
  const { win } = openPage();
  const xhr = new win.XMLHttpRequest();
  xhr.open("GET", "/");
  xhr.abort();
  expect(xhr.readyState).toBe(1);
});

test("before the response everything is empty", () => {
  const { win } = openPage();
  const xhr = new win.XMLHttpRequest();
  expect([xhr.readyState, xhr.status, xhr.statusText, xhr.responseURL, xhr.response, xhr.responseText, xhr.withCredentials, xhr.timeout]).toEqual([0, 0, "", "", "", "", false, 0]);
  expect([xhr.getAllResponseHeaders(), xhr.getResponseHeader("a")]).toEqual(["", null]);
});

test("responseURL has no fragment, and all headers are joined", async () => {
  const fetch = async () => Object.defineProperty(new Response("", { headers: { a: "1", b: "2" } }), "url", { value: "https://example.com/x#y" });
  const { xhr } = await request(fetch);
  expect(xhr.responseURL).toBe("https://example.com/x");
  expect(xhr.getAllResponseHeaders()).toMatch(/^a: 1\r\nb: 2\r\n/);
});

test("requests carry the user agent and keep their own headers", async () => {
  const fetch = respond("");
  const { win } = openPage("", { fetch });
  const sent = () => Object.fromEntries(new Headers(fetch.mock.calls.at(-1)![1]!.headers));
  await win.fetch("/");
  expect(sent()).toEqual({ "user-agent": "test-agent" });
  await win.fetch("/", { headers: { a: "1", "User-Agent": "own" } });
  expect(sent()).toEqual({ a: "1", "user-agent": "own" });
  await win.fetch(new Request("https://example.com/", { headers: { b: "2" } }));
  expect(sent()).toEqual({ b: "2", "user-agent": "test-agent" });
  const xhr = new win.XMLHttpRequest();
  xhr.open("GET", "/");
  xhr.setRequestHeader("c", "3");
  xhr.send();
  expect(sent()).toEqual({ c: "3", "user-agent": "test-agent" });
});

test("credentials and redirects go along with the request", async () => {
  const fetch = respond("");
  const { win } = openPage("", { fetch });
  const modes = () => fetch.mock.lastCall![1]!.redirect;
  await win.fetch("/a");
  expect(modes()).toBe("follow same-origin");
  await win.fetch("/a", { credentials: "include", redirect: "manual" });
  expect(modes()).toBe("manual include");
  await win.fetch(new Request("https://example.com/", { credentials: "omit", redirect: "error" }));
  expect(modes()).toBe("error omit");
  await win.fetch(new Request("https://example.com/", { credentials: "omit" }), { credentials: "include" });
  expect(modes()).toBe("follow include");
  await request(fetch);
  expect(modes()).toBe("follow same-origin");
  await request(fetch, (x) => { x.withCredentials = true; });
  expect(modes()).toBe("follow include");
});

test("a Request takes its URL relative to the page", async () => {
  const fetch = respond("");
  const { win, document } = openPage("", { fetch });
  const { Request } = win as unknown as { Request: typeof globalThis.Request };
  const request = new Request("api?a", { method: "POST", body: "b" });
  expect(request).toBeInstanceOf(globalThis.Request);
  expect(request.url).toBe("https://example.com/dir/api?a");
  expect(new Request(request, { method: "PUT" }).method).toBe("PUT");
  class Own extends Request {}
  expect(new Own("/x")).toBeInstanceOf(Own);
  expect(() => new Request("https://[")).toThrow(TypeError);
  document.head.innerHTML = "<base href=//other.example/b/>";
  expect(new Request("c").url).toBe("https://other.example/b/c");
  await win.fetch(new Request("c"));
  expect((fetch.mock.calls[0]![0] as globalThis.Request).url).toBe("https://other.example/b/c");
});
