import {
  Cigar,
  Dater,
  Diger,
  Ilks,
  NumberPrimitive,
  Prefixer,
  SealSource,
  SerderKERI,
  Siger,
  Verfer,
  type Versionage,
} from "cesr-ts";
import { Baser } from "../../db/basing.ts";
import { dgKey, snKey } from "../../db/core/keys.ts";
import { makeNowIso8601 } from "../../time/mod.ts";
import {
  type DispatchOrdinal,
  type KeriDispatchEnvelope,
  type TransIdxSigGroup,
  type TransReceiptQuadruple,
} from "../dispatch.ts";
import { earliest, HUMAN_WAIT_MS } from "../due.ts";
import { ValidationError } from "../errors.ts";
import { consoleLogger } from "../logger.ts";
import type { Kramer } from "../mailbox/kraming.ts";
import { normalizeMbxTopicCursor } from "../mailbox/mailbox-topics.ts";
import { reply as replyEvent } from "../protocol-eventing.ts";
import { KeyStateRecord, ObservedRecord } from "../records.ts";
import { type AcknowledgeRequest, askAll, DISCARD_OUTPUT, type ProtocolOutlet } from "../requests.ts";
import { acceptReplyDecision, type ReplyProcessDecision, Revery, Router, unverifiedReplyDecision } from "../routing.ts";
import {
  kelEventFieldDefect,
  readDater,
  readDiger,
  readOrdinal,
  readPrefixer,
  readSequenceNumber,
} from "../wire-fields.ts";
import {
  acceptEscrow,
  acceptQuery,
  acceptReceipt,
  dropEscrow,
  dropQuery,
  dropReceipt,
  type EscrowAccept,
  type EscrowDrop,
  type EscrowDropReason,
  type EscrowInstruction,
  type EscrowKeep,
  type EscrowKeepReason,
  type EscrowKind,
  type EscrowProcessDecision,
  escrowQuery,
  escrowReceipt,
  ignoreReceipt,
  keepEscrow,
  type KELEventState,
  type KeverDecision,
  type KeverTransition,
  logEscrowDecision,
  type QueryAccept,
  type QueryDrop,
  type QueryProcessDecision,
  type ReceiptDrop,
  type ReceiptEscrow,
  type ReceiptProcessDecision,
} from "./kever-decisions.ts";
import { Kever, type KeverEventInit } from "./kever.ts";
import { deriveRotatedWitnessSet, hasUniqueWitnesses } from "./witnesses.ts";

/** Normalize one dispatch ordinal into the number primitive expected by DB seal tuples. */
function normalizeSealOrdinal(
  seqner: DispatchOrdinal,
): NumberPrimitive {
  return seqner instanceof NumberPrimitive
    ? seqner
    : new NumberPrimitive({ qb64b: seqner.qb64b });
}

/** Rebuild one indexed witness signature from a detached non-transferable receipt. */
function wigerFromCigar(
  cigar: Cigar,
  index: number,
  verfer: Verfer,
): Siger {
  return Siger.fromCigar(cigar, { index, verfer });
}

type PartialWitnessReplayDecision =
  | EscrowAccept
  | EscrowDrop
  | { kind: "continue" };

type AcceptedReceiptedEventLookupDecision =
  | {
    kind: "accept";
    event: { pre: string; said: string; serder: SerderKERI; wits: string[] };
  }
  | EscrowKeep
  | EscrowDrop;

function continuePartialWitnessReplay(): { kind: "continue" } {
  return { kind: "continue" };
}

/**
 * KEL event envelope consumed by the current `Kevery`.
 *
 * KERIpy correspondence:
 * - this is the KEL-focused subset of the parser `exts`/dispatch envelope used
 *   by `Kevery.processEvent()`
 *
 * Design rule:
 * - keep this shaped like the richer dispatch envelope so later receipt,
 *   delegation, and witness work does not need another event-envelope rewrite
 */
export type KeverEventEnvelope =
  & Pick<
    KeriDispatchEnvelope,
    "serder" | "sigers" | "wigers" | "frcs" | "sscs" | "ssts" | "local"
  >
  & {
    eager?: boolean;
  };

/**
 * Query envelope subset consumed by `Kevery.processQuery()`.
 *
 * KERIpy correspondence:
 * - parser/reactor ingress normalizes the last transferable query endorsement
 *   group into requester `source + sigers`
 * - non-transferable query endorsements remain detached `cigars`
 * - `q.src` still lives in the query body and must be explicit
 */
export interface QueryEnvelope {
  /** Parsed attachment genus, independent of the signed body version and HTTP media type. */
  gvrsn?: Versionage;
  serder: SerderKERI;
  source?: Prefixer;
  sigers?: Siger[];
  cigars?: Cigar[];
}

/** Initial v2 non-event sender policy; Kevery owns mutable copies of these sets. */
export interface MessagePolicy {
  /** Empty permits all senders except those explicitly denied. */
  allowList?: ReadonlySet<string>;
  /** Denial takes precedence over allowance; neither list authenticates a sender. */
  denyList?: ReadonlySet<string>;
}

/**
 * Receipt envelope subset consumed by `Kevery.processReceipt()`.
 *
 * KERIpy parity rule:
 * - live `rct` messages carry transferable receipt endorsements as `tsgs`
 * - replay endorsements use the accepted KEL body and separate attached-receipt
 *   processing, whether represented by canonical `tsgs` or legacy `trqs`
 */
export type ReceiptEnvelope = Pick<
  KeriDispatchEnvelope,
  "serder" | "wigers" | "cigars" | "tsgs" | "local"
>;

type ReceiptEventDecision =
  | ReceiptEscrow
  | ReceiptDrop
  | {
    kind: "accept";
    event: { pre: string; said: string; serder: SerderKERI; wits: string[] };
  };

/** Existing event escrow coordinates retained only for one replay invocation. */
interface EventEscrowEntry {
  kind: EscrowKind;
  pre: string;
  on: number | null;
  said: string;
}

/** Concrete log coordinates and accepted cache state for one synchronous processing turn. */
interface EventMetadata {
  log?: {
    event: KELEventState;
    firstSeen: ReturnType<Baser["prepareKelEventLog"]>;
    delegated: boolean;
  };
  accepted?: AcceptedEvent;
}

/** An event about to be accepted, and the live state it changes. */
interface AcceptedEvent {
  target: Kever;
  transition: KeverTransition;
  /** Whether the event is of a group this store has a member of. */
  group: boolean;
}

/** The `aess` value: the ordinal and SAID of the delegator event that authorizes a delegated event. */
export type SourceSealCouple = [NumberPrimitive, Diger];

/** One transferable receipt as `vres.` holds it: receipted digest, receiptor, its establishment sn and digest, signature. */
export type EscrowedTransferableReceipt = [Diger, Prefixer, NumberPrimitive, Diger, Siger];

/** Escrow families whose rows expire: queries, the three receipt families and delegation requests. */
type ExpiringEscrow = "QNF" | "UWE" | "URE" | "VRE" | "DEL";

/**
 * Minimal but real KEL event processor backed by live `Kever` instances.
 *
 * `keri-ts` difference:
 * - the public processing seam returns typed decisions instead of using
 *   exceptions for normal remote-processing control flow
 */
export class Kevery {
  static readonly TimeoutUWE = 3600_000;
  static readonly TimeoutURE = 3600_000;
  static readonly TimeoutVRE = 3600_000;
  static readonly TimeoutQNF = 300_000;
  /**
   * How long a delegation request waits for the local delegator's approval: a person's time. KERIpy's
   * `processEscrowDelegables` would drop it after 1200 s, but no running KERIpy node calls it.
   */
  static readonly TimeoutDelegables = HUMAN_WAIT_MS;

  readonly db: Baser;
  /** Where what this processor decides somebody must do goes. */
  readonly requests: ProtocolOutlet;
  readonly lax: boolean;
  readonly local: boolean;
  readonly rvy?: Revery;
  /** Optional receiver-owned v2 non-event intake; ordinary route owners still verify. */
  readonly kramer?: Kramer;
  /** The clock that stamps escrow rows, which is the one their expiry is judged by. */
  readonly now: () => number;
  /** The time of the escrow pass in progress; null outside one. */
  private passNow: number | null = null;
  /** The earliest expiry the pass in progress has kept a row for. */
  private nextExpiry: number | null = null;

  /** Policy applies to claimed v2 non-event senders before route processing. */
  readonly allowList: Set<string>;
  readonly denyList: Set<string>;

  constructor(
    db: Baser,
    {
      requests = DISCARD_OUTPUT,
      lax = true,
      local = false,
      rvy,
      messagePolicy = {},
      kramer,
      now = Date.now,
    }: {
      /** Dropped when absent: nobody does work for this processor. */
      requests?: ProtocolOutlet;
      lax?: boolean;
      local?: boolean;
      rvy?: Revery;
      messagePolicy?: MessagePolicy;
      kramer?: Kramer;
      /** The runtime clock's epoch milliseconds; the system time when absent. */
      now?: () => number;
    } = {},
  ) {
    this.db = db;
    this.requests = requests;
    this.lax = lax;
    this.local = local;
    this.rvy = rvy;
    this.kramer = kramer;
    this.now = now;
    this.allowList = new Set(messagePolicy.allowList);
    this.denyList = new Set(messagePolicy.denyList);
  }

  /** Live accepted-state cache delegated from the backing `Baser`. */
  get kevers(): Map<string, Kever> {
    return this.db.kevers;
  }

  /** Locally managed AIDs delegated from the backing `Baser`. */
  get prefixes(): Set<string> {
    return this.db.prefixes;
  }

  /**
   * Register the reply routes owned semantically by `Kevery`.
   *
   * Ownership rule:
   * - `Revery` verifies the reply envelope and applies BADA
   * - `Kevery` owns reply families whose meaning depends on KEL or
   *   watcher-observed state rather than generic reply semantics
   */
  registerReplyRoutes(router: Router): void {
    router.addRoute("/ksn/{aid}", this, "KeyStateNotice");
    router.addRoute("/watcher/{aid}/{action}", this, "AddWatched");
  }

  /**
   * Process one normalized KEL event envelope.
   *
   * The returned decision is the normal typed outcome for remote processing.
   * The owning native writer covers decision, admission and durable effects;
   * accepted live state, facts and requests publish only after that commit returns.
   * Caller-owned native writers are refused before evaluation or effects: this
   * processor must own the commit that precedes their publication.
   * Exceptions are reserved for invariant/corruption cases during application.
   */
  processEvent(envelope: KeverEventEnvelope): KeverDecision {
    return this.settleEventDecision(envelope);
  }

  /** Commit event effects and any replay bucket change before publishing live state, facts and requests. */
  private settleEventDecision(envelope: KeverEventEnvelope): KeverDecision;
  private settleEventDecision(read: () => KeverEventEnvelope | null, escrow: EventEscrowEntry): KeverDecision | null;
  private settleEventDecision(
    input: KeverEventEnvelope | (() => KeverEventEnvelope | null),
    escrow?: EventEscrowEntry,
  ): KeverDecision | null {
    if (this.db.inWriteTransaction) {
      throw new Error("Kevery must own the KEL transaction; process events outside caller-owned writers");
    }
    // An escrow that is still waiting on the same dependency needs no writer: decide it by reads first. A delegated
    // event whose source seal rehydrating would repair keeps its writer. A decision that does lead to a write is
    // reused inside the writer when no commit, from any process, came between.
    let planned: { envelope: KeverEventEnvelope; decision: KeverDecision; version: number } | undefined;
    if (escrow && !this.awaitsSourceSealRepair(escrow)) {
      const version = this.db.writeVersion;
      const envelope = (input as () => KeverEventEnvelope | null)();
      if (envelope) {
        const decision = this.decideEvent(envelope);
        if (decision.kind === "escrow" && decision.reason === escrow.kind && !decision.sourceSealRepairs?.length) {
          return decision;
        }
        planned = { envelope, decision, version };
      }
    }
    let metadata: EventMetadata | undefined;
    let isUnchanged = false;

    const write = () => {
      const reuse = planned && planned.version === this.db.writeVersion ? planned : undefined;
      // Replay hydration may repair an existing delegation source hint; it belongs to this writer too.
      const envelope = reuse ? reuse.envelope : typeof input === "function" ? input() : input;
      if (!envelope) {
        if (escrow) this.removeEscrow(escrow.kind, escrow.pre, escrow.on, escrow.said);
        return null;
      }
      const decision = reuse ? reuse.decision : this.decideEvent(envelope);
      // A still-pending replay keeps its existing row and asks for nothing again.
      if (escrow && decision.kind === "escrow" && decision.reason === escrow.kind) {
        this.writeSourceSealRepairs(decision);
        isUnchanged = true;
        return decision;
      }
      metadata = this.eventMetadata(decision);
      this.writeEventDecision(decision, metadata);
      if (escrow) this.removeEscrow(escrow.kind, escrow.pre, escrow.on, escrow.said);
      return decision;
    };
    const decision = this.db.transaction(write);
    this.publishEventState(metadata?.accepted);
    this.sendEventFacts(decision, escrow);
    if (decision && !isUnchanged) this.sendEventRequests(decision, metadata);
    return decision;
  }

  /**
   * Process one query message through the KEL-owned query/reply path.
   *
   * Current route support:
   * - `logs`
   * - `ksn`
   * - `mbx`
   */
  processQuery(envelope: QueryEnvelope): QueryProcessDecision {
    const decision = this.decideQuery(envelope);
    if (decision.kind !== "escrow") {
      this.applyLiveQueryDecision(envelope, decision);
      return decision;
    }
    this.escrowQueryNotFoundEvent(envelope);
    this.sendEscrowed("qnfs", envelope.serder.said!);
    return decision;
  }

  /** Recheck one exact mailbox request independently of any stream request sent before. */
  isMailboxQueryAuthorized(envelope: QueryEnvelope): boolean {
    if (envelope.serder.route !== "mbx") return false;
    const query = envelope.serder.ked?.q as Record<string, unknown> | undefined;
    const pre = typeof query?.i === "string" ? query.i : null;
    if (!pre) return false;
    const recipient = this.db.getKever(pre, { refresh: true });
    return !!recipient && authenticatesMailboxQuery(envelope, recipient, this.db);
  }

  /**
   * Decide how one live query should be handled without mutating escrow state.
   *
   * KERIpy correspondence:
   * - missing continuation state would raise KERIpy's query-not-found control
   *   flow exception
   * - unsupported routes would raise `ValidationError` and emit `invalid`; here they are logged
   * - `keri-ts` models those as explicit live-query decisions instead
   *
   * Route outline:
   * - `logs` replays KEL messages from first-seen ordinal `fn`
   * - `ksn` returns the current fully witnessed key-state notice
   * - `mbx` schedules mailbox streaming for the requested topic cursors
   *
   * Decision rule:
   * - `accept` means the route has enough local state to answer now
   * - `escrow` means the query is well-formed but still waiting on local KEL
   *   state or route criteria
   * - `drop` means the query is malformed or unsupported and should not become
   *   query-not-found escrow
   *
   * @param envelope Parsed signed query and its attached authentication evidence.
   */
  private decideQuery(envelope: QueryEnvelope): QueryProcessDecision {
    const route = envelope.serder.route;
    const query = envelope.serder.ked?.q as Record<string, unknown> | undefined;
    const pre = typeof query?.i === "string" ? query.i : null;
    const src = typeof query?.src === "string" ? query.src : null;
    const dest = queryReplyDest(envelope);

    const said = envelope.serder.said;
    if (!route || !said || !query || !pre || !src) {
      return dropQuery("malformedQuery");
    }

    if (!dest) {
      return dropQuery("missingRequesterSignatureMaterial");
    }

    switch (route) {
      case "logs": {
        const fn = query.fn === undefined ? 0 : parseQueryOrdinal(query.fn);
        const sn = query.s === undefined ? null : parseQueryOrdinal(query.s);
        if (fn === null || (query.s !== undefined && sn === null)) {
          return dropQuery("invalidLogsGate");
        }

        // Query targets may be remote accepted identifiers that exist only in
        // durable `states.` after a reopen. Use the read-through DB accessor so
        // witness/query replay works for reopened remote state, not just local
        // habitats already hot in the in-memory cache.
        const kever = this.db.getKever(pre, { refresh: true });
        if (!kever) {
          return escrowQuery("missingKever");
        }

        // Query anchors stay raw SAD here. `Baser.fetchAllSealingEventByEventSeal`
        // owns the semantic `SealEvent` projection boundary.
        if (query.a !== undefined) {
          if (!this.db.fetchAllSealingEventByEventSeal(pre, query.a)) {
            return escrowQuery("missingAnchor");
          }
        } else if (sn !== null && kever.sner.num < BigInt(sn)) {
          return escrowQuery("unmetSequenceGate");
        } else if (sn !== null && !this.db.fullyWitnessed(kever.serder)) {
          return escrowQuery("notFullyWitnessed");
        }

        const messages = this.db.replay(pre, fn);
        if (!messages) {
          // KERIpy treats an empty replay slice as a successful no-op rather
          // than a query-not-found condition.
          return acceptQuery();
        }
        return acceptQuery({
          kind: "answer",
          query: said,
          src,
          dest,
          topic: "/replay",
          parts: [{ form: "messages", msgs: messages }],
        });
      }
      case "ksn": {
        const kever = this.db.getKever(pre, { refresh: true });
        if (!kever) {
          return escrowQuery("missingKever");
        }
        if (!this.db.fullyWitnessed(kever.serder)) {
          return escrowQuery("notFullyWitnessed");
        }
        // KERIpy answers in the query's own protocol version and serialization kind.
        const notice = replyEvent(`/ksn/${src}`, kever.state().asDict(), {
          pre,
          pvrsn: envelope.serder.pvrsn,
          kind: envelope.serder.kind,
        });
        return acceptQuery({
          kind: "answer",
          query: said,
          src,
          dest,
          topic: "/reply",
          parts: [{ form: "reply", serder: notice }],
        });
      }
      case "mbx": {
        const recipient = this.db.getKever(pre, { refresh: true });
        if (!recipient) {
          return escrowQuery("missingKever");
        }
        if (!authenticatesMailboxQuery(envelope, recipient, this.db)) {
          return dropQuery("unauthorizedMailboxRequester");
        }
        return acceptQuery({
          kind: "stream",
          query: said,
          pre,
          dest,
          // `mbx` runtime flow always carries the KERIpy-style topic->cursor
          // map even when a boundary caller supplied configured topic names.
          topics: normalizeMbxTopicCursor(query.topics),
        });
      }
      default:
        return dropQuery("unsupportedRoute");
    }
  }

  /**
   * Apply one live query decision that keeps nothing; `processQuery` stores an escrowed query itself.
   *
   * Decision mapping:
   * - `accept` sends the answer
   * - `drop` suppresses malformed queries and logs unsupported routes
   *
   * KERIpy translation:
   * - live query `escrow` is the TS replacement for `QueryNotFoundError`
   * - live query `drop` is the TS replacement for parser-caught query
   *   validation failures
   */
  private applyLiveQueryDecision(
    envelope: QueryEnvelope,
    decision: QueryAccept | QueryDrop,
  ): void {
    switch (decision.kind) {
      case "accept":
        this.sendAnswer(envelope.serder, decision);
        return;
      case "drop":
        if (decision.reason === "unsupportedRoute") {
          logInvalid(envelope.serder, `Unsupported query route ${envelope.serder.route}.`);
        }
        return;
    }
  }

  /**
   * Process one receipt message and store any verified receipt attachments.
   *
   * KERIpy correspondence:
   * - mirrors `Kevery.processReceipt()`
   *
   * Receipt message model:
   * - `serder` is the `rct` message, not the receipted event
   * - non-transferable couples arrive as hydrated `cigars`
   * - witness indexed signatures arrive as `wigers`
   * - transferable receipt endorsements arrive as grouped `tsgs`
   *
   * Verification rule:
   * - every receipt signature verifies against the receipted event bytes, not
   *   the `rct` message body
   *
   * Storage rule:
   * - only receipts for the latest accepted event at `(pre, sn)` are stored
   * - if the receipted event is missing, escrow by receipt family
   * - if the receiptor establishment event is missing for a transferable
   *   receipt group, escrow that group in `vres.`
   *
   * Pass outline:
   * - decide whether the receipted event is accepted, missing, or stale
   * - verify/store detached non-transferable and witness receipt material
   * - verify each transferable receipt group in order
   * - keep walking grouped receipts until one must escrow or drop
   */
  processReceipt(envelope: ReceiptEnvelope): void {
    const serder = envelope.serder;
    const pre = serder.pre;
    // Decided before any escrow: a remote receipt's sn and prefix are read through the guarded readers.
    const sn = readSequenceNumber(serder);
    const said = serder.said;
    const local = envelope.local ?? this.local;
    if (!pre || !readPrefixer(pre) || sn === null || !said) {
      logInvalid(serder, "Receipt message is missing a valid receipted pre, hex sn, or said.");
      return;
    }

    const receiptEvent = this.decideReceiptEvent(pre, sn, said);
    switch (receiptEvent.kind) {
      case "drop":
        return;
      case "escrow":
        this.escrowMissingReceiptedEvent(envelope, said);
        this.sendEscrowed("receipt", said);
        return;
      case "accept":
        break;
    }

    this.storeVerifiedDetachedReceiptMaterial(
      receiptEvent.event,
      envelope,
      local,
    );
    for (const tsg of envelope.tsgs) {
      const decision = this.processVerifiedTransferableReceiptGroup(
        receiptEvent.event,
        tsg,
        local,
      );
      switch (decision.kind) {
        case "accept":
        case "ignore":
          continue;
        case "escrow":
          this.escrowTReceipts(
            serder,
            tsg.prefixer,
            tsg.seqner,
            tsg.diger,
            tsg.sigers,
          );
          this.sendEscrowed("receipt", said);
          return;
        case "drop":
          return;
      }
    }
  }

  /**
   * Process replay-attached non-transferable receipt couples for one KEL event.
   *
   * KERIpy correspondence:
   * - mirrors `Kevery.processAttachedReceiptCouples()`
   *
   * Unlike live `rct` processing:
   * - `serder` is the receipted event itself, not a receipt message
   * - replay target lookup may use `firner`/`fels.` instead of `kels.`
   * - missing replay target escrows into `ures.` because attached couples do
   *   not distinguish witness-vs-non-witness receipt semantics until the event
   *   witness state is known
   */
  processAttachedReceiptCouples(args: {
    serder: SerderKERI;
    cigars: readonly Cigar[];
    firner?: NumberPrimitive;
    local?: boolean;
  }): void {
    if (args.cigars.length === 0) {
      return;
    }

    const pre = args.serder.pre;
    const said = args.serder.said;
    if (!pre || !said) {
      return;
    }

    const target = this.resolveReplayReceiptedEvent(args.serder, args.firner);
    switch (target.kind) {
      case "drop":
        return;
      case "escrow":
        this.escrowUReceipt(args.serder, args.cigars, said);
        this.sendEscrowed("receipt", said);
        return;
      case "accept":
        this.storeVerifiedDetachedReceiptMaterial(
          target.event,
          {
            serder: args.serder,
            cigars: [...args.cigars],
            wigers: [],
            tsgs: [],
            local: args.local ?? this.local,
          },
          args.local ?? this.local,
        );
        return;
    }
  }

  /**
   * Verify grouped replay receipts against the accepted KEL event, not an rct body.
   * Each signature is an independent receipt; the receiptor's controller threshold
   * does not apply. Missing state escrows the group; invalid evidence stops this pass,
   * matching KERIpy `processAttachedReceiptSigGroups`.
   */
  processAttachedReceiptGroups(args: {
    serder: SerderKERI;
    tsgs: readonly TransIdxSigGroup[];
    firner?: NumberPrimitive;
    local?: boolean;
  }): void {
    if (args.tsgs.length === 0) return;
    const target = this.resolveReplayReceiptedEvent(args.serder, args.firner);
    if (target.kind === "drop") return;
    for (const group of args.tsgs) {
      const decision = target.kind === "escrow"
        ? escrowReceipt("missingReceiptedEvent")
        : this.processVerifiedTransferableReceiptGroup(
          target.event,
          group,
          args.local ?? this.local,
          "drop",
        );
      if (decision.kind === "escrow") {
        this.escrowTReceipts(args.serder, group.prefixer, group.seqner, group.diger, group.sigers);
        this.sendEscrowed("receipt", args.serder.said!);
        return;
      }
      if (decision.kind === "drop") return;
    }
  }

  /**
   * Process legacy replay-attached transferable receipt quadruples for one KEL event.
   *
   * KERIpy correspondence:
   * - mirrors `Kevery.processAttachedReceiptQuadruples()`
   *
   * Wire rule:
   * - legacy `trqs` remain readable; canonical replay emits grouped `tsgs`
   * - successful replay promotes verified material into `vrcs.`
   * - missing prerequisites escrow into `vres.` using the same quintuple shape
   *   used by live transferable receipt replay
   */
  processAttachedReceiptQuadruples(args: {
    serder: SerderKERI;
    trqs: readonly TransReceiptQuadruple[];
    firner?: NumberPrimitive;
    local?: boolean;
  }): void {
    if (args.trqs.length === 0) {
      return;
    }

    const pre = args.serder.pre;
    const said = args.serder.said;
    if (!pre || !said) {
      return;
    }

    const local = args.local ?? this.local;
    const target = this.resolveReplayReceiptedEvent(args.serder, args.firner);
    switch (target.kind) {
      case "drop":
        return;
      case "escrow":
        for (const trq of args.trqs) {
          this.escrowTRQuadruple(
            args.serder,
            trq.prefixer,
            trq.seqner,
            trq.diger,
            trq.siger,
          );
        }
        this.sendEscrowed("receipt", said);
        return;
      case "accept":
        for (const trq of args.trqs) {
          const decision = this.processVerifiedTransferableReceiptQuadruple(
            target.event,
            trq.prefixer,
            trq.seqner,
            trq.diger,
            trq.siger,
            local,
            { invalidSignature: "drop" },
          );
          if (decision.kind === "escrow") {
            this.escrowTRQuadruple(
              args.serder,
              trq.prefixer,
              trq.seqner,
              trq.diger,
              trq.siger,
            );
            this.sendEscrowed("receipt", said);
          }
        }
    }
  }

  /**
   * Decide whether live receipt processing has an accepted receipted event,
   * needs escrow, or should be dropped.
   *
   * KERIpy correspondence:
   * - stale receipts become `ValidationError`
   * - missing receipted events become `UnverifiedReceiptError`
   * - `keri-ts` models those as explicit drop/escrow decisions instead
   */
  private decideReceiptEvent(
    pre: string,
    sn: number,
    said: string,
  ): ReceiptEventDecision {
    const acceptedSaid = this.db.kels.getLast(pre, sn);
    if (acceptedSaid && acceptedSaid !== said) {
      return dropReceipt("staleReceipt");
    }
    if (!acceptedSaid) {
      return escrowReceipt("missingReceiptedEvent");
    }
    const serder = this.db.getEvtSerder(pre, said);
    if (!serder) {
      return dropReceipt("staleReceipt");
    }
    const wits = this.db.acceptedEventWitnesses(serder);
    return wits
      ? { kind: "accept", event: { pre, said, serder, wits } }
      : escrowReceipt("missingReceiptedEvent");
  }

  /**
   * Resolve the accepted replay target for one cloned event carrying receipts.
   *
   * KERIpy correspondence:
   * - mirrors the `firner`/`fels` fallback inside
   *   `processAttachedReceiptCouples()` and
   *   `processAttachedReceiptQuadruples()`
   *
   * Replay rule:
   * - when `firner` is present, replay lookup follows first-seen ordinal in
   *   `fels.`
   * - otherwise it falls back to the current latest accepted event at `(pre, sn)`
   */
  private resolveReplayReceiptedEvent(
    serder: SerderKERI,
    firner?: NumberPrimitive,
  ): ReceiptEventDecision {
    const pre = serder.pre;
    const sn = serder.sn;
    const said = serder.said;
    if (!pre || sn === null || !said) {
      return dropReceipt("staleReceipt");
    }

    const replaySaid = firner
      ? this.db.getFel(pre, Number(firner.num))
      : this.db.kels.getLast(pre, sn);
    if (!replaySaid) {
      return escrowReceipt("missingReceiptedEvent");
    }
    if (!serder.compare(replaySaid)) {
      return dropReceipt("mismatchedReplayEvent");
    }

    const replaySerder = this.db.getEvtSerder(pre, replaySaid);
    if (!replaySerder) {
      return dropReceipt("staleReceipt");
    }
    const wits = this.db.acceptedEventWitnesses(replaySerder);
    return wits
      ? {
        kind: "accept",
        event: { pre, said: replaySaid, serder: replaySerder, wits },
      }
      : escrowReceipt("missingReceiptedEvent");
  }

  /**
   * Escrow live receipt material when the receipted event is still missing.
   *
   * KERIpy correspondence:
   * - mirrors the family-specific escrow writes that precede
   *   `UnverifiedReceiptError` in `processReceipt()`
   *
   * Why this split exists:
   * - detached non-transferable receipts, witness receipts, and transferable
   *   groups all need different durable escrow shapes
   * - without the receipted event there is no authoritative event digest key to
   *   promote the receipt material into its final store
   */
  private escrowMissingReceiptedEvent(
    envelope: ReceiptEnvelope,
    said: string,
  ): void {
    const serder = envelope.serder;
    if (envelope.cigars.length > 0) {
      this.escrowUReceipt(serder, envelope.cigars, said);
    }
    if (envelope.tsgs.length > 0) {
      this.escrowTRGroups(serder, envelope.tsgs);
    }
    if (envelope.wigers.length > 0) {
      this.escrowUWReceipt(serder, envelope.wigers, said);
    }
  }

  /**
   * Decide how one event should be treated without mutating durable state.
   *
   * Responsibilities:
   * - first-seen versus existing-prefix routing
   * - duplicate versus likely-duplicitous differentiation
   * - out-of-order detection
   * - delegation to `Kever` for state-machine validation
   */
  decideEvent(envelope: KeverEventEnvelope): KeverDecision {
    const { serder } = envelope;
    const pre = serder.pre;
    const ilk = serder.ilk;
    const said = serder.said;
    // Every remote field value is decided here, before any escrow or store write: escrow replay re-enters through
    // this method, so a row stored with a malformed value is rejected and removed instead of failing every pass.
    const sn = readSequenceNumber(serder);

    if (!pre || !ilk || !said || sn === null) {
      return {
        kind: "reject",
        code: !pre ? "invalidPre" : !ilk ? "invalidIlk" : "invalidSn",
        message: `KEL event must include pre, ilk, said, and a hex sn of at most ${Number.MAX_SAFE_INTEGER}.`,
      };
    }

    if (!readPrefixer(pre)) {
      return { kind: "reject", code: "invalidPre", message: `Invalid pre=${pre} for event ${said}.` };
    }
    const defect = kelEventFieldDefect(serder);
    if (defect) {
      return { kind: "reject", code: "malformedField", message: `Malformed ${defect} in event ${said} for ${pre}.` };
    }

    const local = envelope.local ?? this.local;
    const init = this.makeKeverEventInit(envelope, local);

    // Remote accepted states are loaded lazily after reopen. KERIpy's dbdict
    // performs this read-through on membership lookup; a plain Map does not.
    const kever = this.db.getKever(pre);
    if (!kever) {
      if (ilk !== Ilks.icp && ilk !== Ilks.dip) {
        return this.makeEscrowDecision(
          "ooo",
          init,
          `Out-of-order event ilk=${ilk} for unknown prefix ${pre}.`,
        );
      }
      return Kever.evaluateInception(init);
    }

    if (ilk === Ilks.icp || ilk === Ilks.dip) {
      if (sn !== 0) {
        return {
          kind: "reject",
          code: "invalidSn",
          message: `Duplicate inception event ${said} for ${pre} must keep sn=0.`,
        };
      }
      // Rotation changes the current head, not the accepted inception at sn=0.
      const inceptionSaid = this.db.kels.getLast(pre, 0);
      if (inceptionSaid === said) {
        return this.buildDuplicateDecision(kever, init);
      }
      return this.makeEscrowDecision(
        "duplicitous",
        init,
        `Likely duplicitous inception for ${pre}; existing SAID=${inceptionSaid}, got ${said}.`,
      );
    }

    const duplicateSaid = this.db.kels.getLast(pre, sn);
    // A duplicate accepted event may still carry late source-seal or receipt
    // attachments. Preserve those through the duplicate path instead of
    // rejecting the whole replay as already-seen.
    if (duplicateSaid && duplicateSaid === said && sn <= kever.sn) {
      return this.buildDuplicateDecision(kever, init);
    }

    if (sn > kever.sn + 1) {
      return this.makeEscrowDecision(
        "ooo",
        init,
        `Out-of-order event sn=${sn} for ${pre}; expected <= ${kever.sn + 1}.`,
      );
    }

    return kever.evaluateUpdate(init);
  }

  /** Describe finalized log coordinates and accepted state without executable effects. */
  private eventMetadata(decision: KeverDecision): EventMetadata {
    if (decision.kind === "reject") return {};
    if (decision.kind === "accept") {
      const kever = this.kevers.get(decision.transition.pre);
      const target = !kever || decision.transition.mode === "create"
        ? Kever.fromTransition(decision.transition, { db: this.db })
        : kever;
      const firstSeen = this.db.prepareKelEventLog(decision.transition.log, this.now());
      const transition = this.applyFirstSeenState(decision.transition, firstSeen.fn, firstSeen.dater.dts);
      const group = !!this.db.getHab(transition.pre)?.mid;
      return {
        log: { event: transition.log, firstSeen, delegated: target.delegated },
        accepted: { target, transition, group },
      };
    }
    const kever = decision.kind === "duplicate" ? this.kevers.get(decision.log?.serder.pre ?? "") : undefined;
    const log = decision.kind === "duplicate" && decision.log && kever
      ? {
        event: decision.log,
        firstSeen: this.db.prepareKelEventLog(decision.log, this.now()),
        delegated: kever.delegated,
      }
      : undefined;
    return { log };
  }

  /** Persist the decision and its concrete log metadata before publication. */
  private writeEventDecision(decision: KeverDecision, metadata: EventMetadata): void {
    this.writeSourceSealRepairs(decision);
    if (metadata.log) {
      const { event, firstSeen, delegated } = metadata.log;
      this.db.writeKelEventLog(event, firstSeen, delegated);
    }
    if (metadata.accepted) {
      const { transition } = metadata.accepted;
      this.db.pinState(transition.pre, transition.state);
      this.db.udes.rem(dgKey(transition.pre, transition.said));
      this.repairAnchoredDelegationSourceSeals(transition.log.serder);
    } else if (decision.kind === "escrow") this.persistEscrowInstruction(decision.instruction);
  }

  /**
   * Tell the workers what a settled decision changed.
   *
   * - a late attachment changed an accepted event
   * - an event arrived into an escrow, or a retry moved it to another one; a row that is still waiting where it was
   *   says nothing, or the escrow worker would wake itself
   * - first acceptance is sent by `publishEventState`
   */
  private sendEventFacts(decision: KeverDecision | null, escrow: EventEscrowEntry | undefined): void {
    if (!decision) return;
    if (decision.kind === "duplicate" && decision.duplicate === "lateAttachments" && decision.log) {
      const { serder } = decision.log;
      this.db.facts.send({ kind: "kel", pre: serder.pre!, said: serder.said! });
      return;
    }
    if (decision.kind !== "escrow" || decision.reason === escrow?.kind) return;
    this.sendEscrowed(decision.reason, decision.instruction.said);
  }

  /** Say that something was stored in the KEL escrow family `family`. */
  private sendEscrowed(family: string, id: string): void {
    this.db.facts.send({ kind: "escrowed", family, id });
  }

  /** Publish accepted cache state; requests are sent by the processing owner. */
  private publishEventState(accepted: AcceptedEvent | undefined): void {
    if (!accepted) return;
    const { target, transition, group } = accepted;
    target.applyTransition(transition);
    this.kevers.set(transition.pre, target);
    if (group) {
      this.db.prefixes.add(transition.pre);
      this.db.groups.add(transition.pre);
    }
    this.db.facts.send({ kind: "kel", pre: transition.pre, said: transition.said });
  }

  /**
   * Store the authorizing source seal of an accepted event and, when it is new, say so: the KEL publisher holds a
   * delegated event until its seal is stored.
   */
  private pinAcceptedSourceSeal(pre: string, said: string, seal: SourceSealCouple): void {
    const key = dgKey(pre, said);
    const stored = this.db.aess.get(key);
    this.db.aess.pin(key, seal);
    if (stored?.[1].qb64 !== seal[1].qb64) this.db.facts.send({ kind: "anchored", pre, said });
  }

  /** Apply concrete delegation-hint discoveries only under the processing owner's write phase. */
  private writeSourceSealRepairs(decision: KeverDecision): void {
    for (const { pre, said, sourceSeal } of decision.sourceSealRepairs ?? []) {
      const key = dgKey(pre, said);
      if (sourceSeal) this.pinAcceptedSourceSeal(pre, said, [sourceSeal.s, sourceSeal.d]);
      else this.db.aess.rem(key);
    }
  }

  /**
   * Send what a settled decision asks somebody to do, and log what KERIpy only notices.
   *
   * One accepted event makes at most one request, whatever it owes. A duplicate owes nothing: its receipt was sent when
   * it was accepted.
   */
  private sendEventRequests(decision: KeverDecision, metadata: EventMetadata | undefined): void {
    this.logEventNotices(decision, metadata);
    if (decision.kind === "escrow") askAll(this.requests, decision.queries ?? []);
    const { accepted } = metadata ?? {};
    const owed = accepted ? this.acknowledgment(accepted) : null;
    if (owed) this.requests.append(owed);
  }

  /** Log a clone replayed in another order than its first-seen ordinal claims, and signatures that were not counted. */
  private logEventNotices(decision: KeverDecision, metadata: EventMetadata | undefined): void {
    for (const index of decision.remoteMembered ?? []) {
      consoleLogger.warn("A remote sender used the signature of a local group member; it was not counted", {
        said: decisionSaid(decision),
        index,
      });
    }
    if (!metadata?.log) return;
    const { event: { serder, frc }, firstSeen } = metadata.log;
    if (firstSeen.fn === null || !frc || firstSeen.fn === Number(frc.f.num)) return;
    consoleLogger.info("An event was first seen at another ordinal than its sender's", {
      said: serder.said,
      fn: firstSeen.fn,
      claimed: Number(frc.f.num),
    });
  }

  /** Reprocess one pass of out-of-order escrowed events. */
  processEscrowOutOfOrders(): void {
    this.processOrdinalEscrow("ooo");
  }

  /**
   * Reprocess one pass of unverified witness receipt escrows.
   *
   * Pass outline:
   * - walk `uwes.` rows keyed by receipted `(pre, sn)`
   * - rebuild detached witness signatures from escrow material
   * - validate expiry and partial-witness state
   * - accept/drop/remove or keep for a later pass
   */
  processEscrowUnverWitness(): void {
    const entries = [...this.db.uwes.getTopItemIter()] as Array<
      [string[], number, string[]]
    >;

    for (const [keys, sn, couple] of entries) {
      const pre = keys[0];
      const said = couple[0];
      const wigerQb64 = couple[1];
      if (!pre || !said || !wigerQb64) {
        continue;
      }

      const decision = this.reprocessEscrowedWitnessReceipt(
        pre,
        sn,
        said,
        new Siger({ qb64: wigerQb64 }),
      );
      switch (decision.kind) {
        case "accept":
        case "drop":
          if (this.db.uwes.remOn([pre], sn, couple)) {
            logEscrowDecision(`Kevery UWE pre=${pre} sn=${sn} said=${said}`, decision);
          }
          break;
        case "keep":
          break;
      }
    }
  }

  /**
   * Reprocess one pass of unverified non-transferable receipt escrows.
   *
   * Pass outline:
   * - walk `ures.` rows keyed by receipted `(pre, sn)`
   * - rehydrate the durable `(Prefixer, Cigar)` shape back into runtime
   *   verifier-carrying cigars
   * - first try partial-witness promotion, then fall back to accepted-event
   *   receipt handling
   * - accept/drop/remove or keep for a later pass
   */
  processEscrowUnverNonTrans(): void {
    const entries = [...this.db.ures.getTopItemIter()];
    for (const [keys, triple] of entries) {
      const pre = keys[0];
      const snh = keys[1];
      if (!pre || !snh) {
        continue;
      }
      const sn = parseInt(snh, 16);
      const [diger, prefixer, cigar] = triple;
      const hydrated = new Cigar(cigar, new Verfer({ qb64: prefixer.qb64 }));
      const decision = this.reprocessEscrowedNonTransReceipt(
        pre,
        sn,
        diger,
        hydrated,
      );
      switch (decision.kind) {
        case "accept":
        case "drop":
          if (this.db.ures.rem([pre, snh], triple)) {
            logEscrowDecision(`Kevery URE pre=${pre} sn=${sn} said=${diger.qb64}`, decision);
          }
          break;
        case "keep":
          break;
      }
    }
  }

  /**
   * Reprocess one pass of unverified transferable receipt escrows.
   *
   * Why this escrow exists:
   * - without the receipted event or the receiptor establishment event there is
   *   no authoritative target for the verified receipt quadruple
   *
   * Pass outline:
   * - walk `vres.` quintuples keyed by receipted `(pre, sn)`
   * - validate expiry and the accepted receipted event
   * - validate the receiptor seal and establishment key state
   * - accept/drop/remove or keep for a later pass
   */
  processEscrowUnverTrans(): void {
    const entries = [...this.db.vres.getTopItemIter()];
    for (const [keys, quintuple] of entries) {
      const pre = keys[0];
      const snh = keys[1];
      if (!pre || !snh) {
        continue;
      }
      const sn = parseInt(snh, 16);
      const decision = this.reprocessEscrowedTransferableReceipt(
        pre,
        sn,
        quintuple,
      );
      switch (decision.kind) {
        case "accept":
        case "drop":
          if (this.db.vres.rem([pre, snh], quintuple)) {
            logEscrowDecision(`Kevery VRE pre=${pre} sn=${sn} said=${quintuple[0].qb64}`, decision);
          }
          break;
        case "keep":
          break;
      }
    }
  }

  /** Reprocess one pass of partially delegated events. */
  processEscrowPartialDels(): void {
    this.processOrdinalEscrow("partialDels");
  }

  /** Reprocess one pass of partially witnessed events. */
  processEscrowPartialWigs(): void {
    this.processOrdinalEscrow("partialWigs");
  }

  /** Reprocess one pass of partially signed events. */
  processEscrowPartialSigs(): void {
    this.processOrdinalEscrow("partialSigs");
  }

  /** Reprocess one pass of likely duplicitous events. */
  processEscrowDuplicitous(): void {
    this.processOrdinalEscrow("duplicitous");
  }

  /**
   * Reprocess one pass of locally delegable pending events, then drop the ones whose approval time is over.
   *
   * An approval that is stored by the due time is accepted. KERIpy judges expiry before it looks for the approval.
   *
   * @param nowMs The time expiries are judged against.
   */
  processEscrowDelegables(nowMs: number = this.now()): void {
    this.passNow = nowMs;
    try {
      this.acceptApprovedDelegables();
      this.expireDelegables();
    } finally {
      this.passNow = null;
    }
  }

  /** Accept each delegable event whose approval is stored, and judge no expiry. */
  acceptApprovedDelegables(): void {
    this.processSetEscrow("delegables");
  }

  /**
   * Reprocess query-not-found escrows through the same query path.
   *
   * Pass outline:
   * - walk requester-oriented `qnfs.` rows
   * - reload the escrowed query body and endorsements
   * - replay the query through the same live decision logic
   * - clear escrow material on `accept` and `drop`, keep it on `keep`
   */
  processQueryNotFound(): void {
    const entries = [...this.db.qnfs.getTopItemIter()];
    for (const [keys, escrowedSaid] of entries) {
      const requester = keys[0];
      const qsaid = keys[1];
      if (!requester || !qsaid) {
        continue;
      }
      const decision = this.reprocessEscrowedQuery(
        requester,
        qsaid,
      );
      switch (decision.kind) {
        case "accept":
        case "drop": {
          const removed = this.db.qnfs.rem([requester, qsaid], escrowedSaid);
          this.clearEscrowedQueryMaterial(requester, qsaid);
          if (removed) logEscrowDecision(`Kevery QNF requester=${requester} said=${qsaid}`, decision);
          break;
        }
        case "keep":
          break;
      }
    }
  }

  /** Reprocess one pass of misfit events. */
  processEscrowMisfits(): void {
    this.processSetEscrow("misfit");
  }

  /**
   * Run one full bootstrap KEL escrow sweep.
   *
   * The call ordering mirrors KERIpy's general escrow sweep. Delegable events
   * are promoted only by explicit approval handling via processEscrowDelegables;
   * this sweep only drops the ones whose approval time is over.
   *
   * @param nowMs The time expiries are judged against.
   * @returns The earliest expiry among the rows it kept, or null. Receipts, queries and delegation requests expire;
   *   the other event escrows do not.
   */
  processEscrows(nowMs: number = this.now()): number | null {
    this.passNow = nowMs;
    this.nextExpiry = null;
    try {
      this.advanceEscrows();
    } finally {
      this.passNow = null;
    }
    return this.nextExpiry;
  }

  /** One ordered pass over every KEL escrow family. */
  private advanceEscrows(): void {
    this.processEscrowOutOfOrders();
    this.processEscrowUnverWitness();
    this.processEscrowUnverNonTrans();
    this.processEscrowUnverTrans();
    this.processEscrowPartialDels();
    this.processEscrowPartialWigs();
    this.processEscrowPartialSigs();
    this.processEscrowDuplicitous();
    this.processEscrowMisfits();
    this.expireDelegables();
    this.processQueryNotFound();
  }

  /**
   * Process one `/ksn/{aid}` reply and persist the accepted key-state notice.
   *
   * Why `Kevery` owns this route:
   * - trust-source policy depends on KEL state and configured watchers
   * - accepted replies must stay consistent with the accepted event log at `sn`
   * - successful validation/persistence emits `keyStateSaved`, supplying the
   *   remote notice target for query workflows; ordinary KEL acceptance does not
   *   imply receipt of such a notice
   */
  processReplyKeyStateNotice(args: {
    serder: SerderKERI;
    diger: Diger;
    route: string;
    aid: string;
    cigars?: Cigar[];
    tsgs?: TransIdxSigGroup[];
  }): ReplyProcessDecision {
    if (!this.rvy) {
      throw new ValidationError(
        "Kevery is not configured with a reply verifier.",
      );
    }
    if (!args.route.startsWith("/ksn")) {
      throw new ValidationError(
        `Unsupported route=${args.route} in ${Ilks.rpy} reply.`,
      );
    }

    const ksn = KeyStateRecord.fromDict(args.serder.ked?.a);
    // Decide the notice's field values before decideReply can escrow it.
    const pre = readPrefixer(ksn.i)?.qb64 ?? null;
    const sn = typeof ksn.s === "string" ? readOrdinal(ksn.s) : null;
    const saider = readDiger(ksn.d);
    const dater = readDater(ksn.dt);
    if (!pre || sn === null || !saider || !dater) {
      throw new ValidationError("Malformed key state notice reply body.");
    }
    const said = saider.qb64;

    if (!this.lax) {
      const watchers = this.configuredWatchers();
      const backers = Array.isArray(ksn.b) ? ksn.b : [];
      // In non-lax mode, only the controller, a reported KSN backer, or a
      // locally configured watcher may advance saved key state.
      const trusted = args.aid === pre
        || backers.includes(args.aid)
        || watchers.has(args.aid);
      if (!trusted) {
        throw new ValidationError(
          `Untrusted key state source ${args.aid} for ${pre}.`,
        );
      }
    }

    const existing = this.kevers.get(pre);
    if (existing && sn < existing.sn) {
      throw new ValidationError(
        `Skipped stale key state at sn=${sn} for ${pre}.`,
      );
    }

    const keys: [string, string] = [pre, args.aid];
    let osaider = this.db.knas.get(keys);
    if (osaider?.qb64 === args.diger.qb64) {
      osaider = null;
    }
    const reply = this.rvy.decideReply({
      serder: args.serder,
      saider: args.diger,
      route: args.route,
      aid: args.aid,
      osaider,
      cigars: args.cigars,
      tsgs: args.tsgs,
    });

    if (reply.kind === "unverified") {
      this.rvy.writeReply(reply);
      this.rvy.ask(args.diger.qb64, reply.queries);
      return unverifiedReplyDecision(
        `Unverified key state notice reply ${args.serder.said ?? "<unknown>"}.`,
      );
    }

    const ldig = this.db.kels.getLast(pre, sn);
    if (ldig && ldig !== said) {
      throw new ValidationError(
        `Mismatch key state at sn=${sn} with accepted event log for ${pre}.`,
      );
    }
    this.rvy.writeReply(reply);
    this.updateKeyState(args.aid, ksn, saider, dater);
    askAll(this.rvy.requests, reply.queries);
    // Sent for every accepted notice, even one that repeats what is stored: a key-state query waits for the notice.
    this.db.facts.send({ kind: "keyStateNotice", pre, aid: args.aid, sn, said, stamp: args.serder.stamp! });
    return acceptReplyDecision();
  }

  /**
   * Process one `/watcher/{aid}/add` or `/watcher/{aid}/cut` reply.
   *
   * Why `Kevery` owns this route:
   * - the reply meaning is watcher-observed identifier state, not generic reply
   *   verification
   * - accepted replies update watcher-specific stores and may enqueue OOBIs
   *
   * Side effects:
   * - accepted reply SAIDs persist in `wwas.`
   * - watched-identifier projections persist in `obvs.`
   * - optional watcher-advertised OOBIs are queued into `oobis.`
   */
  processReplyAddWatched(args: {
    serder: SerderKERI;
    diger: Diger;
    route: string;
    aid: string;
    action?: string;
    cigars?: Cigar[];
    tsgs?: TransIdxSigGroup[];
  }): ReplyProcessDecision {
    if (!this.rvy) {
      throw new ValidationError(
        "Kevery is not configured with a reply verifier.",
      );
    }
    if (!args.route.startsWith("/watcher")) {
      throw new ValidationError(
        `Unsupported route=${args.route} in ${Ilks.rpy} reply.`,
      );
    }

    const enabled = args.action === "add"
      ? true
      : args.action === "cut"
      ? false
      : null;
    if (enabled === null) {
      throw new ValidationError(
        `Unsupported route=${args.route} in ${Ilks.rpy} reply.`,
      );
    }

    const data = args.serder.ked?.a as Record<string, unknown> | undefined;
    const cid = readPrefixer(data?.cid)?.qb64 ?? null;
    const oid = readPrefixer(data?.oid)?.qb64 ?? null;
    const oobi = typeof data?.oobi === "string" ? data.oobi : null;
    if (!cid || !oid) {
      throw new ValidationError(
        "Missing or malformed one of cid/oid in /watcher reply.",
      );
    }

    const keys: [string, string, string] = [cid, args.aid, oid];
    let osaider = this.db.wwas.get(keys);
    if (osaider?.qb64 === args.diger.qb64) {
      osaider = null;
    }
    const decision = this.rvy.acceptReply({
      serder: args.serder,
      saider: args.diger,
      // BADA state is keyed on the semantic base route, not the specific add/cut
      // action path, so newer watcher replies supersede earlier ones on the
      // same watcher/controller/observed tuple.
      route: `/watcher/${args.aid}`,
      aid: cid,
      osaider,
      cigars: args.cigars,
      tsgs: args.tsgs,
    });
    if (decision.kind === "unverified") {
      return unverifiedReplyDecision(
        `Unverified watcher reply ${args.serder.said ?? "<unknown>"}.`,
      );
    }

    if (oobi) {
      this.db.oobis.pin(oobi, {
        date: makeNowIso8601(),
        state: "queued",
      });
    }
    this.updateWatched(keys, args.diger, enabled);
    if (oobi) this.db.facts.send({ kind: "oobi", url: oobi, table: "oobis" });
    return acceptReplyDecision();
  }

  /**
   * What this host owes the controller of an event it just accepted, or null.
   *
   * - a receipt, unless the event is a local identifier's or a group's this host is in
   * - a witness receipt, when the event arrived as local input and lists a local habitat as witness
   */
  private acknowledgment({ transition, group }: AcceptedEvent): AcknowledgeRequest | null {
    const { pre, state, log: { serder, local } } = transition;
    const isOurs = group || this.prefixes.has(pre);
    const witness = local ? (state.b ?? []).find((wit) => this.db.getHab(wit) !== null) ?? null : null;
    if (isOurs && !local) {
      consoleLogger.info("An event of a local identifier came from elsewhere", { pre, said: serder.said });
    }
    if (isOurs && witness === null) return null;
    return { kind: "acknowledge", serder, receipt: !isOurs, witness };
  }

  /** Repair replay source seals, then send the answer of an accepted query. */
  private sendAnswer(serder: SerderKERI, { answer }: QueryAccept): void {
    if (serder.route === "logs") {
      const query = serder.ked?.q as Record<string, unknown> | undefined;
      const kever = typeof query?.i === "string" ? this.db.getKever(query.i) : undefined;
      if (kever) this.repairReplaySourceSeal(kever);
    }
    if (answer) this.requests.append(answer);
  }

  /**
   * Persist one missing-state query so later runtime turns can retry it.
   *
   * Storage contract:
   * - `evts.`, `dtss.`, `sigs.`, and `rcts.` reuse the KERIpy-style
   *   requester/query `dgKey(requester, said)` contract
   * - `qnfs.` tracks retry state by requester + query SAID, matching KERIpy's
   *   requester-oriented query escrow model rather than collapsing retries
   *   into the event-digest key families
   *
   * A repeat of a query that already waits shares its stored row, and so its one answer.
   */
  private escrowQueryNotFoundEvent(envelope: QueryEnvelope): void {
    const said = envelope.serder.said;
    const requester = queryRequester(envelope);
    if (!said) {
      throw new ValidationError("Cannot escrow a query without SAID.");
    }
    if (!requester) {
      throw new ValidationError(
        "Cannot escrow a query without requester signature material.",
      );
    }

    const dgkey = dgKey(requester, said);
    this.db.evts.pin(dgkey, envelope.serder);
    // KERIpy timestamps QNF escrows with local insertion time, not the
    // message's embedded `q.dt`, so timeout behavior reflects how long this
    // node has held the retry rather than sender-supplied clock data. A
    // repeated arrival keeps the first time, so asking again cannot postpone
    // the expiry.
    this.stampEscrow(requester, said);

    const sigers = envelope.sigers ?? [];
    if (sigers.length > 0) {
      this.db.sigs.pin(dgkey, sigers);
    }

    const cigars = envelope.cigars ?? [];
    if (cigars.length > 0) {
      const couples: Array<[Prefixer, Cigar]> = cigars.flatMap(
        (cigar) => {
          const verfer = cigar.verfer;
          // KERIpy stores `rcts.` as durable `(Prefixer, Cigar)` couples rather
          // than hydrated `(Verfer, Cigar)` runtime objects. `keri-ts` mirrors
          // that store contract here, then rehydrates verifier context when the
          // escrowed query is replayed back into runtime `Cigar.verfer` form.
          return verfer ? [[new Prefixer({ qb64: verfer.qb64 }), cigar]] : [];
        },
      );
      if (couples.length > 0) {
        this.db.rcts.pin(dgkey, couples);
      }
    }

    // `qnfs.` intentionally keeps KERIpy's requester-oriented retry key shape.
    this.db.qnfs.add([requester, said], said);
  }

  /** Remove persisted query escrow artifacts once continuation is resolved or dropped. */
  private clearEscrowedQueryMaterial(requester: string, said: string): void {
    const dgkey = dgKey(requester, said);
    this.db.sigs.rem(dgkey);
    this.db.rcts.rem(dgkey);
    this.db.evts.rem(dgkey);
    this.db.dtss.rem(dgkey);
  }

  /**
   * Retry one missing-state query from `qnfs.` through the normal query path.
   *
   * Typed replay decisions make the KERIpy control flow explicit:
   * - live query `escrow` becomes replay `keep`
   * - live query `drop` becomes replay `drop`
   * - live query `accept` becomes replay `accept`
   *
   * Escrow artifacts used here:
   * - `evts.` stores the query serder
   * - `sigs.` and `rcts.` store requester endorsement material
   * - `dtss.` stores local escrow insertion time for timeout handling
   *
   * Steps:
   * - validate replay timeout state
   * - rebuild the escrowed query envelope from persisted artifacts
   * - run the same live query decision logic used for on-wire queries
   * - map the live result into `accept/keep/drop` for the escrow row
   */
  public reprocessEscrowedQuery(
    requester: string,
    qsaid: string,
  ): EscrowProcessDecision {
    const dgkey = dgKey(requester, qsaid);
    const expiry = this.escrowReplayExpiry(
      "QNF",
      requester,
      qsaid,
      Kevery.TimeoutQNF,
    );
    if (expiry) {
      return expiry;
    }

    const serder = this.db.evts.get(dgkey);
    if (!serder) {
      return dropEscrow("missingEscrowedEvent", `QNF Missing escrowed evt at dig = ${qsaid}`);
    }
    if (serder.ilk !== Ilks.qry) {
      return dropEscrow("malformedEscrowedQuery", `QNF Escrowed event at dig = ${qsaid} is not a query.`);
    }

    const sigers = this.db.sigs.get(dgkey);
    // The durable `rcts.` contract is KERIpy-style `(Prefixer, Cigar)`, but
    // runtime query processing in `keri-ts` expects hydrated cigars that carry
    // `.verfer` directly, so replay converts the stored prefix wrapper back
    // into verifier context here.
    const cigars = this.db.rcts.get(dgkey).map(([prefixer, cigar]) =>
      new Cigar(cigar, new Verfer({ qb64: prefixer.qb64 }))
    );
    if (sigers.length === 0 && cigars.length === 0) {
      return dropEscrow("missingEscrowedEndorsements", `QNF Missing escrowed evt sigs at dig = ${qsaid}`);
    }

    let source: Prefixer | undefined;
    if (sigers.length > 0) {
      try {
        source = new Prefixer({ qb64: requester });
      } catch (error) {
        return dropEscrow(
          "malformedEscrowedQuery",
          `QNF Failed to reconstruct requester=${requester} at dig=${qsaid}: ${
            error instanceof Error ? error.message : String(error)
          }`,
          error,
        );
      }
    }

    const decision = this.decideQuery({
      serder,
      source,
      sigers,
      cigars,
    });
    switch (decision.kind) {
      case "accept":
        this.sendAnswer(serder, decision);
        return acceptEscrow();
      case "escrow":
        return keepEscrow(
          "queryNotFound",
          `QNF Query still waiting on continuation state at dig=${qsaid}: ${decision.reason}`,
        );
      case "drop":
        return dropEscrow("malformedEscrowedQuery", `QNF Dropping escrowed query at dig=${qsaid}: ${decision.reason}.`);
    }
  }

  /**
   * Escrow one unverified witness receipt when the receipted event is missing.
   *
   * KERIpy correspondence:
   * - mirrors `Kevery.escrowUWReceipt()`
   *
   * Escrowed value:
   * - `(edig, wig)` where `edig` is the receipted event digest from the
   *   receipt body, not `serder.said`
   * - each `wig` is a witness indexed signature whose verifier cannot yet be
   *   assigned until the witness list of the receipted event is known
   *
   * Why key by `(pre, sn)`:
   * - receipt digests may not match the database digest algorithm exactly, so
   *   later replay must recover the receipted event by last event at sequence
   *   number, not by trusting the digest alone
   *
   * Promotion target:
   * - successful replay only promotes into `wigs.`
   * - witness verifier assignment is deferred until the receipted event's
   *   authoritative witness list is available
   */
  private escrowUWReceipt(
    serder: SerderKERI,
    wigers: readonly Siger[],
    said: string,
  ): void {
    const pre = serder.pre;
    const sn = serder.sn;
    if (!pre || sn === null) {
      return;
    }
    this.stampEscrow(pre, said);
    for (const wiger of wigers) {
      // Witness verifiers are assigned later from the resolved witness list of
      // the receipted event, so escrow stores the detached signature plus the
      // receipted event digest only.
      this.db.uwes.addOn([pre], sn, [said, wiger.qb64]);
    }
  }

  /**
   * Escrow one unverified non-transferable receipt when the receipted event is missing.
   *
   * KERIpy correspondence:
   * - mirrors `Kevery.escrowUReceipt()`
   *
   * Escrowed value:
   * - `(edig, rpre, cig)` where `edig` is the receipted event digest from the
   *   receipt body, `rpre` is the non-transferable receiptor prefix, and
   *   `cig` is the detached signature over the receipted event
   *
   * Why key by `(pre, sn)`:
   * - receipt digests may vary by digest algorithm, so unescrow must find the
   *   latest accepted event at the sequence number first and then compare digs
   *
   * Promotion target:
   * - replay may land in `wigs.` when the receiptor turns out to be a witness
   * - otherwise it lands in `rcts.` once the accepted receipted event exists
   */
  private escrowUReceipt(
    serder: SerderKERI,
    cigars: readonly Cigar[],
    said: string,
  ): void {
    const pre = serder.pre;
    const sn = serder.sn;
    if (!pre || sn === null) {
      return;
    }
    this.stampEscrow(pre, said);
    const snkey = snKey(pre, sn);
    for (const cigar of cigars) {
      const verfer = cigar.verfer;
      if (!verfer || verfer.transferable) {
        continue;
      }
      // `ures.` keeps the same durable KERIpy receipt-couple shape as `rcts.`,
      // so escrow stores the non-transferable receiptor as a `Prefixer` even
      // though the runtime cigar already carries a hydrated `Verfer`.
      this.db.ures.add(
        snkey,
        [new Diger({ qb64: said }), new Prefixer({ qb64: verfer.qb64 }), cigar],
      );
    }
  }

  /**
   * Escrow one set of transferable receipt groups when the receipted event is missing.
   *
   * KERIpy correspondence:
   * - mirrors `Kevery.escrowTRGroups()`
   *
   * Escrowed value:
   * - one quintuple per siger: `(edig, spre, ssnu, sdig, sig)`
   * - `edig` is the receipted event digest from the receipt body
   * - `spre`, `ssnu`, and `sdig` identify the receiptor establishment event
   * - `sig` is one indexed signature over the receipted event
   *
   * Design rule:
   * - live `rct` processing uses grouped `tsgs`
   * - escrow/storage flattens those groups into quintuple rows in `vres.`
   *   exactly the way KERIpy does
   *
   * Why flatten here:
   * - later replay can validate and promote each indexed signature
   *   independently even when multiple signatures share the same establishment
   *   seal
   */
  private escrowTRGroups(
    serder: SerderKERI,
    tsgs: readonly TransIdxSigGroup[],
  ): void {
    const pre = serder.pre;
    const sn = serder.sn;
    const said = serder.said;
    if (!pre || sn === null || !said) {
      return;
    }
    this.stampEscrow(pre, said);
    const snkey = snKey(pre, sn);
    for (const tsg of tsgs) {
      // Flatten each group into one escrow row per siger so later unescrow can
      // validate and promote each verified receipt independently.
      for (const siger of tsg.sigers) {
        this.db.vres.add(
          snkey,
          [
            new Diger({ qb64: said }),
            tsg.prefixer,
            normalizeSealOrdinal(tsg.seqner),
            tsg.diger,
            siger,
          ],
        );
      }
    }
  }

  /**
   * Escrow one transferable receipt group when the receiptor establishment event is missing.
   *
   * KERIpy correspondence:
   * - mirrors `Kevery.escrowTReceipts()`
   *
   * Distinction from `escrowTRGroups()`:
   * - `escrowTRGroups()` is used when the receipted event itself is missing
   * - `escrowTReceipts()` is used when the receipted event exists but the
   *   receiptor establishment event is not yet in the receiptor's KEL
   *
   * Same durable shape, different reason:
   * - both escrow families use the same quintuple row in `vres.`
   * - the distinction is semantic: whether the missing prerequisite is the
   *   receipted event or the receiptor seal/key state
   */
  private escrowTReceipts(
    serder: SerderKERI,
    prefixer: Prefixer,
    seqner: DispatchOrdinal,
    diger: Diger,
    sigers: readonly Siger[],
  ): void {
    const pre = serder.pre;
    const sn = serder.sn;
    const said = serder.said;
    if (!pre || sn === null || !said) {
      return;
    }
    this.stampEscrow(pre, said);
    const snkey = snKey(pre, sn);
    // The receipted event is known here, but the receiptor's establishment
    // event is not, so escrow still uses the same quintuple shape as grouped
    // transferable receipt escrows.
    for (const siger of sigers) {
      this.db.vres.add(
        snkey,
        [
          new Diger({ qb64: said }),
          prefixer,
          normalizeSealOrdinal(seqner),
          diger,
          siger,
        ],
      );
    }
  }

  /**
   * Escrow one replay-attached transferable receipt quadruple into `vres.`.
   *
   * KERIpy correspondence:
   * - mirrors `Kevery.escrowTRQuadruple()`
   *
   * Durable shape:
   * - replay-attached quadruples flatten into the same quintuple
   *   `(edig, spre, ssnu, sdig, sig)` used by live transferable receipt escrows
   */
  private escrowTRQuadruple(
    serder: SerderKERI,
    prefixer: Prefixer,
    seqner: DispatchOrdinal,
    diger: Diger,
    siger: Siger,
  ): void {
    const pre = serder.pre;
    const sn = serder.sn;
    const said = serder.said;
    if (!pre || sn === null || !said) {
      return;
    }
    this.stampEscrow(pre, said);
    this.db.vres.add(
      snKey(pre, sn),
      [
        new Diger({ qb64: said }),
        prefixer,
        normalizeSealOrdinal(seqner),
        diger,
        siger,
      ],
    );
  }

  /**
   * Store verified detached receipt attachments for one accepted receipted event.
   *
   * Responsibilities:
   * - verify detached non-transferable couples against the receipted event
   * - promote non-transferable witness receipts into indexed `wigs.`
   *
   * KERIpy correspondence:
   * - this is the `cigars` / `wigers` subset of `processReceipt()`
   * - grouped transferable receipts stay on their own decision path so
   *   terminal drop versus escrow remains explicit in `keri-ts`
   */
  private storeVerifiedDetachedReceiptMaterial(
    event: { pre: string; said: string; serder: SerderKERI; wits: string[] },
    envelope: ReceiptEnvelope,
    local: boolean,
  ): void {
    const dgkey = dgKey(event.pre, event.said);
    let witnessed = false;
    for (const cigar of envelope.cigars) {
      const verfer = cigar.verfer;
      if (!verfer || verfer.transferable) {
        continue;
      }
      // In non-promiscuous mode, skip own receipts on own events and on
      // nonlocal other events just as KERIpy does.
      if (this.ownReceiptConflict(event.pre, verfer.qb64, local)) {
        continue;
      }
      if (!verfer.verify(cigar.raw, event.serder.raw)) {
        continue;
      }
      const witnessIndex = event.wits.indexOf(verfer.qb64);
      if (witnessIndex >= 0) {
        // A detached non-transferable receipt from an event-authorized witness is
        // promoted to an indexed witness signature before storage.
        const added = this.db.wigs.add(
          dgkey,
          wigerFromCigar(cigar, witnessIndex, verfer),
        );
        if (added) witnessed = true;
        continue;
      }
      // Non-witness non-transferable receipts stay in `rcts.` as durable
      // `(Prefixer, Cigar)` couples even though runtime code carries
      // verifier-hydrated cigars.
      this.db.rcts.add(
        dgkey,
        // Match KERIpy's durable `rcts.` store shape. Runtime code rehydrates
        // this back into `cigar.verfer` when loading from DB.
        [new Prefixer({ qb64: verfer.qb64 }), cigar],
      );
    }

    for (const wiger of envelope.wigers) {
      const verferQb64 = event.wits[wiger.index];
      if (!verferQb64) {
        // Bad witness index drops here just like KERIpy skips invalid witness
        // positions before verifier assignment.
        continue;
      }
      // Witness receipt verification assigns the verifier from the receipted
      // event's historical witness list, not from detached receipt material.
      const verfer = new Verfer({ qb64: verferQb64 });
      if (verfer.transferable || !verfer.verify(wiger.raw, event.serder.raw)) {
        continue;
      }
      if (this.ownReceiptConflict(event.pre, verfer.qb64, local)) {
        continue;
      }
      const added = this.db.wigs.add(
        dgkey,
        new Siger(
          {
            code: wiger.code,
            raw: wiger.raw,
            index: wiger.index,
            ondex: wiger.ondex,
          },
          verfer,
        ),
      );
      if (added) witnessed = true;
    }
    if (witnessed) this.sendReceipt(event.pre, event.said);
  }

  /** Say that a witness signature was added to an accepted event. */
  private sendReceipt(pre: string, said: string): void {
    this.db.facts.send({ kind: "receipt", pre, said });
  }

  /**
   * Return the KERIpy-style own-receipt conflict for one receiptor, if any.
   *
   * In non-promiscuous mode (`lax === false`), local AIDs do not receipt their
   * own events and do not accept their own receipts for remote events unless
   * the receipt source is explicitly local/protected.
   */
  private ownReceiptConflict(
    receiptedPre: string,
    receiptorPre: string,
    local: boolean,
  ): "ownEvent" | "nonlocal" | null {
    if (this.lax || !this.prefixes.has(receiptorPre)) {
      return null;
    }
    if (this.prefixes.has(receiptedPre)) {
      return "ownEvent";
    }
    return local ? null : "nonlocal";
  }

  /**
   * Process one transferable receipt group against an accepted receipted event.
   *
   * KERIpy correspondence:
   * - missing receiptor establishment state becomes `UnverifiedTransferableReceiptError`
   * - own transferable receiptor conflicts and bad seals/indices become
   *   terminal `ValidationError`
   * - live receipts skip invalid signature bytes; replay stops at invalid evidence
   */
  private processVerifiedTransferableReceiptGroup(
    event: { pre: string; said: string; serder: SerderKERI; wits: string[] },
    tsg: TransIdxSigGroup,
    local: boolean,
    invalidSignature: "ignore" | "drop" = "ignore",
  ): ReceiptProcessDecision {
    let stored = false;
    for (const siger of tsg.sigers) {
      const decision = this.processVerifiedTransferableReceiptQuadruple(
        event,
        tsg.prefixer,
        tsg.seqner,
        tsg.diger,
        siger,
        local,
        { invalidSignature },
      );
      switch (decision.kind) {
        case "accept":
          stored = true;
          continue;
        case "ignore":
          continue;
        case "escrow":
        case "drop":
          return decision;
      }
    }
    return stored ? acceptReceipt() : ignoreReceipt();
  }

  /**
   * Verify and store one transferable receipt quadruple against an accepted event.
   *
   * Shared policy:
   * - live `rct` groups and replay-attached `trqs` both eventually validate the
   *   same quadruple `(spre, ssnu, sdig, sig)` against the receiptor's
   *   establishment event and the receipted event bytes
   *
   * Callers choose how to treat bad signature bytes:
   * - live grouped `tsgs` ignore invalid indexed signatures and keep scanning
   * - replay-attached `trqs` drop the bad quadruple outright, matching KERIpy
   */
  private processVerifiedTransferableReceiptQuadruple(
    event: { pre: string; said: string; serder: SerderKERI; wits: string[] },
    prefixer: Prefixer,
    seqner: DispatchOrdinal,
    diger: Diger,
    siger: Siger,
    local: boolean,
    { invalidSignature }: { invalidSignature: "ignore" | "drop" },
  ): ReceiptProcessDecision {
    if (this.ownReceiptConflict(event.pre, prefixer.qb64, local)) {
      return dropReceipt("ownTransferableReceiptorConflict");
    }

    const estSaid = this.db.kels.getLast(
      prefixer.qb64,
      Number(seqner instanceof NumberPrimitive ? seqner.num : seqner.sn),
    );
    if (!estSaid) {
      return escrowReceipt("missingReceiptorEstablishment");
    }
    if (estSaid !== diger.qb64) {
      return dropReceipt("invalidReceiptorSeal");
    }

    const estEvent = this.db.getEvtSerder(prefixer.qb64, estSaid);
    if (!estEvent || estEvent.verfers.length === 0) {
      return dropReceipt("invalidReceiptorEstablishment");
    }
    if (siger.index >= estEvent.verfers.length) {
      return dropReceipt("invalidReceiptorIndex");
    }
    const verfer = estEvent.verfers[siger.index];
    if (!verfer) {
      return dropReceipt("invalidReceiptorEstablishment");
    }
    if (!verfer.verify(siger.raw, event.serder.raw)) {
      return invalidSignature === "ignore"
        ? ignoreReceipt()
        : dropReceipt("invalidReceiptSignature");
    }

    this.db.vrcs.add(
      dgKey(event.pre, event.said),
      [
        prefixer,
        normalizeSealOrdinal(seqner),
        diger,
        new Siger(
          {
            code: siger.code,
            raw: siger.raw,
            index: siger.index,
            ondex: siger.ondex,
          },
          verfer,
        ),
      ],
    );
    return acceptReceipt();
  }

  /**
   * Find the accepted receipted event if the receipt is not stale.
   *
   * Latest-event rule:
   * - receipts are only accepted for the latest accepted event at `(pre, sn)`
   * - if the digest does not match the KEL head at that sequence number, the
   *   receipt is stale and should be ignored
   */
  public lookupAcceptedReceiptedEvent(
    scope: "URE" | "VRE",
    pre: string,
    sn: number,
    said: string,
  ): AcceptedReceiptedEventLookupDecision {
    const acceptedSaid = this.db.kels.getLast(pre, sn);
    const snh = sn.toString(16);
    if (!acceptedSaid) {
      return keepEscrow("missingReceiptedEvent", `${scope} Missing receipted evt at pre=${pre} sn=${snh}`);
    }
    if (acceptedSaid !== said) {
      return dropEscrow("invalidReceiptDigest", `${scope} Bad escrowed receipt dig at pre=${pre} sn=${snh}`);
    }
    const serder = this.db.getEvtSerder(pre, said);
    if (!serder) {
      return dropEscrow(
        "invalidReceiptedEventReference",
        `${scope} Invalid receipted evt reference at pre=${pre} sn=${snh}`,
      );
    }
    const wits = this.db.acceptedEventWitnesses(serder);
    if (!wits) {
      return keepEscrow("missingReceiptedEvent", `${scope} Kever not ready for receipted evt at pre=${pre} sn=${snh}`);
    }
    return {
      kind: "accept",
      event: { pre, said, serder, wits },
    };
  }

  /**
   * Rebuild one partial-witness escrow event's witness list for receipt replay.
   *
   * KERIpy correspondence:
   * - mirrors the witness-list reconstruction inside `_processEscrowFindUnver()`
   *
   * Event-kind split:
   * - inception/delegated inception events carry their own witness list
   * - rotations derive the next witness list from current state plus cuts/adds
   * - non-establishment events reuse the current kever witness list
   *
   * Result meanings:
   * - `accept` returns the authoritative witness list for signature assignment
   * - `continue` means replay should keep waiting on current key state
   * - `drop` means the escrowed event or witness math is invalid
   */
  public resolvePartialWitnessEscrowWitnesses(
    serder: SerderKERI,
  ): { kind: "accept"; wits: string[] } | { kind: "continue" } | EscrowDrop {
    if (serder.ilk === Ilks.icp || serder.ilk === Ilks.dip) {
      const wits = [...serder.backs];
      return hasUniqueWitnesses(wits)
        ? { kind: "accept", wits }
        : dropEscrow(
          "duplicateWitnesses",
          `PWE Invalid wits = ${JSON.stringify(wits)} has duplicates for evt = ${JSON.stringify(serder.ked)}.`,
        );
    }

    const kever = this.db.getKever(serder.pre ?? "");
    if (serder.ilk === Ilks.rot || serder.ilk === Ilks.drt) {
      // Rotation receipts need current accepted witness state before cuts/adds
      // can be applied. KERIpy treats that as "not ready yet", not corruption.
      if (!kever) {
        return continuePartialWitnessReplay();
      }
      const derived = deriveRotatedWitnessSet(
        kever.wits,
        serder.cuts,
        serder.adds,
      );
      if (derived.kind === "accept") {
        return { kind: "accept", wits: derived.value.wits };
      }
      return dropEscrow(derived.reason, `PWE Invalid witness cuts/adds for evt = ${JSON.stringify(serder.ked)}.`);
    }

    // For non-establishment events, partial-witness replay expects current key
    // state to be available already; otherwise the escrowed state is corrupt.
    if (!kever) {
      return dropEscrow(
        "processingError",
        `PWE Missing current key state for receipted evt at pre=${serder.pre ?? ""}.`,
      );
    }
    return { kind: "accept", wits: [...kever.wits] };
  }

  /**
   * Search `pwes.` for one receipt's matching event and, if it is a witness
   * receipt, verify and store it in `wigs.`.
   *
   * KERIpy correspondence:
   * - mirrors `_processEscrowFindUnver()`
   *
   * Important rule:
   * - this helper only promotes receipts into `wigs.`
   * - it never writes `rcts.` while the receipted event is still in `pwes.`
   *
   * Search outline:
   * - walk `pwes.` rows at the receipted `(pre, sn)`
   * - find the escrowed event whose digest matches the receipt digest
   * - reconstruct the witness list for that escrowed event
   * - if the receiptor is a witness and the signature verifies, promote to
   *   `wigs.`
   */
  private processEscrowFindUnver(
    pre: string,
    sn: number,
    said: string,
    { wiger, cigar }: { wiger?: Siger; cigar?: Cigar },
  ): PartialWitnessReplayDecision {
    for (const candidateSaid of this.db.pwes.getOnIter([pre], sn)) {
      if (candidateSaid !== said) {
        continue;
      }

      const serder = this.db.getEvtSerder(pre, candidateSaid);
      if (!serder) {
        return dropEscrow("missingEscrowedEvent", `PWE Missing escrowed evt at dig = ${candidateSaid}`);
      }

      const witnessState = this.resolvePartialWitnessEscrowWitnesses(serder);
      if (witnessState.kind === "continue") {
        return witnessState;
      }
      if (witnessState.kind === "drop") {
        return witnessState;
      }

      if (cigar) {
        const verfer = cigar.verfer;
        const receiptorPre = verfer?.qb64;
        if (!verfer || !receiptorPre) {
          return dropEscrow(
            "missingEscrowArtifact",
            `PWE Missing verifier context for escrowed receipt at pre=${pre} sn=${sn.toString(16)}.`,
          );
        }
        const witnessIndex = witnessState.wits.indexOf(receiptorPre);
        if (witnessIndex < 0) {
          continue;
        }
        if (!verfer.verify(cigar.raw, serder.raw)) {
          return dropEscrow(
            "invalidReceiptSignature",
            `PWE Bad escrowed witness receipt wig at pre=${pre} sn=${sn.toString(16)}.`,
          );
        }
        this.db.wigs.add(
          dgKey(pre, serder.said ?? said),
          wigerFromCigar(cigar, witnessIndex, verfer),
        );
        return acceptEscrow();
      }

      if (!wiger) {
        return dropEscrow(
          "missingEscrowArtifact",
          `PWE Missing escrowed witness signature material at pre=${pre} sn=${sn.toString(16)}.`,
        );
      }
      const verferQb64 = witnessState.wits[wiger.index];
      if (!verferQb64) {
        return dropEscrow(
          "invalidWitnessIndex",
          `PWE Bad escrowed witness receipt index=${wiger.index} at pre=${pre} sn=${sn.toString(16)}`,
        );
      }
      const verfer = new Verfer({ qb64: verferQb64 });
      if (!verfer.verify(wiger.raw, serder.raw)) {
        return dropEscrow(
          "invalidReceiptSignature",
          `PWE Bad escrowed witness receipt wig at pre=${pre} sn=${sn.toString(16)}.`,
        );
      }
      this.db.wigs.add(
        dgKey(pre, serder.said ?? said),
        new Siger(
          {
            code: wiger.code,
            raw: wiger.raw,
            index: wiger.index,
            ondex: wiger.ondex,
          },
          verfer,
        ),
      );
      return acceptEscrow();
    }

    return continuePartialWitnessReplay();
  }

  /**
   * Reprocess one witness receipt escrow entry from `uwes.`.
   *
   * KERIpy rule:
   * - UWE replay only retries against `pwes.` through `_processEscrowFindUnver`
   * - if the partial-witness event is still not ready, keep the receipt escrowed
   *
   * Unlike non-transferable receipts:
   * - there is no accepted-event fallback here
   * - witness receipts in this escrow family only resolve by finding the
   *   matching partially witnessed event and promoting into `wigs.`
   */
  public reprocessEscrowedWitnessReceipt(
    pre: string,
    sn: number,
    said: string,
    wiger: Siger,
  ): EscrowProcessDecision {
    const found = this.processEscrowFindUnver(pre, sn, said, { wiger });
    const decision = found.kind === "continue"
      ? keepEscrow("missingReceiptedEvent", `UWE Missing witness receipted evt at pre=${pre} sn=${sn.toString(16)}`)
      : found;
    return this.keepUntilExpiry(decision, "UWE", pre, said, Kevery.TimeoutUWE);
  }

  /**
   * Reprocess one non-transferable receipt escrow entry from `ures.`.
   *
   * Escrow replay may promote the receipt into `wigs.` if the receiptor turns
   * out to be a current witness, otherwise it lands in `rcts.`.
   *
   * Steps:
   * - first try partial-witness replay against `pwes.`
   * - if that does not apply, resolve the accepted receipted event from the KEL
   * - verify the detached signature and store the receipt in `wigs.` or `rcts.`
   * - drop a receipt that still waits when its time is over
   */
  private reprocessEscrowedNonTransReceipt(
    pre: string,
    sn: number,
    diger: Diger,
    cigar: Cigar,
  ): EscrowProcessDecision {
    const decision = this.settleNonTransReceipt(pre, sn, diger, cigar);
    return this.keepUntilExpiry(decision, "URE", pre, diger.qb64, Kevery.TimeoutURE);
  }

  /** Store one escrowed non-transferable receipt whose event is held, or say what it still waits for. */
  private settleNonTransReceipt(
    pre: string,
    sn: number,
    diger: Diger,
    cigar: Cigar,
  ): EscrowProcessDecision {
    const said = diger.qb64;
    const verfer = cigar.verfer;
    if (!verfer) {
      return dropEscrow(
        "missingEscrowArtifact",
        `URE Missing escrowed receipt verifier at pre=${pre} sn=${sn.toString(16)}.`,
      );
    }

    const partialDecision = this.processEscrowFindUnver(pre, sn, said, {
      cigar,
    });
    if (partialDecision.kind === "accept" || partialDecision.kind === "drop") {
      return partialDecision;
    }

    const lookup = this.lookupAcceptedReceiptedEvent("URE", pre, sn, said);
    if (lookup.kind !== "accept") {
      return lookup;
    }
    const { event } = lookup;
    if (!verfer.verify(cigar.raw, event.serder.raw)) {
      return dropEscrow(
        "invalidReceiptSignature",
        `URE Bad escrowed receipt sig at pre=${pre} sn=${sn.toString(16)} receipter=${verfer.qb64}`,
      );
    }
    const dgkey = dgKey(event.pre, event.said);
    const witnessIndex = event.wits.indexOf(verfer.qb64);
    if (witnessIndex >= 0) {
      const added = this.db.wigs.add(
        dgkey,
        wigerFromCigar(cigar, witnessIndex, verfer),
      );
      if (added) this.sendReceipt(event.pre, event.said);
      return acceptEscrow();
    }
    this.db.rcts.add(
      dgkey,
      // Keep the stored receipt shape KERIpy uses for `rcts.` even though the
      // reprocessed runtime cigar already has verifier context attached.
      [new Prefixer({ qb64: verfer.qb64 }), cigar],
    );
    return acceptEscrow();
  }

  /**
   * Reprocess one transferable receipt escrow entry from `vres.`.
   *
   * Escrowed transferable receipts are stored as quintuples, but successful
   * replay writes only the verified quadruple into `vrcs.`.
   *
   * Steps:
   * - resolve the accepted receipted event at `(pre, sn)`
   * - resolve the receiptor establishment event at the seal `(spre, ssn, sdig)`
   * - verify the indexed signature against the receipted event bytes
   * - promote the verified quadruple into `vrcs.`
   * - drop a receipt that still waits when its time is over
   */
  public reprocessEscrowedTransferableReceipt(
    pre: string,
    sn: number,
    quintuple: EscrowedTransferableReceipt,
  ): EscrowProcessDecision {
    const decision = this.settleTransferableReceipt(pre, sn, quintuple);
    return this.keepUntilExpiry(decision, "VRE", pre, quintuple[0].qb64, Kevery.TimeoutVRE);
  }

  /** Store one escrowed transferable receipt whose event and receiptor are known, or say what it still waits for. */
  private settleTransferableReceipt(
    pre: string,
    sn: number,
    quintuple: EscrowedTransferableReceipt,
  ): EscrowProcessDecision {
    const [receiptedDiger, prefixer, snumber, ssaider, siger] = quintuple;
    const said = receiptedDiger.qb64;
    const lookup = this.lookupAcceptedReceiptedEvent("VRE", pre, sn, said);
    if (lookup.kind !== "accept") {
      return lookup;
    }
    const { event } = lookup;

    const estSaid = this.db.kels.getLast(prefixer.qb64, Number(snumber.num));
    if (!estSaid) {
      return keepEscrow(
        "missingReceiptorEstablishment",
        `VRE Missing receiptor establishment evt at pre=${prefixer.qb64} sn=${snumber.num.toString(16)}`,
      );
    }
    if (estSaid !== ssaider.qb64) {
      return dropEscrow(
        "invalidReceiptorSeal",
        `VRE Bad chit seal at sn = ${snumber.num.toString(16)} for receipt from pre = ${prefixer.qb64}`,
      );
    }
    const estEvent = this.db.getEvtSerder(prefixer.qb64, estSaid);
    if (!estEvent) {
      return dropEscrow(
        "invalidReceiptorEstablishment",
        `VRE Invalid seal est. event dig = ${ssaider.qb64} for receipt from pre = ${prefixer.qb64}`,
      );
    }
    if (estEvent.verfers.length === 0) {
      return dropEscrow(
        "missingReceiptorKeys",
        `VRE Invalid seal est. event dig = ${ssaider.qb64} for receipt from pre = ${prefixer.qb64} no keys`,
      );
    }
    if (siger.index >= estEvent.verfers.length) {
      return dropEscrow(
        "receiptorIndexOutOfRange",
        `VRE Index=${siger.index} exceeds key count=${estEvent.verfers.length} for receiptor=${prefixer.qb64} at dig=${said}.`,
      );
    }
    const verfer = estEvent.verfers[siger.index];
    if (!verfer.verify(siger.raw, event.serder.raw)) {
      return dropEscrow(
        "invalidReceiptSignature",
        `VRE Bad escrowed trans receipt sig at pre=${pre} sn=${sn.toString(16)} receipter=${prefixer.qb64}`,
      );
    }
    const dgkey = dgKey(event.pre, event.said);
    this.db.vrcs.add(
      dgkey,
      [
        prefixer,
        snumber,
        ssaider,
        new Siger(
          {
            code: siger.code,
            raw: siger.raw,
            index: siger.index,
            ondex: siger.ondex,
          },
          verfer,
        ),
      ],
    );
    return acceptEscrow();
  }

  /**
   * Drop a receipt that still waits when its time is over.
   *
   * Expiry is judged after the attempt to store it, so a receipt whose event is held is stored however old the event is.
   * KERIpy judges expiry first; there the waiting event has expired too, while an event escrow here has no expiry.
   */
  private keepUntilExpiry(
    decision: EscrowProcessDecision,
    scope: ExpiringEscrow,
    pre: string,
    said: string,
    timeoutMs: number,
  ): EscrowProcessDecision {
    if (decision.kind !== "keep") return decision;
    const expired = this.escrowReplayExpiry(scope, pre, said, timeoutMs);
    if (!expired) return decision;
    this.forgetMissingEvent(pre, said);
    return expired;
  }

  /**
   * Remove the waiting time of an event this store never received, when its receipts expire.
   *
   * Left behind, it would end the same receipt at once if it were sent again. KERIpy leaves it.
   */
  private forgetMissingEvent(pre: string, said: string): void {
    const key = dgKey(pre, said);
    if (this.db.evts.get(key) === null) this.db.dtss.rem(key);
  }

  /** Drop every delegation request whose approval time is over. */
  private expireDelegables(): void {
    for (const [keys, said] of [...this.db.delegables.getTopItemIter()]) {
      const pre = keys[0];
      if (!pre) continue;
      const expired = this.escrowReplayExpiry("DEL", pre, said, Kevery.TimeoutDelegables);
      if (!expired) continue;
      this.db.delegables.rem([pre], said);
      logEscrowDecision(`Kevery DEL pre=${pre} said=${said}`, expired);
      const serder = this.db.getEvtSerder(pre, said);
      if (serder) this.requests.append({ kind: "delegationRequest", state: "ended", serder });
    }
  }

  /** Return one replay-drop reason when an escrow item with an expiry is no longer retryable. */
  private escrowReplayExpiry(
    scope: ExpiringEscrow,
    pre: string,
    said: string,
    timeoutMs: number,
  ): EscrowDrop | null {
    const dater = this.db.dtss.get(dgKey(pre, said));
    if (!dater) {
      return dropEscrow("missingDater", `${scope} Missing escrowed event datetime at dig = ${said}`);
    }
    const expiresAt = new Date(dater.dts).getTime() + timeoutMs;
    if ((this.passNow ?? this.now()) >= expiresAt) {
      return dropEscrow("stale", `${scope} Stale event escrow at dig = ${said}`);
    }
    this.nextExpiry = earliest(this.nextExpiry, expiresAt);
    return null;
  }

  /** Build a Kever-init envelope shared across decide/apply helpers. */
  private makeKeverEventInit(
    envelope: KeverEventEnvelope,
    local: boolean,
  ): KeverEventInit {
    return {
      db: this.db,
      serder: envelope.serder,
      sigers: [...envelope.sigers],
      wigers: [...envelope.wigers],
      frcs: [...envelope.frcs],
      sscs: [...envelope.sscs],
      ssts: [...envelope.ssts],
      local,
      eager: envelope.eager,
    };
  }

  /** Build one event-level escrow decision from normalized event init material. */
  private makeEscrowDecision(
    escrow: EscrowKind,
    init: KeverEventInit,
    message: string,
  ): KeverDecision {
    return {
      kind: "escrow",
      reason: escrow,
      message,
      instruction: {
        escrow,
        pre: init.serder.pre ?? "",
        said: init.serder.said ?? "",
        sn: init.serder.sn ?? -1,
        log: {
          serder: init.serder,
          sigers: [...init.sigers],
          wigers: [...(init.wigers ?? [])],
          first: false,
          frc: init.frcs?.[0] ?? null,
          sourceSeal: init.ssts?.[0] ?? init.sscs?.[0] ?? null,
          local: init.local ?? false,
        },
      },
    };
  }

  /** Build one duplicate decision, logging only when new attachments verify. */
  private buildDuplicateDecision(
    kever: Kever,
    init: KeverEventInit,
  ): KeverDecision {
    const serder = init.serder;
    const dgkey = dgKey(kever.pre, serder.said ?? "");
    const sourceSeal = init.ssts?.[0] ?? init.sscs?.[0] ?? null;
    const hasNewSourceSeal = sourceSeal
      && !this.db.aess.get(dgkey)
      && this.validDuplicateSourceSeal(kever, serder, sourceSeal);
    const storedWitnesses = this.db.wits.get(dgkey)
      .map((
        wit,
      ) => wit.qb64);
    const existingSigs = new Set(
      this.db.sigs.get(dgkey).map((siger) => siger.qb64),
    );
    const existingWigs = new Set(
      this.db.wigs.get(dgkey).map((wiger) => wiger.qb64),
    );
    const verfers = serder.ilk === Ilks.icp || serder.ilk === Ilks.dip
      ? serder.verfers
      : (serder.estive ? serder.verfers : kever.verfers);
    const verifiedSigers = Kever.verifyIndexedSignatures(
      serder.raw,
      init.sigers,
      verfers,
    ).sigers.filter((siger) => !existingSigs.has(siger.qb64));
    const verifiedWigs = Kever.verifyIndexedSignatures(
      serder.raw,
      init.wigers ?? [],
      storedWitnesses.map((wit) => new Verfer({ qb64: wit })),
    ).sigers.filter((wiger) => !existingWigs.has(wiger.qb64));

    if (
      verifiedSigers.length > 0 || verifiedWigs.length > 0 || hasNewSourceSeal
    ) {
      return {
        kind: "duplicate",
        duplicate: "lateAttachments",
        log: {
          serder,
          sigers: verifiedSigers,
          wigers: verifiedWigs,
          wits: storedWitnesses,
          sourceSeal: hasNewSourceSeal ? sourceSeal : null,
          local: init.local ?? false,
        },
      };
    }

    return {
      kind: "duplicate",
      duplicate: "sameSaid",
    };
  }

  /**
   * Decide whether a duplicate event's attached source seal is safe to store.
   *
   * Duplicate replay is intentionally narrow: only an existing delegated
   * establishment event may learn a late source seal, and the seal must name
   * the exact delegator event already known to anchor this delegate event.
   */
  private validDuplicateSourceSeal(
    kever: Kever,
    serder: SerderKERI,
    sourceSeal: { s: NumberPrimitive; d: Diger },
  ): boolean {
    const pre = serder.pre;
    const said = serder.said;
    if (
      !kever.delegated || !kever.delpre || !pre || !said
      || serder.ilk === Ilks.ixn
    ) {
      return false;
    }
    const anchoring = this.db.fetchLastSealingEventByEventSeal(kever.delpre, {
      i: pre,
      s: serder.snh,
      d: said,
    });
    return anchoring?.snh === sourceSeal.s.numh
      && anchoring.said === sourceSeal.d.qb64;
  }

  /**
   * Backfill `.aess` for an accepted delegated establishment before replay.
   *
   * KERIpy clones delegation attachments from durable state during replay.
   * `keri-ts` keeps replay construction decoupled, so this helper repairs the
   * accepted source-seal index from the delegator's sealing event when the
   * event body was accepted before the hint was persisted.
   */
  private repairReplaySourceSeal(kever: Kever): void {
    const serder = kever.serder;
    const pre = serder.pre;
    const said = serder.said;
    if (
      !kever.delegated || !kever.delpre || !pre || !said
      || serder.ilk === Ilks.ixn
    ) {
      return;
    }
    const dgkey = dgKey(pre, said);
    if (this.db.aess.get(dgkey)) {
      return;
    }
    const anchoring = this.db.fetchLastSealingEventByEventSeal(kever.delpre, {
      i: pre,
      s: serder.snh,
      d: said,
    });
    if (!anchoring?.sner || !anchoring.said) {
      return;
    }
    this.pinAcceptedSourceSeal(pre, said, [anchoring.sner, new Diger({ qb64: anchoring.said })]);
  }

  /**
   * Repair accepted delegated events after a delegator event is accepted.
   *
   * When the newly accepted event contains delegation anchors, any already
   * stored delegate establishment it names can learn the corresponding
   * source-seal hint immediately. This keeps later duplicate/replay handling
   * deterministic without rerunning full event acceptance.
   */
  private repairAnchoredDelegationSourceSeals(serder: SerderKERI): void {
    const delpre = serder.pre;
    const said = serder.said;
    const sner = serder.sner;
    const anchors = serder.ked?.a;
    if (!delpre || !said || !sner || !Array.isArray(anchors)) {
      return;
    }

    for (const anchor of anchors) {
      if (
        typeof anchor !== "object" || anchor === null
        || typeof (anchor as Record<string, unknown>)["i"] !== "string"
        || typeof (anchor as Record<string, unknown>)["d"] !== "string"
      ) {
        continue;
      }
      const pre = (anchor as Record<string, string>)["i"];
      const dig = (anchor as Record<string, string>)["d"];
      if (!pre || !dig || !this.db.getEvtSerder(pre, dig)) {
        continue;
      }
      const existing = this.db.getKever(pre) ?? null;
      const delegatedBy = existing?.delpre ?? this.db.getState(pre)?.di ?? null;
      if (delegatedBy !== delpre) {
        continue;
      }
      const dgkey = dgKey(pre, dig);
      if (!this.db.aess.get(dgkey)) {
        this.pinAcceptedSourceSeal(pre, dig, [sner, new Diger({ qb64: said })]);
      }
    }
  }

  /**
   * Repair source-seal hints for escrowed delegated establishment events.
   *
   * Escrow reprocessing may encounter a delegate event after the approving
   * delegator event was already accepted. This helper converts that discovered
   * anchor into the same `.aess` hint carried by live source-seal attachments.
   */
  private repairEscrowDelegationSourceSeal(serder: SerderKERI): void {
    const seal = this.missingDelegationSourceSeal(serder);
    if (seal) this.db.aess.pin(dgKey(serder.pre!, serder.said!), seal);
  }

  /** Whether rehydrating this delegation escrow row will write a repaired source seal. */
  private awaitsSourceSealRepair(escrow: EventEscrowEntry): boolean {
    if (escrow.kind !== "partialDels" && escrow.kind !== "delegables") return false;
    const serder = this.db.getEvtSerder(escrow.pre, escrow.said);
    return serder !== null && this.missingDelegationSourceSeal(serder) !== null;
  }

  /** The delegator anchor a delegated event lacks but the delegator's accepted KEL already holds, or null. */
  private missingDelegationSourceSeal(serder: SerderKERI): SourceSealCouple | null {
    const pre = serder.pre;
    const said = serder.said;
    if (
      !pre || !said || (serder.ilk !== Ilks.dip && serder.ilk !== Ilks.drt)
    ) {
      return null;
    }
    if (this.db.aess.get(dgKey(pre, said))) {
      return null;
    }
    const delpre = serder.ilk === Ilks.dip
      ? serder.delpre
      : this.db.getState(pre)?.di || this.db.getKever(pre)?.delpre || null;
    if (!delpre) {
      return null;
    }
    const anchoring = this.db.fetchLastSealingEventByEventSeal(delpre, {
      i: pre,
      s: serder.snh,
      d: said,
    });
    if (!anchoring?.sner || !anchoring.said) {
      return null;
    }
    return [anchoring.sner, new Diger({ qb64: anchoring.said })];
  }

  /** Construct accepted first-seen/datetime state from fixed prospective log metadata. */
  private applyFirstSeenState(
    transition: KeverTransition,
    fn: number | null,
    dt: string,
  ): KeverTransition {
    const state = KeyStateRecord.fromDict({ ...transition.state, dt });
    if (fn !== null) {
      state.f = fn.toString(16);
    }
    return { ...transition, state };
  }

  /**
   * Persist non-accepted event material plus its escrow bucket membership.
   *
   * This is the generic event-escrow path, not the receipt/query/reply replay
   * path. It stores the event and attachments once, then indexes that material
   * into the specific event escrow family selected by the typed decision.
   */
  private persistEscrowInstruction(instruction: EscrowInstruction): void {
    this.persistEscrowEventMaterial(instruction.log);
    switch (instruction.escrow) {
      case "ooo":
        this.db.ooes.addOn(instruction.pre, instruction.sn, instruction.said);
        break;
      case "partialSigs":
        this.db.pses.addOn(instruction.pre, instruction.sn, instruction.said);
        break;
      case "partialWigs":
        this.db.pwes.addOn(instruction.pre, instruction.sn, instruction.said);
        break;
      case "partialDels":
        this.db.pdes.addOn(instruction.pre, instruction.sn, instruction.said);
        break;
      case "duplicitous":
        this.db.ldes.addOn(instruction.pre, instruction.sn, instruction.said);
        break;
      case "delegables":
        this.escrowDelegable(instruction.pre, instruction.said);
        break;
      case "misfit":
        this.db.misfits.add([instruction.pre], instruction.said);
        break;
      case "queryNotFound":
        this.db.qnfs.add([instruction.pre], instruction.said);
        break;
    }
  }

  /** The present as the stored `Dater` the escrows keep. */
  private nowDater(): Dater {
    return new Dater({ dts: makeNowIso8601(new Date(this.passNow ?? this.now())) });
  }

  /**
   * Record when this store began to hold material for `said`, keeping a time that is already there.
   *
   * - for an accepted event that time is its first-seen time, which a late receipt must not move
   * - a repeated arrival cannot postpone an expiry
   * - KERIpy uses `dtss.put` in the same places
   */
  private stampEscrow(pre: string, said: string): void {
    this.db.dtss.put(dgKey(pre, said), this.nowDater());
  }

  /**
   * Hold a delegated event for the local delegator's approval.
   *
   * The approval time starts here, not at the event's first arrival: an event that waited for signatures or witness
   * receipts first still gets the whole of it, and so does one sent again after it expired. KERIpy keeps the time of the
   * first arrival. The `delegationRequest` report tells the host once per stay in the escrow.
   */
  private escrowDelegable(pre: string, said: string): void {
    const key = dgKey(pre, said);
    const added = this.db.delegables.add([pre], said);
    const accepted = this.db.fons.get(key) !== null;
    if (!added || accepted) return;
    this.db.dtss.pin(key, this.nowDater());
    const serder = this.db.getEvtSerder(pre, said);
    if (serder) this.requests.append({ kind: "delegationRequest", state: "waiting", serder });
  }

  /**
   * Persist event material required for later event-escrow reprocessing.
   *
   * Stored artifacts mirror the KERIpy event escrow model:
   * - `dtss.` for local escrow insertion time, never the first-seen time a sender attached
   * - `sigs.` / `wigs.` for retained attachment candidates; early escrows may
   *   precede their verification
   * - `wits.` for the derived witness cohort when available
   * - `evts.` for the escrowed event body
   * - `udes.` for delegation or source-seal context when present
   * - `esrs.` for local/remote source provenance
   */
  private persistEscrowEventMaterial(log: KELEventState): void {
    const pre = log.serder.pre;
    const said = log.serder.said;
    if (!pre || !said) {
      throw new ValidationError("Escrow persistence requires pre and said.");
    }
    const dgkey = dgKey(pre, said);

    this.stampEscrow(pre, said);
    if (log.sigers.length > 0) {
      this.db.sigs.put(dgkey, [...log.sigers]);
    }
    if (log.wigers.length > 0) {
      this.db.wigs.put(dgkey, [...log.wigers]);
    }
    if ((log.wits?.length ?? 0) > 0) {
      this.db.wits.put(
        dgkey,
        log.wits!.map((wit) => new Prefixer({ qb64: wit })),
      );
    }
    this.db.evts.put(dgkey, log.serder);
    if (log.sourceSeal) {
      this.db.udes.pin(dgkey, [
        normalizeSealOrdinal(log.sourceSeal.s),
        log.sourceSeal.d,
      ]);
    }
    const existingEsr = this.db.esrs.get(dgkey);
    if (existingEsr) {
      if (log.local && !existingEsr.local) {
        existingEsr.local = true;
        this.db.esrs.pin(dgkey, existingEsr);
      }
    } else {
      this.db.esrs.put(dgkey, { local: log.local });
    }
  }

  /** Reconstruct one escrowed event envelope from durable event/sig state. */
  private rehydrateEscrowEnvelope(
    currentEscrow: EscrowKind,
    pre: string,
    said: string,
  ): KeverEventEnvelope | null {
    const serder = this.db.getEvtSerder(pre, said);
    if (!serder) {
      return null;
    }
    if (currentEscrow === "partialDels" || currentEscrow === "delegables") {
      this.repairEscrowDelegationSourceSeal(serder);
    }
    const dgkey = dgKey(pre, said);
    const seal = this.db.udes.get(dgkey) ?? this.db.aess.get(dgkey);
    const sourceRecord = this.db.esrs.get(dgkey);
    return {
      serder,
      sigers: this.db.sigs.get(dgkey),
      wigers: this.db.wigs.get(dgkey),
      frcs: [],
      sscs: seal ? [SealSource.fromTuple(seal)] : [],
      ssts: [],
      local: currentEscrow === "misfit" && this.promotableDelegationMisfit(serder)
        ? true
        : sourceRecord?.local ?? false,
      // Mirror KERIpy escrow unescrow behavior: partial signature/witness/
      // delegation escrows re-enter validation with eager delegation lookup.
      eager: currentEscrow === "partialSigs"
        || currentEscrow === "partialWigs"
        || currentEscrow === "partialDels",
    };
  }

  private promotableDelegationMisfit(serder: SerderKERI): boolean {
    const pre = serder.pre;
    if (!pre || (serder.ilk !== Ilks.dip && serder.ilk !== Ilks.drt)) {
      return false;
    }
    const delpre = serder.ilk === Ilks.dip
      ? serder.delpre
      : this.db.getState(pre)?.di || this.db.getKever(pre)?.delpre || null;
    return !!delpre && this.db.prefixes.has(delpre)
      && !this.db.prefixes.has(pre);
  }

  /**
   * Reprocess one ordinal-keyed event escrow family.
   *
   * These families are keyed by `(pre, sn)` because replay is driven by event
   * sequence position first, with duplicate rows distinguishing alternative
   * event digests at that position.
   */
  private processOrdinalEscrow(kind: EscrowKind): void {
    const entries = (() => {
      switch (kind) {
        case "ooo":
          return [...this.db.ooes.getTopItemIter()] as Array<
            [string[], number, string]
          >;
        case "partialSigs":
          return [...this.db.pses.getTopItemIter()] as Array<
            [string[], number, string]
          >;
        case "partialWigs":
          return [...this.db.pwes.getTopItemIter()] as Array<
            [string[], number, string]
          >;
        case "partialDels":
          return [...this.db.pdes.getTopItemIter()] as Array<
            [string[], number, string]
          >;
        case "duplicitous":
          return [...this.db.ldes.getTopItemIter()] as Array<
            [string[], number, string]
          >;
        default:
          return [];
      }
    })();

    for (const [keys, on, said] of entries) {
      const pre = keys[0];
      if (!pre) {
        continue;
      }
      this.replayEscrowEntry(kind, pre, on, said);
    }
  }

  /**
   * Reprocess one set-keyed event escrow family.
   *
   * These families are keyed by identifier only because they represent
   * non-ordinal follow-up work such as delegation approval or misfit replay.
   */
  private processSetEscrow(kind: EscrowKind): void {
    const entries = (() => {
      switch (kind) {
        case "delegables":
          return [...this.db.delegables.getTopItemIter()];
        case "misfit":
          return [...this.db.misfits.getTopItemIter()];
        case "queryNotFound":
          return [...this.db.qnfs.getTopItemIter()];
        default:
          return [];
      }
    })();

    for (const [keys, said] of entries) {
      const pre = keys[0];
      if (!pre) {
        continue;
      }
      this.replayEscrowEntry(kind, pre, null, said);
    }
  }

  /**
   * Re-evaluate one escrow entry through the same decide/apply path.
   *
   * Event-escrow replay differs from receipt/query/reply replay:
   * - the escrowed event is reconstructed back into a normal event envelope
   * - the same native writer and explicit processing path as live intake is reused
   * - escrow movement/removal commits with event effects before anything is published
   *
   * @param currentEscrow Family currently retaining the event.
   * @param pre Event AID in qualified Base64 form.
   * @param on Event sequence number, or null for a set-keyed family.
   * @param said Event digest identifying its stored body and detached proofs.
   */
  private replayEscrowEntry(
    currentEscrow: EscrowKind,
    pre: string,
    on: number | null,
    said: string,
  ): void {
    const decision = this.settleEventDecision(
      () => this.rehydrateEscrowEnvelope(currentEscrow, pre, said),
      { kind: currentEscrow, pre, on, said },
    );
    // The transaction above has committed the removal. Acceptance and movement
    // to another dependency family are ordinary recovery, not ejections.
    if (decision === null || decision.kind === "reject") {
      consoleLogger.warn("KEL escrow removed", {
        family: currentEscrow,
        pre,
        sn: on,
        said,
        reason: decision?.code ?? "missingEscrowedEvent",
        detail: decision?.message ?? "Stored event body is missing.",
      });
    }
  }

  /** Remove one stored escrow pointer from its current bucket. */
  private removeEscrow(
    escrow: EscrowKind,
    pre: string,
    on: number | null,
    said: string,
  ): void {
    switch (escrow) {
      case "ooo":
        this.db.ooes.remOn(pre, on ?? 0, said);
        break;
      case "partialSigs":
        this.db.pses.remOn(pre, on ?? 0, said);
        break;
      case "partialWigs":
        this.db.pwes.remOn(pre, on ?? 0, said);
        break;
      case "partialDels":
        this.db.pdes.remOn(pre, on ?? 0, said);
        break;
      case "duplicitous":
        this.db.ldes.remOn(pre, on ?? 0, said);
        break;
      case "delegables":
        this.db.delegables.rem([pre], said);
        break;
      case "misfit":
        this.db.misfits.rem([pre], said);
        break;
      case "queryNotFound":
        this.db.qnfs.rem([pre], said);
        break;
    }
  }

  /**
   * Persist accepted key-state notice projections into their dedicated stores.
   *
   * Stores:
   * - `kdts.` for accepted reply datetime
   * - `ksns.` for the key-state notice body
   * - `knas.` for lookup by `(ksn.i, source aid)`
   */
  private updateKeyState(
    aid: string,
    ksn: KeyStateRecord,
    saider: Diger,
    dater: Dater,
  ): void {
    this.db.kdts.pin([saider.qb64], dater);
    this.db.ksns.pin([saider.qb64], ksn);
    if (ksn.i) {
      this.db.knas.pin([ksn.i, aid], saider);
    }
  }

  /**
   * Persist accepted watcher-observed projections into `wwas.` and `obvs.`.
   *
   * `wwas.` stores the accepted reply SAID used for BADA/idempotence.
   * `obvs.` stores the current enabled/disabled watcher observation state.
   */
  private updateWatched(
    keys: [string, string, string],
    saider: Diger,
    enabled: boolean,
  ): void {
    this.db.wwas.pin(keys, saider);
    const observed = this.db.obvs.get(keys)
      ?? new ObservedRecord({ datetime: makeNowIso8601() });
    observed.enabled = enabled;
    this.db.obvs.pin(keys, observed);
  }

  /**
   * Collect the locally configured watcher identifiers across all habitats.
   *
   * This gives `/ksn` trust-source checks the same local watcher knowledge that
   * KERIpy derives from habitat records.
   */
  private configuredWatchers(): Set<string> {
    const watchers = new Set<string>();
    for (const [, habord] of this.db.getHabItemIter()) {
      for (const watcher of habord.watchers ?? []) {
        watchers.add(watcher);
      }
    }
    return watchers;
  }
}

/**
 * Return the requester identity carried by one normalized query envelope.
 *
 * KERIpy correspondence:
 * - transferable query endorsements arrive as `source + sigers`
 * - non-transferable query endorsements arrive as `cigars`
 */
export function queryRequester(envelope: QueryEnvelope): string | null {
  if (envelope.source) {
    return envelope.source.qb64;
  }
  const cigar = envelope.cigars?.[0];
  return cigar?.verfer?.qb64 ?? null;
}

/**
 * Mailbox reads authorize private recipient bytes, unlike public KEL queries.
 * Require the recipient's current signing threshold; merely naming its prefix
 * in endorsement material is not authentication. Repeated indices count once.
 *
 * Who may read a transferable recipient's mailbox on this host: the recipient itself, and, for a group, any
 * signing member that signs the poll as itself (the shape KERIpy's `GroupHab.query` emits: `q.i` is the group,
 * sender and signer are the member) when {@link provesGroupKeyControl} holds. Forwarded mail is plaintext CESR
 * unless the sender used ESSR, so this check is the read protection. KERIpy hosts are open: they do no read
 * authorization of `mbx` queries, so a poll KERIpy accepts can be refused here.
 *
 * A non-transferable member needs nothing but the group's KEL on the host: its key is its identifier, so a valid
 * signature by a key in the group's current list proves it (see {@link provesNonTransferableMember}).
 *
 * Two refusals are by design. The host must hold a transferable member's KEL: the keri-ts poller and `KelPublisher` submit it
 * (see `collectKelSubmission`), but a KERIpy member's poller does not, so its KEL has to reach the host by OOBI or
 * a mailbox add, and until then its poll is refused as unauthorized. And a rotation-only member (named in the
 * group's `rmids` but not its `smids`) holds no current group key, so it is refused until a rotation makes it a
 * signing member.
 */
function authenticatesMailboxQuery(envelope: QueryEnvelope, recipient: Kever, db: Baser): boolean {
  if (!recipient.transferable) {
    return (envelope.cigars ?? []).some((cigar) =>
      cigar.verfer?.qb64 === recipient.pre
      && !cigar.verfer.transferable
      && cigar.verfer.verify(cigar.raw, envelope.serder.raw)
    );
  }
  const requester = envelope.source?.qb64;
  // A non-transferable member signs with a non-indexed signature (a cigar) and has no source seal.
  if (!requester) return provesNonTransferableMember(envelope, recipient);
  if (requester === recipient.pre) return satisfiesThreshold(envelope, recipient);
  // A group's poll is signed by one of its local members (the poller cannot sign for the group alone). Accept a
  // member whose own key state this host holds when its signatures meet its own current threshold and it provably
  // controlled one of the group's current keys.
  const member = db.getKever(requester, { refresh: true });
  if (!member?.transferable || !satisfiesThreshold(envelope, member)) return false;
  return provesGroupKeyControl(envelope, member, recipient, db);
}

/**
 * Whether a non-transferable member is reading its group's mailbox: some cigar on the poll is a valid signature
 * over it by a non-transferable key (the key is the member's whole identifier, so its prefix is the public key
 * and the host needs no KEL for it), and that same key is in the group's current key list. The signature is the
 * proof of control; merely naming the key, or signing with a different one while claiming the member's prefix,
 * proves nothing and is refused, as is a member whose key has left the group's current list.
 */
function provesNonTransferableMember(envelope: QueryEnvelope, group: Kever): boolean {
  const groupKeys = new Set(group.verfers.map((verfer) => verfer.qb64));
  return (envelope.cigars ?? []).some((cigar) =>
    !!cigar.verfer
    && !cigar.verfer.transferable
    && groupKeys.has(cigar.verfer.qb64)
    && cigar.verfer.verify(cigar.raw, envelope.serder.raw)
  );
}

/**
 * Whether `member` provably controlled a key in `group`'s current key list, by either of two proofs.
 *
 * Listing a group key is not control of it: anyone can incept an identifier whose key list names a victim's
 * public key beside their own, so a key list or an event's `k` field proves nothing. Only a signature by that
 * key does. The proofs are:
 * - the poll itself carries a signature that verifies against a key at that index in `member`'s current key list
 *   that is also in the group's current key list; or
 * - some establishment event in `member`'s KEL, as this host holds it, lists a group-current key at index i and
 *   the host holds a signature by that index-i key on that same event that verifies. That is proof of possession
 *   at the time the member used the key, and the KEL chain ties that event to the member's current keys, so a
 *   member that rotated its own identifier ahead of the group is still recognised.
 */
function provesGroupKeyControl(envelope: QueryEnvelope, member: Kever, group: Kever, db: Baser): boolean {
  const groupKeys = new Set(group.verfers.map((verfer) => verfer.qb64));
  const signedPoll = (envelope.sigers ?? []).some((siger) => {
    const verfer = member.verfers[siger.index];
    return !!verfer && groupKeys.has(verfer.qb64) && verfer.verify(siger.raw, envelope.serder.raw);
  });
  if (signedPoll) return true;
  for (const [, said] of db.getKelItemIter(member.pre)) {
    const event = db.getEvtSerder(member.pre, said);
    if (!event?.estive) continue;
    const verfers = event.verfers;
    for (const siger of db.sigs.get(dgKey(member.pre, said))) {
      const verfer = verfers[siger.index];
      if (verfer && groupKeys.has(verfer.qb64) && verfer.verify(siger.raw, event.raw)) return true;
    }
  }
  return false;
}

/** The indexed signatures on `envelope` that verify against `kever`'s current keys meet its signing threshold. */
function satisfiesThreshold(envelope: QueryEnvelope, kever: Kever): boolean {
  const indices = new Set<number>();
  for (const siger of envelope.sigers ?? []) {
    const verfer = kever.verfers[siger.index];
    if (verfer && verfer.verify(siger.raw, envelope.serder.raw)) indices.add(siger.index);
  }
  return kever.tholder?.satisfy([...indices]) ?? false;
}

/** Return the reply destination derived from one normalized query envelope. */
function queryReplyDest(envelope: QueryEnvelope): string | null {
  return queryRequester(envelope);
}

function parseQueryOrdinal(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "bigint") {
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : null;
  }
  if (typeof value !== "string" || !/^[0-9a-f]+$/iu.test(value)) {
    return null;
  }
  const parsed = Number.parseInt(value, 16);
  return Number.isNaN(parsed) ? null : parsed;
}

/** The event a settled decision is about, for the log; a rejected one is not named by its decision. */
function decisionSaid(decision: KeverDecision): string | null {
  switch (decision.kind) {
    case "accept":
      return decision.transition.said;
    case "duplicate":
      return decision.log?.serder.said ?? null;
    case "escrow":
      return decision.instruction.said;
    case "reject":
      return null;
  }
}

/** Log a message no processor can act on, as KERIpy's habitats log its `invalid` cue. */
function logInvalid({ said, ilk, route }: SerderKERI, reason: string): void {
  consoleLogger.info("Invalid message", { said, ilk, route, reason });
}
