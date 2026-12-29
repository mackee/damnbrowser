// The entry point of the bundle that damnbrowser.go runs before a page.
import { createEnvironment, type Environment } from "./environment.js";
import { moduleName } from "./module-name.js";
import type { Win } from "./page.js";

declare global {
  /** Provided by damnbrowser.go. */
  function __browser_fetch(url: string): string;
  var __browser: Environment;
}

/** Returns the page's scripts as JSON. */
function boot(html: string, url: string, userAgent: string): string {
  const host = {
    fetchText: __browser_fetch,
    importModule: (src: string) => import(moduleName(src)),
  };
  globalThis.__browser = createEnvironment(globalThis as Win, host, html, url, userAgent);
  return JSON.stringify(__browser.scripts);
}

Object.assign(globalThis, { __browser_boot: boot });
