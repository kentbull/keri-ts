/**
 * Runtime-owned operations for single-signature v2 DH issuance.
 *
 * One `IssuanceOperations` owner holds an in-memory table of live operations. The user begins an
 * operation with `beginIssuance`, which signs the Grant, approves the DH exchange, starts the query
 * and records that authorisation in memory. The host's runtime loop (or, in a one-shot CLI, a driver
 * under `withRuntimeWorkers`) then calls `processOnce`, which performs exactly the steps
 * `tufa ipex --issue` performed itself: send the proof support and Grant, deliver DH traffic, resend
 * a freshly dated query each second until DH completes, and once DH completes stage and anchor the registry update (BUP),
 * `finish` the Grant and send the final proof support. Nothing starts an operation or signs except
 * inside an operation the user began while its in-memory authorisation lives.
 *
 * Workflow-contract shape (`app/runtime/workflow-contract.ts`): `beginIssuance` returns after local
 * commit and never waits for the peer; `issuanceStatus` is a pure read; `waitForIssuance` only
 * observes and returns a `WaitResult`; `abandonIssuance` is local.
 *
 * There is no operation store. Status is derived from the protocol stores plus the live table, so a
 * reopened store reads what the stores prove, whatever the process was doing:
 *
 * | stores prove                                                              | status                                   |
 * | ------------------------------------------------------------------------- | ---------------------------------------- |
 * | holder: pending Grant, no root held                                       | `awaitingExchangeConsent`                |
 * | pending Grant past its deadline                                           | `expired`                                |
 * | holder: root held, not committed otherwise; issuer: update accepted       | `active`, `rootRetained` (adopted)       |
 * | group member: root copy received or the custodian's final proof stored    | `active`, `awaitingAnchor` (followed)    |
 * | issuer: pending Grant, update not accepted                                | `interrupted`                            |
 * | root held and the registry committed to another exchange                  | `interrupted`                            |
 * | holder: Grant accepted, no accepted Admit                                 | `active`, `awaitingAdmitConsent`         |
 * | holder: accepted Admit                                                    | `done`, `admitted`                       |
 * | issuer: Grant accepted                                                    | `done`, `issued`                         |
 *
 * Lost on reload, by design: the phases that live only in memory (`exchangingKeys`, `awaitingAnchor`,
 * `proving` read `rootRetained` or `interrupted` afterwards), the `abandoned` and `failed` end states
 * with their reasons (an abandoned holder reads `awaitingExchangeConsent` again, an abandoned issuer
 * `interrupted`, and an abandoned operation whose root and accepted update remain is adopted and
 * completed on the next start; it signs nothing and Admit stays a separate consent), the consent
 * timestamps, and whether the issuer's final proof support was delivered (an issuer whose Grant is
 * accepted reads `done` even if the process ended before that message went out). A Grant the issuer
 * prepared but never began reads `interrupted`, the same as one whose process ended; so does an issuer
 * that ended between staging its registry update and anchoring it (an explicit recovery action for that
 * case is a planned follow-up; until then it needs a new Grant, and a held root nothing committed to is
 * replaced). A wallet that wants any of these keeps them itself from the `ChangeSink`.
 *
 * After a restart the first `processOnce` finds the pending Grants this runtime's identifiers are party
 * to that hold a root and can finish without new key exchange ({@link resumableExchange}) and adopts
 * them: the holder waits for or verifies the issuer's update, an issuer whose update is already
 * accepted finishes. Neither signs: the issuer's update was anchored before the restart, and
 * `Dhke.finish` only proves the held root against the accepted update before the Grant is accepted. A
 * new Grant on a registry that holds an unused root (no update staged or accepted) replaces that root
 * when its exchange retains its own; otherwise the refusal stands. A KERIpy peer keeps the old rule and
 * refuses a second exchange on a registry it holds a root for. The Grant's exchange deadline bounds
 * everything, even a late completion; passing it reads `expired`.
 *
 * The runtime never writes wallet inventory. Completion is pushed to the `ChangeSink` as
 * `{kind: "issuance", id: <grant>}` and the embedder records it.
 *
 * A local group issues and receives through the same table, status and wait: its consent calls and per-operation
 * steps are in `group-issuance.ts` and run inside the same `processOnce`. A group exchange in progress is not
 * resumed after a restart (its frozen coordinator and custodian are not stored): a group pending Grant with no root
 * reads `awaitingExchangeConsent`, and a member consents again with the same call. The custodian that retained the
 * root is adopted once the stores allow it, and a member the group completed without is followed: the same sweep
 * that finds resumable Grants begins the proof-only follow of each group Grant whose custodian's final proof is
 * stored, signing nothing, so a restart begins it again.
 *
 * Collaborators are narrow concrete owners (ADR-0013); no `AgentRuntime`.
 */
import {
  collectPayload,
  concatBytes,
  Counter,
  framePayload,
  parseBytes,
  SerderACDC,
  type SerderKERI,
  type Versionage,
  Vrsn_2_0,
} from "cesr-ts";
import { call, type Operation, race } from "npm:effection@^3.6.0";
import { RegistryAuthor } from "../../acdc/authoring.ts";
import { type DerivedUpdateStore, RegistryCustody } from "../../acdc/custody.ts";
import { Dhke, grantTransactionId, registryUncommitted, resumableExchange } from "../../acdc/dhking.ts";
import { QUERY_RESEND_MS } from "../../acdc/query-resend.ts";
import type { Regery } from "../../acdc/registraring.ts";
import { Deck } from "../../core/deck.ts";
import { KramRefusedError, ValidationError } from "../../core/errors.ts";
import { CREDENTIAL_MAILBOX_TOPIC } from "../../core/mailbox/mailbox-topics.ts";
import { timestampMicros } from "../../time/mod.ts";
import { DELIVERY_WAIT_MS, type Poster, type PosterOutcomes } from "../delivery/forwarding.ts";
import type { ExchangeInput, Exchanger } from "../exchanges/exchanging.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { groupSigningMembers, isLocalGroupHab, localGroupMember } from "../multisig/group-members.ts";
import { remoteGroupMembers } from "../multisig/multisig-messaging.ts";
import type { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import type { Reactor } from "../protocol/reactor.ts";
import {
  type DeliveryFailure,
  type DeliveryMessage,
  DeliveryOutbox,
  type Outbound,
} from "../runtime/delivery-outbox.ts";
import type { RetryPolicy } from "../runtime/retry-backoff.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { type ChangeSink, observeUntil, waitOnClock, type WaitResult } from "../runtime/workflow-contract.ts";
import type { Receiptor, WitnessAuthMap } from "../witness/receipting.ts";
import {
  awaitsGroupProof,
  beginGroupProofFollow,
  deriveGroupCustody,
  type GroupElection,
  GroupIssuance,
  type GroupIssuanceDeps,
  GroupParty,
  type GroupRouteBinding,
  registerGroupRoutes,
  stepGroup,
  storedGroupProof,
} from "./group-issuance.ts";
import { IpexAdmitter } from "./ipex-admitting.ts";
import {
  exchangeWire,
  IpexDiscloser,
  type IssuanceGrantOptions,
  type ProofSupportMark,
  storedExchangeWire,
} from "./ipex-discloser.ts";

/**
 * Milliseconds between the first resends of the issuer query, which the holder may have lost before consenting (a
 * process that ended, or a retained query that outlived its window). A single-signer issuer re-dates every resend
 * (new date, SAID and signatures): the peer's KRAM caches every query it accepts, so an identical resend would be
 * a replay it drops. A group cannot re-date (re-signing needs the members), so it resends the same bytes, doubling
 * this interval up to a cap and stopping once the query is older than the multi-key acceptance window.
 */
export const ISSUANCE_QUERY_RESEND_MS = QUERY_RESEND_MS;

/**
 * Milliseconds between scans of the pending exchange escrow for Grants a restarted process can finish and group
 * Grants whose final proof a member follows. The scan repeats because what makes a Grant resumable can arrive after
 * the restart (an issuer's update accepted once the other members approve it), and a custodian's proof arrives late.
 */
export const ISSUANCE_SWEEP_MS = 5_000;

/** Which side of the exchange the local identifier is. */
export type IssuanceRole = "issuer" | "holder";

/**
 * Which party to read or act for when one Habery holds both sides of a Grant (a host with two tenants). Absent, the
 * Habery's only party is meant; when it holds both, a read answers for the issuer and says so in its `role`.
 */
export interface IssuanceParty {
  role?: IssuanceRole;
}

/** The key of one party's operation on a Grant. */
export function partyKey(grant: string, role: IssuanceRole): string {
  return `${role}:${grant}`;
}

/** Terminal states that are not completion; each carries a reason. */
export type IssuanceEndState = "abandoned" | "interrupted" | "expired" | "failed";

/** Where an active issuance is. Group and holder phases extend this union. */
export type IssuancePhase =
  | "awaitingExchangeConsent"
  | "exchangingKeys"
  | "rootRetained"
  /** Group issuer: the Grant lacks member contributions; the group threshold has not authenticated it. */
  | "awaitingGrantSignatures"
  | "awaitingAnchor"
  | "proving"
  | "awaitingAdmitConsent";

/** A user step an active issuance waits for. Single-signature issuers never wait: `beginIssuance` authorises the anchor. */
export type IssuanceNeed = "exchange" | "admit";

/** Status of one issuance, discriminated on `state`. A pure read. */
export type IssuanceStatus =
  | {
    state: "active";
    role: IssuanceRole;
    phase: IssuancePhase;
    needs?: IssuanceNeed;
    /** The Grant's exchange deadline (ISO 8601), while the exchange is still open. */
    deadline?: string;
    /** Present while a delivery is failing and being retried with a doubling delay. */
    failure?: DeliveryFailure;
  }
  | { state: "done"; role: IssuanceRole; phase: "issued" | "admitted" }
  | {
    state: IssuanceEndState;
    role: IssuanceRole;
    reason: string;
    /** On `expired`: the Grant's exchange deadline (ISO 8601) that passed. */
    deadline?: string;
  };

/** Delivery of signed bytes; resolves once the transport reports an outcome and throws when it failed. */
export interface IssuanceDelivery {
  /** `topic` defaults to the credential mailbox topic; group members coordinate on `multisig`. */
  deliver(message: DeliveryMessage): Operation<string[]>;
}

/**
 * Adapt a `Poster`; its delivery worker must be running (a one-shot CLI runs it under `withRuntimeWorkers`).
 * Bytes that end in a counterparty exchange (the message names its `sender`) go behind that sender's key state
 * ({@link Poster.sendExchange}), at the genus of the final frame. Otherwise a wire of several complete messages
 * (proof support plus Grant) goes as one ordered stream, which mailbox forwarding needs; a single message goes as
 * an ordinary send, which is what a direct peer's query route expects.
 */
export function posterDelivery(
  postman: Pick<Poster, "send" | "sendStream" | "sendExchange" | "wait">,
): IssuanceDelivery {
  return {
    *deliver({ src, dest, msg, topic = CREDENTIAL_MAILBOX_TOPIC, sender }) {
      const event = { src, dest, topic };
      const frames = parseBytes(msg), last = frames[frames.length - 1];
      const outcomes: PosterOutcomes = new Deck();
      if (sender && last) {
        postman.sendExchange(
          { ...event, sender, genus: last.gvrsn ?? last.body.gvrsn ?? last.body.pvrsn, msgs: [msg] },
          outcomes,
        );
      } else if (frames.length > 1) postman.sendStream({ ...event, msgs: [msg] }, outcomes);
      else postman.send({ ...event, msg }, outcomes);
      const outcome = yield* postman.wait(outcomes, DELIVERY_WAIT_MS);
      if (outcome.kin !== "sent") throw outcome.error;
      return outcome.deliveries;
    },
  };
}

/** Collaborators of an Admit: everything that needs no DH owner, so a host without per-identifier owners can admit. */
export interface AdmitDeps {
  readonly hby: Habery;
  /** Registry environment; only its public `store` is read here. */
  readonly rgy: Pick<Regery, "store">;
  readonly exc: Exchanger;
  /** Receipt collector for an anchored Admit; its genus selects the witness protocol version. */
  readonly receiptor: Receiptor;
  /** Local intake of what this identifier signs. */
  readonly reactor: Pick<Reactor, "processBytes">;
  readonly protocol: Pick<ProtocolProcessor, "processEscrowsOnce" | "dispatch">;
  readonly delivery: IssuanceDelivery;
  /** Same clock the exchanger and DH owners were composed with. */
  readonly clock: RuntimeClock;
  readonly changes?: ChangeSink;
}

/** Narrow collaborators of the issuance owner. Hosts adapt their runtime to this once. */
export interface IssuanceDeps extends AdmitDeps {
  /** Registry environment; `rgy.store` is the public registry store. */
  readonly rgy: Regery;
  /** Per-identifier DH owners (`runtime.ipex`), so several identifiers can issue on one runtime. */
  readonly dhkes: { dhke(hab: Hab): Dhke };
  /** Non-secret derivation coordinates of blinded registry updates. */
  readonly derived: DerivedUpdateStore;
  /** Delivery retry delays; {@link DEFAULT_RETRY_POLICY} when absent. */
  readonly retry?: Readonly<RetryPolicy>;
  /** Milliseconds between issuer query resends; {@link ISSUANCE_QUERY_RESEND_MS} when absent. */
  readonly queryResendMs?: number;
  /** Collaborators of group issuance; absent, this owner issues and holds as an individual only. */
  readonly group?: GroupIssuanceDeps;
}

/** One operation the user began or adopted; exists only while it is live in this process. */
export interface LiveIssuance {
  /** SAID of the Grant exchange. */
  readonly grant: string;
  /** DH transaction id; differs from the Grant SAID for a Grant that continues an earlier exchange. */
  readonly xid: string;
  readonly role: IssuanceRole;
  /** The Grant's original exchange deadline (ISO 8601). */
  deadline: string | null;
  readonly hab: Hab;
  readonly dh: Dhke;
  readonly peer: string;
  readonly registry: string;
  /** Null while a group issuer's Grant lacks member contributions: KRAM fixes the lifetime once the group authenticates it. */
  expires: bigint | null;
  /** Issuer only: what the loop sends and anchors. Absent for a holder. */
  readonly issuer?: {
    readonly credential: SerderACDC;
    /** Grant body and nested disclosure, the input of proof support. */
    readonly raw: Uint8Array;
    readonly grantWire: Uint8Array;
    /** The latest signed DH query; null once DH is complete (a completed issuer after a restart). */
    query: Uint8Array | null;
    /** Transient witness codes for the anchor. */
    readonly auths?: WitnessAuthMap;
    sent: boolean;
    /**
     * What the Grant send's proof support carried, so the support sent after proving carries only what accepted
     * state gained since. Null for an operation rebuilt after a restart, which sends that support whole.
     */
    supportMark: ProofSupportMark | null;
    nextQuery: number;
  };
  /** Group party state, for an operation of a local group; such an operation has no {@link issuer} part. */
  readonly group?: GroupIssuance;
  phase: IssuancePhase;
  /** Signed bytes the steps decided to send and delivery has not yet taken; a member briefly offline is retried. */
  readonly outbox: DeliveryOutbox;
  /** The steps are done; the operation ends once the outbox is empty. */
  finished: boolean;
  /** A step is running; overlapping `processOnce` calls skip it. */
  busy: boolean;
}

/** How long delivery failures may last on an operation that has no Grant deadline yet before it ends `failed`. */
export const ISSUANCE_RETRY_BOUND_MS = 600_000;

/** What `beginIssuance` selected. */
export interface IssuanceBegun {
  grant: string;
  xid: string;
}

/** A fresh credential and how its Grant is addressed; the issuer is its registry's identifier. */
export interface GrantDraft {
  credential: SerderACDC;
  options: IssuanceGrantOptions;
}

/** A Grant taken into local pending issuance and the wire a host may deliver or file itself. */
export interface PreparedGrant {
  grant: string;
  wire: Uint8Array;
}

const EXPIRED = "The selected Grant reached its original exchange deadline";
const EXPIRED_LATE =
  "The selected Grant reached its original exchange deadline after the issuer's registry update arrived; a Grant is completed only while live, so ask the issuer for a new Grant";
const RESTARTED =
  "No live issuance holds this Grant: the process that began it ended before the registry update was anchored (or it was never begun); nothing was signed since. Begin the Grant, or a new one: its key exchange replaces any unused root";
const COMMITTED =
  "The process that ended a key exchange left a staged or accepted registry update that this Grant can no longer complete, and the registry cannot take another key exchange";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A Grant a restarted process can finish without a new key exchange. */
interface Resumable {
  hab: Hab;
  grant: string;
  role: IssuanceRole;
}

/** A pending group Grant the local member follows to the custodian's stored proof, under the proof's election. */
interface ProofFollow extends Resumable {
  election: GroupElection;
}

/** What one sweep of the pending exchange escrow finds. */
interface SweptGrants {
  resumable: Resumable[];
  follows: ProofFollow[];
}

/** What an operation that ended in this process reports until the process ends. */
interface EndedIssuance {
  role: IssuanceRole;
  state: IssuanceEndState;
  reason: string;
  /** On `expired`: the Grant deadline that passed. */
  deadline?: string;
}

/**
 * The live operations table and its driver. One per host runtime; every identifier of that runtime may
 * issue through it. Only `processOnce` performs work, and only for operations in
 * {@link IssuanceOperations.live}.
 */
export class IssuanceOperations {
  /** Operations live in this process, by {@link partyKey}. Read them through {@link liveOf}. */
  private readonly live = new Map<string, LiveIssuance>();
  /** Operations that ended in this process with their reasons, by {@link partyKey}; not durable, see the module doc. */
  private readonly ended = new Map<string, EndedIssuance>();
  readonly discloser: IpexDiscloser;
  /** The DH child handlers this owner registered on the multiplexor, once a group operation began. */
  groupRoutes: GroupRouteBinding[] | null = null;
  /** When the next scan for resumable Grants is due (host clock, ms); 0 until the first pass. */
  private nextSweep = 0;
  /** Grants a scan found resumable and adoption refused; they are not tried again in this process. */
  private readonly refused = new Set<string>();
  /** Grants an earlier process left resumable: each is adopted once, or dropped. */
  private stale: Resumable[] = [];

  constructor(readonly deps: IssuanceDeps) {
    this.discloser = new IpexDiscloser(deps.hby, deps.rgy.store, deps.exc, deps.receiptor);
  }

  /** The live operation of one party of `grant`; without `role`, the issuer's when this Habery holds both. */
  liveOf(grant: string, role?: IssuanceRole): LiveIssuance | undefined {
    return role
      ? this.live.get(partyKey(grant, role))
      : this.live.get(partyKey(grant, "issuer")) ?? this.live.get(partyKey(grant, "holder"));
  }

  /** The operation of one party of `grant` that ended in this process; without `role`, as {@link liveOf}. */
  endedOf(grant: string, role?: IssuanceRole): EndedIssuance | undefined {
    return role
      ? this.ended.get(partyKey(grant, role))
      : this.ended.get(partyKey(grant, "issuer")) ?? this.ended.get(partyKey(grant, "holder"));
  }

  /** Every live operation, for the module functions that look across parties. */
  liveOps(): LiveIssuance[] {
    return [...this.live.values()];
  }

  /** Record a consented operation as live, replacing what an earlier one of the same party left behind. */
  begin(op: LiveIssuance): void {
    this.ended.delete(partyKey(op.grant, op.role));
    this.live.set(partyKey(op.grant, op.role), op);
  }

  /** Remember how a party's operation on `grant` ended without a live operation to end. */
  remember(grant: string, ended: EndedIssuance): void {
    this.ended.set(partyKey(grant, ended.role), ended);
  }

  /** Whether a pass has work: a live operation, an adoption still owed, or a sweep of the pending Grants is due. */
  active(): boolean {
    return this.live.size > 0 || this.stale.length > 0 || this.deps.clock.now() >= this.nextSweep;
  }

  /**
   * Advance every live operation by one pass. Each pass is bounded by the operation's Grant deadline.
   * Every {@link ISSUANCE_SWEEP_MS} a pass also scans the pending exchange escrow once ({@link sweptGrants}): it
   * adopts the Grants the stores prove resumable and begins the proof-only follow of the group Grants whose
   * custodian's proof is stored. Neither signs nor sends anything.
   */
  *processOnce(): Operation<void> {
    if (this.deps.clock.now() >= this.nextSweep) {
      this.nextSweep = this.deps.clock.now() + ISSUANCE_SWEEP_MS;
      const known = new Set(this.stale.map(({ grant, role }) => partyKey(grant, role)));
      const swept = sweptGrants(this.deps, (grant, role) => {
        const key = partyKey(grant, role);
        return this.live.has(key) || known.has(key) || this.refused.has(key) || this.ended.has(key);
      });
      this.stale.push(...swept.resumable);
      for (const found of swept.follows) this.follow(found);
    }
    for (const found of [...this.stale]) {
      if (yield* this.settle(found)) this.stale.splice(this.stale.indexOf(found), 1);
    }
    for (const op of [...this.live.values()]) {
      if (op.busy || this.live.get(partyKey(op.grant, op.role)) !== op) continue;
      op.busy = true;
      try {
        const left = op.expires === null ? null : op.expires - BigInt(this.deps.clock.now()) * 1000n;
        if (left !== null && left <= 0n) this.end(op, "expired", EXPIRED);
        // A habitat that cannot sign yet waits for its signer; only its Grant deadline ends the operation meanwhile.
        // A proof-only follow signs nothing, so it proceeds without one.
        else if (!op.hab.canSign() && op.group?.mode !== "proofOnly") continue;
        else if (
          (yield* race([this.advance(op), ...(left === null ? [] : [this.timer(Number(left) / 1000)])])) === "expired"
        ) this.end(op, "expired", EXPIRED);
      } catch (error) {
        this.end(op, "failed", message(error));
      } finally {
        op.busy = false;
      }
    }
  }

  /** End a live operation: release its DH approval, remember why until the process ends, tell the sink. */
  end(op: LiveIssuance, state: IssuanceEndState, reason: string): void {
    this.release(op);
    const deadline = state === "expired" ? op.deadline : null;
    this.ended.set(partyKey(op.grant, op.role), { role: op.role, state, reason, ...(deadline && { deadline }) });
    this.deps.changes?.push({ kind: "issuance", id: op.grant });
  }

  /**
   * End, as abandoned with `reason`, every live operation of local group `group` whose party member or frozen
   * DH custodian is `member`. Releasing the approval drops the DH owner's held query. Returns the Grants ended.
   */
  endBoundToMember(group: string, member: string, reason: string): string[] {
    const bound = [...this.live.values()].filter(op =>
      op.group?.party.group.pre === group
      && (op.group.party.member.pre === member || op.group.party.custodian === member)
    );
    for (const op of bound) this.end(op, "abandoned", reason);
    return bound.map(op => op.grant);
  }

  /** Grants of the live operations, and of those found resumable and not yet adopted, whose habitat is `pre`. */
  grantsOf(pre: string): string[] {
    const grants = [...this.live.values()].filter(op => op.hab.pre === pre).map(op => op.grant);
    for (const found of this.stale) if (found.hab.pre === pre) grants.push(found.grant);
    return [...new Set(grants)];
  }

  /** Drop the live entry and the DH approval; a missing approval means the owner already closed. */
  private release(op: LiveIssuance): void {
    this.live.delete(partyKey(op.grant, op.role));
    try {
      op.dh.abandon(op.xid);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
    }
  }

  /**
   * Adopt one Grant an earlier process left resumable, without signing: the holder waits for or verifies the
   * update, an issuer whose update is already accepted finishes. A Grant the exchange can no longer resume is
   * dropped and reads from the stores. False means the Keeper is locked and the Grant is retried.
   */
  private *settle(found: Resumable): Operation<boolean> {
    const key = partyKey(found.grant, found.role);
    if (this.live.has(key)) return true;
    try {
      found.hab.mgr.requireRegistryRootAccess();
    } catch (error) {
      if (error instanceof ValidationError) return false;
      throw error;
    }
    // Another operations table over this runtime reached the Grant first (a command's own, beside the host's).
    if (this.deps.dhkes.dhke(found.hab).holds(found.grant)) {
      this.refused.add(key);
      return true;
    }
    try {
      yield* this.adopt(found);
    } catch (error) {
      this.refused.add(key);
      // A refusal means the stores no longer prove it resumable and status reads from them; anything else is
      // this Grant's failure alone and must not stop the other operations.
      if (!(error instanceof ValidationError)) {
        this.ended.set(key, { role: found.role, state: "failed", reason: message(error) });
        this.deps.changes?.push({ kind: "issuance", id: found.grant });
      }
    }
    return true;
  }

  /**
   * Begin the proof-only follow a sweep found, under the stored proof's election; it signs nothing, so it needs no
   * unlocked Keeper. A refusal means the stores no longer support it: the Grant then reads from them and is not tried
   * again in this process. Any other failure is this Grant's alone and ends it `failed`, as for an adoption.
   */
  private follow(found: ProofFollow): void {
    const key = partyKey(found.grant, found.role);
    try {
      beginGroupProofFollow(this, found.grant, found.role, found.election.coordinator.said);
    } catch (error) {
      this.refused.add(key);
      if (!(error instanceof ValidationError)) {
        this.ended.set(key, { role: found.role, state: "failed", reason: message(error) });
        this.deps.changes?.push({ kind: "issuance", id: found.grant });
      }
    }
  }

  /** Rebuild the live entry of a resumable Grant from the stored Grant and the held roots. */
  private *adopt({ hab, grant, role }: Resumable): Operation<void> {
    const group = isLocalGroupHab(this.deps.hby, hab);
    const { retained, credential, deadline, expires } = selectGrant(this, hab, grant, role, group);
    if (group) {
      this.adoptGroup(hab, grant, role, retained);
      return;
    }
    const wires = role === "issuer" ? yield* grantWires(retained) : null;
    const dh = this.deps.dhkes.dhke(hab), xid = dh.resume(grant);
    this.ended.delete(partyKey(grant, role));
    this.live.set(partyKey(grant, role), {
      grant,
      xid,
      role,
      deadline,
      hab,
      dh,
      peer: wires ? retained.serder.sad!.ri as string : retained.serder.pre!,
      registry: credential.regid!,
      expires,
      issuer: wires ? { credential, ...wires, query: null, sent: true, supportMark: null, nextQuery: 0 } : undefined,
      phase: "rootRetained",
      outbox: new DeliveryOutbox(this.deps.retry),
      finished: false,
      busy: false,
    });
    this.deps.changes?.push({ kind: "issuance", id: grant });
  }

  /**
   * Adopt a group custodian's completed exchange after a restart, signing nothing: the coordinator and custodian
   * the exchange was frozen with are derived from the stores ({@link deriveGroupCustody}), the holder's root is
   * already held, and the group steps finish the Grant against the accepted update. The only signature is the
   * endorsement of the public proof wrapper the original consent already covers.
   */
  private adoptGroup(hab: Hab, grant: string, role: IssuanceRole, retained: ExchangeInput): void {
    const election = deriveGroupCustody(this.deps, hab, grant)!;
    const party = GroupParty.resolve(this.deps, hab, election.coordinator.said);
    const group = new GroupIssuance(party, role, retained.serder, retained.nests ?? [], { mode: "resumed" });
    const dh = this.deps.dhkes.dhke(hab), xid = dh.resume(grant, party);
    this.ended.delete(partyKey(grant, role));
    this.live.set(partyKey(grant, role), this.liveGroup(group, dh, xid, "rootRetained"));
    this.deps.changes?.push({ kind: "issuance", id: grant });
  }

  /** The live entry of a group operation; its lifetime is the Grant's once KRAM has accepted it, else unknown. */
  private liveGroup(group: GroupIssuance, dh: Dhke, xid: string, phase: IssuancePhase): LiveIssuance {
    const deadline = this.deps.exc.exchangeDeadline(group.grant), expires = deadline ? timestampMicros(deadline) : null;
    return {
      grant: group.said,
      xid,
      role: group.role,
      deadline,
      hab: group.party.group,
      dh,
      peer: group.peer,
      registry: group.registry,
      expires,
      group,
      phase,
      outbox: new DeliveryOutbox(),
      finished: false,
      busy: false,
    };
  }

  private *timer(milliseconds: number): Operation<"expired"> {
    yield* waitOnClock(this.deps.clock, milliseconds);
    return "expired";
  }

  /**
   * The delivery the outboxes use. A recipient that is an identifier of this Habery takes the bytes through the
   * ordinary reactor path, so the checks a remote delivery meets run too; for a local group its members that are
   * not held here are still delivered to, each through the host's delivery.
   */
  private readonly transport: IssuanceDelivery = { deliver: (message) => this.deliverToParty(message) };

  private *deliverToParty(message: DeliveryMessage): Operation<string[]> {
    const { hby, reactor, delivery } = this.deps, recipient = hby.habs.get(message.dest);
    if (!recipient) return yield* delivery.deliver(message);
    yield* reactor.processBytes(message.msg);
    const reached = [`local:${recipient.pre}`];
    if (!isLocalGroupHab(hby, recipient)) return reached;
    const member = localGroupMember(hby, recipient.pre!);
    for (const dest of remoteGroupMembers(hby, member, groupSigningMembers(hby, recipient.pre!))) {
      reached.push(...yield* delivery.deliver({ ...message, dest }));
    }
    return reached;
  }

  /**
   * Queue signed bytes for delivery from the identifier that signed them. Steps decide what to send; {@link drain}
   * sends it, so a member that is briefly offline delays the operation instead of ending it.
   */
  enqueue(op: LiveIssuance, message: Outbound): void {
    op.outbox.enqueue(message);
  }

  /**
   * Deliver the queued messages in order. A failure keeps the message and schedules a retry with a doubling delay;
   * it ends the operation only where nothing else bounds it: the Grant deadline ends one that has it, and failures
   * lasting {@link ISSUANCE_RETRY_BOUND_MS} end one that has none yet. True when the outbox is empty.
   */
  private *drain(op: LiveIssuance): Operation<boolean> {
    return yield* op.outbox.drain(
      this.transport,
      this.deps.clock,
      op.expires === null ? this.deps.retry?.boundMs ?? ISSUANCE_RETRY_BOUND_MS : undefined,
    );
  }

  /** One pass: send what is queued, step only once the queue is empty, send what the step queued. */
  private *advance(op: LiveIssuance): Operation<"stepped"> {
    if (!(yield* this.drain(op))) return "stepped";
    if (!op.finished) yield* this.step(op);
    if ((yield* this.drain(op)) && op.finished) {
      this.release(op);
      this.deps.changes?.push({ kind: "issuance", id: op.grant });
    }
    return "stepped";
  }

  /** Record a phase change of a live operation and tell the sink; the group steps call it too. */
  setPhase(op: LiveIssuance, phase: IssuancePhase): void {
    if (op.phase === phase) return;
    op.phase = phase;
    this.deps.changes?.push({ kind: "issuance", id: op.grant });
  }

  /**
   * Record one group operation the user consented to ({@link approveGroupIssuance},
   * {@link approveGroupIssuanceExchange}), or a proof-only follow, which needs no consent ({@link beginGroupProofFollow},
   * begun by the sweep or by {@link followGroupIssuanceProof}). A holder approves DH here, with its
   * consent; an issuer approves once the group has authenticated the Grant.
   */
  beginGroup(group: GroupIssuance): IssuanceBegun {
    const { deps } = this, { party } = group;
    registerGroupRoutes(this);
    const dh = deps.dhkes.dhke(party.group);
    // A holder approves DH with its consent; an issuer approves once the group has authenticated the Grant.
    const holder = group.role === "holder" && group.mode !== "proofOnly";
    const xid = holder ? dh.approve(group.said, party) : group.xid;
    group.approved = holder;
    const phase = group.mode === "proofOnly"
      ? "awaitingAnchor"
      : group.role === "issuer"
      ? "awaitingGrantSignatures"
      : "exchangingKeys";
    this.ended.delete(partyKey(group.said, group.role));
    this.live.set(partyKey(group.said, group.role), this.liveGroup(group, dh, xid, phase));
    deps.changes?.push({ kind: "issuance", id: group.said });
    return { grant: group.said, xid };
  }

  /** Whether a live operation for `grant` (or only its party `role`) still holds a message the transport has not taken. */
  owes(grant: string, role?: IssuanceRole): boolean {
    return role
      ? (this.liveOf(grant, role)?.outbox.length ?? 0) > 0
      : this.owes(grant, "issuer") || this.owes(grant, "holder");
  }

  /** One pass of the issuer loop, in the order of the CLI loop it replaces. */
  private *step(op: LiveIssuance): Operation<"stepped"> {
    if (op.group) {
      op.finished = yield* stepGroup(this, op);
      return "stepped";
    }
    const issuer = op.issuer;
    if (issuer && !issuer.sent) {
      this.enqueue(op, {
        src: op.hab.pre!,
        dest: op.peer,
        msg: concatBytes(this.discloser.proofSupport(issuer.raw, op.hab), issuer.grantWire),
      });
      issuer.supportMark = this.discloser.proofSupportMark(issuer.raw, op.hab);
      issuer.sent = true;
    }
    while (op.dh.outgoing.length) {
      const queued = op.dh.outgoing.pull()!;
      if (queued.kin === "sign") throw new ValidationError("Individual issuance cannot process group contributions");
      this.enqueue(op, { src: op.hab.pre!, dest: queued.dest, msg: queued.msg });
    }
    if (!op.dh.complete(op.xid)) {
      if (issuer?.query && this.deps.clock.now() >= issuer.nextQuery) {
        this.enqueue(op, { src: op.hab.pre!, dest: op.peer, msg: () => this.renewed(op, issuer) });
        issuer.nextQuery = this.deps.clock.now() + (this.deps.queryResendMs ?? ISSUANCE_QUERY_RESEND_MS);
      }
    } else if (issuer) yield* this.finish(op, issuer);
    else yield* this.receive(op);
    return "stepped";
  }

  /**
   * The query to resend now, signed afresh (`Dhke.requery`: same keys and scope, new `dt`, SAID and signatures).
   * An unchanged resend is a KRAM replay once the peer has accepted the original, so it can never reach a peer
   * that lost it; a new query is timely whatever window the peer runs. Re-signing happens only here, inside the
   * live authorisation that began the operation; with the Keeper locked the last query goes again unchanged. A
   * group threshold query cannot be re-dated by one member; group issuance is not run here.
   */
  private renewed(op: LiveIssuance, issuer: NonNullable<LiveIssuance["issuer"]>): Uint8Array {
    try {
      op.hab.mgr.requireRegistryRootAccess();
    } catch (error) {
      if (error instanceof ValidationError) return issuer.query!;
      throw error;
    }
    issuer.query = op.dh.requery(op.xid);
    return issuer.query;
  }

  /**
   * Holder, DH complete: wait for the issuer's registry update, then verify it and finish the Grant. The
   * issuance is then complete but for the holder's separate Admit consent.
   */
  private *receive(op: LiveIssuance): Operation<void> {
    if (this.deps.rgy.store.headEvent(op.registry)?.ilk === "rip") return this.setPhase(op, "rootRetained");
    this.setPhase(op, "proving");
    yield* op.dh.finish(op.xid);
    if (!this.deps.exc.complete(op.grant)) throw new ValidationError("Issued Grant remains unaccepted");
    op.finished = true;
  }

  /** DH is complete: stage and anchor the BUP under the live authorisation, finish the Grant, send proof support. */
  private *finish(op: LiveIssuance, issuer: NonNullable<LiveIssuance["issuer"]>): Operation<void> {
    const { rgy, receiptor, derived } = this.deps;
    // An accepted update means a restart came after the anchor: never stage a second one. `Dhke.finish` below
    // proves the head opens this credential as issued against the held root, or the issuance fails.
    if (rgy.store.headEvent(op.registry)?.ilk === "rip") {
      this.setPhase(op, "awaitingAnchor");
      const reg = rgy.regs.get(op.registry)!;
      const custody = new RegistryCustody({ hby: this.deps.hby, hab: op.hab, registry: rgy.store, store: derived });
      const author = new RegistryAuthor(rgy, receiptor, custody);
      const { event } = author.stage(reg, issuer.credential, "issued", { auths: issuer.auths });
      yield* author.anchor(reg, event, issuer.auths);
    }
    this.setPhase(op, "proving");
    yield* op.dh.finish(op.xid);
    if (!this.deps.exc.complete(op.grant)) throw new ValidationError("Issued Grant remains unaccepted");
    // The Grant send already carried the support; proving added the anchoring event and the registry update.
    const support = issuer.supportMark
      ? this.discloser.proofSupportSince(issuer.raw, op.hab, issuer.supportMark)
      : this.discloser.proofSupport(issuer.raw, op.hab);
    this.enqueue(op, { src: op.hab.pre!, dest: op.peer, msg: support });
    op.finished = true;
  }
}

/** Whether the clock has reached a Grant deadline in microseconds since the epoch. */
function reached(clock: RuntimeClock, expires: bigint | null): boolean {
  return expires !== null && BigInt(clock.now()) * 1000n >= expires;
}

/**
 * Refuse a Grant whose exchange deadline has passed with the KRAM lifetime refusal that names that deadline,
 * so a caller learns why the Grant can no longer be acted on rather than that it is unknown. The deadline
 * outlives the Grant's KRAM cache row and its ejection from escrow ({@link Exchanger.exchangeExpiry}). Returns
 * when the Grant has no known deadline or is still inside it; the caller then raises its own refusal.
 *
 * @throws KramRefusedError (reason `lifetime`) once the deadline has passed.
 */
function refuseLapsedGrant(deps: IssuanceDeps, grant: string): void {
  const deadline = deps.exc.exchangeExpiry(grant);
  if (deadline && reached(deps.clock, timestampMicros(deadline))) {
    throw new KramRefusedError(grant, { kind: "drop", reason: "lifetime", deadline });
  }
}

/**
 * Whether a restarted process can complete this Grant without a new key exchange: it is pending inside its
 * deadline, `hab` is the party `role` names, and {@link resumableExchange} finds the roots. An issuer
 * additionally needs its update already accepted; one that is not anchored cannot be resumed, since the
 * anchor would be signed after the restart. A pure read of stores.
 */
function resumable(deps: IssuanceDeps, hab: Hab, grant: string, role: IssuanceRole): boolean {
  // A group exchange resumes only on the member the stores show to be its custodian.
  if (isLocalGroupHab(deps.hby, hab) && !deriveGroupCustody(deps, hab, grant)) return false;
  const scope = resumableExchange({ hab, exc: deps.exc }, grant);
  if (!scope || (scope.issuer === hab.pre) !== (role === "issuer")) return false;
  return role === "holder" || scope.registries.every((r) => deps.rgy.store.headEvent(r)?.ilk === "bup");
}

/** The v2 Grant behind `grant` and the local parties to it, or null when it is not a Grant this runtime is party to. */
function grantParties(hby: Habery, grant: string) {
  const db = hby.db, serder = db.exns.get([grant]) ?? db.epse.get([grant]);
  if (!serder || serder.said !== grant || serder.route !== "/ipex/grant" || serder.pvrsn.major < 2) return null;
  const sender = serder.pre, recipient = serder.sad?.ri;
  const issuer = typeof sender === "string" ? hby.habs.get(sender) : undefined;
  const holder = typeof recipient === "string" ? hby.habs.get(recipient) : undefined;
  return issuer || holder ? { serder, issuer, holder } : null;
}

/**
 * One scan of the pending exchange escrow, made every {@link ISSUANCE_SWEEP_MS}: each local party of a pending Grant
 * that `skip` does not exclude (the owner skips what it holds live, ended, refused or already found) is either
 * resumable, or a group member that follows the custodian's stored proof ({@link followable}). A pure read.
 */
function sweptGrants(deps: IssuanceDeps, skip: (grant: string, role: IssuanceRole) => boolean): SweptGrants {
  const swept: SweptGrants = { resumable: [], follows: [] };
  for (const [[grant]] of [...deps.hby.db.epse.getTopItemIter()]) {
    const parties = grantParties(deps.hby, grant);
    if (!parties) continue;
    for (const [hab, role] of [[parties.issuer, "issuer"], [parties.holder, "holder"]] as const) {
      if (!hab || skip(grant, role)) continue;
      if (resumable(deps, hab, grant, role)) {
        swept.resumable.push({ hab, grant, role });
        continue;
      }
      const election = followable(deps, hab, grant, role, parties.serder);
      if (election) swept.follows.push({ hab, grant, role, election });
    }
  }
  return swept;
}

/**
 * The election under which the local member of group `hab` follows `grant` to its final proof, or null: the party's
 * side is not complete, the Grant is inside its exchange deadline, and the custodian's proof is stored
 * ({@link storedGroupProof}). Only the proof decides it, never the member's weight: a member that should sign is not
 * followed, because the proof exists only once the key exchange no longer wants any signature.
 */
function followable(
  deps: IssuanceDeps,
  hab: Hab,
  grant: string,
  role: IssuanceRole,
  serder: SerderKERI,
): GroupElection | null {
  if (!isLocalGroupHab(deps.hby, hab) || partyComplete(deps, grant, role)) return null;
  const deadline = deps.exc.exchangeDeadline(serder), expires = deadline ? timestampMicros(deadline) : null;
  if (expires === null || reached(deps.clock, expires)) return null;
  return storedGroupProof(deps, hab, grant);
}

/** The terminal reading of a pending Grant no process can complete: ended by a restart, or by another exchange. */
function orphaned(deps: IssuanceDeps, hab: Hab, grant: string): ["interrupted", string] {
  const credential = deps.exc.retainedInput(grant)?.nests?.[0]?.body;
  const registry = credential instanceof SerderACDC ? credential.regid : undefined;
  if (registry && hab.mgr.hasRegistryRoot(hab.pre!, registry) && !registryUncommitted(deps.rgy.store, registry)) {
    return ["interrupted", COMMITTED];
  }
  return ["interrupted", RESTARTED];
}

/**
 * Sign a fresh Grant for `credential` and take it into local pending issuance
 * without approving DH or generating a root. A host may deliver or file the
 * returned wire itself and begin later with the Grant SAID.
 */
export function* prepareIssuanceGrant(ops: IssuanceOperations, draft: GrantDraft): Operation<PreparedGrant> {
  const { deps, discloser } = ops, { credential, options } = draft;
  const hab = credential.regid ? deps.rgy.regs.get(credential.regid)?.hab : undefined;
  if (!hab) throw new ValidationError("Fresh issuance requires the issuer's managed local registry");
  requireIndividual(deps, hab);
  hab.mgr.requireRegistryRootAccess();
  const prepared = yield* discloser.prepareIssuanceGrantBody(hab.pre!, credential, options);
  const wire = concatBytes(discloser.proofSupport(prepared.raw, hab), exchangeWire(hab, prepared.exn, prepared.nests));
  yield* deps.reactor.processBytes(wire, { local: true });
  yield* deps.protocol.processEscrowsOnce();
  const xid = grantTransactionId(prepared.exn);
  if (!deps.exc.pendingGrant(prepared.exn.said!, { xid, sender: hab.pre!, recipient: options.recipient })) {
    throw new ValidationError("Fresh Grant did not reach authenticated pending issuance");
  }
  return { grant: prepared.exn.said!, wire };
}

function requireIndividual(deps: IssuanceDeps, hab: Hab): void {
  if (isLocalGroupHab(deps.hby, hab)) {
    throw new ValidationError(
      "This finite issuance workflow requires an individual habitat; group issuance needs explicit member coordination",
    );
  }
}

/**
 * The exact unanchored pending Grant a local party may consent to, with its deadline. Refuses a group
 * identifier, an issuance already begun, a Grant that is not this party's, and an issuer without its registry;
 * a Grant past its deadline is refused with `KramRefusedError`.
 */
function selectGrant(ops: IssuanceOperations, hab: Hab, grant: string, role: IssuanceRole, group = false) {
  const { deps } = ops;
  if (!group) requireIndividual(deps, hab);
  if (ops.liveOf(grant, role) || partyComplete(deps, grant, role)) {
    throw new ValidationError("Issuance was already begun for this Grant");
  }
  const retained = deps.exc.retainedInput(grant, { pending: true });
  const credential = retained?.nests?.[0]?.body;
  if (
    !retained || !(credential instanceof SerderACDC) || !credential.regid
    || (role === "issuer" ? retained.serder.pre : retained.serder.sad!.ri) !== hab.pre
    || retained.sourceSeals?.length || retained.ptds?.length || retained.essrs?.length
  ) {
    refuseLapsedGrant(deps, grant);
    throw new ValidationError("Select the exact unanchored pending issuance Grant for this local party");
  }
  const reg = deps.rgy.regs.get(credential.regid);
  if (role === "issuer" && (!reg || reg.hab !== hab)) {
    throw new ValidationError("Issuance requires the selected issuer's managed local registry");
  }
  const deadline = deps.exc.exchangeDeadline(retained.serder), expires = timestampMicros(deadline);
  if (!deadline || expires === null) throw new Error("Authenticated pending Grant has a missing or corrupt deadline");
  return { retained, credential, deadline, expires };
}

/**
 * Whether one party's side of a Grant is finished. The accepted Grant is one fact of the Habery, but a Habery that
 * holds both parties finishes the holder's side only when the holder's own exchange has retained its root.
 */
export function partyComplete(deps: IssuanceDeps, grant: string, role: IssuanceRole): boolean {
  if (!deps.exc.complete(grant)) return false;
  const parties = grantParties(deps.hby, grant);
  return role === "issuer" || !parties?.issuer || !parties.holder || heldRoot(deps, parties.holder, grant);
}

/** The Grant body with its nested disclosure (the input of proof support) and the Grant as sent to the holder. */
function* grantWires(retained: ExchangeInput): Operation<{ raw: Uint8Array; grantWire: Uint8Array }> {
  const raw = concatBytes(
    Counter.makeGVC(Vrsn_2_0),
    ...yield* call(() => Promise.all((retained.nests ?? []).map((nest) => collectPayload(framePayload(nest))))),
  );
  return { raw, grantWire: yield* storedExchangeWire(retained) };
}

/**
 * The issuer's one "issue this credential" consent for a prepared Grant ({@link prepareIssuanceGrant}); the
 * issuer is the Grant's sender. Approves the DH exchange, signs the query and records the
 * authorisation, including the later KEL signature that anchors the registry
 * update, in memory. Returns after local commit; `processOnce` does the rest.
 *
 * @throws ValidationError for a Grant that is not this identifier's exact
 * unanchored pending issuance, an unmanaged registry, a group identifier, or
 * an issuance already begun or completed; its subclass `KramRefusedError`
 * (reason `lifetime`, with the deadline) for a Grant past its exchange deadline.
 */
export function* beginIssuance(
  ops: IssuanceOperations,
  grant: string,
  auths?: WitnessAuthMap,
): Operation<IssuanceBegun> {
  const { deps } = ops, hab = grantParties(deps.hby, grant)?.issuer;
  if (!hab) {
    refuseLapsedGrant(deps, grant);
    throw new ValidationError("Select the exact unanchored pending issuance Grant for this local party");
  }
  const { retained, credential, deadline, expires } = selectGrant(ops, hab, grant, "issuer");
  const { raw, grantWire } = yield* grantWires(retained);
  const dh = deps.dhkes.dhke(hab), xid = dh.approve(grant), query = dh.start(grant);
  ops.begin({
    grant,
    xid,
    role: "issuer",
    deadline,
    hab,
    dh,
    peer: retained.serder.sad!.ri as string,
    registry: credential.regid!,
    expires,
    issuer: { credential, raw, grantWire, query, auths, sent: false, supportMark: null, nextQuery: 0 },
    phase: "exchangingKeys",
    outbox: new DeliveryOutbox(ops.deps.retry),
    finished: false,
    busy: false,
  });
  deps.changes?.push({ kind: "issuance", id: grant });
  return { grant, xid };
}

/**
 * The issuer's one consent to issue a fresh credential: signs the Grant ({@link prepareIssuanceGrant}) and begins
 * the issuance ({@link beginIssuance}) in one step.
 */
export function* proposeIssuance(
  ops: IssuanceOperations,
  draft: GrantDraft,
  auths?: WitnessAuthMap,
): Operation<IssuanceBegun> {
  return yield* beginIssuance(ops, (yield* prepareIssuanceGrant(ops, draft)).grant, auths);
}

/**
 * Pure read of one issuance: what ended in this process, the live table, and otherwise what the protocol
 * stores prove (see the module doc for the table and what a reload loses). A pending Grant no live
 * operation holds reads `interrupted` (or `expired` once the Grant deadline has passed); that is a
 * statement, not a write.
 *
 * @throws KramRefusedError (reason `lifetime`, with the deadline) when the Grant's deadline has passed and the
 * stores no longer hold what a status needs: KRAM pruned its cache row, or the escrow sweep ejected the Grant.
 * @throws ValidationError when `grant` is not a v2 Grant this runtime's identifiers are party to.
 */
export function issuanceStatus(
  ops: IssuanceOperations,
  grant: string,
  party: IssuanceParty = {},
): IssuanceStatus {
  const { deps } = ops, parties = grantParties(deps.hby, grant);
  const chosen = chooseParty(parties, party);
  const ended = ops.endedOf(grant, chosen), live = ops.liveOf(grant, chosen);
  if (ended) {
    const { state, role, reason, deadline } = ended;
    return { state, role, reason, ...(deadline && { deadline }) };
  }
  if (live && !reached(deps.clock, live.expires)) {
    return {
      state: "active",
      role: live.role,
      phase: live.phase,
      deadline: live.deadline ?? undefined,
      ...(live.outbox.failure && { failure: live.outbox.failure }),
    };
  }
  if (!parties) {
    refuseLapsedGrant(deps, grant);
    throw new ValidationError("No issuance was begun for this Grant");
  }
  const { serder, issuer, holder } = parties, db = deps.hby.db;
  if (partyComplete(deps, grant, chosen!)) {
    const admitted = !!db.erpy.get([grant]);
    if (chosen === "issuer") return { state: "done", role: "issuer", phase: "issued" };
    if (admitted) return { state: "done", role: "holder", phase: "admitted" };
    return { state: "active", role: "holder", phase: "awaitingAdmitConsent", needs: "admit" };
  }
  const role: IssuanceRole = chosen!, hab = (role === "issuer" ? issuer : holder)!;
  const group = isLocalGroupHab(deps.hby, hab);
  // A group issuer's partial Grant has no accepted lifetime until its members' contributions authenticate it.
  const lifetime = deps.exc.exchangeDeadline(serder) ?? undefined;
  const deadline = lifetime, expires = lifetime ? timestampMicros(lifetime) : null;
  if (!group && (!deadline || expires === null)) {
    // KRAM pruned the Grant's cache row at its deadline, before the escrow sweep ejected the Grant.
    refuseLapsedGrant(deps, grant);
    throw new ValidationError("No issuance was begun for this Grant");
  }
  if (reached(deps.clock, expires)) {
    const credential = deps.exc.retainedInput(grant)?.nests?.[0]?.body;
    const registry = credential instanceof SerderACDC ? credential.regid : undefined;
    const late = role === "holder" && registry && deps.rgy.store.headEvent(registry)?.ilk === "bup";
    return { state: "expired", role, reason: late ? EXPIRED_LATE : EXPIRED, deadline };
  }
  if (resumable(deps, hab, grant, role)) return { state: "active", role, phase: "rootRetained", deadline };
  // The group completed without this member: the owner follows the custodian's proof once it is stored.
  if (group && awaitsGroupProof(deps, hab, grant)) return { state: "active", role, phase: "awaitingAnchor", deadline };
  if ((role === "holder" || group) && !heldRoot(deps, hab, grant)) {
    // A group issuer's Grant may still be a partial one that only its members' contributions authenticate.
    if (!group && !deps.exc.retainedInput(grant, { pending: true })) {
      throw new ValidationError("No issuance was begun for this Grant");
    }
    return { state: "active", role, phase: "awaitingExchangeConsent", needs: "exchange", deadline };
  }
  const [state, reason] = orphaned(deps, hab, grant);
  return { state, role, reason };
}

/**
 * The party a read is for: the one asked for, else the Habery's only party, else (it holds both) the issuer. Null
 * when the Grant has no local party.
 *
 * @throws ValidationError when `choice` names a party this Habery does not hold.
 */
function chooseParty(parties: ReturnType<typeof grantParties>, choice: IssuanceParty): IssuanceRole | undefined {
  if (!parties) return choice.role;
  const held: IssuanceRole[] = [
    ...(parties.issuer ? ["issuer" as const] : []),
    ...(parties.holder ? ["holder" as const] : []),
  ];
  if (choice.role && !held.includes(choice.role)) {
    throw new ValidationError(`This Habery holds no ${choice.role} of this Grant`);
  }
  return choice.role ?? held[0];
}

/** A pending Grant addressed to a local identifier that no one has consented to yet. */
export interface PendingGrant {
  /** SAID of the Grant exchange. */
  grant: string;
  /** The local identifier the Grant is addressed to. */
  holder: string;
  /** The AID that sent the Grant. */
  issuer: string;
  /** SAID of the disclosed credential. */
  credential: string;
  /** The credential's registry. */
  registry: string;
  /** The Grant's exchange deadline (ISO 8601). */
  deadline: string;
}

/**
 * Pure read of the Grants waiting for the holder's exchange consent: authenticated pending v2 Grants addressed
 * to a local identifier (to `hab` when given) for which {@link approveIssuanceExchange} would be accepted.
 * `issuanceStatus` throws for a Grant until it is stored; this lists the stored ones, so an embedder needs no poll.
 */
export function pendingIssuanceGrants(ops: IssuanceOperations, { hab }: { hab?: Hab } = {}): PendingGrant[] {
  const { deps } = ops, found: PendingGrant[] = [];
  for (const [[grant]] of [...deps.hby.db.epse.getTopItemIter()]) {
    const holder = grantParties(deps.hby, grant)?.holder;
    if (!holder || (hab && holder.pre !== hab.pre)) continue;
    try {
      const status = issuanceStatus(ops, grant, { role: "holder" });
      if (status.state !== "active" || status.needs !== "exchange") continue;
      const { retained, credential, deadline } = selectGrant(ops, holder, grant, "holder");
      found.push({
        grant,
        holder: holder.pre!,
        issuer: retained.serder.pre!,
        credential: credential.said!,
        registry: credential.regid!,
        deadline,
      });
    } catch (error) {
      // Not consentable (a group identifier, a Grant with sources): it is not pending for this holder.
      if (!(error instanceof ValidationError)) throw error;
    }
  }
  return found;
}

/**
 * Pure read of the pending Grants addressed to a local group (to `group` when given) that its members have not
 * consented to: authenticated pending v2 Grants whose issuance status reads `awaitingExchangeConsent`.
 * {@link pendingIssuanceGrants} lists the individual identifiers' Grants and skips groups; this is its group form.
 */
export function pendingGroupGrants(ops: IssuanceOperations, { group }: { group?: Hab } = {}): PendingGrant[] {
  const { deps } = ops, found: PendingGrant[] = [];
  for (const [[grant]] of [...deps.hby.db.epse.getTopItemIter()]) {
    const parties = grantParties(deps.hby, grant), holder = parties?.holder;
    if (!parties || !holder || !isLocalGroupHab(deps.hby, holder) || (group && holder.pre !== group.pre)) continue;
    try {
      const status = issuanceStatus(ops, grant, { role: "holder" });
      if (status.state !== "active" || status.needs !== "exchange") continue;
      const credential = deps.exc.retainedInput(grant, { pending: true })?.nests?.[0]?.body;
      const deadline = deps.exc.exchangeDeadline(parties.serder);
      if (!(credential instanceof SerderACDC) || !credential.regid || !deadline) continue;
      found.push({
        grant,
        holder: holder.pre!,
        issuer: parties.serder.pre!,
        credential: credential.said!,
        registry: credential.regid,
        deadline,
      });
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
    }
  }
  return found;
}

/** Whether `hab` holds a registry root for the credential registry this Grant discloses. */
function heldRoot(deps: IssuanceDeps, hab: Hab, grant: string): boolean {
  const credential = deps.exc.retainedInput(grant)?.nests?.[0]?.body;
  const registry = credential instanceof SerderACDC ? credential.regid : undefined;
  return !!registry && hab.mgr.hasRegistryRoot(hab.pre!, registry);
}

/** Options for {@link waitForIssuance}. */
export interface IssuanceWaitOptions extends IssuanceParty {
  /** Wall-clock budget. */
  timeoutMs: number;
  clock?: RuntimeClock;
  /** Settle on this instead of any non-active state, e.g. a holder stopping where it needs the Admit consent. */
  until?: (status: IssuanceStatus) => boolean;
}

/**
 * Observe until the issuance is done or ended, or the budget expires. Starts no
 * worker and drives nothing: someone else must call `processOnce`.
 */
export function* waitForIssuance(
  ops: IssuanceOperations,
  grant: string,
  { timeoutMs, clock = ops.deps.clock, until = (status) => status.state !== "active", role }: IssuanceWaitOptions,
): Operation<WaitResult<IssuanceStatus>> {
  // A phase is not reached while the step that produced it still owes a delivery: the host would stop its workers first.
  const settled = yield* observeUntil(() => until(issuanceStatus(ops, grant, { role })) && !ops.owes(grant, role), {
    timeoutMs,
    clock,
  });
  const status = issuanceStatus(ops, grant, { role });
  return settled ? { outcome: "settled", status } : { outcome: "timed-out", status, timeoutMs };
}

/**
 * The holder's consent to the DH exchange for one pending Grant addressed to a local identifier. Approves DH and records the
 * consent; `processOnce` then answers the issuer's query, waits for its registry update and finishes the Grant.
 * Admitting the credential is a separate consent ({@link admitIssuance}).
 *
 * @throws KramRefusedError (reason `lifetime`, with the deadline) for a Grant past its exchange deadline, and
 * ValidationError for any other Grant this holder cannot consent to.
 */
export function approveIssuanceExchange(ops: IssuanceOperations, grant: string): IssuanceBegun {
  const { deps } = ops, hab = grantParties(deps.hby, grant)?.holder;
  if (!hab) {
    refuseLapsedGrant(deps, grant);
    throw new ValidationError("Select the exact unanchored pending issuance Grant for this local party");
  }
  const { retained, credential, deadline, expires } = selectGrant(ops, hab, grant, "holder");
  const dh = deps.dhkes.dhke(hab), xid = dh.approve(grant);
  ops.begin({
    grant,
    xid,
    role: "holder",
    deadline,
    hab,
    dh,
    peer: retained.serder.pre!,
    registry: credential.regid!,
    expires,
    phase: "exchangingKeys",
    outbox: new DeliveryOutbox(ops.deps.retry),
    finished: false,
    busy: false,
  });
  deps.changes?.push({ kind: "issuance", id: grant });
  return { grant, xid };
}

/** A signed Admit already accepted locally; delivery is the next, separate step. */
export interface IssuanceAdmit {
  admit: SerderKERI;
  /** The holder that signed it, the sender of the delivery. */
  src: string;
  /** Support and Admit bytes, in delivery order. */
  wire: Uint8Array;
  /** The issuer the Admit answers. */
  dest: string;
}

/** Choices of an Admit. */
export interface AdmitOptions {
  message?: string;
  gvrsn?: Versionage;
  auths?: WitnessAuthMap;
}

/**
 * The holder's consent to admit one accepted Grant: signs the Admit, accepts it locally and records it. Works for
 * a Grant finished by this module and for any other accepted v2 Grant. Returns
 * before delivery so an embedder can record its own inventory first; see {@link deliverIssuanceAdmit}.
 *
 * @throws ValidationError for a Grant that is not accepted and addressed to a local identifier, an admitted Grant, or a group identifier.
 */
export function* admitIssuance(deps: AdmitDeps, grant: string, options: AdmitOptions = {}): Operation<IssuanceAdmit> {
  const { message = "", gvrsn, auths } = options, hab = grantParties(deps.hby, grant)?.holder;
  if (!hab) throw new ValidationError("Admit requires an accepted v2 Grant addressed to a local identifier");
  if (deps.hby.db.erpy.get([grant])) throw new ValidationError("Issuance cannot be admitted in its state");
  const prepared = yield* new IpexAdmitter(deps.hby, deps.rgy.store, deps.exc).prepareAdmit(grant, hab.pre!, {
    consent: true,
    auths,
    message,
    gvrsn,
    receiptor: deps.receiptor,
  });
  const wire = concatBytes(prepared.support, prepared.wire);
  yield* deps.reactor.processBytes(wire, { local: true });
  yield* deps.protocol.processEscrowsOnce();
  if (!deps.exc.complete(prepared.admit.said!)) throw new ValidationError("Local ACDC v2 Admit was not accepted.");
  deps.changes?.push({ kind: "issuance", id: grant });
  return { admit: prepared.admit, src: hab.pre!, wire, dest: prepared.admit.sad!.ri as string };
}

/** Deliver an accepted Admit; needs the host's delivery worker. Returns the destinations reached. */
export function* deliverIssuanceAdmit(delivery: IssuanceDelivery, admitted: IssuanceAdmit): Operation<string[]> {
  return yield* delivery.deliver({
    src: admitted.src,
    dest: admitted.dest,
    msg: admitted.wire,
    sender: admitted.admit.pre!,
  });
}

/**
 * Rebuild an Admit this process signed earlier so it can be delivered again, after a failed delivery or a
 * restart. The wire is rebuilt from the stored signatures or source seal, so it is the bytes first made and
 * nothing is signed. Delivery stays with {@link deliverIssuanceAdmit}. A peer that already took the Admit
 * may drop the repeat as a replay.
 *
 * @throws ValidationError for an Admit no local identifier signed or whose retained factors no longer authenticate.
 */
export function* rebuildIssuanceAdmit(deps: AdmitDeps, admit: string): Operation<IssuanceAdmit> {
  const retained = deps.exc.retainedInput(admit), serder = retained?.serder;
  const hab = serder?.pre ? deps.hby.habs.get(serder.pre) : undefined;
  if (!retained || !serder || serder.route !== "/ipex/admit" || !hab || typeof serder.sad?.ri !== "string") {
    throw new ValidationError("No Admit was signed by a local identifier with this SAID");
  }
  const support = retained.sourceSeals?.length
    ? new IpexDiscloser(deps.hby, deps.rgy.store, deps.exc, deps.receiptor).kel(hab)
    : new Uint8Array();
  return {
    admit: serder,
    src: hab.pre!,
    wire: concatBytes(support, yield* storedExchangeWire(retained)),
    dest: serder.sad.ri,
  };
}

/**
 * Local abandon: release the DH approval (ephemeral keys, permanent refusal of
 * this operation) and read `abandoned` until the process ends. Does not message the peer and does
 * not undo a retained root or a registry update that was already anchored.
 * Does nothing to an issuance that is already done or ended.
 *
 * @throws ValidationError when no issuance was begun for `grant`.
 */
export function abandonIssuance(
  ops: IssuanceOperations,
  grant: string,
  reason = "Abandoned by the user",
  party: IssuanceParty = {},
): void {
  const status = issuanceStatus(ops, grant, party);
  if (status.state !== "active") return;
  const live = ops.liveOf(grant, status.role);
  if (live) ops.end(live, "abandoned", reason);
  else {
    ops.remember(grant, { role: status.role, state: "abandoned", reason });
    ops.deps.changes?.push({ kind: "issuance", id: grant });
  }
}
