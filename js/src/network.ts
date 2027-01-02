import { packMode, unwrap } from "./fetch.js";
import { AbortController, Blob, clearTimeout, DOMException, Headers, Request, setTimeout, TextDecoder, URL } from "./intrinsics.js";
import { Listeners } from "./listeners.js";
import { define, type Page } from "./page.js";

const NULL_BODY = /^(GET|HEAD)$/i;
const NORMALIZED = /^(DELETE|GET|HEAD|OPTIONS|POST|PUT)$/i;

export function installNetwork(page: Page): void {
  const { win, activity, baseURL, userAgent } = page;
  const engineFetch = win.fetch;
  const native: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has("User-Agent")) headers.set("User-Agent", userAgent);
    const request = input instanceof Request ? input : undefined;
    const mode = packMode(init?.redirect ?? request?.redirect, init?.credentials ?? request?.credentials);
    const signal = init?.signal ?? request?.signal;
    return engineFetch(input, { ...init, headers, redirect: mode }).then((response) => unwrap(response, signal));
  };
  define(win, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    // The engine does not know the page's URL, so relative URLs end here.
    const target = input instanceof Request ? input : new URL(String(input), baseURL()).href;
    return activity.track(native(target, init));
  });
  define(win, "Request", new Proxy(Request, {
    construct: (Class, [input, ...init]: ConstructorParameters<typeof Request>, target) =>
      Reflect.construct(Class, [input instanceof Request ? input : new URL(String(input), baseURL()).href, ...init], target) as Request,
  }));
  define(win, "ProgressEvent", createProgressEvent(win));
  define(win, "XMLHttpRequest", createXMLHttpRequest(page, native));
}

function createProgressEvent(win: Page["win"]) {
  return class ProgressEvent extends win.Event {
    readonly lengthComputable: boolean;
    readonly loaded: number;
    readonly total: number;
    constructor(type: string, init: ProgressEventInit = {}) {
      super(type, init);
      this.lengthComputable = init.lengthComputable ?? false;
      this.loaded = init.loaded ?? 0;
      this.total = init.total ?? 0;
    }
  };
}

const enum State { UNSENT, OPENED, HEADERS_RECEIVED, LOADING, DONE }

/** XMLHttpRequest on top of fetch. Synchronous requests are not supported. */
export function createXMLHttpRequest({ win, activity, baseURL }: Page, fetch: typeof globalThis.fetch) {
  const invalidState = (message: string) => new DOMException(message, "InvalidStateError");

  class Target {
    readonly #listeners = new Listeners();
    addEventListener(...args: Parameters<Listeners["add"]>) { this.#listeners.add(...args); }
    removeEventListener(...args: Parameters<Listeners["remove"]>) { this.#listeners.remove(...args); }
    dispatchEvent(event: Event) {
      for (const name of ["target", "currentTarget"]) Object.defineProperty(event, name, { value: this, configurable: true });
      this.#listeners.emit(this, event);
      return !event.defaultPrevented;
    }
  }

  class XMLHttpRequest extends Target {
    static readonly UNSENT = State.UNSENT;
    static readonly OPENED = State.OPENED;
    static readonly HEADERS_RECEIVED = State.HEADERS_RECEIVED;
    static readonly LOADING = State.LOADING;
    static readonly DONE = State.DONE;
    readonly UNSENT = State.UNSENT;
    readonly OPENED = State.OPENED;
    readonly HEADERS_RECEIVED = State.HEADERS_RECEIVED;
    readonly LOADING = State.LOADING;
    readonly DONE = State.DONE;
    readonly upload = new Target();
    timeout = 0;
    withCredentials = false;
    responseType: XMLHttpRequestResponseType = "";

    #readyState: State = State.UNSENT;
    #response: Response | undefined;
    #body: unknown = null;
    #method = "";
    #url = "";
    #requestHeaders = new Headers();
    #abort: AbortController | undefined;

    get readyState() { return this.#readyState; }
    get status() { return this.#response?.status ?? 0; }
    get statusText() { return this.#response?.statusText ?? ""; }
    get responseURL() { return (this.#response?.url ?? "").replace(/#.*/s, ""); }
    get response() { return this.#body ?? (this.#isText ? "" : null); }
    get responseText() {
      if (!this.#isText) throw invalidState(`responseText is not available for responseType ${this.responseType}`);
      return this.response as string;
    }
    get #isText() { return this.responseType === "" || this.responseType === "text"; }

    open(method: string, url: string | URL) {
      if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(method)) throw new DOMException(`invalid method ${method}`, "SyntaxError");
      if (/^(CONNECT|TRACE|TRACK)$/i.test(method)) throw new DOMException(`forbidden method ${method}`, "SecurityError");
      if (!URL.canParse(String(url), baseURL())) throw new DOMException(`invalid URL ${url}`, "SyntaxError");
      this.#cancel();
      this.#method = NORMALIZED.test(method) ? method.toUpperCase() : method;
      this.#url = new URL(url, baseURL()).href;
      this.#requestHeaders = new Headers();
      this.#response = undefined;
      this.#body = null;
      this.#become(State.OPENED);
    }

    setRequestHeader(name: string, value: string) {
      if (this.#readyState !== State.OPENED || this.#abort) throw invalidState("the request is not open");
      this.#requestHeaders.append(name, value);
    }

    overrideMimeType() {}
    getResponseHeader(name: string) { return this.#response?.headers.get(name) ?? null; }
    getAllResponseHeaders() {
      return [...(this.#response?.headers ?? new Headers())].map(([name, value]) => `${name}: ${value}\r\n`).join("");
    }

    send(body?: BodyInit | null) {
      if (this.#readyState !== State.OPENED || this.#abort) throw invalidState("the request is not open");
      const abort = (this.#abort = new AbortController());
      const init: RequestInit = { method: this.#method, headers: this.#requestHeaders, signal: abort.signal, credentials: this.withCredentials ? "include" : "same-origin" };
      if (body != null && !NULL_BODY.test(this.#method)) init.body = body;
      this.#progress("loadstart");
      if (this.#abort === abort) void activity.track(this.#run(abort, init));
    }

    abort() {
      const active = this.#cancel();
      if (active && this.#readyState !== State.DONE) this.#finish("abort");
      if (this.#readyState === State.DONE) this.#readyState = State.UNSENT;
    }

    /** Stops the request in flight, if any. Its #run then does nothing more. */
    #cancel() {
      const abort = this.#abort;
      this.#abort = undefined;
      abort?.abort();
      return abort !== undefined;
    }

    #become(state: State) {
      this.#readyState = state;
      this.dispatchEvent(new win.Event("readystatechange"));
    }

    #progress(type: string, loaded = 0) {
      this.dispatchEvent(new win.ProgressEvent(type, { loaded }));
    }

    #finish(type: "abort" | "error" | "timeout") {
      this.#abort = undefined;
      this.#response = undefined;
      this.#body = null;
      this.#become(State.DONE);
      this.#progress(type);
      this.#progress("loadend");
    }

    async #run(abort: AbortController, init: RequestInit) {
      const timer = this.timeout > 0 ? setTimeout(() => {
        if (this.#abort !== abort) return;
        this.#cancel();
        this.#finish("timeout");
      }, this.timeout) : undefined;
      try {
        const response = await fetch(this.#url, init);
        if (this.#abort !== abort) return;
        this.#response = response;
        this.#become(State.HEADERS_RECEIVED);
        const bytes = await response.arrayBuffer();
        if (this.#abort !== abort) return;
        this.#body = this.#decode(bytes, response);
        this.#become(State.LOADING);
        this.#progress("progress", bytes.byteLength);
        if (this.#abort !== abort) return;
        this.#abort = undefined;
        this.#become(State.DONE);
        this.#progress("load", bytes.byteLength);
        this.#progress("loadend", bytes.byteLength);
      } catch {
        if (this.#abort === abort) this.#finish("error");
      } finally {
        clearTimeout(timer);
      }
    }

    #decode(bytes: ArrayBuffer, response: Response): unknown {
      const type = response.headers.get("content-type") ?? "";
      if (this.responseType === "arraybuffer") return bytes;
      if (this.responseType === "blob") return new Blob([bytes], { type });
      if (this.responseType === "json") {
        try {
          return JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          return null;
        }
      }
      if (this.responseType === "document") {
        const mime = /\bxml\b/.test(type) ? "text/xml" : "text/html";
        return new win.DOMParser().parseFromString(new TextDecoder().decode(bytes), mime);
      }
      return new TextDecoder(charset(type)).decode(bytes);
    }
  }
  return XMLHttpRequest;
}

function charset(contentType: string): string {
  const label = /;\s*charset="?([^";\s]+)/i.exec(contentType)?.[1];
  try {
    return new TextDecoder(label).encoding;
  } catch {
    return "utf-8";
  }
}
