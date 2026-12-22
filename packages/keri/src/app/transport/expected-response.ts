/** What the caller of a TCP send expects back on the same connection, and finding it while the peer may still go on. */
import { type CesrFrame, concatBytes, Ilks, parseFirst, ParserError, ShortageError, type Versionage } from "cesr-ts";
import type { QueryRequest } from "../../core/requests.ts";
import { envelopeFromFrame, hasUnsupportedNests } from "../protocol/parsering.ts";

/** The receipt of one sent event by one of its witnesses. */
export interface ExpectedReceipt {
  /** SAID of the event. */
  said: string;
  /** AID of the witness. */
  witness: string;
  /** Position of the witness among the event's witnesses, which an indexed signature names instead of the AID. */
  index: number;
}

/** The caller needs nothing back: output ends with the last byte, and what the peer still sends is only read. */
export interface NoResponse {
  kind: "none";
}

/** The send succeeds only with this receipt. When a stream holds several events, name the receipt that comes last. */
export interface ReceiptResponse {
  kind: "receipt";
  receipt: ExpectedReceipt;
  /** How long the caller waits for it, in milliseconds after the last byte was written. */
  withinMs: number;
}

/** The send succeeds only with an answer to the query it carries. */
export interface QueryResponse {
  kind: "query";
  query: QueryRequest;
  /** How long the caller waits for it, in milliseconds after the last byte was written. */
  withinMs: number;
}

/** A response the caller waits for, and for how long. The transport has no time of its own for this wait. */
export type AwaitedResponse = ReceiptResponse | QueryResponse;

/** What the caller of a TCP send expects back. Every caller states it. */
export type ExpectedResponse = NoResponse | AwaitedResponse;

/** For a send whose caller needs nothing back on the connection. */
export const NO_RESPONSE: NoResponse = { kind: "none" };

/** Event types of a key event log. */
const KEL_ILKS: readonly string[] = [Ilks.icp, Ilks.dip, Ilks.rot, Ilks.drt, Ilks.ixn];

/** Whether `frame` is the awaited response. Its signatures are not verified here. */
export function isAwaitedResponse(frame: CesrFrame, expected: AwaitedResponse): boolean {
  return expected.kind === "receipt"
    ? isExpectedReceipt(frame, expected.receipt)
    : isQueryAnswer(frame, expected.query);
}

/** Whether `frame` is the expected receipt with a signature of its witness. */
function isExpectedReceipt(frame: CesrFrame, { said, witness, index }: ExpectedReceipt): boolean {
  const isReceipt = frame.body.ilk === Ilks.rct && frame.body.ked?.d === said;
  if (!isReceipt || hasUnsupportedNests(frame)) return false;
  const { cigars, wigers } = envelopeFromFrame(frame);
  return cigars.some(({ verfer }) => verfer?.qb64 === witness) || wigers.some((siger) => siger.index === index);
}

/**
 * Whether `frame` answers `query`.
 *
 * A state notice is one reply. A replayed log is many messages, and nothing in them says which one is the last. It
 * counts as arrived with the first event that satisfies the query; the peer sends the rest before it ends its output.
 */
function isQueryAnswer(frame: CesrFrame, query: QueryRequest): boolean {
  switch (query.route) {
    case "logs":
      return isReplayedEvent(frame, query);
    case "ksn":
      return isStateNotice(frame, "/ksn/", query.pre);
    case "tsn":
      // The registry's notice comes first, then the credential's when one was asked for.
      return query.q.i
        ? isStateNotice(frame, "/tsn/credential/", query.q.i)
        : isStateNotice(frame, "/tsn/registry/", query.q.ri);
    case "tels": {
      const subject = frame.body.ked?.i;
      return subject === query.q.ri || (query.q.i !== "" && subject === query.q.i);
    }
  }
}

/** Whether `frame` is an event of the queried log, not older than the sequence number the query asks for. */
function isReplayedEvent({ body }: CesrFrame, { pre, q }: QueryRequest): boolean {
  const isEvent = KEL_ILKS.includes(body.ilk ?? "") && body.ked?.i === pre;
  if (!isEvent) return false;
  const oldest = "s" in q && q.s !== undefined ? Number.parseInt(q.s, 16) : 0;
  return Number.parseInt(String(body.ked?.s), 16) >= oldest;
}

/** Whether `frame` is a reply on `route` about the state of `subject`. */
function isStateNotice({ body }: CesrFrame, route: string, subject: string): boolean {
  const isReply = body.ilk === Ilks.rpy && String(body.ked?.r).startsWith(route);
  const data = body.ked?.a;
  return isReply && typeof data === "object" && data !== null && "i" in data && data.i === subject;
}

/**
 * Tells when the awaited response has arrived whole.
 *
 * The signature group of a message is counted, but whether another group follows it shows only with the next message or
 * the peer's end. The parser waits for that and this does not: it reads the bytes as if they ended here. It dispatches
 * nothing, so the parser still processes the response with everything that belongs to it.
 */
export class ResponseWatch {
  /** The response arrived whole. */
  isComplete = false;
  /** Received bytes from the start of the last message, which may go on. Nothing before them is read again. */
  private held: Uint8Array = new Uint8Array(0);
  /** How many held bytes the next reading needs. */
  private wanted = 1;
  private selected: Versionage | null = null;
  private isUnreadable = false;

  constructor(private readonly expected: AwaitedResponse) {}

  /** Take the next received bytes. @returns Whether they completed the response. */
  completedBy(chunk: Uint8Array): boolean {
    if (this.isComplete || this.isUnreadable) return false;
    this.held = concatBytes(this.held, chunk);
    this.isComplete = this.findResponse();
    if (this.isComplete) this.held = new Uint8Array(0);
    return this.isComplete;
  }

  private findResponse(): boolean {
    while (this.held.length >= this.wanted) {
      try {
        const { frames, consumed, selected } = parseFirst(this.held, this.selected);
        if (frames.some((frame) => isAwaitedResponse(frame, this.expected))) return true;
        const mayGoOn = consumed === this.held.length;
        if (mayGoOn) {
          this.wanted = consumed + 1;
          return false;
        }
        this.held = this.held.subarray(consumed);
        this.selected = selected;
        this.wanted = 1;
      } catch (error) {
        if (error instanceof ShortageError) this.wanted = error.needed;
        // The parser meets the same bytes and reports them.
        else if (error instanceof ParserError) this.isUnreadable = true;
        else throw error;
        return false;
      }
    }
    return false;
  }
}
