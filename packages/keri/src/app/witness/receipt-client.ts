/** Controller-side witness transport: HTTP receipts, explicit media fallback and TCP delivery with reply intake. */
import { Cigar, concatBytes, Counter, type Siger, type Versionage, Vrsn_1_0 } from "cesr-ts";
import { type Operation, race } from "npm:effection@^3.6.0";
import { ValidationError } from "../../core/errors.ts";
import { Schemes } from "../../core/schemes.ts";
import { type Hab } from "../identity/habbing.ts";
import { type ProtocolProcessor } from "../protocol/protocol-processing.ts";
import { abortable } from "../runtime/abortable.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { waitOnClock } from "../runtime/workflow-contract.ts";
import { withinAttempt } from "../transport/attempt.ts";
import { collectBytes } from "../transport/byte-source.ts";
import { buildCesrRequest, CESR_CONTENT_TYPE, KERIPY_CESR_JSON_CONTENT_TYPE } from "../transport/cesr-http.ts";
import type { ExpectedResponse } from "../transport/expected-response.ts";
import type { HttpClient, HttpStreamResponse } from "../transport/http-client.ts";
import { HTTPMessenger } from "../transport/http-messenger.ts";
import { requireTcpDialer } from "../transport/tcp-dialer.ts";
import { TransportError } from "../transport/transport-error.ts";
import { inspectReceiptMessage } from "./receipt-messages.ts";

/**
 * How long one witness may take to receipt one event, over TCP or after a 202 answer over HTTP.
 *
 * Somebody often waits for the submission, and a failed one is repeated, so a longer wait helps nobody.
 */
export const WITNESS_RECEIPT_LIMIT_MS = 30_000;
/** Milliseconds before the second ask; each later delay doubles up to the last. */
const FIRST_POLL_DELAY_MS = 100;
const LAST_POLL_DELAY_MS = 1_000;

const KERIPY_CONTENT_TYPE_ERROR = "content type";

const WITNESS_HTTP_CONTENT_TYPES = [
  CESR_CONTENT_TYPE,
  KERIPY_CESR_JSON_CONTENT_TYPE,
] as const;

/** Controller-side result of posting to one witness receipt endpoint. */
export type WitnessReceiptEndpointResponse =
  | {
    kind: "accepted";
    status: 200;
    body: Uint8Array;
    wigers: readonly Siger[];
    cigars: readonly Cigar[];
  }
  | { kind: "escrow"; status: 202 }
  | { kind: "reject"; status: number; message: string };

/**
 * Receipt endpoints return one finite proof; cancellation joins the reader before leaving this operation.
 *
 * @param response Borrowed finite receipt-proof HTTP response.
 * @returns Complete proof bytes after read cleanup.
 */
function* readResponseBytes(response: HttpStreamResponse): Operation<Uint8Array> {
  return yield* abortable((signal) => collectBytes(response.body(signal)));
}

/** Return the full advertised scheme map for one witness endpoint. */
function witnessUrls(
  hab: Hab,
  witness: string,
): Record<string, string> {
  return hab.fetchUrls(witness);
}

/** Resolve the HTTP or HTTPS witness endpoint when available. */
export function witnessHttpUrl(
  hab: Hab,
  witness: string,
): string | null {
  const urls = witnessUrls(hab, witness);
  return urls[Schemes.https] ?? urls[Schemes.http] ?? null;
}

/** Resolve the TCP witness endpoint when available. */
export function witnessTcpUrl(
  hab: Hab,
  witness: string,
): string | null {
  const urls = witnessUrls(hab, witness);
  return urls[Schemes.tcp] ?? null;
}

/** Choose the generic witness transport URL: HTTP first, TCP fallback second. */
function preferredWitnessTransportUrl(
  hab: Hab,
  witness: string,
): string | null {
  return witnessHttpUrl(hab, witness) ?? witnessTcpUrl(hab, witness);
}

/** The event whose stored receipt is asked for; without a sequence number or SAID the witness answers for its latest. */
export interface WitnessReceiptQuery {
  pre: string;
  sn?: number;
  said?: string;
}

/** Terminal state of one witness delivery; `unreachable` carries only failures a remote party can cause. */
export type WitnessDelivery =
  | { kind: "delivered" }
  | { kind: "unreachable"; witness: string; error: Error };

/** What one witness delivery borrows, and what it expects of the witness. */
export interface WitnessDeliveryOptions {
  /** HTTP implementation selected by composition; its dialer opens TCP connections. */
  http: HttpClient;
  /** Epoch-millisecond now and millisecond timer delays. */
  clock: RuntimeClock;
  /** Processor of what a TCP witness answers on the same socket; null reads and discards it. */
  protocol: ProtocolProcessor | null;
  /** HTTP Authorization header value. */
  auth?: string;
  /** What a TCP witness must answer on the same socket, and in what time; a response requires `protocol`. HTTP ignores it. */
  expects: ExpectedResponse;
}

/**
 * Deliver one message to a witness, reporting remote failure as data. Nothing to send counts as delivered.
 *
 * Send via HTTP first; the protocol processor receives what a TCP witness answers on the same socket.
 * Actual socket/parser cleanup finishes before this borrowed protocol processor can be released.
 *
 * @param hab Local signing habitat; its state/store lifetime remains with the caller.
 * @param witness Target witness AID whose accepted locations choose HTTP-first/TCP fallback.
 * @param bytes Complete signed event/introduction wire.
 * @param options Borrowed services, optional authorization and the expected response.
 * @returns `unreachable` when the witness advertises no endpoint, refuses over HTTP, or the connection fails
 * (`TransportError`); the caller decides whether to retry later. Parser, storage, programmer and cleanup
 * failures still throw.
 */
export function* deliverWitnessMessage(
  hab: Hab,
  witness: string,
  bytes: Uint8Array,
  { http, clock, protocol, auth, expects }: WitnessDeliveryOptions,
): Operation<WitnessDelivery> {
  if (bytes.length === 0) return { kind: "delivered" };
  const url = preferredWitnessTransportUrl(hab, witness);
  if (!url) {
    return {
      kind: "unreachable",
      witness,
      error: new ValidationError(`Unable to find a valid endpoint for witness ${witness}.`),
    };
  }

  try {
    const parsed = new URL(url);
    if (parsed.protocol === "tcp:") {
      yield* requireTcpDialer(http).messenger(url, clock, protocol).send(bytes, {
        expects,
        local: true,
      });
      return { kind: "delivered" };
    }

    const headers = auth ? { Authorization: auth } : undefined;
    const outcome = yield* withinAttempt(
      clock,
      http,
      (limited) => new HTTPMessenger(url, limited, { destination: witness, headers }).send(bytes),
    );
    if (outcome.kind === "refuse") return { kind: "unreachable", witness, error: outcome.error };
    return { kind: "delivered" };
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
    return { kind: "unreachable", witness, error };
  }
}

/**
 * Send one message to a witness for callers that require delivery.
 *
 * @throws The delivery's remote failure (missing endpoint, peer refusal, transport) and any local failure.
 */
export function* sendWitnessMessage(
  hab: Hab,
  witness: string,
  bytes: Uint8Array,
  options: WitnessDeliveryOptions,
): Operation<void> {
  const delivery = yield* deliverWitnessMessage(hab, witness, bytes, options);
  if (delivery.kind === "unreachable") throw delivery.error;
}

function isKeripyContentTypeRejection(
  status: number,
  contentType: string,
  responseText: string,
): boolean {
  return status === 406
    && contentType === CESR_CONTENT_TYPE
    && responseText.toLowerCase().includes(KERIPY_CONTENT_TYPE_ERROR);
}

/**
 * Poll one witness `GET /receipts` endpoint until the receipt becomes available, or {@link WITNESS_RECEIPT_LIMIT_MS}
 * has passed, also in the middle of an ask. KERIpy asks without a limit.
 *
 * @param hab Local signing habitat; its state/store lifetime remains with the caller.
 * @param witness Witness AID whose HTTP receipt endpoint is selected.
 * @param pre Event subject AID.
 * @param sn Event sequence number.
 * @param said Exact event SAID to verify against returned proof.
 * @param http Borrowed HTTP implementation selected by composition.
 * @param clock Runtime clock that limits each request.
 * @param gvrsn Configured endpoint's reply attachment genus, selected before its complete response body.
 * @returns Receipt endpoint status and wire result for later verification; HTTP success alone is not accepted witness state.
 */
export function* pollWitnessReceipt(
  hab: Hab,
  witness: string,
  pre: string,
  sn: number,
  said: string,
  http: HttpClient,
  clock: RuntimeClock,
  gvrsn: Versionage = Vrsn_1_0,
): Operation<WitnessReceiptEndpointResponse> {
  const httpUrl = witnessHttpUrl(hab, witness);
  if (!httpUrl) {
    return {
      kind: "reject",
      status: 400,
      message: `Witness ${witness} does not advertise an HTTP(S) endpoint for receipt polling.`,
    };
  }

  const dueAt = clock.now() + WITNESS_RECEIPT_LIMIT_MS;
  let delayMs = FIRST_POLL_DELAY_MS;
  for (let leftMs = WITNESS_RECEIPT_LIMIT_MS; leftMs > 0; leftMs = dueAt - clock.now()) {
    const response = yield* race([
      waitOnClock(clock, leftMs),
      getWitnessReceiptEndpoint(hab, witness, { pre, sn, said }, http, clock, gvrsn),
    ]);
    if (!response) break;
    const hasNoReceiptYet = response.kind === "escrow" || (response.kind === "reject" && response.status === 404);
    if (!hasNoReceiptYet) return response;
    yield* waitOnClock(clock, Math.max(0, Math.min(delayMs, dueAt - clock.now())));
    delayMs = Math.min(delayMs * 2, LAST_POLL_DELAY_MS);
  }

  return {
    kind: "reject",
    status: 408,
    message: `Timed out waiting for witness receipt from ${witness}.`,
  };
}

/**
 * Request one witness receipt via `POST /receipts`.
 *
 * @param hab Local signing habitat; its state/store lifetime remains with the caller.
 * @param witness Witness AID whose HTTP receipt endpoint is selected.
 * @param message Complete signed event wire requesting a witness receipt.
 * @param http Borrowed HTTP implementation selected by composition.
 * @param clock Runtime clock that limits each request.
 * @param auth Optional witness HTTP Authorization value.
 * @param gvrsn Reply attachment genus; the caller already encoded request proofs with this endpoint's selection.
 * @returns Receipt endpoint status and wire result for later verification; HTTP success alone is not accepted witness state.
 */
export function* postWitnessReceiptEndpoint(
  hab: Hab,
  witness: string,
  message: Uint8Array,
  http: HttpClient,
  clock: RuntimeClock,
  auth?: string,
  gvrsn: Versionage = Vrsn_1_0,
): Operation<WitnessReceiptEndpointResponse> {
  const url = witnessHttpUrl(hab, witness);
  if (!url) {
    return {
      kind: "reject",
      status: 400,
      message: `Witness ${witness} does not advertise an HTTP(S) receipt endpoint.`,
    };
  }

  const responseUrl = new URL(url);
  responseUrl.pathname = `${responseUrl.pathname.replace(/\/+$/, "") || ""}/receipts`;
  let lastStatus = 0;
  let lastText = "";
  for (const contentType of WITNESS_HTTP_CONTENT_TYPES) {
    const request = buildCesrRequest(message, {
      contentType,
      destination: witness,
    });
    const response = yield* withinAttempt(clock, http, function*(limited) {
      const response = yield* limited.open(responseUrl.toString(), {
        method: "POST",
        headers: { ...request.headers, ...(auth ? { Authorization: auth } : {}) },
        body: request.body,
      });
      // Escrow is a status-only result. Other outcomes require their complete proof/diagnostic body.
      const body = response.status === 202 ? new Uint8Array() : yield* readResponseBytes(response);
      return { status: response.status, body };
    });
    if (response.status === 202) {
      return { kind: "escrow", status: 202 };
    }
    if (response.status === 200) {
      const body = gvrsn.major === 1 ? response.body : concatBytes(Counter.makeGVC(gvrsn), response.body);
      const inspected = inspectReceiptMessage(body);
      return {
        kind: "accepted",
        status: 200,
        body,
        wigers: inspected.wigers,
        cigars: inspected.cigars,
      };
    }
    const body = response.body;
    lastStatus = response.status;
    lastText = new TextDecoder().decode(body);
    if (isKeripyContentTypeRejection(response.status, contentType, lastText)) {
      continue;
    }
    return { kind: "reject", status: response.status, message: lastText };
  }
  return {
    kind: "reject",
    status: lastStatus,
    message: lastText,
  };
}

/**
 * Request one stored witness receipt via `GET /receipts`.
 *
 * @param hab Local signing habitat; its state/store lifetime remains with the caller.
 * @param witness Witness AID whose HTTP receipt endpoint is selected.
 * @param query Receipt lookup subject, sequence and digest fields.
 * @param http Borrowed HTTP implementation selected by composition.
 * @param clock Runtime clock that limits each request.
 * @param gvrsn Explicit response attachment genus; preserve v1 by default.
 * @returns Receipt endpoint status and wire result for later verification; HTTP success alone is not accepted witness state.
 */
export function* getWitnessReceiptEndpoint(
  hab: Hab,
  witness: string,
  query: WitnessReceiptQuery,
  http: HttpClient,
  clock: RuntimeClock,
  gvrsn: Versionage = Vrsn_1_0,
): Operation<WitnessReceiptEndpointResponse> {
  const url = witnessHttpUrl(hab, witness);
  if (!url) {
    return {
      kind: "reject",
      status: 400,
      message: `Witness ${witness} does not advertise an HTTP(S) receipt endpoint.`,
    };
  }
  const endpoint = new URL(url);
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "") || ""}/receipts`;
  endpoint.searchParams.set("pre", query.pre);
  if (query.sn !== undefined) {
    endpoint.searchParams.set("sn", String(query.sn));
  }
  if (query.said) {
    endpoint.searchParams.set("said", query.said);
  }

  const response = yield* withinAttempt(
    clock,
    http,
    (limited) => limited.request(endpoint.toString(), { method: "GET" }),
  );
  if (response.status !== 200) {
    const body = response.body;
    return {
      kind: "reject",
      status: response.status,
      message: new TextDecoder().decode(body),
    };
  }
  const body = gvrsn.major === 1 ? response.body : concatBytes(Counter.makeGVC(gvrsn), response.body);
  const inspected = inspectReceiptMessage(body);
  return {
    kind: "accepted",
    status: 200,
    body,
    wigers: inspected.wigers,
    cigars: inspected.cigars,
  };
}
