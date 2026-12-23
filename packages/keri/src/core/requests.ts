/**
 * The work a protocol processor decides somebody must do, and what it reports to the host.
 *
 * - a request is not a fact: nothing stored says that it is owed, so it is held from the moment it is made until its one
 *   consumer takes it, and it is never copied to several workers
 * - one decision makes one request: an event's receipt and witness receipt, or the two replies to a TSN query, travel
 *   together, so whoever holds the request waits for nothing more
 * - a change of stored state is a fact (`packets.ts`) and is never sent here
 * - composition connects each kind to its consumer (`RequestOutlets` in `app/protocol/protocol-processing.ts`)
 */
import type { SealEvent, SerderKERI } from "cesr-ts";
import type { KramLateReason } from "./mailbox/kram-time.ts";
import type { MbxTopicCursor } from "./mailbox/mailbox-topics.ts";
import type { Outlet } from "./packets.ts";
import type { RegStateRecord, VcStateRecord } from "./records.ts";

/** KEL wire filters; the target lives in the request around them. */
export type KelQueryFields = {
  /** Optional lowercase hexadecimal first-seen ordinal at which replay starts. */
  fn?: string;
  /** Optional hexadecimal sequence-number selector. */
  s?: string;
  /** Optional event-seal SAD to locate an anchoring event; nested fields remain borrowed immutable data. */
  a?: ReturnType<typeof SealEvent.toSad>;
};

/** Filters of a TEL query. */
export interface TelQueryFields {
  /** Registry identifier whose transaction state is needed. */
  ri: string;
  /** Credential SAID whose transaction history is needed. */
  i: string;
}

/** Concrete built-in outbound query routes, correlated with their actual bodies. */
export type QueryInstruction =
  | {
    /** Built-in route selecting the corresponding query-body shape. */
    route: "logs";
    /** Route-specific wire filters; the subject AID is supplied separately by QueryRequest. */
    q: KelQueryFields;
  }
  | {
    /** Built-in route selecting the corresponding query-body shape. */
    route: "ksn";
    /** Route-specific wire filters; the subject AID is supplied separately by QueryRequest. */
    q: Pick<KelQueryFields, "fn" | "s"> & {
      /** Forbidden for ksn requests; anchor search belongs to logs. */
      a?: never;
    };
  }
  | {
    /** Built-in route selecting the corresponding query-body shape. */
    route: "tels" | "tsn";
    /** Route-specific wire filters; the subject AID is supplied separately by QueryRequest. */
    q: TelQueryFields;
  };

/**
 * How long a query over TCP waits for its answer, for a caller that has no reason to state another time.
 *
 * One worker sends every query, one after another, so a query without an answer holds all those behind it for this
 * long. An attester that has the state answers at once; one that does not keeps the query and says nothing. The time ends
 * with the first message of the answer, so a long replay needs no more.
 */
export const QUERY_ANSWER_LIMIT_MS = 5_000;

/** Deferred query work names its local signer and remote attester; it never borrows a Hab. */
export type QueryRequest = QueryInstruction & {
  /** Subject AID whose state is requested. */
  pre: string;
  /** Explicit local signer; unavailable means unresolved, without fallback. */
  signer?: string;
  /** Remote attester receiving the query, not the local signer. */
  src?: string;
  /** Ordered witness/attester overrides; copied when the request is queued. */
  wits?: string[];
  /**
   * How long the asker waits, over TCP, for the first message of the answer; the sender has no value of its own. See
   * {@link QUERY_ANSWER_LIMIT_MS}. Unused where the answer does not come on the connection (HTTP, a relay).
   */
  answerWithinMs: number;
};

/** Sign and send what this host owes the controller of an event it accepted. */
export interface AcknowledgeRequest {
  kind: "acknowledge";
  /** The accepted event. */
  serder: SerderKERI;
  /** Whether the host's own habitat owes a receipt; false for an event of a local identifier. */
  receipt: boolean;
  /** A local habitat the event lists as witness, which owes a witness receipt; null when none does. */
  witness: string | null;
}

/** Messages that are signed already: a KEL or TEL replay. Reopenable, and read to its end before any is sent. */
export interface MessagesPart {
  form: "messages";
  msgs: Iterable<Uint8Array>;
}

/** A reply body the attester still has to endorse. */
export interface ReplyPart {
  form: "reply";
  serder: SerderKERI;
}

/** Legacy TEL state the attester still has to put in a reply under `route` and sign. */
export type StatePart =
  | { form: "state"; route: "/tsn/registry"; data: Required<RegStateRecord> }
  | { form: "state"; route: "/tsn/credential"; data: Required<VcStateRecord> };

/** One part of an answer. */
export type AnswerPart = MessagesPart | ReplyPart | StatePart;

/** The whole answer to one query. */
export interface AnswerRequest {
  kind: "answer";
  /** SAID of the query. */
  query: string;
  /** The attester the query named, which signs when it is local. */
  src: string | null;
  /** Who signed the query, and gets the answer. */
  dest: string;
  topic: "/replay" | "/reply";
  /** In response order: a registry reply before its credential reply. */
  parts: readonly AnswerPart[];
}

/** Permission for one connected requester to read one mailbox. */
export interface StreamRequest {
  kind: "stream";
  /** SAID of the authorized `mbx` query. */
  query: string;
  /** Who signed the query. */
  dest: string;
  /** The mailbox's identifier. */
  pre: string;
  /** Topic names mapped to inclusive next-wanted mailbox ordinals. */
  topics: MbxTopicCursor;
}

/** Somebody must be asked for evidence this store lacks. */
export interface AskRequest {
  kind: "ask";
  query: QueryRequest;
}

/** Work a protocol processor decided somebody must do. */
export type ProtocolRequest = AcknowledgeRequest | AnswerRequest | StreamRequest | AskRequest;

/**
 * A remote message this receiver's KRAM refused after its sender authenticated. Transient: nothing durable backs it.
 *
 * Only the three {@link KramLateReason}s are reported, because KRAM decides them after a signature or anchored seal
 * verified. A local envelope is never reported, as its caller already receives the refusal, nor are the unauthenticated
 * reasons, which stay in the log.
 */
export interface KramRefused {
  /** SAID of the refused message. */
  said: string;
  /** Sender prefix the message authenticated as. */
  sender: string;
  ilk: string;
  /** Message route, or null for ilks without one. */
  route: string | null;
  reason: KramLateReason;
  /** Sender-claimed message timestamp. */
  stamp: string;
  /** ISO 8601 last receiver instant the message was acceptable; absent for `unknownThread`. */
  deadline?: string;
  /** Exchange id (the `xip` SAID or the v2 `exn` `x`); absent when the message has none. */
  xid?: string;
}

/** Tell the host that a message was refused. */
export interface RefusedReport {
  kind: "refused";
  refusal: KramRefused;
}

/** Tell the host that a delegated event waits for a local delegator, or no longer does because nobody approved it. */
export interface DelegationReport {
  kind: "delegationRequest";
  state: "waiting" | "ended";
  /** The delegated event. */
  serder: SerderKERI;
}

/**
 * Why a waiting exchange was refused: a cap left no room for it (see `ParkedLimits`), its DH transaction already has the
 * round of another Grant, or no identifier of this store is a party of it.
 */
export type ParkedLimitKind =
  | "grantsPerSender"
  | "grants"
  | "registriesPerGrant"
  | "openersPerSender"
  | "openers"
  | "transactionTaken"
  | "noLocalParty";

/** An exchange this store did not let wait. The sender is told nothing. */
export interface ParkedRefusal {
  /** SAID of the refused exchange. */
  said: string;
  sender: string;
  route: string;
  limit: ParkedLimitKind;
}

/** Tell the host that an exchange was not let wait. */
export interface ParkedLimitReport {
  kind: "parkedLimit";
  refusal: ParkedRefusal;
}

/** What the host is told. Nobody has to act on it, and no worker reads it. */
export type HostReport = RefusedReport | DelegationReport | ParkedLimitReport;

/** Everything a protocol processor puts on its output. */
export type ProtocolOutput = ProtocolRequest | HostReport;

/** The output of one protocol processor. Its composition owns the reader. */
export type ProtocolOutlet = Outlet<ProtocolOutput>;

/** The output of a processor nobody does work for, such as a Habery's own: requests are dropped and nothing is held. */
export const DISCARD_OUTPUT: ProtocolOutlet = { append: () => 0 };

/** Ask for everything in `queries`, in order. */
export function askAll(requests: ProtocolOutlet, queries: readonly QueryRequest[]): void {
  for (const query of queries) requests.append({ kind: "ask", query });
}
