import { expect, test, vi } from "vitest";
import * as intrinsics from "../src/intrinsics.js";
import { openPage, tick } from "./page.js";

test("the environment does not use globals that the page replaced", async () => {
  // Node's Response depends on globals itself, so this is a plain object.
  const headers = new Headers({ "content-type": "text/plain; charset=utf-8" });
  const response = { status: 200, url: "", headers, arrayBuffer: async () => new Uint8Array([120]).buffer } as Response;
  const fetch = vi.fn(async () => response);
  const { win, env, document } = openPage(`<base href="/b/">`, { fetch, fetchText: () => "" });
  const seen: string[] = [];
  const changed = vi.fn();
  const xhr = new win.XMLHttpRequest();
  const load = new Promise((resolve) => { xhr.onload = resolve; });
  win.addEventListener("hashchange", changed);
  for (const name of Object.keys(intrinsics)) vi.stubGlobal(name, () => { throw new Error(`the page's ${name}`); });
  try {
    win.history.pushState({ a: 1 }, "", "x");
    win.location.hash = "h";
    try {
      win.history.pushState(null, "", "https://other.example/");
    } catch (error) {
      seen.push((error as Error).name);
    }
    seen.push(win.location.host, document.baseURI);
    xhr.open("GET", "data");
    xhr.setRequestHeader("a", "b");
    xhr.timeout = 1000;
    xhr.send();
    await win.fetch("y");
    await load;
    const script = document.createElement("script");
    script.setAttribute("src", "s.js");
    document.head.append(script);
  } finally {
    vi.unstubAllGlobals();
  }
  await tick(5);
  expect(seen).toEqual(["SecurityError", "example.com", "https://example.com/b/"]);
  expect(xhr.responseText).toBe("x");
  expect(fetch.mock.calls.map((call) => (call as unknown[])[0])).toEqual(["https://example.com/b/data", "https://example.com/b/y"]);
  expect(changed).toHaveBeenCalledOnce();
  expect(env.pending()).toBe(0);
});
