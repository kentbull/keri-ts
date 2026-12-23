import {
  type AttachmentGroup,
  BlindState,
  BoundState,
  type CesrFrame,
  Cigar,
  concatBytes,
  Counter,
  Dater,
  Diger,
  FirstSeen,
  type GroupEntry,
  Ilks,
  isCounterGroupLike,
  isGroupTuple,
  Labeler,
  Noncer,
  NumberPrimitive,
  parseBytes,
  parseSerder,
  Prefixer,
  SealEvent,
  SealKind,
  SealSource,
  SerderACDC,
  SerderKERI,
  Siger,
  type Smellage,
  Texter,
  TypeMedia,
  Verfer,
  Verser,
  type Versionage,
} from "cesr-ts";
import type { Operation } from "npm:effection@^3.6.0";
import type { RegistryObserver, RegistryObserverDecision } from "../../acdc/observing.ts";
import {
  KeriDispatchEnvelope,
  PathedMaterialGroup,
  TransIdxSigGroup,
  TransLastIdxSigGroup,
  TransReceiptQuadruple,
} from "../../core/dispatch.ts";
import { ValidationError } from "../../core/errors.ts";
import { nestedIpexRoute, supportsNestedExchange } from "../../core/exchange/protocol-exchanging.ts";
import { Kevery, type QueryEnvelope } from "../../core/kel/eventing.ts";
import type { KeverDecision, QueryProcessDecision } from "../../core/kel/kever-decisions.ts";
import { type KramRefusal } from "../../core/mailbox/kraming.ts";
import { serializeMessage } from "../../core/protocol-serialization.ts";
import { type ReplyProcessDecision, Revery } from "../../core/routing.ts";
import { readPrefixer } from "../../core/wire-fields.ts";
import type { TelProcessDecision, Tevery } from "../../vdr/eventing.ts";
import type { Verifier, VerifierDecision } from "../credentials/verifying.ts";
import type { ExchangeDecision } from "../exchanges/exchanging.ts";

/** Parsed input awaits exchange handlers; semantic owners commit evidence before publishing acceptance. */
export interface ExchangerLike {
  /** Resolve after signature admission and its required storage/handler effects finish. */
  processEvent(args: {
    serder: SerderKERI;
    tsgs: TransIdxSigGroup[];
    cigars: Cigar[];
    ptds: PathedMaterialGroup[];
    gvrsn?: Versionage;
    /** Receipt-time unresolved foreign last references are not current proof. */
    unresolvedLast?: readonly Prefixer[];
    /** Source and last-establishment factors retain their own proof ownership. */
    sscs?: readonly SealSource[];
    sourceSeals?: readonly SealEvent[];
    lsgs?: readonly TransLastIdxSigGroup[];
    /** Ordered ordinary ESSR fragments. */
    essrs?: readonly Texter[];
    /** Borrowed parent-owned descendants for a supported route. */
    nests?: readonly CesrFrame[];
    /** Hosted endpoint that received this message, independent of its claimed sender. */
    mailboxAid?: string | null;
    /** Receiver-observed time supplied by local intake, independent of signed wire. */
    receiverTime?: string;
    /** Retained history from a finite local import, admitted without KRAM (`DispatchOptions.retained`). */
    retained?: boolean;
  }): Operation<void | ExchangeDecision>;
}

export interface TelDispatchArgs {
  serder: SerderKERI;
  seqner: SealSource["s"] | null;
  saider: SealSource["d"] | null;
  attachmentGroups: readonly AttachmentGroup[];
  local: boolean;
  sigers: Siger[];
  wigers: Siger[];
  cigars: Cigar[];
  trqs: TransReceiptQuadruple[];
  tsgs: TransIdxSigGroup[];
  ssgs: TransLastIdxSigGroup[];
  frcs: FirstSeen[];
  sscs: SealSource[];
  tdcs: SealKind[];
}

export interface AcdcDispatchArgs {
  serder: SerderACDC;
  prefixer: SealEvent["i"] | null;
  seqner: SealEvent["s"] | null;
  saider: SealEvent["d"] | null;
  attachmentGroups: readonly AttachmentGroup[];
  local: boolean;
  ptds: PathedMaterialGroup[];
  /** Ordered ordinary ESSR fragments carried alongside credential attachments. */
  essrs?: readonly Texter[];
  ssts: SealEvent[];
  bsqs: BlindState[];
  bsss: BoundState[];
  tmqs: TypeMedia[];
}

/** A normal refusal before route processing; a parsed message is not accepted. */
export interface MessageDropDecision {
  kind: "drop";
  reason:
    | "deniedSender"
    | "senderNotAllowed"
    | "missingAuthentication"
    | "unsupportedRoute"
    | "invalidQuery"
    | "unusableKey"
    | "missingProcessor"
    | "referenceStub"
    | "invalidMessage";
  /** Why validation refused an already-extracted message; present only for `invalidMessage`. */
  detail?: string;
}

/** Route-specific results remain distinct from pre-dispatch refusal and unreported outcomes. */
export type DispatchDecision =
  | KeverDecision
  | TelProcessDecision
  | VerifierDecision
  | RegistryObserverDecision
  | QueryProcessDecision
  | ReplyProcessDecision
  | ExchangeDecision
  | MessageDropDecision
  | KramRefusal
  | void;

/**
 * Caller-owned auxiliary query receiver, analogous to KERIpy's Kevery.qvy.
 * Sender policy and optional KRAM run first. The receiver independently checks
 * complete signature evidence and its approved operation scope; dispatch alone
 * grants no authority. It borrows the full envelope during this synchronous call.
 */
export interface AuxiliaryQueryProcessor {
  /** Concrete custom query route selected by composition before any replay-cache admission. */
  readonly resource: string;
  /**
   * Overrides the single-`resource` check for receivers that own several routes or identifiers.
   * Evaluated before KRAM, so a refused query leaves no cache state, as for a missing receiver.
   */
  claims?(serder: SerderKERI): boolean;
  /**
   * Keep a claimed query whose signer's key state would have to be fetched first. True when it was kept, and then KRAM
   * never sees it and asks for nothing.
   */
  holdUnread?(envelope: KeriDispatchEnvelope): boolean;
  /**
   * Whether an identical copy of a query or reply that KRAM accepted before is dispatched again instead of being a replay.
   */
  takesRepeat?(serder: SerderKERI): boolean;
  /**
   * Whether the date of a query or reply is inside a window its receiver keeps itself, such as the life of the exchange
   * it names. KRAM then does not refuse it for its age.
   */
  hasOwnWindow?(serder: SerderKERI): boolean;
  processQuery(envelope: KeriDispatchEnvelope): DispatchDecision;
}

/**
 * Convert one or more already-parsed CESR frames into KERI dispatch envelopes.
 *
 * Architectural rule:
 * - CESR parsing belongs to the buffered finite CESR decoder
 * - KERI normalization belongs here
 * - routing into `Revery` / `Kevery` / `Exchanger` happens separately via
 *   `dispatchEnvelope(...)`
 */
export function envelopesFromFrames(
  frames: readonly CesrFrame[],
  local = false,
): KeriDispatchEnvelope[] {
  return frames.map((frame) => envelopeFromFrame(frame, local));
}

/** The processed envelope and its exact decision; KRAM may combine earlier proof records. */
export interface DispatchResult {
  envelope: KeriDispatchEnvelope;
  decision: DispatchDecision;
}

/**
 * Route one already-parsed KERI dispatch envelope into the established
 * `Revery` / `Kevery` / `Exchanger` architecture.
 * Return ordinary buffered evidence and its decision to the application owner.
 *
 * @param envelope Parsed body and its exact attachment evidence.
 * @param revery Borrowed reply-route verifier.
 * @param kevery Input KEL processor for this dispatch.
 * @param exchanger Optional exchange processor; absent exchange support remains explicit.
 * @param tevery Optional legacy TEL processor.
 * @param verifier Optional credential processor.
 * @param mailboxAid Receiving hosted endpoint provenance, distinct from claimed sender.
 * @param messageKevery Authoritative shared message-policy/KRAM processor when distinct from input Kevery.
 * @param registry V2 registry intake over accepted public KEL state, without requiring a local alias.
 * @param qvy Optional auxiliary query owner; receives full evidence after v2 message admission.
 * @param retained Whether this is retained history from a finite local import (`DispatchOptions.retained`): a v2
 *   `exn`/`xip` then skips KRAM intake and reaches the Exchanger marked retained. Network intake never sets it.
 * @returns The processed envelope and protocol-specific decision data.
 * @throws Unsupported input and infrastructure/handler failures follow their owning processor contracts.
 */
export function* dispatchEnvelope(
  envelope: KeriDispatchEnvelope,
  revery: Revery,
  kevery: Kevery,
  exchanger?: ExchangerLike,
  tevery?: Tevery,
  verifier?: Verifier,
  mailboxAid?: string | null,
  /** Long-lived v2 message policy/KRAM owner; input-specific Kevery handles KEL and legacy traffic. */
  messageKevery: Kevery = kevery,
  registry?: RegistryObserver,
  qvy?: AuxiliaryQueryProcessor,
  retained = false,
): Operation<DispatchResult> {
  const serder = envelope.serder as SerderKERI | SerderACDC;
  if (serder instanceof SerderACDC) {
    // Historical upd bytes remain decodable, but cannot enter live registry processing.
    if (serder.ilk === Ilks.upd) return { envelope, decision: { kind: "reject", reason: "event" } };
    if (serder.ilk === Ilks.rip || serder.ilk === Ilks.bup) {
      return {
        envelope,
        decision: registry?.processEvent(serder, {
          sscs: envelope.sscs,
          ssts: envelope.ssts,
          bsqs: envelope.bsqs,
          bsss: envelope.bsss,
        })
          ?? { kind: "drop", reason: "missingProcessor" },
      };
    }
    return {
      envelope,
      decision: serder.ilk === null ? verifier?.processACDC(acdcEnvelopeFromDispatch(envelope, serder)) : undefined,
    };
  }

  if (
    serder.pvrsn.major >= 2
    && [Ilks.qry, Ilks.rpy, Ilks.exn, Ilks.xip, Ilks.pro, Ilks.bar].some((ilk) => ilk === serder.ilk)
  ) {
    return yield* dispatchMessage(envelope, revery, messageKevery, exchanger, tevery, mailboxAid, qvy, retained);
  }

  switch (serder.ilk) {
    case Ilks.rpy:
      return {
        envelope,
        decision: revery.processReply({
          serder,
          cigars: envelope.cigars,
          tsgs: envelope.tsgs,
          attachments: envelope,
        }),
      };
    case Ilks.qry:
      if (["tels", "tsn"].includes(serder.route ?? "")) {
        return { envelope, decision: dispatchTelQuery(queryEnvelopeFromDispatch(envelope), tevery) };
      }
      return { envelope, decision: kevery.processQuery(queryEnvelopeFromDispatch(envelope)) };
    case Ilks.rct:
      kevery.processReceipt(envelope);
      break;
    case Ilks.exn:
      // Frozen legacy intake requires a signature group even though the EXN kernel accepts source seals.
      if (serder.pvrsn.major === 1 && !envelope.tsgs.length && !envelope.cigars.length) break;
      if (exchanger) {
        return { envelope, decision: yield* dispatchExchange(envelope, exchanger, mailboxAid) };
      }
      break;
    case Ilks.vcp:
    case Ilks.vrt:
    case Ilks.iss:
    case Ilks.rev:
    case Ilks.bis:
    case Ilks.brv:
      return { envelope, decision: tevery?.processEvent(telEnvelopeFromDispatch(envelope, serder)) };
    case Ilks.icp:
    case Ilks.dip:
    case Ilks.rot:
    case Ilks.drt:
    case Ilks.ixn: {
      const decision = kevery.processEvent(envelope);
      if (decision.kind === "accept" || decision.kind === "duplicate") {
        kevery.processAttachedReceiptCouples({
          serder,
          cigars: envelope.cigars,
          firner: envelope.lastFrc?.f,
          local: envelope.local,
        });
        kevery.processAttachedReceiptQuadruples({
          serder,
          trqs: envelope.trqs,
          firner: envelope.lastFrc?.f,
          local: envelope.local,
        });
        kevery.processAttachedReceiptGroups({
          serder,
          tsgs: envelope.tsgs,
          firner: envelope.lastFrc?.f,
          local: envelope.local,
        });
      }
      return { envelope, decision };
    }
    default:
      break;
  }
  return { envelope, decision: undefined };
}

/** Query routes the built-in processors answer; every other route belongs to the auxiliary receiver. */
const BUILT_IN_QUERY_ROUTES: readonly string[] = ["logs", "ksn", "mbx", "tels", "tsn"];

/**
 * processMsg boundary: sender policy precedes optional KRAM and proof
 * prerequisites and delegation. Downstream processors authenticate their own
 * evidence; this layer borrows the envelope and never owns its payloads.
 * A retained exchange (finite local import) skips only the KRAM step.
 */
function* dispatchMessage(
  envelope: KeriDispatchEnvelope,
  revery: Revery,
  kevery: Kevery,
  exchanger: ExchangerLike | undefined,
  tevery: Tevery | undefined,
  mailboxAid?: string | null,
  qvy?: AuxiliaryQueryProcessor,
  retained = false,
): Operation<DispatchResult> {
  const serder = envelope.serder;
  const sender = serder.pre;
  if (sender !== null) {
    if (kevery.denyList.has(sender)) return { envelope, decision: { kind: "drop", reason: "deniedSender" } };
    if (kevery.allowList.size && !kevery.allowList.has(sender)) {
      return { envelope, decision: { kind: "drop", reason: "senderNotAllowed" } };
    }
  }
  const isAuxiliary = serder.ilk === "qry" && !BUILT_IN_QUERY_ROUTES.includes(serder.route ?? "");
  if (isAuxiliary && !(qvy?.claims ? qvy.claims(serder) : qvy?.resource === serder.route)) {
    return { envelope, decision: { kind: "drop", reason: "missingProcessor" } };
  }
  if (isAuxiliary && qvy?.holdUnread?.(envelope)) return { envelope, decision: { kind: "accept" } };
  const isExchangePart = isAuxiliary || serder.ilk === "rpy";
  const allowance = {
    takesRepeat: isExchangePart && qvy?.takesRepeat?.(serder) === true,
    hasOwnWindow: isExchangePart && qvy?.hasOwnWindow?.(serder) === true,
  };
  // Retained history was KRAM-admitted where it was first received; its window here has passed by design. Queries
  // and replies are never retained history and always pass KRAM.
  const history = retained && (serder.ilk === Ilks.exn || serder.ilk === Ilks.xip);
  const result = history ? undefined : kevery.kramer?.intake(envelope, allowance);
  if (result && result.kind !== "ready") return { envelope, decision: result };
  const ready = result?.kind === "ready" ? result.envelope : envelope;
  const decision = yield* dispatchReadyMessage(
    ready,
    revery,
    kevery,
    exchanger,
    tevery,
    mailboxAid,
    result?.kind === "ready" ? result.receiverTime : undefined,
    qvy,
    history,
  );
  return { envelope: ready, decision };
}

/** Delegate accepted evidence; downstream processors verify their own proof owners. */
function* dispatchReadyMessage(
  envelope: KeriDispatchEnvelope,
  revery: Revery,
  kevery: Kevery,
  exchanger: ExchangerLike | undefined,
  tevery: Tevery | undefined,
  mailboxAid?: string | null,
  receiverTime?: string,
  qvy?: AuxiliaryQueryProcessor,
  retained = false,
): Operation<DispatchDecision> {
  const serder = envelope.serder;
  switch (serder.ilk) {
    case Ilks.qry: {
      if (qvy && !BUILT_IN_QUERY_ROUTES.includes(serder.route ?? "")) {
        if (!envelope.sigers.length && !envelope.ssgs.length && !envelope.tsgs.length && !envelope.cigars.length) {
          return { kind: "drop", reason: "missingAuthentication" };
        }
        return qvy.processQuery(envelope);
      }
      const query = queryEnvelopeFromDispatch(envelope);
      if (!query.source && !query.cigars?.length) return { kind: "drop", reason: "missingAuthentication" };
      if (["logs", "ksn", "mbx"].includes(serder.route ?? "")) return kevery.processQuery(query);
      if (serder.route === "tels" || serder.route === "tsn") {
        return dispatchTelQuery(query, tevery);
      }
      return { kind: "drop", reason: "unsupportedRoute" };
    }
    case Ilks.rpy:
      if (!envelope.cigars.length && !envelope.tsgs.length) return { kind: "drop", reason: "missingAuthentication" };
      return revery.processReply({ serder, cigars: envelope.cigars, tsgs: envelope.tsgs, attachments: envelope });
    case Ilks.xip:
    case Ilks.exn:
      if (!envelope.cigars.length && !envelope.tsgs.length && !envelope.sscs.length && !envelope.ssts.length) {
        return { kind: "drop", reason: "missingAuthentication" };
      }
      if (!exchanger) return { kind: "drop", reason: "missingProcessor" };
      return yield* dispatchExchange(envelope, exchanger, mailboxAid, receiverTime, retained);
    default:
      // processPro/processBar remain pass stubs at the selected reference.
      return { kind: "drop", reason: "referenceStub" };
  }
}

/** Both body versions preserve requester prerequisites and the TEL owner's typed refusal. */
function dispatchTelQuery(query: QueryEnvelope, tevery: Tevery | undefined): void | MessageDropDecision {
  if (!query.source && !query.cigars?.length) return { kind: "drop", reason: "missingAuthentication" };
  if (!tevery) return { kind: "drop", reason: "missingProcessor" };
  return tevery.processQuery(query);
}

/** Await the route owner while preserving parent, child and mailbox provenance. */
function* dispatchExchange(
  envelope: KeriDispatchEnvelope,
  exchanger: ExchangerLike,
  mailboxAid?: string | null,
  receiverTime?: string,
  retained = false,
): Operation<void | ExchangeDecision> {
  return yield* exchanger.processEvent({
    serder: envelope.serder,
    tsgs: envelope.tsgs,
    sscs: envelope.sscs,
    sourceSeals: envelope.ssts,
    lsgs: envelope.ssgs,
    unresolvedLast: envelope.unresolvedLast,
    cigars: envelope.cigars,
    ptds: envelope.ptds,
    essrs: envelope.essrs,
    gvrsn: envelope.gvrsn,
    nests: envelope.nests,
    mailboxAid,
    receiverTime,
    ...(retained ? { retained } : {}),
  });
}

function telEnvelopeFromDispatch(
  envelope: KeriDispatchEnvelope,
  serder: SerderKERI,
): TelDispatchArgs {
  const source = envelope.lastSsc;
  return {
    serder,
    seqner: source?.s ?? null,
    saider: source?.d ?? null,
    attachmentGroups: envelope.attachmentGroups,
    local: envelope.local,
    sigers: [...envelope.sigers],
    wigers: [...envelope.wigers],
    cigars: [...envelope.cigars],
    trqs: [...envelope.trqs],
    tsgs: [...envelope.tsgs],
    ssgs: [...envelope.ssgs],
    frcs: [...envelope.frcs],
    sscs: [...envelope.sscs],
    tdcs: [...envelope.tdcs],
  };
}

function acdcEnvelopeFromDispatch(
  envelope: KeriDispatchEnvelope,
  serder: SerderACDC,
): AcdcDispatchArgs {
  const source = envelope.lastSst;
  return {
    serder,
    prefixer: source?.i ?? null,
    seqner: source?.s ?? null,
    saider: source?.d ?? null,
    attachmentGroups: envelope.attachmentGroups,
    local: envelope.local,
    ptds: [...envelope.ptds],
    essrs: envelope.essrs,
    ssts: [...envelope.ssts],
    bsqs: [...envelope.bsqs],
    bsss: [...envelope.bsss],
    tmqs: [...envelope.tmqs],
  };
}

function smellageFromMessage(message: CesrFrame): Smellage {
  return {
    proto: message.body.proto,
    pvrsn: message.body.pvrsn,
    kind: message.body.kind,
    size: message.body.size,
    gvrsn: message.body.gvrsn,
  };
}

/** Require the primitive role promised by the parser graph at the public frame boundary. */
function primitive<T>(entry: GroupEntry | undefined, Type: new(...args: any[]) => T): T {
  if (!(entry instanceof Type)) throw new TypeError(`Expected parsed ${Type.name}`);
  return entry;
}

/** Read a nested signature list without decoding its bytes again. */
function signatureTuple(entry: GroupEntry | undefined): Siger[] {
  if (!entry || !isGroupTuple(entry)) throw new TypeError("Expected signature tuple");
  return entry.map((item) => primitive(item, Siger));
}

/** Collect already hydrated attachment values into the runtime envelope. */
function collectAttachments(group: AttachmentGroup, envelope: KeriDispatchEnvelope): void {
  switch (group.name) {
    case "AttachmentGroup":
    case "BigAttachmentGroup":
    case "BodyWithAttachmentGroup":
    case "BigBodyWithAttachmentGroup":
      for (const item of group.items) {
        if (isCounterGroupLike(item)) collectAttachments(item, envelope);
      }
      return;
    case "ControllerIdxSigs":
    case "BigControllerIdxSigs":
    case "WitnessIdxSigs":
    case "BigWitnessIdxSigs": {
      const target = group.name.includes("Witness") ? envelope.wigers : envelope.sigers;
      for (const item of group.items) {
        target.push(...(isGroupTuple(item) ? signatureTuple(item) : [primitive(item, Siger)]));
      }
      return;
    }
    case "NonTransReceiptCouples":
    case "BigNonTransReceiptCouples":
      for (const item of group.items) {
        if (!isGroupTuple(item) || item.length !== 2) throw new TypeError("Expected receipt couple");
        const verfer = primitive(item[0], Verfer);
        const cigar = primitive(item[1], Cigar);
        // Attach verifier context from the couple; copying a Matter instance does not decode bytes.
        envelope.cigars.push(new Cigar(cigar, verfer));
      }
      return;
    // Historical protocol v1 receipt tuples remain valid; v2 -N means nonce seals.
    case "TransReceiptQuadruples":
      for (const item of group.items) {
        if (!isGroupTuple(item) || item.length !== 4) throw new TypeError("Expected TransReceiptQuadruples tuple");
        envelope.trqs.push(TransReceiptQuadruple.fromTuple([
          primitive(item[0], Prefixer),
          primitive(item[1], NumberPrimitive),
          primitive(item[2], Diger),
          primitive(item[3], Siger),
        ]));
      }
      return;
    case "TransIdxSigGroups":
    case "BigTransIdxSigGroups":
      for (const item of group.items) {
        if (!isGroupTuple(item) || item.length !== 4) throw new TypeError("Expected TransIdxSigGroups tuple");
        envelope.tsgs.push(TransIdxSigGroup.fromTuple([
          primitive(item[0], Prefixer),
          primitive(item[1], NumberPrimitive),
          primitive(item[2], Diger),
          signatureTuple(item[3]),
        ]));
      }
      return;
    case "TransLastIdxSigGroups":
    case "BigTransLastIdxSigGroups":
      for (const item of group.items) {
        if (!isGroupTuple(item) || item.length !== 2) throw new TypeError("Expected TransLastIdxSigGroups tuple");
        envelope.ssgs.push(TransLastIdxSigGroup.fromTuple([
          primitive(item[0], Prefixer),
          signatureTuple(item[1]),
        ]));
      }
      return;
    case "FirstSeenReplayCouples":
    case "BigFirstSeenReplayCouples":
      for (const item of group.items) {
        if (!isGroupTuple(item) || item.length !== 2) throw new TypeError("Expected FirstSeenReplayCouples tuple");
        envelope.frcs.push(FirstSeen.fromTuple([
          primitive(item[0], NumberPrimitive),
          primitive(item[1], Dater),
        ]));
      }
      return;
    case "SealSourceCouples":
    case "BigSealSourceCouples":
      for (const item of group.items) {
        if (!isGroupTuple(item) || item.length !== 2) throw new TypeError("Expected SealSourceCouples tuple");
        envelope.sscs.push(SealSource.fromTuple([
          primitive(item[0], NumberPrimitive),
          primitive(item[1], Diger),
        ]));
      }
      return;
    case "SealSourceTriples":
    case "BigSealSourceTriples":
      for (const item of group.items) {
        if (!isGroupTuple(item) || item.length !== 3) throw new TypeError("Expected SealSourceTriples tuple");
        envelope.ssts.push(SealEvent.fromTuple([
          primitive(item[0], Prefixer),
          primitive(item[1], NumberPrimitive),
          primitive(item[2], Diger),
        ]));
      }
      return;
    case "TypedDigestSealCouples":
    case "BigTypedDigestSealCouples":
      for (const item of group.items) {
        if (!isGroupTuple(item) || item.length !== 2) throw new TypeError("Expected TypedDigestSealCouples tuple");
        envelope.tdcs.push(SealKind.fromTuple([
          primitive(item[0], Verser),
          primitive(item[1], Noncer),
        ]));
      }
      return;
    case "BlindedStateQuadruples":
    case "BigBlindedStateQuadruples":
      for (const item of group.items) {
        if (!isGroupTuple(item) || item.length !== 4) throw new TypeError("Expected BlindedStateQuadruples tuple");
        envelope.bsqs.push(BlindState.fromTuple([
          new Noncer(primitive(item[0], Diger)),
          primitive(item[1], Noncer),
          primitive(item[2], Noncer),
          primitive(item[3], Labeler),
        ]));
      }
      return;
    case "BoundStateSextuples":
    case "BigBoundStateSextuples":
      for (const item of group.items) {
        if (!isGroupTuple(item) || item.length !== 6) throw new TypeError("Expected BoundStateSextuples tuple");
        envelope.bsss.push(BoundState.fromTuple([
          new Noncer(primitive(item[0], Diger)),
          primitive(item[1], Noncer),
          primitive(item[2], Noncer),
          primitive(item[3], Labeler),
          primitive(item[4], NumberPrimitive),
          primitive(item[5], Noncer),
        ]));
      }
      return;
    case "TypedMediaQuadruples":
    case "BigTypedMediaQuadruples":
      for (const item of group.items) {
        if (!isGroupTuple(item) || item.length !== 4) throw new TypeError("Expected TypedMediaQuadruples tuple");
        envelope.tmqs.push(TypeMedia.fromTuple([
          new Noncer(primitive(item[0], Diger)),
          primitive(item[1], Noncer),
          primitive(item[2], Labeler),
          primitive(item[3], Texter),
        ]));
      }
      return;
    case "PathedMaterialCouples":
    case "BigPathedMaterialCouples":
      envelope.ptds.push(PathedMaterialGroup.fromRaw(group.raw));
      return;
    default:
      return;
  }
}

/**
 * Whether a frame carries nested messages that no completed consumer owns.
 *
 * Only supported exchange routes, IPEX disclosure `xip`s and the v2 Unblind query retain parent-owned children; any
 * other frame with children is unsupported input. A remote frame is refused as one invalid message
 * (`ProtocolProcessor.dispatch`); {@link envelopeFromFrame} refuses it with a `ValidationError`.
 */
export function hasUnsupportedNests(message: CesrFrame): boolean {
  if (!message.nests?.length) return false;
  const route = String(message.body.ked?.r ?? "");
  const unblindQuery = message.body.ilk === "qry" && message.body.pvrsn.major === 2 && route === "/ipex/unblind";
  return !unblindQuery && (
    (message.body.ilk !== "exn" && !(message.body.ilk === "xip" && nestedIpexRoute(route)))
    || !supportsNestedExchange(route, message.body.pvrsn.major)
  );
}

/**
 * Project one complete frame for message routing without an intermediate event array.
 *
 * Only completed consumers may retain parent-owned children through normalization. A frame with children no consumer
 * owns is usually a remote child nested inside a parent (a BUP inside an Unblind query, an event inside a multisig or
 * IPEX exchange): it is refused with a `ValidationError`, which the parent's processor reports as its own typed
 * refusal (an invalid-message drop, a rejected escrow row), never a fault that ends the runtime.
 */
export function envelopeFromFrame(
  message: CesrFrame,
  local = false,
): KeriDispatchEnvelope {
  if (hasUnsupportedNests(message)) {
    throw new ValidationError(
      `KERI runtime normalization does not yet support nested message trees (${message.body.ilk ?? "unknown"} frame).`,
    );
  }
  const serder = (message.body instanceof SerderKERI || message.body instanceof SerderACDC)
    ? message.body as SerderKERI
    : parseSerder(message.body.raw, smellageFromMessage(message)) as SerderKERI;
  const envelope = new KeriDispatchEnvelope({
    serder,
    attachmentGroups: message.attachments,
    essrs: message.essrs,
    gvrsn: message.gvrsn,
    nests: message.nests,
    local,
  });
  for (const group of message.attachments) {
    collectAttachments(group, envelope);
  }
  return envelope;
}

/** Own an auxiliary query's normalized full proof and public nested evidence beyond synchronous intake. */
export function copyAuxiliaryQuery(envelope: KeriDispatchEnvelope): KeriDispatchEnvelope {
  const version = envelope.gvrsn ?? envelope.serder.gvrsn ?? envelope.serder.pvrsn;
  const copyFrame = (
    body: SerderKERI | SerderACDC,
    groups: readonly AttachmentGroup[],
    genus: Versionage,
    nests: readonly CesrFrame[],
  ): CesrFrame => {
    const frame = parseBytes(concatBytes(
      Counter.makeGVC(genus),
      body.raw,
      Counter.enclose({
        code: "AttachmentGroup",
        version: genus,
        qb64: concatBytes(...groups.map(group => group.raw)),
      }),
    ))[0];
    frame.nests = nests.map(child =>
      copyFrame(
        child.body as SerderKERI | SerderACDC,
        child.attachments,
        child.gvrsn ?? genus,
        child.nests ?? [],
      )
    );
    return frame;
  };
  const copied = envelopeFromFrame(
    copyFrame(envelope.serder, envelope.attachmentGroups, version, envelope.nests),
    envelope.local,
  );
  // One-key raw/last-establishment proofs remain in the copied groups. KRAM's
  // completed multi-key TSG may include earlier inputs, so copy that normalized proof too.
  const normalized = envelopeFromFrame(
    parseBytes(serializeMessage(envelope.serder, {
      tsgs: envelope.tsgs,
      gvrsn: version,
      genusify: true,
    }))[0],
  );
  copied.tsgs.splice(0, copied.tsgs.length, ...normalized.tsgs);
  return copied;
}

/**
 * Serialize an auxiliary query without nested evidence so a later process can rebuild it: its own frame with
 * every attachment group (plus `children`, nested evidence already encoded as counted frames), then the
 * normalized proof KRAM may have completed from earlier inputs.
 */
export function auxiliaryQueryWire(envelope: KeriDispatchEnvelope, children: readonly Uint8Array[] = []): Uint8Array {
  const version = envelope.gvrsn ?? envelope.serder.gvrsn ?? envelope.serder.pvrsn;
  const frame = concatBytes(
    Counter.makeGVC(version),
    envelope.serder.raw,
    Counter.enclose({
      code: "AttachmentGroup",
      version,
      qb64: concatBytes(...envelope.attachmentGroups.map(group => group.raw), ...children),
    }),
  );
  const proof = serializeMessage(envelope.serder, { tsgs: envelope.tsgs, gvrsn: version, genusify: true });
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, frame.length);
  return concatBytes(size, frame, proof);
}

/** Rebuild the envelope {@link auxiliaryQueryWire} serialized. */
export function restoreAuxiliaryQuery(wire: Uint8Array, local = false): KeriDispatchEnvelope {
  const length = new DataView(wire.buffer, wire.byteOffset, 4).getUint32(0);
  const restored = envelopeFromFrame(parseBytes(wire.slice(4, 4 + length))[0], local);
  const normalized = envelopeFromFrame(parseBytes(wire.slice(4 + length))[0]);
  restored.tsgs.splice(0, restored.tsgs.length, ...normalized.tsgs);
  return restored;
}

/** Normalize the actual query endorsements for ingress and per-request authorization. */
export function queryEnvelopeFromDispatch(
  envelope: KeriDispatchEnvelope,
): QueryEnvelope {
  const lastSsg = envelope.ssgs.at(-1);
  // V2 processMsg falls back to the claimed sender only when raw sigers exist.
  // A claimed sender that is not a prefix authenticates nothing; the query is then refused as unauthenticated.
  const rawSource = !lastSsg && envelope.serder.pvrsn.major >= 2 && envelope.sigers.length
    ? readPrefixer(envelope.serder.pre) ?? undefined
    : undefined;
  return {
    serder: envelope.serder,
    gvrsn: envelope.gvrsn,
    source: lastSsg?.prefixer ?? rawSource,
    sigers: lastSsg ? [...lastSsg.sigers] : rawSource ? [...envelope.sigers] : [],
    cigars: [...envelope.cigars],
  };
}
