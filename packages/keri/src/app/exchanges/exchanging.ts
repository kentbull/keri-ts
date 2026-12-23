import {
  type AttachmentGroup,
  b,
  bytesEqual,
  type CesrFrame,
  Cigar,
  Counter,
  Dater,
  DeserializeError,
  Diger,
  essrChunks,
  framePayload,
  NumberPrimitive,
  Prefixer,
  Saider,
  type SealEvent,
  type SealSource,
  Seqner,
  type SerderKERI,
  ShortageError,
  type Siger,
  type Texter,
  UnknownCodeError,
  type Versionage,
} from "cesr-ts";
import { call, type Operation } from "npm:effection@^3.6.0";
import { blindRegistries, DhkeRounds, grantTransactionId, type RoundGrant } from "../../acdc/dhke-rounds.ts";
import { AskSchedule } from "../../core/ask-schedule.ts";
import { resolveAttachmentGvrsn } from "../../core/attachment-countering.ts";
import { PathedMaterialGroup, TransIdxSigGroup, type TransLastIdxSigGroup } from "../../core/dispatch.ts";
import { earliest } from "../../core/due.ts";
import { ValidationError } from "../../core/errors.ts";
import {
  type ExchangeFactors,
  type MissingExchangeState,
  verifyExchangeProofs,
} from "../../core/exchange/exchange-proofing.ts";
import { nestedIpexRoute, supportsNestedExchange } from "../../core/exchange/protocol-exchanging.ts";
import { Kever } from "../../core/kel/kever.ts";
import { consoleLogger } from "../../core/logger.ts";
import { exchangeWindow } from "../../core/mailbox/kram-policy.ts";
import { messageAttachmentGroups, serializeMessage } from "../../core/protocol-serialization.ts";
import {
  askAll,
  DISCARD_OUTPUT,
  type ParkedLimitKind,
  type ParkedRefusal,
  type ProtocolOutlet,
  QUERY_ANSWER_LIMIT_MS,
  type QueryRequest,
} from "../../core/requests.ts";
import { readPrefixer } from "../../core/wire-fields.ts";
import { hasNests, loadNests, prepareNests, publishNests } from "../../db/exchange/exchange-nests.ts";
import type { ExchangeRecordShape, ExchangeRegistryStateShape } from "../../db/exchange/exchange-records.ts";
import { encodeDateTimeToDater, makeNowIso8601, timestampMicros } from "../../time/mod.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { groupMemberHasKey } from "../multisig/group-members.ts";
import { abortable } from "../runtime/abortable.ts";
import { runtimeTurn } from "../runtime/runtime-turn.ts";
import {
  DEFAULT_PARKED_LIMITS,
  dropThreadRow,
  isOpener,
  type ParkedLimits,
  parkGrant,
  type ParkingDecision,
  parkOpener,
} from "./parked-limits.ts";

const textDecoder = new TextDecoder();
const EXCHANGE_ESCROW_TIMEOUT_MS = 10_000;

/** CESR syntax failures identify malformed evidence; I/O, limits, and hashing failures do not. */
function malformedEssr(error: unknown): boolean {
  return error instanceof DeserializeError || error instanceof ShortageError || error instanceof UnknownCodeError;
}
/** Private persisted receipt corruption is an invariant failure, never a remote refusal. */
function storedReceiverTime(
  record: { receiverTime?: string } | null,
): string | undefined {
  const time = record?.receiverTime;
  if (time !== undefined && timestampMicros(time) === null) throw new Error("Corrupt exchange receiver receipt");
  return time;
}

/** Pathed attachment projection exposed to exchange-route handlers. */
export interface ExchangeAttachment {
  raw: Uint8Array;
  text: string;
}

/** Typed proof/schema dependencies follow authentication; schema is a complete missing resource SAID. */
export type ExchangeRouteVerification =
  | boolean
  | { kind: "accept"; registryStates: readonly (readonly [node: string, record: ExchangeRegistryStateShape])[] }
  | { kind: "escrow"; reason: string; schema?: string };

/** Historical coordinates are frozen before escrow; unresolved last groups cannot be persisted. */
interface ResolvedExchangeFactors {
  tsgs: TransIdxSigGroup[];
  cigars: Cigar[];
  sourceSeals: SealEvent[];
  missing: MissingExchangeState[];
}

/** Authenticated sender factors and the owning route's selected supplemental factors. */
interface AuthenticatedExchange {
  kind: "verified";
  retained: Required<ExchangeFactors>;
  supplemental: Required<ExchangeFactors>;
  sscs: SealSource[];
}
/** Exact disclosed node SAIDs authorized for each issuer registry in a live Grant. */
export type PresentationScope = ReadonlyMap<string, readonly string[]>;

/** Route-handler contract for accepted exchange messages. */
export interface ExchangeRouteHandler {
  readonly resource: string;
  /** Optional protocol-major specialization; omitted handlers remain the route default. */
  readonly protocolMajor?: number;
  /** Opt in only after route-specific child validation and durable replay are implemented. */
  readonly acceptsNests?: boolean;
  /** Opt in to verified sender source coordinates required by the v2 IPEX workflow. */
  readonly acceptsSscs?: boolean;
  /** Permit selected supplemental factors in verify(), independently of the selection hook. */
  readonly acceptsEvidence?: boolean;
  /** Only routes with optional supplemental evidence may query and drop missing factors. */
  readonly acceptsMissingEvidence?: boolean;
  /** Select from independently verified non-sender factors; null permanently rejects the route. */
  verifyEvidence?(
    args: {
      serder: SerderKERI;
      factors: Required<ExchangeFactors>;
      invalid: boolean;
      /** Present only when acceptsMissingEvidence is enabled, including an empty list. */
      missing?: readonly MissingExchangeState[];
    },
  ): ExchangeFactors | null;
  /** Validate route policy before publishing accepted evidence. */
  verify?(args: {
    serder: SerderKERI;
    /** Selected supplemental proofs; each factor authenticates this body only. */
    evidence?: Required<ExchangeFactors>;
    /** Valid sender-implied source couples, only for opted-in routes. */
    sscs?: readonly SealSource[];
    attachments: ExchangeAttachment[];
    /** Ordered fragments retained independently of the input source. */
    essrs?: readonly Texter[];
    /** Borrowed children, with evidence kept on its original message. */
    nests?: readonly CesrFrame[];
    /** Hosted endpoint provenance, distinct from the signed sender. */
    mailboxAid?: string | null;
    /** Qualified first receiver receipt, retained through dependency retry. */
    receiverTime?: string;
    /** Read-only retained inspection may select exact issuer prefixes from its carried openings. */
    historical?: boolean;
  }): ExchangeRouteVerification;
  /** Read fresh issuance registry scope after shared context checks; Exchanger authenticates the sender first. */
  pendingGrant?(args: Parameters<NonNullable<ExchangeRouteHandler["verify"]>>[0]): readonly string[] | null;
  /** Read auxiliary presentation scope after Exchanger authenticates the exact retained sender evidence. */
  presentationContext?(args: Parameters<NonNullable<ExchangeRouteHandler["verify"]>>[0]): PresentationScope | null;
  /** Consume already durable evidence within the caller's Effection scope. */
  handle(args: {
    serder: SerderKERI;
    /** Valid sender-implied source couples, only for opted-in routes. */
    sscs?: readonly SealSource[];
    attachments: ExchangeAttachment[];
    /** Ordered fragments retained independently of the input source. */
    essrs?: readonly Texter[];
    /** Borrowed children, with evidence kept on its original message. */
    nests?: readonly CesrFrame[];
    /** Hosted endpoint provenance, distinct from the signed sender. */
    mailboxAid?: string | null;
    /** Qualified first receiver receipt, retained through dependency retry. */
    receiverTime?: string;
    /**
     * Retained history from a finite local import (`ExchangeInput.retained`), kept through dependency retry: the
     * caller already holds this exchange, so a handler records it but raises nothing for anyone to act on.
     */
    retained?: boolean;
  }): void | Operation<void>;
  /**
   * Retry this route's own escrow of accepted exchanges awaiting later local
   * work (for example `RegistryRoot`). The Exchanger calls it after its own
   * escrows, as KERIpy `Exchanger.processEscrow` does for handlers that define it.
   */
  processEscrows?(): void;
}
/** One signed exchange and its attachment views at runtime admission. */
export interface ExchangeInput {
  /** Resolved attachment genus retained independently of body protocol metadata. */
  gvrsn?: Versionage;
  /** Signed exchange body, including any ESSR byte commitment. */
  serder: SerderKERI;
  /** Transferable sender endorsements. */
  tsgs?: readonly TransIdxSigGroup[];
  /** Nontransferable sender endorsements. */
  cigars?: readonly Cigar[];
  /** Last-establishment references must freeze to historical coordinates before escrow. */
  lsgs?: readonly TransLastIdxSigGroup[];
  /** Foreign last references unresolved at their original receipt. */
  unresolvedLast?: readonly Prefixer[];
  /** Sender-implied source coordinates from parser normalization. */
  sscs?: readonly SealSource[];
  /** Explicit anchoring AID and historical source coordinates. */
  sourceSeals?: readonly SealEvent[];
  /** Ordinary pathed attachments. */
  ptds?: readonly PathedMaterialGroup[];
  /** Incoming qualified fragments; persistence uses main's insertion-ordered set. */
  essrs?: readonly Texter[];
  /** Parent-owned children; admission borrows and snapshots their original wire. */
  nests?: readonly CesrFrame[];
  /** Hosted endpoint provenance, retained across escrow. */
  mailboxAid?: string | null;
  /** Receiver-observed time supplied by local intake, independent of signed wire. */
  receiverTime?: string;
  /**
   * Retained history from a finite local import, admitted without KRAM (`DispatchOptions.retained`). Authentication,
   * route verification and escrow are unchanged. The fact is kept in the exchange's private metadata, so its
   * handlers see it on a later escrow retry too, and {@link Exchanger.exchangeExpiry} gives it no lifetime: KRAM never
   * opened a window for it here, and its age says nothing about it.
   */
  retained?: boolean;
}

/** Result of this attempt; complete(said) separately reports any earlier durable acceptance. */
export type ExchangeDecision =
  | {
    kind: "accept";
    said: string;
  }
  | {
    kind: "escrow";
    reason: string;
    said: string;
  }
  | {
    kind: "reject";
    reason: string;
    said: string;
    /** MissingSignatureError preserves an existing escrow but does not authorize creating one. */
    preserveEscrow?: true;
    /** Original malformed-wire failure when a rejected attempt was classified from a caught error. */
    cause?: unknown;
  };
/** Concrete evidence passed to the synchronous admission turn. */
interface PreparedExchangeEvidence {
  attachments: ExchangeAttachment[];
  nests?: readonly Uint8Array[];
}

/** Decision and committed follow-up data; asynchronous handlers execute outside the writer. */
interface ExchangeAdmission {
  decision: ExchangeDecision;
  /** What a new escrow row waits on beyond the key state authentication already asked for. */
  queries: readonly QueryRequest[];
  handling?: ExchangeHandling;
  ejection?: EscrowEjection;
  /** Set when a cap left no room for the exchange. */
  refusal?: ParkedRefusal;
}

/** What an accepted exchange hands its route handler once the admission commits. */
type ExchangeHandling = Parameters<ExchangeRouteHandler["handle"]>[0];

/** Registry observations a route's verification accepts alongside the exchange. */
type ExchangeRegistryStates = Extract<ExchangeRouteVerification, { kind: "accept" }>["registryStates"];

/** The inputs one admission attempt decides from, frozen before its transaction. */
interface ExchangeAttemptContext {
  args: ExchangeInput;
  /** An escrow replay: the evidence is re-read from the stores and the attempt may find the exchange gone. */
  retry: boolean;
  selectedGrant?: "proof" | "contribution";
  handler?: ExchangeRouteHandler;
  resolved: ResolvedExchangeFactors;
  /** Nested bodies serialized while no writer was held. */
  nests?: readonly Uint8Array[];
}

/** Everything one attempt read and decided that an acceptance or escrow persists. */
interface ExchangeStage {
  input: ExchangeInput;
  prepared: PreparedExchangeEvidence;
  /** Sender factors kept when authentication did not verify. */
  resolved: ResolvedExchangeFactors;
  approved?: AuthenticatedExchange;
  /** Present while the exchange waits on a dependency; absent when it is accepted. */
  pending?: Extract<ExchangeDecision, { kind: "escrow" }>;
  registryStates: ExchangeRegistryStates;
  /** Set when the dependency is a schema; otherwise it is proof or signatures. */
  missingSchema?: string;
  senderQuery?: MissingExchangeState;
  retainedIpex: boolean;
  meta: ExchangeRecordShape;
  /** False when the stored metadata already equals `meta`. */
  metaChanged: boolean;
  handling: ExchangeHandling;
  /** The DH rounds a pending blind-share Grant opens for its local parties and that are not recorded yet. */
  rounds: readonly PartyRound[];
  /** SAID of the parked Grant that makes room for this one. */
  evicts?: string;
}

/** A DH round to record for one local party. */
interface PartyRound {
  aid: string;
  grant: RoundGrant;
}

/**
 * The outcome of deciding one admission attempt by reads. `answer` and `obsolete` write nothing and need no
 * writer; the others name the durable effect {@link Exchanger.persist} applies inside one.
 */
type ExchangeVerdict =
  | { kind: "answer"; admission: ExchangeAdmission }
  | { kind: "obsolete" }
  | { kind: "settled"; serder: SerderKERI }
  | { kind: "retire"; serder: SerderKERI; admission: ExchangeAdmission }
  | { kind: "refuse"; serder: SerderKERI; admission: ExchangeAdmission }
  | { kind: "retain"; input: ExchangeInput; approved: AuthenticatedExchange; admission: ExchangeAdmission }
  | { kind: "stage"; stage: ExchangeStage };

function answered(admission: ExchangeAdmission): ExchangeVerdict {
  return { kind: "answer", admission };
}

function rejection(said: string, reason: string): ExchangeAdmission {
  return { decision: { kind: "reject", said, reason }, queries: [] };
}

/** Do not store an exchange that may not wait here, and report which limit it met. */
function refusal(serder: SerderKERI, limit: ParkedLimitKind, reason: string): ExchangeVerdict {
  const said = serder.said!, refusal = { said, sender: serder.pre!, route: serder.route!, limit };
  return { kind: "refuse", serder, admission: { ...rejection(said, reason), refusal } };
}

/** Why a blind-share Grant can have no DH round here. */
type UnfitRound = "transactionTaken" | "noLocalParty";

const UNFIT_ROUNDS: Record<UnfitRound, string> = {
  transactionTaken: "Another Grant already has the DH round of this transaction.",
  noLocalParty: "No local identifier is a party of this blind-share Grant.",
};

/** Diagnostic fact emitted only after committed escrow removal. */
interface EscrowEjection {
  family: "epse" | "emse";
  reason: string;
  detail?: string;
  cause?: unknown;
}

/** Current accepted/pending state, read within the admission or retirement writer. */
type EscrowStatus =
  | { kind: "accepted" }
  | { kind: "absent" }
  /** Without a time while its DH round, and not the escrow, decides when the Grant ends. */
  | { kind: "pending"; family: "epse" | "emse"; expiresAt: number | null }
  | { kind: "expired"; family: "epse" | "emse"; expiresAt: number }
  | { kind: "missingTimestamp"; family: "epse" | "emse" };

/** One completed input attempt; an obsolete escrow retry returns no attempt. */
interface ExchangeAttempt {
  decision: ExchangeDecision;
  ejection?: EscrowEjection;
}

/**
 * Refuse every exchange on one route so nothing about it is persisted.
 *
 * Ports KERIpy `exchanging.RouteRefuser`. A role that must never accept a
 * route (a service or verifier offered `/registry/root`) registers this
 * instead of leaving the route unhandled: an unhandled route is still
 * authenticated, stored in `exns`/`essrs` and never revisited, while `verify`
 * returning false here makes the Exchanger reject it before any write. It is
 * unversioned, so it refuses every protocol major of the route. Sender
 * authentication and its partial-signature escrow still run first, as for any
 * route.
 */
export class RouteRefuser implements ExchangeRouteHandler {
  readonly resource: string;

  constructor(resource: string) {
    this.resource = resource;
  }

  /** Log the refusal and reject the exchange. */
  verify(args: { serder: SerderKERI }): boolean {
    consoleLogger.info("Exchange route refused by local policy", {
      route: this.resource,
      said: args.serder.said,
      sender: args.serder.pre,
    });
    return false;
  }

  /** Unreachable: a refused exchange is never dispatched. */
  handle(): void {}
}

/**
 * Peer-to-peer XIP/EXN processor for one `Habery`.
 *
 * Responsibilities:
 * - verify exchange-message signatures against accepted sender state
 * - persist accepted exchange artifacts in the dedicated exchange stores
 * - escrow partially verifiable exchange traffic in `epse.` / `epsd.`
 * - dispatch accepted messages to route-specific handlers such as challenge
 *
 * TypeScript design rule:
 * - use typed `accept` / `escrow` / `reject` outcomes instead of KERIpy's
 *   exception-only control flow for ordinary branch results
 *
 * Admission prepares actual nested evidence before entering a synchronous LMDB
 * writer, then re-reads retry state and authenticates/persists against that current
 * view. Accepted and pending EXNs share ordinary Baser evidence tables, including
 * main's `essrs.` Texter set. There is no external payload authority to publish
 * or reclaim. Join the LMDB flush before publishing facts and requests or invoking asynchronous
 * handlers; a handler failure does not roll back an already accepted EXN.
 */
export class Exchanger {
  readonly hby: Habery;
  /** Where the queries for missing sender state go. */
  readonly requests: ProtocolOutlet;
  readonly routes = new Map<string, ExchangeRouteHandler>();
  private readonly versionedRoutes = new Map<string, Map<number, ExchangeRouteHandler>>();
  /** Borrow the runtime clock for escrow deadlines and retries. */
  private readonly now: () => number;
  /**
   * Lifetimes of the pending exchanges this process's escrow sweep ejected, by SAID. Ejection removes the only
   * stored body, so this is all that still says when such an exchange expired ({@link exchangeExpiry}). Lost on
   * restart, by design: no store keeps ejected exchanges.
   */
  private readonly ejected = new Map<string, string>();
  /** When the queries for each pending exchange's missing evidence are due again, by SAID. */
  private readonly asks = new AskSchedule();
  /** The DH rounds of the pending Grants, recorded and removed with them. */
  private readonly rounds: DhkeRounds;
  private readonly limits: Readonly<ParkedLimits>;
  /** Bind route handlers, the request output and the escrow clock to one habitat database. */
  constructor(hby: Habery, { handlers = [], requests = DISCARD_OUTPUT, now = Date.now, limits }: {
    handlers?: readonly ExchangeRouteHandler[];
    requests?: ProtocolOutlet;
    now?: () => number;
    /** Caps on the exchanges remote senders may leave waiting; {@link DEFAULT_PARKED_LIMITS} where absent. */
    limits?: Partial<ParkedLimits>;
  } = {}) {
    this.now = now;
    this.rounds = new DhkeRounds(hby.db);
    this.limits = { ...DEFAULT_PARKED_LIMITS, ...limits };
    this.hby = hby;
    this.requests = requests;
    for (const handler of handlers) {
      this.addHandler(handler);
    }
  }

  /** Register one route handler for accepted exchange messages. */
  addHandler(handler: ExchangeRouteHandler): void {
    if (handler.protocolMajor !== undefined) {
      if (!Number.isSafeInteger(handler.protocolMajor) || handler.protocolMajor < 1) {
        throw new ValidationError("Exchange protocol major must be a positive integer.");
      }
      const versions = this.versionedRoutes.get(handler.resource) ?? new Map<number, ExchangeRouteHandler>();
      if (versions.has(handler.protocolMajor)) {
        throw new ValidationError(
          `Exchange route ${handler.resource} v${handler.protocolMajor} is already registered.`,
        );
      }
      versions.set(handler.protocolMajor, handler);
      this.versionedRoutes.set(handler.resource, versions);
      return;
    }
    if (this.routes.has(handler.resource)) {
      throw new ValidationError(
        `Exchange route ${handler.resource} is already registered.`,
      );
    }
    this.routes.set(handler.resource, handler);
  }

  /** Resolve the configured body-version route owner without dispatching or changing evidence. */
  handlerFor(serder: SerderKERI): ExchangeRouteHandler | undefined {
    return this.routeHandler(serder.route ?? "", serder.pvrsn.major);
  }

  /** Resolve the owner one route and protocol major would dispatch to, without a message body. */
  routeHandler(route: string, major: number): ExchangeRouteHandler | undefined {
    return this.versionedRoutes.get(route)?.get(major) ?? this.routes.get(route);
  }

  /**
   * Verify, persist, and dispatch one inbound `exn`.
   *
   * Accepted messages are durably logged before any route-specific side
   * effects run so later reopen and verification paths can reuse the same
   * stored evidence.
   * Returning a reject/escrow decision describes this attempt, not necessarily
   * the absence of an earlier accepted copy; complete(said) checks durable
   * acceptance. Infrastructure and handler errors remain exceptions, so callers
   * must not interpret every thrown error as a remote protocol rejection.
   */
  processEvent(args: ExchangeInput): Operation<ExchangeDecision> {
    return call(function*(this: Exchanger) {
      const attempt = yield* this.admit(args);
      if (!attempt) throw new Error("A direct exchange input cannot become an obsolete escrow retry");
      return attempt.decision;
    }.bind(this));
  }

  /** Complete only a still-live pending Grant with added proof; serialization cannot extend its original lifetime. */
  acceptPendingGrantProof(args: ExchangeInput): Operation<ExchangeDecision> {
    return call(function*(this: Exchanger) {
      const attempt = yield* this.admit(args, false, "proof");
      if (!attempt) throw new Error("A selected pending Grant proof cannot become an obsolete escrow retry");
      return attempt.decision;
    }.bind(this));
  }
  /** Add authentication to a live prepared Grant without replacing its exact disclosure or renewing its deadline. */
  acceptPreparedGrantContribution(args: ExchangeInput): Operation<ExchangeDecision> {
    return call(function*(this: Exchanger) {
      const attempt = yield* this.admit(args, false, "contribution");
      if (!attempt) throw new Error("A selected prepared Grant contribution cannot become an obsolete escrow retry");
      return attempt.decision;
    }.bind(this));
  }
  /**
   * Prepare nested serialization outside the writer, then decide and persist in
   * one uninterrupted transaction. A retry re-reads current escrow evidence in
   * that writer: work may have accepted/expired while preparation suspended.
   * Flush committed storage before asking and awaiting the route handler.
   * The caller must keep the Baser open through all these completion boundaries.
   */
  private *admit(
    args: ExchangeInput,
    retry = false,
    selectedGrant?: "proof" | "contribution",
  ): Operation<ExchangeAttempt | undefined> {
    const said = args.serder.said ?? "<unknown>";
    const reject = (reason: string): ExchangeAdmission => rejection(said, reason);
    if (this.hby.db.inWriteTransaction) throw new Error("Exchanger must own the admission transaction");
    if (args.serder.ilk !== "exn" && args.serder.ilk !== "xip") {
      return reject(`Unsupported exchange ilk ${args.serder.ilk}.`);
    }
    if (!args.serder.pre || !args.serder.said) return reject("Exchange message is missing sender or SAID.");
    // Proof resolution and every later sender read decode this prefix; a remote value is decided here.
    if (!readPrefixer(args.serder.pre)) return reject(`Exchange sender ${args.serder.pre} is not a valid prefix.`);
    if (args.receiverTime !== undefined && timestampMicros(args.receiverTime) === null) {
      throw new Error("Invalid exchange receiver time");
    }
    const route = args.serder.route ?? "";
    const handler = this.handlerFor(args.serder);
    // Freeze implied last-establishment coordinates at receipt, not after child serialization.
    const resolved = this.resolveProofs(args);
    const nests = args.nests?.length
      ? yield* abortable((signal) => prepareNests(args.nests!, signal))
      : undefined;
    const context: ExchangeAttemptContext = { args, retry, selectedGrant, handler, resolved, nests };
    const written = this.hby.db.writeVersion;
    // Decide by reads first: an attempt that changes nothing stored (a retry still waiting on the same dependency, a
    // rejection that keeps its escrow) answers without a writer. A decision that does write is reused inside the
    // writer when no commit, from any process, came between, and made again when one did.
    const found: QueryRequest[] = [];
    const verdict = this.decide(context, found);
    // Sender-state queries go out ahead of the writer. A retry's all go through the schedule.
    askAll(this.requests, retry ? this.asks.retried(said, found, this.now()) : found);
    // A second decision in the writer finds the same queries again; nobody reads them.
    const result = verdict.kind === "answer" || verdict.kind === "obsolete"
      ? this.persist(verdict)
      : this.hby.db.transaction(() =>
        this.persist(this.hby.db.writeVersion === written ? verdict : this.decide(context, []))
      );
    // Before the flush can suspend this arrival: a pass that meets the new row must see that it has been asked for.
    if (!retry && result?.decision.kind === "escrow") {
      this.scheduleAsks(said, [...found, ...result.queries]);
    }
    // Durable completion joins the actual LMDB flush; a transaction that wrote nothing has nothing to wait for.
    const changed = this.hby.db.writeVersion !== written;
    if (changed) yield* this.hby.db.flushed();
    if (!result) return undefined;
    if (result.refusal) this.requests.append({ kind: "parkedLimit", refusal: result.refusal });
    if (!retry) askAll(this.requests, result.queries);
    if (result.handling && handler) yield* call(() => handler.handle(result.handling!));
    this.sendAdmissionFact(said, result.decision, changed, retry);
    return { decision: result.decision, ejection: result.ejection };
  }

  /** Start the wait before an arrival's queries are asked again; an arrival that queued none changes nothing. */
  private scheduleAsks(said: string, queries: readonly QueryRequest[]): void {
    if (queries.length > 0) this.asks.arrived(said, queries, this.now());
  }

  /** The queries for what one waiting attempt depends on beyond the key state authentication already asks for. */
  private dependencyQueries({ senderQuery }: ExchangeStage): QueryRequest[] {
    return senderQuery ? this.missingStateQueries([senderQuery]) : [];
  }

  /**
   * Tell the workers what an attempt left behind.
   *
   * - an acceptance that wrote can satisfy a stored row, on arrival or on retry
   * - an arrival that waits needs a pass over its own escrow, even when its row already existed
   * - a retry that still waits says nothing, or it would feed itself
   */
  private sendAdmissionFact(said: string, decision: ExchangeDecision, changed: boolean, retry: boolean): void {
    if (decision.kind === "accept") {
      if (changed) this.hby.db.facts.send({ kind: "exn", said });
      return;
    }
    if (decision.kind !== "escrow" || retry) return;
    const family = this.hby.db.epse.get([said]) ? "epse" : "emse";
    this.hby.db.facts.send({ kind: "escrowed", family, id: said });
  }

  /**
   * Check the signed commitment over this attempt's raw fragment concatenation
   * before persistence. On retry these inputs come from retained set members.
   * Match main's separation: valid incoming bytes need not remain reconstructable
   * after equal Texters deduplicate or alternate fragmentations accumulate.
   * Do not normalize parser input or weaken digest verification to conceal that
   * known persistence limitation. Malformed remote CESR yields reject; storage,
   * hashing and other infrastructure errors propagate.
   */
  private verifyEssr(
    serder: SerderKERI,
    fragments: readonly Texter[] | undefined,
  ): Extract<ExchangeDecision, { kind: "reject" }> | undefined {
    if (typeof serder.a !== "string") return undefined;
    const said = serder.said!;
    try {
      const diger = new Diger({ qb64: serder.a });
      if (!fragments || !diger.verifyChunks(fragments.map((texter) => texter.raw))) {
        return { kind: "reject", said, reason: "Exchange ESSR payload digest does not match its signed commitment." };
      }
    } catch (cause) {
      if (!malformedEssr(cause)) throw cause;
      return {
        kind: "reject",
        said,
        reason: `Invalid exchange ESSR payload: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      };
    }
  }

  /**
   * Decide one admission attempt by reads alone, leaving every durable effect to {@link persist}.
   * A retry re-reads the escrow evidence and deadlines, so work that accepted or expired meanwhile is seen.
   *
   * @param queries Receives the sender-state queries authentication finds, as it finds them.
   */
  private decide(context: ExchangeAttemptContext, queries: QueryRequest[]): ExchangeVerdict {
    const { args, retry, selectedGrant } = context, db = this.hby.db;
    const said = args.serder.said!;
    if (selectedGrant) {
      const stored = selectedGrant === "proof" ? db.epse.get([said]) : db.exns.get([said]) ?? db.epse.get([said]);
      const deadline = stored && this.exchangeDeadline(stored);
      const expiry = deadline ? timestampMicros(deadline) : null;
      const isInTime = expiry !== null && this.nowMicros() < expiry;
      const live = stored && this.isV2Grant(stored) && !db.erpy.get([said])
        && (isInTime || this.rounds.isCommitted(stored));
      const original = !live ? null : selectedGrant === "proof"
        ? this.retainedInput(said, { pending: true })
        : { serder: stored, nests: loadNests(db, said) };
      const before = original?.nests ?? [], after = args.nests ?? [];
      if (
        !original || !bytesEqual(original.serder.raw, args.serder.raw) || before.length !== after.length
        || before.some((node, index) => !bytesEqual(node.body.raw, after[index].body.raw))
      ) {
        return answered(
          rejection(said, "Selected pending Grant proof is expired, terminated or changes the original disclosure"),
        );
      }
      if (selectedGrant === "contribution") {
        const retained = db.enst.get([said]);
        if (
          retained.length !== context.nests?.length
          || retained.some((raw, index) => !bytesEqual(b(raw), context.nests![index]))
        ) return answered(rejection(said, "Prepared Grant contribution changes the original nested evidence"));
      }
    }
    let status: EscrowStatus | undefined;
    if (retry) {
      status = this.escrowStatus(said);
      if (status.kind === "accepted") return { kind: "settled", serder: args.serder };
      if (status.kind === "absent") return { kind: "obsolete" };
      if (status.kind !== "pending") {
        return {
          kind: "retire",
          serder: args.serder,
          admission: { ...rejection(said, status.kind), ejection: this.expiryReport(status) },
        };
      }
    }
    const current = retry ? this.escrowInput(args.serder) : args;
    const failure = this.verifyEssr(current.serder, current.essrs);
    const verdict = failure
      ? answered({ decision: failure, queries: [] })
      : this.decideCurrent(
        current,
        retry ? this.resolveProofs(current) : context.resolved,
        context.handler,
        {
          attachments: normalizeAttachments(current.ptds ?? []),
          nests: context.nests,
        },
        selectedGrant === "contribution",
        queries,
      );
    if (verdict.kind === "answer" && status?.kind === "pending") {
      const { decision } = verdict.admission;
      if (decision.kind === "reject" && !decision.preserveEscrow) {
        return {
          kind: "retire",
          serder: args.serder,
          admission: {
            ...verdict.admission,
            ejection: { family: status.family, reason: decision.reason, cause: decision.cause },
          },
        };
      }
    }
    if (retry && verdict.kind === "stage" && verdict.stage.pending) {
      for (const query of this.dependencyQueries(verdict.stage)) queries.push(query);
      if (this.staysPending(verdict.stage)) return answered({ decision: verdict.stage.pending, queries: [] });
    }
    return verdict;
  }

  /**
   * Whether a retry would only rewrite the rows it was rebuilt from. Its evidence comes from the escrow itself,
   * so the evidence writes repeat what is stored; only the dependency rows, the deadline and the metadata can
   * differ. A malformed stored deadline is left to the writer, which reports it.
   */
  private staysPending(stage: ExchangeStage): boolean {
    const db = this.hby.db, serder = stage.input.serder, said = serder.said!;
    if (!stage.pending || stage.metaChanged || stage.rounds.length > 0) return false;
    if (stage.missingSchema === undefined) {
      const prior = db.epsd.get([said]);
      if (!db.epse.get([said]) || db.hasSchemaEscrow(said) || !prior || timestampMicros(prior.dts) === null) {
        return false;
      }
      const accepted = this.isV2Grant(serder) ? this.exchangeDeadline(serder) : null;
      return !accepted || prior.dts === accepted;
    }
    const { emse, emsd } = db, prior = emsd?.get([said]);
    if (!emse || !prior || timestampMicros(prior.dts) === null) return false;
    let branches = 0;
    for (const key of db.scanKeys(emse.sdb, { start: b(`${said}.`), limit: 2 })) {
      if (textDecoder.decode(key).startsWith(`${said}.`)) branches++;
    }
    return branches === 1 && emse.get([said, stage.missingSchema]) !== null && !db.epse.get([said])
      && !db.epsd.get([said]);
  }

  /** Apply a verdict inside the owning writer; the queries and handling it returns go out after the commit. */
  private persist(verdict: ExchangeVerdict): ExchangeAdmission | undefined {
    switch (verdict.kind) {
      case "answer":
        return verdict.admission;
      case "obsolete":
        return undefined;
      case "settled":
        this.clearPending(verdict.serder);
        return undefined;
      case "retire":
        this.clearEscrow(verdict.serder);
        return verdict.admission;
      case "refuse":
        dropThreadRow(this.hby.db, verdict.serder);
        return verdict.admission;
      case "retain":
        this.logAcceptedEvent({
          serder: verdict.input.serder,
          ...verdict.approved.retained,
          supplemental: verdict.approved.supplemental,
          ptds: verdict.input.ptds ?? [],
        });
        return verdict.admission;
      case "stage":
        return this.persistStage(verdict.stage);
    }
  }

  /** Authenticate and validate route policy by reads; the returned verdict carries everything to write. */
  private decideCurrent(
    args: ExchangeInput,
    resolved: ResolvedExchangeFactors,
    handler: ExchangeRouteHandler | undefined,
    prepared: PreparedExchangeEvidence,
    preparedContribution: boolean,
    queries: QueryRequest[],
  ): ExchangeVerdict {
    const said = args.serder.said!;
    const authentication = this.authenticate(args.serder, resolved, handler, queries);
    if (authentication.kind === "reject") return answered({ decision: authentication, queries: [] });
    let pending: Extract<ExchangeDecision, { kind: "escrow" }> | undefined = authentication.kind === "escrow"
      ? { kind: authentication.kind, said, reason: authentication.reason }
      : undefined;
    const senderQuery = authentication.kind === "escrow" ? authentication.query : undefined;
    const approved = authentication.kind === "verified" ? authentication : undefined;
    const previous = this.hby.db.exchangeMeta.get([said]);
    const receiverTime = storedReceiverTime(previous) ?? args.receiverTime;
    const mailboxAid = args.mailboxAid ?? previous?.mailboxAid ?? null;
    // Once imported as retained history an exchange stays so; a retry rebuilds its input from the stores.
    const retained = previous?.retained === true || args.retained === true;
    const nests = args.nests?.length ? args.nests : loadNests(this.hby.db, said);
    if (
      nests.length
      && (!handler?.acceptsNests || !supportsNestedExchange(args.serder.route ?? "", args.serder.pvrsn.major))
    ) {
      return answered({
        decision: { kind: "reject", said, reason: "Nested exchange route is not implemented." },
        queries: [],
      });
    }
    let registryStates: ExchangeRegistryStates = [];
    let missingSchema: string | undefined;
    const handling: ExchangeHandling = {
      serder: args.serder,
      attachments: prepared.attachments,
      essrs: args.essrs,
      nests,
      mailboxAid,
      receiverTime,
      ...(handler?.acceptsSscs && approved?.sscs.length ? { sscs: approved.sscs } : {}),
    };
    if (approved && handler?.verify) {
      // Retained history is verified as of its own proofs, as `verifyAccepted` does; network intake never sets it.
      const verified = handler.verify({
        ...handling,
        historical: retained,
        ...(handler.acceptsEvidence ? { evidence: approved.supplemental } : {}),
      });
      if (verified === false) {
        return answered({
          decision: {
            kind: "reject",
            said,
            reason: `Exchange route ${args.serder.route ?? ""} failed handler verification.`,
          },
          queries: [],
        });
      }
      if (typeof verified === "object" && verified.kind === "accept") registryStates = verified.registryStates;
      if (typeof verified === "object" && verified.kind === "escrow") {
        pending = { ...verified, said };
        missingSchema = verified.schema;
        if (missingSchema !== undefined && new Diger({ qb64: missingSchema }).qb64 !== missingSchema) {
          throw new ValidationError("Route missing-schema dependency must be a complete SAID.");
        }
      }
    }
    if (pending && this.complete(said)) {
      // The exact prepared-file writer may retain verified added consent while
      // current issuer openings remain unresolved; accepted proof rows stay untouched.
      const admission: ExchangeAdmission = { decision: pending, queries: [] };
      return preparedContribution && approved
        ? { kind: "retain", input: args, approved, admission }
        : answered(admission);
    }
    const isRemote = !this.hby.habs.has(args.serder.pre!);
    const unfit = approved && pending && !retained ? this.unfitRound(args.serder, nests) : null;
    if (unfit) {
      const isRepeat = this.isStored(args.serder);
      if (isRepeat) return answered(rejection(said, UNFIT_ROUNDS[unfit]));
      return refusal(args.serder, unfit, UNFIT_ROUNDS[unfit]);
    }
    const mustPark = isRemote && approved && !retained;
    const parking = mustPark ? this.parking(args.serder, nests, pending !== undefined) : null;
    if (parking?.kind === "refuse") {
      return refusal(args.serder, parking.limit, `No room for another waiting exchange: ${parking.limit}.`);
    }
    const meta: ExchangeRecordShape = {
      mailboxAid,
      ...(receiverTime !== undefined ? { receiverTime } : {}),
      gvrsn: previous?.gvrsn ?? args.gvrsn ?? args.serder.gvrsn ?? args.serder.pvrsn,
      ...(retained ? { retained } : {}),
    };
    return {
      kind: "stage",
      stage: {
        input: args,
        prepared,
        resolved,
        approved,
        pending,
        registryStates,
        missingSchema,
        senderQuery,
        retainedIpex: args.serder.pvrsn.major === 2 && nestedIpexRoute(args.serder.route ?? ""),
        meta,
        // A retry that learns nothing new leaves the stored record as it is rather than committing it again.
        metaChanged: !previous || previous.mailboxAid !== meta.mailboxAid || previous.receiverTime !== meta.receiverTime
          || JSON.stringify(previous.gvrsn) !== JSON.stringify(meta.gvrsn) || (previous.retained === true) !== retained,
        handling: retained ? { ...handling, retained } : handling,
        rounds: approved && pending ? this.unrecordedRounds(args.serder, nests) : [],
        ...(parking?.kind === "evict" ? { evicts: parking.grant } : {}),
      },
    };
  }

  /**
   * Whether an authenticated exchange of a remote sender may wait here, or null when no cap applies to it: it is
   * stored already, or it neither parks a blind-share Grant nor opens a thread.
   */
  private parking(serder: SerderKERI, nests: readonly CesrFrame[], isPending: boolean): ParkingDecision | null {
    if (this.isStored(serder)) return null;
    const { db } = this.hby, sender = serder.pre!;
    if (isOpener(serder)) return parkOpener(db, this.limits, sender);
    if (!isPending || !this.isV2Grant(serder)) return null;
    const registries = blindRegistries(serder, nests);
    return registries.length > 0 ? parkGrant(db, this.rounds, this.limits, { sender, registries }) : null;
  }

  private isStored({ said }: SerderKERI): boolean {
    return this.complete(said!) || this.hby.db.epse.get([said!]) !== null || this.hby.db.hasSchemaEscrow(said!);
  }

  /**
   * Why an authenticated blind-share Grant cannot have a DH round here, or null when it can or needs none.
   *
   * It holds for the Grants of this store's own identifiers too: an issuer that answers one Apply or Agree twice would
   * make two queries in one transaction.
   */
  private unfitRound(serder: SerderKERI, nests: readonly CesrFrame[]): UnfitRound | null {
    if (!this.isV2Grant(serder) || blindRegistries(serder, nests).length === 0) return null;
    const parties = [serder.pre, serder.sad!.ri].filter((aid): aid is string => typeof aid === "string");
    const local = parties.filter((aid) => this.hby.habs.has(aid));
    if (local.length === 0) return "noLocalParty";
    return local.some((aid) => this.rounds.isTaken(aid, serder)) ? "transactionTaken" : null;
  }

  /** The DH rounds an authenticated pending Grant opens for its local parties, without those already recorded. */
  private unrecordedRounds(serder: SerderKERI, nests: readonly CesrFrame[]): PartyRound[] {
    if (!this.isV2Grant(serder)) return [];
    const { pre: issuer } = serder, issuee = serder.sad!.ri, due = this.exchangeDeadline(serder);
    // Without a KRAM lifetime no DH round can run under the Grant.
    if (!issuer || typeof issuee !== "string" || !due) return [];
    const local = [issuer, issuee].filter((aid) => this.hby.habs.has(aid));
    const missing = local.filter((aid) => this.rounds.ofGrant(aid, serder) === null);
    if (missing.length === 0) return [];
    const registries = blindRegistries(serder, nests);
    if (registries.length === 0) return [];
    const grant = {
      said: serder.said!,
      issuer,
      issuee,
      xid: grantTransactionId(serder),
      registries,
      opened: serder.stamp!,
      due,
    };
    return missing.map((aid) => ({ aid, grant }));
  }

  /** Write one staged attempt's evidence, escrow or acceptance, and report what a new escrow row waits on. */
  private persistStage(stage: ExchangeStage): ExchangeAdmission {
    const { input, pending, approved, missingSchema } = stage, db = this.hby.db, said = input.serder.said!;
    if (stage.prepared.nests && !(stage.retainedIpex && this.complete(said))) {
      publishNests(db, said, stage.prepared.nests);
    }
    let newEscrow = false;
    if (stage.evicts !== undefined) this.evict(stage.evicts);
    if (!pending && approved) {
      this.rounds.confirm(input.serder, this.now());
      this.answerRound(input.serder);
      this.clearEscrow(input.serder, true);
      for (const [node, record] of stage.registryStates) db.exrs.pin([said, node], record);
      this.logAcceptedEvent({
        serder: input.serder,
        ...approved.retained,
        supplemental: approved.supplemental,
        ptds: input.ptds ?? [],
      });
    } else {
      const factors = approved?.retained ?? stage.resolved;
      newEscrow = missingSchema === undefined
        ? this.escrowPartialSigned(input.serder, factors, input.ptds ?? [])
        : this.escrowMissingSchema(input.serder, missingSchema, factors, input.ptds ?? []);
      for (const { aid, grant } of stage.rounds) this.rounds.declare(aid, grant);
    }
    // False means an existing qualified member, not a failed write. Exceptions abort the writer.
    for (const texter of input.essrs ?? []) db.essrs.add([said], texter);
    if (stage.metaChanged) db.exchangeMeta.pin([said], stage.meta);
    if (pending) return { decision: pending, queries: newEscrow ? this.dependencyQueries(stage) : [] };
    return { decision: { kind: "accept", said }, queries: [], handling: stage.handling };
  }

  /** Remove a parked Grant to make room for one whose sender the person knows. */
  private evict(grant: string): void {
    const serder = this.pendingExchange(grant);
    if (serder) this.clearEscrow(serder);
  }

  /**
   * An accepted answer to a Grant ends its DH round: an Admit as `shared`, a Spurn as `spurned`. A Grant that was still
   * pending leaves the store with a Spurn.
   */
  private answerRound(answer: SerderKERI): void {
    const isAdmit = answer.route === "/ipex/admit", isSpurn = answer.route === "/ipex/spurn";
    if (answer.pvrsn.major < 2 || !(isAdmit || isSpurn)) return;
    const { epse, exns } = this.hby.db, prior = [answer.sad!.p as string], pending = epse.get(prior);
    const grant = pending ?? exns.get(prior);
    if (!grant || !this.isV2Grant(grant)) return;
    if (isAdmit) return this.rounds.share(grant, this.now());
    this.rounds.spurn(grant, answer, this.now());
    if (pending) this.clearEscrow(pending);
  }

  /** Remove a pending exchange whose deadline passed, now that nothing holds it here any more. */
  retireLapsed(said: string): void {
    const serder = this.pendingExchange(said);
    if (!serder || this.escrowStatus(said).kind !== "expired") return;
    const deadline = this.lifetime(serder);
    this.hby.db.transaction(() => this.clearEscrow(serder));
    if (deadline) this.ejected.set(said, deadline);
  }

  /** A pending exchange by SAID, whether it waits for proof or for a schema. */
  private pendingExchange(said: string): SerderKERI | null {
    const { epse, emse } = this.hby.db, partial = epse.get([said]);
    if (partial || !emse) return partial;
    for (const [, serder] of emse.getTopItemIter([said, ""])) return serder;
    return null;
  }

  /** Retry escrows using ordinary LMDB evidence and retained mailbox provenance. */
  processEscrows(): Operation<number | null> {
    return call(() => this.retryEscrows());
  }
  /** Retry each bounded escrow inside one structured child scope, then each opted-in route handler's own escrow. */
  private *retryEscrows(): Operation<number | null> {
    if (this.hby.db.inWriteTransaction) throw new Error("Exchanger must own escrow transactions");
    let next = yield* this.retryEscrowType(false);
    if (this.hby.db.emse) next = earliest(next, yield* this.retryEscrowType(true));
    const versioned = [...this.versionedRoutes.values()].flatMap(versions => [...versions.values()]);
    for (const handler of new Set([...this.routes.values(), ...versioned])) handler.processEscrows?.();
    return next;
  }
  /**
   * Close each cursor before replay; newly discovered dependencies wait for the next finite pass.
   * Terminal diagnostics follow joined evidence cleanup, while acceptance and dependency migration stay silent.
   *
   * @param schema Select missing-schema escrow instead of partial-signature/proof escrow.
   */
  private *retryEscrowType(schema: boolean): Operation<number | null> {
    const table = schema ? this.hby.db.emse! : this.hby.db.epse;
    let end: Uint8Array | undefined;
    // Capture a finite key horizon without retaining bodies or holding a cursor across mutations.
    for (const key of this.hby.db.scanKeys(table.sdb, { reverse: true, limit: 1 })) {
      end = b(`${textDecoder.decode(key)}\0`);
    }
    if (!end) {
      return null;
    }
    let next: number | null = null;
    let start: Uint8Array | undefined;
    for (;;) {
      let physical: string | undefined;
      for (const key of this.hby.db.scanKeys(table.sdb, { start, end, limit: 1 })) {
        physical = textDecoder.decode(key);
      }
      if (!physical) break;
      const keys = physical.split("."), said = keys[0];
      // Skip every schema branch for this EXN, including dependencies inserted by the replay below.
      start = b(schema ? `${said}/` : `${physical}\0`);
      const serder = table.get(keys);
      if (
        !serder || (serder.ilk !== "exn" && serder.ilk !== "xip") || !serder.pre || serder.said !== said
        || keys.length !== (schema ? 2 : 1)
      ) {
        throw new Error("Corrupt exchange escrow key or body.");
      }
      if (schema && new Diger({ qb64: keys[1] }).qb64 !== keys[1]) throw new Error("Corrupt schema escrow dependency.");
      // Read before ejection removes the metadata that says whether the exchange is retained history.
      const deadline = this.lifetime(serder);
      const expired = yield* call(() => this.expirePending(serder));
      if (expired) {
        if (deadline) this.ejected.set(said, deadline);
        consoleLogger.warn("Exchanger ejected exchange escrow", {
          said,
          pre: serder.pre,
          route: serder.route,
          ...expired,
          ...(deadline && { deadline }),
        });
        continue;
      }
      const attempt = yield* call(() => this.admit(this.escrowInput(serder), true));
      if (attempt?.ejection) {
        consoleLogger.warn("Exchanger ejected exchange escrow", {
          said,
          pre: serder.pre,
          route: serder.route,
          ...attempt.ejection,
        });
      }
      // Its schema arrived and it now waits for proof: that is a new wait, and pending Grants send no other packet.
      if (schema && this.hby.db.epse.get([said])) {
        this.hby.db.facts.send({ kind: "escrowed", family: "epse", id: said });
      }
      next = earliest(next, this.pendingExpiry(said), this.asks.askAt(said, null));
      // Deliveries and I/O take a slot between escrowed messages; none is skipped.
      yield* runtimeTurn();
    }
    return next;
  }

  /**
   * When a stored exchange expires, or null when it no longer waits. One whose deadline passed during the pass is
   * still stored, so its past deadline is reported and the next pass removes it.
   */
  private pendingExpiry(said: string): number | null {
    const status = this.escrowStatus(said);
    const isStored = status.kind === "pending" || status.kind === "expired";
    return isStored ? status.expiresAt : null;
  }
  /**
   * Reconstruct accepted signed wire from ordinary Baser evidence, preserving
   * attachment genus independently of the signed body's protocol version.
   * Revalidate stored sender proofs, then encode retained pathed/nested/ESSR
   * material. ESSR set members follow stored order, which can differ from the
   * originally committed sequence under the documented set limitation; receiving
   * protocol/recipient processing remains responsible for its digest check.
   *
   * @param said Accepted outer EXN SAID; escrow-only evidence cannot be replayed here.
   * @param signal Optional caller cancellation between reconstruction/output steps.
   * @yields Ordinary owned wire chunks; no archive handle or plaintext is created.
   * @throws Missing acceptance, invalid retained authentication and genuine
   * storage/encoding failures remain visible to the consumer.
   */
  async *replay(said: string, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    signal?.throwIfAborted();
    const serder = this.hby.db.exns.get([said]);
    if (!serder) throw new ValidationError("Cannot replay an unaccepted exchange.");
    const args = this.retainedInput(said);
    if (!args) throw new ValidationError("Invalid stored exchange authentication or evidence.");
    const essrs = args.essrs;
    signal?.throwIfAborted();
    const gvrsn = resolveAttachmentGvrsn(serder, this.hby.db.exchangeMeta.get([said])?.gvrsn);
    // epath retains complete groups; serialization supplies the destination
    // genus's counter and therefore consumes only the path-and-proof payload.
    const evidence = {
      tsgs: args.tsgs,
      cigars: args.cigars,
      sourceSeals: args.sourceSeals,
      pathed: (args.ptds ?? []).map((group) =>
        group.raw.slice(new Counter({ qb64b: group.raw, version: gvrsn }).fullSize)
      ),
    };
    const nested = hasNests(this.hby.db, said);
    {
      const groups = nested ? messageAttachmentGroups(evidence, gvrsn) : [];
      const nests = nested ? [...args.nests ?? []] : [];
      if (nests.length) {
        // Reuse the stored Serder and hydrated endorsements; the shared encoder builds real leaf groups.
        const parent: CesrFrame = {
          body: serder,
          attachments: groups,
          gvrsn,
          nests,
          essrs: essrs ? [...essrs] : undefined,
        };
        yield* framePayload(parent).open(signal);
      } else {
        signal?.throwIfAborted();
        yield serializeMessage(serder, { ...evidence, gvrsn, genusify: gvrsn.major >= 2 });
        if (essrs) {
          for (const chunk of essrChunks(essrs, { gvrsn })) {
            signal?.throwIfAborted();
            yield chunk;
          }
        }
      }
    }
  }

  /** Return true once the named exchange SAID is durably stored as accepted. */
  complete(said: string): boolean {
    return this.hby.db.exns.get([said])?.said === said;
  }

  /** Original accepted KRAM lifetime; partial-escrow timestamps never authorize live auxiliary work. */
  exchangeDeadline(serder: SerderKERI): string | null {
    const key = transactionCacheKey(serder);
    const cache = key && this.hby.db.tmsc.get(key);
    if (!cache?.rdt) return null;
    const opener = timestampMicros(cache.xdt);
    if (timestampMicros(cache.rdt) === null || opener === null || !Number.isSafeInteger(cache.xl) || cache.xl! < 0) {
      throw new Error("Corrupt accepted exchange transaction lifetime.");
    }
    return this.deadlineDater(opener + BigInt(cache.xl!) * 1000n).dts;
  }

  /**
   * When the exchange `said` expires, or expired: its KRAM lifetime, opener plus exchange window. Unlike
   * {@link exchangeDeadline} this keeps answering after KRAM prunes the cache row (at opener + `pxl`, which the
   * default windows make the deadline itself) and after the escrow sweep ejects an expired pending exchange, so a
   * caller can say why the exchange is gone. A pure read. Null when KRAM is off (no exchange window), while KRAM
   * holds the message without accepting it (an incomplete multi-signature message), for a pruned message that
   * continues another message's thread, for an ejected exchange after a restart, and for retained history a local
   * import admitted without KRAM ({@link ExchangeInput.retained}), which never had a window here.
   */
  exchangeExpiry(said: string): string | null {
    const db = this.hby.db, serder = db.exns.get([said]) ?? db.epse.get([said]);
    return serder?.said === said ? this.lifetime(serder) : this.ejected.get(said) ?? null;
  }

  /**
   * The accepted lifetime while KRAM keeps the cache row; once the row is pruned, an exchange that opens its own
   * thread (an `xip`, or an `exn` with no prior, the rule KRAM opened it with) is its own opener, so its stamp
   * plus the exchange window configured now gives the deadline again. Reads no escrow row, so it also works on
   * the body of an exchange that is being ejected. Retained history never had a cache row here, so its stamp gives
   * no deadline: it would only report an old exchange expired for its age.
   */
  private lifetime(serder: SerderKERI): string | null {
    const accepted = this.exchangeDeadline(serder), key = transactionCacheKey(serder);
    if (accepted || !key || this.hby.db.tmsc.get(key)) return accepted;
    if (this.hby.db.exchangeMeta.get([serder.said!])?.retained === true) return null;
    const opener = serder.ilk === "xip" || !serder.ked?.p ? timestampMicros(serder.stamp) : null;
    const window = exchangeWindow(this.hby.db, serder.ilk!, serder.route);
    return opener === null || window === null ? null : this.deadlineDater(opener + BigInt(window) * 1000n).dts;
  }

  /**
   * Rehydrate authenticated retained factors without route handling or writes.
   * Pending-only access also enforces the original deadline with this owner's
   * clock, except for a Grant whose DH round this store is committed to, and refuses terminal responses. It does not require fresh RIP state:
   * an approved issuance may need these exact factors after its BUP arrives.
   */
  retainedInput(said: string, { pending = false }: { pending?: boolean } = {}): ExchangeInput | null {
    const db = this.hby.db;
    const serder = pending ? db.epse.get([said]) : db.exns.get([said]) ?? db.epse.get([said]);
    if (!serder || serder.said !== said || !serder.verify()) return null;
    if (pending) {
      if (this.complete(said) || db.erpy.get([said])) return null;
      const deadline = this.exchangeDeadline(serder), expiry = deadline ? timestampMicros(deadline) : null;
      if (deadline && expiry === null) throw new Error("Corrupt accepted exchange deadline.");
      const isInTime = expiry !== null && this.nowMicros() < expiry;
      if (!isInTime && !this.rounds.isCommitted(serder)) return null;
    }
    const args = this.escrowInput(serder);
    const verified = verifyExchangeProofs(db, serder, args);
    if (
      verified.invalid || verified.missing.length || !(verified.tsgs.some((group) => group.pre === serder.pre)
        || verified.cigars.some((cigar) => cigar.verfer?.qb64 === serder.pre)
        || verified.sourceSeals.some((seal) => seal.i.qb64 === serder.pre))
    ) return null;
    return {
      ...args,
      tsgs: verified.tsgs,
      cigars: verified.cigars,
      sourceSeals: verified.sourceSeals,
      nests: loadNests(db, said),
    };
  }

  /**
   * Reauthenticate one accepted body and its exact retained view through its
   * registered route. No queries, writes, handling or notices occur. Historical
   * mode proves retained issuer prefixes, not current standing, graph policy or
   * consent; the default continues to require current issuer history.
   */
  verifyAccepted(said: string, route: string, { historical = false }: { historical?: boolean } = {}): boolean {
    const serder = this.hby.db.exns.get([said]);
    if (!serder || serder.route !== route || !serder.verify()) return false;
    const handler = this.handlerFor(serder);
    if (!handler?.verify) return false;
    const args = this.escrowInput(serder);
    if (this.verifyEssr(serder, args.essrs)) return false;
    const approved = this.authenticate(serder, this.resolveProofs(args), handler, []);
    if (approved.kind !== "verified") return false;
    const meta = this.hby.db.exchangeMeta.get([said]);
    const verified = handler.verify({
      serder,
      attachments: normalizeAttachments(args.ptds ?? []),
      essrs: args.essrs,
      nests: loadNests(this.hby.db, said),
      mailboxAid: meta?.mailboxAid,
      receiverTime: storedReceiverTime(meta),
      historical,
      ...(handler.acceptsSscs ? { sscs: approved.sscs } : {}),
      ...(handler.acceptsEvidence ? { evidence: approved.supplemental } : {}),
    });
    return verified === true || (typeof verified === "object" && verified.kind === "accept");
  }

  /**
   * Reverify replacement proofs for one live accepted Grant through its ordinary
   * route. Bodies and order stay exact; this returns current observations without
   * writes, handling or new consent. The Unblind owner publishes inside its own
   * synchronous transaction after comparing the retained evidence snapshot.
   */
  verifyGrantProofs(said: string, nests: readonly CesrFrame[]): ExchangeRouteVerification {
    const serder = this.hby.db.exns.get([said]);
    if (!serder || !this.isV2Grant(serder)) return false;
    const xid = serder.ilk === "xip" ? said : serder.sad!.x, recipient = serder.sad!.ri;
    if (typeof xid !== "string" || typeof recipient !== "string" || !serder.pre) return false;
    const context = this.presentationContext(said, { xid, sender: serder.pre, recipient });
    if (
      !context || nests.length !== context.nests.length
      || nests.some((nest, index) => !bytesEqual(nest.body.raw, context.nests[index].body.raw))
    ) return false;
    const handler = this.handlerFor(serder);
    if (!handler?.verify) return false;
    const args = this.escrowInput(serder);
    const approved = this.authenticate(serder, this.resolveProofs(args), handler, []);
    if (approved.kind !== "verified") return false;
    const meta = this.hby.db.exchangeMeta.get([said]);
    return handler.verify({
      serder,
      attachments: normalizeAttachments(args.ptds ?? []),
      essrs: args.essrs,
      nests,
      mailboxAid: meta?.mailboxAid,
      receiverTime: storedReceiverTime(meta),
      ...(handler.acceptsSscs ? { sscs: approved.sscs } : {}),
      ...(handler.acceptsEvidence ? { evidence: approved.supplemental } : {}),
    });
  }

  /**
   * Read one selected live pending issuance Grant and its exact registry scope.
   * Escrow presence grants no authority: reauthenticate retained sender factors,
   * then reuse the v2 route's context checks. This changes no stores and asks nothing
   * and never accepts the Grant. Auxiliary authority expires at deadline equality.
   */
  pendingGrant(
    said: string,
    { xid, sender, recipient }: { xid: string; sender: string; recipient: string },
  ): { serder: SerderKERI; registries: readonly string[] } | null {
    const serder = this.hby.db.epse.get([said]);
    const deadline = serder && this.exchangeDeadline(serder);
    if (
      !serder || !deadline || serder.said !== said || !serder.verify() || !this.isV2Grant(serder)
      || serder.pre !== sender || serder.sad!.ri !== recipient
      || (serder.ilk === "xip" ? said : serder.sad!.x) !== xid
      || this.complete(said) || this.hby.db.erpy.get([said])
    ) return null;
    const expiry = timestampMicros(deadline);
    if (expiry === null) throw new Error("Corrupt accepted exchange deadline.");
    if (this.nowMicros() >= expiry) return null;
    const handler = this.handlerFor(serder);
    if (handler?.protocolMajor !== 2 || !handler.pendingGrant) return null;
    const args = this.escrowInput(serder);
    if (this.verifyEssr(serder, args.essrs)) return null;
    const approved = this.authenticate(serder, this.resolveProofs(args), handler, []);
    if (approved.kind !== "verified") return null;
    const meta = this.hby.db.exchangeMeta.get([said]);
    const registries = handler.pendingGrant({
      serder,
      attachments: normalizeAttachments(args.ptds ?? []),
      essrs: args.essrs,
      nests: loadNests(this.hby.db, said),
      mailboxAid: meta?.mailboxAid,
      receiverTime: storedReceiverTime(meta),
      ...(handler.acceptsSscs ? { sscs: approved.sscs } : {}),
      ...(handler.acceptsEvidence ? { evidence: approved.supplemental } : {}),
    });
    return registries?.length ? { serder, registries } : null;
  }

  /**
   * Reauthenticate a live accepted or pending Grant and its exact retained disclosure.
   * Scope is per registry, not permission to use every disclosed node or Admit.
   * The original deadline and terminal response bound authority; inspection never
   * writes, renews lifetime, asks for anything or hydrates a fuller credential view.
   */
  presentationContext(
    said: string,
    { xid, sender, recipient }: { xid: string; sender: string; recipient: string },
  ): { serder: SerderKERI; nests: readonly CesrFrame[]; registries: PresentationScope } | null {
    const serder = this.hby.db.exns.get([said]) ?? this.hby.db.epse.get([said]);
    const deadline = serder && this.exchangeDeadline(serder);
    if (
      !serder || !deadline || serder.said !== said || !serder.verify() || !this.isV2Grant(serder)
      || serder.pre !== sender || serder.sad!.ri !== recipient
      || (serder.ilk === "xip" ? said : serder.sad!.x) !== xid
      || this.hby.db.erpy.get([said])
    ) return null;
    const expiry = timestampMicros(deadline);
    if (expiry === null) throw new Error("Corrupt accepted exchange deadline.");
    if (this.nowMicros() >= expiry) return null;
    const handler = this.handlerFor(serder);
    if (handler?.protocolMajor !== 2 || !handler.presentationContext) return null;
    const args = this.escrowInput(serder);
    if (this.verifyEssr(serder, args.essrs)) return null;
    const approved = this.authenticate(serder, this.resolveProofs(args), handler, []);
    if (approved.kind !== "verified") return null;
    const meta = this.hby.db.exchangeMeta.get([said]);
    const nests = loadNests(this.hby.db, said);
    const registries = handler.presentationContext({
      serder,
      attachments: normalizeAttachments(args.ptds ?? []),
      essrs: args.essrs,
      nests,
      mailboxAid: meta?.mailboxAid,
      receiverTime: storedReceiverTime(meta),
      ...(handler.acceptsSscs ? { sscs: approved.sscs } : {}),
      ...(handler.acceptsEvidence ? { evidence: approved.supplemental } : {}),
    });
    return registries?.size ? { serder, nests, registries } : null;
  }

  /**
   * Elect the lowest verified index in the first authenticated sender proof group.
   *
   * Like KERIpy, choose one stored establishment group deterministically. Require
   * an accepted exchange, or explicitly opt into a live pending presentation,
   * before reverifying sender proofs against accepted historical establishment state.
   * Resolve the winning key at that proof's accepted establishment, not the current
   * group state. The local member's accepted KEL identifies its historical keys;
   * rotating that member must not transfer or erase an existing approval's lead.
   * Partial signatures elect no sender. Election alone does not authorize sending
   * the selected disclosure; callers still approve its complete registry scope.
   */
  lead(hab: Hab, said: string, { pendingPresentation = false }: { pendingPresentation?: boolean } = {}): boolean {
    const record = this.hby.db.getHab(hab.pre);
    if (!record?.mid) return true;
    const db = this.hby.db;
    let serder = db.exns.get([said]);
    if (!serder && pendingPresentation) {
      const candidate = db.epse.get([said]);
      if (candidate?.pre === hab.pre && typeof candidate.sad?.ri === "string") {
        const xid = candidate.ilk === "xip" ? candidate.said : candidate.sad.x;
        if (
          typeof xid === "string" && this.presentationContext(said, {
            xid,
            sender: candidate.pre!,
            recipient: candidate.sad.ri,
          })
        ) serder = candidate;
      }
    }
    if (!serder || serder.pre !== hab.pre) return false;
    const verified = verifyExchangeProofs(db, serder, {
      tsgs: this.rebuildEscrowedGroups(said).filter(group => group.pre === hab.pre),
    });
    const proof = verified.tsgs[0];
    if (!proof) return false;
    let index = Infinity;
    for (const siger of proof.sigers) index = Math.min(index, siger.index);
    const establishment = db.getEvtSerder(hab.pre, proof.said);
    const leadKey = establishment?.verfers[index]?.qb64;
    if (!leadKey) return false;
    return groupMemberHasKey(db, record.mid, leadKey);
  }

  /** Freeze last-establishment groups and expand sender-implied seals before durable admission. */
  private resolveProofs(args: ExchangeInput): ResolvedExchangeFactors {
    const result: ResolvedExchangeFactors = {
      tsgs: [...(args.tsgs ?? [])],
      cigars: [...(args.cigars ?? [])],
      sourceSeals: [
        ...(args.sscs ?? []).map((seal) => ({ ...seal, i: new Prefixer({ qb64: args.serder.pre! }) })),
        ...(args.sourceSeals ?? []),
      ],
      missing: (args.unresolvedLast ?? []).map((prefix) => ({ pre: prefix.qb64, sn: null })),
    };
    for (const group of args.lsgs ?? []) {
      const kever = this.hby.db.getKever(group.pre);
      if (!kever) {
        result.missing.push({ pre: group.pre, sn: null });
        continue;
      }
      result.tsgs.push(
        new TransIdxSigGroup(
          group.prefixer,
          NumberPrimitive.fromNum(BigInt(kever.lastEst.s)),
          new Diger({ qb64: kever.lastEst.d }),
          group.sigers,
        ),
      );
    }
    return result;
  }
  /** Match sender-factor precedence; the caller supplies the list that collects the queries. */
  private authenticate(
    serder: SerderKERI,
    resolved: ResolvedExchangeFactors,
    handler: ExchangeRouteHandler | undefined,
    queries: QueryRequest[],
  ):
    | AuthenticatedExchange
    | (
      & Exclude<ExchangeDecision, { kind: "accept" }>
      & { query?: MissingExchangeState }
    )
  {
    const said = serder.said!;
    const sender = serder.pre!;
    const senderTsgs = aggregateTransIdxSigGroups(resolved.tsgs.filter((group) => group.pre === sender));
    const extraTsgs = aggregateTransIdxSigGroups(resolved.tsgs.filter((group) => group.pre !== sender));
    const cigars = senderTsgs.length && !handler?.verifyEvidence ? [] : resolved.cigars;
    const senderCigars = cigars.filter((cigar) => cigar.verfer?.qb64 === sender);
    const extraCigars = cigars.filter((cigar) => cigar.verfer?.qb64 !== sender);
    queries.push(...this.missingStateQueries(resolved.missing));
    if (
      resolved.missing.length && (!handler?.acceptsMissingEvidence || resolved.missing.some((m) => m.pre === sender))
    ) {
      // An unresolved last-establishment reference has no historical coordinate to persist.
      // Sender intake recovery belongs to the consolidated processMsg/KRAM boundary.
      return {
        kind: "reject",
        said,
        preserveEscrow: true,
        reason: "Unresolved last-establishment evidence requires key state and retransmission.",
      };
    }
    const sealed = verifyExchangeProofs(this.hby.db, serder, {
      sourceSeals: resolved.sourceSeals.filter((seal) => seal.i.qb64 === sender),
    });
    if (sealed.missing.length) {
      queries.push(...this.missingStateQueries(sealed.missing));
      return {
        kind: handler?.acceptsSscs ? "escrow" : "reject",
        ...(!handler?.acceptsSscs ? { preserveEscrow: true as const } : {}),
        said,
        reason: "Missing sender source-seal KEL evidence.",
      };
    }
    let tsgs: TransIdxSigGroup[];
    let validCigars: Cigar[];
    if (sealed.sourceSeals.length) {
      // A valid sender seal wins; invalid optional sender signatures cannot undo its authentication.
      tsgs = verifyExchangeProofs(this.hby.db, serder, { tsgs: senderTsgs }).tsgs;
      validCigars = [];
    } else {
      if (
        !handler?.verifyEvidence && !senderTsgs.length && !senderCigars.length
        && (extraTsgs.length || extraCigars.length)
      ) {
        return {
          kind: "reject",
          said,
          preserveEscrow: true,
          reason: "Exchange has foreign proofs without sender authentication.",
        };
      }
      const signatures = this.verifySignatures({ serder, sender, tsgs: senderTsgs, cigars: senderCigars });
      if (signatures.kind !== "verified") {
        return signatures;
      }
      tsgs = signatures.tsgs;
      validCigars = signatures.cigars;
    }
    if (!handler?.verifyEvidence && (extraTsgs.length || extraCigars.length)) {
      return {
        kind: "reject",
        said,
        preserveEscrow: true,
        reason: "Exchange route does not accept supplemental endorsements.",
      };
    }
    let supplemental: Required<ExchangeFactors> = { tsgs: [], cigars: [], sourceSeals: [] };
    if (handler?.verifyEvidence) {
      const { invalid, missing, ...factors } = verifyExchangeProofs(this.hby.db, serder, {
        tsgs: extraTsgs,
        cigars: extraCigars,
        sourceSeals: resolved.sourceSeals.filter((seal) => seal.i.qb64 !== sender),
      });
      // Each reference helper invocation deduplicates its own coordinate list. Do not
      // re-query unresolved last groups when passing them on to the selection hook.
      queries.push(...this.missingStateQueries(missing));
      if (missing.length && !handler.acceptsMissingEvidence) {
        return { kind: "reject", said, preserveEscrow: true, reason: "Missing supplemental proof key state." };
      }
      const selection = handler.verifyEvidence!({
        serder,
        factors,
        invalid,
        ...(handler.acceptsMissingEvidence ? { missing: [...resolved.missing, ...missing] } : {}),
      });
      const selected = selection;
      if (!selected) return { kind: "reject", said, reason: "Route rejected supplemental exchange proofs." };
      supplemental = {
        tsgs: selected.tsgs ?? [],
        cigars: selected.cigars ?? [],
        sourceSeals: selected.sourceSeals ?? [],
      };
    }
    return {
      kind: "verified",
      supplemental,
      sscs: sealed.sourceSeals.map(({ s, d }) => ({ s, d })),
      retained: {
        tsgs: [...tsgs, ...supplemental.tsgs],
        cigars: [...validCigars, ...supplemental.cigars],
        sourceSeals: [...sealed.sourceSeals, ...supplemental.sourceSeals],
      },
    };
  }
  /** Match _cueMissingKeyState's coordinate deduplication within this invocation. */
  private missingStateQueries(missing: readonly MissingExchangeState[]): QueryRequest[] {
    const queries: QueryRequest[] = [];
    const seen = new Set<string>();
    for (const { pre, sn } of missing) {
      const key = `${pre}:${sn ?? ""}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      queries.push({
        pre,
        route: "logs",
        q: sn === null ? {} : { s: sn.toString(16) },
        answerWithinMs: QUERY_ANSWER_LIMIT_MS,
      });
    }
    return queries;
  }

  /** Reattach the persisted verifier to each nontransferable signature before replay or retry. */
  private storedCigars(said: string): Cigar[] {
    return this.hby.db.ecigs.get([said]).map(([verfer, cigar]) => new Cigar(cigar, verfer));
  }

  /** Restore source triples without losing the anchoring AID or its historical ordinal. */
  private storedSeals(said: string): SealEvent[] {
    const seals: SealEvent[] = [];
    for (const [keys, [s, d]] of this.hby.db.ests.getTopItemIter([said, ""])) {
      seals.push({ i: new Prefixer({ qb64: keys[1] }), s, d });
    }
    return seals;
  }

  /** Classify sender endorsements without publishing exchange evidence. */
  private verifySignatures(args: {
    serder: SerderKERI;
    sender: string;
    tsgs: readonly TransIdxSigGroup[];
    cigars: readonly Cigar[];
  }):
    | {
      kind: "verified";
      tsgs: TransIdxSigGroup[];
      cigars: Cigar[];
    }
    | (Exclude<ExchangeDecision, { kind: "accept" }> & { query?: MissingExchangeState })
  {
    if (args.tsgs.length > 0) {
      const verifiedGroups: TransIdxSigGroup[] = [];
      const grouped = args.tsgs;

      for (const tsg of grouped) {
        if (tsg.pre !== args.sender) {
          return {
            kind: "reject",
            reason: `Exchange signer ${tsg.pre} does not match sender ${args.sender}.`,
            said: args.serder.said ?? "<unknown>",
          };
        }

        if (tsg.sn > BigInt(Number.MAX_SAFE_INTEGER)) {
          return { kind: "reject", reason: "Sender ordinal exceeds runtime range.", said: args.serder.said! };
        }
        const estSaid = this.hby.db.kels.getLast(tsg.pre, Number(tsg.sn));
        const estEvent = estSaid ? this.hby.db.getEvtSerder(tsg.pre, estSaid) : null;
        if (!estSaid || !estEvent) {
          return {
            kind: "escrow",
            query: { pre: tsg.pre, sn: tsg.sn },
            reason: `Missing accepted establishment state for ${tsg.pre}:${tsg.said}.`,
            said: args.serder.said ?? "<unknown>",
          };
        }

        if (estSaid !== tsg.said || !estEvent.estive || !tsg.prefixer.transferable) {
          return { kind: "reject", reason: "Invalid sender establishment reference.", said: args.serder.said! };
        }
        const tholder = estEvent.tholder;
        if (!tholder || estEvent.verfers.length < tholder.size) {
          return {
            kind: "reject",
            reason: `Invalid threshold material for exchange signer ${tsg.pre}.`,
            said: args.serder.said ?? "<unknown>",
          };
        }

        const verified = Kever.verifyIndexedSignatures(
          args.serder.raw,
          tsg.sigers,
          estEvent.verfers,
        );
        if (!tholder.satisfy(verified.indices)) {
          return {
            kind: "escrow",
            query: { pre: tsg.pre, sn: tsg.sn },
            reason: `Exchange ${args.serder.said ?? "<unknown>"} does not yet satisfy sender threshold.`,
            said: args.serder.said ?? "<unknown>",
          };
        }

        verifiedGroups.push(
          new TransIdxSigGroup(
            tsg.prefixer,
            tsg.seqner,
            tsg.diger,
            verified.sigers,
          ),
        );
      }

      return { kind: "verified", tsgs: verifiedGroups, cigars: [] };
    }

    if (args.cigars.length > 0) {
      const verifiedCigars: Cigar[] = [];
      for (const cigar of args.cigars) {
        if (!cigar.verfer) {
          return {
            kind: "reject",
            reason: "Exchange cigar is missing verifier context.",
            said: args.serder.said ?? "<unknown>",
          };
        }
        if (cigar.verfer.qb64 !== args.sender) {
          return {
            kind: "reject",
            reason: `Exchange cigar signer ${cigar.verfer.qb64} does not match sender ${args.sender}.`,
            said: args.serder.said ?? "<unknown>",
          };
        }
        if (cigar.verfer.transferable || !cigar.verfer.verify(cigar.raw, args.serder.raw)) {
          return {
            kind: "reject",
            preserveEscrow: true,
            reason: `Exchange cigar failed verification for ${args.sender}.`,
            said: args.serder.said ?? "<unknown>",
          };
        }
        verifiedCigars.push(cigar);
      }

      return { kind: "verified", tsgs: [], cigars: verifiedCigars };
    }

    return {
      kind: "escrow",
      reason: "Exchange message has no signatures yet.",
      said: args.serder.said ?? "<unknown>",
    };
  }
  /** Retain incomplete endorsements and the original expiration clock for retry. */
  private escrowPartialSigned(
    serder: SerderKERI,
    factors: Required<ExchangeFactors>,
    ptds: readonly PathedMaterialGroup[],
  ): boolean {
    const said = serder.said;
    if (!said) {
      throw new ValidationError("Cannot escrow an exchange without a SAID.");
    }
    if (this.complete(said)) {
      return false;
    }
    this.storeEscrowEvidence(serder, factors, ptds);
    this.hby.db.emse?.trim([said]);
    this.retainPartialDeadline(serder);
    return this.hby.db.epse.put([said], serder);
  }
  /** Persist the same independently authenticated evidence for signature and schema dependencies. */
  private storeEscrowEvidence(
    serder: SerderKERI,
    factors: Required<ExchangeFactors>,
    ptds: readonly PathedMaterialGroup[],
  ): void {
    const said = serder.said!;

    for (const tsg of factors.tsgs) {
      const quadKey = [said, tsg.pre, tsg.sn.toString(16).padStart(32, "0"), tsg.said] as const;
      for (const siger of tsg.sigers) {
        this.hby.db.esigs.add(quadKey, siger);
      }
    }
    for (const cigar of factors.cigars) {
      if (cigar.verfer) {
        this.hby.db.ecigs.add([said], [cigar.verfer, cigar]);
      }
    }
    for (const seal of factors.sourceSeals) this.hby.db.ests.add([said, seal.i.qb64], [seal.s, seal.d]);
    this.hby.db.epath.pin(
      [said],
      ptds.map((group) => textDecoder.decode(group.raw)),
    );
  }
  /** One absolute deadline spans sequential schema dependencies; receiver receipt is not the TMSC opener. */
  private escrowMissingSchema(
    serder: SerderKERI,
    schema: string,
    factors: Required<ExchangeFactors>,
    ptds: readonly PathedMaterialGroup[],
  ): boolean {
    const { emse, emsd } = this.hby.db, said = serder.said!;
    if (!emse || !emsd) throw new ValidationError("Missing-schema storage is unavailable on this readonly layout.");
    if (this.complete(said)) {
      return false;
    }
    const prior = emsd.get([said]);
    if (prior && timestampMicros(prior.dts) === null) throw new Error("Corrupt missing-schema deadline.");
    if (!prior) {
      const key = transactionCacheKey(serder), cache = key ? this.hby.db.tmsc.get(key) : null;
      const opener = cache && timestampMicros(cache.xdt);
      if (cache && (opener === null || opener === undefined || !Number.isSafeInteger(cache.pxl) || cache.pxl! < 0)) {
        throw new Error("Corrupt missing-schema transaction lifetime.");
      }
      const expiry = cache ? opener! + BigInt(cache.pxl!) * 1000n : this.nowMicros() + 20_000_000n;
      emsd.put([said], this.deadlineDater(expiry));
    }
    this.storeEscrowEvidence(serder, factors, ptds);
    this.hby.db.epse.rem([said]);
    this.hby.db.epsd.rem([said]);
    const stored = emse.get([said, schema]) === null;
    emse.trim([said]);
    emse.put([said, schema], serder);
    return stored;
  }
  /** V2 Grant validity survives dependency changes and acceptance; it is not cache retention. */
  private isV2Grant(serder: SerderKERI): boolean {
    return serder.pvrsn.major >= 2 && serder.route === "/ipex/grant";
  }

  /**
   * Bound PSE cleanup by the accepted v2 Grant lifetime (xdt + xl) once KRAM
   * records sender-threshold receipt; before that, freeze one local PSE timeout
   * that retransmission never extends. Mirrors KERIpy `_partialSignedDeadline`.
   */
  private retainPartialDeadline(serder: SerderKERI): void {
    const said = serder.said!, prior = this.hby.db.epsd.get([said]);
    if (prior && timestampMicros(prior.dts) === null) throw new Error("Corrupt exchange partial deadline.");
    const accepted = this.isV2Grant(serder) ? this.exchangeDeadline(serder) : null;
    if (accepted) {
      if (prior?.dts !== accepted) this.hby.db.epsd.pin([said], this.deadlineDater(timestampMicros(accepted)!));
      return;
    }
    if (prior) return;
    this.hby.db.epsd.put([said], this.deadlineDater(this.nowMicros() + BigInt(EXCHANGE_ESCROW_TIMEOUT_MS) * 1000n));
  }

  /** Preserve the original microsecond deadline without truncating its TMSC opener. */
  private deadlineDater(expiry: bigint): Dater {
    const remainder = (expiry % 1000n + 1000n) % 1000n;
    const text = makeNowIso8601(new Date(Number((expiry - remainder) / 1000n)))
      .replace(/\d{6}\+/, ((expiry % 1_000_000n + 1_000_000n) % 1_000_000n).toString().padStart(6, "0") + "+");
    if (timestampMicros(text) !== expiry) throw new Error("Exchange deadline exceeds supported date range.");
    return new Dater({ qb64: encodeDateTimeToDater(text) });
  }

  /** Trusted clock failures remain infrastructure errors rather than expiring remote work. */
  private nowMicros(): bigint {
    const now = new Date(this.now()).getTime();
    if (!Number.isFinite(now)) throw new Error("Invalid exchange receiver clock.");
    return BigInt(now) * 1000n;
  }
  /** Persist protocol evidence inside the admission transaction before route handling. */
  private logAcceptedEvent(
    args: {
      serder: SerderKERI;
      tsgs: readonly TransIdxSigGroup[];
      cigars: readonly Cigar[];
      sourceSeals: readonly SealEvent[];
      supplemental: Required<ExchangeFactors>;
      ptds: readonly PathedMaterialGroup[];
    },
  ): void {
    const said = args.serder.said;
    if (!said) {
      throw new ValidationError("Cannot log an exchange without a SAID.");
    }

    for (const tsg of args.tsgs) {
      const quadKey = [said, tsg.pre, tsg.sn.toString(16).padStart(32, "0"), tsg.said] as const;
      for (const siger of tsg.sigers) {
        this.hby.db.esigs.add(quadKey, siger);
      }
    }
    for (const cigar of args.cigars) {
      if (!cigar.verfer) {
        throw new ValidationError(
          "Cannot log a cigar without verifier context.",
        );
      }
      this.hby.db.ecigs.add([said], [cigar.verfer, cigar]);
    }
    const retainedIpex = args.serder.pvrsn.major === 2 && nestedIpexRoute(args.serder.route ?? "")
      && this.complete(said);
    if (!retainedIpex) {
      this.hby.db.epath.pin([said], args.ptds.map((group) => textDecoder.decode(group.raw)));
    }
    for (const seal of args.sourceSeals) this.hby.db.ests.add([said, seal.i.qb64], [seal.s, seal.d]);
    const endorsers = new Set([
      ...args.supplemental.tsgs.map((group) => group.pre),
      ...args.supplemental.cigars.map((cigar) => cigar.verfer!.qb64),
      ...args.supplemental.sourceSeals.map((seal) => seal.i.qb64),
    ]);
    for (const pre of endorsers) this.hby.db.eidx.add([pre], new Diger({ qb64: said }));
    const prior = args.serder.ked?.p;
    if (typeof prior === "string" && prior.length > 0) {
      this.hby.db.erpy.pin([prior], new Saider({ qb64: said }));
    }

    this.hby.db.exns.pin([said], args.serder);
  }

  private rebuildEscrowedGroups(said: string): TransIdxSigGroup[] {
    const groups: TransIdxSigGroup[] = [];
    let currentKey: string[] | null = null;
    let currentSigers: Siger[] = [];

    const flush = () => {
      if (!currentKey || currentSigers.length === 0) {
        return;
      }
      groups.push(
        new TransIdxSigGroup(
          new Prefixer({ qb64: currentKey[0] }),
          seqnerFromSnh(currentKey[1]),
          new Diger({ qb64: currentKey[2] }),
          currentSigers,
        ),
      );
      currentSigers = [];
    };

    for (const [keys, siger] of this.hby.db.esigs.getTopItemIter([said, ""])) {
      const groupKey = keys.slice(1);
      if (!groupKey[0] || !groupKey[1] || !groupKey[2]) {
        continue;
      }
      if (
        currentKey
        && (currentKey[0] !== groupKey[0]
          || currentKey[1] !== groupKey[1]
          || currentKey[2] !== groupKey[2])
      ) {
        flush();
      }
      currentKey = [groupKey[0], groupKey[1], groupKey[2]];
      currentSigers.push(siger);
    }

    flush();
    return groups;
  }

  /** Clear pending metadata, preserving wire evidence during the acceptance transaction. */
  private clearEscrow(serder: SerderKERI, keepEvidence = false): void {
    const said = serder.said!;
    this.clearPending(serder);
    // First acceptance replaces provisional factors; accepted duplicates accumulate verified proofs.
    if (!keepEvidence || !this.complete(said)) {
      this.hby.db.esigs.trim([said, ""], { topive: false });
      this.hby.db.ecigs.rem([said]);
      this.hby.db.ests.trim([said, ""], { topive: false });
    }
    const accepted = keepEvidence ? this.hby.db.exns.get([said]) : null;
    const retainedIpex = accepted?.pvrsn.major === 2 && nestedIpexRoute(accepted.route ?? "");
    if (!retainedIpex) this.hby.db.epath.rem([said]);
    if (!keepEvidence) {
      this.rounds.forget(serder, this.now());
      this.hby.db.essrs.rem([said]);
      this.hby.db.enst.rem([said]);
      this.hby.db.exchangeMeta.rem([said]);
    }
  }
  /** Snapshot current escrow proofs; retry re-reads this data again in its final writer. */
  private escrowInput(serder: SerderKERI): ExchangeInput {
    const said = serder.said!;
    return {
      serder,
      tsgs: this.rebuildEscrowedGroups(said),
      cigars: this.storedCigars(said),
      sourceSeals: this.storedSeals(said),
      ptds: this.hby.db.epath.get([said]).map((text) => PathedMaterialGroup.fromRaw(new TextEncoder().encode(text))),
      mailboxAid: this.hby.db.exchangeMeta.get([said])?.mailboxAid,
      essrs: this.hby.db.getEssrs(said) ?? undefined,
    };
  }

  /** Decide eligibility from current accepted records and both protocol deadline stores. */
  private escrowStatus(said: string): EscrowStatus {
    if (this.complete(said)) return { kind: "accepted" };
    const partial = this.hby.db.epse.get([said]) !== null;
    if (!partial && !this.hby.db.hasSchemaEscrow(said)) return { kind: "absent" };
    const family = partial ? "epse" : "emse";
    const deadline = this.hby.db.emsd?.get([said]);
    const absolute = deadline && timestampMicros(deadline.dts);
    if (deadline && absolute === null) throw new Error("Corrupt missing-schema deadline.");
    const partialDeadline = this.hby.db.epsd.get([said]);
    const partialExpiry = partialDeadline && timestampMicros(partialDeadline.dts);
    if (!partial && partialDeadline && partialExpiry === null) throw new Error("Corrupt exchange partial deadline.");
    const date = partial ? partialExpiry : absolute;
    if (date === null || date === undefined) {
      if (!partial) throw new Error("Corrupt missing-schema deadline.");
      return { kind: "missingTimestamp", family };
    }
    const now = this.nowMicros();
    let first: bigint = date;
    for (const other of [partialExpiry, absolute]) {
      if (other !== null && other !== undefined && other < first) first = other;
    }
    // The deadline itself is still eligible, so the due time is the first whole millisecond after it.
    const expiresAt = Number(first / 1000n) + 1;
    if (now > first) {
      const serder = partial ? this.hby.db.epse.get([said]) : null;
      // Its DH round ends the Grant then, and this escrow has no time of its own for it.
      const isHeldByRound = serder !== null && this.rounds.isCommitted(serder);
      return isHeldByRound ? { kind: "pending", family, expiresAt: null } : { kind: "expired", family, expiresAt };
    }
    return { kind: "pending", family, expiresAt };
  }

  /** Describe only the terminal decision that the owning writer actually commits. */
  private expiryReport(status: { kind: "expired" | "missingTimestamp"; family: "epse" | "emse" }): EscrowEjection {
    const detail = status.kind === "missingTimestamp"
      ? "Pending exchange has no valid admission timestamp."
      : "Exchange dependency exceeded its pending lifetime or absolute schema deadline.";
    return { family: status.family, reason: status.kind, detail };
  }

  /** Remove pending LMDB evidence inside its owning writer and return the committed diagnostic. */
  private retireCurrent(serder: SerderKERI, ejection: EscrowEjection): EscrowEjection {
    this.clearEscrow(serder);
    return ejection;
  }

  /** Decide expiry and remove pending rows in the same native transaction. */
  private *expirePending(serder: SerderKERI): Operation<EscrowEjection | undefined> {
    const said = serder.said!;
    // A pending or absent exchange changes nothing, so a plain read ends the pass without a writer.
    const seen = this.escrowStatus(said).kind;
    if (seen === "absent" || seen === "pending") return undefined;
    const result = this.hby.db.transaction(() => {
      const status = this.escrowStatus(said);
      if (status.kind === "accepted") {
        this.clearPending(serder);
        return undefined;
      }
      if (status.kind === "absent" || status.kind === "pending") return undefined;
      return this.retireCurrent(serder, this.expiryReport(status));
    });
    yield* this.hby.db.flushed();
    return result;
  }

  /** Clear only dependency markers, keeping all accepted evidence and metadata intact. */
  private clearPending(serder: SerderKERI): void {
    const said = serder.said!;
    this.asks.forget(said);
    this.hby.db.epse.rem([said]);
    this.hby.db.epsd.rem([said]);
    this.hby.db.emse?.trim([said]);
    this.hby.db.emsd?.rem([said]);
  }
}

/** The KRAM transaction cache key `[sender, xid, said]` of an exchange; null for a message outside a transaction. */
function transactionCacheKey(serder: SerderKERI): [string, string, string] | null {
  const said = serder.said, sender = serder.pre;
  const xid = serder.ilk === "xip" ? said : serder.sad?.x;
  return said && sender && typeof xid === "string" && xid ? [sender, xid, said] : null;
}

function normalizeAttachments(
  ptds: readonly PathedMaterialGroup[],
): ExchangeAttachment[] {
  return ptds.map((group) => ({
    raw: group.raw.slice(),
    text: textDecoder.decode(group.raw),
  }));
}

function hexToFixedBytes(hex: string, size: number): Uint8Array {
  const normalized = hex.length % 2 === 0 ? hex : `0${hex}`;
  if (!/^[0-9a-f]+$/i.test(normalized)) {
    throw new Error(`Invalid hex ordinal ${hex}`);
  }
  if (normalized.length > size * 2) {
    throw new Error(`Hex ordinal ${hex} exceeds ${size} bytes.`);
  }

  const raw = new Uint8Array(size);
  const padded = normalized.padStart(size * 2, "0");
  for (let i = 0; i < size; i++) {
    raw[i] = Number.parseInt(padded.slice(i * 2, (i * 2) + 2), 16);
  }
  return raw;
}

function seqnerFromSnh(snh: string): Seqner {
  return new Seqner({ code: "0A", raw: hexToFixedBytes(snh, 16) });
}

function aggregateTransIdxSigGroups(
  groups: readonly TransIdxSigGroup[],
): TransIdxSigGroup[] {
  const aggregated = new Map<string, TransIdxSigGroup>();
  for (const group of groups) {
    const key = `${group.pre}\0${group.sn}\0${group.said}`;
    const existing = aggregated.get(key);
    if (!existing) {
      aggregated.set(key, group);
      continue;
    }
    aggregated.set(
      key,
      new TransIdxSigGroup(
        existing.prefixer,
        existing.seqner,
        existing.diger,
        [...existing.sigers, ...group.sigers],
      ),
    );
  }
  return [...aggregated.values()];
}
