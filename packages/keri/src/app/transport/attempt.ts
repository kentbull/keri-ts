/** How long one network attempt may go without progress. */
import { type Operation, resource, scoped } from "npm:effection@^3.6.0";
import { abortable } from "../runtime/abortable.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { collectBytes } from "./byte-source.ts";
import type { HttpClient, HttpRequestInit, HttpResponse, HttpStreamResponse } from "./http-client.ts";
import type { TcpDialer } from "./tcp-dialer.ts";
import { TransportError } from "./transport-error.ts";

/**
 * How long one network attempt may go without progress: until the response headers, and then between two chunks of
 * the answer. An answer that keeps arriving may take as long as it needs, so a large key event log over a slow link
 * completes. TCP attempts have the same limit in their own messenger.
 *
 * KERIpy has no such limit; without one, a peer that accepts a connection and never answers holds its worker forever.
 */
export const NETWORK_ATTEMPT_LIMIT_MS = 30_000;

/**
 * The slowest upload that is waited for, in bytes per millisecond: 64 kbit/s, a poor mobile link.
 *
 * `fetch` does not report how much of a request has been sent, so a slow upload looks like a silent peer. The time
 * to the response headers therefore grows with the request body by {@link uploadAllowanceMs}.
 */
const SLOWEST_UPLOAD_BYTES_PER_MS = 8;

/** The time a request body of `bytes` may take to leave this host, on top of the wait for the answer. */
export function uploadAllowanceMs(bytes: number): number {
  return Math.ceil(bytes / SLOWEST_UPLOAD_BYTES_PER_MS);
}

/** The size of a prepared request body. */
function bodySize(body: HttpRequestInit["body"]): number {
  if (!body) return 0;
  return typeof body === "string" ? new TextEncoder().encode(body).length : body.byteLength;
}

/**
 * An HTTP client whose requests end when they make no progress for {@link NETWORK_ATTEMPT_LIMIT_MS}.
 *
 * The time a consumer spends between two reads is its own and is not counted. The end is a `TransportError`, raised
 * after the connection has closed, so callers treat it as an unreachable peer.
 */
class ProgressLimitedHttpClient implements HttpClient {
  readonly tcp?: TcpDialer;

  constructor(private readonly http: HttpClient, private readonly clock: RuntimeClock) {
    this.tcp = http.tcp;
  }

  request(url: string, init: HttpRequestInit = {}): Operation<HttpResponse> {
    const open = this.open.bind(this);
    return scoped(function*() {
      const response = yield* open(url, init);
      const body = yield* abortable((signal) => collectBytes(response.body(signal)), init.signal ?? undefined);
      return { status: response.status, ok: response.ok, headers: response.headers, body };
    });
  }

  open(url: string, init: HttpRequestInit = {}): Operation<HttpStreamResponse> {
    const { http, clock } = this;
    return resource<HttpStreamResponse>(function*(provide) {
      const stalled = new AbortController();
      const signal = init.signal ? AbortSignal.any([stalled.signal, init.signal]) : stalled.signal;
      const limitMs = NETWORK_ATTEMPT_LIMIT_MS + uploadAllowanceMs(bodySize(init.body));
      const endSilent = () => stalled.abort(new TransportError(`No answer from ${url} within ${limitMs} ms.`));
      const timer = clock.setTimeout(endSilent, limitMs);
      let response: HttpStreamResponse;
      try {
        response = yield* http.open(url, { ...init, signal });
      } finally {
        clock.clearTimeout(timer);
      }
      yield* provide({
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        body: (consumer) => progressingChunks(response.body(consumer), clock, stalled, url),
      });
    });
  }
}

/** Pass on the chunks of `source`; abort `stalled` when the next one does not arrive in time. */
async function* progressingChunks(
  source: AsyncIterable<Uint8Array>,
  clock: RuntimeClock,
  stalled: AbortController,
  url: string,
): AsyncGenerator<Uint8Array> {
  const endStalled = () =>
    stalled.abort(new TransportError(`The answer from ${url} stopped for ${NETWORK_ATTEMPT_LIMIT_MS} ms.`));
  const chunks = source[Symbol.asyncIterator]();
  try {
    while (true) {
      const timer = clock.setTimeout(endStalled, NETWORK_ATTEMPT_LIMIT_MS);
      let next: IteratorResult<Uint8Array>;
      try {
        next = await chunks.next();
      } finally {
        clock.clearTimeout(timer);
      }
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await chunks.return?.();
  }
}

/**
 * Run one network attempt in its own scope with a client that ends when it makes no progress.
 *
 * - `attempt` sends everything through the client it is given; a request through another client has no limit
 * - `attempt` must read the answer's body itself: the connection closes when it returns
 * - a fault inside the attempt propagates unchanged
 *
 * @param clock Runtime clock the limits are measured on.
 * @param http Borrowed HTTP implementation selected by composition.
 * @param attempt The attempt; everything it opens closes with it.
 * @returns What the attempt returned.
 * @throws TransportError when the peer was silent for too long, so callers treat it as an unreachable peer.
 */
export function withinAttempt<T>(
  clock: RuntimeClock,
  http: HttpClient,
  attempt: (http: HttpClient) => Operation<T>,
): Operation<T> {
  const limited = new ProgressLimitedHttpClient(http, clock);
  return scoped(() => attempt(limited));
}
