import { type Versionage, WireParseError } from "cesr-ts";
import { call, ensure, type Operation, resource, spawn, suspend, type Task } from "npm:effection@^3.6.0";
import type { AcdcWalkPolicy } from "../../acdc/chaining.ts";
import { DHKE_ROUTE } from "../../acdc/dhke-wire.ts";
import { RegistryObserver } from "../../acdc/observing.ts";
import { createRegery as createAcdcRegery, type Regery as AcdcRegery } from "../../acdc/registraring.ts";
import { RegistryRoot } from "../../acdc/salting.ts";
import { Deck } from "../../core/deck.ts";
import type { KeriDispatchEnvelope, TransIdxSigGroup } from "../../core/dispatch.ts";
import { DatabaseNotOpenError, ValidationError } from "../../core/errors.ts";
import { Kevery, type MessagePolicy } from "../../core/kel/eventing.ts";
import { type KramConfig, Kramer } from "../../core/mailbox/kraming.ts";
import {
  CREDENTIAL_MAILBOX_TOPIC,
  DELEGATE_MAILBOX_TOPIC,
  RECEIPT_MAILBOX_TOPIC,
  REPLAY_MAILBOX_TOPIC,
  REPLY_MAILBOX_TOPIC,
} from "../../core/mailbox/mailbox-topics.ts";
import { type Fact, type FactPort, type WorkPacket, WorkPort } from "../../core/packets.ts";
import type { SaltSuiteName } from "../../core/records.ts";
import type { ProtocolOutput } from "../../core/requests.ts";
import { Revery, type Router } from "../../core/routing.ts";
import { openOwner } from "../../db/core/store-owner.ts";
import { Mailboxer } from "../../db/mailbox/mailboxing.ts";
import { Noter } from "../../db/noting.ts";
import { Reger } from "../../db/reger.ts";
import { Regery as VdrRegery } from "../../vdr/credentialing.ts";
import { Tevery } from "../../vdr/eventing.ts";
import { Authenticator } from "../bootstrap/authenticating.ts";
import { loadOobiHandlers, Oobiery, type OobiJob, oobiTerminalState } from "../bootstrap/oobiery.ts";
import type { RootReplicator } from "../credentials/root-replicator.ts";
import { telPublicationDo } from "../credentials/tel-publishing.ts";
import { Poster } from "../delivery/forwarding.ts";
import { type Relay, relayEndpoint, relayOnlyHttpClient } from "../delivery/relaying.ts";
import { ReplyStreams } from "../delivery/reply-streams.ts";
import { Respondant, type ResponderPacket } from "../delivery/respondant.ts";
import { Exchanger, RouteRefuser } from "../exchanges/exchanging.ts";
import type { ParkedLimits } from "../exchanges/parked-limits.ts";
import { loadChallengeHandlers } from "../identity/challenging.ts";
import { Anchorer, loadDelegationHandlers } from "../identity/delegating.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { loadIpexHandlers } from "../ipex/ipexing.ts";
import { ForwardHandler } from "../mailbox/forward-handler.ts";
import { MailboxIntakeTally } from "../mailbox/ipex-arrival.ts";
import { KelPublisher, kelPublisherDo } from "../mailbox/kel-publisher.ts";
import { MailboxDirector } from "../mailbox/mailbox-director.ts";
import {
  type MailboxPollBatch,
  MailboxPoller,
  type MailboxPollingTimeoutPolicy,
} from "../mailbox/mailbox-poller.ts";
import { mailboxerOptionsForHabery } from "../mailbox/mailboxing.ts";
import { mailboxTopicForRoute } from "../mailbox/topic-routing.ts";
import { Counselor } from "../multisig/counseling.ts";
import { DHKE_WRAPPER_ROUTES, DhkeWrapperHandler } from "../multisig/dhke-wrappers.ts";
import { groupEventForwarding } from "../multisig/event-forwarding.ts";
import { loadMultisigHandlers, type Multiplexor } from "../multisig/grouping.ts";
import { noterOptionsForHabery, Notifier } from "../notifications/notifying.ts";
import { Signaler } from "../notifications/signaling.ts";
import { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import { Reactor } from "../protocol/reactor.ts";
import { QueryReplies } from "../queries/query-replies.ts";
import { type QuerySenderPacket, WitnessInquisitor } from "../queries/witness-inquisitor.ts";
import type { HttpClient } from "../transport/http-client.ts";
import { Receiptor } from "../witness/receipting.ts";
import { connectFacts, disconnectFacts, factRouterDo, type FactWiring } from "./fact-router.ts";
import { HostReporter } from "./host-reporter.ts";
import { IpexAuxiliaries } from "./ipex-auxiliaries.ts";
import { kramPruneDo } from "./kram-pruner.ts";
import {
  composeOwners,
  operationOwnersDo,
  type OperationStores,
  type RuntimeOperations,
} from "./operation-owners.ts";
import { ResultWatcher } from "./result-watcher.ts";
import type { RetryPolicy } from "./retry-backoff.ts";
import type { RuntimeClock } from "./runtime-clock.ts";
import { type ChangeSink, GuardedSink, signalerChangeSink } from "./workflow-contract.ts";

export type { KeriDispatchEnvelope, OobiJob, TransIdxSigGroup };

/**
 * Shared runtime composition root owned by one `Habery`.
 *
 * Ownership model:
 * - the root keeps only truly shared state: `hby`
 * - topic-local state belongs to the component that owns that flow
 * - `Reactor` owns byte ingress; `ProtocolProcessor` owns shared protocol work
 * - `Oobiery` owns durable OOBI queue processing
 * - `Authenticator` owns well-known auth convergence
 *
 * KERIpy mental model:
 * - this is the closest local analogue to a composition root that assembles
 *   multiple doer-owning components, not a bag of every runtime queue
 */
export interface AgentRuntime {
  /** Borrowed identities and accepted-state stores; the runtime never closes the Habery. */
  hby: Habery;
  /** Provider mailbox store, borrowed when injected and otherwise owned when enabled. */
  mailboxer: Mailboxer | null;
  /**
   * Whether this runtime relays for served senders (the agent side of relay mode, `AgentRuntimeOptions.relaying`).
   * A host reads it to serve the OOBI of any identifier whose KEL it holds, the edge's replay source.
   */
  readonly relaying: boolean;
  /** Persistent notice store; ownership follows explicit injection. */
  noter: Noter | null;
  /** Configured notice producer, sharing the composed signer and signaler. */
  notifier: Notifier | null;
  /** Transient notice hints; only a runtime-created instance is closed here. */
  signaler: Signaler | null;
  /** Input of the KRAM pruning worker. */
  readonly kramWork: Deck<WorkPacket>;
  /**
   * Where every component of this runtime tells the host of refused messages, delegation requests and changes: the
   * injected operation sink, guarded so that what it throws is logged, else the Signaler's; null with neither.
   */
  readonly changes: ChangeSink | null;
  /** Demand-driven input lifetime; protocol decisions stay with ProtocolProcessor. */
  reactor: Reactor;
  /** Shared protocol mutations, publication and background escrow processing. */
  protocol: ProtocolProcessor;
  /** The requests in flight that take their own answer on a reply Deck. */
  replies: QueryReplies;
  /** Waits until something is true in the stores; every wait on stored state goes through it. */
  readonly results: ResultWatcher;
  /** The mail this runtime's poller has taken in, and whether a batch is being processed. */
  readonly intake: MailboxIntakeTally;
  /** Configured application exchange processor; workflows observe its durable completion. */
  exc: Exchanger;
  /** Group proposal coordinator behind the registered `/multisig/*` routes; owners share routes by child route. */
  mux: Multiplexor;
  /**
   * Per-identifier DH and Unblind owners, created on first use for any local identifier, including
   * ones made after the runtime. Null only for a read-only Habery, which has no v2 registry store.
   * Obtaining an owner grants no consent; with KRAM off `approve` throws a "requires KRAM" error.
   */
  readonly ipex: IpexAuxiliaries | null;
  /**
   * Issuance, presentation and Unblind operations owners, composed whenever `ipex` is.
   * `runAgentRuntime` runs them on one fiber.
   */
  readonly operations: RuntimeOperations | null;
  /** Input of the owners loop. */
  readonly ownerWork: WorkPort;
  /**
   * Input of the one component a host runs beside the workers and that acts on accepted evidence, such as the
   * verifier agent. The host connects that component's Deck; with none connected the packets are discarded.
   */
  readonly applicationWork: WorkPort;
  /** Root copy replicator driven by the owners loop; null without `ipex` or under `registryRoots: "refuse"`. */
  readonly rootReplicator: RootReplicator | null;
  /** Durable OOBI job owner, independent of outgoing delivery. */
  oobiery: Oobiery;
  /** Well-known authentication jobs over the shared HTTP service. */
  authenticator: Authenticator;
  /** Provider mailbox publication and stream owner. */
  mailboxDirector: MailboxDirector;
  /** Signs what this host owes others and publishes it to postman; `runAgentRuntime` runs its worker. */
  respondant: Respondant;
  /** Outbound mailbox SSE polling with independently owned response lifetimes. */
  mailboxPoller: MailboxPoller;
  /** Single FIFO outgoing delivery queue and retained failure owner. */
  postman: Poster;
  /** Delegation workflow state and delivery/accepted-state gates. */
  delegating: Anchorer;
  /**
   * Group-event completion over `gpse`/`gdee`/`gpwe`/`cgms`. It acts only on events a
   * caller registered with `start`/`supply`; `runAgentRuntime` runs its loop.
   */
  counselor: Counselor;
  /** Tells an identifier's mailboxes its KEL after a rotation; `runAgentRuntime` runs its fiber. */
  kelPublisher: KelPublisher;
  /** Genus of the attachments sent to witnesses with an event to receipt; v1 when absent. */
  readonly witnessGvrsn?: Versionage;
  /**
   * Background unsigned-request sender, run independently of reply intake.
   * Pending sender work excludes semantic query waits; their invoking operations
   * must observe accepted state and own their own deadline/cancellation.
   */
  querying: WitnessInquisitor;
  /** Live lazy HTTP replies, closed before their database owners. */
  replyStreams: ReplyStreams;
  /** Concrete legacy TEL/credential owner; absent for a readonly Habery without an injected store. */
  readonly vdr: VdrRegery | null;
  /** V2 registry services, separately owned from the legacy VDR environment. */
  readonly acdc: AcdcRegery | null;
  /**
   * Registered `/registry/root` owner; null without a v2 registry or when the
   * composition refuses root copies.
   */
  readonly registryRoot: RegistryRoot | null;
  /** Borrowed HTTP implementation selected by the application root. */
  readonly http: HttpClient;
  /** Borrowed clock selected by the same application root. */
  readonly clock: RuntimeClock;
  /** Close only runtime-owned sidecars; caller-injected resources stay caller-owned. */
  close(): Operation<void>;
}

/**
 * Store acquisition and protocol policy choices for one composed agent.
 *
 * Required I/O collaborators are separate arguments. Optional stores select
 * borrowed resources; omitted stores follow the explicit acquisition rules.
 */
export interface AgentRuntimeOptions {
  /**
   * Borrowed provider store; omission creates none unless enableMailboxStore is true.
   */
  mailboxer?: Mailboxer;
  /**
   * Borrowed notice store; omission may acquire a writable default store.
   */
  noter?: Noter;
  /**
   * Borrowed transient hint source, shared with any injected notifier.
   */
  signaler?: Signaler;
  /**
   * Borrowed notice producer; signer/store/signaler identities must match the composition.
   */
  notifier?: Notifier;
  /** Construct a provider mailbox store. Omitted leaves it absent; injected mailboxer stays borrowed. */
  enableMailboxStore?: boolean;
  /**
   * Agent side of relay mode: `/fwd` intake delivers the child of a sender that authorized this host as its
   * `mailbox` or `agent`, through this runtime's own ingress to a local habitat and through its Poster to anyone
   * else. Requires a mailbox store, which hosts `/fwd` intake. The `/oobis` handler then resolves an OOBI only
   * for such a sender. A `logs` or `ksn` query from such a sender about a subject that is not local also makes
   * this runtime query the subject's own endpoints for it (`relayRefreshQuery`), and the query sender queues no
   * query identical to one it has not sent yet. Omitted or false keeps store-only intake, accepts `/oobis` from any
   * sender and never refreshes.
   */
  relaying?: boolean;
  /**
   * Header and poll-window overrides, in milliseconds, for this runtime's mailbox poller. Omitted values keep
   * the poller defaults; a short `maxPollDurationMs` makes polls turn over quickly for an embedder or test.
   */
  mailboxPolling?: Partial<MailboxPollingTimeoutPolicy>;
  /** Delivery retry delays of the issuance, presentation and Unblind operations; the production policy when absent. */
  operationRetry?: Readonly<RetryPolicy>;
  /**
   * How many exchanges remote senders may leave waiting here: blind-share Grants without consent, and unanswered
   * Applies and Offers. {@link DEFAULT_PARKED_LIMITS} where absent; a refused one is reported as `parkedLimit`.
   */
  parkedLimits?: Partial<ParkedLimits>;
  /**
   * The salt suite an individual identifier of this host derives under when it issues over `/ipex/dhke`; `S1` when absent
   * (`DEFAULT_ISSUER_SUITE`). Upstream KERIpy holders open only `S0`. An individual keri-ts holder tries both; a group
   * derives only `S0`, on either side, so an issuer to a group has to use it. A round goes on under the suite it derived with when the host changes this.
   */
  issuerSaltSuite?: SaltSuiteName;
  /** Milliseconds before the first repeat of an individual issuer's DH query, which then backs off; one second when absent. */
  issuanceQueryResendMs?: number;
  /** Receipt retry delays of the Counselor; only `baseMs` and `maxMs` apply. Production policy when absent. */
  counselorReceiptRetry?: Readonly<RetryPolicy>;
  /** Genus of the attachments sent to witnesses with an event to receipt; v1 when absent. */
  witnessGvrsn?: Versionage;
  /** Retry delays and budget of KEL posts to mailboxes; the production policy when absent. */
  kelPublishRetry?: Readonly<RetryPolicy>;
  /** Borrowed legacy registry store; the runtime creates its processors and never closes this store. */
  reger?: Reger;
  /** An injected v2 manager and its backing store remain caller-owned. */
  acdc?: AcdcRegery;
  /** Sender filtering for v2 non-event ingress; denial always wins. */
  messagePolicy?: MessagePolicy;
  /**
   * Optional KRAM uses the trusted runtime receiver clock; enabled without `caches` uses `DEFAULT_KRAM_CACHES`.
   * Omitting it leaves KRAM off, which KERIpy also does by default. DH and Unblind need it: with it off the
   * owners still compose, but their `approve` throws a "requires KRAM" error.
   */
  kram?: KramConfig;
  /**
   * What an embedder may supply to the operation owners (the blind-derivation store and a change sink);
   * the rest is composed. See {@link OperationStores}.
   */
  operationStores?: OperationStores;
  /**
   * `/registry/root` policy. `"accept"` (default) registers `RegistryRoot` when
   * a v2 registry is available, so copies are retained or escrowed on arrival.
   * `"refuse"` registers a `RouteRefuser` so a copy is rejected and nothing is
   * persisted; service roles that hold no registries use it.
   */
  registryRoots?: "accept" | "refuse";
  /**
   * v2 Grant treatment of an undisclosed far node. `"open"` (default) refuses
   * an AND group or sole Edge that needs it but lets a valid OR sibling hold;
   * `"closed"` refuses any Grant missing a far node. Neither mode escrows.
   */
  grantWalk?: AcdcWalkPolicy;
  /**
   * The agent this runtime sends, queries and polls through, which makes it an edge. Every HTTP and TCP request
   * is refused unless it goes to the relay's OOBI origin or an accepted relay location. Poster forwards every
   * message to the relay, every query is addressed to the relay, and the relay is the only mailbox polled. Each
   * needs a mailbox end role naming the relay: from the wrapper or query signer (a group's local member) to send,
   * and from the polled subject (a group itself) to poll. The Oobiery fetches only the relay's origin: it asks the
   * relay to resolve any other OOBI and reads the result from the relay's OOBI endpoint. The relay's OOBI
   * is queued when its location is not yet accepted. Omitted, the runtime is a forwarder and delivers directly.
   */
  relay?: Relay;
}

/** Summary of pending runtime-backed durable work for bounded command hosts. */
export interface RuntimePendingState {
  /**
   * Whether a receipt, replay or reply waits to be signed and given to Poster.
   */
  responsesPending: boolean;
  /**
   * Whether reply-signature escrow rows remain.
   */
  replyEscrow: boolean;
  /**
   * Whether durable OOBI jobs await acquisition.
   */
  oobiQueued: boolean;
  /**
   * Whether OOBI jobs are marked in flight.
   */
  oobiInFlight: boolean;
  /**
   * Whether multi-OOBI work remains.
   */
  multiPending: boolean;
  /**
   * Whether well-known authentication jobs await processing.
   */
  authQueued: boolean;
  /**
   * Whether authentication requests are marked in flight.
   */
  authInFlight: boolean;
  /**
   * Whether witness, unanchored or publication delegation escrow remains.
   */
  delegationPending: boolean;
  /** True while a group event awaits signatures, a delegator or witness receipts. */
  groupPending: boolean;
  /** True while unsigned query requests or their current transport attempt remain. */
  queriesPending: boolean;
  /** True while independently retained query and message delivery owners remain. */
  deliveriesPending: boolean;
}

/**
 * Create the shared runtime composition root used by CLI commands and
 * `tufa agent`.
 *
 * Construction rule:
 * - application roots supply HTTP, clock and mailbox transport explicitly
 * - hosts choose concrete optional stores and borrow supplied dependencies
 * - the composition owns only stores it constructs
 *
 * @param hby Borrowed local identities and accepted-state stores.
 * @param http Borrowed HTTP implementation selected by composition.
 * @param clock Borrowed clock with epoch-millisecond now and millisecond timer delays.
 * @param options Optional borrowed stores and protocol policy; omitted writable stores follow the documented acquisition rules.
 * @returns A composed runtime within the enclosing Effection scope; workers are started separately.
 * @throws Dependency mismatch/acquisition errors propagate after owned resource cleanup.
 */
export function* createAgentRuntime(
  hby: Habery,
  http: HttpClient,
  clock: RuntimeClock,
  options: AgentRuntimeOptions = {},
): Operation<AgentRuntime> {
  // An edge reaches only its relay: every component below, and `runtime.http`, gets the guarded client.
  if (options.relay) http = relayOnlyHttpClient(http, hby, options.relay);
  if (
    (options.notifier && options.notifier.signator !== hby.signator)
    || (options.noter && options.notifier && options.noter !== options.notifier.noter)
    || (options.signaler && options.notifier && options.signaler !== options.notifier.signaler)
  ) {
    throw new RangeError("AgentRuntime notification services require its exact Signator, Noter and Signaler");
  }
  if (options.relaying && !options.mailboxer && !options.enableMailboxStore) {
    throw new RangeError("Relaying requires a mailbox store for /fwd intake");
  }
  // The runtime closes only what it opens here, so each flag is set where its store is opened.
  let mailboxer = options.mailboxer ?? null;
  let ownsMailboxer = false;
  if (mailboxer === null && options.enableMailboxStore) {
    mailboxer = yield* openRuntimeMailboxer(hby);
    ownsMailboxer = true;
  }
  let signaler = options.signaler ?? options.notifier?.signaler ?? null;
  let ownsSignaler = false;
  if (signaler === null && hby.signator !== null) {
    signaler = yield* openRuntimeSignaler(clock);
    ownsSignaler = true;
  }
  let noter = options.noter ?? options.notifier?.noter ?? null;
  let ownsNoter = false;
  const canKeepNotices = !hby.readonly && hby.signator !== null;
  if (noter === null && canKeepNotices) {
    noter = yield* openRuntimeNoter(hby);
    ownsNoter = true;
  }
  let notifier = options.notifier ?? null;
  if (notifier === null && hby.signator && noter && signaler) {
    notifier = new Notifier(hby.signator, { noter, signaler });
  }
  let reger = options.reger ?? null;
  let ownsReger = false;
  if (reger === null && !hby.readonly) {
    reger = yield* openRegerForHabery(hby);
    ownsReger = true;
  }
  let acdc = options.acdc ?? null;
  let ownsAcdc = false;
  if (acdc === null && !hby.readonly) {
    acdc = yield* openAcdcRegeryForHabery(hby);
    ownsAcdc = true;
  }
  // The output of every protocol processor, and the inputs of the workers its requests go to. Made before those who
  // write to them, so a request is held from the moment it is made, whichever worker starts first.
  const output = new Deck<ProtocolOutput>();
  const responses = new Deck<ResponderPacket>(), queries = new Deck<QuerySenderPacket>();
  const revery = new Revery(hby.db, { requests: output });
  let vdr: VdrRegery | null = null;
  if (reger) {
    const tvy = new Tevery({ db: hby.db, reger, requests: output, rvy: revery });
    vdr = new VdrRegery(hby, { reger, requests: output, tvy, now: () => clock.now() });
  }
  // Reverse scope teardown joins borrowed output evidence before its backing stores close.
  const replyStreams = yield* resource<ReplyStreams>(function*(provide) {
    const streams = new ReplyStreams();
    try {
      yield* provide(streams);
    } finally {
      streams.close();
    }
  });
  // Compose the shared semantic handlers before input owners or network delivery.
  /** Preserve the composed clock receiver when passing a plain epoch-time callback. */
  const now = () => clock.now();
  const kramer = options.kram ? new Kramer(hby.db, { config: options.kram, requests: output, now }) : undefined;
  const kvy = new Kevery(hby.db, {
    requests: output,
    rvy: revery,
    messagePolicy: options.messagePolicy,
    kramer,
    now,
  });
  const exc = new Exchanger(hby, { requests: output, now, limits: options.parkedLimits });
  const registry = acdc ? new RegistryObserver(hby.db, acdc.store, output) : null;
  const ownerWork = new WorkPort(), pollerWork = new WorkPort();
  // Every runtime with a v2 registry store owns the per-identifier DH and Unblind owners: one dispatch path.
  let ipex: IpexAuxiliaries | null = null;
  if (registry) {
    const isKramEnabled = options.kram?.enabled === true;
    const owners = new IpexAuxiliaries(exc, registry, revery, queries, now, isKramEnabled, {
      owners: ownerWork,
      issuerSuite: options.issuerSaltSuite,
      relay: options.relay?.aid,
    });
    ipex = yield* openIpexAuxiliaries(owners, revery.rtr);
  }
  const changes = changeSinkFor(options.operationStores, signaler);
  const reports = new HostReporter({ hby, notifier, changes: changes ?? null });
  const replies = new QueryReplies(), results = new ResultWatcher(clock);
  const protocol = new ProtocolProcessor(
    kvy,
    revery,
    exc,
    vdr?.tvy ?? null,
    vdr?.vry ?? null,
    registry,
    output,
    { responses, queries, reports },
    replies,
    ipex ?? undefined,
    options.relaying === true,
    now,
  );
  const reactor = new Reactor(protocol);
  loadChallengeHandlers(hby.db, exc);
  loadDelegationHandlers(hby, exc, notifier);
  loadOobiHandlers(hby, exc, notifier, options.relaying === true);
  const mux = loadMultisigHandlers(hby, exc, { notifier, registry: protocol.registry, messageKevery: protocol.kvy });
  // The members sign their group's DH messages in the issuance owner; intake only checks and indexes the wrappers.
  for (const route of DHKE_WRAPPER_ROUTES) mux.addChildHandler(route, DHKE_ROUTE, new DhkeWrapperHandler(hby, route));
  loadIpexHandlers(hby, exc, {
    notifier,
    registry: acdc?.store ?? null,
    grantWalk: options.grantWalk,
  });
  // Construction adopts stored copies an earlier handler-less Exchanger left unescrowed.
  const acceptsRootCopies = options.registryRoots !== "refuse";
  let registryRoot: RegistryRoot | null = null;
  if (acceptsRootCopies && acdc) {
    registryRoot = new RegistryRoot(hby, acdc, notifier, changes, now);
    exc.addHandler(registryRoot);
  }
  const mailboxDirector = yield* resource<MailboxDirector>(function*(provide) {
    const director = new MailboxDirector(hby, {
      mailboxer: mailboxer ?? undefined,
      poller: pollerWork,
      clock,
    });
    yield* spawn(() => director.mailDo());
    try {
      yield* provide(director);
    } finally {
      yield* director.close();
    }
  });
  const postman = yield* resource<Poster>(function*(provide) {
    const postman = new Poster(hby, mailboxer, protocol, http, clock, options.relay ?? null);
    try {
      yield* provide(postman);
    } finally {
      yield* postman.close();
    }
  });
  const respondant = new Respondant(hby, postman, clock, responses);
  if (mailboxer) {
    exc.addHandler(new ForwardHandler(mailboxDirector, reactor, options.relaying ? postman : null));
  }
  for (const route of exc.routes.keys()) {
    if (route === ForwardHandler.resource) {
      continue;
    }
    const topic = mailboxTopicForRoute(route);
    if (topic.length > 0) {
      mailboxDirector.registerTopic(topic);
    }
  }
  // Copies ride the credential topic; the refuser adds no mailbox topic of its own.
  if (!acceptsRootCopies) exc.addHandler(new RouteRefuser(RegistryRoot.Route));
  const kelPublisher = new KelPublisher({
    hby,
    http,
    clock,
    changes,
    retry: options.kelPublishRetry,
  });
  const mailboxPoller = new MailboxPoller(
    hby,
    mailboxDirector,
    http,
    clock,
    options.relay ?? null,
    { polls: kelPublisher.work, work: pollerWork, timeouts: options.mailboxPolling },
  );
  for (
    const topic of [
      DELEGATE_MAILBOX_TOPIC,
      CREDENTIAL_MAILBOX_TOPIC,
      RECEIPT_MAILBOX_TOPIC,
      REPLAY_MAILBOX_TOPIC,
      REPLY_MAILBOX_TOPIC,
    ]
  ) {
    mailboxDirector.registerTopic(topic);
  }
  const querying = yield* resource<WitnessInquisitor>(function*(provide) {
    const inquisitor = new WitnessInquisitor(hby, protocol, http, clock, options.relay ?? null, null, queries);
    try {
      yield* provide(inquisitor);
    } finally {
      yield* inquisitor.close();
    }
  });
  const delegating = new Anchorer(hby, postman, querying, protocol, http, clock, changes);
  const counselor = new Counselor(
    hby,
    new Receiptor(hby, protocol, http, clock, { gvrsn: options.witnessGvrsn }),
    clock,
    changes,
    { anchorer: delegating, querying },
    options.counselorReceiptRetry,
    groupEventForwarding(hby, postman),
  );
  let operations: RuntimeOperations | null = null;
  let rootReplicator: RootReplicator | null = null;
  if (acdc && ipex) {
    const owners = composeOwners({
      hby,
      acdc,
      exc,
      protocol,
      reactor,
      postman,
      receiptor: new Receiptor(hby, protocol, http, clock, { gvrsn: options.witnessGvrsn }),
      ipex,
      clock,
      registryRoot,
      mux,
      counselor,
      owners: ownerWork,
      retry: options.operationRetry,
      queryResendMs: options.issuanceQueryResendMs,
    }, { ...options.operationStores, changes });
    operations = owners.operations;
    rootReplicator = owners.rootReplicator;
  }
  const oobiery = new Oobiery(
    hby,
    protocol,
    revery,
    http,
    clock,
    options.relay ? { relay: options.relay, postman } : null,
  );
  oobiery.registerReplyRoutes(revery.rtr);
  if (options.relay && !relayEndpoint(hby, options.relay)) oobiery.resolve(options.relay.oobi);
  const authenticator = new Authenticator(hby, http, clock);
  return {
    hby,
    mailboxer,
    relaying: options.relaying === true,
    noter,
    notifier,
    signaler,
    kramWork: new Deck<WorkPacket>(),
    changes: changes ?? null,
    reactor,
    protocol,
    replies,
    results,
    intake: new MailboxIntakeTally(),
    exc,
    mux,
    ipex,
    ownerWork,
    applicationWork: new WorkPort(),
    operations,
    rootReplicator,
    oobiery,
    authenticator,
    mailboxDirector,
    respondant,
    mailboxPoller,
    postman,
    delegating,
    counselor,
    kelPublisher,
    witnessGvrsn: options.witnessGvrsn,
    querying,
    replyStreams,
    vdr,
    acdc,
    registryRoot,
    http,
    clock,
    /**
     * Close runtime-owned resources after stopping their dependent I/O.
     * Callers must halt host workers before explicit close. Query/Poster operations and
     * response readers close before owned stores; injected stores and Habery remain
     * borrowed. Continue remaining cleanups after a failure and preserve all failures.
     */
    *close(): Operation<void> {
      const failures: unknown[] = [];
      const cleanup = [
        function*() {
          ipex?.close();
        },
        function*() {
          yield* querying.close();
        },
        function*() {
          if (ownsSignaler) signaler?.close();
        },
        function*() {
          yield* postman.close();
        },
        function*() {
          yield* call(() => Promise.resolve(replyStreams.close()));
        },
        function*() {
          yield* mailboxDirector.close();
        },
        function*() {
          if (ownsNoter && noter?.opened) yield* noter.close(hby.temp);
        },
        function*() {
          if (ownsMailboxer && mailboxer?.opened) yield* mailboxer.close(hby.temp);
        },
        function*() {
          if (ownsAcdc && acdc?.store.opened) yield* acdc.close();
        },
        function*() {
          if (ownsReger && reger?.opened) yield* reger.close(hby.temp);
        },
      ];
      for (const close of cleanup) {
        try {
          yield* close();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, "Runtime cleanup failed");
    },
  };
}

/**
 * The one sink that every component of a runtime reports to.
 *
 * @param stores What the embedder supplied; its sink replaces the Signaler, and is guarded because it may throw.
 * @param signaler The runtime's Signaler, whose sink already drops its own failures.
 * @returns The sink, or undefined when the host supplied neither.
 */
function changeSinkFor(stores: OperationStores | undefined, signaler: Signaler | null): ChangeSink | undefined {
  if (stores?.changes) return new GuardedSink(stores.changes);
  if (signaler) return signalerChangeSink(signaler);
  return undefined;
}

/**
 * Open the runtime's own source of transient hints, closed when the current scope ends.
 *
 * @param clock Stamps each hint.
 */
function* openRuntimeSignaler(clock: RuntimeClock): Operation<Signaler> {
  return yield* resource<Signaler>(function*(provide) {
    const signaler = new Signaler({ now: () => clock.now() });
    try {
      yield* provide(signaler);
    } finally {
      signaler.close();
    }
  });
}

/**
 * Own the DH and Unblind owners for the current scope: register their reply routes, and close them when it ends or
 * when registration fails.
 *
 * @param owners Newly made owners, which only this scope closes.
 * @param router Verifies the replies that the owners take.
 */
function* openIpexAuxiliaries(owners: IpexAuxiliaries, router: Router): Operation<IpexAuxiliaries> {
  return yield* resource<IpexAuxiliaries>(function*(provide) {
    try {
      owners.registerReplyRoutes(router);
      yield* provide(owners);
    } finally {
      owners.close();
    }
  });
}

/**
 * Own the runtime notification store before its cancellable open can yield.
 *
 * @param hby Habery supplying name/path/temp policy; this helper does not close it.
 * @returns New store/manager owned by the current scope, including failed-open cleanup.
 */
function* openRuntimeNoter(hby: Habery): Operation<Noter> {
  return yield* resource<Noter>(function*(provide) {
    const options = noterOptionsForHabery(hby);
    const store = new Noter(hby.opener.create(Noter.Family, options));
    try {
      if (!(yield* store.reopen(options))) throw new DatabaseNotOpenError("Failed to open runtime Noter");
      yield* provide(store);
    } finally {
      yield* store.close(hby.temp);
    }
  });
}

/**
 * Own the provider mailbox store through acquisition failure and runtime scope exit.
 *
 * @param hby Habery supplying name/path/temp policy; this helper does not close it.
 * @returns New store/manager owned by the current scope, including failed-open cleanup.
 */
function* openRuntimeMailboxer(hby: Habery): Operation<Mailboxer> {
  return yield* resource<Mailboxer>(function*(provide) {
    const options = mailboxerOptionsForHabery(hby);
    const store = new Mailboxer(hby.opener.create(Mailboxer.Family, options));
    try {
      if (!(yield* store.reopen(options))) throw new DatabaseNotOpenError("Failed to open runtime Mailboxer");
      yield* provide(store);
    } finally {
      yield* store.close(hby.temp);
    }
  });
}

/**
 * Open v2 registry services owned by the current Effection scope.
 *
 * @param hby Habery supplying name/path/temp policy; this helper does not close it.
 * @returns New store/manager owned by the current scope, including failed-open cleanup.
 */
function* openAcdcRegeryForHabery(hby: Habery): Operation<AcdcRegery> {
  return yield* resource<AcdcRegery>(function*(provide) {
    const rgy = yield* call(() => createAcdcRegery({ hby }));
    try {
      yield* provide(rgy);
    } finally {
      yield* rgy.close();
    }
  });
}

/**
 * Open the runtime's default TEL store with the same scope-owned lifetime.
 *
 * @param hby Habery supplying name/path/temp policy; this helper does not close it.
 * @returns New store/manager owned by the current scope, including failed-open cleanup.
 */
function* openRegerForHabery(hby: Habery): Operation<Reger> {
  return yield* resource<Reger>(function*(provide) {
    const identity = { name: hby.name, base: hby.base, temp: hby.temp };
    const store = yield* openOwner(new Reger(hby.opener.create(Reger.Family, identity)), "Reger", identity);
    try {
      yield* provide(store);
    } finally {
      if (store.opened) yield* store.close(hby.temp);
    }
  });
}

/**
 * Queue one OOBI resolution job through the durable OOBI component.
 *
 * Unlike the older bootstrap runtime, this no longer stages jobs on a root
 * in-memory deck. The authoritative queue is the `oobis.` database family.
 *
 * @param runtime Borrowed composed runtime; caller owns its worker and store lifetime.
 * @param job URL and optional alias admitted to the durable OOBI owner.
 */
export function enqueueOobi(runtime: AgentRuntime, job: OobiJob): void {
  runtime.oobiery.resolve(job.url, job.alias);
}

/**
 * Parse and settle one or more complete KERI/CESR records immediately.
 *
 * This is the shared ingress-settlement seam for mailbox-delivered batches and
 * HTTP request payloads that should advance parser and escrow state together.
 *
 * Maintainer mental model:
 * - this helper is intentionally route-policy-free
 * - callers decide whether a message should be treated as `local` or ordinary
 *   remote ingress before calling it
 * - once called, it always does the same two things: finish each record and run
 *   one escrow replay turn
 *
 * Why `local` matters:
 * - `local` is not an HTTP transport detail
 * - it is a parser/runtime semantic switch used when the host is acting as the
 *   local controller or local witness for the received message
 * - witness hosting relies on that distinction so accepted witness-targeted
 *   events ask for a witness receipt and not only for an ordinary one
 *
 * @param runtime Borrowed composed runtime; caller owns its worker and store lifetime.
 * @param messages Complete resident wire records, processed in iterable order.
 * @param options Optional local-controller/witness policy and receiving mailbox endpoint provenance.
 */
export function* settleRuntimeIngress(
  runtime: AgentRuntime,
  messages: Iterable<Uint8Array>,
  {
    local,
    mailboxAid,
  }: {
    local?: boolean;
    /** Receiving hosted endpoint; passed through each dispatch rather than stored globally. */
    mailboxAid?: string | null;
  } = {},
): Operation<void> {
  for (const message of messages) {
    yield* runtime.reactor.processBytes(message, { local, mailboxAid });
  }
  yield* runtime.protocol.processEscrowsOnce();
}

/**
 * Process one remote mailbox batch and its follow-on escrow work.
 *
 * The poller awaits this operation before recording the provider cursor or
 * reading the next event. Protocol completion can accept, escrow or reject input;
 * it does not acknowledge the message to the provider or delete its stored row.
 *
 * @param runtime Borrowed composed runtime; caller owns its worker and store lifetime.
 * @param batch Ordered wire messages for one mailbox subject and provider AID; each is processed before the final escrow pass.
 */
export function* settleMailboxPollBatch(
  runtime: AgentRuntime,
  batch: MailboxPollBatch,
): Operation<void> {
  for (const message of batch.messages) {
    try {
      yield* runtime.reactor.processBytes(message);
    } catch (error) {
      // A malformed wire frame a mailbox returns must not stall the poll loop: skip it so
      // the batch completes and the provider cursor advances past it. Only WireParseError
      // (malformed wire input) is skipped; a dispatch-side ParserError from processing a
      // valid frame against corrupt stored state, and every non-parse error, still propagate.
      if (error instanceof WireParseError) {
        console.error("skipped an unparseable mailbox frame", error);
        continue;
      }
      throw error;
    }
  }
  yield* runtime.protocol.processEscrowsOnce();
}

/** Take one polled batch in: process it, count it, and announce that its escrow pass ran. */
function* takeMail(runtime: AgentRuntime, batch: MailboxPollBatch): Operation<void> {
  yield* runtime.intake.track(batch, () => settleMailboxPollBatch(runtime, batch));
  runtime.hby.db.facts.send({ kind: "mailTaken", pre: batch.pre });
}

/**
 * Return the current pending-work summary for bounded command-local hosts.
 *
 * `queriesPending` describes the background sender only. A concrete workflow
 * remains active in its invoking operation until its accepted-state predicate holds.
 *
 * @param runtime Borrowed composed runtime; caller owns its worker and store lifetime.
 * @returns Current selected work summary; retained Poster failures do not imply pending delivery.
 */
export function runtimePendingState(
  runtime: AgentRuntime,
): RuntimePendingState {
  return {
    responsesPending: runtime.respondant.hasPending,
    replyEscrow: runtime.hby.db.rpes.cnt() > 0,
    oobiQueued: runtime.hby.db.oobis.cnt() > 0,
    oobiInFlight: runtime.hby.db.coobi.cnt() > 0,
    multiPending: runtime.hby.db.moobi.cnt() > 0,
    authQueued: runtime.hby.db.woobi.cnt() > 0,
    authInFlight: runtime.hby.db.mfa.cnt() > 0,
    delegationPending: runtime.hby.db.dpwe.cnt() > 0
      || runtime.hby.db.dune.cnt() > 0
      || runtime.hby.db.dpub.cnt() > 0,
    groupPending: runtime.hby.db.gpse.cnt() > 0 || runtime.hby.db.gdee.cnt() > 0 || runtime.hby.db.gpwe.cnt() > 0,
    queriesPending: runtime.querying.hasPendingWork(),
    deliveriesPending: runtime.querying.hasPendingDelivery || runtime.postman.hasPending,
  };
}

/**
 * Return true when any command-local runtime work remains in flight.
 *
 * @param runtime Borrowed composed runtime; caller owns its worker and store lifetime.
 * @returns Whether any category in runtimePendingState is pending.
 */
export function runtimeHasPendingWork(runtime: AgentRuntime): boolean {
  const state = runtimePendingState(runtime);
  return state.responsesPending || state.replyEscrow
    || state.oobiQueued || state.oobiInFlight || state.multiPending
    || state.authQueued || state.authInFlight
    || state.delegationPending
    || state.queriesPending
    || state.deliveriesPending;
}

/**
 * Return true once OOBI acceptance and its ingress/query dependencies settle.
 * This is a whole-runtime drain predicate: any unrelated pending response, query,
 * delegation or OOBI keeps it false. A command or request that asked for one
 * OOBI must wait with `waitForOobi` (`app/bootstrap/oobi-resolving.ts`) instead.
 * Background receipt delivery is not remote acknowledgement of OOBI acceptance;
 * static OOBI servers may refuse unsolicited posts. Runtime close still joins I/O.
 *
 * @param runtime Borrowed composed runtime; caller owns its worker and store lifetime.
 * @param url Exact requested OOBI/well-known URL whose durable state is inspected.
 * @returns Whether the documented authentication/convergence predicate currently holds.
 */
export function runtimeOobiConverged(
  runtime: AgentRuntime,
  url: string,
): boolean {
  const pending = runtimePendingState(runtime);
  return oobiTerminalState(runtime.hby.db, url).status !== "pending"
    && !pending.responsesPending && !pending.replyEscrow
    && !pending.oobiQueued && !pending.oobiInFlight && !pending.multiPending
    && !pending.authQueued && !pending.authInFlight && !pending.delegationPending
    && !pending.queriesPending;
}

/**
 * Who depends on what: the one list of the facts each sleeping worker of `runtime` receives.
 *
 * A worker also gets what a local component asks of it directly on its own Deck.
 */
export function factWiring(runtime: AgentRuntime): FactWiring {
  const escrows = runtime.protocol.work, oobis = runtime.oobiery.work, auth = runtime.authenticator.work;
  const delegation = runtime.delegating.work, multisig = runtime.counselor.work, query = runtime.querying.work;
  const tel = runtime.vdr ? [runtime.vdr.publication.work] : [];
  const responder = runtime.respondant.work;
  const poller = runtime.mailboxPoller.work, publisher = runtime.kelPublisher.work, owners = runtime.ownerWork;
  const results = runtime.results.work, application = runtime.applicationWork;
  return {
    // escrows: events, replies, queries, receipts and anchors waiting on key state. oobis: a relay job answers once
    // the key state is known, and its asker may become able to sign. auth: a well-known job waits for the key state.
    // delegation: the delegator's approving event and late witness receipts. multisig: group and member key state.
    // tel: a publication waits for its anchor. responder: a parked response's habitat may be able to sign. query: the
    // attester and its witnesses come from key state. poller: witnesses are polled, and a key may have become the held one.
    // publisher: the mailboxes must hold it. owners: peers are authenticated and members elected from key state, and
    // the root copies follow both. results: waits for a key state, an anchor, a group event or a group's members.
    kel: [escrows, oobis, auth, delegation, multisig, ...tel, responder, query, poller, publisher, owners, results],
    // escrows: full witnessing releases anchors, query replies and exchanges. delegation, multisig, tel: each waits
    // for its event to be fully witnessed. publisher: only a fully witnessed event is posted. owners: a pending Grant
    // is authentic once its sender's event is fully witnessed. results: an anchor counts once its event is fully
    // witnessed.
    receipt: [escrows, delegation, multisig, ...tel, publisher, owners, results],
    // oobis: the relay endpoint's address. delegation: the anchor query needs a witness URL. query: the destination.
    // poller, publisher: a mailbox or witness is reached at its URL.
    location: [oobis, delegation, query, poller, publisher],
    // oobis: whether the relay is authorized. query: the attesters and the relay. poller, publisher:
    // the mailboxes of an identifier. results: waits for a role, and for the KEL to reach every mailbox.
    endRole: [oobis, query, poller, publisher, results],
    // results: a key-state query ends with the notice itself. owners: an issuer derives from a holder's reply once a
    // witness of the holder named its key state. To the others a notice is one attester's word, and what it may let go
    // on waits for the KEL to grow, which sends `kel`.
    keyStateNotice: [owners, results],
    // publisher: a delegated event is posted once its authorizing seal is stored.
    anchored: [publisher],
    // escrows: a pending exchange reads its prior and responses.
    // owners: a member's contribution, a final proof, the answer to a Grant.
    // results: waits for an answer, a challenge response, a group proposal or a member's copy.
    // application: a Grant to act on.
    exn: [escrows, owners, results, application],
    // escrows: TEL events, credentials and Grants waiting on registry state. tel: it publishes what the registry holds.
    // owners: an issuance waits for its registry update, an Unblind for the head to stay.
    // results: waits for a registry event and for an imported stream.
    // application: a credential was issued, updated or revoked.
    registry: [escrows, ...tel, owners, results, application],
    // owners: a Grant whose exchange retained its root can be finished, and members are owed copies of the root.
    // results: a wait for the root of one registry.
    registryRoot: [owners, results],
    // owners: whoever ended the round, its keys and candidate salts are deleted.
    roundEnded: [owners],
    // escrows: a credential waiting on a chained one. results: waits for a credential to be saved.
    // application: so does a Grant whose credential came late.
    credential: [escrows, results, application],
    // escrows: credentials and exchanges waiting on their schema.
    schema: [escrows],
    // escrows: a newly stored row may already be releasable, and it has an expiry to learn.
    // owners: a pending Grant is stored in the exchange escrow. results: waits for a delegate's event to approve.
    escrowed: [escrows, owners, results],
    // oobis: rows to resolve, and the end of a child job. auth: well-known rows to authenticate.
    // results: an OOBI with an unfinished authentication is not resolved yet.
    oobi: [oobis, auth, results],
    // escrows: misfits and Grants wait on a local habitat. oobis, query: a habitat to sign with. delegation: the
    // delegate's habitat. multisig: the group's members. tel: the issuer's habitat.
    // poller, publisher: whose mail to fetch and whose KEL to post. owners: a Grant's local party, a group's members.
    // results: nothing is owed to the mailboxes of an identifier that was retired.
    habitat: [escrows, oobis, delegation, multisig, ...tel, query, poller, publisher, owners, results],
    // Each has work parked until it can sign.
    signerHeld: [escrows, oobis, delegation, multisig, responder, query, poller, owners],
    // multisig: a group event waits for its delegation to finish. results: so does a wait for the delegation.
    delegationAdvanced: [multisig, results],
    // multisig: a group event whose delegation ended unapproved ends with it. results: so does a wait for the delegation.
    delegationEnded: [multisig, results],
    // The pruner: a staged message sets its next expiry.
    kramStaged: [runtime.kramWork],
    // The streams serving the topic send it on.
    mailStored: [runtime.mailboxDirector.mail],
    // Each kind below is the end or progress of one operation, which only waits depend on.
    oobiEnded: [results],
    telPublished: [results],
    mailTaken: [results],
    issuance: [results],
    groupIpex: [results],
    presentation: [results],
    unblinding: [results],
    groupEvent: [results],
    kelPublication: [results],
  };
}

/** The store objects whose committed facts this runtime routes. */
function factPorts(runtime: AgentRuntime): FactPort[] {
  const ports = [runtime.hby.db.facts, runtime.hby.mgr.facts];
  if (runtime.vdr) ports.push(runtime.vdr.reger.facts);
  const registry = runtime.protocol.registry;
  if (registry) ports.push(registry.store.baser.facts);
  if (runtime.mailboxer) ports.push(runtime.mailboxer.facts);
  return ports;
}

/** The inputs of the workers that act on stored rows, which need one look when the runtime starts. */
function startedInputs(runtime: AgentRuntime): Deck<WorkPacket>[] {
  const inputs = [
    runtime.protocol.work,
    runtime.oobiery.work,
    runtime.authenticator.work,
    runtime.delegating.work,
    runtime.counselor.work,
    runtime.kramWork,
  ];
  if (runtime.vdr) inputs.push(runtime.vdr.publication.work);
  return inputs;
}

/** How the workers of one runtime run. */
export interface RuntimeWorkerOptions {
  /** Signs queries and responses that name no local habitat; without one the sole local habitat does. */
  hab?: Hab;
  /** Whether to fetch this runtime's mail; true when absent. A provider mailbox store never enables it. */
  pollMailbox?: boolean;
}

/**
 * Start the independently progressing runtime workers and suspend until halted.
 * Compose query delivery, Poster delivery, the responder,
 * ProtocolProcessor escrows, OOBI/authentication, optional notice/mailbox workers,
 * delegation, ordinary query sending and the result watcher. The finalizer halts children in reverse
 * order; store ownership remains with the composition scope.
 *
 * Each store worker sleeps on its own input Deck. Committed changes reach it as packets through the fact router, and
 * `started`, sent here, gives it one look at rows already stored; see `doing.ts`. A habitat whose signer is not held
 * is skipped by what it would sign, and `Manager.hold` sends the packet that lets it act.
 *
 * One `runAgentRuntime` at a time per store: the fact ports take one reader.
 *
 * @param runtime Borrowed composed runtime; caller owns its worker and store lifetime.
 * @param options Which habitat signs, and whether to poll mailboxes.
 */
export function* runAgentRuntime(
  runtime: AgentRuntime,
  options: RuntimeWorkerOptions = {},
): Operation<void> {
  runtime.querying.configure({ hab: options.hab });
  const kramer = runtime.protocol.kvy.kramer;
  const ports = factPorts(runtime);
  const facts = new Deck<Fact>();
  // Connected before any worker starts; what was committed before now is covered by `started`.
  connectFacts(ports, facts);
  // Registered before any worker is spawned, so a worker that fails at startup releases the ports too. It runs after
  // the workers have halted.
  yield* ensure(() => disconnectFacts(ports));
  for (const input of startedInputs(runtime)) input.append({ kind: "started" });
  const { vdr, signaler, operations } = runtime;
  const pollMailbox = options.pollMailbox ?? true;
  // Each worker is started where it stands in this list, and they are halted in the reverse order.
  const tasks: Task<unknown>[] = [];
  tasks.push(yield* spawn(() => factRouterDo(facts, factWiring(runtime))));
  tasks.push(yield* spawn(() => runtime.results.watchDo()));
  tasks.push(yield* spawn(() => runtime.querying.deliverDo()));
  tasks.push(yield* spawn(() => runtime.postman.deliverDo()));
  if (vdr) {
    const { hby, protocol, http, clock, witnessGvrsn } = runtime;
    tasks.push(
      yield* spawn(() => {
        const receiptor = new Receiptor(hby, protocol, http, clock, { gvrsn: witnessGvrsn });
        return telPublicationDo(hby, vdr.publication, receiptor, http, clock);
      }),
    );
  }
  tasks.push(yield* spawn(() => runtime.respondant.respondDo(options.hab ?? null)));
  tasks.push(yield* spawn(() => runtime.protocol.escrowDo(runtime.clock)));
  tasks.push(yield* spawn(() => runtime.oobiery.oobiDo()));
  tasks.push(yield* spawn(() => runtime.authenticator.authDo()));
  if (kramer) tasks.push(yield* spawn(() => kramPruneDo(kramer, runtime.kramWork, runtime.clock)));
  if (signaler) tasks.push(yield* spawn(() => signaler.signalDo(runtime.clock)));
  if (pollMailbox) {
    tasks.push(yield* spawn(() => runtime.mailboxPoller.pollDo((batch) => takeMail(runtime, batch))));
  }
  tasks.push(yield* spawn(() => runtime.delegating.delegateDo()));
  tasks.push(yield* spawn(() => runtime.counselor.counselDo(runtime.clock)));
  tasks.push(yield* spawn(() => kelPublisherDo(runtime.kelPublisher, runtime.clock)));
  if (operations) {
    const { rootReplicator, ownerWork: work, clock } = runtime;
    tasks.push(yield* spawn(() => operationOwnersDo({ operations, rootReplicator, work, clock })));
  }
  try {
    return yield* suspend();
  } finally {
    for (const task of tasks.reverse()) {
      yield* task.halt();
    }
  }
}
