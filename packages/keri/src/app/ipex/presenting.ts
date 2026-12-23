/**
 * Runtime-owned operations for single-signature v2 IPEX presentation.
 *
 * `present` is the user's one explicit consent: it selects the credential view, signs the Offer, Grant,
 * Apply, Agree or Spurn (a Grant may also anchor its presentation proof under that same consent), takes
 * the signed exchange into local authenticated intake and queues it. It returns after local commit and
 * never waits for the peer. `PresentationOperations.processOnce` is the only worker: it delivers the
 * already signed bytes, retries a failed delivery with a doubling delay until the exchange's deadline
 * and ends the operation at the Grant's original exchange deadline. It never signs.
 *
 * There is no operation store. The signed exchange is itself durable (the accepted exchange and its
 * signatures), and `resendPresentation` rebuilds its wire from those stored factors, signing nothing, so
 * a process that ended before or during delivery can deliver again on the user's explicit request. Nothing
 * is sent after a restart on its own.
 *
 * Status is the live table plus what the stores prove. Delivery itself leaves no protocol record, so
 * only the peer's stored answer proves it:
 *
 * | stores prove                                              | status                                       |
 * | --------------------------------------------------------- | -------------------------------------------- |
 * | the peer's answer is stored (`erpy`)                      | `done`, with the `response`                  |
 * | signed exchange accepted, deadline passed, no answer      | `expired`                                    |
 * | signed exchange accepted, no answer, not live             | `interrupted`: `resendPresentation` delivers |
 *
 * Lost on reload, by design: the delivery attempts and the last transport failure, the `abandoned` and
 * `failed` end states with their reasons, the delivery destinations, and the fact of a delivery nobody
 * answered (it reads `done` in the process that delivered it and `interrupted` after a reload; sending it
 * again is harmless, the peer deduplicates by SAID).
 *
 * Workflow-contract shape (`app/runtime/workflow-contract.ts`): `present` returns after local commit,
 * `presentationStatus` is a pure read, `waitForPresentation` only observes and returns a `WaitResult`, and
 * `abandonPresentation` is local. A host that wants only the signed bytes (a file, a QR code) uses
 * `preparePresentation`, which commits locally and queues nothing.
 *
 * Group identifiers are refused here: a group presents through {@link proposeGroupPresentation}, which hands the
 * frozen Grant to the group IPEX owner (`group-ipex.ts`) for member approval.
 */
import {
  collectPayload,
  concatBytes,
  Counter,
  framePayload,
  parseBytes,
  type SerderACDC,
  type SerderKERI,
  Vrsn_2_0,
} from "cesr-ts";
import { call, type Operation, race } from "npm:effection@^3.6.0";
import { type DerivedUpdateStore, RegistryCustody } from "../../acdc/custody.ts";
import type { Regery } from "../../acdc/registraring.ts";
import { dueMs, nextAfter } from "../../core/due.ts";
import { ValidationError } from "../../core/errors.ts";
import { PacketBatch, type PacketPort, type WorkPacket } from "../../core/packets.ts";
import { timestampMicros } from "../../time/mod.ts";
import { registryEventRef } from "../credentials/registry-settling.ts";
import type { Exchanger } from "../exchanges/exchanging.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { type CounselInputs } from "../multisig/counseling.ts";
import { isLocalGroupHab, localGroupMember } from "../multisig/group-members.ts";
import { proposeRegistryEvent } from "../multisig/proposing.ts";
import type { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import type { Reactor } from "../protocol/reactor.ts";
import { type DeliveryFailure, DeliveryOutbox } from "../runtime/delivery-outbox.ts";
import { type PassResult, waitUntil } from "../runtime/doing.ts";
import { OperationTurn } from "../runtime/operation-turn.ts";
import type { ResultWatcher } from "../runtime/result-watcher.ts";
import type { RetryPolicy } from "../runtime/retry-backoff.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import type { WatchRule } from "../runtime/watch-rule.ts";
import type { ChangeSink, WaitResult } from "../runtime/workflow-contract.ts";
import type { Receiptor, WitnessAuthMap } from "../witness/receipting.ts";
import {
  type GroupIpexBegun,
  type GroupIpexOperations,
  proposeGroupIpex,
  proposeGroupIpexAfter as groupIpexAfter,
} from "./group-ipex.ts";
import type { IpexV2BodyOptions } from "./ipex-building.ts";
import {
  type CredentialViews,
  type DisclosureBodyOptions,
  type DisclosureSelection,
  IpexDiscloser,
  type PreparedDisclosure,
  storedExchangeWire,
} from "./ipex-discloser.ts";
import { concernsExchange } from "./ipexing.ts";
import type { IssuanceDelivery } from "./issuance.ts";

/** How long delivery failures may last on an exchange with no deadline (an Apply, an Agree) before it reads `failed`. */
export const PRESENTATION_RETRY_BOUND_MS = 600_000;

/** The signed IPEX message a presentation operation sends. */
export type PresentationVerb = "apply" | "offer" | "agree" | "spurn" | "grant";

/** Terminal states that are not delivery; each carries a reason. */
export type PresentationEndState = "abandoned" | "interrupted" | "expired" | "failed";

/** The peer's stored answer to a delivered exchange, read from the retained response index. */
export interface PresentationResponse {
  said: string;
  route: string | null;
}

/** Status of one presentation, discriminated on `state`. A pure read. */
export type PresentationStatus =
  | {
    state: "active";
    verb: PresentationVerb;
    phase: "delivering";
    deadline?: string;
    /** Present while a delivery is failing and being retried with a doubling delay. */
    failure?: DeliveryFailure;
  }
  | {
    state: "done";
    verb: PresentationVerb;
    phase: "delivered";
    /** Where the transport reached; known only to the process that delivered it. */
    deliveries?: readonly string[];
    response?: PresentationResponse;
  }
  | { state: PresentationEndState; verb: PresentationVerb; reason: string };

/** Narrow collaborators of the presentation owner. Hosts adapt their runtime to this once. */
export interface PresentationDeps {
  readonly hby: Habery;
  /** Registry environment: its public store and the local presentation registries by name. */
  readonly rgy: Pick<Regery, "store" | "registryByName">;
  readonly exc: Exchanger;
  /** Receipt collector for an anchored exchange; its genus selects the witness protocol version. */
  readonly receiptor: Receiptor;
  /** Local intake of what this identifier signs. */
  readonly reactor: Pick<Reactor, "processBytes">;
  readonly protocol: Pick<ProtocolProcessor, "processEscrowsOnce">;
  readonly delivery: IssuanceDelivery;
  /** Delivery retry delays; the production policy when absent. */
  readonly retry?: Readonly<RetryPolicy>;
  /** Same clock the exchanger was composed with. */
  readonly clock: RuntimeClock;
  /** Embedder inventory for selecting an issued credential or a retained Grant. */
  readonly views?: CredentialViews;
  /** Derivation coordinates, needed only for a selection with `derive`. */
  readonly derived?: DerivedUpdateStore;
  readonly changes?: ChangeSink;
  /** Input of the loop that runs the passes, told of every delivery queued; absent when the caller runs them. */
  readonly work?: PacketPort<WorkPacket>;
}

/** Body options of a selecting message, plus the presentation registry that carries a Grant's proof. */
export interface PresentationOptions extends DisclosureBodyOptions {
  auths?: WitnessAuthMap;
  /** Alias of a local registry whose presented-state update this Grant anchors. */
  presentationRegistry?: string;
}

/** What the user presents. Selecting verbs name a credential view; replies name the exchange they answer. */
export type PresentationInput =
  | { verb: "offer"; hab: Hab; selection: DisclosureSelection; options: PresentationOptions }
  | { verb: "grant"; hab: Hab; selection: DisclosureSelection; options: PresentationOptions }
  | { verb: "apply"; hab: Hab; options: IpexV2BodyOptions }
  | {
    verb: "agree" | "spurn";
    hab: Hab;
    /** SAID of the accepted, authenticated exchange being answered. */
    priorSaid: string;
    message?: string;
    recipient?: string;
    auths?: WitnessAuthMap;
  };

/** A signed exchange accepted locally, with the bytes in delivery order. */
export interface PreparedPresentation {
  exn: SerderKERI;
  /** Sender KEL, proof support and the exchange. */
  wire: Uint8Array;
  recipient: string;
}

/** What `present` selected. */
export interface PresentationBegun {
  said: string;
  recipient: string;
  /** The signed bytes, for a host that also wants to file them. */
  wire: Uint8Array;
}

/** A signed exchange to deliver: what the sender, the recipient and the transport need. */
interface QueuedPresentation {
  /** SAID of the signed exchange. */
  readonly said: string;
  readonly verb: PresentationVerb;
  readonly hab: Hab;
  /** The identifier whose endpoint sends it: the sender, or a group's local member. */
  readonly src?: string;
  readonly recipient: string;
  readonly wire: Uint8Array;
  /** The exchange's original deadline (ISO 8601), for an exchange that has one. */
  readonly deadline?: string;
}

/** One delivery in progress; exists only while it is live in this process. */
interface LivePresentation extends QueuedPresentation {
  readonly expires: bigint | null;
  /** The signed bytes, delivered with retry; a failure waits for a later pass instead of ending the delivery. */
  readonly outbox: DeliveryOutbox;
  /** Overlapping `processOnce` calls skip a delivery that another one is making. */
  readonly turn: OperationTurn;
}

/** What a presentation that ended or delivered in this process reports until the process ends. */
type SettledPresentation =
  | { verb: PresentationVerb; state: PresentationEndState; reason: string }
  | { verb: PresentationVerb; state: "done"; deliveries: readonly string[] };

const EXPIRED = "The presentation reached its original exchange deadline";
const PENDING = "ACDC v2 exchange remains pending authenticated intake.";

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether the exchange's deadline has passed; an exchange without one never lapses. */
function lapsed(clock: RuntimeClock, deadline?: string): boolean {
  const expiry = timestampMicros(deadline);
  return expiry !== null && BigInt(clock.now()) * 1000n >= expiry;
}

/** The live deliveries table and its driver. One per host runtime; every identifier may present through it. */
export class PresentationOperations {
  /** Deliveries live in this process. Internal to this module's functions. */
  readonly live = new Map<string, LivePresentation>();
  /** Presentations that delivered or ended in this process; not durable, see the module doc. */
  readonly settled = new Map<string, SettledPresentation>();

  constructor(readonly deps: PresentationDeps) {}

  /** Whether the live presentation `said` still holds a message the transport has not taken. */
  owes(said: string): boolean {
    return (this.live.get(said)?.outbox.length ?? 0) > 0;
  }

  /**
   * Attempt every live delivery that is due.
   *
   * @param _packets What happened since the last pass; a delivery waits for none of it, only for its retry time.
   */
  *processOnce(_packets: PacketBatch = PacketBatch.full): Operation<PassResult> {
    const startedAt = this.deps.clock.now();
    for (const op of [...this.live.values()]) {
      const isLive = this.live.get(op.said) === op;
      if (!isLive || !op.turn.take()) continue;
      try {
        yield* this.deliverOrEnd(op);
      } finally {
        op.turn.release();
      }
    }
    return { dueAt: nextAfter(startedAt, this.dueTimes()), progressed: false };
  }

  /** One turn of one delivery: end it if its exchange did, else attempt it no longer than until then. */
  private *deliverOrEnd(op: LivePresentation): Operation<void> {
    const { expires } = op;
    if (expires === null) return yield* this.deliver(op);
    const isOver = this.deps.clock.now() >= dueMs(expires);
    const outcome = isOver ? "expired" : yield* race([this.deliver(op), this.expired(expires)]);
    if (outcome === "expired") this.end(op, "expired", EXPIRED);
  }

  /** The times at which a delivery is retried or ended. */
  private *dueTimes(): Iterable<number> {
    for (const { expires, outbox } of this.live.values()) {
      if (expires !== null) yield dueMs(expires);
      if (outbox.retryAt !== null) yield outbox.retryAt;
    }
  }

  /** Say that the presentation `said` changed: to what waits in this runtime, then to the host's sink. */
  changed(said: string): void {
    this.deps.hby.db.facts.send({ kind: "presentation", said });
    this.deps.changes?.push({ kind: "presentation", id: said });
  }

  /** End a live delivery: drop it, remember why until the process ends, tell the sink. */
  end(op: LivePresentation, state: PresentationEndState, reason: string): void {
    this.live.delete(op.said);
    this.settled.set(op.said, { verb: op.verb, state, reason });
    this.changed(op.said);
  }

  /** Return once the exchange's deadline is reached, so a delivery that does not return is cut off there. */
  private *expired(expires: bigint): Operation<"expired"> {
    yield* waitUntil(this.deps.clock, dueMs(expires));
    return "expired";
  }

  /**
   * One attempt: a failure keeps the bytes and is retried after a doubling delay until the exchange's deadline,
   * or, for an exchange with none, until failures have lasted {@link PRESENTATION_RETRY_BOUND_MS}.
   */
  private *deliver(op: LivePresentation): Operation<void> {
    const { deps } = this, { retryAt } = op.outbox;
    try {
      const done = yield* op.outbox.drain(
        deps.delivery,
        deps.clock,
        op.expires === null ? PRESENTATION_RETRY_BOUND_MS : undefined,
      );
      if (!done) {
        const wasAttempted = op.outbox.retryAt !== retryAt;
        if (wasAttempted) this.changed(op.said);
        return;
      }
    } catch (error) {
      this.end(op, "failed", message(error));
      return;
    }
    this.live.delete(op.said);
    this.settled.set(op.said, { verb: op.verb, state: "done", deliveries: op.outbox.delivered });
    this.changed(op.said);
  }
}

const RESEND =
  "Delivery is not recorded across a restart and no answer is stored; resendPresentation delivers it again";

/** The discloser for one sender; derivation needs custody over the sender's own Keeper root. */
function discloserFor(deps: PresentationDeps, hab: Hab, derive?: boolean): IpexDiscloser {
  let custody: RegistryCustody | undefined;
  if (derive) {
    if (!deps.derived) throw new ValidationError("Derived disclosure requires the embedder's derivation store.");
    custody = new RegistryCustody({ hby: deps.hby, hab, registry: deps.rgy.store, store: deps.derived });
  }
  return new IpexDiscloser(deps.hby, deps.rgy.store, deps.exc, deps.receiptor, custody, deps.views);
}

/**
 * Sign the selected message and take it into local authenticated intake, without recording an operation or
 * delivering. This is the whole consent: the returned bytes are final.
 *
 * @throws ValidationError for a group identifier, an unknown presentation registry, a selection the discloser
 * refuses, or an exchange that does not reach authenticated intake.
 */
export function* preparePresentation(
  deps: PresentationDeps,
  input: PresentationInput,
): Operation<PreparedPresentation> {
  const { hab } = input;
  let presentation;
  if (input.verb === "grant" && input.options.presentationRegistry) {
    presentation = deps.rgy.registryByName(input.options.presentationRegistry);
    if (!presentation) throw new ValidationError("Unknown presentation registry.");
  }
  const discloser = discloserFor(deps, hab, "selection" in input ? input.selection.derive : undefined);
  const sender = hab.pre!;
  let prepared: PreparedDisclosure;
  switch (input.verb) {
    case "apply":
      prepared = yield* discloser.prepareApply(sender, input.options);
      break;
    case "agree":
    case "spurn":
      prepared = yield* discloser.prepareReply(
        sender,
        input.verb,
        input.priorSaid,
        input.message ?? "",
        input.recipient,
        input.auths,
      );
      break;
    case "offer":
      prepared = yield* discloser.prepareOffer(sender, input.selection, input.options);
      break;
    case "grant":
      prepared = yield* discloser.prepareGrant(sender, input.selection, {
        ...input.options,
        presentation: presentation ?? undefined,
      });
      break;
  }
  const wire = concatBytes(discloser.kel(hab), prepared.support, prepared.wire);
  yield* deps.reactor.processBytes(wire, { local: true });
  yield* deps.protocol.processEscrowsOnce();
  if (!deps.exc.complete(prepared.exn.said!)) throw new ValidationError(PENDING);
  return { exn: prepared.exn, wire, recipient: prepared.exn.sad!.ri as string };
}

/** What a group presents and how: the view, the Grant body options and the registry update's counseling. */
export interface GroupPresentationInput {
  hab: Hab;
  selection: DisclosureSelection;
  options: PresentationOptions;
  /** False when the caller takes the completed Grant itself (a file) and the lead must not send it. */
  deliver?: boolean;
  /** Counseling choices for the registry update's anchor. */
  counsel?: CounselInputs;
}

/**
 * A group's consent to present an accepted Grant or credential view: freezes the Grant body once (selection and
 * authorization) and proposes it as a group-authored message, so the other members list and approve it with
 * `approveGroupIpex` and the elected lead delivers the completed Grant. Returns after local commit.
 *
 * With `options.presentationRegistry` the Grant carries a presented-state proof: this member also proposes the
 * registry update that anchors it (`proposeRegistryEvent`; the other members approve that proposal with
 * `approveGroupProposal`), and the owner signs this member's contribution to the Grant once the group has accepted
 * the update, under this same consent.
 *
 * @throws ValidationError for an identifier that is not a local group, an unknown presentation registry, a
 * selection the discloser refuses, or a message awaiting authenticating dependencies.
 */
export function* proposeGroupPresentation(
  deps: PresentationDeps,
  groupIpex: GroupIpexOperations,
  { hab, selection, options, deliver, counsel }: GroupPresentationInput,
): Operation<GroupIpexBegun> {
  const { presentationRegistry, ...body } = options;
  const gvrsn = body.gvrsn ?? undefined;
  const discloser = discloserFor(deps, hab, selection.derive);
  const prepared = yield* discloser.prepareGrantBody(hab.pre!, selection, body);
  if (!presentationRegistry) {
    return yield* proposeGroupIpex(groupIpex, { hab, exn: prepared.exn, nests: prepared.nests, gvrsn, deliver });
  }
  const reg = deps.rgy.registryByName(presentationRegistry);
  if (!reg) throw new ValidationError("Unknown presentation registry.");
  const node = parseBytes(prepared.raw)[0].body as SerderACDC;
  if (reg.hab.pre !== hab.pre || node.issuee !== hab.pre || (node.sad!.a as { rd?: unknown }).rd !== reg.regk) {
    throw new ValidationError("Presentation registry must match the selected disclosed local Issuee declaration.");
  }
  const proposals = groupIpex.deps.registry;
  if (!proposals) throw new ValidationError("This owner was composed without group registry collaborators");
  // The Grant SAID is frozen before the update is anchored; only its nested proof is extended afterwards.
  const [proof, update] = reg.present(prepared.exn, "presented", { stamp: body.stamp });
  const proposed = yield* proposeRegistryEvent(proposals, hab, update, proof, counsel);
  return groupIpexAfter(groupIpex, {
    hab,
    exn: prepared.exn,
    gvrsn,
    deliver,
    prerequisite: { anchor: registryEventRef(update, proposed.event), grant: prepared, opening: proof },
  });
}

/**
 * A group-authored negotiation message other than a Grant: the group asks (`apply`), offers a view, or answers an
 * accepted exchange with `agree` or `spurn`. The fields are those of the single-signature {@link PresentationInput}
 * verbs, without the witness authorization a group never needs (a group exchange is anchored by no one member).
 */
export type GroupNegotiationInput =
  | { verb: "apply"; hab: Hab; options: Omit<IpexV2BodyOptions, "prior">; deliver?: boolean }
  | { verb: "offer"; hab: Hab; selection: DisclosureSelection; options: DisclosureBodyOptions; deliver?: boolean }
  | {
    verb: "agree" | "spurn";
    hab: Hab;
    /** SAID of the accepted, authenticated exchange being answered. */
    priorSaid: string;
    message?: string;
    recipient?: string;
    deliver?: boolean;
  };

/**
 * A group's consent to send an Apply, Offer, Agree or Spurn: freezes the unsigned body (the same body a single
 * identifier would sign) and proposes it as a group-authored message with {@link proposeGroupIpex}. The other members
 * list and approve it with `approveGroupIpex` and the elected lead delivers the completed message. A Grant has its own
 * call, {@link proposeGroupPresentation}; an Admit has `proposeGroupAdmit`.
 *
 * @throws ValidationError for an identifier that is not a local group, a selection or predecessor the discloser
 * refuses, an exchange that requires anchoring (a group message carries member contributions, not one source seal),
 * or a message awaiting authenticating dependencies.
 */
export function* proposeGroupNegotiation(
  deps: PresentationDeps,
  groupIpex: GroupIpexOperations,
  input: GroupNegotiationInput,
): Operation<GroupIpexBegun> {
  const { hab, deliver } = input;
  const sender = hab.pre!;
  let exn: SerderKERI, nests: Uint8Array | undefined, gvrsn;
  switch (input.verb) {
    case "apply":
      gvrsn = input.options.gvrsn;
      exn = discloserFor(deps, hab).applyBody(sender, input.options);
      break;
    case "offer": {
      gvrsn = input.options.gvrsn;
      const offer = yield* discloserFor(deps, hab, input.selection.derive).prepareOfferBody(
        sender,
        input.selection,
        input.options,
      );
      ({ exn, nests } = offer);
      break;
    }
    case "agree":
    case "spurn":
      exn = yield* discloserFor(deps, hab).replyBody(
        sender,
        input.verb,
        input.priorSaid,
        input.message ?? "",
        input.recipient,
      );
      break;
  }
  if ((exn.sad!.a as { ax?: boolean[] }).ax?.[0] === true) {
    throw new ValidationError("A group cannot send an exchange that requires anchoring.");
  }
  return yield* proposeGroupIpex(groupIpex, { hab, exn, nests, gvrsn: gvrsn ?? undefined, deliver });
}

/** A completed prepared Grant ready for the elected lead to deliver. */
export interface PreparedGrantDelivery {
  hab: Hab;
  said: string;
  /** Proof support and the completed Grant, in delivery order. */
  delivery: Uint8Array;
}

/**
 * Deliver a group's completed prepared Grant ({@link resumePresentationFile}): queues the delivery bytes for
 * `processOnce` when the local member is the elected lead, with the retry and deadline of any presentation. Signs
 * nothing. Returns null for a member that is not the lead.
 */
export function deliverPreparedGrant(
  ops: PresentationOperations,
  { hab, said, delivery }: PreparedGrantDelivery,
): PresentationBegun | null {
  const { deps } = ops, serder = deps.exc.retainedInput(said)?.serder;
  if (!serder || serder.pre !== hab.pre) throw new ValidationError("Delivery selects the group's own prepared Grant");
  if (!deps.exc.lead(hab, said, { pendingPresentation: true })) return null;
  const recipient = String(serder.sad!.ri), deadline = deps.exc.exchangeDeadline(serder) ?? undefined;
  const src = isLocalGroupHab(deps.hby, hab) ? localGroupMember(deps.hby, hab.pre!).pre! : hab.pre!;
  queue(ops, { said, verb: "grant", hab, src, recipient, wire: delivery, deadline });
  ops.changed(said);
  return { said, recipient, wire: delivery };
}

/**
 * The user's consent to present: signs and takes the message into local intake ({@link preparePresentation}),
 * records the operation and queues the signed bytes for `processOnce` to deliver. Returns after local commit.
 */
export function* present(
  ops: PresentationOperations,
  input: PresentationInput,
): Operation<PresentationBegun> {
  const { deps } = ops;
  const { exn, wire, recipient } = yield* preparePresentation(deps, input);
  const said = exn.said!, deadline = deps.exc.exchangeDeadline(exn) ?? undefined;
  queue(ops, { said, verb: input.verb, hab: input.hab, recipient, wire, deadline });
  ops.changed(said);
  return { said, recipient, wire };
}

function queue(ops: PresentationOperations, op: QueuedPresentation): void {
  const outbox = new DeliveryOutbox(ops.deps.retry);
  outbox.enqueue({ src: op.src ?? op.hab.pre!, dest: op.recipient, msg: op.wire });
  ops.settled.delete(op.said);
  const turn = new OperationTurn(ops.deps.work);
  ops.live.set(op.said, { ...op, expires: timestampMicros(op.deadline), outbox, turn });
  ops.deps.work?.append({ kind: "begun" });
}

/** The signed exchange of a local sender, with the verb its route names. */
function signed(deps: PresentationDeps, said: string) {
  const serder = deps.hby.db.exns.get([said]), hab = serder?.pre ? deps.hby.habs.get(serder.pre) : undefined;
  const verb = serder?.route?.startsWith("/ipex/") ? serder.route.slice("/ipex/".length) : undefined;
  if (!serder || !hab || !["apply", "offer", "agree", "spurn", "grant"].includes(verb ?? "")) {
    throw new ValidationError("No presentation was begun for this exchange");
  }
  return { serder, hab, verb: verb as PresentationVerb };
}

/**
 * Pure read of one presentation: the live table, what ended or delivered in this process, and what the stored
 * exchanges prove (the peer's answer, when one was stored; see the module doc for what a reload loses). A
 * signed exchange no live delivery holds and nobody answered reads `interrupted`, or `expired` past its
 * deadline; that is a statement, not a write.
 *
 * @throws ValidationError when `said` is not a presentation exchange a local identifier signed.
 */
export function presentationStatus(
  ops: PresentationOperations,
  said: string,
): PresentationStatus {
  const { deps } = ops, ended = ops.settled.get(said), live = ops.live.get(said);
  const answered = (verb: PresentationVerb, deliveries?: readonly string[]): PresentationStatus => {
    const answer = deps.hby.db.erpy.get([said])?.qb64;
    const response = answer ? { said: answer, route: deps.hby.db.exns.get([answer])?.route ?? null } : undefined;
    return { state: "done", verb, phase: "delivered", deliveries, response };
  };
  if (ended && ended.state !== "done") return { state: ended.state, verb: ended.verb, reason: ended.reason };
  if (ended) return answered(ended.verb, ended.deliveries);
  if (live && !lapsed(deps.clock, live.deadline)) {
    return {
      state: "active",
      verb: live.verb,
      phase: "delivering",
      deadline: live.deadline,
      ...(live.outbox.failure && { failure: live.outbox.failure }),
    };
  }
  const { serder, verb } = signed(deps, said);
  if (deps.hby.db.erpy.get([said])) return answered(verb);
  if (lapsed(deps.clock, deps.exc.exchangeDeadline(serder) ?? undefined)) {
    return { state: "expired", verb, reason: EXPIRED };
  }
  return { state: "interrupted", verb, reason: RESEND };
}

/**
 * What a wait on a presentation wants; one that failed, expired or was abandoned satisfies both.
 * - `delivered`: the peer's mailbox or endpoint took it
 * - `answered`: the peer's response is stored
 */
export type PresentationWant = "delivered" | "answered";

/** Options for {@link waitForPresentation}. */
export interface PresentationWaitOptions {
  /** Wall-clock budget; null waits for the delivery's own end, which its deadline or retry limit brings. */
  timeoutMs: number | null;
  /** Defaults to `delivered`. */
  want?: PresentationWant;
}

/** Wait until a presentation reaches what `want` names, or ends. */
export interface PresentationWatch {
  readonly kind: "presentation";
  readonly ops: PresentationOperations;
  readonly said: string;
  readonly want: PresentationWant;
}

export const PRESENTATION_WATCH: WatchRule<PresentationWatch, PresentationStatus> = {
  wakes: {
    presentation: (fact, watch) => fact.said === watch.said,
    // The peer's answer is an exchange of its own.
    exn: (fact, watch) => concernsExchange(watch.ops.deps.hby.db, fact.said, watch.said),
  },
  key: ({ said }) => said,
  read({ ops, said, want }) {
    const status = presentationStatus(ops, said);
    const isReached = isPresentationAt(status, want) && !ops.owes(said);
    // The deadline alone reaches nothing: the owner still owes the delivery until its own pass ends it and says so.
    return { status, isReached };
  },
};

/** Whether `status` is what `want` names. */
function isPresentationAt(status: PresentationStatus, want: PresentationWant): boolean {
  if (status.state === "active") return false;
  if (status.state !== "done") return true;
  return want === "delivered" || status.response !== undefined;
}

/**
 * Observe until the presentation is where `want` says or ended, or the budget expires. Starts no worker and drives
 * nothing: someone else must call `processOnce`.
 */
export function* waitForPresentation(
  results: ResultWatcher,
  ops: PresentationOperations,
  said: string,
  { timeoutMs, want = "delivered" }: PresentationWaitOptions,
): Operation<WaitResult<PresentationStatus>> {
  return yield* results.wait({ kind: "presentation", ops, said, want }, timeoutMs);
}

/**
 * Local abandon: stop delivering and read `abandoned` until the process ends. Does not message the peer and
 * does not retract an exchange already delivered. Does nothing to a presentation that is already delivered
 * or ended.
 *
 * @throws ValidationError when `said` is not a presentation exchange a local identifier signed.
 */
export function abandonPresentation(
  ops: PresentationOperations,
  said: string,
  reason = "Abandoned by the user",
): void {
  const status = presentationStatus(ops, said);
  if (status.state === "done" || status.state === "abandoned" || status.state === "failed") return;
  const live = ops.live.get(said);
  if (live) ops.end(live, "abandoned", reason);
  else {
    ops.settled.set(said, { verb: status.verb, state: "abandoned", reason });
    ops.changed(said);
  }
}

/**
 * Deliver a presentation again after a restart, or after delivery failed or was abandoned: rebuilds the wire
 * of the stored signed exchange from its retained signatures or source seal and nests, so the bytes are the
 * ones first delivered and nothing is signed. Queues them like `present`, with a fresh outbox; return
 * is after the queueing, not after delivery.
 *
 * @throws ValidationError for an exchange no local identifier signed, one the peer already answered, one past
 * its deadline, one already being delivered, or one whose retained factors no longer authenticate.
 */
export function* resendPresentation(
  ops: PresentationOperations,
  said: string,
): Operation<PresentationBegun> {
  const { deps } = ops, { serder, hab, verb } = signed(deps, said);
  const status = presentationStatus(ops, said);
  if (status.state === "active") throw new ValidationError("This presentation is already being delivered");
  if (deps.hby.db.erpy.get([said])) throw new ValidationError("The peer already answered this presentation");
  const deadline = deps.exc.exchangeDeadline(serder) ?? undefined;
  if (lapsed(deps.clock, deadline)) throw new ValidationError(EXPIRED);
  const retained = deps.exc.retainedInput(said);
  if (!retained) throw new ValidationError("The signed exchange no longer authenticates from stored factors");
  const discloser = discloserFor(deps, hab);
  let support: Uint8Array = new Uint8Array();
  if (verb === "grant") {
    const raw = concatBytes(
      Counter.makeGVC(Vrsn_2_0),
      ...yield* call(() => Promise.all((retained.nests ?? []).map((nest) => collectPayload(framePayload(nest))))),
    );
    support = discloser.proofSupport(raw, hab);
  } else if (verb === "agree" && retained.sourceSeals?.length) support = discloser.kel(hab);
  const wire = concatBytes(discloser.kel(hab), support, yield* storedExchangeWire(retained));
  const recipient = String(serder.sad!.ri);
  queue(ops, { said, verb, hab, recipient, wire, deadline });
  ops.changed(said);
  return { said, recipient, wire };
}
