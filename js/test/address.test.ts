import { expect, test, vi } from "vitest";
import { address } from "../src/address.js";
import { openPage } from "./page.js";

test("names a URL without its credentials, query and fragment", () => {
  expect(address("https://user:pass@example.com:8080/a/b?token=secret#secret")).toBe("https://example.com:8080/a/b");
  expect(address("next?token=secret", "https://example.com/a/")).toBe("https://example.com/a/next");
  expect(address("mailto:someone@example.com")).toBe("mailto:");
  expect(address("https://")).toBe("an invalid URL");
});

test("messages about links and forms leave out what was entered", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { document, env } = openPage(`
    <form action="ftp://example.com/login"><input id=p type=password name=p><button id=get>Log in</button>
    <button id=post formmethod=post formaction="/login?t=secret" formtarget=_blank>Log in</button></form>
    <a id=a href="/file?t=secret" target=_blank>File</a>`);
  expect(document.querySelector("#p")).not.toBeNull();
  env.actions.fill("#p", "secret");
  for (const id of ["#post", "#a", "#get"]) expect(env.actions.click(id)).toBe("");
  const messages = warn.mock.calls.map(([message]) => String(message));
  warn.mockRestore();
  expect(messages).toHaveLength(3);
  expect(messages[0]).toContain("https://example.com/login:");
  expect(messages[1]).toContain("https://example.com/file was");
  expect(messages[2]).toContain("ftp://example.com/login was");
  expect(messages.join()).not.toContain("secret");
});
