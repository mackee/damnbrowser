// performance.timing, whose names also work as marks in performance.measure.
import { DOMException } from "./intrinsics.js";
import { define, type Win } from "./page.js";

const LOADED = [
  "navigationStart", "fetchStart", "domainLookupStart", "domainLookupEnd", "connectStart", "connectEnd",
  "requestStart", "responseStart", "responseEnd", "domLoading",
] as const;
const LATER = [
  "unloadEventStart", "unloadEventEnd", "redirectStart", "redirectEnd", "secureConnectionStart", "domInteractive",
  "domContentLoadedEventStart", "domContentLoadedEventEnd", "domComplete", "loadEventStart", "loadEventEnd",
] as const;
type Name = (typeof LOADED)[number] | (typeof LATER)[number];

/** Returns a function that records that an event of the page's load happens now. */
export function installTiming(win: Win): (...names: Name[]) => void {
  const { performance } = win;
  const start = Math.floor(performance.timeOrigin);
  // Zero stands for what has not happened.
  const timing = {} as Record<Name, number>;
  for (const name of LOADED) timing[name] = start;
  for (const name of LATER) timing[name] = 0;
  define(performance, "timing", Object.create({ toJSON: () => ({ ...timing }) }, Object.getOwnPropertyDescriptors(timing)));
  const shown = performance.timing as unknown as Record<Name, number>;

  const resolve = (mark: unknown): unknown => {
    if (typeof mark !== "string" || !Object.hasOwn(timing, mark)) return mark;
    const time = timing[mark as Name];
    if (time === 0) throw new DOMException(`${mark} has not happened`, "InvalidAccessError");
    return time - start;
  };
  const measure = performance.measure.bind(performance) as (name: string, from?: unknown, to?: unknown) => PerformanceMeasure;
  define(performance, "measure", (name: string, from?: unknown, to?: unknown) => {
    if (typeof from !== "object" || from === null) return measure(name, resolve(from), resolve(to));
    const options = { ...from } as PerformanceMeasureOptions;
    for (const key of ["start", "end"] as const) if (options[key] != null) options[key] = resolve(options[key]) as number;
    return measure(name, options);
  });
  return (...names) => {
    for (const name of names) timing[name] = shown[name] = start + Math.floor(performance.now());
  };
}
