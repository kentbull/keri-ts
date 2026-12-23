/** Queued signed-message publication. Poster owns transport attempts and their concrete outcomes. */
import {
  attachmentPayload,
  type CesrFrame,
  collectPayload,
  concatBytes,
  Counter,
  Diger,
  framePayload,
  MtrDex,
  parseBytes,
  ParserError,
  type Versionage,
  Vrsn_2_0,
} from "cesr-ts";
import { call, type Operation, resource } from "npm:effection@^3.6.0";
import { Deck } from "../../core/deck.ts";
import { ValidationError } from "../../core/errors.ts";
import { exchange } from "../../core/exchange/protocol-exchanging.ts";
import { Roles } from "../../core/roles.ts";
import type { Mailboxer } from "../../db/mailbox/mailboxing.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { holdsHeads, kelHeads } from "../mailbox/kel-publishing.ts";
import { mailboxTopicKey } from "../mailbox/mailboxing.ts";
import { transportMailboxTopic } from "../mailbox/topic-routing.ts";
import { localGroupMember } from "../multisig/group-members.ts";
import type { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import { abortable } from "../runtime/abortable.ts";
import { packetOrDue } from "../runtime/doing.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { runtimeTurn } from "../runtime/runtime-turn.ts";
import { NETWORK_ATTEMPT_LIMIT_MS, withinAttempt } from "../transport/attempt.ts";
import { CesrHttpRefusal } from "../transport/cesr-egress.ts";
import { NO_RESPONSE } from "../transport/expected-response.ts";
import type { HttpClient } from "../transport/http-client.ts";
import { messengerFrom, messengerUrl, type MessengerUrls, streamMessengerFrom } from "../transport/messengering.ts";
import { requireTcpDialer } from "../transport/tcp-dialer.ts";
import { TransportError } from "../transport/transport-error.ts";
import { introduce } from "./introducing.ts";
import { type Relay, relayEndpoint, relayRefusal } from "./relaying.ts";
import { senderKeyState } from "./sender-key-state.ts";

/** Prepared signed source; Poster copies its bytes before publishing an ordinary admission. */
export interface PosterMsg {
  /**
   * Local sender AID used to resolve the signing habitat on each attempt.
   */
  readonly src: string;
  /**
   * Final recipient AID; this is not necessarily the intermediary endpoint.
   */
  readonly dest: string;
  /**
   * Mailbox routing topic; required when using indirect delivery.
   */
  readonly topic: string;
  /**
   * Original signed message copied at admission; caller mutation cannot change queued work.
   */
  readonly msg: Uint8Array;
}

/** One finite stream whose endpoint selection is shared by every constituent message. */
export interface PosterStream extends Omit<PosterMsg, "msg"> {
  /** Complete signed source messages, copied into one finite stream before publication. */
  readonly msgs: readonly Uint8Array[];
}

/**
 * One counterparty exchange message and its support, to be sent behind its sender's key state.
 *
 * `src` signs any forwarding wrapper and selects endpoints, as for {@link PosterMsg}; `sender` is the exchange's
 * own `i`, which can differ (a group's exchange goes out from its local member).
 */
export interface PosterExchange {
  /** Local AID whose endpoints and wrapper signature carry the delivery: the sender, or a group's local member. */
  readonly src: string;
  /** Final recipient AID. */
  readonly dest: string;
  /** Recipient mailbox topic. */
  readonly topic: string;
  /** The exchange's `i`: the identifier the receiver authenticates, whose key state goes first. */
  readonly sender: string;
  /** Attachment genus of the exchange, which selects the stream's genus and the key state's attachments. */
  readonly genus: Versionage;
  /** Complete signed support messages followed by the exchange itself, in delivery order. */
  readonly msgs: readonly Uint8Array[];
}

/** How one admission traverses roles and which transport it uses. */
export type PosterKin =
  /** One CESR message to every controller and agent endpoint, then one mailbox, over ordinary transport. */
  | "msg"
  /** A finite stream to the first present role only, as KERIpy StreamPoster sends one. */
  | "stream"
  /** A counterparty exchange behind its sender's key state: every role, like "msg", sent as one stream. */
  | "exchange";

/** Where a producer reads what became of the messages it admitted with it, in admission order. */
export type PosterOutcomes = Deck<PosterOutcome>;

/** One queued operation; its identity tells apart repeated sends of the same SAID. */
export interface PosterEvent extends PosterMsg {
  /** Role traversal and transport, selected by the producer operation. */
  readonly kin: PosterKin;
  /** The producer's own Deck for this event's one outcome; null reports a failure on the console instead. */
  readonly outcomes: PosterOutcomes | null;
}

/** Every target took the message; that is transmission, not remote protocol acceptance. */
export interface PosterSent {
  readonly kin: "sent";
  /** The admitted event. */
  readonly evt: PosterEvent;
  /** Successful network URLs or local-mailbox:<eid> publications. */
  readonly deliveries: string[];
}

/** At least one target did not take the message, or the Poster closed first. */
export interface PosterFailed {
  readonly kin: "failed";
  /** The admitted event. */
  readonly evt: PosterEvent;
  /** The targets that did take it. */
  readonly deliveries: string[];
  /** Observed failure with original status/cause, including any aggregated target failures. */
  readonly error: unknown;
}

/** What became of one admission. */
export type PosterOutcome = PosterSent | PosterFailed;

/** The waiter's own time ended first. The message is still queued or being sent, and its outcome still arrives. */
export interface PosterTimedOut {
  readonly kin: "timed-out";
  /** The same fact as an error, for a caller that reports or throws what stopped it. */
  readonly error: TransportError;
}

/** What {@link Poster.wait} returns; only `sent` has no `error`. */
export type PosterWaitResult = PosterOutcome | PosterTimedOut;

/**
 * How long this library waits for the outcome of one message it sent: time for the four attempts of
 * {@link NETWORK_ATTEMPT_LIMIT_MS} a recipient with several unreachable endpoints can take.
 */
export const DELIVERY_WAIT_MS = 4 * NETWORK_ATTEMPT_LIMIT_MS;

/** Recipient policy captured synchronously from current accepted routing state for one attempt. */
interface RawCesrRoute {
  /**
   * Direct source transmission or forwarding through a provider.
   */
  readonly kind: "forward" | "direct";
  /**
   * Ordered endpoint AIDs and URLs; null preserves a missing location, or one no messenger can use
   * ({@link messengerUrl}), for execution failure.
   */
  readonly targets: readonly { eid: string; url: string | null; urls: MessengerUrls }[];
}

/** Prepared wire borrows its bytes until the transport operation and cleanup finish. */
type PreparedCesrTarget =
  | {
    /** Stored means the local mailbox transaction completed; tcp/http still require network execution. */
    readonly kind: "stored";
  }
  | {
    /** The habitat that signs the forwarding wrapper cannot sign now (its signer is not held); nothing was built. */
    readonly kind: "unsignable";
    /** The local habitat that would have signed. */
    readonly signer: string;
  }
  | {
    /** Stored means the local mailbox transaction completed; tcp/http still require network execution. */
    readonly kind: "tcp";
    /** Selected transport endpoint URL for this attempt. */
    readonly url: string;
    /** Resolved transport map retains advertised schemes for concrete construction. */
    readonly urls: MessengerUrls;
    /** Endpoint AID, which may be a mailbox intermediary rather than the final recipient. */
    readonly destination: string;
    /** Prepared introduction/forwarding wire borrowed until this transport operation joins cleanup. */
    readonly message: Uint8Array;
  }
  | {
    /** Stored means the local mailbox transaction completed; tcp/http still require network execution. */
    readonly kind: "http";
    /** Selected transport endpoint URL for this attempt. */
    readonly url: string;
    /** Resolved transport map retains advertised schemes for concrete construction. */
    readonly urls: MessengerUrls;
    /** Endpoint AID, which may be a mailbox intermediary rather than the final recipient. */
    readonly destination: string;
    /** Prepared introduction/forwarding wire borrowed until this transport operation joins cleanup. */
    readonly message: Uint8Array;
  };

/** A prepared target that needs a network attempt. */
type RemoteCesrTarget = Exclude<PreparedCesrTarget, { kind: "stored" | "unsignable" }>;

/**
 * A v2 message refused for a peer this node must treat as v1.
 *
 * A v1 parser treats a v2 version string as an extraction failure and discards the rest of
 * its stream, so sending would lose more than this one message.
 */
export class PeerVersionError extends ValidationError {
  override readonly name: string = "PeerVersionError";
}

/**
 * Whether an AID's own accepted KEL ends in a v1 event, which is the only evidence of a v1 reader.
 *
 * An AID with no accepted KEL is not refused. A delegate awaiting approval has only an escrowed
 * inception, and refusing its approval traffic would stop the delegation from ever completing.
 */
function knownV1Peer(hby: Habery, aid: string): boolean {
  const kever = hby.db.getKever(aid);
  return kever !== null && kever !== undefined && kever.serder.pvrsn.major < 2;
}

/**
 * A queued message whose own bytes cannot be prepared for sending: they are not complete CESR, or a forwarded
 * delivery's source is not exactly one complete message. It describes the event, never this node, so it fails that
 * delivery and the Poster continues with the next.
 */
export class UnsendableMessageError extends ValidationError {
  override readonly name: string = "UnsendableMessageError";
}

/**
 * Decode a queued message once, before any target is prepared.
 *
 * `ParserError` is the decoder's refusal of the bytes. This is the Poster's only decode of a producer's bytes; the
 * wrappers it later builds and re-parses are its own output, so a failure there stays a fault.
 *
 * @param evt Admitted event whose copied bytes are decoded.
 * @returns The message's complete frames in wire order.
 * @throws UnsendableMessageError when the bytes are not complete CESR.
 */
function messageFrames(evt: PosterEvent): CesrFrame[] {
  try {
    return parseBytes(evt.msg);
  } catch (error) {
    if (!(error instanceof ParserError)) throw error;
    throw new UnsendableMessageError(`Queued message for ${evt.dest} is not complete CESR: ${error.message}`, {
      cause: error,
    });
  }
}

/** Whether any of these frames needs a v2 reader. */
function framesNeedV2(frames: readonly CesrFrame[]): boolean {
  return frames.some(frame => frame.body.pvrsn.major >= 2 || (frame.gvrsn?.major ?? 1) >= 2);
}

/**
 * Preserve resolved endpoint schemes and signed bytes for concrete transport construction.
 *
 * @param endpoint Selected endpoint AID and concrete URL.
 * @param message Prepared bytes borrowed until transport cleanup completes.
 * @returns A TCP or HTTP target according to the endpoint URL scheme.
 */
function remoteCesrTarget(
  endpoint: { eid: string; url: string; urls: MessengerUrls },
  message: Uint8Array,
): PreparedCesrTarget {
  const base = { url: endpoint.url, urls: endpoint.urls, destination: endpoint.eid, message };
  return new URL(endpoint.url).protocol === "tcp:" ? { ...base, kind: "tcp" } : { ...base, kind: "http" };
}

/**
 * Deliver queued signed messages using KERIpy's ordinary Poster role traversal.
 *
 * Send to every controller and agent endpoint, then one mailbox (or provider-local
 * storage). Only recipients without those roles use one witness. Transport
 * completion and outcomes do not prove remote protocol acceptance. Finite
 * stream admissions use the first present role through the same execution owner.
 * Counterparty exchanges ({@link Poster.sendExchange}) traverse every role like an
 * ordinary message but go as one stream led by the sender's key state.
 *
 * With a relay (an edge runtime) there is no role traversal: every recipient other
 * than the relay gets one `/fwd` delivery to the relay, which does the forwarding,
 * and the relay itself gets the message directly. `sent` then means the relay
 * accepted the wrapper, not that the final recipient received it. A forwarded
 * delivery fails with `RelayUnauthorizedError`, sending nothing, until its wrapper
 * signer (a group's local member) has authorized the relay as its mailbox.
 */
export class Poster {
  /** Borrowed habitat collection and backing accepted protocol state. */
  readonly hby: Habery;
  /** Borrowed mailbox store (mbx); null means this host provides no local mailbox. */
  readonly mbx: Mailboxer | null;
  /** Borrowed HTTP client selected explicitly by composition. */
  readonly http: HttpClient;
  /** Borrowed clock for this owner's actual network deadlines. */
  readonly clock: RuntimeClock;
  /** Runnable signed messages in admission order; the delivery worker is the sole consumer. */
  readonly evts = new Deck<PosterEvent>();
  /** Prevent overlapping drains of the runnable queue. */
  private processing = false;
  /** Terminal admission state; closing a Poster cannot be reversed. */
  private closed = false;
  /** Cancels the current delivery pass before store teardown. */
  private active?: AbortController;
  /** Resolves after active delivery and its owned cleanup have joined. */
  private joined?: Promise<void>;
  /** Borrowed same-socket protocol receiver; null reads and discards what a TCP peer answers. */
  private readonly protocol: ProtocolProcessor | null;
  /** The agent every message goes through (an edge); null delivers directly (a forwarder). */
  readonly relay: Relay | null;

  /**
   * Bind actual collaborators; Poster owns queue/I/O lifetimes and borrows their stores.
   *
   * @param hby Borrowed local habitat collection and accepted-state database.
   * @param mbx Borrowed provider mailbox store, or null when local storage is unavailable.
   * @param protocol Borrowed same-database processor for TCP replies; null reads and discards them.
   * @param http Borrowed HTTP implementation selected by composition.
   * @param clock Borrowed clock for transport deadlines; times are milliseconds.
   * @param relay The agent every message goes through; null selects ordinary direct role traversal.
   * @throws RangeError if protocol state belongs to a different database.
   */
  constructor(
    hby: Habery,
    mbx: Mailboxer | null,
    protocol: ProtocolProcessor | null,
    http: HttpClient,
    clock: RuntimeClock,
    relay: Relay | null,
  ) {
    if (protocol && protocol.kvy.db !== hby.db) throw new RangeError("Poster protocol must use the same database");
    this.hby = hby;
    this.mbx = mbx;
    this.http = http;
    this.clock = clock;
    this.protocol = protocol;
    this.relay = relay;
  }

  /**
   * Admit signed source bytes; callers must observe an outcome before reporting transmission.
   * Reserved for one CESR message that is not a counterparty exchange; exchanges use {@link sendExchange}.
   *
   * @param evt Concrete source-message record.
   * @param outcomes The caller's own Deck, which receives this admission's one outcome; read it with {@link wait}.
   *   Omitted, a failure is reported on the console.
   * @returns A fresh admitted record with copied msg bytes; admission is not transmission.
   * @throws Closed owner or unsupported reply capability rejects before queue publication.
   */
  send(evt: PosterMsg, outcomes: PosterOutcomes | null = null): PosterEvent {
    return this.admit(evt, "msg", outcomes);
  }

  /**
   * Admit a complete finite stream using KERIpy StreamPoster's first-present-role selection.
   * All messages share one selected direct-endpoint set or one relay for the attempt.
   *
   * @param stream Signed source messages in production order; no iterator survives admission.
   * @param outcomes The caller's own Deck for the outcome, as for {@link send}.
   * @returns Copied queued stream identity; admission does not establish delivery.
   */
  sendStream({ msgs, ...evt }: PosterStream, outcomes: PosterOutcomes | null = null): PosterEvent {
    return this.admit({ ...evt, msg: concatBytes(...msgs) }, "stream", outcomes);
  }

  /**
   * Admit a counterparty exchange behind its sender's current key state, as one ordered stream.
   *
   * KRAM assumes the requester has made its latest key state available to the requestee, and a v2 receiver that
   * holds the sender at an earlier establishment event drops the exchange instead of escrowing it. So every
   * exchange carries, in order: the genus selector (v2 and later), the sender's delegation chain and KEL
   * ({@link senderKeyState}), the support messages, then the exchange. The key state is read now, at admission, so
   * a later rotation is not carried by this event. Delivery traverses every role like {@link send} and sends each
   * target this whole stream; a forwarded target gets each message in its own `/fwd`.
   *
   * @param exchange Delivery addressing, the exchange's sender and genus, and the support plus exchange messages.
   * @param outcomes The caller's own Deck for the outcome, as for {@link send}.
   * @returns Copied queued identity of kind "exchange"; admission does not establish delivery.
   * @throws ValidationError when the sender has no accepted key state here; nothing is queued.
   */
  sendExchange(exchange: PosterExchange, outcomes: PosterOutcomes | null = null): PosterEvent {
    const { sender, genus, msgs, ...evt } = exchange;
    const selector = genus.major >= 2 ? [Counter.makeGVC(genus)] : [];
    const msg = concatBytes(...selector, ...senderKeyState(this.hby.db, sender, genus), ...msgs);
    return this.admit({ ...evt, msg }, "exchange", outcomes);
  }

  /**
   * Copy one source and atomically publish its concrete operation.
   * @param evt Resolved producer record; source bytes remain caller-owned until copied.
   * @param kin Real ordinary, finite-stream or exchange operation, not a user routing preference.
   * @param outcomes The producer's Deck for the outcome, or null.
   * @returns New identity owned by the runnable queue.
   */
  private admit(evt: PosterMsg, kin: PosterKin, outcomes: PosterOutcomes | null): PosterEvent {
    this.ensureOpen();
    const admitted: PosterEvent = { ...evt, kin, outcomes, msg: evt.msg.slice() };
    this.evts.push(admitted);
    return admitted;
  }

  /**
   * Construct all source records before atomically publishing a complete response.
   *
   * @param evts Finite iterable for one response; every record is checked and copied before atomic queue publication.
   * @throws Any construction failure leaves the runnable queue unchanged.
   */
  sendAll(evts: Iterable<PosterMsg>): void {
    this.ensureOpen();
    const pending: PosterEvent[] = [];
    for (const evt of evts) {
      pending.push({ ...evt, kin: "msg", outcomes: null, msg: evt.msg.slice() });
    }
    // Publish only after every event's bytes were copied.
    this.evts.extend(pending);
  }

  /**
   * Wait for the next outcome on `outcomes`, at most `timeoutMs`.
   *
   * - the delivery worker must run independently, so never wait from the Poster's own fiber
   * - running out of time or being halted does not withdraw the message or abort the attempt
   * - a Deck the caller stops reading holds outcomes nobody reports, so report a `timed-out`
   *
   * @param outcomes The Deck the caller gave to {@link send}, {@link sendStream} or {@link sendExchange}; only the
   *   caller reads it.
   * @param timeoutMs How long the caller is willing to wait, on the Poster's clock.
   * @returns The oldest outcome not read yet, or `timed-out`.
   */
  *wait(outcomes: PosterOutcomes, timeoutMs: number): Operation<PosterWaitResult> {
    yield* packetOrDue(this.clock, [outcomes], this.clock.now() + timeoutMs);
    const timedOut = () => new TransportError(`The message was not sent within ${timeoutMs} ms; it is still queued.`);
    return outcomes.pull() ?? { kin: "timed-out", error: timedOut() };
  }

  /**
   * Deliver queued messages until halted.
   *
   * - sleeps while nothing is queued, and starts as soon as a message is
   * - does not return after `close()`; the host halts it
   */
  *deliverDo(): Operation<never> {
    while (true) {
      yield* this.evts.nonEmpty();
      yield* this.process();
      yield* runtimeTurn();
    }
  }

  /** Whether a message is queued or being sent. */
  get hasPending(): boolean {
    return this.processing || !this.evts.empty;
  }

  /** Reject new production before a closed output owner can consume its source. */
  ensureOpen(): void {
    if (this.closed) throw new Error("Poster is closed");
  }

  /** Stop admission, abort and join active I/O, then fail every message still queued to whoever waits for it. */
  *close(): Operation<void> {
    this.closed = true;
    this.active?.abort();
    if (this.joined) yield* call(() => this.joined!);
    for (let evt = this.evts.pull(); evt !== undefined; evt = this.evts.pull()) {
      evt.outcomes?.append({ kin: "failed", evt, deliveries: [], error: new Error("Poster is closed") });
    }
  }

  /** Deliver the current FIFO contents; recognized refusals publish failure and allow later work. */
  process(): Operation<void> {
    // deno-lint-ignore no-this-alias -- The operation owns this finite output pass.
    const self = this;
    return call(function*() {
      if (self.processing || self.closed) return;
      self.processing = true;
      const active = self.active = new AbortController();
      let complete!: () => void;
      self.joined = new Promise<void>((resolve) => complete = resolve);
      yield* resource<void>(function*(provide) {
        try {
          yield* provide();
        } finally {
          self.processing = false;
          self.active = undefined;
          self.joined = undefined;
          complete();
        }
      });
      // Snapshot a finite pass; producers may append work for the next worker turn.
      const count = self.evts.length;
      for (let remaining = count; remaining > 0 && !self.closed; remaining--) {
        const evt = self.evts.peekHead();
        if (!evt) break;
        active.signal.throwIfAborted();
        const deliveries: string[] = [];
        let outcome: PosterOutcome;
        try {
          outcome = yield* self.deliverEvent(evt, deliveries, active.signal);
        } catch (error) {
          // Remove runnable work and expose its outcome before propagating an unexpected fault.
          self.evts.pull();
          self.publishOutcome({ kin: "failed", evt, deliveries, error });
          throw error;
        }
        self.evts.pull();
        self.publishOutcome(outcome);
      }
    });
  }

  /**
   * Hand one outcome to the producer that asked for it, or report a failure nobody asked about.
   *
   * @param outcome Completed attempt, including source identity, original cause and partial delivery.
   */
  private publishOutcome(outcome: PosterOutcome): void {
    const { src, dest, topic, outcomes } = outcome.evt;
    if (outcomes) {
      outcomes.append(outcome);
    } else if (outcome.kin === "failed") {
      // Report routing context and the original error, never the signed source bytes.
      console.error("CESR delivery failed", { src, dest, topic, deliveries: outcome.deliveries }, outcome.error);
    }
  }

  /**
   * Resolve and execute one event using sequential current endpoints.
   * Observed HTTP refusal and TransportError permit remaining targets to run.
   * The event's bytes are decoded once; bytes that are not complete CESR fail the
   * event. `PeerVersionError` and `UnsendableMessageError` from preparation fail
   * only that target: both are decided from the event's own bytes and the peer's
   * accepted version before any store write or I/O for the target. Other
   * construction/storage/cleanup errors are faults and propagate so process can
   * publish or report the failed outcome before exposing the error.
   *
   * @param evt Admitted event; its outcome carries this same record.
   * @param deliveries Mutable accumulator of successfully delivered target URLs, retained even if a later target throws.
   * @param signal Active Poster pass cancellation; forwarded into each messenger attempt.
   * @returns Sent if every target completes; otherwise a failure with partial successes.
   */
  private *deliverEvent(evt: PosterEvent, deliveries: string[], signal: AbortSignal): Operation<PosterOutcome> {
    const hab = this.hby.habs.get(evt.src);
    if (!hab) throw new Error(`Unknown local sender ${evt.src}`);
    if (this.relay) {
      const refusal = relayRefusal(this.hby, this.relay, this.relaySigner(hab, this.relay, evt.dest));
      if (refusal) return { kin: "failed", evt, deliveries, error: refusal };
    }
    const routes = this.findBytesRoutes(hab, evt.dest, evt.topic, evt.kin);
    if (!routes.length) {
      return {
        kin: "failed",
        evt,
        deliveries,
        error: new ValidationError(`No end roles for ${evt.dest} to send raw CESR payload.`),
      };
    }
    let frames: CesrFrame[];
    try {
      frames = messageFrames(evt);
    } catch (error) {
      if (!(error instanceof UnsendableMessageError)) throw error;
      return { kin: "failed", evt, deliveries, error };
    }
    // A refused target does not prevent later targets from receiving this event.
    const failed: Error[] = [];
    try {
      for (const route of routes) {
        for (const endpoint of route.targets) {
          if (!endpoint.url) {
            failed.push(new ValidationError(`No supported endpoint URL for ${endpoint.eid}.`));
            continue;
          }
          let target: PreparedCesrTarget;
          try {
            target = yield* this.prepareBytesTarget(
              hab,
              route,
              {
                eid: endpoint.eid,
                url: endpoint.url,
                urls: endpoint.urls,
              },
              evt,
              frames,
            );
          } catch (error) {
            // Facts about this event and its peer, never this node: that target fails and the rest still run.
            if (!(error instanceof PeerVersionError || error instanceof UnsendableMessageError)) throw error;
            failed.push(error);
            continue;
          }
          if (target.kind === "unsignable") {
            failed.push(new ValidationError(`Local signer ${target.signer} cannot sign now; its signer is not held.`));
            continue;
          }
          try {
            if (target.kind !== "stored") {
              const remote = target;
              const refusal = yield* withinAttempt(
                this.clock,
                this.http,
                (limited) => this.sendPreparedTarget(remote, evt, signal, limited),
              );
              if (refusal) {
                failed.push(refusal);
                continue;
              }
            }
          } catch (error) {
            if (!(error instanceof TransportError)) throw error;
            failed.push(error);
            continue;
          }
          deliveries.push(endpoint.url);
        }
      }
    } catch (error) {
      if (failed.length) {
        throw new AggregateError([...failed, error], `CESR delivery interrupted for ${evt.dest}`, { cause: error });
      }
      throw error;
    }
    if (failed.length) {
      const error = failed.length === 1
        ? failed[0]
        : new AggregateError(failed, `CESR delivery failed for ${evt.dest}`);
      return { kin: "failed", evt, deliveries, error };
    }
    return { kin: "sent", evt, deliveries };
  }

  /** Execute one prepared target as one network attempt, adapting completed HTTP refusal to this owner's fanout outcome. */
  private *sendPreparedTarget(
    target: RemoteCesrTarget,
    evt: PosterEvent,
    signal: AbortSignal,
    http: HttpClient,
  ): Operation<CesrHttpRefusal | undefined> {
    // A recipient answers with a message of its own, through its own Poster, and never on this connection.
    if (target.kind === "tcp") {
      yield* requireTcpDialer(http).messenger(target.url, this.clock, this.protocol)
        .send(target.message, { signal, expects: NO_RESPONSE });
      return;
    }
    if (evt.kin !== "msg") {
      const response = yield* streamMessengerFrom(
        target.destination,
        target.urls,
        target.message,
        http,
        this.clock,
      ).send({ signal });
      if (response && !response.ok) {
        return new CesrHttpRefusal(
          `CESR delivery to ${target.url} failed with HTTP ${response.status}: ${
            new TextDecoder().decode(response.body)
          }`,
          response.status,
        );
      }
      return;
    }
    const outcome = yield* messengerFrom(
      target.destination,
      target.urls,
      http,
      this.clock,
    ).send(target.message, { signal, expects: NO_RESPONSE });
    if (outcome && outcome.kind === "refuse") return outcome.error;
  }

  /**
   * Snapshot ordinary Poster's current role traversal without network execution.
   *
   * Controller and agent roles each retain all endpoints. An indirect role picks
   * one random provider, unless an explicitly composed store owns an eligible local
   * AID. An agent role whose endpoint is a local AID with a composed store is that
   * same local store target (given a topic), as the hosted agent keeps the recipient's
   * mail for pickup. Empty location maps retain role selection and become execution failures.
   * With a relay, the relay alone is the route (see {@link relayRoutes}).
   *
   * @param hab Local signing habitat borrowing accepted role/location state.
   * @param recipient Resolved final recipient AID.
   * @param topic Recipient mailbox topic; indirect routes require a nonempty topic.
   * @param kin Ordinary messages and exchanges traverse all primary roles; streams retain the first present role.
   * @returns Ordered role groups; no eligible role returns an empty array.
   */
  private findBytesRoutes(hab: Hab, recipient: string, topic: string, kin: PosterKin = "msg"): RawCesrRoute[] {
    if (this.relay) return this.relayRoutes(hab, this.relay, recipient, topic);
    const ends = hab.endsFor(recipient);
    const roles: string[] = [Roles.controller, Roles.agent, Roles.mailbox].filter((role) =>
      Object.keys(ends[role] ?? {}).length
    );
    if (!roles.length && Object.keys(ends[Roles.witness] ?? {}).length) roles.push(Roles.witness);
    if (kin === "stream") roles.splice(1);
    return roles.map((role) => {
      const candidates = Object.entries(ends[role]);
      // An agent hosted by this Habery keeps the recipient's mail itself: store it, never post to our own ingress.
      const localAgent = role === Roles.agent && topic && this.mbx
        && candidates.find(([eid]) => this.hby.db.prefixes.has(eid));
      if (localAgent) {
        return { kind: "forward", targets: [{ eid: localAgent[0], url: `local-mailbox:${localAgent[0]}`, urls: {} }] };
      }
      if (role === Roles.controller || role === Roles.agent) {
        return {
          kind: "direct",
          targets: candidates.map(([eid, urls]) => ({ eid, url: messengerUrl(urls), urls })),
        };
      }
      if (!topic) throw new ValidationError(`Forwarded delivery requires an explicit topic for ${recipient}.`);
      // A provider store may belong to another local AID, not just the sender.
      const local = this.mbx && candidates.find(([eid]) => this.hby.db.prefixes.has(eid));
      if (local) return { kind: "forward", targets: [{ eid: local[0], url: `local-mailbox:${local[0]}`, urls: {} }] };
      const [eid, urls] = candidates[Math.floor(Math.random() * candidates.length)];
      return {
        kind: "forward",
        targets: [{ eid, url: messengerUrl(urls), urls }],
      };
    });
  }

  /**
   * Route through the relay: one `forward` route to the relay for every other recipient, never a direct fallback,
   * and one `direct` route when the recipient is the relay. Recipient end roles are not read.
   *
   * @param hab Local sending habitat; its wrapper signer must have authorized the relay as mailbox.
   * @param relay The configured relay agent.
   * @param recipient Resolved final recipient AID.
   * @param topic Recipient mailbox topic; the forwarded route requires a nonempty topic.
   * @returns One route to the relay, or none while {@link relayRefusal} refuses the relay for this sender.
   */
  private relayRoutes(hab: Hab, relay: Relay, recipient: string, topic: string): RawCesrRoute[] {
    if (relayRefusal(this.hby, relay, this.relaySigner(hab, relay, recipient))) return [];
    const endpoint = relayEndpoint(this.hby, relay)!;
    if (recipient === relay.aid) return [{ kind: "direct", targets: [endpoint] }];
    if (!topic) throw new ValidationError(`Forwarded delivery requires an explicit topic for ${recipient}.`);
    return [{ kind: "forward", targets: [endpoint] }];
  }

  /**
   * The identifier whose mailbox authorization of the relay a delivery needs: the `/fwd` wrapper's signer (see
   * {@link Poster.wrapperSigner}), the same `i` the agent reads to decide it serves the sender. For a group source
   * that is the local member, not the group. A message addressed to the relay is not wrapped and needs none (null).
   *
   * @param hab Local sending habitat.
   * @param relay The configured relay agent.
   * @param recipient Resolved final recipient AID.
   * @returns The wrapper signer's AID, or null when the recipient is the relay.
   */
  private relaySigner(hab: Hab, relay: Relay, recipient: string): string | null {
    return recipient === relay.aid ? null : this.wrapperSigner(hab).pre!;
  }

  /**
   * The habitat that signs a `/fwd` wrapper for `hab`. A group cannot sign the wrapper alone: one member's signature
   * does not meet a threshold above one, and the host would escrow the wrapper. The local member wraps; the payload
   * keeps whatever signatures it carries.
   *
   * @param hab Local sending habitat, possibly a group.
   * @returns `hab` itself, or the group's local member.
   * @throws ValidationError when a group has no local member metadata.
   */
  private wrapperSigner(hab: Hab): Hab {
    return this.hby.db.groups.has(hab.pre!) ? localGroupMember(this.hby, hab.pre!) : hab;
  }

  /**
   * Whether `src` has any eligible role (controller, agent, mailbox or witness) from which to reach `dest`, as
   * delivery would find it now. A pure read of accepted endpoint state: it says nothing about whether the
   * endpoint answers. A proposer uses it to refuse before it creates anything it could not publish. With a relay,
   * it is whether {@link relayRefusal} accepts the relay for this sender.
   */
  canReach(src: string, dest: string, topic = "multisig"): boolean {
    const hab = this.hby.habs.get(src);
    return !!hab && this.findBytesRoutes(hab, dest, topic).length > 0;
  }

  /**
   * Prepare a target using the supplied wire and selected endpoint.
   *
   * @param hab Local habitat used to construct/sign this output; stores remain borrowed.
   * @param route Selected direct or forwarded endpoint group.
   * @param endpoint One selected endpoint AID and URL from the route.
   * @param evt Original signed source and concrete ordinary, stream or exchange operation.
   * @param frames The event's bytes, decoded once by {@link messageFrames}.
   * @returns A prepared remote target, or stored after authorized local mailbox publication.
   * @throws PeerVersionError when the wire needs a v2 reader that this peer is known not to be.
   * @throws UnsendableMessageError when a forwarded ordinary message is not exactly one message.
   */
  private *prepareBytesTarget(
    hab: Hab,
    route: RawCesrRoute,
    endpoint: { eid: string; url: string; urls: MessengerUrls },
    evt: PosterEvent,
    frames: readonly CesrFrame[],
  ): Operation<PreparedCesrTarget> {
    if (framesNeedV2(frames) && knownV1Peer(this.hby, evt.dest)) {
      throw new PeerVersionError(`Refusing a v2 message for ${evt.dest}, whose latest accepted event is v1.`);
    }
    if (route.kind !== "direct") {
      return yield* this.prepareForwardedTarget(hab, evt.dest, evt.topic, evt, frames, endpoint);
    }
    if (framesNeedV2(frames) && knownV1Peer(this.hby, endpoint.eid)) {
      throw new PeerVersionError(
        `Refusing a v2 message for endpoint ${endpoint.eid}, whose latest accepted event is v1.`,
      );
    }
    return remoteCesrTarget(endpoint, evt.msg);
  }

  /**
   * Whether the configured relay is already known to hold what it needs to verify `signer`'s `/fwd` wrappers, so
   * the whole-KEL introduction can be left out.
   *
   * The relay verifies a wrapper against the signer's current key state, which the signer's latest establishment
   * event fixes; interaction events do not change it. The evidence is `Baser.kpub`, the record the KEL publisher
   * keeps per (identifier, mailbox) of the establishment event whose KEL (delegation chain included, and only once a
   * delegated establishment is anchored) the mailbox was last given. The relay is the signer's mailbox, so the
   * publisher and the mailbox admin request keep that record. Any other endpoint, and any mismatch or missing
   * record, keeps today's full introduction.
   *
   * Known limit: a 2xx is not acceptance, and a relay that lost its store answers a `/fwd` from a sender it no
   * longer knows with the same 204 acknowledgement and drops it. Nothing in the `/fwd` path signals that today; the
   * sender's next mailbox poll gets the relay's 403, which makes `KelPublisher` clear the record and repost the KEL.
   * Wrappers sent in between are lost until then.
   *
   * @param signer Local habitat that signs the wrapper (a group's local member).
   * @param eid Endpoint AID the prepared wire goes to.
   * @returns True only when `eid` is the relay and the record holds `signer`'s current establishment heads.
   */
  private relayHoldsKel(signer: Hab, eid: string): boolean {
    if (!this.relay || this.relay.aid !== eid || !signer.pre) return false;
    const heads = kelHeads(this.hby, signer.pre);
    return !!heads && holdsHeads(this.hby.db.kpub.get([signer.pre, eid]), heads);
  }

  /**
   * Prepare complete signed wire and its introduction before opening transport.
   *
   * @param hab Local habitat used to construct/sign this output; stores remain borrowed.
   * @param recipient Final recipient AID, distinct from the intermediary endpoint.
   * @param topic Recipient mailbox topic used by the forwarding envelope.
   * @param evt Original signed source and operation; outer envelopes may be rebuilt.
   * @param frames The event's decoded messages: exactly one for an ordinary event, each forwarded alone in a stream
   * or exchange.
   * @param endpoint Mailbox/witness endpoint selected for this attempt.
   * @returns Stored for a local endpoint, unsignable when the wrapper signer cannot sign now, or signed forwarding
   * wire with its introduction.
   * @throws UnsendableMessageError when an ordinary event is not exactly one message.
   */
  private *prepareForwardedTarget(
    hab: Hab,
    recipient: string,
    topic: string,
    evt: PosterEvent,
    frames: readonly CesrFrame[],
    endpoint: { eid: string; url: string; urls: MessengerUrls },
  ): Operation<PreparedCesrTarget> {
    if (this.mbx && this.hby.db.prefixes.has(endpoint.eid)) {
      const stored = this.mbx.storeMsg(
        mailboxTopicKey(recipient, topic),
        mailboxReplyPayload(hab, recipient, topic, evt.msg),
      );
      if (!stored) throw new Error("Mailbox publication did not complete");
      return { kind: "stored" };
    }
    const signer = this.wrapperSigner(hab);
    // Poster does not retry: an event whose wrapper cannot be signed now fails like any other undeliverable one.
    if (!signer.canSign()) return { kind: "unsignable", signer: signer.pre! };
    // A stream or exchange forwards each of its messages alone; an ordinary event is forwarded whole, so it must be
    // one message.
    if (evt.kin === "msg" && frames.length !== 1) {
      throw new UnsendableMessageError(`Forwarding to ${recipient} requires one complete CESR message.`);
    }
    // The provider reads the envelope, so it must read v2 whenever the envelope or child is v2.
    if ((signer.kelVersion.major >= 2 || framesNeedV2(frames)) && knownV1Peer(this.hby, endpoint.eid)) {
      throw new PeerVersionError(
        `Refusing a v2 envelope for provider ${endpoint.eid}, whose latest accepted event is v1.`,
      );
    }
    // Prepare every frame before opening the one selected relay attempt.
    const forwarded: Uint8Array[] = [];
    for (const child of frames) forwarded.push(yield* buildForwardedDelivery(signer, { recipient, topic, child }));
    const intro = this.relayHoldsKel(signer, endpoint.eid) ? new Uint8Array() : introduce(signer, endpoint.eid);
    let message = concatBytes(intro, ...forwarded);
    if (evt.kin !== "msg") {
      // This node's own wrappers around already-decoded children: a parse failure here is a fault.
      const prepared = parseBytes(message);
      if (prepared.some(frame => (frame.gvrsn?.major ?? 1) >= 2)) {
        // A v2 peer's default cannot interpret unqualified v1 introduction counters.
        // Declare each prepared frame's actual genus without changing signed bodies.
        // Entirely legacy streams retain their v1-peer-compatible unqualified wire.
        const qualified: Uint8Array[] = [];
        for (const frame of prepared) {
          qualified.push(yield* abortable(signal => collectPayload(framePayload(frame), signal)));
        }
        message = concatBytes(...qualified);
      }
    }
    return remoteCesrTarget(endpoint, message);
  }
}

/**
 * Send one counterparty exchange behind its sender's key state ({@link Poster.sendExchange}) and wait for its outcome.
 * The Poster's delivery worker must run independently while this waits.
 *
 * @param postman Borrowed Poster.
 * @param exchange Addressing, sender, genus, and the support plus exchange messages in delivery order.
 * @returns Successful destination URLs.
 * @throws The original error of a failed delivery, or a TransportError when none is known after {@link DELIVERY_WAIT_MS}.
 */
export function* deliverExchange(postman: Poster, exchange: PosterExchange): Operation<string[]> {
  const outcomes: PosterOutcomes = new Deck();
  postman.sendExchange(exchange, outcomes);
  const outcome = yield* postman.wait(outcomes, DELIVERY_WAIT_MS);
  if (outcome.kin !== "sent") throw outcome.error;
  return outcome.deliveries;
}

/**
 * The sends of one owner whose outcome it has not read, each under a key that says what was sent.
 *
 * A wait that timed out says nothing about the message: it is still queued and its outcome still arrives. An owner
 * that sent it again would send twice, so it asks here for the outcome of the same admission instead, and sends again
 * only after a `failed` one.
 */
export class OpenSends {
  private readonly waiting = new Map<string, OpenSend>();

  constructor(private readonly postman: Pick<Poster, "wait">) {}

  /** Whether what `key` names was sent and its outcome is not read yet. */
  has(key: string): boolean {
    return this.waiting.has(key);
  }

  /** The Deck to send what `key` names with. */
  begin(key: string): PosterOutcomes {
    const outcomes: PosterOutcomes = new Deck();
    this.waiting.set(key, { outcomes, timedOut: null, answer: null });
    return outcomes;
  }

  /**
   * The outcome of what `key` names. The first call waits at most `timeoutMs`; once that ran out, a later call only
   * looks. Anything but `timed-out` ends the entry.
   */
  *outcome(key: string, timeoutMs: number): Operation<PosterWaitResult> {
    const send = this.waiting.get(key);
    if (!send) throw new ValidationError(`Nothing was sent for ${key}.`);
    const result = send.timedOut
      ? send.answer ?? send.outcomes.pull() ?? send.timedOut
      : yield* this.postman.wait(send.outcomes, timeoutMs);
    if (result.kin === "timed-out") send.timedOut = result;
    else this.waiting.delete(key);
    return result;
  }

  /** Forget the answered sends nobody asked about again, for an owner whose keys do not always come back. */
  forgetAnswered(): void {
    for (const [key, { outcomes, answer }] of [...this.waiting]) {
      if (answer || !outcomes.empty) this.waiting.delete(key);
    }
  }

  /** Stop waiting for what `key` names; the message itself is not withdrawn. */
  forget(key: string): void {
    this.waiting.delete(key);
  }

  /** The Decks of the sends that outlasted a wait and are not answered yet, for the owner's worker to sleep on. */
  overdue(): PosterOutcomes[] {
    return [...this.waiting.values()].filter((send) => send.timedOut && !send.answer).map((send) => send.outcomes);
  }

  /**
   * Take the answers of overdue sends off their Decks and keep them for {@link OpenSends.outcome}. A worker that sleeps
   * on {@link OpenSends.overdue} calls this before each pass: a pass may be unable to use an answer yet, and one left on
   * its Deck would start pass after pass.
   */
  takeAnswers(): void {
    for (const send of this.waiting.values()) if (send.timedOut) send.answer ??= send.outcomes.pull() ?? null;
  }
}

/** One send of {@link OpenSends}. */
interface OpenSend {
  readonly outcomes: PosterOutcomes;
  /** The result of the wait that ran out; null while the first wait runs. */
  timedOut: PosterTimedOut | null;
  /** The outcome that came after that and that its owner has not asked for yet. */
  answer: PosterWaitResult | null;
}

/** What one forwarded delivery wraps: its final recipient, mailbox topic and one decoded source message. */
interface ForwardedDelivery {
  /** Final recipient AID named by the `/fwd` modifiers. */
  readonly recipient: string;
  /** Recipient mailbox topic; the envelope carries its bare form. */
  readonly topic: string;
  /** One complete signed source message, decoded from the queued bytes. */
  readonly child: CesrFrame;
}

/**
 * Build a signed legacy embed or v2 nested `/fwd` envelope for one complete message.
 * The v2 envelope serves every v2 member and any v2 child; v1 members keep the legacy embed.
 *
 * The caller is responsible for any surrounding introduction or end-role
 * material that should travel with the forwarded request.
 *
 * @param hab Local signing habitat; its state/store lifetime remains with the caller.
 * @param args Final recipient, mailbox topic and one decoded signed source message.
 * @returns Signed /fwd wire; v2 binds one nested child body, legacy uses pathed embeds.
 */
function* buildForwardedDelivery(hab: Hab, args: ForwardedDelivery): Operation<Uint8Array> {
  const child = args.child;
  // A v2 member's stream is v2 after its introduction, so even a v1 child (such as a
  // KERIpy-form `e`-embed group proposal) travels nested with its own genus selector,
  // like KERIpy `StreamPoster.createForward`. Only v1 members keep the legacy embed.
  if (hab.kelVersion.major >= 2 || child.body.pvrsn.major >= 2 || (child.gvrsn?.major ?? 1) >= 2) {
    const [serder] = exchange("/fwd", {
      evt: new Diger({ code: MtrDex.Blake3_256, raw: Diger.digest(child.body.raw, MtrDex.Blake3_256) }).qb64,
    }, {
      sender: hab.pre,
      modifiers: { pre: args.recipient, topic: transportMailboxTopic(args.topic) },
      pvrsn: Vrsn_2_0,
    });
    // Capture the signer before the codec reader yields; child proofs remain independent.
    const [outer] = parseBytes(hab.endorse(serder, { pipelined: false, gvrsn: Vrsn_2_0, genusify: true }));
    return yield* abortable((signal) => collectPayload(framePayload({ ...outer, nests: [child] }), signal));
  }
  const message = concatBytes(
    child.body.raw,
    yield* abortable((signal) => collectPayload(attachmentPayload(child), signal)),
  );
  const [serder, attachments] = exchange(
    "/fwd",
    {},
    {
      sender: hab.pre,
      modifiers: { pre: args.recipient, topic: transportMailboxTopic(args.topic) },
      embeds: { evt: message },
    },
  );
  const endorsed = hab.endorse(serder, { pipelined: false });
  return concatBytes(endorsed, attachments);
}

/**
 * Include the sender's latest KEL before locally stored `/reply` payloads.
 *
 * KERIpy's `Revery` escrows transferable replies whose signer establishment
 * event is unknown. Python KLI does not route that escrow's follow-up query
 * during the bounded `kli query` command, so a local mailbox host must provide
 * the verification context with the reply itself for rotated `/ksn` replies.
 *
 * @param hab Local signing habitat; its state/store lifetime remains with the caller.
 * @param recipient Final mailbox recipient AID.
 * @param topic Protocol mailbox topic; leading slash is normalized where required.
 * @param message Original complete signed payload.
 * @returns Provider-stored wire selected by the existing reply/replay topic policy.
 */
function mailboxReplyPayload(
  hab: Hab,
  recipient: string,
  topic: string,
  message: Uint8Array,
): Uint8Array {
  if (topic !== "/reply" && topic !== "reply") {
    return message;
  }
  const introduction = introduce(hab, recipient);
  return introduction.length === 0 ? message : concatBytes(introduction, message);
}
