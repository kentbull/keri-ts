/**
 * Delegation request handling and delegated-event approval workflow support.
 *
 * KERIpy correspondence:
 * - `DelegateRequestHandler` mirrors the notification-facing exchange handler
 *   in `keri.app.delegating`
 * - `Anchorer` mirrors the approval workflow role of KERIpy's `Anchorer`
 *
 * `keri-ts` difference:
 * - workflow progress is explicit turn-based escrow processing instead of a
 *   long-lived HIO doer
 * - proxy communication is a selected local habitat, not an implicit runtime
 *   side effect
 */
import { concatBytes, Diger, type SerderKERI } from "cesr-ts";
import { type Operation } from "npm:effection@^3.6.0";
import { Deck } from "../../core/deck.ts";
import { nextAfter } from "../../core/due.ts";
import { ValidationError } from "../../core/errors.ts";
import { DELEGATE_MAILBOX_TOPIC, REPLAY_MAILBOX_TOPIC } from "../../core/mailbox/mailbox-topics.ts";
import type { WorkPacket } from "../../core/packets.ts";
import { QUERY_ANSWER_LIMIT_MS, type QueryRequest } from "../../core/requests.ts";
import { Schemes } from "../../core/schemes.ts";
import type { Baser } from "../../db/basing.ts";
import { dgKey } from "../../db/core/keys.ts";
import { DELIVERY_WAIT_MS, OpenSends, type Poster } from "../delivery/forwarding.ts";
import { createExchangeMessage } from "../exchanges/exchange-messaging.ts";
import type { ExchangeAttachment, Exchanger, ExchangeRouteHandler } from "../exchanges/exchanging.ts";
import { isLocalGroupHab, localGroupMember } from "../multisig/group-members.ts";
import type { Notifier } from "../notifications/notifying.ts";
import type { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import { packetOrDue } from "../runtime/doing.ts";
import { humanWaitEnded, HumanWaits } from "../runtime/human-wait.ts";
import { PERSISTENT_RETRY_POLICY, RetryBackoff } from "../runtime/retry-backoff.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { type ChangeSink, waitOnClock } from "../runtime/workflow-contract.ts";
import { NO_RESPONSE } from "../transport/expected-response.ts";
import type { HttpClient } from "../transport/http-client.ts";
import { deliverWitnessMessage, type WitnessDelivery, type WitnessDeliveryOptions } from "../witness/receipt-client.ts";
import { eventPayloadMessage, eventReplayMessage, type Hab, type Habery } from "./habbing.ts";

export const DELEGATE_REQUEST_ROUTE = "/delegate/request";

/** Time between repeated delegator-witness anchor queries: the pacing eight one-second passes used to give. */
export const DELEGATION_ANCHOR_QUERY_RETRY_MS = 8_000;

/** Keep the delegation request row after the delegator could not take it; the next pass sends it again. */
function retainedForDelegator(pre: string, said: string, error: unknown): DelegationWorkflowResult {
  return {
    kind: "keep",
    pre,
    said,
    phase: "waitingWitnessReceipts",
    reason: `Delegation request is not delivered yet: ${error instanceof Error ? error.message : String(error)}`,
  };
}

/** Durable phase for one delegated event as it moves through approval. */
export type DelegationPhase =
  | "waitingWitnessReceipts"
  | "waitingDelegatorAnchor"
  | "waitingWitnessPublication";

/** One turn-level workflow outcome emitted by `Anchorer.processAllOnce()`. */
export type DelegationWorkflowResult =
  | {
    kind: "keep";
    phase: DelegationPhase;
    pre: string;
    said: string;
    reason: string;
  }
  | {
    kind: "advance";
    pre: string;
    said: string;
    from: DelegationPhase;
    to: DelegationPhase;
    reason: string;
  }
  | {
    kind: "complete";
    pre: string;
    said: string;
    phase: DelegationPhase;
    reason: string;
  }
  | {
    kind: "fail";
    pre: string;
    said: string;
    phase: DelegationPhase;
    reason: string;
  };

export interface DelegationWorkflowStatus {
  phase: DelegationPhase | null;
  proxyDependent: boolean;
  complete: boolean;
  /** The delegator did not approve in time and nobody is asked any more; `begin` asks again. */
  ended: boolean;
}

/** Internal escrow tuple with the durable key and required event fields split out. */
type DelegationEscrowContext = [
  keys: [string, string],
  serder: SerderKERI,
  pre: string,
  said: string,
  snh: string,
];

function eventKey(serder: SerderKERI): [string, string] {
  const pre = serder.pre;
  const snh = serder.snh;
  if (!pre || !snh) {
    throw new ValidationError("Delegated workflow entries require pre and sn.");
  }
  return [pre, snh];
}

function workflowPre(serder: SerderKERI): string {
  if (!serder.pre) {
    throw new ValidationError("Delegated workflow event is missing a prefix.");
  }
  return serder.pre;
}

/** Build the anchor seal shape a delegator must embed in its approving event. */
function eventAnchor(serder: SerderKERI): { i: string; s: string; d: string } {
  if (!serder.pre || !serder.snh || !serder.said) {
    throw new ValidationError(
      "Delegated approval anchor requires pre, sn, and said.",
    );
  }
  return { i: serder.pre, s: serder.snh, d: serder.said };
}

/** Resolve the local habitat that owns the delegated event being processed. */
function workflowHab(hby: Habery, serder: SerderKERI): Hab {
  const pre = serder.pre;
  if (!pre) {
    throw new ValidationError("Delegated workflow event is missing a prefix.");
  }
  const hab = hby.habs.get(pre) ?? null;
  if (!hab) {
    throw new ValidationError(
      `Missing local habitat for delegated workflow ${pre}.`,
    );
  }
  return hab;
}

function localHabByPre(hby: Habery, pre: string, context: string): Hab {
  const hab = hby.habs.get(pre) ?? null;
  if (!hab) {
    throw new ValidationError(`${context}: missing local habitat ${pre}.`);
  }
  return hab;
}

function workflowSaid(serder: SerderKERI): string {
  if (!serder.said) {
    throw new ValidationError("Delegated workflow event is missing a SAID.");
  }
  return serder.said;
}

function workflowId(serder: SerderKERI): string {
  const [pre, snh] = eventKey(serder);
  return `${pre}:${snh}`;
}

function firstSorted(values: readonly string[]): string | null {
  return [...values].sort()[0] ?? null;
}

function escrowContext(
  keys: [string, string],
  serder: SerderKERI,
): DelegationEscrowContext {
  const pre = serder.pre;
  const said = serder.said;
  const snh = serder.snh;
  if (!pre || !said || !snh) {
    throw new ValidationError(
      "Delegated workflow escrow entry requires pre, said, and sn.",
    );
  }
  return [keys, serder, pre, said, snh];
}

/** Persist the delegator event seal that authorizes one delegated event. */
export function pinAuthorizingSeal(
  hby: Habery,
  delegated: SerderKERI,
  delegating: SerderKERI,
): void {
  const pre = delegated.pre;
  const said = delegated.said;
  const sner = delegating.sner;
  const dig = delegating.said;
  if (!pre || !said || !sner || !dig) {
    throw new ValidationError(
      "Cannot pin delegated authorizing seal without complete event material.",
    );
  }
  const key = dgKey(pre, said);
  const stored = hby.db.aess.get(key);
  hby.db.aess.pin(key, [sner, new Diger({ qb64: dig })]);
  // The KEL publisher holds a delegated event until its seal is stored.
  if (stored?.[1].qb64 !== dig) hby.db.facts.send({ kind: "anchored", pre, said });
}

function completionDiger(serder: SerderKERI): Diger {
  const said = workflowSaid(serder);
  return new Diger({ qb64: said });
}

function witnessReceiptsComplete(hby: Habery, serder: SerderKERI): boolean {
  const pre = serder.pre;
  const said = serder.said;
  const kever = pre ? hby.db.getKever(pre) : null;
  if (!pre || !said || !kever) {
    return false;
  }
  return hby.db.wigs.get(dgKey(pre, said)).length >= kever.wits.length;
}

/** Resolve the delegator prefix from event material or accepted delegated state. */
function delegatedWorkflowDelpre(
  hby: Habery,
  serder: SerderKERI,
  hab?: Hab,
): string | null {
  if (serder.delpre) {
    return serder.delpre;
  }
  return (hab ?? workflowHab(hby, serder)).kever?.delpre ?? null;
}

/** Return the local delegator event that contains the delegated event seal. */
function approvingEvent(
  hby: Habery,
  serder: SerderKERI,
  hab?: Hab,
): SerderKERI | null {
  const delpre = delegatedWorkflowDelpre(hby, serder, hab);
  return delpre ? hby.db.fetchLastSealingEventByEventSeal(delpre, eventAnchor(serder)) : null;
}

function preferredWitnessQueryUrl(hab: Hab, witness: string): string | null {
  const urls = hab.fetchUrls(witness);
  return urls[Schemes.https] ?? urls[Schemes.http] ?? urls[Schemes.tcp] ?? null;
}

export function resolveDelegationCommunicationHab(
  hby: Habery,
  alias?: string,
): Hab | undefined {
  if (!alias) {
    return undefined;
  }
  const hab = hby.habByName(alias);
  if (!hab) {
    throw new ValidationError(`Delegation proxy alias ${alias} is invalid.`);
  }
  if (!hab.kever) {
    throw new ValidationError(
      `Delegation proxy ${alias} is missing accepted key state.`,
    );
  }
  return hab;
}

/** Install delegation-specific EXN handlers into one exchange router. */
export function loadDelegationHandlers(
  hby: Habery,
  exchanger: Exchanger,
  notifier: Notifier | null = null,
): void {
  exchanger.addHandler(new DelegateRequestHandler(hby, notifier));
}

/**
 * Peer-to-peer delegation request handler for `/delegate/request` exchange messages.
 *
 * KERIpy correspondence:
 * - this is the local analogue of `keri.app.delegating.DelegateRequestHandler`
 * - the Python handler exists to translate an incoming delegation request EXN
 *   into controller-facing notification data for the local delegator
 * - it does not approve the delegated event itself; approval still happens
 *   later when the local controller anchors the embedded event in its own KEL
 *
 * Local `keri-ts` adaptation:
 * - the handler accepts an EXN that carries `delpre` in the payload and the
 *   delegated event bytes in the `evt` embed
 * - if `delpre` does not belong to a local habitat, the message is ignored
 *   because there is no local delegator controller for the request
 * - on success, the handler only emits notifier state; durable delegation
 *   workflow progression remains the responsibility of `Anchorer` and the
 *   normal event-parsing/approval path
 */
export class DelegateRequestHandler implements ExchangeRouteHandler {
  static readonly resource = DELEGATE_REQUEST_ROUTE;
  readonly resource = DelegateRequestHandler.resource;
  readonly hby: Habery;
  readonly notifier: Notifier | null;

  constructor(
    hby: Habery,
    notifier: Notifier | null = null,
  ) {
    this.hby = hby;
    this.notifier = notifier;
  }

  verify(args: {
    serder: SerderKERI;
    attachments: ExchangeAttachment[];
  }): boolean {
    const payload = args.serder.ked?.a as Record<string, unknown> | undefined;
    const embeds = args.serder.ked?.e as Record<string, unknown> | undefined;
    return typeof payload?.["delpre"] === "string"
      && typeof embeds?.["evt"] === "object"
      && embeds?.["evt"] !== null;
  }

  /** Store a signed controller notification when this request targets a local delegator. */
  handle(args: {
    serder: SerderKERI;
    attachments: ExchangeAttachment[];
  }): void {
    if (!this.notifier) {
      return;
    }

    const src = args.serder.pre;
    const payload = args.serder.ked?.a as Record<string, unknown> | undefined;
    const embeds = args.serder.ked?.e as Record<string, unknown> | undefined;
    const delpre = typeof payload?.["delpre"] === "string" ? payload.delpre : null;
    const evt = embeds?.["evt"];
    if (!src || !delpre || !evt || !this.hby.habs.has(delpre)) {
      return;
    }

    const attrs: Record<string, unknown> = {
      src,
      r: DELEGATE_REQUEST_ROUTE,
      delpre,
      ked: evt,
    };
    if (Array.isArray(payload?.["aids"])) {
      attrs["aids"] = payload.aids;
    }
    this.notifier.add(attrs);
  }
}

/** What delegator-anchor discovery needs; the Anchorer and the group Counselor share it. */
export interface AnchorQueryDeps {
  readonly hby: Habery;
  /** Query producer port; composition owns the consuming coordinator. */
  readonly querying: { enqueue(request: QueryRequest): void };
  /** When each `<pre>:<snh>` was last queried; owned by the caller, one map per owner. */
  readonly queriedAt: Map<string, number>;
  /** Clock those times are read from. */
  readonly clock: Pick<RuntimeClock, "now">;
}

/** Enqueue one anchor query to the delegator's first sorted witness, when its endpoint is known. */
function enqueueAnchorQuery(
  deps: AnchorQueryDeps,
  serder: SerderKERI,
  delpre: string,
  witness: string,
  communicationHab: Hab,
): void {
  deps.querying.enqueue({
    pre: delpre,
    route: "logs",
    q: { fn: "0", s: "0", a: eventAnchor(serder) },
    signer: communicationHab.pre,
    wits: [witness],
    answerWithinMs: QUERY_ANSWER_LIMIT_MS,
  });
}

/**
 * Publish the initial delegator-witness anchor query and record when, so the first retry waits
 * {@link DELEGATION_ANCHOR_QUERY_RETRY_MS} instead of querying again.
 */
export function queueDelegatorWitnessQuery(
  deps: AnchorQueryDeps,
  serder: SerderKERI,
  communicationHab: Hab,
): void {
  const id = workflowId(serder);
  const delpre = delegatedWorkflowDelpre(deps.hby, serder);
  if (!delpre) {
    throw new ValidationError(
      `Delegation workflow ${id} is missing a delegator prefix.`,
    );
  }
  const delegator = deps.hby.db.getKever(delpre);
  if (!delegator) {
    return;
  }

  const witness = firstSorted(delegator.wits);
  if (!witness || !preferredWitnessQueryUrl(communicationHab, witness)) {
    return;
  }

  enqueueAnchorQuery(deps, serder, delpre, witness, communicationHab);
  deps.queriedAt.set(id, deps.clock.now());
}

/** Retry bounded delegator-witness queries while waiting for the anchor; returns why the wait continues. */
export function retryDelegatorWitnessQuery(
  deps: AnchorQueryDeps,
  serder: SerderKERI,
  communicationHab: Hab,
): string {
  const id = workflowId(serder);
  const delpre = delegatedWorkflowDelpre(deps.hby, serder);
  if (!delpre) {
    throw new ValidationError(
      `Delegation workflow ${id} is missing a delegator prefix.`,
    );
  }
  const delegator = deps.hby.db.getKever(delpre);
  if (!delegator) {
    return "Delegator anchor has not been learned locally yet and the delegator KEL is not known locally.";
  }

  const witness = firstSorted(delegator.wits);
  if (!witness) {
    return "Delegator anchor has not been learned locally yet and no delegator witness is known locally.";
  }
  if (!preferredWitnessQueryUrl(communicationHab, witness)) {
    return `Delegator anchor has not been learned locally yet and witness ${witness} has no HTTP endpoint known locally.`;
  }

  const queried = deps.queriedAt.get(id);
  if (queried !== undefined) {
    const remaining = queried + DELEGATION_ANCHOR_QUERY_RETRY_MS - deps.clock.now();
    if (remaining > 0) {
      return `Delegator anchor has not been learned locally yet; next delegator witness query retry in ${remaining} ms.`;
    }
  }

  enqueueAnchorQuery(deps, serder, delpre, witness, communicationHab);
  deps.queriedAt.set(id, deps.clock.now());
  return `Delegator anchor has not been learned locally yet; queried delegator witness ${witness}.`;
}

/** What {@link OpenSends} knows one message of a workflow by. */
function sendKey(serder: SerderKERI, step: SendStep): string {
  return `${workflowId(serder)}:${step}`;
}

/** The messages a delegation workflow gives to the Poster: the request, the event it asks for, the approved event. */
type SendStep = "request" | "event" | "replay";

const SEND_STEPS: readonly SendStep[] = ["request", "event", "replay"];

/** Choices of {@link Anchorer.begin}. */
export interface BeginDelegationOptions {
  /** Local proxy that signs the delegation traffic, pinned for this process. */
  communicationHab?: Hab;
  /** The workflow goes on with the time it already has, as when the Counselor resumes one after a restart. */
  resumes?: boolean;
}

/** Packets after which a failed send is worth trying before its retry time. */
const SEND_WAKING_PACKETS: ReadonlySet<WorkPacket["kind"]> = new Set(["signerHeld", "location"] as const);

/**
 * Delegation workflow coordinator for delegated inception and rotation events.
 *
 * KERIpy correspondence:
 * - this class ports the protocol role of `keri.app.delegating.Anchorer`
 * - the Python `Anchorer` is a `DoDoer` that drives three escrow phases:
 *   waiting for delegate witness receipts, waiting for the delegator's anchor,
 *   and, when needed, waiting for post-approval witness publication
 * - it is the component that turns "delegated event exists locally" into
 *   "delegated event has been presented to the delegator, approved, and
 *   finalized for local completion"
 *
 * Local `keri-ts` adaptation:
 * - this class is not a long-lived DoDoer; it is a deterministic workflow
 *   component run by the shared `AgentRuntime` turn
 * - protocol state still lives in the same durable escrow families used by the
 *   rest of the runtime:
 *   - `dpwe.` for waiting on delegate witness receipts
 *   - `dune.` for waiting on the delegator's authorizing anchor
 *   - `dpub.` for waiting on witness republication after approval
 *   - `cdel.` for completed delegation workflows
 * - outbound correspondence is delegated to `Poster`
 * - delegation-specific anchor discovery stays explicit here and uses
 *   a concrete query producer port; composition owns its consuming worker
 * - witness republication sends the resolved delegator chain directly to the
 *   delegate's witnesses so the flow stays readable against KERIpy
 *
 * Maintainer mental model:
 * - `Anchorer` owns workflow progression, not generic delivery and not
 *   low-level event parsing
 * - each call to `processAllOnce()` advances the durable escrows at most one
 *   phase per workflow based on currently known local state
 * - approval becomes authoritative only when the delegator's sealing event is
 *   learned locally and pinned into `aess.`
 */
export class Anchorer {
  /** This worker's input. */
  readonly work = new Deck<WorkPacket>();

  /** Borrowed identities and durable delegation escrow stores. */
  readonly hby: Habery;
  /** Queued delivery owner; phase transitions wait for the matching successful outcome. */
  readonly postman: Poster;
  /** Query producer port; composition owns the consuming coordinator and its lifetime. */
  readonly querying: { enqueue(request: QueryRequest): void };
  /** Borrowed HTTP and clock services for witness publication. */
  readonly http: HttpClient;
  /** Borrowed clock for this owner's actual network deadlines. */
  readonly clock: RuntimeClock;
  /** Borrowed processor of what TCP witnesses answer; null reads and discards it. */
  readonly protocol: ProtocolProcessor | null;
  /** Process-local proxy selection per delegated event; cleared when the workflow ends. */
  readonly communicationHabPins = new Map<string, string>();
  /** When each workflow's anchor was last queried; independent of Poster delivery retry. */
  readonly anchorQueriedAt = new Map<string, number>();
  /** Workflows whose request or publication could not be sent, and when each is tried again. */
  private readonly sendRetries = new Map<string, RetryBackoff>();
  /** The messages given to the Poster whose outcome is not known yet. */
  private readonly sends: OpenSends;
  /** The steps the delegator already took, so a retry sends only what failed. */
  private readonly delivered = new Set<string>();
  /** When workflows began, and when they are over. */
  private readonly waits: HumanWaits;
  /** Shared anchor-discovery inputs over this owner's collaborators and retry bookkeeping. */
  private readonly anchorQuery: AnchorQueryDeps;

  /**
   * Bind delivery/query/protocol collaborators from the same accepted-state domain; acquire no stores.
   *
   * @param hby Borrowed local identities and accepted-state stores.
   * @param postman Borrowed Poster; its delivery worker must run while this operation awaits outcomes.
   * @param querying Borrowed query-admission owner for anchor discovery.
   * @param protocol Same-database reply processor, or null when receive support is absent.
   * @param http Borrowed HTTP implementation selected by composition.
   * @param clock Borrowed clock with epoch-millisecond now and millisecond timer delays.
   * @param changes Optional sink told `{kind:"delegation", id:"<pre>:<sn>"}` when a workflow ends unapproved.
   */
  constructor(
    hby: Habery,
    postman: Poster,
    querying: Anchorer["querying"],
    protocol: ProtocolProcessor | null,
    http: HttpClient,
    clock: RuntimeClock,
    private readonly changes?: ChangeSink,
  ) {
    if (protocol && protocol.kvy.db !== hby.db) {
      throw new RangeError("Anchorer protocol processor must use the same database");
    }
    this.hby = hby;
    this.protocol = protocol;
    this.postman = postman;
    this.sends = new OpenSends(postman);
    this.waits = new HumanWaits(hby.db, clock);
    this.querying = querying;
    this.anchorQuery = { hby, querying, queriedAt: this.anchorQueriedAt, clock };
    this.http = http;
    this.clock = clock;
  }

  /** Workflow ids (`pre:snh`) of `pre`'s delegated events still in the `dpwe.`, `dune.` or `dpub.` phase. */
  pendingOf(pre: string): string[] {
    const ids = new Set<string>();
    const { dpwe, dune, dpub } = this.hby.db;
    for (const phase of [dpwe, dune, dpub]) {
      for (const [, serder] of phase.getTopItemIter([pre], { topive: true })) ids.add(workflowId(serder));
    }
    return [...ids];
  }

  /** Workflow ids whose pinned communication habitat (the proxy that sends the request) is `pre`. */
  proxiedBy(pre: string): string[] {
    return [...this.communicationHabPins].filter(([, pinned]) => pinned === pre).map(([id]) => id);
  }

  /**
   * Start one delegated event in witness-receipt escrow and replace any previous local proxy pin. The workflow
   * waits for people as {@link HumanWaits} says; beginning it again starts that time again unless it resumes.
   *
   * @param serder Delegated event whose witness/approval workflow is started or reset.
   */
  begin(serder: SerderKERI, options: BeginDelegationOptions = {}): void {
    const key = eventKey(serder);
    const id = workflowId(serder);
    // Reset durable phase membership before pinning this process's communication signer.
    this.hby.db.dpwe.pin(key, serder);
    this.hby.db.dune.rem(key);
    this.hby.db.dpub.rem(key);
    this.anchorQueriedAt.delete(id);
    this.sendRetries.delete(id);
    this.forgetSends(id);
    if (!options.resumes) this.waits.begin(workflowPre(serder), workflowSaid(serder));
    if (options.communicationHab) {
      this.communicationHabPins.set(id, options.communicationHab.pre);
    } else {
      this.communicationHabPins.delete(id);
    }
    this.work.append({ kind: "begun" });
  }

  /** Begin workflow processing from the currently accepted event for an AID. */
  beginLatest(
    pre: string,
    sn?: number,
    options: { communicationHab?: Hab } = {},
  ): SerderKERI {
    const kever = this.hby.db.getKever(pre);
    if (!kever) {
      throw new ValidationError(`No accepted key state for ${pre}.`);
    }
    const targetSn = sn ?? kever.sn;
    const said = this.hby.db.kels.getLast(pre, targetSn);
    if (!said) {
      throw new ValidationError(
        `Missing accepted event at ${pre}:${targetSn.toString(16)}.`,
      );
    }
    const serder = this.hby.db.getEvtSerder(pre, said);
    if (!serder) {
      throw new ValidationError(
        `Missing event body for delegated workflow ${pre}:${said}.`,
      );
    }
    this.begin(serder, options);
    return serder;
  }

  /** Return the current durable workflow phase without mutating escrow state. */
  workflowStatus(
    pre: string,
    snh: string,
  ): DelegationWorkflowStatus {
    const key: [string, string] = [pre, snh];
    const serder = this.hby.db.dpwe.get(key)
      ?? this.hby.db.dune.get(key)
      ?? this.hby.db.dpub.get(key)
      ?? null;
    const completed = this.complete(pre, snh);
    if (!serder) {
      const said = completed ? null : this.hby.db.kels.getLast(pre, parseInt(snh, 16));
      const ended = said !== null && humanWaitEnded(this.hby.db, pre, said);
      return { phase: null, proxyDependent: false, complete: completed, ended };
    }

    const phase = this.hby.db.dpwe.get(key)
      ? "waitingWitnessReceipts"
      : this.hby.db.dune.get(key)
      ? "waitingDelegatorAnchor"
      : this.hby.db.dpub.get(key)
      ? "waitingWitnessPublication"
      : null;
    const pinned = this.communicationHabPins.get(workflowId(serder));
    return {
      phase,
      proxyDependent: typeof pinned === "string" && pinned.length > 0,
      complete: completed,
      ended: false,
    };
  }

  /** Return true after the delegated event has been durably completed. */
  complete(pre: string, sn: number | string): boolean {
    const snNum = typeof sn === "number" ? sn : parseInt(sn, 16);
    if (!Number.isInteger(snNum) || snNum < 0) {
      return false;
    }
    const said = this.hby.db.kels.getLast(pre, snNum);
    if (!said) {
      return false;
    }
    for (const entry of this.hby.db.cdel.getTopItemIter(pre)) {
      const diger = entry[entry.length - 1] as Diger;
      if (diger.qb64 === said) {
        return true;
      }
    }
    return false;
  }

  /**
   * Advance delegation workflows whenever something they wait on is committed, until halted. Its only timers are a
   * failed send, an anchor query and the end of a workflow coming due. The outcome of a message that is still queued
   * wakes it too.
   *
   * @param tockMs At most one pass per this many milliseconds.
   */
  *delegateDo(tockMs: number): Operation<never> {
    let dueAt: number | null = null;
    while (true) {
      yield* packetOrDue(this.clock, [this.work, ...this.sends.overdue()], dueAt);
      this.takePackets();
      const startedAt = this.clock.now();
      yield* this.processAllOnce();
      dueAt = nextAfter(startedAt, this.dueTimes());
      yield* waitOnClock(this.clock, tockMs);
    }
  }

  /** Empty the input. A signer or a way to reach the delegator lets a failed send be tried at once. */
  private takePackets(): void {
    for (let packet = this.work.pull(); packet !== undefined; packet = this.work.pull()) {
      if (SEND_WAKING_PACKETS.has(packet.kind)) this.sendRetries.clear();
    }
  }

  /** When failed sends, anchor queries and the ends of workflows come due. */
  private dueTimes(): number[] {
    const times = [...this.sendRetries.values()].map((retry) => retry.next);
    for (const queried of this.anchorQueriedAt.values()) times.push(queried + DELEGATION_ANCHOR_QUERY_RETRY_MS);
    const { dpwe, dune } = this.hby.db;
    for (const table of [dpwe, dune]) {
      for (const [, serder] of table.getTopItemIter()) {
        times.push(this.waits.dueAt(workflowPre(serder), workflowSaid(serder)));
      }
    }
    return times;
  }

  /** Finish one workflow durably and tell group counseling, which waits on it. */
  private sendDelegated(pre: string, serder: SerderKERI): void {
    this.hby.db.cdel.appendOn(pre, completionDiger(serder));
    this.hby.db.facts.send({ kind: "delegated", pre, said: workflowSaid(serder) });
    this.clearWorkflowPins(serder);
    this.waits.finish(pre, workflowSaid(serder));
    this.changes?.push({ kind: "delegation", id: `${pre}:${serder.sn}` });
  }

  /** Whether a send that failed for this workflow must still wait. */
  private sendWaits(id: string): boolean {
    const retry = this.sendRetries.get(id);
    return retry !== undefined && !retry.due(this.clock.now());
  }

  /** Delay this workflow's next send. */
  private sendFailed(id: string, error: unknown): void {
    const retry = this.sendRetries.get(id) ?? new RetryBackoff(PERSISTENT_RETRY_POLICY);
    retry.failed(this.clock.now(), error);
    this.sendRetries.set(id, retry);
  }

  /**
   * End a workflow whose row is still in `table` when it is over ({@link HumanWaits}). The pass tried the workflow
   * first, so an approval that is stored by then completes it. The accepted event stays; `begin` asks again.
   *
   * An approved workflow never ends here: what remains is to give the approval to witnesses, which is retried.
   *
   * @returns The pass's own result, or the failure when the workflow ended here.
   */
  private endWhenOver(
    table: Baser["dune"],
    [keys, serder, pre, said]: DelegationEscrowContext,
    result: DelegationWorkflowResult,
  ): DelegationWorkflowResult {
    if (!table.get(keys) || this.isApproved(serder)) return result;
    if (!this.waits.isOver(pre, said, this.canAsk(serder))) return result;
    const phase = table === this.hby.db.dpwe ? "waitingWitnessReceipts" : "waitingDelegatorAnchor";
    table.rem(keys);
    this.clearWorkflowPins(serder);
    this.waits.end(said);
    const reason = "The delegated event was not approved in time.";
    console.error("Delegation workflow ended", { pre, sn: serder.snh, said, phase }, reason);
    this.hby.db.facts.send({ kind: "delegationEnded", pre, said });
    this.changes?.push({ kind: "delegation", id: `${pre}:${serder.sn}` });
    return { kind: "fail", pre, said, phase, reason };
  }

  /** Whether the delegator's approving event is held. */
  private isApproved(serder: SerderKERI): boolean {
    return approvingEvent(this.hby, serder, this.hby.habs.get(workflowPre(serder))) !== null;
  }

  /**
   * Whether this process can put the question: it knows who sends it, and that habitat's signer is held. A delegated
   * inception found after a restart has no sender until a host begins it again with a proxy.
   */
  private canAsk(serder: SerderKERI): boolean {
    const hab = this.hby.habs.get(workflowPre(serder));
    const proxy = this.communicationHabPins.get(workflowId(serder));
    if (proxy) return this.hby.habs.get(proxy)?.canSign() ?? false;
    return (serder.sn ?? 0) > 0 && (hab?.canSign() ?? false);
  }

  /** Advance delegation escrows using the protocol receiver selected at construction. */
  *processAllOnce(): Operation<DelegationWorkflowResult[]> {
    // A pass advances the existing phases in dependency order, using finite escrow snapshots.
    const results: DelegationWorkflowResult[] = [];
    for (
      const [keys, serder] of [...this.hby.db.dpwe.getTopItemIter()] as Array<
        [[string, string], SerderKERI]
      >
    ) {
      const context = escrowContext(keys, serder);
      results.push(this.endWhenOver(this.hby.db.dpwe, context, yield* this.processPartialWitnessEscrow(context)));
    }
    for (
      const [keys, serder] of [...this.hby.db.dune.getTopItemIter()] as Array<
        [[string, string], SerderKERI]
      >
    ) {
      const context = escrowContext(keys, serder);
      results.push(this.endWhenOver(this.hby.db.dune, context, yield* this.processUnanchoredEscrow(context)));
    }
    for (
      const [keys, serder] of [...this.hby.db.dpub.getTopItemIter()] as Array<
        [[string, string], SerderKERI]
      >
    ) {
      results.push(
        yield* this.processWitnessPublication(escrowContext(keys, serder)),
      );
    }
    return results;
  }

  /**
   * Require delegate receipts, deliver the approval request/event, then move to anchor discovery. Failed delivery leaves this phase retained.
   *
   * @param context Escrow key, event, prefix and SAID resolved from durable workflow state.
   * @returns Current delegation phase result; failed transmission does not advance to anchor discovery.
   */
  private *processPartialWitnessEscrow(
    context: DelegationEscrowContext,
  ): Operation<DelegationWorkflowResult> {
    const [keys, serder, pre, said] = context;

    let hab: Hab;
    try {
      hab = workflowHab(this.hby, serder);
    } catch (error) {
      this.hby.db.dpwe.rem(keys);
      this.clearWorkflowPins(serder);
      this.waits.finish(pre, said);
      return {
        kind: "fail",
        pre,
        said,
        phase: "waitingWitnessReceipts",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    const delpre = delegatedWorkflowDelpre(this.hby, serder, hab);
    if (!delpre) {
      this.hby.db.dpwe.rem(keys);
      this.clearWorkflowPins(serder);
      this.waits.finish(pre, said);
      return {
        kind: "fail",
        pre,
        said,
        phase: "waitingWitnessReceipts",
        reason: "Delegated workflow event does not carry a delegator prefix.",
      };
    }

    let communicationHab: Hab;
    try {
      communicationHab = this.communicationHab(serder, hab);
    } catch (error) {
      return {
        kind: "fail",
        pre,
        said,
        phase: "waitingWitnessReceipts",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    if (
      hab.kever && hab.kever.wits.length > 0
      && !witnessReceiptsComplete(this.hby, serder)
    ) {
      return {
        kind: "keep",
        pre,
        said,
        phase: "waitingWitnessReceipts",
        reason: "Delegate witness receipts are not converged yet.",
      };
    }

    // The request is signed by the communication habitat; one that cannot sign yet keeps the row for a later pass.
    if (!communicationHab.canSign()) {
      return {
        kind: "keep",
        pre,
        said,
        phase: "waitingWitnessReceipts",
        reason: `Communication habitat ${communicationHab.pre} cannot sign yet; its signer is not held.`,
      };
    }

    // The delegator already approved, as an interrupted workflow that begins again finds: there is nothing to ask.
    if (this.isApproved(serder)) {
      this.hby.db.dpwe.rem(keys);
      this.hby.db.dune.pin(keys, serder);
      return {
        kind: "advance",
        pre,
        said,
        from: "waitingWitnessReceipts",
        to: "waitingDelegatorAnchor",
        reason: "The delegator's approving event is already held.",
      };
    }

    if (this.sendWaits(workflowId(serder))) {
      return {
        kind: "keep",
        pre,
        said,
        phase: "waitingWitnessReceipts",
        reason: "Delegation request is not delivered yet; waiting to send it again.",
      };
    }

    // Do not ask the delegator to approve until the delegate's own witnesses
    // have receipted the event. That preserves the KERIpy approval ordering
    // and avoids anchoring an event the delegate cannot yet complete.
    if (this.needsSending(serder, "request")) this.sendRequest(serder, communicationHab, delpre);
    // Admission alone cannot release the next send or the delegation phase transition.
    const requested = yield* this.stepFailure(serder, "request");
    if (requested !== null) return retainedForDelegator(pre, said, requested);

    if (this.needsSending(serder, "event")) this.sendEvent(serder, communicationHab, delpre);
    const replayed = yield* this.stepFailure(serder, "event");
    if (replayed !== null) return retainedForDelegator(pre, said, replayed);
    this.sendRetries.delete(workflowId(serder));
    // KERIpy issues the first delegator-witness anchor query in the same
    // publish phase that forwards the delegation request and raw event bytes.
    // Keep that ordering here so delegate-side approval discovery does not
    // depend on a later escrow pass happening "soon enough" by accident.
    queueDelegatorWitnessQuery(this.anchorQuery, serder, communicationHab);
    this.hby.db.dpwe.rem(keys);
    this.hby.db.dune.pin(keys, serder);
    return {
      kind: "advance",
      pre,
      said,
      from: "waitingWitnessReceipts",
      to: "waitingDelegatorAnchor",
      reason: `Forwarded delegated event ${said} to delegator ${delpre} through ${communicationHab.pre}.`,
    };
  }

  /** Ask the delegator to approve `serder`. */
  private sendRequest(serder: SerderKERI, communicationHab: Hab, delpre: string): void {
    const { serder: request, msg } = createExchangeMessage(communicationHab, {
      dest: delpre,
      exchangeRecipient: null,
      route: DELEGATE_REQUEST_ROUTE,
      payload: {
        delpre,
      },
      embeds: { evt: eventPayloadMessage(this.hby, serder) },
    });
    this.postman.sendExchange({
      src: communicationHab.pre,
      dest: delpre,
      topic: DELEGATE_MAILBOX_TOPIC,
      sender: communicationHab.pre,
      genus: request.gvrsn ?? request.pvrsn,
      msgs: [msg],
    }, this.sends.begin(sendKey(serder, "request")));
  }

  /** Send the delegator the event it is asked to approve. */
  private sendEvent(serder: SerderKERI, communicationHab: Hab, delpre: string): void {
    this.postman.send({
      src: communicationHab.pre,
      dest: delpre,
      msg: eventPayloadMessage(this.hby, serder),
      topic: DELEGATE_MAILBOX_TOPIC,
    }, this.sends.begin(sendKey(serder, "event")));
  }

  /** Whether the message of this step was neither delivered nor is on its way. */
  private needsSending(serder: SerderKERI, step: SendStep): boolean {
    const key = sendKey(serder, step);
    return !this.delivered.has(key) && !this.sends.has(key);
  }

  /**
   * Why this step's message is not delivered, or null when it is.
   *
   * A message that is still queued after the wait stays the one message of its step: only a failed one is sent again,
   * after the retry delay. A second request would be a different exchange, which the delegator cannot recognize.
   */
  private *stepFailure(serder: SerderKERI, step: SendStep): Operation<unknown | null> {
    const key = sendKey(serder, step);
    if (this.delivered.has(key)) return null;
    const outcome = yield* this.sends.outcome(key, DELIVERY_WAIT_MS);
    if (outcome.kin === "sent") {
      this.delivered.add(key);
      return null;
    }
    if (outcome.kin === "failed") this.sendFailed(workflowId(serder), outcome.error);
    return outcome.error;
  }

  /** Forget what a workflow sent. */
  private forgetSends(id: string): void {
    for (const step of SEND_STEPS) {
      this.sends.forget(`${id}:${step}`);
      this.delivered.delete(`${id}:${step}`);
    }
  }

  /** Wait for locally accepted delegator evidence; pin its seal before completing or publishing to witnesses. */
  private *processUnanchoredEscrow(
    context: DelegationEscrowContext,
  ): Operation<DelegationWorkflowResult> {
    const [keys, serder, pre, said] = context;

    let hab: Hab;
    try {
      hab = workflowHab(this.hby, serder);
    } catch (error) {
      return {
        kind: "fail",
        pre,
        said,
        phase: "waitingDelegatorAnchor",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    const delegating = approvingEvent(this.hby, serder, hab);
    if (!delegating) {
      let communicationHab: Hab;
      try {
        communicationHab = this.communicationHab(serder, hab);
      } catch (error) {
        return {
          kind: "fail",
          pre,
          said,
          phase: "waitingDelegatorAnchor",
          reason: error instanceof Error ? error.message : String(error),
        };
      }
      return {
        kind: "keep",
        pre,
        said,
        phase: "waitingDelegatorAnchor",
        reason: retryDelegatorWitnessQuery(this.anchorQuery, serder, communicationHab),
      };
    }

    // The approving event is authoritative only after the delegator's sealing
    // event is learned locally; pinning `aess.` is what lets delegated unescrow
    // and later reopen paths prove the authorization.
    pinAuthorizingSeal(this.hby, serder, delegating);

    if ((hab.kever?.wits.length ?? 0) === 0) {
      this.hby.db.dune.rem(keys);
      this.sendDelegated(pre, serder);
      return {
        kind: "complete",
        pre,
        said,
        phase: "waitingDelegatorAnchor",
        reason: "Delegator approval is anchored and no witness republication is required.",
      };
    }

    // A delegator or witness that cannot take the publication keeps this row until the send is due again.
    if (this.sendWaits(workflowId(serder))) {
      return {
        kind: "keep",
        pre,
        said,
        phase: "waitingDelegatorAnchor",
        reason: "Delegation publication is not delivered yet; waiting to send it again.",
      };
    }
    const published = yield* this.publishDelegator(serder);
    if (published.kind === "unreachable") {
      const isQueued = this.sends.has(sendKey(serder, "replay"));
      if (!isQueued) this.sendFailed(workflowId(serder), published.error);
      return {
        kind: "keep",
        pre,
        said,
        phase: "waitingDelegatorAnchor",
        reason: `Delegation publication is not delivered yet: ${published.error.message}`,
      };
    }
    this.hby.db.dune.rem(keys);
    this.hby.db.dpub.pin(keys, serder);
    return {
      kind: "advance",
      pre,
      said,
      from: "waitingDelegatorAnchor",
      to: "waitingWitnessPublication",
      reason: "Delegator approval is anchored; published the delegation chain to delegate witnesses.",
    };
  }

  /** Record durable completion only after the preceding publication operation has succeeded. */
  private *processWitnessPublication(
    context: DelegationEscrowContext,
  ): Operation<DelegationWorkflowResult> {
    const [keys, serder, pre, said] = context;

    this.hby.db.dpub.rem(keys);
    this.sendDelegated(pre, serder);
    return {
      kind: "complete",
      pre,
      said,
      phase: "waitingWitnessPublication",
      reason: "Witness publication completed after delegator approval.",
    };
  }

  /** Use the pinned proxy for inception or the existing delegate for rotation; never guess an inception signer. */
  private communicationHab(
    serder: SerderKERI,
    hab = workflowHab(this.hby, serder),
  ): Hab {
    const pinned = this.communicationHabPins.get(workflowId(serder));
    if (pinned) {
      return localHabByPre(
        this.hby,
        pinned,
        `Delegation workflow ${workflowId(serder)}`,
      );
    }
    if ((serder.sn ?? 0) > 0) {
      return hab;
    }
    throw new ValidationError(
      `Delegated inception for ${hab.pre} requires --proxy <alias> to send delegation requests.`,
    );
  }

  /** Retire only this event's process-local signer and query bookkeeping. */
  private clearWorkflowPins(serder: SerderKERI): void {
    const id = workflowId(serder);
    this.communicationHabPins.delete(id);
    this.anchorQueriedAt.delete(id);
    this.sendRetries.delete(id);
    this.forgetSends(id);
  }

  /** Choose the pinned proxy, the local group member or the delegate itself for publication. */
  private publicationTransportHab(serder: SerderKERI, hab: Hab): Hab {
    const pinned = this.communicationHabPins.get(workflowId(serder));
    if (pinned) {
      return localHabByPre(
        this.hby,
        pinned,
        `Delegation workflow ${workflowId(serder)}`,
      );
    }
    // The event is approved, so its own identifier can send; a proxy was only needed to ask for the approval.
    return isLocalGroupHab(this.hby, hab) ? localGroupMember(this.hby, hab.pre!) : hab;
  }

  /**
   * Send the delegation chain before the approving event, awaiting actual Poster or witness transmission outcomes.
   *
   * @param serder Accepted delegator event to publish after its required delegation chain.
   * @returns `unreachable` with the first remote failure (a witness or the delegator that is down, refuses or
   * has no usable endpoint); nothing past it is attempted. Local faults still throw.
   */
  private *publishDelegator(serder: SerderKERI): Operation<WitnessDelivery> {
    const pre = workflowPre(serder);
    const hab = localHabByPre(this.hby, pre, "Delegation witness publication");
    const transportHab = this.publicationTransportHab(serder, hab);
    const kever = hab.kever;
    if (!kever) {
      throw new ValidationError(
        `Delegation witness publication: missing accepted key state for ${pre}.`,
      );
    }

    // Publish the delegator chain first, then replay the approving event. This
    // matches the witness-visible material KERIpy sends for delegated approval.
    // A replay that was sent already means that the chain was.
    const approvedEvent = eventReplayMessage(this.hby, kever.serder);
    // These events have their receipts already, so no witness owes one for them.
    const options: WitnessDeliveryOptions = {
      http: this.http,
      clock: this.clock,
      protocol: this.protocol,
      expects: NO_RESPONSE,
    };
    if (!kever.delpre || this.needsSending(serder, "replay")) {
      const chain = concatBytes(...this.hby.db.cloneDelegation(kever));
      for (const witness of kever.wits) {
        const delivery = yield* deliverWitnessMessage(transportHab, witness, chain, options);
        if (delivery.kind === "unreachable") return delivery;
      }
      if (kever.delpre) {
        this.postman.send({
          src: transportHab.pre,
          dest: kever.delpre,
          topic: REPLAY_MAILBOX_TOPIC,
          msg: approvedEvent,
        }, this.sends.begin(sendKey(serder, "replay")));
      }
    }
    if (kever.delpre) {
      const key = sendKey(serder, "replay");
      const outcome = this.delivered.has(key) ? null : yield* this.sends.outcome(key, DELIVERY_WAIT_MS);
      if (outcome && outcome.kin !== "sent") {
        return {
          kind: "unreachable",
          witness: kever.delpre,
          error: outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error)),
        };
      }
      this.delivered.add(key);
    }
    for (const witness of kever.wits) {
      const delivery = yield* deliverWitnessMessage(transportHab, witness, approvedEvent, options);
      if (delivery.kind === "unreachable") return delivery;
    }
    return { kind: "delivered" };
  }
}
