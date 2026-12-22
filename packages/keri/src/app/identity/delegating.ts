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
import { Diger, type SerderKERI } from "cesr-ts";
import { type Operation } from "npm:effection@^3.6.0";
import type { QueryRequest } from "../../core/cues.ts";
import { Deck } from "../../core/deck.ts";
import { nextAfter } from "../../core/due.ts";
import { ValidationError } from "../../core/errors.ts";
import { DELEGATE_MAILBOX_TOPIC, REPLAY_MAILBOX_TOPIC } from "../../core/mailbox/mailbox-topics.ts";
import type { WorkPacket } from "../../core/packets.ts";
import { Schemes } from "../../core/schemes.ts";
import type { Baser } from "../../db/basing.ts";
import { dgKey } from "../../db/core/keys.ts";
import { DELIVERY_WAIT_MS, type Poster, type PosterOutcomes } from "../delivery/forwarding.ts";
import { createExchangeMessage } from "../exchanges/exchange-messaging.ts";
import type { ExchangeAttachment, Exchanger, ExchangeRouteHandler } from "../exchanges/exchanging.ts";
import { isLocalGroupHab, localGroupMember } from "../multisig/group-members.ts";
import type { Notifier } from "../notifications/notifying.ts";
import type { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import { packetOrDue } from "../runtime/doing.ts";
import { HUMAN_WAIT_MS, storedWorkflowBegan } from "../runtime/human-wait.ts";
import { PERSISTENT_RETRY_POLICY, RetryBackoff } from "../runtime/retry-backoff.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { waitOnClock } from "../runtime/workflow-contract.ts";
import type { HttpClient } from "../transport/http-client.ts";
import { deliverWitnessMessage, type WitnessDelivery } from "../witness/receipt-client.ts";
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
 * - `Anchorer` owns workflow progression, not generic cue delivery and not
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
  /** Borrowed receive processing for witness sends; absent explicitly permits transmit-only delivery. */
  readonly protocol: ProtocolProcessor | null;
  /** Process-local proxy selection per delegated event; cleared when the workflow ends. */
  readonly communicationHabPins = new Map<string, string>();
  /** When each workflow's anchor was last queried; independent of Poster delivery retry. */
  readonly anchorQueriedAt = new Map<string, number>();
  /** Workflows whose request or publication could not be sent, and when each is tried again. */
  private readonly sendRetries = new Map<string, RetryBackoff>();
  /** When each workflow began (epoch ms): `begin` in this process, or the stored time of the event after a restart. */
  private readonly begunAt = new Map<string, number>();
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
   */
  constructor(
    hby: Habery,
    postman: Poster,
    querying: Anchorer["querying"],
    protocol: ProtocolProcessor | null,
    http: HttpClient,
    clock: RuntimeClock,
  ) {
    if (protocol && protocol.kvy.db !== hby.db) {
      throw new RangeError("Anchorer protocol processor must use the same database");
    }
    this.hby = hby;
    this.protocol = protocol;
    this.postman = postman;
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
   * ends {@link HUMAN_WAIT_MS} from now; beginning it again starts that time again.
   *
   * @param serder Delegated event whose witness/approval workflow is started or reset.
   * @param options Optional communicationHab pins a local proxy signer for this process.
   */
  begin(
    serder: SerderKERI,
    options: { communicationHab?: Hab } = {},
  ): void {
    const key = eventKey(serder);
    const id = workflowId(serder);
    // Reset durable phase membership before pinning this process's communication signer.
    this.hby.db.dpwe.pin(key, serder);
    this.hby.db.dune.rem(key);
    this.hby.db.dpub.rem(key);
    this.anchorQueriedAt.delete(id);
    this.sendRetries.delete(id);
    this.begunAt.set(id, this.clock.now());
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
      return { phase: null, proxyDependent: false, complete: completed };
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
   * failed send, an anchor query and the end of a workflow coming due.
   *
   * @param tockMs At most one pass per this many milliseconds.
   */
  *delegateDo(tockMs: number): Operation<never> {
    let dueAt: number | null = null;
    while (true) {
      yield* packetOrDue(this.clock, [this.work], dueAt);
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
    for (const begun of this.begunAt.values()) times.push(begun + HUMAN_WAIT_MS);
    return times;
  }

  /** Finish one workflow durably and tell group counseling, which waits on it. */
  private sendDelegated(pre: string, serder: SerderKERI): void {
    this.hby.db.cdel.appendOn(pre, completionDiger(serder));
    this.hby.db.facts.send({ kind: "delegated", pre, said: workflowSaid(serder) });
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

  /** When this workflow ends (epoch ms). */
  private endsAt(serder: SerderKERI): number {
    const id = workflowId(serder);
    const begun = this.begunAt.get(id)
      ?? storedWorkflowBegan(this.hby.db, workflowPre(serder), workflowSaid(serder), this.clock.now());
    this.begunAt.set(id, begun);
    return begun + HUMAN_WAIT_MS;
  }

  /**
   * End a workflow whose row is still in `table` at its due time. The pass tried the workflow first, so an
   * approval that is stored by then completes it. The accepted event stays; `begin` asks the delegator again.
   *
   * @returns The pass's own result, or the failure when the workflow ended here.
   */
  private endWhenDue(
    table: Baser["dune"],
    [keys, serder, pre, said]: DelegationEscrowContext,
    result: DelegationWorkflowResult,
  ): DelegationWorkflowResult {
    if (!table.get(keys) || this.clock.now() < this.endsAt(serder)) return result;
    const phase = table === this.hby.db.dpwe ? "waitingWitnessReceipts" : "waitingDelegatorAnchor";
    table.rem(keys);
    this.clearWorkflowPins(serder);
    const reason = "The delegated event was not approved in time.";
    console.error("Delegation workflow ended", { pre, sn: serder.snh, said, phase }, reason);
    return { kind: "fail", pre, said, phase, reason };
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
      results.push(this.endWhenDue(this.hby.db.dpwe, context, yield* this.processPartialWitnessEscrow(context)));
    }
    for (
      const [keys, serder] of [...this.hby.db.dune.getTopItemIter()] as Array<
        [[string, string], SerderKERI]
      >
    ) {
      const context = escrowContext(keys, serder);
      results.push(this.endWhenDue(this.hby.db.dune, context, yield* this.processUnanchoredEscrow(context)));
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
      this.communicationHabPins.delete(workflowId(serder));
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
    const message = eventPayloadMessage(this.hby, serder);
    const { serder: request, msg } = createExchangeMessage(communicationHab, {
      dest: delpre,
      exchangeRecipient: null,
      route: DELEGATE_REQUEST_ROUTE,
      payload: {
        delpre,
      },
      embeds: { evt: message },
    });
    const postman = this.postman;
    const outcomes: PosterOutcomes = new Deck();
    postman.sendExchange({
      src: communicationHab.pre,
      dest: delpre,
      topic: DELEGATE_MAILBOX_TOPIC,
      sender: communicationHab.pre,
      genus: request.gvrsn ?? request.pvrsn,
      msgs: [msg],
    }, outcomes);
    // Admission alone cannot release the next send or the delegation phase transition.
    const requested = yield* postman.wait(outcomes, DELIVERY_WAIT_MS);
    if (requested.kin !== "sent") {
      this.sendFailed(workflowId(serder), requested.error);
      return retainedForDelegator(pre, said, requested.error);
    }
    postman.send({
      src: communicationHab.pre,
      dest: delpre,
      msg: message,
      topic: DELEGATE_MAILBOX_TOPIC,
    }, outcomes);
    const replayed = yield* postman.wait(outcomes, DELIVERY_WAIT_MS);
    if (replayed.kin !== "sent") {
      this.sendFailed(workflowId(serder), replayed.error);
      return retainedForDelegator(pre, said, replayed.error);
    }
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
      this.clearWorkflowPins(serder);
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
      this.sendFailed(workflowId(serder), published.error);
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
    this.clearWorkflowPins(serder);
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
    this.begunAt.delete(id);
  }

  /** Choose the pinned proxy, local group member or existing communication habitat for publication. */
  private publicationTransportHab(serder: SerderKERI, hab: Hab): Hab {
    const pinned = this.communicationHabPins.get(workflowId(serder));
    if (pinned) {
      return localHabByPre(
        this.hby,
        pinned,
        `Delegation workflow ${workflowId(serder)}`,
      );
    }
    return isLocalGroupHab(this.hby, hab) ? localGroupMember(this.hby, hab.pre!) : this.communicationHab(serder, hab);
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
    for (const msg of this.hby.db.cloneDelegation(kever)) {
      for (const witness of kever.wits) {
        const delivery = yield* deliverWitnessMessage(transportHab, witness, msg, this.http, this.clock, this.protocol);
        if (delivery.kind === "unreachable") return delivery;
      }
    }

    // Publish the approving event only after the complete delegation chain has been sent.
    const approvedEvent = eventReplayMessage(this.hby, kever.serder);
    if (kever.delpre) {
      const postman = this.postman;
      const outcomes: PosterOutcomes = new Deck();
      postman.send({
        src: transportHab.pre,
        dest: kever.delpre,
        topic: REPLAY_MAILBOX_TOPIC,
        msg: approvedEvent,
      }, outcomes);
      const outcome = yield* postman.wait(outcomes, DELIVERY_WAIT_MS);
      if (outcome.kin !== "sent") {
        return {
          kind: "unreachable",
          witness: kever.delpre,
          error: outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error)),
        };
      }
    }
    for (const witness of kever.wits) {
      const delivery = yield* deliverWitnessMessage(
        transportHab,
        witness,
        approvedEvent,
        this.http,
        this.clock,
        this.protocol,
      );
      if (delivery.kind === "unreachable") return delivery;
    }
    return { kind: "delivered" };
  }
}
