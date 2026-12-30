import { expect, test, vi } from "vitest";
import { openPage } from "./page.js";

// The sources keep the real timers, so fake ones need a way in.
vi.mock("../src/intrinsics.js", async (original) => ({
  ...await original<object>(),
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
}));

test.each([
  ["0", "https://example.com/dir/page?q=1", 0],
  ["0; url=next", "https://example.com/dir/next", 0],
  ["1;URL='/a b' x", "https://example.com/a%20b", 1000],
  [` 2.5 , "/q" `, "https://example.com/q", 2000],
  ["0 /plain ", "https://example.com/plain", 0],
  ["0;url = other", "https://example.com/dir/other", 0],
  ["url=/x", null, 0],
  ["0x", null, 0],
  ["0;url=https://[", null, 0],
  ["", null, 0],
])("a refresh to %j", (content, url, delay) => {
  vi.useFakeTimers();
  try {
    const { env, navigate, document } = openPage(`<noscript><meta http-equiv=refresh content="0;url=/no"></noscript>
      <meta http-equiv=other content="0;url=/no"><meta http-equiv=REFRESH><meta id=m http-equiv=REFRESH content=x><meta http-equiv=refresh content="9;url=/last">`);
    document.querySelector("#m")!.setAttribute("content", content);
    env.ready();
    if (delay) {
      vi.advanceTimersByTime(delay - 1);
      expect(navigate).not.toHaveBeenCalled();
    }
    vi.advanceTimersByTime(url ? 1 : 8999);
    const from = document.URL;
    expect(navigate.mock.calls).toEqual(url ? [[{ url, from, replace: true }]] : []);
    vi.advanceTimersByTime(10_000);
    expect(navigate.mock.calls).toEqual([[{ url: url ?? "https://example.com/last", from, replace: true }]]);
  } finally {
    vi.useRealTimers();
  }
});
