/**
 * Runtime-owned operations for issuing a v2 credential by blind sharing, from or to an individual or a local group.
 *
 * One `IssuanceOperations` owner holds an in-memory table of live operations. A person begins one with a consent
 * ({@link beginIssuance}, {@link approveIssuanceExchange}, and for a group those of `group-issuance.ts`), and the runtime's
 * loop, or a one-shot driver under `withRuntimeWorkers`, calls `processOnce`, which does the rest: send the proof support
 * and the Grant, exchange the DH query and reply, stage and anchor the registry update (BUP), accept the Grant and send
 * the final proof support. Nothing is signed but what a consent covers.
 *
 * Workflow-contract shape (`app/runtime/workflow-contract.ts`): a consent returns after local commit and never waits for
 * the peer; `issuanceStatus` is a pure read; `waitForIssuance` only observes and returns a `WaitResult`;
 * `abandonIssuance` is local.
 *
 * There is no operation store. Status is derived from the protocol stores, the stored DH round (`Baser.dhrd`, see
 * `acdc/dhking.ts`) and the live table:
 *
 * | stores prove                                                              | status                                   |
 * | ------------------------------------------------------------------------- | ---------------------------------------- |
 * | group issuer: this member signed the Grant, its group did not yet         | `active`, `awaitingGrantSignatures`      |
 * | group issuer: the group's keys changed before that                        | `superseded`                             |
 * | pending Grant, no consent                                                 | `awaitingExchangeConsent`                |
 * | the person consented, the peer's half is missing                          | `active`, `exchangingKeys`               |
 * | issuer: a reply whose signer the holder's witnesses have not confirmed    | `active`, `peerKeyStatePending`          |
 * | holder replied; issuer has its salt or staged its update                  | `active`, `awaitingAnchor`               |
 * | group: a proposal of the round that this member has not approved          | `active`, `awaitingApproval`             |
 * | group: an accepted update that no root of this member opens               | `active`, `awaitingRoot`                 |
 * | holder: an update opened, Grant accepted, no accepted Admit               | `active`, `awaitingAdmitConsent`         |
 * | holder: accepted Admit                                                    | `done`, `admitted`                       |
 * | issuer: update anchored, Grant accepted                                   | `done`, `issued`                         |
 * | issuer: the holder's Admit accepted too                                   | `done`, `shared`                         |
 * | issuer: the exchange ended without an Admit                               | `done`, `unconfirmed`                    |
 * | the deadline passed before that                                           | `expired`, with the phase that waited    |
 * | holder replied, an accepted update opens under none of its salts          | `headUnopenable`; group: `awaitingRoot`  |
 * | holder replied, the exchange ended and no update came                     | `headUnopenable`; group: `expired`       |
 * | the peer's public key is of a kind this side derives nothing from         | `suiteUnsupported`                       |
 * | either party, of a Spurn of the Grant                                     | `spurned`, with the code if it has one   |
 * | this side gave the round up                                               | `abandoned`                              |
 * | individual issuer: a Grant it prepared but never began                    | `interrupted`                            |
 *
 * After a restart an operation goes on by itself: the person consented before, and the stored round has the keys, the
 * signed message and the candidate salts. The issuer stages and anchors its update, also when the process ended between the
 * two. A holder whose reply went out waits for the update past the exchange deadline, until this process could look for it
 * and had time to hear the answer ({@link LastAsks}).
 *
 * What makes a pending Grant resumable, or readable for a group's member that took no part, can arrive after the Grant
 * itself: a root, the registry update, a proof, a signer. So a Grant that is not ready stays a candidate until its
 * deadline, and the packets that report such an arrival have it looked at again. Each candidate remembers the ids it waits
 * for, so an event about another identifier, registry or Grant costs it nothing.
 *
 * Lost on reload, by design: the reasons of `failed` ends, and whether the final proof support was delivered; an issuer
 * sends that support once more per start until the Admit arrives.
 *
 * The runtime never writes wallet inventory. Completion is pushed to the `ChangeSink` as
 * `{kind: "issuance", id: <grant>}` and the embedder records it.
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
import { DhkeRounds, grantTransactionId, isRoundOpen, spurnCodeOf } from "../../acdc/dhke-rounds.ts";
import { type Dhke, RegistryUsedError } from "../../acdc/dhking.ts";
import { QUERY_RESEND_MS, QueryRepeats } from "../../acdc/query-resend.ts";
import type { Regery } from "../../acdc/registraring.ts";
import { dueMs, HUMAN_WAIT_MS, nextAfter, timestampDueMs } from "../../core/due.ts";
import { KramRefusedError, ValidationError } from "../../core/errors.ts";
import { CREDENTIAL_MAILBOX_TOPIC } from "../../core/mailbox/mailbox-topics.ts";
import { type KeyStateNoticeFact, type Outlet, PacketBatch, type WorkPacket } from "../../core/packets.ts";
import type { DhkePhase, DhkeRoundRecord, SpurnCode } from "../../core/records.ts";
import { loadNests } from "../../db/exchange/exchange-nests.ts";
import { makeNowIso8601, timestampMicros } from "../../time/mod.ts";
import { DELIVERY_WAIT_MS, OpenSends, type Poster } from "../delivery/forwarding.ts";
import type { ExchangeInput, Exchanger } from "../exchanges/exchanging.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { groupSigningMembers, isLocalGroupHab, localGroupMember } from "../multisig/group-members.ts";
import { remoteGroupMembers } from "../multisig/multisig-messaging.ts";
import type { WrapperLook } from "../multisig/stored-wrappers.ts";
import type { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import type { Reactor } from "../protocol/reactor.ts";
import {
  type DeliveryFailure,
  type DeliveryMessage,
  DeliveryOutbox,
  failureOf,
  type Outbound,
} from "../runtime/delivery-outbox.ts";
import { type PassResult, waitUntil } from "../runtime/doing.ts";
import { LastAsks } from "../runtime/human-wait.ts";
import type { IpexAuxiliaries } from "../runtime/ipex-auxiliaries.ts";
import { OperationTurn } from "../runtime/operation-turn.ts";
import type { ResultWatcher } from "../runtime/result-watcher.ts";
import { RetryBackoff, type RetryPolicy } from "../runtime/retry-backoff.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import type { WatchRule } from "../runtime/watch-rule.ts";
import type { ChangeSink, WaitResult } from "../runtime/workflow-contract.ts";
import { TransportError } from "../transport/transport-error.ts";
import type { Receiptor, WitnessAuthMap } from "../witness/receipting.ts";
import {
  followGroup,
  type GroupIssuanceDeps,
  GroupPart,
  isApprovalAsked,
  type IssuanceNotice,
  noteGroupWrappers,
  proposeUpdate,
  provenGrant,
  registriesOf,
  restoreGrants,
  shareProof,
  stepGroup,
} from "./group-issuance.ts";
import { awaitsRoot } from "./group-root.ts";
import { IpexAdmitter } from "./ipex-admitting.ts";
import { ipexExnBody, isAnchorRequired } from "./ipex-building.ts";
import {
  anchorExchange,
  exchangeWire,
  IpexDiscloser,
  type IssuanceGrantOptions,
  type ProofSupportMark,
  storedExchangeWire,
} from "./ipex-discloser.ts";
import { concernsExchange } from "./ipexing.ts";

/**
 * Milliseconds between the first sends of the issuer query, which the holder may have lost. Every send carries the same
 * bytes, and the gap doubles up to one hour ({@link QueryRepeats}).
 */
export const ISSUANCE_QUERY_RESEND_MS = QUERY_RESEND_MS;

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
export type IssuanceEndState =
  | "abandoned"
  | "interrupted"
  | "expired"
  | "failed"
  | "spurned"
  | "headUnopenable"
  | "suiteUnsupported"
  /** Group issuer: the group's keys changed before its members had signed the Grant, which can never be signed now. */
  | "superseded";

/**
 * What an issuance that expired still waited for.
 *
 * - `sign`: the signatures of the issuing group's members on the Grant
 * - `declare`: the holder's consent
 * - `agree`: the peer's half of the key exchange
 * - `commit`: the issuer's own registry update
 * - `confirm`: in an issuing group, the members' signatures on that update; in a holding group, the root of a member that
 *   can open it
 */
export type ExpiredPhase = DhkePhase;

/**
 * What a finished issuance reached.
 *
 * - `issued`: the issuer anchored the update and waits for the holder's Admit
 * - `shared`: the issuer accepted the Admit, so the holder can open the update too
 * - `unconfirmed`: the exchange ended without an Admit. The credential is issued; a later accepted Admit still counts
 * - `admitted`: the holder admitted the credential
 */
export type IssuanceDonePhase = "issued" | "shared" | "unconfirmed" | "admitted";

/** Where an active issuance is. Group and holder phases extend this union. */
export type IssuancePhase =
  | "awaitingExchangeConsent"
  | "exchangingKeys"
  /** Issuer: it has the holder's reply, and the holder's witnesses have not confirmed yet that its signer is current. */
  | "peerKeyStatePending"
  /** Group issuer: the Grant lacks member contributions; the group threshold has not authenticated it. */
  | "awaitingGrantSignatures"
  /** Member of a group: a proposal of the round waits for this member's approval (`groupRoundProposals`). */
  | "awaitingApproval"
  | "awaitingAnchor"
  /** Member of a group: the update is accepted and this member holds no root that opens it; another member sends one. */
  | "awaitingRoot"
  | "proving"
  | "awaitingAdmitConsent";

/**
 * A user step an active issuance waits for. Single-signature issuers never wait: `beginIssuance` authorises the anchor.
 *
 * - `exchange`: the holder's consent to the key exchange
 * - `approval`: a group member's approval of a proposal of its group (`approveGroupRoundProposal`)
 * - `admit`: the holder's Admit
 */
export type IssuanceNeed = "exchange" | "approval" | "admit";

/** Status of one issuance, discriminated on `state`. A pure read. */
export type IssuanceStatus =
  | {
    state: "active";
    role: IssuanceRole;
    phase: IssuancePhase;
    needs?: IssuanceNeed;
    /** The Grant's exchange deadline (ISO 8601), while the exchange is still open. */
    deadline?: string;
    /** Present while a delivery, or the anchoring of a staged update, is failing and retried with a doubling delay. */
    failure?: DeliveryFailure;
    /** Present when this member of a group could not do its part, which the group may not need. */
    notice?: IssuanceNotice;
  }
  | { state: "done"; role: IssuanceRole; phase: IssuanceDonePhase }
  | {
    state: IssuanceEndState;
    role: IssuanceRole;
    reason: string;
    /** On `expired`: the Grant's exchange deadline (ISO 8601) that passed. */
    deadline?: string;
    /** On `expired`, when no key exchange completed: what was still waited for. */
    phase?: ExpiredPhase;
    /** On `spurned`: the code the holder's wallet gave as its reason. */
    code?: SpurnCode;
    /** On `suiteUnsupported`: the CESR code of the peer's public key. */
    keyCode?: string;
  };

/** Delivery of signed bytes; resolves once the transport reports an outcome and throws when it failed. */
export interface IssuanceDelivery {
  /** `topic` defaults to the credential mailbox topic; group members coordinate on `multisig`. */
  deliver(message: DeliveryMessage): Operation<string[]>;
}

/** A message reached some of the recipient's endpoints and not all: of a group, not every member's. */
export class PartlyDeliveredError extends TransportError {
  constructor(readonly deliveries: readonly string[], cause: unknown) {
    super("The message reached only some of the recipient's endpoints", { cause });
  }
}

/**
 * Adapt a `Poster`; its delivery worker must be running (a one-shot CLI runs it under `withRuntimeWorkers`).
 * Bytes that end in a counterparty exchange (the message names its `sender`) go behind that sender's key state
 * ({@link Poster.sendExchange}), at the genus of the final frame. Otherwise a wire of several complete messages
 * (proof support plus Grant) goes as one ordered stream, which mailbox forwarding needs; a single message goes as
 * an ordinary send, which is what a direct peer's query route expects.
 *
 * A caller that repeats a message whose outcome is not known yet waits for the first one; it is not sent twice.
 *
 * Its `deliver` throws {@link PartlyDeliveredError} when only some endpoints took the message.
 */
export function posterDelivery(
  postman: Pick<Poster, "send" | "sendStream" | "sendExchange" | "wait">,
): IssuanceDelivery {
  const sends = new OpenSends(postman);
  return {
    *deliver({ src, dest, msg, topic = CREDENTIAL_MAILBOX_TOPIC, sender }) {
      const event = { src, dest, topic };
      const frames = parseBytes(msg), last = frames[frames.length - 1];
      const key = [src, dest, topic, last?.body.said].join("|");
      if (!sends.has(key)) {
        sends.forgetAnswered();
        const outcomes = sends.begin(key);
        if (sender && last) {
          const genus = last.gvrsn ?? last.body.gvrsn ?? last.body.pvrsn;
          postman.sendExchange({ ...event, sender, genus, msgs: [msg] }, outcomes);
        } else if (frames.length > 1) postman.sendStream({ ...event, msgs: [msg] }, outcomes);
        else postman.send({ ...event, msg }, outcomes);
      }
      const outcome = yield* sends.outcome(key, DELIVERY_WAIT_MS);
      if (outcome.kin === "failed" && outcome.deliveries.length > 0) {
        throw new PartlyDeliveredError(outcome.deliveries, outcome.error);
      }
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
  readonly dhkes: Pick<IpexAuxiliaries, "dhke" | "dropEndedSecrets" | "dropUnusedSecrets">;
  /** Non-secret derivation coordinates of blinded registry updates. */
  readonly derived: DerivedUpdateStore;
  /** Delivery retry delays; {@link DEFAULT_RETRY_POLICY} when absent. */
  readonly retry?: Readonly<RetryPolicy>;
  /** Milliseconds before the first repeat of an issuer query; {@link ISSUANCE_QUERY_RESEND_MS} when absent. */
  readonly queryResendMs?: number;
  /** Collaborators of group issuance; absent, this owner issues and holds as an individual only. */
  readonly group?: GroupIssuanceDeps;
  /** Input of the loop that runs the passes, told of every operation begun; absent when the caller runs them. */
  readonly owners?: Outlet<WorkPacket>;
}

/** What the issuer's side of a round sends and anchors: an individual, or the custodian of a group. */
export interface IssuerPart {
  readonly credential: SerderACDC;
  /** Grant body and nested disclosure, the input of proof support. */
  readonly raw: Uint8Array;
  readonly grantWire: Uint8Array;
  /** When the DH query goes. */
  readonly repeats: QueryRepeats;
  /** Transient witness codes for the anchor; a restart loses them. */
  readonly auths?: WitnessAuthMap;
  sent: boolean;
  /**
   * What the Grant send's proof support carried, so the support sent after proving carries only what accepted
   * state gained since. Null for an operation rebuilt after a restart, which sends that support whole.
   */
  supportMark: ProofSupportMark | null;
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
  /** The credential's SAID. */
  readonly credential: string;
  readonly registry: string;
  /** Null while a group issuer's Grant lacks member contributions: KRAM fixes the lifetime once the group authenticates it. */
  expires: bigint | null;
  /** When an operation ends that still has no Grant deadline (epoch ms): the group's members did not sign the Grant. */
  readonly signBy: number;
  /** Issuer only: what the loop sends and anchors. In a group only its custodian has it, once the Grant is signed. */
  issuer?: IssuerPart;
  /** What the operation of a group's member remembers beside. */
  readonly group?: GroupPart;
  phase: IssuancePhase;
  /** The last step found the key exchange complete, so its query is not repeated. */
  exchanged: boolean;
  /** Signed bytes the steps decided to send and delivery has not yet taken; a member briefly offline is retried. */
  readonly outbox: DeliveryOutbox;
  /** When a step that failed after the update was staged is tried again. */
  readonly stepRetry: RetryBackoff;
  /** The steps are done; the operation ends once the outbox is empty. */
  finished: boolean;
  /** Overlapping `processOnce` calls skip an operation that another one is stepping. */
  readonly turn: OperationTurn;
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
  /**
   * The Grant's fields. `anchor: true` writes `ax`: the Grant is then anchored in the issuer's KEL and the holder has to
   * anchor its Admit in its own. Absent, neither is, and the Grant has no `ax`.
   */
  options: IssuanceGrantOptions;
  /** Witness codes for the anchor of a Grant with `anchor: true`. */
  auths?: WitnessAuthMap;
}

/** A Grant taken into local pending issuance and the wire a host may deliver or file itself. */
export interface PreparedGrant {
  grant: string;
  wire: Uint8Array;
}

const UNSIGNED = "The members of the group did not sign the Grant in time";
const EXPIRED = "The selected Grant reached its original exchange deadline";
const NO_REPLY =
  "The selected Grant reached its original exchange deadline with no DH reply: the peer may not implement /ipex/dhke";
const NO_QUERY =
  "The selected Grant reached its original exchange deadline and the issuer's DH query did not arrive in time; ask the issuer for a new Grant";
const NOT_STAGED =
  "The selected Grant reached its original exchange deadline before the registry update was staged; nothing was issued, so begin a new Grant";
const DECLINED = "The holder declined the Grant";
const NOT_APPROVED =
  "The selected Grant reached its original exchange deadline while a proposal of its group waited for this member's approval";
const GIVEN_UP = "The DH round of this Grant was given up here: a new exchange needs a new Grant";
const FAILED = "A step of this issuance failed: a new exchange needs a new Grant";
const NOT_OPENED =
  "No registry update of the issuer opened under the agreed salt; the credential cannot be read here, so ask the issuer to issue it again under a new registry";
const HOLDER_UNSUPPORTED =
  "The issuer's key exchange uses a public key of a kind this wallet derives no salt from; the credential cannot be received here";
const ISSUER_UNSUPPORTED =
  "The holder replied with a public key of a kind this issuer derives no salt from; nothing was issued, and the registry is still unused";
const NEVER_BEGUN = "No issuance was begun for this Grant";
const SUPERSEDED =
  "The group's keys changed before its members had signed the Grant; nothing was sent, so begin a new Grant";
const NOT_ANCHORED = "The members of the group did not sign the registry update in time";
const NO_ROOT =
  "The exchange ended and no salt this member holds opens the issuer's registry update; another member may still send its root";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One local party of a pending Grant. */
export interface GrantParty {
  hab: Hab;
  grant: string;
  role: IssuanceRole;
}

/** A party of a pending Grant that no operation holds, looked at again until it can be taken on or the Grant ends. */
interface Candidate extends GrantParty {
  /** The Grant's deadline (epoch ms); for a partial group Grant, which has none yet, the end of its members' time. */
  dueAt: number;
  /** The ids whose packets may make it resumable or followable ({@link awaitedBy}). */
  awaits: ReadonlySet<string>;
}

/** What an operation that ended in this process reports until the process ends. */
interface EndedIssuance {
  role: IssuanceRole;
  state: IssuanceEndState;
  reason: string;
  /** On `expired`: the Grant deadline that passed. */
  deadline?: string;
  phase?: ExpiredPhase;
  code?: SpurnCode;
  /** On `suiteUnsupported`: the CESR code of the peer's public key. */
  keyCode?: string;
}

/** What {@link IssuanceOperations.end} records beside the state. */
interface EndDetail {
  phase?: ExpiredPhase;
  code?: SpurnCode;
  keyCode?: string;
}

/** Signed bytes that no live operation owes: a repeated proof support, or the Spurn of a round that ended. */
interface PartingMessage {
  /** What is owed to whom, so that it is owed once; null for the outbox of a member. */
  key: string | null;
  outbox: DeliveryOutbox;
  /** The peer takes it only inside the Grant's exchange life (epoch ms). */
  endsAt: number;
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
  /** Parties found resumable and refused by adoption, by {@link partyKey}; they are not tried again in this process. */
  private readonly refused = new Set<string>();
  /** Parties of pending Grants that nothing holds yet, by {@link partyKey}. */
  private readonly candidates = new Map<string, Candidate>();
  /** The stored DH rounds, where an individual's issuance is durable. */
  readonly rounds: DhkeRounds;
  /** When a holder that replied may stop waiting for the issuer's update, by {@link partyKey}. */
  private readonly lastAsks: LastAsks;
  private parting: PartingMessage[] = [];
  private isStarted = false;

  constructor(readonly deps: IssuanceDeps) {
    this.rounds = new DhkeRounds(deps.hby.db);
    this.lastAsks = new LastAsks(deps.clock);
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
    this.deps.owners?.append({ kind: "begun" });
  }

  /** Remember how a party's operation on `grant` ended without a live operation to end. */
  remember(grant: string, ended: EndedIssuance): void {
    this.ended.set(partyKey(grant, ended.role), ended);
  }

  /**
   * Advance every live operation by one step, each bounded by its Grant deadline, after taking on the pending Grants
   * the stores prove resumable and beginning the proof-only follow of the group Grants whose custodian's proof is
   * stored. Taking a Grant on signs nothing new: an individual's round goes on from the messages it stored.
   *
   * @param packets What happened since the last pass; omitted, everything is looked at.
   */
  *processOnce(packets: PacketBatch = PacketBatch.full): Operation<PassResult> {
    const startedAt = this.deps.clock.now();
    this.dropSecrets(packets);
    if (!this.isStarted) yield* this.start();
    yield* this.takeOnCandidates(packets);
    noteGroupWrappers(this, packets);
    for (const notice of packets.of("keyStateNotice")) this.hearNotice(notice);
    let progressed = false;
    for (const op of [...this.live.values()]) {
      const isLive = this.live.get(partyKey(op.grant, op.role)) === op;
      if (!isLive || !op.turn.take()) continue;
      try {
        if (yield* this.advanceOrEnd(op)) progressed = true;
      } finally {
        op.turn.release();
      }
    }
    yield* this.sendParting();
    return { dueAt: nextAfter(startedAt, this.dueTimes()), progressed };
  }

  /**
   * What an earlier process left: an issuer that waits for an Admit sends its proof support again, because the process may
   * have ended before that message went out.
   */
  private *start(): Operation<void> {
    this.isStarted = true;
    const { exc, hby, clock } = this.deps;
    for (const { aid, xid, row } of [...this.rounds.entries()]) {
      const hab = hby.habs.get(aid), endsAt = timestampDueMs(row.due);
      const isUnconfirmed = row.role === "issuer" && row.phase === "confirm" && row.outcome === undefined;
      const isInTime = this.rounds.open(aid, xid, clock.now()) !== null;
      if (!hab || endsAt === null || !isUnconfirmed || !isInTime || !exc.complete(row.grant!)) continue;
      const { raw } = yield* grantWires(exc.retainedInput(row.grant!)!);
      const src = this.deps.dhkes.dhke(hab).member.pre!;
      this.part({ src, dest: row.recipient!, msg: this.discloser.proofSupport(raw, hab) }, endsAt);
    }
  }

  /** Delete the secrets of the rounds that ended, whoever ended them; a full look also finds what an earlier process left. */
  private dropSecrets(packets: PacketBatch): void {
    const { dhkes } = this.deps;
    if (packets.isFull) return dhkes.dropUnusedSecrets();
    for (const { aid, xid } of packets.of("roundEnded")) dhkes.dropEndedSecrets(aid, xid);
  }

  /** An attester named the key state of an identifier, which an issuer may need of its holder. */
  private hearNotice(notice: KeyStateNoticeFact): void {
    for (const { issuer, peer, dh, xid } of this.live.values()) {
      const isAboutHolder = issuer !== undefined && peer === notice.pre;
      if (isAboutHolder) dh.hearNotice(xid, notice);
    }
  }

  /** Owe a message to a peer without a live operation. One that is owed already is owed once. */
  private part(message: DeliveryMessage, endsAt: number): void {
    const key = [message.src, message.dest, parseBytes(message.msg).at(-1)?.body.said].join("|");
    if (this.parting.some((owed) => owed.key === key)) return;
    const outbox = new DeliveryOutbox(this.deps.retry);
    outbox.enqueue(message);
    this.parting.push({ key, outbox, endsAt });
  }

  private *sendParting(): Operation<void> {
    for (const { outbox, endsAt } of [...this.parting]) {
      if (this.deps.clock.now() < endsAt) yield* outbox.drain(this.transport, this.deps.clock);
    }
    this.parting = this.parting.filter(({ outbox, endsAt }) => outbox.length > 0 && this.deps.clock.now() < endsAt);
  }

  /** One turn of one operation: end it if its Grant did, step it if it can go on. True when the step changed it. */
  private *advanceOrEnd(op: LiveIssuance): Operation<boolean> {
    if (this.endIfSpurned(op)) return false;
    if (this.isLapsed(op)) {
      this.expire(op);
      return false;
    }
    // A habitat that cannot sign yet waits for its signer; only its end time ends the operation meanwhile.
    if (!canStep(op)) {
      this.lastAsks.forget(partyKey(op.grant, op.role));
      return false;
    }
    const before = this.state(op), { expires, stepRetry } = op, { clock } = this.deps;
    if (!stepRetry.due(clock.now())) return false;
    try {
      const isBounded = expires !== null && !this.isCommitted(op);
      const outcome = yield* isBounded
        ? race([this.advance(op), this.expired(expires)])
        : this.advance(op);
      // The step may have committed to the update right before its time was over; the next turn then goes on with it.
      if (outcome === "expired" && this.isLapsed(op)) this.expire(op);
      stepRetry.succeeded();
    } catch (error) {
      // A Spurn that arrived during the step took the Grant away under it.
      if (!this.endIfSpurned(op)) this.failStep(op, error);
    }
    if (this.isWaitOver(op)) this.endUnopened(op);
    return this.state(op) !== before;
  }

  /**
   * A step of an operation failed.
   *
   * - an update that is staged and not accepted may still be anchored, so its operation goes on and tries again. Only its
   *   person ends it
   * - every other operation ends as `failed`, and no later process goes on with it
   */
  private failStep(op: LiveIssuance, error: unknown): void {
    if (!this.isAnchoring(op)) return this.end(op, "failed", message(error));
    op.stepRetry.failed(this.deps.clock.now(), error);
    this.changed(op.grant);
  }

  /** End a holder's round whose update never opened. A group's member cannot tell that no other member can open it. */
  private endUnopened(op: LiveIssuance): void {
    if (op.group) this.end(op, "expired", NO_ROOT, { phase: "confirm" });
    else this.end(op, "headUnopenable", NOT_OPENED);
  }

  /** Whether an issuer staged its update and the registry has not accepted it yet. */
  private isAnchoring(op: LiveIssuance): boolean {
    const isStaged = op.role === "issuer" && this.isCommitted(op);
    return isStaged && this.deps.rgy.store.headEvent(op.registry)?.ilk === "rip";
  }

  /**
   * Whether an operation goes on past its Grant's deadline: the issuer staged or signed its update, or the holder replied
   * and the update that proves the salt may be anchored already.
   */
  isCommitted(op: LiveIssuance): boolean {
    return this.rounds.get(op.hab.pre!, op.xid)?.phase === "confirm";
  }

  /**
   * Whether the time of an operation is over.
   *
   * - before it is committed, at its Grant's deadline
   * - a group's committed issuer waits for its members as long as for any other signature of theirs
   * - an individual's committed issuer waits for nobody, and a committed holder has its own rule ({@link isWaitOver})
   */
  isLapsed(op: LiveIssuance): boolean {
    const now = this.deps.clock.now();
    if (!this.isCommitted(op)) return now >= endOf(op);
    return waitsForMembers(op) && now >= op.signBy;
  }

  /** Whether a holder that replied has waited long enough for an update that opens. Asked after the step looked. */
  private isWaitOver(op: LiveIssuance): boolean {
    const key = partyKey(op.grant, op.role), isLive = this.live.get(key) === op;
    if (!isLive || op.finished || op.role !== "holder" || !this.isCommitted(op)) return false;
    return this.lastAsks.isOver(key, endOf(op), op.hab.canSign());
  }

  /** End an operation whose Grant the holder spurned, before it was accepted. True when it was. */
  private endIfSpurned(op: LiveIssuance): boolean {
    const spurn = this.deps.exc.complete(op.grant) ? null : spurnOf(this.deps.hby, op.grant);
    if (!spurn) return false;
    this.end(op, "spurned", spurnReason(spurn), { code: spurnCodeOf(spurn) });
    return true;
  }

  /** End an operation at its deadline, saying what it waited for. */
  private expire(op: LiveIssuance): void {
    const phase = this.rounds.get(op.hab.pre!, op.xid)?.phase ?? "agree";
    const reason = op.group?.isApprovalWanted ? NOT_APPROVED : expiredReason(op.role, phase);
    this.end(op, "expired", reason, { phase });
  }

  /** What a step can change and a next step can go on from; equal before and after a step that only looked. */
  private state(op: LiveIssuance): string {
    const { phase, outbox, group } = op, row = this.rounds.get(op.hab.pre!, op.xid);
    return [
      phase,
      outbox.length,
      outbox.delivered.length,
      row?.phase,
      row?.querySaid,
      group?.contributions.size,
      group?.isApprovalWanted,
      group?.staged?.said,
      group?.updates.size,
      group?.sealedTo,
      group?.outboxes.sent,
    ].join();
  }

  /** The times at which an operation or a candidate has something to do that no packet announces. */
  private *dueTimes(): Iterable<number> {
    for (const { dueAt } of this.candidates.values()) yield dueAt;
    for (const { outbox, endsAt } of this.parting) yield outbox.retryAt ?? endsAt;
    for (const op of this.live.values()) {
      const waitsForUpdate = op.role === "holder" && this.isCommitted(op);
      yield waitsForUpdate ? this.lastAsks.dueAt(partyKey(op.grant, op.role), endOf(op)) : endOf(op);
      if (waitsForMembers(op)) yield op.signBy;
      if (!canStep(op)) continue;
      if (op.stepRetry.attempts > 0) yield op.stepRetry.next;
      const { retryAt } = op.outbox;
      if (retryAt !== null) yield retryAt;
      if (op.group) yield* op.group.outboxes.retryTimes();
      const resendAt = this.nextQueryAt(op);
      if (resendAt !== null) yield resendAt;
      if (op.group) yield op.group.retellAt;
      const askAt = op.dh.heldAskAt(op.xid);
      if (askAt !== null) yield askAt;
    }
  }

  /** When the issuer's query goes again, or null: the exchange is complete, or there is no query to repeat. */
  private nextQueryAt(op: LiveIssuance): number | null {
    const isAsking = op.issuer !== undefined && !op.exchanged && this.rounds.own(op.hab.pre!, op.xid) !== null;
    return isAsking ? op.issuer!.repeats.nextAt : null;
  }

  /** Say that the operation on `grant` changed: to what waits in this runtime, then to the host's sink. */
  changed(grant: string): void {
    this.deps.hby.db.facts.send({ kind: "issuance", grant });
    this.deps.changes?.push({ kind: "issuance", id: grant });
  }

  /** End a live operation: release its DH approval, remember why until the process ends, tell the sink. */
  end(op: LiveIssuance, state: IssuanceEndState, reason: string, { phase, code, keyCode }: EndDetail = {}): void {
    this.live.delete(partyKey(op.grant, op.role));
    this.lastAsks.forget(partyKey(op.grant, op.role));
    if (state !== "interrupted") op.dh.end(op.xid, state, code);
    const deadline = state === "expired" ? op.deadline : null;
    this.ended.set(partyKey(op.grant, op.role), {
      role: op.role,
      state,
      reason,
      ...(deadline && { deadline }),
      ...(phase && { phase }),
      ...(code && { code }),
      ...(keyCode && { keyCode }),
    });
    this.changed(op.grant);
  }

  /**
   * End, as abandoned with `reason`, every live operation of local group `group` whose local member or custodian is
   * `member`. Returns the Grants ended.
   */
  endBoundToMember(group: string, member: string, reason: string): string[] {
    const bound = [...this.live.values()].filter((op) => {
      const isItsRound = op.dh.member.pre === member || op.dh.round(op.xid)?.custodian === member;
      return op.hab.pre === group && op.group !== undefined && isItsRound;
    });
    for (const op of bound) this.end(op, "abandoned", reason);
    return bound.map(op => op.grant);
  }

  /** Grants of the live operations, and of those the stores prove resumable, whose habitat is `pre`. */
  grantsOf(pre: string): string[] {
    const grants = [...this.live.values()].filter(op => op.hab.pre === pre).map(op => op.grant);
    for (const { hab, grant, role } of this.candidates.values()) {
      if (hab.pre === pre && isResumable(this, { hab, grant, role })) grants.push(grant);
    }
    return [...new Set(grants)];
  }

  /**
   * Drop an operation that is done; its round ended, or waits for the Admit, by itself. A member who is away is still
   * sent what it is owed, as long as the members wait for each other.
   */
  private release(op: LiveIssuance): void {
    for (const outbox of op.group?.outboxes.unsent() ?? []) this.parting.push({ key: null, outbox, endsAt: op.signBy });
    this.live.delete(partyKey(op.grant, op.role));
    this.lastAsks.forget(partyKey(op.grant, op.role));
  }

  /**
   * Find the parties of pending Grants that no operation holds, and take on those that are ready.
   *
   * The pending exchange escrow is read whole only on a full pass; otherwise an `escrowed` packet names the Grant, and
   * a `habitat` packet the identifier whose Grants could not be told apart from a stranger's before.
   *
   * Looking at a candidate verifies its Grant again, so only the candidates that wait for something the packets name
   * are looked at; all of them when the worker starts or keys become usable.
   */
  private *takeOnCandidates(packets: PacketBatch): Operation<void> {
    const { db } = this.deps.hby;
    const arrived = packets.of("escrowed").filter(({ family }) => family === "epse").map(({ id }) => id);
    const localized = new Set(packets.of("habitat").map(({ pre }) => pre));
    if (packets.isFull) yield* restoreGrants(this);
    if (packets.isFull || localized.size > 0) {
      for (const [[grant]] of [...db.epse.getTopItemIter()]) {
        this.addCandidates(grant, packets.isFull ? null : localized);
      }
    }
    for (const grant of arrived) this.addCandidates(grant, null);
    const looksAtAll = packets.isFull || packets.has("signerHeld");
    const look: WrapperLook = packets.isFull ? "stored" : "indexed";
    const named = this.namedByFacts(packets);
    for (const [key, candidate] of [...this.candidates]) {
      // A round this side is committed to outlives its Grant's deadline.
      const isOver = this.deps.clock.now() >= candidate.dueAt && !isResumable(this, candidate);
      const isNamed = !candidate.awaits.isDisjointFrom(named);
      if (isOver || this.isSpokenFor(key)) this.candidates.delete(key);
      else if (looksAtAll || isNamed) yield* this.consider(key, candidate, look);
    }
  }

  /**
   * The ids a candidate may wait for that the packets name.
   *
   * - `escrowed`: the Grant arrived, or arrived again with more signatures
   * - `exn`: the Grant was accepted
   * - `exn` of a custodian's final proof, and `registry`: {@link provable}
   * - `registryRoot`: the holder's root, or a member's copy, was retained
   * - `kel`, `receipt`: a party's or an issuer's key state arrived
   * - `habitat`: a local identifier or its member list changed
   */
  private namedByFacts(packets: PacketBatch): ReadonlySet<string> {
    return new Set([
      ...packets.of("escrowed").map(({ id }) => id),
      ...packets.of("exn").map(({ said }) => said),
      ...this.provable(packets),
      ...packets.of("registryRoot").map(({ aid }) => aid),
      ...packets.of("kel").map(({ pre }) => pre),
      ...packets.of("receipt").map(({ pre }) => pre),
      ...packets.of("habitat").map(({ pre }) => pre),
    ]);
  }

  /** The Grants whose final proof the packets report as stored, and the registries that advanced. */
  private provable(packets: PacketBatch): ReadonlySet<string> {
    const { exns } = this.deps.hby.db;
    const grants = packets.of("exn").map(({ said }) => provenGrant(exns.get([said]))).filter((said) => said !== null);
    return new Set([...grants, ...packets.of("registry").map(({ regk }) => regk)]);
  }

  /** Whether a party's Grant is held by an operation, or was given its answer in this process. */
  private isSpokenFor(key: string): boolean {
    return this.live.has(key) || this.refused.has(key) || this.ended.has(key);
  }

  /** Remember the local parties of one pending Grant, only those named by `habs` when it is given. */
  private addCandidates(grant: string, habs: ReadonlySet<string> | null): void {
    const parties = grantParties(this.deps.hby, grant);
    if (!parties) return;
    for (const [hab, role] of [[parties.issuer, "issuer"], [parties.holder, "holder"]] as const) {
      if (!hab || (habs && !habs.has(hab.pre!)) || this.isSpokenFor(partyKey(grant, role))) continue;
      const key = partyKey(grant, role), awaits = awaitedBy(this.deps.hby, hab, parties.serder);
      // A Grant that arrives again keeps the time it was first seen with.
      const dueAt = this.candidates.get(key)?.dueAt ?? this.deps.clock.now() + HUMAN_WAIT_MS;
      this.candidates.set(key, { hab, grant, role, dueAt, awaits });
    }
  }

  /**
   * Take on a candidate whose stores are ready; keep one that waits; drop one whose Grant is no longer pending.
   *
   * @param look Where to look for a custodian's proof.
   */
  private *consider(key: string, candidate: Candidate, look: WrapperLook): Operation<void> {
    const { deps } = this, { hab, grant, role } = candidate;
    const parties = grantParties(deps.hby, grant);
    if (!parties || deps.hby.habs.get(hab.pre!) !== hab || partyComplete(deps, grant, role)) {
      this.candidates.delete(key);
      return;
    }
    const deadline = deps.exc.exchangeDeadline(parties.serder), expires = deadline ? timestampMicros(deadline) : null;
    if (expires !== null) candidate.dueAt = dueMs(expires);
    // A group's members, or the nested evidence, may have changed since the last look.
    candidate.awaits = awaitedBy(deps.hby, hab, parties.serder);
    if (isResumable(this, candidate)) {
      if (!isKeeperOpen(hab)) return;
      this.candidates.delete(key);
      yield* this.takeOn(candidate);
      return;
    }
    const isGroup = isLocalGroupHab(deps.hby, hab);
    if (!isGroup || !isKeeperOpen(hab)) return;
    if (!(yield* followGroup(this, candidate, look))) return;
    this.candidates.delete(key);
    this.changed(grant);
  }

  /**
   * Go on with a Grant from its stored round. One the exchange can no longer resume is refused and reads from the stores.
   */
  private *takeOn(found: GrantParty): Operation<void> {
    try {
      yield* this.adopt(found);
    } catch (error) {
      this.refuse(found, error);
    }
  }

  /**
   * Try this party no more in this process.
   *
   * - a refusal means the stores no longer support it, and status reads from them
   * - any other failure is this Grant's alone, so it cannot stop the other operations: it reads `failed`, or `interrupted`
   *   for a stored round, which goes on when the next process starts
   */
  private refuse({ hab, grant, role }: GrantParty, error: unknown): void {
    this.refused.add(partyKey(grant, role));
    if (error instanceof ValidationError) return;
    // A stored round is not over: the next process goes on with it.
    const goesOn = isRoundOpen(roundOf(this, hab, grant));
    this.remember(grant, { role, state: goesOn ? "interrupted" : "failed", reason: message(error) });
    this.changed(grant);
  }

  /**
   * Go on with a round where the stores say it is. The person consented before; what this side signed is sent again as it
   * is. A round whose time passed while no process ran ends here.
   */
  private *adopt(found: GrantParty): Operation<void> {
    const { deps } = this, { hab, grant, role } = found, dh = deps.dhkes.dhke(hab), row = roundOf(this, hab, grant)!;
    const { serder } = grantParties(deps.hby, grant)!, isGroup = isLocalGroupHab(deps.hby, hab);
    // The members have not all signed the Grant: only its body and disclosure are here.
    const isUnsigned = row.phase === "sign";
    const stored: ExchangeInput = { serder, nests: loadNests(deps.hby.db, grant) };
    const retained = isUnsigned ? stored : deps.exc.retainedInput(grant, { pending: true });
    if (!retained) {
      dh.end(grantTransactionId(serder), "expired");
      this.changed(grant);
      return;
    }
    const issuer = role === "issuer" && !isGroup ? yield* this.issuerPart(hab, retained) : undefined;
    // An issuer that has the reply knows that its Grant arrived; before that, the peer may have seen nothing.
    if (issuer && row.phase !== "agree") issuer.sent = true;
    const op = this.liveEntry(found, retained, isGroup ? new GroupPart() : undefined);
    op.issuer = issuer;
    this.ended.delete(partyKey(grant, role));
    this.live.set(partyKey(grant, role), op);
    dh.resendReply(op.xid);
    this.changed(grant);
  }

  /** The live entry of an operation on a Grant. Its end is not known while a group's members have not signed the Grant. */
  liveEntry({ hab, grant, role }: GrantParty, { serder, nests }: ExchangeInput, group?: GroupPart): LiveIssuance {
    const { deps } = this, dh = deps.dhkes.dhke(hab), xid = grantTransactionId(serder);
    const credential = nests![0].body as SerderACDC, deadline = dh.round(xid)?.due ?? null;
    return {
      grant,
      xid,
      role,
      deadline,
      hab,
      dh,
      peer: role === "issuer" ? serder.sad!.ri as string : serder.pre!,
      credential: credential.said!,
      registry: credential.regid!,
      expires: deadline ? timestampMicros(deadline) : null,
      signBy: deps.clock.now() + HUMAN_WAIT_MS,
      group,
      phase: PHASES[dh.phaseOf(xid) ?? "agree"],
      exchanged: false,
      outbox: new DeliveryOutbox(deps.retry),
      stepRetry: new RetryBackoff(deps.retry),
      finished: false,
      turn: new OperationTurn(deps.owners),
    };
  }

  /** What an issuer's operation sends and anchors, read from its stored Grant. */
  *issuerPart(hab: Hab, retained: ExchangeInput, auths?: WitnessAuthMap): Operation<IssuerPart> {
    const credential = retained.nests![0].body as SerderACDC;
    if (this.deps.rgy.regs.get(credential.regid!)?.hab !== hab) {
      throw new ValidationError("Issuance requires the selected issuer's managed local registry");
    }
    const { raw, grantWire } = yield* grantWires(retained);
    const repeats = new QueryRepeats(this.deps.queryResendMs ?? ISSUANCE_QUERY_RESEND_MS);
    return { credential, raw, grantWire, repeats, auths, sent: false, supportMark: null };
  }

  /** Return once a Grant deadline is reached, so a step that does not return is cut off there. */
  private *expired(expires: bigint): Operation<"expired"> {
    yield* waitUntil(this.deps.clock, dueMs(expires));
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
    const member = localGroupMember(hby, recipient.pre!), missed: unknown[] = [];
    for (const dest of remoteGroupMembers(hby, member, groupSigningMembers(hby, recipient.pre!))) {
      try {
        reached.push(...yield* delivery.deliver({ ...message, dest }));
      } catch (error) {
        missed.push(error);
      }
    }
    if (missed.length > 0) throw new PartlyDeliveredError(reached, missed[0]);
    return reached;
  }

  /**
   * Deliver to a peer of a live operation. One member of a peer group who is away does not hold the operation up: what
   * reached another member counts, and goes again beside the operation until every endpoint took it.
   */
  private *deliverToSome(op: LiveIssuance, message: DeliveryMessage): Operation<string[]> {
    try {
      return yield* this.deliverToParty(message);
    } catch (error) {
      if (!(error instanceof PartlyDeliveredError)) throw error;
      this.part(message, endOf(op));
      return [...error.deliveries];
    }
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
      { deliver: (message) => this.deliverToSome(op, message) },
      this.deps.clock,
      op.expires === null ? this.deps.retry?.boundMs ?? ISSUANCE_RETRY_BOUND_MS : undefined,
    );
  }

  /**
   * One pass: send the peer what is queued, step only once that queue is empty, send what the step queued.
   *
   * A group's members have queues of their own. One who is away keeps its messages waiting and not the operation.
   */
  private *advance(op: LiveIssuance): Operation<"stepped"> {
    const owedBefore = op.outbox.length > 0, toldBefore = op.group?.outboxes.sent;
    let owedByStep = false, isSent = yield* this.drain(op);
    if (isSent) {
      if (!op.finished) yield* this.step(op);
      owedByStep = op.outbox.length > 0;
      isSent = yield* this.drain(op);
    }
    if (op.group) yield* op.group.outboxes.drain(this.transport, this.deps.clock);
    const isOver = isSent && op.finished;
    if (isOver) this.release(op);
    // A phase counts as reached only once nothing is owed, so an emptied outbox is a change of its own.
    const hasSentOwed = isSent && (owedBefore || owedByStep), hasTold = op.group?.outboxes.sent !== toldBefore;
    if (hasSentOwed || hasTold || isOver) this.changed(op.grant);
    return "stepped";
  }

  /** Record a phase change of a live operation and tell the sink; the group steps call it too. */
  setPhase(op: LiveIssuance, phase: IssuancePhase): void {
    if (op.phase === phase) return;
    op.phase = phase;
    this.changed(op.grant);
  }

  /** Say what this member of a group could not do, or that nothing is in its way any more. */
  notice(op: LiveIssuance, notice: IssuanceNotice | null): void {
    const part = op.group!,
      isSame = part.notice?.reason === notice?.reason && part.notice?.registry === notice?.registry;
    if (isSame) return;
    part.notice = notice;
    this.changed(op.grant);
  }

  /** Announce whether a proposal of the round waits for this member's approval, when that changed. */
  askApproval(op: LiveIssuance, isWanted: boolean): void {
    const part = op.group!;
    if (part.isApprovalWanted === isWanted) return;
    part.isApprovalWanted = isWanted;
    this.changed(op.grant);
  }

  /**
   * Whether a live operation for `grant` (or only its party `role`) still holds a message the transport has not taken. One
   * for a member who was tried and is away does not count: nobody waits for that member.
   */
  owes(grant: string, role?: IssuanceRole): boolean {
    if (!role) return this.owes(grant, "issuer") || this.owes(grant, "holder");
    const op = this.liveOf(grant, role);
    return op !== undefined && (op.outbox.length > 0 || op.group?.outboxes.hasUntried === true);
  }

  /** One pass of an operation. A group's member first does what the group adds, and then its round, if it is its to run. */
  private *step(op: LiveIssuance): Operation<"stepped"> {
    this.learnDeadline(op);
    if (this.isSuperseded(op)) {
      this.end(op, "superseded", SUPERSEDED);
      return "stepped";
    }
    // Its Grant left the store.
    if (op.dh.round(op.xid)?.outcome === "expired") {
      this.expire(op);
      return "stepped";
    }
    const isRunHere = op.group === undefined || (yield* stepGroup(this, op));
    if (isRunHere && !op.finished) yield* this.stepRound(op);
    return "stepped";
  }

  /** The Grant of an issuing group has a deadline from the moment its members' signatures authenticate it. */
  private learnDeadline(op: LiveIssuance): void {
    const due = op.expires === null ? op.dh.round(op.xid)?.due : undefined;
    if (!due) return;
    op.deadline = due;
    op.expires = timestampMicros(due);
  }

  /** Whether the group's keys changed since this member approved a Grant that its group has not signed. */
  private isSuperseded({ dh, xid, hab }: LiveIssuance): boolean {
    const row = dh.round(xid);
    return row !== null && isVoid(row, hab);
  }

  private *stepRound(op: LiveIssuance): Operation<void> {
    const { issuer, dh } = op, src = dh.member.pre!;
    if (issuer && !issuer.sent) {
      this.enqueue(op, {
        src,
        dest: op.peer,
        msg: concatBytes(this.discloser.proofSupport(issuer.raw, op.hab), issuer.grantWire),
      });
      issuer.supportMark = this.discloser.proofSupportMark(issuer.raw, op.hab);
      issuer.sent = true;
    }
    dh.answerHeld(op.xid);
    const keyCode = dh.unsupportedKey(op.xid);
    if (keyCode !== null) return yield* this.endUnsupported(op, keyCode);
    while (dh.outgoing.length) {
      const { dest, msg } = dh.outgoing.pull()!;
      this.enqueue(op, { src, dest, msg });
    }
    if (issuer && dh.complete(op.xid)) {
      const progress = dh.settleReply(op.xid);
      if (progress === "pending") {
        op.exchanged = true;
        return this.setPhase(op, "peerKeyStatePending");
      }
      if (progress === "refused") this.askAgain(op, issuer.repeats);
    }
    op.exchanged = dh.complete(op.xid);
    if (op.exchanged) yield* issuer ? this.finish(op, issuer) : this.receive(op);
    else if (issuer) this.sendDueQuery(op, issuer.repeats);
  }

  /** The holder rotated away from the keys of its reply: the same query goes again, and its reply comes under new keys. */
  private askAgain(op: LiveIssuance, repeats: QueryRepeats): void {
    this.setPhase(op, "exchangingKeys");
    repeats.restart();
  }

  /**
   * End a round whose peer sent a key no salt is derived from. A holder tells the issuer while it still takes an answer;
   * an issuer has no message for it.
   */
  private *endUnsupported(op: LiveIssuance, keyCode: string): Operation<void> {
    const isHolder = op.role === "holder", reason = isHolder ? HOLDER_UNSUPPORTED : ISSUER_UNSUPPORTED;
    this.end(op, "suiteUnsupported", reason, { keyCode });
    if (isHolder && !op.group) yield* this.spurnEnded(op, "dhke-unsupported");
  }

  /**
   * Queue the issuer's DH query when it is due. It is made and dated as it goes out, so its age is counted from its
   * release and not from the consent; every repeat carries the same bytes. After a rotation of the issuer the same body
   * goes again under the new keys, behind the KEL that proves them.
   */
  private sendDueQuery(op: LiveIssuance, repeats: QueryRepeats): void {
    const { dh } = op, now = this.deps.clock.now(), address = { src: dh.member.pre!, dest: op.peer };
    // The Grant of a group is on its way already; its query follows whenever the members have signed it.
    const isMade = this.rounds.own(op.hab.pre!, op.xid) !== null && !dh.needsNewSignature(op.xid);
    const isUnsigned = op.group !== undefined && !isMade;
    if (isUnsigned) return;
    const hasRotated = dh.needsNewSignature(op.xid);
    if (hasRotated) repeats.restart();
    if (now < repeats.nextAt) return;
    if (hasRotated) this.enqueue(op, { ...address, msg: this.discloser.kel(op.hab) });
    this.enqueue(op, { ...address, msg: () => dh.outstandingQuery(op.xid) });
    repeats.sent(now);
  }

  /**
   * Holder, replied: try each accepted registry update of the issuer until one proves the salt, then finish the Grant.
   * The issuance is then complete but for the holder's separate Admit consent.
   */
  private *receive(op: LiveIssuance): Operation<void> {
    const { dh } = op, proof = dh.prove(op.xid);
    if (proof === "waiting") {
      const isUpdated = this.deps.rgy.store.headEvent(op.registry)?.ilk === "bup";
      return this.setPhase(op, op.group && isUpdated ? "awaitingRoot" : "awaitingAnchor");
    }
    if (proof === "unopenable") {
      this.end(op, "headUnopenable", NOT_OPENED);
      return yield* this.spurnEnded(op, "dhke-unopenable");
    }
    this.setPhase(op, "proving");
    const isReplyMine = dh.proposal(op.xid) !== null;
    yield* dh.finish(op.xid);
    if (!this.deps.exc.complete(op.grant)) throw new ValidationError("Issued Grant remains unaccepted");
    if (op.group && isReplyMine) yield* shareProof(this, op);
    op.finished = true;
  }

  /** Everything the holder needs to verify the credential and its state, as it is now. */
  *supportOf(op: LiveIssuance): Operation<Uint8Array> {
    const { raw } = yield* grantWires(this.deps.exc.retainedInput(op.grant)!);
    return this.discloser.proofSupport(raw, op.hab);
  }

  /** Queue that support for the peer. */
  *sendSupport(op: LiveIssuance): Operation<void> {
    this.enqueue(op, { src: op.dh.member.pre!, dest: op.peer, msg: yield* this.supportOf(op) });
  }

  /** Tell the issuer why this holder's wallet ended the round, while the issuer still takes an answer. */
  private *spurnEnded(op: LiveIssuance, code: SpurnCode): Operation<void> {
    const isAnswerable = !reached(this.deps.clock, op.expires)
      && !this.deps.exc.retainedInput(op.grant, { pending: true })?.serder.sad?.p;
    if (!isAnswerable) return;
    const { src, dest, wire } = yield* spurnIssuance(this, op.grant, code);
    this.part({ src, dest, msg: wire, sender: src }, endOf(op));
  }

  /** DH is complete: stage and anchor the BUP under the live authorisation, finish the Grant, send proof support. */
  private *finish(op: LiveIssuance, issuer: IssuerPart): Operation<void> {
    const { rgy, receiptor, derived } = this.deps, { dh } = op;
    dh.keepRoots(op.xid);
    // An accepted update means a restart came after the anchor: never stage a second one. `finish` below proves the
    // head opens this credential as issued against the kept root, or the issuance fails.
    if (rgy.store.headEvent(op.registry)?.ilk === "rip") {
      this.setPhase(op, "awaitingAnchor");
      const reg = rgy.regs.get(op.registry)!;
      const custody = new RegistryCustody({ hby: this.deps.hby, hab: op.hab, registry: rgy.store, store: derived });
      const author = new RegistryAuthor(rgy, receiptor, custody);
      const { event } = author.stage(reg, issuer.credential, "issued", { auths: issuer.auths });
      // From here the update is finished also after the Grant's deadline.
      dh.markStaged(op.xid);
      if (!op.group) yield* author.anchor(reg, event, issuer.auths);
      else if (!(yield* proposeUpdate(this, op, event))) return;
    }
    this.setPhase(op, "proving");
    yield* dh.finish(op.xid);
    if (!this.deps.exc.complete(op.grant)) throw new ValidationError("Issued Grant remains unaccepted");
    // The Grant send already carried the support; proving added the anchoring event and the registry update.
    const support = issuer.supportMark
      ? this.discloser.proofSupportSince(issuer.raw, op.hab, issuer.supportMark)
      : this.discloser.proofSupport(issuer.raw, op.hab);
    this.enqueue(op, { src: dh.member.pre!, dest: op.peer, msg: support });
    if (op.group) yield* shareProof(this, op);
    op.finished = true;
  }
}

/** Whether a step of `op` can do anything: its signer is here. */
function canStep(op: LiveIssuance): boolean {
  return op.dh.member.canSign();
}

/** Whether `op` is of an issuing group, whose update its members sign. */
function waitsForMembers({ group, role }: LiveIssuance): boolean {
  return group !== undefined && role === "issuer";
}

/** Whether a Grant its group has not signed can never be signed, because the group's keys changed. */
function isVoid({ phase, consentedAt, outcome }: DhkeRoundRecord, group: Hab): boolean {
  return phase === "sign" && outcome === undefined && consentedAt !== group.kever?.lastEst.d;
}

/** Where a round's stored phase puts an operation that no step has looked at yet. */
const PHASES: Readonly<Record<DhkePhase, IssuancePhase>> = {
  sign: "awaitingGrantSignatures",
  declare: "awaitingExchangeConsent",
  agree: "exchangingKeys",
  commit: "awaitingAnchor",
  confirm: "awaitingAnchor",
};

/** Whether the Keeper gives access to registry roots; a locked one does not until it is unlocked. */
function isKeeperOpen(hab: Hab): boolean {
  try {
    hab.mgr.requireRegistryRootAccess();
    return true;
  } catch (error) {
    if (error instanceof ValidationError) return false;
    throw error;
  }
}

/** When an operation ends (epoch ms): at its Grant's deadline, or while there is none when its members' time is over. */
function endOf({ expires, signBy }: Pick<LiveIssuance, "expires" | "signBy">): number {
  return expires === null ? signBy : dueMs(expires);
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

/** The round of a Grant's local party, over or not, also for a Grant that left the store. */
function roundOf(ops: IssuanceOperations, hab: Hab, grant: string): DhkeRoundRecord | null {
  return ops.rounds.find(grant).find(({ aid }) => aid === hab.pre)?.row ?? null;
}

/** Whether a restarted process can go on with a party's Grant: its round is open. */
function isResumable(ops: IssuanceOperations, { hab, grant, role }: GrantParty): boolean {
  const row = roundOf(ops, hab, grant);
  return isRoundOpen(row) && (row!.role === "issuer") === (role === "issuer");
}

/** What an exchange that ran out of time had waited for. */
function expiredReason(role: IssuanceRole, phase: ExpiredPhase): string {
  switch (phase) {
    case "sign":
      return UNSIGNED;
    case "declare":
      return EXPIRED;
    case "commit":
      return NOT_STAGED;
    case "confirm":
      return role === "issuer" ? NOT_ANCHORED : NO_ROOT;
    case "agree":
      return role === "issuer" ? NO_REPLY : NO_QUERY;
  }
}

/** The accepted Spurn that answers `grant`, or null. */
function spurnOf(hby: Habery, grant: string): SerderKERI | null {
  const response = hby.db.erpy.get([grant]);
  const serder = response ? hby.db.exns.get([response.qb64]) : null;
  return serder?.route === "/ipex/spurn" && serder.pvrsn.major >= 2 ? serder : null;
}

/** What the holder said with its Spurn. */
function spurnReason(spurn: SerderKERI): string {
  const { m } = spurn.sad!.a as { m?: unknown };
  return typeof m === "string" && m ? `${DECLINED}: ${m}` : DECLINED;
}

/** Which party of a spurned Grant a read is for: the one asked for, else the issuer when it is local. */
function spurnedRole(hby: Habery, spurn: SerderKERI, { role }: IssuanceParty): IssuanceRole {
  return role ?? (hby.habs.has(spurn.sad!.ri as string) ? "issuer" : "holder");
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
 * What a party of pending Grant `serder` waits for before it can be resumed or followed, by the ids packets name.
 *
 * - the Grant itself, and its sender, whose key state authenticates it
 * - the local party, and for a group its members, one of which may be the custodian
 * - the registries of the disclosed credentials, and their issuers, whose key state anchors the updates
 */
function awaitedBy(hby: Habery, hab: Hab, serder: SerderKERI): ReadonlySet<string> {
  const nests = loadNests(hby.db, serder.said!);
  const awaits = new Set([serder.said!, serder.pre!, hab.pre!, ...registriesOf(nests)]);
  for (const { body } of nests) if (body instanceof SerderACDC && body.issuer) awaits.add(body.issuer);
  if (isLocalGroupHab(hby, hab)) {
    awaits.add(localGroupMember(hby, hab.pre!).pre!);
    for (const member of groupSigningMembers(hby, hab.pre!)) awaits.add(member);
  }
  return awaits;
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
  if (hab.mgr.hasRegistryRoot(hab.pre!, credential.regid!)) throw new RegistryUsedError(credential.regid!);
  const prepared = yield* discloser.prepareIssuanceGrantBody(hab.pre!, credential, options);
  const isTaken = ops.rounds.isTaken(hab.pre!, prepared.exn);
  if (isTaken) throw new ValidationError("Another Grant already has the DH round of this transaction");
  const source = isAnchorRequired(prepared.exn)
    ? yield* anchorExchange(deps.hby, deps.receiptor, hab, prepared.exn, draft.auths)
    : undefined;
  const grantWire = exchangeWire(hab, prepared.exn, prepared.nests, source);
  const wire = concatBytes(discloser.proofSupport(prepared.raw, hab), grantWire);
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
 * The exact pending Grant a local party may consent to, with its deadline. Refuses a source seal the Grant does not
 * call for, a group
 * identifier, an issuance already begun, a Grant that is not this party's, and an issuer without its registry;
 * a Grant past its deadline is refused with `KramRefusedError`.
 */
function selectGrant(ops: IssuanceOperations, hab: Hab, grant: string, role: IssuanceRole) {
  const { deps } = ops;
  requireIndividual(deps, hab);
  if (ops.liveOf(grant, role) || partyComplete(deps, grant, role)) {
    throw new ValidationError("Issuance was already begun for this Grant");
  }
  const retained = deps.exc.retainedInput(grant, { pending: true });
  const credential = retained?.nests?.[0]?.body;
  const isSealedUnasked = !!retained?.sourceSeals?.length && !isAnchorRequired(retained.serder);
  if (
    !retained || !(credential instanceof SerderACDC) || !credential.regid
    || (role === "issuer" ? retained.serder.pre : retained.serder.sad!.ri) !== hab.pre
    || isSealedUnasked || retained.ptds?.length || retained.essrs?.length
  ) {
    refuseLapsedGrant(deps, grant);
    throw new ValidationError("Select the exact pending issuance Grant for this local party");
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
 * issuer is the Grant's sender. Approves the DH exchange and its query, which is signed as it goes out, and records the
 * authorisation, including the later KEL signature that anchors the registry
 * update, in memory. Returns after local commit; `processOnce` does the rest.
 *
 * @throws ValidationError for a Grant that is not this identifier's exact
 * pending issuance, an unmanaged registry, a group identifier, or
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
    throw new ValidationError("Select the exact pending issuance Grant for this local party");
  }
  const { retained } = selectGrant(ops, hab, grant, "issuer");
  const issuer = yield* ops.issuerPart(hab, retained, auths);
  const xid = deps.dhkes.dhke(hab).approve(grant), op = ops.liveEntry({ hab, grant, role: "issuer" }, retained);
  op.issuer = issuer;
  ops.begin(op);
  ops.changed(grant);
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
    const { state, role, reason, deadline, phase, code, keyCode } = ended;
    return {
      state,
      role,
      reason,
      ...(deadline && { deadline }),
      ...(phase && { phase }),
      ...(code && { code }),
      ...(keyCode && { keyCode }),
    };
  }
  if (live && !ops.isLapsed(live)) {
    const failure = live.outbox.failure ?? failureOf(live.stepRetry) ?? live.group?.outboxes.failure,
      notice = live.group?.notice,
      isApprovalWanted = live.group !== undefined && isApprovalAsked(ops, live);
    return {
      state: "active",
      role: live.role,
      phase: isApprovalWanted ? "awaitingApproval" : live.phase,
      ...(isApprovalWanted && { needs: "approval" as const }),
      deadline: live.deadline ?? undefined,
      ...(failure && { failure }),
      ...(notice && { notice }),
    };
  }
  if (!parties) return departedStatus(ops, grant, party);
  const { serder, issuer, holder } = parties, db = deps.hby.db;
  if (partyComplete(deps, grant, chosen!)) {
    const admitted = !!db.erpy.get([grant]);
    if (chosen === "issuer") return issuedStatus(ops, issuer!, grant);
    if (admitted) return { state: "done", role: "holder", phase: "admitted" };
    const isUnread = isLocalGroupHab(deps.hby, holder!) && awaitsRoot(deps.hby, holder!, serder);
    if (isUnread) return { state: "active", role: "holder", phase: "awaitingRoot" };
    return { state: "active", role: "holder", phase: "awaitingAdmitConsent", needs: "admit" };
  }
  const role: IssuanceRole = chosen!, hab = (role === "issuer" ? issuer : holder)!;
  return storedStatus(ops, { hab, grant, role }, serder);
}

/** Status of a pending Grant that no operation of this process holds, from its stored round. */
function storedStatus(
  ops: IssuanceOperations,
  { hab, grant, role }: GrantParty,
  serder: SerderKERI,
): IssuanceStatus {
  const { deps } = ops, row = roundOf(ops, hab, grant), isGroup = isLocalGroupHab(deps.hby, hab);
  const ended = row && endedStatus(deps.hby, row);
  if (ended) return ended;
  if (row && isVoid(row, hab)) return { state: "superseded", role, reason: SUPERSEDED };
  const deadline = row?.due ?? deps.exc.exchangeDeadline(serder) ?? undefined, phase = row?.phase ?? "declare";
  // The members of an issuing group have not all signed its Grant, which has no deadline before that.
  const isUnsigned = isGroup && role === "issuer" && !deadline;
  if (!deadline && !isUnsigned) {
    // KRAM pruned the Grant's cache row at its deadline, before the escrow sweep ejected the Grant.
    refuseLapsedGrant(deps, grant);
    throw new ValidationError(NEVER_BEGUN);
  }
  if (phase === "confirm") return { state: "active", role, phase: "awaitingAnchor", deadline };
  const isPast = deadline !== undefined && reached(deps.clock, timestampMicros(deadline));
  if (isPast) {
    // An issuer that never began its Grant waited for nobody.
    const waited = role === "issuer" && phase === "declare" ? {} : { phase };
    return { state: "expired", role, reason: expiredReason(role, phase), deadline, ...waited };
  }
  if (phase === "commit") {
    const isUnconfirmed = row?.heldReply !== undefined;
    return { state: "active", role, phase: isUnconfirmed ? "peerKeyStatePending" : "awaitingAnchor", deadline };
  }
  if (phase !== "declare") return { state: "active", role, phase: PHASES[phase], deadline };
  if (role === "issuer" && !isGroup) return { state: "interrupted", role, reason: NEVER_BEGUN };
  if (!isUnsigned && !deps.exc.retainedInput(grant, { pending: true })) throw new ValidationError(NEVER_BEGUN);
  if (row?.unsupported) {
    return { state: "suiteUnsupported", role, reason: HOLDER_UNSUPPORTED, deadline, keyCode: row.unsupported };
  }
  // The group went on without this member, which only needs a root to read the update with.
  const isWithoutMember = isGroup && isUpdated(deps, serder);
  if (isWithoutMember) {
    return { state: "active", role, phase: heldRoot(deps, hab, grant) ? "proving" : "awaitingRoot", deadline };
  }
  return { state: "active", role, phase: "awaitingExchangeConsent", needs: "exchange", deadline };
}

/** Whether the registries of a Grant's credentials have an accepted update. */
function isUpdated({ hby, rgy }: IssuanceDeps, grant: SerderKERI): boolean {
  const registries = [...registriesOf(loadNests(hby.db, grant.said!))];
  return registries.length > 0 && registries.every((registry) => rgy.store.headEvent(registry)?.ilk === "bup");
}

/** What the stored outcome of a round says, or null for one that goes on or was completed. */
function endedStatus(hby: Habery, row: DhkeRoundRecord): IssuanceStatus | null {
  const { grant, outcome, phase, code, unsupported, due: deadline } = row,
    role = row.role === "issuer" ? "issuer" : "holder";
  switch (outcome) {
    case "spurned": {
      const spurn = spurnOf(hby, grant!), reason = spurn ? spurnReason(spurn) : DECLINED;
      return { state: "spurned", role, reason, ...(code && { code }) };
    }
    case "expired": {
      const waited = phase ?? "agree";
      return { state: "expired", role, reason: expiredReason(role, waited), deadline, phase: waited };
    }
    case "headUnopenable":
      return { state: "headUnopenable", role, reason: NOT_OPENED };
    case "suiteUnsupported": {
      const reason = role === "holder" ? HOLDER_UNSUPPORTED : ISSUER_UNSUPPORTED;
      return { state: "suiteUnsupported", role, reason, ...(unsupported && { keyCode: unsupported }) };
    }
    case "superseded":
      return { state: "superseded", role, reason: SUPERSEDED };
    case "abandoned":
      return { state: "abandoned", role, reason: GIVEN_UP };
    case "failed":
      return { state: "failed", role, reason: FAILED };
    default:
      return null;
  }
}

/** Status of a Grant that left the store: the outcome its round kept, or the Spurn that removed it. */
function departedStatus(ops: IssuanceOperations, grant: string, party: IssuanceParty): IssuanceStatus {
  const { deps } = ops, wanted = party.role && (party.role === "issuer" ? "issuer" : "issuee");
  const row = ops.rounds.find(grant).find(({ row: { role } }) => wanted === undefined || role === wanted)?.row;
  const ended = row && endedStatus(deps.hby, row);
  if (ended) return ended;
  const spurn = spurnOf(deps.hby, grant);
  if (spurn) return { state: "spurned", role: spurnedRole(deps.hby, spurn, party), reason: spurnReason(spurn) };
  refuseLapsedGrant(deps, grant);
  throw new ValidationError("No issuance was begun for this Grant");
}

/** Status of an accepted Grant for its issuer: what an individual knows of the holder's Admit. */
function issuedStatus(ops: IssuanceOperations, hab: Hab, grant: string): IssuanceStatus {
  const row = roundOf(ops, hab, grant);
  const isSpurned = row?.outcome === "spurned";
  if (isSpurned) return endedStatus(ops.deps.hby, row)!;
  if (row?.outcome === "shared") return { state: "done", role: "issuer", phase: "shared" };
  const isLate = isRoundOpen(row) && reached(ops.deps.clock, timestampMicros(row!.due));
  return { state: "done", role: "issuer", phase: isLate ? "unconfirmed" : "issued" };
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
  /**
   * Present when the issuer's key exchange cannot be answered here: the CESR code of its public key. Consent then only
   * ends the exchange and tells the issuer so; {@link spurnIssuance} declines the Grant.
   */
  unsupportedKey?: string;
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
      const keyCode = status.state === "suiteUnsupported" ? status.keyCode : undefined;
      const isAwaitingConsent = status.state === "active" && status.needs === "exchange";
      if (!isAwaitingConsent && keyCode === undefined) continue;
      const { retained, credential, deadline } = selectGrant(ops, holder, grant, "holder");
      found.push({
        grant,
        holder: holder.pre!,
        issuer: retained.serder.pre!,
        credential: credential.said!,
        registry: credential.regid!,
        deadline,
        ...(keyCode && { unsupportedKey: keyCode }),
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

/**
 * What a wait on an issuance wants; an issuance that is done or ended satisfies every one.
 * - `ended`: nothing less
 * - `admit`: also where the holder's Admit consent is needed
 * - `approval`: also where this member's approval of a proposal of its group is needed, or the Admit consent
 */
export type IssuanceWant = "ended" | "admit" | "approval";

/** Options for {@link waitForIssuance}. */
export interface IssuanceWaitOptions extends IssuanceParty {
  /** Wall-clock budget. */
  timeoutMs: number;
  /** Defaults to `ended`. */
  want?: IssuanceWant;
}

/** Wait until an issuance reaches what `want` names, with every message of that step sent. */
export interface IssuanceWatch extends IssuanceParty {
  readonly kind: "issuance";
  readonly ops: IssuanceOperations;
  readonly grant: string;
  readonly want: IssuanceWant;
}

export const ISSUANCE_WATCH: WatchRule<IssuanceWatch, IssuanceStatus> = {
  wakes: {
    issuance: (fact, watch) => fact.grant === watch.grant,
    // Without a live operation the stored exchanges decide: the Grant's acceptance and its Admit.
    exn: (fact, watch) => concernsExchange(watch.ops.deps.hby.db, fact.said, watch.grant),
    // A group's member that accepted the Grant by another member's proof waits for its copy of the root.
    registryRoot: (fact, watch) => grantParties(watch.ops.deps.hby, watch.grant)?.holder?.pre === fact.aid,
  },
  key: ({ grant }) => grant,
  read({ ops, grant, role, want }) {
    const status = issuanceStatus(ops, grant, { role });
    // A phase is not reached while the step that produced it still owes a delivery: the host would stop its workers first.
    const isReached = isIssuanceAt(status, want) && !ops.owes(grant, role);
    const dueAt = status.state === "active" ? timestampDueMs(status.deadline) : null;
    // A holder that replied waits past the deadline for the issuer's update; its operation reports how that ends.
    const isAhead = dueAt !== null && dueAt > ops.deps.clock.now();
    return { status, isReached, changesAt: isAhead ? dueAt : null };
  },
};

/** Whether `status` is what `want` names. */
function isIssuanceAt(status: IssuanceStatus, want: IssuanceWant): boolean {
  if (status.state !== "active") return true;
  if (want === "ended") return false;
  return status.needs === "admit" || (want === "approval" && status.needs === "approval");
}

/**
 * Observe until the issuance is where `want` says, or the budget expires. Starts no
 * worker and drives nothing: someone else must call `processOnce`.
 */
export function* waitForIssuance(
  results: ResultWatcher,
  ops: IssuanceOperations,
  grant: string,
  { timeoutMs, want = "ended", role }: IssuanceWaitOptions,
): Operation<WaitResult<IssuanceStatus>> {
  return yield* results.wait({ kind: "issuance", ops, grant, role, want }, timeoutMs);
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
    throw new ValidationError("Select the exact pending issuance Grant for this local party");
  }
  const { retained } = selectGrant(ops, hab, grant, "holder");
  const xid = deps.dhkes.dhke(hab).approve(grant);
  ops.begin(ops.liveEntry({ hab, grant, role: "holder" }, retained));
  ops.changed(grant);
  return { grant, xid };
}

/** A signed Spurn already accepted locally; delivery is the next, separate step. */
export interface IssuanceSpurn {
  spurn: SerderKERI;
  /** The holder that signed it, the sender of the delivery. */
  src: string;
  wire: Uint8Array;
  /** The issuer the Spurn answers. */
  dest: string;
}

/**
 * The holder's refusal of a Grant that still waits for its issuance: signs a Spurn, accepts it locally and removes the
 * Grant with whatever its DH round held. An exchange the holder already consented to ends `spurned`. Returns before
 * delivery ({@link deliverIssuanceSpurn}); the issuer accepts the Spurn only inside its own exchange lifetime.
 *
 * @param text What the issuer is told.
 * @throws KramRefusedError (reason `lifetime`) for a Grant past its deadline, and ValidationError for one that is not
 * pending for a local individual holder, or that answers an Agree and so has no rejection message.
 */
export function* spurnIssuance(ops: IssuanceOperations, grant: string, text = ""): Operation<IssuanceSpurn> {
  const { deps } = ops, hab = grantParties(deps.hby, grant)?.holder;
  const retained = hab && deps.exc.retainedInput(grant, { pending: true });
  if (!hab || !retained) {
    refuseLapsedGrant(deps, grant);
    throw new ValidationError("Select a pending issuance Grant addressed to a local identifier");
  }
  requireIndividual(deps, hab);
  if (retained.serder.sad!.p) {
    throw new ValidationError("A Grant that answers an Agree has no rejection message; let it expire");
  }
  const date = makeNowIso8601(new Date(deps.clock.now()));
  const spurn = ipexExnBody(hab.pre!, "/ipex/spurn", [], { message: text, prior: retained.serder, date });
  const wire = exchangeWire(hab, spurn);
  yield* deps.reactor.processBytes(wire, { local: true });
  yield* deps.protocol.processEscrowsOnce();
  if (!deps.exc.complete(spurn.said!)) throw new ValidationError("Local ACDC v2 Spurn was not accepted.");
  const live = ops.liveOf(grant, "holder");
  if (live) ops.end(live, "spurned", spurnReason(spurn), { code: spurnCodeOf(spurn) });
  else ops.changed(grant);
  return { spurn, src: hab.pre!, wire, dest: spurn.sad!.ri as string };
}

/** Deliver an accepted Spurn; needs the host's delivery worker. Returns the destinations reached. */
export function* deliverIssuanceSpurn(delivery: IssuanceDelivery, spurned: IssuanceSpurn): Operation<string[]> {
  const { src, dest, wire } = spurned;
  return yield* delivery.deliver({ src, dest, msg: wire, sender: src });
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
 * Does nothing to an issuance that is already done, or ended with no stored round that a later process would go on with.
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
  const rounds = ops.rounds.find(grant).filter(({ row }) => (row.role === "issuer") === (status.role === "issuer"));
  const goesOn = status.state !== "done" && rounds.some(({ row }) => isRoundOpen(row));
  if (status.state !== "active" && !goesOn) return;
  const live = ops.liveOf(grant, status.role);
  if (live) ops.end(live, "abandoned", reason);
  else {
    for (const { aid, xid } of rounds) {
      const hab = ops.deps.hby.habs.get(aid);
      if (hab) ops.deps.dhkes.dhke(hab).abandon(xid);
    }
    ops.remember(grant, { role: status.role, state: "abandoned", reason });
    ops.changed(grant);
  }
}
