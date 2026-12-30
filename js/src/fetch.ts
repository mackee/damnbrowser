// The network part of the engine's fetch, replaced by requests that
// network.go makes. They have the cookies of the page, which never get here.
import { Headers, ReadableStream, Response } from "./intrinsics.js";

/** Functions of network.go. Callbacks get an error message or null first. */
export interface Wire {
  send(request: string, body: Uint8Array | null, callback: (error: string | null, head?: string) => void): void;
  /** Reads the next part of a response, or null at its end. */
  receive(id: string, callback: (error: string | null, bytes?: Uint8Array<ArrayBuffer> | null) => void): void;
  end(id: string): void;
}

/** What the engine's fetch passes on after it has normalized its arguments. */
interface Init {
  method?: string;
  headers: Record<string, string>;
  body?: Uint8Array;
  redirect?: string;
  __abortId?: string;
}

interface Head {
  readonly url: string;
  readonly status: number;
  readonly statusText: string;
  readonly redirected: boolean;
  readonly headers: [string, string][];
}

/** The engine drops init.credentials, so it travels within init.redirect. */
export function packMode(redirect: string | undefined, credentials: string | undefined): RequestRedirect {
  return `${redirect ?? "follow"} ${credentials ?? "same-origin"}` as RequestRedirect;
}

/**
 * The engine's fetch counts each use of a body, but a real Response reads its
 * body through its own methods, which would count twice. It leaves functions
 * alone, so the response travels in one.
 */
export type Wrapped = (signal?: AbortSignal | null) => Response;
export const unwrap = (response: Response | Wrapped, signal?: AbortSignal | null): Response =>
  (typeof response === "function" ? response(signal) : response);

const NULL_BODY = new Set([204, 205, 304]);

export function createFetch(wire: Wire, from: () => string) {
  let last = 0;
  const receive = (id: string, signal?: AbortSignal | null) => new Promise<Uint8Array<ArrayBuffer> | null>((resolve, reject) => {
    wire.receive(id, (error, bytes) => (error === null ? resolve(bytes!) : reject(signal?.aborted ? signal.reason : new TypeError(error))));
  });
  const respond = (id: string, { url, status, statusText, redirected, headers }: Head, signal?: AbortSignal | null): Response => {
    const empty = NULL_BODY.has(status);
    if (empty) wire.end(id);
    // The engine only listens until the head of the response is there.
    else signal?.addEventListener("abort", () => wire.end(id), { once: true });
    const body = empty ? null : new ReadableStream<Uint8Array>({
      async pull(controller) {
        const bytes = await receive(id, signal);
        if (bytes) controller.enqueue(bytes);
        else controller.close();
      },
      cancel: () => wire.end(id),
    });
    const response = new Response(body, { status, statusText, headers: new Headers(headers) });
    for (const [name, value] of Object.entries({ url, redirected, type: "basic" })) {
      Object.defineProperty(response, name, { value, configurable: true });
    }
    return response;
  };
  return {
    fetch: (url: string, init: Init) => new Promise<Wrapped>((resolve, reject) => {
      const id = init.__abortId ?? `n${++last}`;
      const [redirect, credentials] = (init.redirect ?? "").split(" ");
      const request = { id, url, method: init.method ?? "GET", from: from(), redirect, credentials, headers: Object.entries(init.headers) };
      wire.send(JSON.stringify(request), init.body ?? null, (error, head) => {
        if (error !== null) {
          reject(new TypeError(error));
          return;
        }
        resolve((signal) => respond(id, JSON.parse(head!) as Head, signal));
      });
    }),
    abort: (id: string) => wire.end(id),
  };
}
