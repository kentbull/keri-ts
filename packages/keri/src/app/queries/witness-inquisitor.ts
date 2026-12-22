/**
 * Outbound query selection, signing and transport, corresponding to KERIpy's
 * `agenting.WitnessInquisitor`. Query workflows live in querying.ts; this sender
 * neither decides that a KEL is caught up nor waits for an HTTP protocol reply.
 *
 * `signer` means a locally controlled AID, `pre` is the queried subject and `src`
 * is an explicitly selected remote attester. Resolve/sign just before sending,
 * using accepted endpoint evidence. One worker owns the unsigned request Deck
 * and current network attempt; there is no retained signed retry backlog.
 *
 * With a relay (an edge runtime) every query is addressed and sent to the relay,
 * which is the attester: it answers from its own store through its Respondant
 * and Poster into the edge's mailbox, which it hosts. No query goes to a witness
 * or controller, whatever `src` or `wits` the request names.
 */
import { concatBytes } from "cesr-ts";
import { call, type Operation, resource } from "npm:effection@^3.6.0";
import type { QueryCue, QueryInstruction, QueryRequest } from "../../core/cues.ts";
import { Deck } from "../../core/deck.ts";
import { consoleLogger } from "../../core/logger.ts";
import type { WorkPacket } from "../../core/packets.ts";
import { Roles } from "../../core/roles.ts";
import { Schemes } from "../../core/schemes.ts";
import { introduce } from "../delivery/introducing.ts";
import { type Relay, relayEndpoint, relayRefusal } from "../delivery/relaying.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import type { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import { packetOrDue, PROTOCOL_TOCK_MS } from "../runtime/doing.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { waitOnClock } from "../runtime/workflow-contract.ts";
import { withinAttempt } from "../transport/attempt.ts";
import { CesrHttpRefusal } from "../transport/cesr-egress.ts";
import { type ExpectedResponse, NO_RESPONSE } from "../transport/expected-response.ts";
import { type HttpClient, isRequestableHttpUrl } from "../transport/http-client.ts";
import { HTTPMessenger } from "../transport/http-messenger.ts";
import { messengerUrl } from "../transport/messengering.ts";
import { requireTcpDialer } from "../transport/tcp-dialer.ts";
import { TransportError } from "../transport/transport-error.ts";

/** First eligible role used by KERIpy WitnessInquisitor before random endpoint selection. */
const QUERY_ROLE_PRIORITY = [Roles.controller, Roles.agent, Roles.witness];

/** How long a query that cannot be sent is kept: the five minutes 9,600 one-tock passes used to give. */
export const UNSENDABLE_QUERY_LIMIT_MS = 300_000;

/**
 * How long a query over TCP waits for its answer.
 *
 * One worker sends every query, one after another, so a query without an answer holds all those behind it for this
 * long. An attester that has the state answers at once; one that does not keeps the query and says nothing.
 */
export const QUERY_ANSWER_LIMIT_MS = 5_000;

/** What can be read of the unsent requests, queued or parked. */
export type PendingQueries = Pick<Deck<QueryRequest>, "length" | "empty" | "peekHead">;

/** A queued request and when it first could not be sent, on the runtime clock. */
type QueuedQueryRequest = QueryRequest & { unsendableSince: number | null };

/**
 * Copy only the owned query-body level without erasing its route/payload relationship.
 *
 * @param instruction Typed route and query body; nested values remain borrowed immutable data.
 * @returns A copy of the route/body level preserving its discriminated shape.
 */
function copyQuery(instruction: QueryInstruction): QueryInstruction {
  switch (instruction.route) {
    case "logs":
      return { route: "logs", q: { ...instruction.q } };
    case "ksn":
      return { route: "ksn", q: { ...instruction.q } };
    case "tels":
    case "tsn":
      return { route: instruction.route, q: { ...instruction.q } };
  }
}

/**
 * Identity of one unsigned request for duplicate detection: every field that changes what is signed or where it goes.
 *
 * @param request Queued or candidate request; query filters are strings and string-valued seal SADs.
 * @returns A canonical string equal for two requests exactly when they would produce the same query.
 */
function requestKey(request: QueryRequest): string {
  return JSON.stringify([
    request.route,
    request.pre,
    request.signer ?? null,
    request.src ?? null,
    request.wits ?? null,
    request.q,
  ]);
}

/**
 * Return the sole local habitat when exactly one exists.
 *
 * Honesty rule:
 * - one habitat means runtime may safely use it as an implicit signer
 * - more than one habitat means runtime must not guess
 *
 * @param hby Borrowed local habitat collection and accepted-state database.
 * @returns Only local habitat, or null when selection is ambiguous or absent.
 */
function soleHab(hby: Habery): Hab | null {
  const habitats = hby.habs.values();
  const first = habitats.next();
  return first.done || !habitats.next().done ? null : first.value;
}

/**
 * The attesters an ordinary (non-relay) query for `pre` may go to: the AIDs of the first role among controller,
 * agent and witness that has any accepted endpoint for the subject. Mailbox providers are not query attesters.
 *
 * @param hab Local habitat whose accepted-state store is read.
 * @param pre Subject AID whose accepted endpoint roles are consulted.
 * @returns Eligible attester AIDs, or an empty array for an unknown subject or a subject with no such endpoint.
 */
function queryAttesters(hab: Hab, pre: string): string[] {
  if (!hab.db.getKever(pre)) return [];
  const ends = hab.endsFor(pre);
  for (const role of QUERY_ROLE_PRIORITY) {
    const eids = Object.keys(ends[role] ?? {});
    if (eids.length > 0) return eids;
  }
  return [];
}

/**
 * The location a query can be sent to, preferring HTTPS, then HTTP, then TCP. An accepted location comes from a remote
 * `/loc/scheme` reply, so one the HTTP client refuses by construction (embedded credentials) is no location: sending
 * to it would throw a refusal that is not a send outcome.
 *
 * @param urls Accepted locations of one endpoint, by scheme.
 * @returns The preferred usable location, or null when none is usable.
 */
function preferredLocation(urls: Record<string, string>): string | null {
  for (const url of [urls[Schemes.https], urls[Schemes.http]]) if (url && isRequestableHttpUrl(url)) return url;
  // A TCP location without a valid port is refused by the TCP messenger; it is no location here.
  const tcp = urls[Schemes.tcp];
  return tcp && messengerUrl({ tcp }) ? tcp : null;
}

/**
 * Resolve the actual transport URL for one query destination AID.
 *
 * An explicit witness uses its own location records. Ordinary queries use only
 * the selected controller, agent or witness endpoint; mailbox providers are not
 * query attesters. Missing, unsupported or unusable locations do not promote another endpoint.
 *
 * @param hab Local habitat used to construct/sign this output; stores remain borrowed.
 * @param queriedPre Subject AID whose state is requested.
 * @param destination Remote attester AID, distinct from the local signer.
 * @param options explicitWitness resolves directly through witness location records; default false.
 * @returns Preferred endpoint URL, or null if no permitted route exists.
 */
function resolveQueryDestinationUrl(
  hab: Hab,
  queriedPre: string,
  destination: string,
  {
    explicitWitness = false,
  }: {
    explicitWitness?: boolean;
  } = {},
): string | null {
  if (explicitWitness) return preferredLocation(hab.fetchUrls(destination));

  const ends = hab.endsFor(queriedPre);
  for (const role of [Roles.controller, Roles.agent, Roles.witness]) {
    const urls = ends[role]?.[destination];
    if (urls) return preferredLocation(urls);
  }

  return null;
}

/**
 * The attesters of an ordinary query for `pre` that can be sent to now: those {@link queryAttesters} selects that also
 * have an accepted location.
 *
 * @param hab Local habitat whose accepted-state store is read.
 * @param pre Subject AID whose accepted endpoint roles and locations are consulted.
 * @returns Addressable attester AIDs of the first eligible role; empty when none can be reached now.
 */
export function addressableAttesters(hab: Hab, pre: string): string[] {
  return queryAttesters(hab, pre).filter((aid) => resolveQueryDestinationUrl(hab, pre, aid) !== null);
}

/** One attempt's signed query packet captured before asynchronous transport. */
interface QueryDelivery {
  /**
   * Captured transport endpoint for this packet.
   */
  url: string;
  /**
   * Signed query plus introduction captured before asynchronous delivery.
   */
  body: Uint8Array;
  /**
   * Remote attester AID carried to the messenger.
   */
  destination: string;
  /** What must come back on the same connection when it is TCP. */
  expects: ExpectedResponse;
}

/**
 * KERIpy-shaped query sender, independent from semantic query completion.
 *
 * Responsibilities:
 * - turn incomplete portable `query` cues into honest outbound `qry` wire
 *   packets when a local habitat and remote attester can be resolved
 * - capture signed requests and own their concrete, joined transport attempts
 *
 * Unresolved signer/attester work stays unsigned for a later pass. Once a packet
 * is prepared, the request leaves the Deck before transport: a failed attempt is
 * reported, not automatically retried. Preparation failures leave the source
 * head available and propagate. HTTP completion includes response EOF/cleanup;
 * same-socket TCP completion also includes received protocol processing. Neither
 * is a substitute for the calling workflow's accepted-state predicate.
 */
export class WitnessInquisitor {
  /** Borrowed local signers and accepted-state stores. */
  private readonly hby: Habery;
  /** Borrowed receive processor for same-socket TCP replies only. */
  private readonly protocol: ProtocolProcessor;
  /** Borrowed HTTP client selected at composition. */
  private readonly http: HttpClient;
  /** Borrowed clock for this owner's actual network deadlines. */
  private readonly clock: RuntimeClock;
  /** One operation owns the current network attempt. */
  private delivering = false;
  /** Aborts the active send when this sender closes. */
  private output?: AbortController;
  /** Joins active request/parser cleanup before owned queues are cleared. */
  private outputJoined?: Promise<void>;
  /** The delivery worker's input: that a request was queued, and what may let a parked one be sent. */
  readonly work = new Deck<WorkPacket>();
  /** Unsigned query instructions not yet attempted, oldest first. */
  private readonly queued: QueuedQueryRequest[] = [];
  /** Inspect deferred work without exposing queue mutation outside its owner. */
  get pending(): PendingQueries {
    const queued = this.queued, parked = this.parked;
    return {
      get length() {
        return queued.length + parked.length;
      },
      get empty() {
        return queued.length === 0 && parked.length === 0;
      },
      peekHead: () => queued[0] ?? parked[0],
    };
  }
  /** Terminal admission state; closing stops production and delivery. */
  private closed = false;
  /** Explicit default signer; null requires a unique local habitat. */
  private hab: Hab | null;
  /** The agent every query is addressed and sent to (an edge); null selects ordinary attesters. */
  readonly relay: Relay | null;

  /** Requests the worker could not send, waiting for a packet that may change that. */
  private readonly parked: QueuedQueryRequest[] = [];

  /**
   * Bind actual protocol and I/O collaborators; acquire no store or network lifetime.
   *
   * @param hby Borrowed local habitat collection and accepted-state database.
   * @param protocol Borrowed same-database processor for incoming query replies.
   * @param http Borrowed HTTP implementation selected by composition.
   * @param clock Borrowed clock for transport deadlines; times are milliseconds.
   * @param relay The agent every query goes to; null selects attesters from accepted endpoint roles.
   * @param hab Optional default local signer; null requires an unambiguous sole habitat.
   */
  constructor(
    hby: Habery,
    protocol: ProtocolProcessor,
    http: HttpClient,
    clock: RuntimeClock,
    relay: Relay | null,
    hab: Hab | null = null,
  ) {
    if (protocol.kvy.db !== hby.db) throw new RangeError("Query protocol must use the same database");
    this.hby = hby;
    this.protocol = protocol;
    this.http = http;
    this.clock = clock;
    this.relay = relay;
    this.hab = hab;
  }

  /**
   * Select the local habitat used when queued requests have no explicit signer.
   *
   * @param options Optional default signing habitat; omission/null clears the explicit selection.
   */
  configure({ hab = null }: { hab?: Hab | null } = {}): void {
    this.hab = hab;
    this.work.append({ kind: "configured" });
  }

  /** The explicitly configured default signer, or null when the sole local habitat is used. */
  get defaultSigner(): string | null {
    return this.hab?.pre ?? null;
  }

  /** Whether a queued request names `signer` as its explicit signer. */
  hasRequestsSignedBy(signer: string): boolean {
    for (const request of [...this.queued, ...this.parked]) if (request.signer === signer) return true;
    return false;
  }

  /** Deferred instructions and active sends are this sender's only pending work. */
  hasPendingWork(): boolean {
    return !this.pending.empty || this.hasPendingDelivery;
  }

  /**
   * Queue for later resolution/delivery: copy the top level/witness list only.
   * Nested query values remain borrowed immutable data until consumption or joined close retires the record.
   *
   * @param request Typed request; signer names a local AID and src names a remote attester.
   */
  enqueue(request: QueryRequest): void {
    if (this.closed) throw new Error("Query sender is closed");
    this.queued.push({
      ...request,
      ...copyQuery(request),
      wits: request.wits ? [...request.wits] : undefined,
      unsendableSince: null,
    });
    this.work.append({ kind: "queried" });
  }

  /**
   * Admit a routed query cue for sender-owned resolution and one concrete transport attempt.
   *
   * @param cue Typed query cue; missing route/subject produces no request.
   * @param hab Optional local signer hint when the cue has no explicit signer.
   */
  enqueueCue(cue: QueryCue, hab?: Hab | null): void {
    if (this.closed) throw new Error("Query sender is closed");
    if (!cue.route || !cue.pre) return;
    const { kin: _, ...request } = cue;
    const selected = { ...request, signer: request.signer ?? hab?.pre };
    this.enqueue(selected);
  }

  /**
   * Admit a routed query cue unless an identical request is already queued: same subject, route, filters, signer,
   * attester and witness overrides, with the signer resolved as {@link enqueueCue} resolves it. A relaying host's cue
   * router uses this, so the queries of the many edges it serves about one subject leave one request queued; a request
   * already taken for delivery is no longer queued, so a later cue queues the next one.
   *
   * @param cue Typed query cue; missing route/subject produces no request.
   * @param hab Optional local signer hint when the cue has no explicit signer.
   */
  enqueueCueOnce(cue: QueryCue, hab?: Hab | null): void {
    if (this.closed) throw new Error("Query sender is closed");
    if (!cue.route || !cue.pre) return;
    const { kin: _, ...request } = cue;
    const key = requestKey({ ...request, signer: request.signer ?? hab?.pre });
    for (const queued of [...this.queued, ...this.parked]) if (requestKey(queued) === key) return;
    this.enqueueCue(cue, hab);
  }

  /** Include actual query I/O in convergence; pending instructions have their own queue. */
  get hasPendingDelivery(): boolean {
    return this.delivering;
  }

  /**
   * Attempt at most the work present when this pass starts, preserving new work
   * for a later pass. Unresolved records rotate to the tail. A recognized send
   * failure ends the pass and throws after cleanup; remaining requests stay queued.
   * Calling during an active pass or after close performs no work.
   */
  *deliverOnce(): Operation<void> {
    const failure = yield* this.deliveryPass(false);
    if (failure) throw failure;
  }

  /**
   * Own one joined output scope for the pass. Catch only the actual post attempt's
   * TransportError/CesrHttpRefusal as expected send outcomes. Resolution and
   * signing failures stay outside that catch even when they use the same error
   * type; joined-scope teardown failures also escape background reporting.
   */
  private deliveryPass(park: boolean): Operation<TransportError | CesrHttpRefusal | undefined> {
    // deno-lint-ignore no-this-alias -- The operation owns one finite output pass.
    const self = this;
    return call(function*() {
      if (self.delivering || self.closed) return;
      self.delivering = true;
      const active = self.output = new AbortController();
      let complete!: () => void;
      self.outputJoined = new Promise<void>((resolve) => complete = resolve);
      yield* resource<void>(function*(provide) {
        try {
          yield* provide();
        } finally {
          self.delivering = false;
          self.output = undefined;
          self.outputJoined = undefined;
          complete();
        }
      });
      const count = self.queued.length;
      for (let index = 0; index < count && !self.closed; index++) {
        const request = self.queued[0];
        if (!request) break;
        const packet = self.prepareRequest(request);
        self.queued.shift();
        if (!packet) {
          self.keepUnsendable(request, park);
          continue;
        }
        active.signal.throwIfAborted();
        try {
          yield* withinAttempt(self.clock, self.http, (limited) => self.postQueryMessage(packet, active, limited));
        } catch (error) {
          if (!(error instanceof TransportError || error instanceof CesrHttpRefusal)) throw error;
          return error;
        }
        active.signal.throwIfAborted();
      }
    });
  }

  /** Park or requeue a request that cannot be sent now, or drop it when it has waited too long. */
  private keepUnsendable(request: QueuedQueryRequest, park: boolean): void {
    request.unsendableSince ??= this.clock.now();
    if (this.expired(request)) return;
    if (park) this.parked.push(request);
    else this.queued.push(request);
  }

  /** Whether a request has been unsendable for {@link UNSENDABLE_QUERY_LIMIT_MS}; says so when it has. */
  private expired(request: QueuedQueryRequest): boolean {
    if (request.unsendableSince === null) return false;
    if (this.clock.now() - request.unsendableSince < UNSENDABLE_QUERY_LIMIT_MS) return false;
    consoleLogger.warn(`Dropping ${request.route} query for ${request.pre}: it could not be sent in time.`);
    return true;
  }

  /**
   * Use ordinary POST delivery for HTTP, draining successful bytes without
   * parsing them. The independent mailbox/direct receiver accepts HTTP replies.
   * A TCP attester answers on the same connection. The attempt fails when it does not in the time the packet states.
   *
   * @param delivery Retained signed packet including introduction and destination.
   * @param controller Sender attempt cancellation; its signal covers response parsing and cleanup.
   * @param http Client of this attempt, which ends when it makes no progress.
   */
  private *postQueryMessage(
    delivery: QueryDelivery,
    controller: AbortController,
    http: HttpClient,
  ): Operation<void> {
    // Only this attempt owns signed bytes; failed attempts are never automatically resubmitted.
    const clock = this.clock;
    if (new URL(delivery.url).protocol === "tcp:") {
      yield* requireTcpDialer(http).messenger(delivery.url, clock, this.protocol).send(delivery.body, {
        signal: controller.signal,
        expects: delivery.expects,
        local: true,
      });
      return;
    }
    const outcome = yield* new HTTPMessenger(delivery.url, http, { destination: delivery.destination })
      .send(delivery.body, { signal: controller.signal });
    if (outcome.kind === "refuse") throw outcome.error;
  }

  /**
   * Stop admission, abort/join active transport and parser cleanup, then discard
   * unsigned pending work. Does not close borrowed collaborators or Baser.
   * Repeating close is harmless; genuine cleanup failures remain visible.
   */
  *close(): Operation<void> {
    this.closed = true;
    this.output?.abort();
    if (this.outputJoined) yield* call(() => this.outputJoined!);
    this.queued.length = 0;
    this.parked.length = 0;
  }

  /**
   * Long-lived sender worker, run once by composition. Report an expected send
   * failure once, then continue remaining requests on a later turn. Unexpected
   * preparation/cleanup faults terminate the worker. Caller cancellation joins
   * the current attempt; it does not close the borrowed state or HTTP service.
   *
   * A request that cannot be sent is parked and tried again when a packet says key state, a location, an end role,
   * a habitat or the default signer changed, or a signer was held. With nothing queued the only timer is the earliest
   * parked request's expiry. A `started` packet of its own gives requests an earlier run left parked one try.
   */
  *deliverDo(tockMs: number = PROTOCOL_TOCK_MS): Operation<never> {
    this.work.append({ kind: "started" });
    let dueAt: number | null = null;
    while (true) {
      yield* packetOrDue(this.clock, [this.work], dueAt);
      const changed = this.takePackets();
      const waiting = this.parked.splice(0).filter((request) => !this.expired(request));
      // Parked requests are older than anything queued, so a change puts them first.
      if (changed) this.queued.unshift(...waiting);
      else this.parked.push(...waiting);
      const failure = yield* this.deliveryPass(true);
      if (failure) {
        consoleLogger.warn("Query delivery failed", failure);
        // The pass stopped at the failure; the requests behind it have not been tried.
        if (this.queued.length > 0) this.work.append({ kind: "progressed" });
      }
      const expiries = this.parked.map((request) => request.unsendableSince! + UNSENDABLE_QUERY_LIMIT_MS);
      dueAt = expiries.length ? Math.min(...expiries) : null;
      yield* waitOnClock(this.clock, tockMs);
    }
  }

  /** Empty the input, and say whether anything in it may let a parked request be sent. */
  private takePackets(): boolean {
    let changed = false;
    for (let packet = this.work.pull(); packet !== undefined; packet = this.work.pull()) {
      if (packet.kind !== "queried" && packet.kind !== "progressed") changed = true;
    }
    return changed;
  }

  /**
   * Resolve the habitat that is allowed to sign the outbound query.
   *
   * Resolution order:
   * - explicitly selected local signer (unavailable means unresolved, never fallback)
   * - runtime-configured habitat
   * - sole local habitat
   *
   * @param signer Explicit local AID; if unavailable return null rather than falling back.
   * @returns Explicit signer, configured habitat or sole local habitat; otherwise null.
   */
  private configuredHab(signer?: string): Hab | null {
    return signer === undefined ? this.hab ?? soleHab(this.hby) : this.hby.habs.get(signer) ?? null;
  }

  /**
   * Resolve/sign one selected query and introduction immediately before its attempt.
   *
   * @param request Deferred unsigned request; nested query values must remain immutable.
   * The attester is chosen at random among the eligible ones (the explicit `src`, the `wits` overrides, or the first
   * eligible endpoint role) that have an accepted location. An attester without one is never promoted to another
   * role; when none of the eligible attesters can be reached the request is unresolved, like a signer that cannot sign
   * yet, so no endpoint condition ends the delivery loop or fails a caller's pass.
   *
   * @param request Deferred unsigned request; nested query values must remain immutable.
   * @returns Prepared packet, or null when signer/attester evidence is unresolved, no eligible attester has an
   *   accepted location, or the signer cannot sign yet.
   */
  private prepareRequest(request: QueryRequest): QueryDelivery | null {
    const hab = this.configuredHab(request.signer);
    // A signer that cannot sign yet leaves the request unresolved: it goes to the tail, and the next pass tries again.
    if (!hab || !hab.canSign()) return null;
    if (this.relay) return this.prepareRelayRequest(hab, request, this.relay);
    const eligible = request.src
      ? [request.src]
      : this.attestersFor(request.pre, { signer: hab.pre, wits: request.wits });
    const reachable = eligible.flatMap((destination) => {
      const url = resolveQueryDestinationUrl(hab, request.pre, destination, {
        explicitWitness: request.wits?.includes(destination) ?? false,
      });
      // A TCP location on a host without a TCP dialer cannot be sent to: it is unreachable, not a fault.
      return url && (this.http.tcp || !url.startsWith("tcp:")) ? [{ destination, url }] : [];
    });
    const selected = reachable[Math.floor(Math.random() * reachable.length)];
    if (!selected) return null;
    const { destination, url } = selected;
    const message = hab.query(request.pre, destination, copyQuery(request));
    const intro = introduce(hab, destination);
    const expects: ExpectedResponse = { kind: "query", query: request, withinMs: QUERY_ANSWER_LIMIT_MS };
    return { url, body: concatBytes(intro, message), destination, expects };
  }

  /**
   * Address one query to the relay and sign it for the relay's location. The relay must have an accepted location
   * and the signer must have authorized it as mailbox (where the answer is stored); until then the request stays
   * unresolved and is tried again on a later pass, as for a signer that cannot sign yet.
   *
   * @param hab Local signing habitat.
   * @param request Deferred unsigned request; its `src` and `wits` are not consulted.
   * @param relay The configured relay agent, which is the attester.
   * @returns Prepared packet for the relay, or null while {@link relayRefusal} refuses the relay for this signer.
   */
  private prepareRelayRequest(hab: Hab, request: QueryRequest, relay: Relay): QueryDelivery | null {
    if (relayRefusal(this.hby, relay, hab.pre)) return null;
    const endpoint = relayEndpoint(this.hby, relay)!;
    const message = hab.query(request.pre, relay.aid, copyQuery(request));
    return {
      url: endpoint.url,
      body: concatBytes(introduce(hab, relay.aid), message),
      destination: relay.aid,
      // The relay puts its answer into this edge's mailbox.
      expects: NO_RESPONSE,
    };
  }

  /**
   * Return the first eligible role’s attester IDs; preparation chooses one randomly. With a relay, the relay is the
   * only attester.
   *
   * @param pre Subject AID whose accepted endpoint roles are consulted.
   * @param options Optional local signer AID and remote witness/attester overrides; neither selects a transport implementation.
   * @returns Eligible attester AIDs, or an empty array for an unknown subject or unresolved signer/role.
   */
  attestersFor(
    pre: string,
    { signer, wits }: { signer?: string; wits?: string[] } = {},
  ): string[] {
    if (this.relay) return [this.relay.aid];
    if (wits && wits.length > 0) {
      // Explicit watcher/witness overrides outrank endpoint-role lookup.
      return [...wits];
    }
    const hab = this.configuredHab(signer);
    return hab ? queryAttesters(hab, pre) : [];
  }
}
