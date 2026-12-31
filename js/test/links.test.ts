import * as fc from "fast-check";
import { expect, test } from "vitest";
import { openPage } from "./page.js";

const PARTS = ["href", "origin", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"] as const;
const SETTABLE = PARTS.filter((part) => part !== "origin");

test("the parts of a link are those of its resolved URL", async () => {
  const { document, win } = openPage();
  const link = document.createElement("a");
  const relative = fc.constantFrom("", "x", "/x?a=1#b", "?q", "#h", "../up", "//other.example/p", "a b", "%", "日本");
  await fc.assert(fc.property(fc.oneof(relative, fc.webUrl({ withQueryParameters: true, withFragments: true })), (href) => {
    link.setAttribute("href", href);
    const url = new URL(href, win.location.href);
    for (const part of PARTS) expect(link[part]).toBe(url[part]);
    expect(link.getAttribute("href")).toBe(href);
  }));
});

test("assigning a part changes the attribute like a URL", async () => {
  const { document } = openPage();
  const link = document.createElement("a");
  await fc.assert(fc.property(fc.constantFrom(...SETTABLE.slice(1)), fc.constantFrom("", "x", "8080", "http:", "a/b?c#d"), (part, value) => {
    link.href = "https://u:p@example.com:81/path?q#h";
    const url = new URL(link.href);
    url[part] = value;
    link[part] = value;
    expect(link.getAttribute("href")).toBe(url.href);
  }));
});

test("links resolve against the base element", () => {
  const { document } = openPage('<base href="/sub/"><a href="x"></a>');
  expect(document.querySelector("a")!.href).toBe("https://example.com/sub/x");
});

test("links without a valid URL have no parts", () => {
  const { document } = openPage();
  const link = document.createElement("a");
  expect([link.href, link.protocol, link.pathname, link.origin]).toEqual(["", ":", "", ""]);
  link.pathname = "/x";
  expect(link.hasAttribute("href")).toBe(false);
  link.href = "http://[";
  expect([link.href, link.protocol, link.host]).toEqual(["http://[", ":", ""]);
});

test("the URL of a link element is resolved", () => {
  const { document } = openPage();
  const link = document.createElement("link");
  expect(link.href).toBe("");
  link.href = "a.css";
  expect([link.href, link.getAttribute("href")]).toEqual(["https://example.com/dir/a.css", "a.css"]);
});
