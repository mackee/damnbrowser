import * as fc from "fast-check";
import { expect, test } from "vitest";
import { moduleName } from "../src/module-name.js";

test("relative imports resolve on names as they do on URLs", async () => {
  const segment = fc.constantFrom("", "a", "b.js", "https:");
  const relative = fc.tuple(fc.constantFrom("./", "../", "../../"), fc.constantFrom("x.js", "d/x.js")).map((p) => p.join(""));
  await fc.assert(fc.property(fc.array(segment, { minLength: 3 }), relative, (segments, specifier) => {
    const url = `https://example.com/${segments.join("/")}`;
    // Like the engine: resolve against the directory of the name, as a path.
    const path = moduleName(url).split("/").slice(0, -1);
    for (const part of specifier.split("/")) {
      if (part === "..") path.pop();
      else if (part !== ".") path.push(part);
    }
    expect(path.join("/")).toBe(moduleName(new URL(specifier, url).href));
    expect(moduleName(url)).not.toContain("//");
  }));
});

test.each([
  ["https://example.com/a.js", "https:/example.com/a.js"],
  ["https://example.com/", "https:/example.com/%-"],
  ["https://example.com/a//b", "https:/example.com/a/%-/b"],
  ["https://example.com/a?b=https://c", "https:/example.com/a?b=https:/%-/c"],
  ["bare", "bare"],
])("%s", (url, name) => expect(moduleName(url)).toBe(name));
