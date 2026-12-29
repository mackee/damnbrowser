import { expect, test } from "vitest";
import { openPage } from "./page.js";

test("performance.timing follows the load of the page", () => {
  const { win, env } = openPage();
  const { timing } = win.performance;
  const start = Math.floor(win.performance.timeOrigin);
  for (const name of ["navigationStart", "fetchStart", "responseEnd", "domLoading"] as const) expect(timing[name]).toBe(start);
  expect(timing.redirectStart).toBe(0);
  const during: Record<string, number[]> = {};
  const note = (name: string) => () => {
    during[name] = [timing.domInteractive, timing.domContentLoadedEventStart, timing.domContentLoadedEventEnd, timing.domComplete, timing.loadEventStart, timing.loadEventEnd];
  };
  win.addEventListener("DOMContentLoaded", note("content"));
  win.addEventListener("load", note("load"));
  expect(timing.domInteractive).toBe(0);
  env.ready();
  expect(during.content!.map((time) => time >= start)).toEqual([true, true, false, false, false, false]);
  expect(during.load!.map((time) => time >= start)).toEqual([true, true, true, true, true, false]);
  expect(timing.loadEventEnd).toBeGreaterThanOrEqual(timing.navigationStart);
  expect(timing.toJSON()).toEqual({ ...timing });
});

test("measure accepts the names in performance.timing", () => {
  const { win, env } = openPage();
  const { performance } = win;
  expect(performance.measure("m", "navigationStart").startTime).toBe(0);
  expect(performance.measure("m", { start: "fetchStart", end: 5 }).duration).toBe(5);
  expect(performance.measure("m", { start: 2, duration: 3 }).duration).toBe(3);
  expect(performance.measure("m").startTime).toBe(0);
  expect(() => performance.measure("m", "domComplete")).toThrow(expect.objectContaining({ name: "InvalidAccessError" }));
  expect(() => performance.measure("m", "unknown")).toThrow(expect.objectContaining({ name: "SyntaxError" }));
  env.ready();
  const { timing } = performance;
  expect(performance.measure("m", "navigationStart", "domComplete").duration).toBe(timing.domComplete - timing.navigationStart);
});
