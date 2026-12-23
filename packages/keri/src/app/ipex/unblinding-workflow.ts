/**
 * Runtime-owned operations for single-signature IPEX Unblind (proof release for one live presentation).
 *
 * One explicit consent step, the disclosee's. The disclosee calls `requestUnblind`: it approves the exact live
 * Grant, signs the query for the missing public suffix and returns after local commit. The discloser has no
 * approval step: it consented by signing the Grant, so an owner that authenticated a peer query for a live
 * Grant its identifier sent replies on its own, and `processOnce` adopts and delivers that reply under the
 * Grant's deadline (KERIpy keeps a local approve gate; the wire is unchanged).
 * `UnblindingOperations.processOnce` also sends and resends the unchanged query each second, finishes the
 * Grant once the authenticated reply is complete, and ends the operation at the Grant's original exchange
 * deadline. The only signing outside the Grant's own scope is the requester's query. A record that is active
 * with no live operation reads `interrupted` (or `expired` past the deadline) and nothing is sent for it
 * after a restart; a repeated peer query is answered again from stored state.
 *
 * Workflow-contract shape (`app/runtime/workflow-contract.ts`): `requestUnblind` returns after local
 * commit and never wait for the peer, `unblindingStatus` is a pure read, `waitForUnblinding` only observes
 * and returns a `WaitResult`, `abandonUnblinding` is local. Completion creates no Admit.
 *
 * There is no operation store; status is the live table plus what the stores prove. Durable: the Grant and
 * its deadline, and the finished proof view. A requester whose Grant's proofs are current reads `done`; one
 * whose Grant is still live with proofs missing and no live operation reads `interrupted` (request it
 * again), and past the deadline `expired`. A responder is driven entirely by a peer's query, so a
 * responder's operation exists only while live: its `done`, `failed` and `expired` readings, like every
 * requester `abandoned` and `failed` reading, are remembered only until the process ends, and a responder
 * Grant with no live operation throws. Memory only: the owner's approval and frozen query/reply, resend
 * timers, the consent time. Per-identifier {@link Unblind} owners come through a narrow interface (`runtime.ipex`). Group identifiers
 * are refused; group Unblind belongs to the group proposal API.
 */
import { bytesEqual, type CesrFrame, collectPayload, framePayload, parseBytes, SerderKERI, Vrsn_2_0 } from "cesr-ts";
import { call, type Operation, race } from "npm:effection@^3.6.0";
import { QUERY_RESEND_MS, ThresholdQueryResend } from "../../acdc/query-resend.ts";
import { Unblind } from "../../acdc/unblinding.ts";
import { dueMs, nextAfter, timestampDueMs } from "../../core/due.ts";
import { ValidationError } from "../../core/errors.ts";
import { multiKeyQueryWindow, singleKeyQueryWindow } from "../../core/mailbox/kram-policy.ts";
import { type Outlet, PacketBatch, type WorkPacket } from "../../core/packets.ts";
import { timestampMicros } from "../../time/mod.ts";
import type { Exchanger, ExchangeRouteHandler } from "../exchanges/exchanging.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { groupSigningMembers, isLocalGroupHab, localGroupMember } from "../multisig/group-members.ts";
import { type Multiplexor, MULTISIG_QRY_ROUTE, MULTISIG_RPY_ROUTE, multisigExnBody } from "../multisig/grouping.ts";
import { remoteGroupMembers } from "../multisig/multisig-messaging.ts";
import { envelopeFromFrame } from "../protocol/parsering.ts";
import type { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import type { Reactor } from "../protocol/reactor.ts";
import { type DeliveryFailure, DeliveryOutbox } from "../runtime/delivery-outbox.ts";
import type { DeliveryMessage } from "../runtime/delivery-outbox.ts";
import { type PassResult, waitUntil } from "../runtime/doing.ts";
import type { IpexAuxiliaries } from "../runtime/ipex-auxiliaries.ts";
import { OperationTurn } from "../runtime/operation-turn.ts";
import type { ResultWatcher } from "../runtime/result-watcher.ts";
import type { RetryPolicy } from "../runtime/retry-backoff.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import type { WatchRule } from "../runtime/watch-rule.ts";
import type { ChangeSink, WaitResult } from "../runtime/workflow-contract.ts";
import type { IssuanceDelivery } from "./issuance.ts";

/**
 * Milliseconds between the first resends of the disclosee query, as `tufa ipex unblind` does. A single-signer
 * requester sends the signed bytes unchanged while they are timely and re-dates them once older than the
 * single-key window. A group requester cannot re-date (re-signing needs the members), so it resends the same
 * bytes, doubling this interval up to a cap and stopping once the query is older than the multi-key window.
 */
export const UNBLIND_QUERY_RESEND_MS = QUERY_RESEND_MS;

/** Which side of the presentation the local identifier is. */
export type UnblindingRole = "requester" | "responder";

/**
 * Which party to read or act for when one Habery holds both sides of a presentation. Absent, the Habery's only
 * party is meant; when it holds both, a read answers for the requester and says so in its `role`.
 */
export interface UnblindingParty {
  role?: UnblindingRole;
}

/** The key of one party's operation on a Grant. */
export function unblindingKey(grant: string, role: UnblindingRole): string {
  return `${role}:${grant}`;
}

/**
 * Terminal states that are not completion; each carries a reason. `unneeded` is not a failure: the presentation
 * closed (its verifier answered it) with the opening already delivered, so the discloser's answer was not needed.
 */
export type UnblindingEndState = "abandoned" | "interrupted" | "expired" | "failed" | "unneeded";

/** Where an active Unblind is. */
export type UnblindingPhase = "awaitingReply" | "proving";

/** Status of one Unblind, discriminated on `state`. A pure read. */
export type UnblindingStatus =
  | { state: "active"; role: UnblindingRole; phase: UnblindingPhase; deadline: string; failure?: DeliveryFailure }
  | { state: "done"; role: UnblindingRole }
  | { state: UnblindingEndState; role: UnblindingRole; reason: string };

/** Collaborators only a group needs; an owner without them unblinds as an individual alone. */
export interface GroupUnblindDeps {
  /** Where the Unblind child wrappers (`/multisig/qry`, `/multisig/rpy`) are delegated; one owner per runtime registers. */
  readonly mux: Pick<Multiplexor, "addChildHandler" | "removeChildHandler">;
  /** Local intake of this member's own contribution and of the other members'. */
  readonly protocol: Pick<ProtocolProcessor, "dispatch">;
}

/** Narrow collaborators of the Unblind owner. Hosts adapt their runtime to this once. */
export interface UnblindingDeps {
  readonly hby: Habery;
  readonly exc: Pick<Exchanger, "retainedInput" | "exchangeDeadline" | "complete" | "verifyGrantProofs">;
  /** Collaborators of group Unblind; absent, this owner refuses group identifiers. */
  readonly group?: GroupUnblindDeps;
  /** Per-identifier Unblind owners (`runtime.ipex`), so several identifiers can unblind on one runtime. */
  readonly unblinds: Pick<IpexAuxiliaries, "unblind" | "unblindOwners" | "restoreOwed">;
  readonly delivery: IssuanceDelivery;
  /** Takes in bytes for a recipient held in this Habery, through the ordinary path; without it they go to `delivery`. */
  readonly reactor?: Pick<Reactor, "processBytes">;
  /** Same clock the exchanger and Unblind owners were composed with. */
  readonly clock: RuntimeClock;
  /** Delivery retry delays; the production policy when absent. */
  readonly retry?: Readonly<RetryPolicy>;
  readonly changes?: ChangeSink;
  /** Input of the loop that runs the passes, told of every operation begun; absent when the caller runs them. */
  readonly owners?: Outlet<WorkPacket>;
}

/** One operation the user consented to or the discloser owes; exists only while its approval is live in memory. */
interface LiveUnblinding {
  /** SAID of the live Grant. */
  readonly grant: string;
  /** Presentation transaction id. */
  readonly xid: string;
  readonly role: UnblindingRole;
  /** The Grant's original exchange deadline (ISO 8601). */
  readonly deadline: string;
  readonly hab: Hab;
  readonly owner: Unblind;
  /** The discloser of the Grant: where the query goes. */
  readonly peer: string;
  readonly expires: bigint;
  /** Requester: the frozen signed query, resent unchanged. */
  query?: Uint8Array;
  /** When {@link query} was signed (host clock, ms); it is re-dated once older than the single-key window. */
  queryAt: number;
  nextQuery: number;
  /** Group party state; such an operation never re-dates its threshold query. */
  group?: GroupUnblind;
  phase: UnblindingPhase;
  /** Signed bytes the steps decided to send; a peer briefly offline is retried until the Grant deadline. */
  readonly outbox: DeliveryOutbox;
  /** The steps are done; the operation ends once the outbox is empty. */
  finished: boolean;
  /** Overlapping `processOnce` calls skip an operation that another one is stepping. */
  readonly turn: OperationTurn;
}

/** Per-operation state of a group party; memory only. */
class GroupUnblind {
  readonly pending = new Map<string, { parent: SerderKERI; child: CesrFrame }>();
  readonly seen = new Set<string>();
  /** The exact DH-style body this member contributes to, once frozen. */
  frozen?: Uint8Array;
  contributed = false;
  finished = false;
  started = false;
  /** The frozen threshold query a requester resends unchanged, with its backoff schedule. */
  readonly resend = new ThresholdQueryResend();
  constructor(readonly member: Hab, readonly proposer: string) {}
}

/** What a consent step selected. */
export interface UnblindingBegun {
  grant: string;
  xid: string;
  role: UnblindingRole;
}

/** Choices of a consent to Unblind; the party is the live Grant's recipient (request) or sender (answer). */
export interface UnblindingOptions {
  /** A group requires the current signing member that authors the query (disclosee) or the reply (discloser). */
  proposer?: string;
  /** Ordinary state labels the owner treats as the credential-state vocabulary; omitted uses the owner's default. */
  states?: readonly string[];
}

const EXPIRED = "The presentation reached its original exchange deadline";
const NOT_ANSWERED =
  "No answer is begun for this presentation here; a group discloser's members begin it with answerUnblind";
const UNNEEDED = "The presentation was already answered with its opening delivered, so this answer was not needed";
const CHANGED = "Original presentation deadline changed";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether the Grant's deadline has passed. */
function lapsed(clock: RuntimeClock, deadline: string | null): boolean {
  const expiry = timestampMicros(deadline);
  return expiry !== null && BigInt(clock.now()) * 1000n >= expiry;
}

const INTERRUPTED =
  "No live Unblind holds this Grant: the process that began it ended (or it was never begun); nothing was signed since. Request it again";

/** What an operation that finished or ended in this process reports until the process ends. */
type SettledUnblinding =
  | { role: UnblindingRole; state: "done" }
  | { role: UnblindingRole; state: UnblindingEndState; reason: string };

/** The live operations table and its driver. One per host runtime; every identifier may unblind through it. */
export class UnblindingOperations {
  /** Operations whose approval is live in this process, by {@link unblindingKey}. Read them through {@link liveOf}. */
  private readonly live = new Map<string, LiveUnblinding>();
  /** Operations that finished or ended in this process, by {@link unblindingKey}; not durable, see the module doc. */
  private readonly settled = new Map<string, SettledUnblinding>();
  /** The Unblind child handlers registered on the multiplexor, once a group operation began. */
  groupRoutes: Array<[string, ExchangeRouteHandler]> | null = null;

  constructor(readonly deps: UnblindingDeps) {}

  /** The live operation of one party of `grant`; without `role`, the requester's when this Habery holds both. */
  liveOf(grant: string, role?: UnblindingRole): LiveUnblinding | undefined {
    return role
      ? this.live.get(unblindingKey(grant, role))
      : this.live.get(unblindingKey(grant, "requester")) ?? this.live.get(unblindingKey(grant, "responder"));
  }

  /** The operation of one party of `grant` that finished or ended in this process; without `role`, as {@link liveOf}. */
  settledOf(grant: string, role?: UnblindingRole): SettledUnblinding | undefined {
    return role
      ? this.settled.get(unblindingKey(grant, role))
      : this.settled.get(unblindingKey(grant, "requester")) ?? this.settled.get(unblindingKey(grant, "responder"));
  }

  /** Every live operation, for the module functions that look across parties. */
  liveOps(): LiveUnblinding[] {
    return [...this.live.values()];
  }

  /** Record a consented operation as live, replacing what an earlier one of the same party left behind. */
  begin(op: LiveUnblinding): void {
    this.settled.delete(unblindingKey(op.grant, op.role));
    this.live.set(unblindingKey(op.grant, op.role), op);
    this.deps.owners?.append({ kind: "begun" });
  }

  /** Say that the operation on `grant` changed: to what waits in this runtime, then to the host's sink. */
  changed(grant: string): void {
    this.deps.hby.db.facts.send({ kind: "unblinding", grant });
    this.deps.changes?.push({ kind: "unblinding", id: grant });
  }

  /** Remember how a party's operation on `grant` finished or ended without a live operation to end. */
  remember(grant: string, settled: SettledUnblinding): void {
    this.settled.set(unblindingKey(grant, settled.role), settled);
  }

  /** Whether a live operation for `grant` (or only its party `role`) still holds a message the transport has not taken. */
  owes(grant: string, role?: UnblindingRole): boolean {
    return role
      ? (this.liveOf(grant, role)?.outbox.length ?? 0) > 0
      : this.owes(grant, "requester") || this.owes(grant, "responder");
  }

  /**
   * Take on owed replies and advance every live operation by one step, each bounded by its Grant deadline.
   *
   * @param packets What happened since the last pass; omitted, everything is looked at.
   */
  *processOnce(packets: PacketBatch = PacketBatch.full): Operation<PassResult> {
    const startedAt = this.deps.clock.now();
    // A stored request may be for an identifier that became local, or whose owner was replaced with its habitat.
    if (packets.isFull || packets.has("habitat")) this.deps.unblinds.restoreOwed();
    this.adopt();
    let progressed = false;
    for (const op of [...this.live.values()]) {
      const isLive = this.live.get(unblindingKey(op.grant, op.role)) === op;
      if (!isLive || !op.turn.take()) continue;
      try {
        if (yield* this.advanceOrEnd(op)) progressed = true;
      } finally {
        op.turn.release();
      }
    }
    return { dueAt: nextAfter(startedAt, this.dueTimes()), progressed };
  }

  /** One turn of one operation: end it if its Grant did, step it if it can sign. True when the step changed it. */
  private *advanceOrEnd(op: LiveUnblinding): Operation<boolean> {
    const { deps } = this;
    if (deps.clock.now() >= dueMs(op.expires)) {
      this.end(op, "expired", this.expiry(op));
      return false;
    }
    // A habitat that cannot sign yet waits for its signer; only its Grant deadline ends the operation meanwhile.
    if (!op.hab.canSign()) return false;
    const before = this.state(op);
    try {
      const outcome = yield* race([this.advance(op), this.expired(op)]);
      if (outcome === "expired") this.end(op, "expired", this.expiry(op));
    } catch (error) {
      // A discloser whose presentation closed before it was asked had nothing left to answer; that is not a failure.
      if (op.role === "responder" && deps.hby.db.erpy.get([op.grant])) this.end(op, "unneeded", UNNEEDED);
      else this.end(op, "failed", message(error));
    }
    return this.state(op) !== before;
  }

  /** What a step can change and a next step can go on from; equal before and after a step that only looked. */
  private state(op: LiveUnblinding): string {
    const { phase, outbox, group } = op;
    return [phase, outbox.length, outbox.delivered.length, group?.pending.size, group?.contributed].join();
  }

  /** The times at which an operation, or an owner with an unanswered request, has something to do unprompted. */
  private *dueTimes(): Iterable<number> {
    const { deps } = this;
    for (const op of this.live.values()) {
      yield dueMs(op.expires);
      if (!op.hab.canSign()) continue;
      const { retryAt } = op.outbox;
      if (retryAt !== null) yield retryAt;
      if (op.query) yield op.nextQuery;
      const resendAt = op.group?.resend.nextAt(deps.clock.now(), multiKeyQueryWindow(deps.hby.db, Unblind.Route));
      if (typeof resendAt === "number") yield resendAt;
    }
    for (const owner of deps.unblinds.unblindOwners()) {
      const askAt = owner.dueAt();
      if (askAt !== null) yield askAt;
    }
  }

  /**
   * Take on the replies the owners owe. The discloser has no consent step: an owner that authenticated a
   * peer query for a live Grant its identifier sent holds the operation, and this delivers its reply
   * under the Grant's deadline. Decided from the owners' state, so a restarted process re-answers a
   * repeated query. A request whose Grant has ended is abandoned at once, whether or not its identifier can sign.
   */
  private adopt(): void {
    const { deps } = this;
    for (const owner of deps.unblinds.unblindOwners()) {
      for (const { xid, grant } of owner.awaitingReply()) {
        if (this.live.has(unblindingKey(grant, "responder"))) continue;
        let input, deadline, expires;
        try {
          input = deps.exc.retainedInput(grant);
          deadline = input && deps.exc.exchangeDeadline(input.serder);
          expires = timestampMicros(deadline);
        } catch (error) {
          // Unreadable stored state fails this reply alone; release the owner's approval so it is not retried.
          this.refuse(owner, xid, grant, { role: "responder", state: "failed", reason: message(error) });
          continue;
        }
        if (!input || !deadline || expires === null || deps.clock.now() >= dueMs(expires)) {
          const missing = owner.missingSource(xid);
          const reason = missing ? `${EXPIRED}; ${missing}` : EXPIRED;
          this.refuse(owner, xid, grant, { role: "responder", state: "expired", reason });
          continue;
        }
        this.settled.delete(unblindingKey(grant, "responder"));
        this.live.set(unblindingKey(grant, "responder"), {
          grant,
          xid,
          role: "responder",
          deadline,
          hab: owner.hab,
          owner,
          peer: String(input.serder.sad!.ri),
          expires,
          queryAt: 0,
          nextQuery: 0,
          phase: "proving",
          outbox: new DeliveryOutbox(deps.retry),
          finished: false,
          turn: new OperationTurn(deps.owners),
        });
        this.changed(grant);
      }
    }
  }

  /** End a peer request that no live operation holds. */
  private refuse(owner: Unblind, xid: string, grant: string, settled: SettledUnblinding): void {
    owner.abandon(xid);
    this.remember(grant, settled);
    this.changed(grant);
  }

  /** The reason an operation reached its deadline; a query still waiting for the issuer's anchoring event says so. */
  private expiry(op: LiveUnblinding): string {
    const missing = op.role === "responder" ? op.owner.missingSource(op.xid) : null;
    return missing ? `${EXPIRED}; ${missing}` : EXPIRED;
  }

  /** End a live operation: release the approval, remember why until the process ends, tell the sink. */
  end(op: LiveUnblinding, state: UnblindingEndState, reason: string): void {
    this.release(op);
    this.settled.set(unblindingKey(op.grant, op.role), { role: op.role, state, reason });
    this.changed(op.grant);
  }

  /**
   * End, as abandoned with `reason`, every live Unblind of local group `group` whose party member is `member`.
   * Releasing the approval drops the owner's held query. Returns the Grants ended.
   */
  endBoundToMember(group: string, member: string, reason: string): string[] {
    const bound = [...this.live.values()].filter(op => op.hab.pre === group && op.group?.member.pre === member);
    for (const op of bound) this.end(op, "abandoned", reason);
    return bound.map(op => op.grant);
  }

  /** Grants of the live Unblind operations whose habitat is `pre`. */
  grantsOf(pre: string): string[] {
    return [...new Set([...this.live.values()].filter(op => op.hab.pre === pre).map(op => op.grant))];
  }

  /** Drop the live entry and the owner's approval and frozen messages; delivered bytes stay the peer's. */
  private release(op: LiveUnblinding): void {
    this.live.delete(unblindingKey(op.grant, op.role));
    try {
      op.owner.abandon(op.xid);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
    }
  }

  private finished(op: LiveUnblinding): void {
    this.release(op);
    this.settled.set(unblindingKey(op.grant, op.role), { role: op.role, state: "done" });
    this.changed(op.grant);
  }

  /** Return once the Grant's deadline is reached, so a step that does not return is cut off there. */
  private *expired(op: LiveUnblinding): Operation<"expired"> {
    yield* waitUntil(this.deps.clock, dueMs(op.expires));
    return "expired";
  }

  private setPhase(op: LiveUnblinding, phase: UnblindingPhase): void {
    if (op.phase === phase) return;
    op.phase = phase;
    this.changed(op.grant);
  }

  /**
   * One pass of a group party, in the order of the CLI loop it replaces: take in the members' wrappers, contribute
   * this member's signature once to the frozen body, publish it to the other members, and finish.
   */
  private *stepGroup(op: LiveUnblinding): Operation<"stepped"> {
    const { deps } = this, { owner, xid, grant } = op, g = op.group!, { member, proposer } = g;
    const input = deps.exc.retainedInput(grant);
    if (!input || deps.exc.exchangeDeadline(input.serder) !== op.deadline) throw new ValidationError(CHANGED);
    owner.complete(xid);
    const requester = op.role === "requester", group = deps.group!;
    const send = function*(dest: string, msg: Uint8Array, topic = "credential") {
      op.outbox.enqueue({ src: member.pre!, dest, msg, topic });
    };
    if (!g.started) {
      g.started = true;
      // Accepted wrappers can precede the consent; intake alone never contributed.
      for (const [, parent] of deps.hby.db.exns.getTopItemIter()) {
        const retained = parent.route === groupRoute(op) ? deps.exc.retainedInput(parent.said!) : null;
        if (
          retained?.nests && structural(deps.hby, parent, retained.nests)
          && groupAccepts(deps.hby, op, parent, retained.nests)
        ) {
          g.pending.set(parent.said!, { parent, child: retained.nests[0] });
        }
      }
    }
    if (!requester && member.pre === proposer && !g.contributed && owner.hasPeerQuery(xid)) owner.respond(xid);
    const broadcast = function*(raw: Uint8Array) {
      const child = parseBytes(raw)[0];
      if (!(child?.body instanceof SerderKERI) || child.body.ilk !== (requester ? "qry" : "rpy")) {
        throw new ValidationError("Unexpected local Unblind proposal");
      }
      g.frozen = child.body.raw;
      g.contributed = true;
      yield* group.protocol.dispatch(child, { local: true });
      const route = groupRoute(op);
      const body = multisigExnBody(member.pre!, { route, attrs: { gid: op.hab.pre! } }, child.body, {
        version: Vrsn_2_0,
      });
      const parent = parseBytes(member.endorse(body, { gvrsn: Vrsn_2_0 }))[0];
      parent.nests = [child];
      const proposal = yield* call(() => collectPayload(framePayload(parent)));
      for (const peer of groupSigningMembers(deps.hby, op.hab.pre!)) {
        if (peer !== member.pre) yield* send(peer, proposal, "multisig");
      }
    };
    for (const [said, item] of [...g.pending]) {
      if (g.seen.has(said) || item.parent.pre === member.pre) {
        g.pending.delete(said);
        continue;
      }
      if ((!g.frozen && item.parent.pre !== proposer) || (!requester && !owner.hasPeerQuery(xid))) continue;
      if (!groupAccepts(deps.hby, op, item.parent, [item.child])) {
        g.pending.delete(said);
        g.seen.add(said);
        continue;
      }
      const contribution = owner.contribute(xid, yield* call(() => collectPayload(framePayload(item.child))));
      yield* group.protocol.dispatch(item.child, { local: true });
      if (!g.contributed) yield* broadcast(contribution);
      g.seen.add(said);
      g.pending.delete(said);
    }
    while (owner.outgoing.length) {
      const message = owner.outgoing.pull()!;
      if (message.kin === "sign") {
        if (!g.contributed) yield* broadcast(message.msg);
      } else if (message.kin === "query") g.resend.set(message.msg);
      else if (!g.finished) {
        yield* owner.finish(xid); // Validate exact evidence; no issuer-state admission policy here.
        g.finished = true;
        yield* send(message.dest, message.msg);
      }
    }
    if (requester && owner.complete(xid)) {
      this.setPhase(op, "proving");
      const decision = yield* owner.finish(xid);
      if (decision.kind !== "accept") throw new ValidationError("Updated presentation proofs did not verify");
      return this.finishedStep(op);
    }
    if (!requester && (g.finished || owner.complete(xid))) {
      if (!g.finished) yield* owner.finish(xid);
      return this.finishedStep(op);
    }
    // A threshold query cannot be re-dated by one member: it is resent unchanged, with backoff, while the
    // discloser can still accept it. The operation keeps waiting past that, to its own deadline.
    const now = deps.clock.now();
    if (g.resend.ready(now) && g.resend.fresh(now, multiKeyQueryWindow(deps.hby.db, Unblind.Route))) {
      yield* send(op.peer, g.resend.query!);
      g.resend.sent(now, UNBLIND_QUERY_RESEND_MS);
    }
    return "stepped";
  }

  /** One pass, in the order of the CLI loop it replaces. */
  private *step(op: LiveUnblinding): Operation<"stepped"> {
    if (op.group) return yield* this.stepGroup(op);
    const { deps } = this, { owner, xid, grant } = op;
    const send = function*(dest: string, msg: Uint8Array | (() => Uint8Array)) {
      op.outbox.enqueue({ src: op.hab.pre!, dest, msg });
    };
    const input = deps.exc.retainedInput(grant);
    if (!input || deps.exc.exchangeDeadline(input.serder) !== op.deadline) throw new ValidationError(CHANGED);
    owner.complete(xid); // Rechecks exact live scope and accepted current state; readiness is separate.
    let replied = false;
    while (owner.outgoing.length) {
      const queued = owner.outgoing.pull()!;
      if (queued.kin === "sign") throw new ValidationError("Individual Unblind cannot process group contributions");
      if (queued.kin === "query") op.query = queued.msg;
      else {
        yield* owner.finish(xid); // Validate exact evidence; no issuer-state admission policy here.
        yield* send(queued.dest, queued.msg);
        replied = true;
      }
    }
    if (replied) return this.finishedStep(op);
    // Without a signer the owner kept the request; with one it already queued the reply when the request arrived.
    if (op.role === "responder" && owner.hasPeerQuery(xid)) {
      owner.respond(xid);
      return yield* this.step(op);
    }
    if (op.role === "requester" && owner.complete(xid)) {
      this.setPhase(op, "proving");
      const decision = yield* owner.finish(xid);
      if (decision.kind !== "accept") throw new ValidationError("Updated presentation proofs did not verify");
      return this.finishedStep(op);
    }
    if (op.query && deps.clock.now() >= op.nextQuery) {
      yield* send(op.peer, () => this.current(op));
      op.nextQuery = deps.clock.now() + UNBLIND_QUERY_RESEND_MS;
    }
    return "stepped";
  }

  /**
   * The query to send now: the signed bytes unchanged while they are timely, and a re-dated one
   * (`Unblind.requery`: same frozen request, new `dt`, SAID and signatures) once they are older than the
   * single-key window, which the discloser's KRAM would drop as stale. Re-signing happens only here, inside
   * the consent that began the operation; a registry head that moved since fails the operation instead. A
   * group threshold query cannot be re-dated by one member; group Unblind is not run here.
   */
  private current(op: LiveUnblinding): Uint8Array {
    const now = this.deps.clock.now(), window = singleKeyQueryWindow(this.deps.hby.db, Unblind.Route);
    if (window !== null && now - op.queryAt >= window) {
      op.query = op.owner.requery(op.xid);
      op.queryAt = now;
    }
    return op.query!;
  }

  private finishedStep(op: LiveUnblinding): "stepped" {
    op.finished = true;
    return "stepped";
  }

  /**
   * The delivery the outboxes use. A recipient that is an identifier of this Habery takes the bytes through the
   * ordinary reactor path in process, so the checks a remote delivery meets run too; a local group's members that
   * are not held here are still delivered to.
   */
  private readonly transport: IssuanceDelivery = { deliver: (message) => this.deliverToParty(message) };

  private *deliverToParty(message: DeliveryMessage): Operation<string[]> {
    const { hby, reactor, delivery } = this.deps, recipient = hby.habs.get(message.dest);
    if (!recipient || !reactor) return yield* delivery.deliver(message);
    yield* reactor.processBytes(message.msg);
    const reached = [`local:${recipient.pre}`];
    if (!isLocalGroupHab(hby, recipient)) return reached;
    const member = localGroupMember(hby, recipient.pre!);
    for (const dest of remoteGroupMembers(hby, member, groupSigningMembers(hby, recipient.pre!))) {
      reached.push(...yield* delivery.deliver({ ...message, dest }));
    }
    return reached;
  }

  /** One pass: send what is queued, step only once the queue is empty, send what the step queued. */
  private *advance(op: LiveUnblinding): Operation<"stepped"> {
    const drain = () => op.outbox.drain(this.transport, this.deps.clock);
    const owedBefore = op.outbox.length > 0;
    if (!(yield* drain())) return "stepped";
    if (!op.finished) yield* this.step(op);
    const owedByStep = op.outbox.length > 0;
    const isSent = yield* drain();
    if (isSent && op.finished) this.finished(op);
    // An end counts as reached only once nothing is owed, so an emptied outbox is a change of its own.
    else if (isSent && (owedBefore || owedByStep)) this.changed(op.grant);
    return "stepped";
  }
}

/** The exact live Grant the local party may consent to, with its deadline and role. */
function selectGrant(ops: UnblindingOperations, grant: string, role: UnblindingRole, proposer?: string) {
  const { deps } = ops;
  if (ops.liveOf(grant, role)) throw new ValidationError("Unblind was already begun for this Grant");
  const input = deps.exc.retainedInput(grant);
  if (!input) throw new ValidationError("Unblind requires an authenticated retained Grant");
  const sender = input.serder.pre, recipient = input.serder.sad?.ri;
  const party = role === "requester" ? recipient : sender;
  const hab = typeof party === "string" ? deps.hby.habs.get(party) : undefined;
  if (!hab) throw new ValidationError("Local habitat is not a presentation party");
  if (isLocalGroupHab(deps.hby, hab)) {
    if (!deps.group) throw new ValidationError("This Unblind owner was composed without group collaborators");
    if (!proposer || !groupSigningMembers(deps.hby, hab.pre!).includes(proposer)) {
      throw new ValidationError("Group Unblind requires a current signing member proposer");
    }
  } else if (proposer !== undefined) {
    throw new ValidationError("Individual Unblind has no proposer");
  }
  const deadline = deps.exc.exchangeDeadline(input.serder), expires = timestampMicros(deadline);
  if (!deadline || expires === null) throw new ValidationError("Missing or corrupt presentation deadline");
  if (BigInt(deps.clock.now()) * 1000n >= expires) throw new ValidationError("Original presentation deadline expired");
  return { hab, input, deadline, expires, peer: sender! };
}

/** What a consent produced: the live operation to record (null when nothing remains to do) and what it selected. */
interface Consent {
  op: LiveUnblinding | null;
  begun: UnblindingBegun;
}

function consent(
  ops: UnblindingOperations,
  grant: string,
  role: UnblindingRole,
  options: UnblindingOptions,
): Consent {
  const { deps } = ops, selected = selectGrant(ops, grant, role, options.proposer), { hab } = selected;
  if (role === "responder" && !isLocalGroupHab(deps.hby, hab)) {
    throw new ValidationError("An individual discloser answers an authenticated query without consent");
  }
  if (role === "responder" && deps.hby.db.erpy.get([grant])) {
    // The verifier already answered the presentation, so no query will come: nothing to approve or answer.
    const closed = selected.input.serder;
    const xid = closed.ilk === "xip" ? closed.said! : String(closed.sad!.x);
    ops.remember(grant, { role: "responder", state: "unneeded", reason: UNNEEDED });
    ops.changed(grant);
    return { op: null, begun: { grant, xid, role } };
  }
  const owner = deps.unblinds.unblind(hab), xid = owner.approve(grant, { states: options.states });
  const begun = { grant, xid, role };
  // A current authenticated view needs no empty auxiliary query or new proof writes.
  if (role === "requester" && deps.exc.complete(grant)) {
    const current = deps.exc.verifyGrantProofs(grant, selected.input.nests ?? []);
    if (current === true || typeof current === "object" && current.kind === "accept") {
      owner.abandon(xid);
      ops.remember(grant, { role: "requester", state: "done" });
      ops.changed(grant);
      return { op: null, begun };
    }
  }
  return {
    begun,
    op: {
      grant,
      xid,
      role,
      deadline: selected.deadline,
      hab,
      owner,
      peer: selected.peer,
      expires: selected.expires,
      queryAt: deps.clock.now(),
      nextQuery: 0,
      group: options.proposer ? new GroupUnblind(localGroupMember(deps.hby, hab.pre!), options.proposer) : undefined,
      phase: role === "requester" ? "awaitingReply" : "proving",
      outbox: new DeliveryOutbox(deps.retry),
      finished: false,
      turn: new OperationTurn(deps.owners),
    },
  };
}

/**
 * The disclosee's consent to request the missing proofs for one live Grant: approves the Grant, signs the
 * query over the missing accepted public suffix and records it. Returns after local commit; `processOnce`
 * sends and resends it. A Grant whose proofs are already current reads `done` at once.
 *
 * @throws ValidationError for a Grant that is not live and addressed to a local identifier, a group without a
 * current signing member as proposer, or an Unblind already begun for it.
 */
export function requestUnblind(
  ops: UnblindingOperations,
  grant: string,
  options: UnblindingOptions = {},
): UnblindingBegun {
  const { op, begun } = consent(ops, grant, "requester", options);
  if (op) {
    if (op.group) {
      registerUnblindRoutes(ops);
      // Only the proposer authors the threshold query; the other members contribute to it when it arrives.
      if (op.group.member.pre === options.proposer) op.owner.start(grant);
    } else op.query = op.owner.start(grant);
    ops.begin(op);
    ops.changed(grant);
  }
  return begun;
}

/**
 * A group discloser member's consent to answer a live presentation: approves the Grant, so that this member
 * contributes its signature to the one threshold reply (the proposer authors the reply once the disclosee's
 * authenticated query arrives; the others contribute to it). Returns after local commit; `processOnce` does
 * the rest. An individual discloser needs no consent: its owner answers an authenticated query by itself.
 *
 * @throws ValidationError for an individual identifier, a Grant the group did not send, a proposer that is not a
 * current signing member, or an Unblind already begun.
 */
export function answerUnblind(
  ops: UnblindingOperations,
  grant: string,
  options: UnblindingOptions = {},
): UnblindingBegun {
  const { deps } = ops;
  const { op, begun } = consent(ops, grant, "responder", options);
  if (!op) return begun;
  registerUnblindRoutes(ops);
  ops.begin(op);
  ops.changed(grant);
  return begun;
}

/** The wrapper route an operation's party uses: the disclosee's query, the discloser's reply. */
function groupRoute(op: LiveUnblinding): typeof MULTISIG_QRY_ROUTE | typeof MULTISIG_RPY_ROUTE {
  return op.role === "requester" ? MULTISIG_QRY_ROUTE : MULTISIG_RPY_ROUTE;
}

/** The structure every Unblind child wrapper has, whichever operation it is for. */
function structural(hby: Habery, parent: SerderKERI, children: readonly CesrFrame[]): boolean {
  const child = children[0], body = child?.body, route = parent.route;
  if (
    children.length !== 1 || !(body instanceof SerderKERI) || parent.pvrsn.major !== 2 || parent.pvrsn.minor !== 0
    || (route !== MULTISIG_QRY_ROUTE && route !== MULTISIG_RPY_ROUTE)
  ) return false;
  const requester = route === MULTISIG_QRY_ROUTE, field = requester ? "qry" : "rpy", gid = body.pre;
  const attrs = parent.sad!.a as Record<string, unknown>;
  if (
    !gid || !hby.habs.has(gid) || !groupSigningMembers(hby, gid).includes(parent.pre!) || !attrs
    || Object.keys(attrs).length !== 2 || attrs.gid !== gid || attrs[field] !== body.said
  ) return false;
  const data = body.sad![requester ? "q" : "a"] as { x?: unknown };
  if (
    body.ilk !== field || body.route !== Unblind.Route || body.pvrsn.major !== 2 || body.pvrsn.minor !== 0
    || typeof data?.x !== "string" || (requester && body.sad!.rr !== Unblind.Route)
  ) return false;
  const allowed = requester
    ? ["TransIdxSigGroups", "TransLastIdxSigGroups"]
    : ["TransIdxSigGroups", "BlindedStateQuadruples", "BoundStateSextuples"];
  return (requester || !child.nests?.length)
    && envelopeFromFrame(child).attachmentGroups.every((group) => allowed.includes(group.name.replace(/^Big/, "")));
}

/** Operation-specific acceptance: the group's own transaction, in the direction this party consumes. */
function groupAccepts(hby: Habery, op: LiveUnblinding, parent: SerderKERI, children: readonly CesrFrame[]): boolean {
  if (parent.route !== groupRoute(op) || !structural(hby, parent, children)) return false;
  const body = children[0].body as SerderKERI, requester = op.role === "requester";
  const data = body.sad![requester ? "q" : "a"] as { x?: string };
  return body.pre === op.hab.pre && data?.x === op.xid && (!op.group?.frozen || bytesEqual(op.group.frozen, body.raw));
}

/**
 * Delegate the Unblind child wrappers of `/multisig/qry` and `/multisig/rpy` to this owner, once. The delegation
 * is structural; operation-specific checks run at intake, and stored wrappers are found when an operation starts.
 */
function registerUnblindRoutes(ops: UnblindingOperations): void {
  if (ops.groupRoutes) return;
  const { deps } = ops, mux = deps.group!.mux;
  ops.groupRoutes = [MULTISIG_QRY_ROUTE, MULTISIG_RPY_ROUTE].map((route): [string, ExchangeRouteHandler] => [route, {
    resource: route,
    acceptsNests: true,
    verify: (args) =>
      structural(deps.hby, args.serder, args.nests ?? []) && !args.attachments.length && !args.essrs?.length,
    handle: (args) => {
      for (const op of ops.liveOps()) {
        if (op.group && groupAccepts(deps.hby, op, args.serder, args.nests!)) {
          op.group.pending.set(args.serder.said!, { parent: args.serder, child: args.nests![0] });
        }
      }
    },
  }]);
  for (const [route, handler] of ops.groupRoutes) mux.addChildHandler(route, Unblind.Route, handler);
}

/**
 * Pure read of one Unblind: what finished or ended in this process, the live table, and otherwise what the
 * stores prove for the requester (see the module doc for what a reload loses). A requester's Grant whose
 * proofs are not current and that no live operation holds reads `interrupted`, or `expired` past the Grant
 * deadline; that is a statement, not a write.
 *
 * @throws ValidationError when `grant` is not a Grant a local identifier is the disclosee of, and no
 * operation for it is live or remembered.
 */
export function unblindingStatus(
  ops: UnblindingOperations,
  grant: string,
  party: UnblindingParty = {},
): UnblindingStatus {
  const { deps } = ops, role = chooseParty(deps, grant, party);
  const settled = ops.settledOf(grant, role), live = ops.liveOf(grant, role);
  if (settled) {
    return settled.state === "done"
      ? { state: "done", role: settled.role }
      : { state: settled.state, role: settled.role, reason: settled.reason };
  }
  if (live && !lapsed(deps.clock, live.deadline)) {
    return {
      state: "active",
      role: live.role,
      phase: live.phase,
      deadline: live.deadline,
      ...(live.outbox.failure && { failure: live.outbox.failure }),
    };
  }
  const input = deps.exc.retainedInput(grant), recipient = input?.serder.sad?.ri;
  if (role === "responder" && input && input.serder.pre && deps.hby.habs.has(input.serder.pre)) {
    // A discloser that has not begun (a group member before its answer) reads as not begun, not as an error.
    const lifetime = deps.exc.exchangeDeadline(input.serder);
    return lifetime && lapsed(deps.clock, lifetime)
      ? { state: "expired", role: "responder", reason: EXPIRED }
      : { state: "interrupted", role: "responder", reason: NOT_ANSWERED };
  }
  if (!input || typeof recipient !== "string" || !deps.hby.habs.has(recipient)) {
    throw new ValidationError("No Unblind was begun for this Grant");
  }
  if (deps.exc.complete(grant)) {
    const current = deps.exc.verifyGrantProofs(grant, input.nests ?? []);
    if (current === true || typeof current === "object" && current.kind === "accept") {
      return { state: "done", role: "requester" };
    }
  }
  const deadline = deps.exc.exchangeDeadline(input.serder);
  if (!deadline) throw new ValidationError("No Unblind was begun for this Grant");
  if (lapsed(deps.clock, deadline)) return { state: "expired", role: "requester", reason: EXPIRED };
  return { state: "interrupted", role: "requester", reason: INTERRUPTED };
}

/**
 * The party a read is for: the one asked for, else the Habery's only party, else (it holds both) the requester.
 * Undefined when the Grant is not stored here, so only what is live or remembered answers.
 *
 * @throws ValidationError when `choice` names a party this Habery does not hold.
 */
function chooseParty(deps: UnblindingDeps, grant: string, choice: UnblindingParty): UnblindingRole | undefined {
  const input = deps.exc.retainedInput(grant);
  if (!input) return choice.role;
  const held: UnblindingRole[] = [
    ...(deps.hby.habs.has(String(input.serder.sad?.ri)) ? ["requester" as const] : []),
    ...(input.serder.pre && deps.hby.habs.has(input.serder.pre) ? ["responder" as const] : []),
  ];
  if (choice.role && !held.includes(choice.role)) {
    throw new ValidationError(`This Habery holds no ${choice.role} of this presentation`);
  }
  return choice.role ?? held[0];
}

/** Options for {@link waitForUnblinding}. */
export interface UnblindingWaitOptions extends UnblindingParty {
  /** Wall-clock budget. */
  timeoutMs: number;
}

/** Wait until an Unblind is done or ended, with every message of it sent. */
export interface UnblindingWatch extends UnblindingParty {
  readonly kind: "unblinding";
  readonly ops: UnblindingOperations;
  readonly grant: string;
}

/** Wait until this process has taken an Unblind on, as a discloser does when an authenticated query arrives. */
export interface UnblindingBegunWatch {
  readonly kind: "unblindingBegun";
  readonly ops: UnblindingOperations;
  readonly grant: string;
}

export const UNBLINDING_WATCH: WatchRule<UnblindingWatch, UnblindingStatus> = {
  wakes: {
    // Without a live operation the status is not active, so nothing is waited for: only the owner's own steps count.
    unblinding: (fact, watch) => fact.grant === watch.grant,
  },
  key: ({ grant }) => grant,
  read({ ops, grant, role }) {
    const status = unblindingStatus(ops, grant, { role });
    const isReached = status.state !== "active" && !ops.owes(grant, role);
    return { status, isReached, changesAt: status.state === "active" ? timestampDueMs(status.deadline) : null };
  },
};

export const UNBLINDING_BEGUN_WATCH: WatchRule<UnblindingBegunWatch, boolean> = {
  wakes: {
    unblinding: (fact, watch) => fact.grant === watch.grant,
  },
  key: ({ grant }) => grant,
  read({ ops, grant }) {
    const isBegun = ops.liveOf(grant) !== undefined || ops.settledOf(grant) !== undefined;
    return { status: isBegun, isReached: isBegun };
  },
};

/**
 * Observe until the Unblind is done or ended, or the budget expires. Starts no worker and drives nothing:
 * someone else must call `processOnce`.
 */
export function* waitForUnblinding(
  results: ResultWatcher,
  ops: UnblindingOperations,
  grant: string,
  { timeoutMs, role }: UnblindingWaitOptions,
): Operation<WaitResult<UnblindingStatus>> {
  return yield* results.wait({ kind: "unblinding", ops, grant, role }, timeoutMs);
}

/** Observe until an Unblind on `grant` was taken on here, by consent or by the peer's query. Starts no worker. */
export function* waitForUnblindingBegun(
  results: ResultWatcher,
  ops: UnblindingOperations,
  grant: string,
  { timeoutMs }: UnblindingWaitOptions,
): Operation<WaitResult<boolean>> {
  return yield* results.wait({ kind: "unblindingBegun", ops, grant }, timeoutMs);
}

/**
 * Local abandon: release the approval and frozen messages and read `abandoned` until the process ends. Does
 * not message the peer and does not undo proofs already finished. Does nothing to an Unblind that is already
 * done or ended.
 *
 * @throws ValidationError when no Unblind was begun for `grant`.
 */
export function abandonUnblinding(
  ops: UnblindingOperations,
  grant: string,
  reason = "Abandoned by the user",
  party: UnblindingParty = {},
): void {
  const status = unblindingStatus(ops, grant, party);
  if (status.state !== "active" && status.state !== "interrupted") return;
  const live = ops.liveOf(grant, status.role);
  if (live) ops.end(live, "abandoned", reason);
  else {
    ops.remember(grant, { role: status.role, state: "abandoned", reason });
    ops.changed(grant);
  }
}
