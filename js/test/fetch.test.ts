import { expect, test, vi } from "vitest";
import { tick } from "./page.js";
import { createFetch, unwrap, type Wire } from "../src/fetch.js";

/** A server that answers every request with this head and these parts. */
function serve(head: object, ...parts: (Uint8Array<ArrayBuffer> | null | string)[]) {
  const wire = {
    send: vi.fn<Wire["send"]>((_request, _body, callback) => callback(null, JSON.stringify({ url: "u", status: 200, statusText: "OK", redirected: false, headers: [], ...head }))),
    receive: vi.fn<Wire["receive"]>((_id, callback) => {
      const part = parts.shift()!;
      if (typeof part === "string") callback(part);
      else callback(null, part);
    }),
    end: vi.fn<Wire["end"]>(),
  };
  const { fetch, abort } = createFetch(wire, () => "https://example.com/from");
  return { wire, abort, fetch: (...args: Parameters<typeof fetch>) => fetch(...args).then(unwrap) };
}
const bytes = (text: string) => new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;

test("a request and its response", async () => {
  const { fetch, wire } = serve({ status: 201, statusText: "Created", redirected: true, headers: [["A", "1"], ["a", "2"]] }, bytes("he"), bytes("y"), null);
  const body = bytes("body");
  const response = await fetch("https://example.com/", { method: "PUT", headers: { B: "3" }, body, redirect: "manual include" });
  expect(JSON.parse(wire.send.mock.calls[0]![0])).toEqual({
    id: "n1", url: "https://example.com/", method: "PUT", from: "https://example.com/from", redirect: "manual", credentials: "include", headers: [["B", "3"]],
  });
  expect(wire.send.mock.calls[0]![1]).toBe(body);
  expect([response.url, response.status, response.statusText, response.redirected, response.type]).toEqual(["u", 201, "Created", true, "basic"]);
  expect(response.headers.get("a")).toBe("1, 2");
  expect(await response.text()).toBe("hey");
  expect(wire.receive.mock.calls.map(([id]) => id)).toEqual(["n1", "n1", "n1"]);
  expect(wire.end).not.toHaveBeenCalled();
});

test("defaults of a request", async () => {
  const { fetch, abort, wire } = serve({}, null, null);
  await fetch("u", { headers: {} });
  await fetch("u", { headers: {} });
  await fetch("u", { headers: {}, __abortId: "f1" });
  expect(wire.send.mock.calls.map(([request]) => JSON.parse(request).id)).toEqual(["n1", "n2", "f1"]);
  expect(JSON.parse(wire.send.mock.calls[0]![0])).toMatchObject({ method: "GET", redirect: "" });
  expect(wire.send.mock.calls[0]![1]).toBeNull();
  abort("f1");
  expect(wire.end.mock.calls).toEqual([["f1"]]);
});

test("responses without a body end at once", async () => {
  for (const status of [204, 205, 304]) {
    const { fetch, wire } = serve({ status });
    const response = await fetch("u", { headers: {} });
    expect([response.status, response.body]).toEqual([status, null]);
    expect(wire.end.mock.calls).toEqual([["n1"]]);
  }
});

test("canceling a body ends the exchange", async () => {
  const { fetch, wire } = serve({}, bytes("a"), bytes("b"));
  await (await fetch("u", { headers: {} })).body!.cancel();
  expect(wire.end.mock.calls).toEqual([["n1"]]);
});

test("errors are TypeErrors", async () => {
  const { fetch } = serve({}, bytes("a"), "broken");
  await expect((await fetch("u", { headers: {} })).text()).rejects.toThrow(new TypeError("broken"));
  const { fetch: refused } = createFetch({ send: (_r, _b, callback) => callback("refused"), receive() {}, end() {} }, () => "");
  await expect(refused("u", { headers: {} })).rejects.toThrow(new TypeError("refused"));
});

test("a plain response needs no unwrapping", () => {
  const response = new Response();
  expect([unwrap(response), unwrap(() => response)]).toEqual([response, response]);
});

test("a signal also stops the body", async () => {
  const waiting: ((error: string | null) => void)[] = [];
  const end = vi.fn(() => waiting.forEach((callback) => callback("canceled")));
  const { fetch } = createFetch({
    send: (_r, _b, callback) => callback(null, JSON.stringify({ url: "u", status: 200, statusText: "", redirected: false, headers: [] })),
    receive: (_id, callback) => void waiting.push(callback),
    end,
  }, () => "");
  const abort = new AbortController();
  const text = unwrap(await fetch("u", { headers: {} }), abort.signal).text();
  await tick();
  expect(end).not.toHaveBeenCalled();
  abort.abort(new Error("enough"));
  await expect(text).rejects.toThrow("enough");
  expect(end.mock.calls).toEqual([["n1"]]);
});
