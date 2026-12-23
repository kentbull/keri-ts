import type { Dater, Diger, FirstSeen, SealEvent, SealSource, SerderKERI, Siger } from "cesr-ts";
import { consoleLogger, type Logger } from "../logger.ts";
import type { KeyStateRecord } from "../records.ts";
import type { AnswerRequest, QueryRequest, StreamRequest } from "../requests.ts";

/** Escrow bucket names used by typed KEL validation decisions. */
export type EscrowKind =
  | "ooo"
  | "partialSigs"
  | "partialWigs"
  | "partialDels"
  | "delegables"
  | "duplicitous"
  | "misfit"
  | "queryNotFound";

/** Duplicate acceptance categories that remain non-fatal to processing. */
export type DuplicateKind = "sameSaid" | "lateAttachments";

/** Rejection categories for events that are invalid rather than repairable. */
export type RejectKind =
  | "invalidPre"
  | "invalidIlk"
  | "invalidSn"
  | "invalidPriorDigest"
  | "invalidThreshold"
  | "invalidWitnessSet"
  | "invalidWitnessThreshold"
  | "nontransferableViolation"
  | "estOnlyViolation"
  | "invalidRecovery"
  | "delegationPolicyViolation"
  | "invalidDelegation"
  /** A remote field value does not decode as its type (a junk key, digest, witness, threshold or delegator). */
  | "malformedField"
  | "unsupported"
  | "stale";

/** Durable event/log material shared by accept, duplicate, and escrow flows. */
export interface KELEventState {
  serder: SerderKERI;
  sigers: readonly Siger[];
  wigers: readonly Siger[];
  wits?: readonly string[];
  first?: boolean;
  frc?: FirstSeen | null;
  sourceSeal?: SealSource | SealEvent | null;
  local: boolean;
}

/** Validated attachment result reused by event-acceptance plans. */
export interface VerifiedAttachments {
  sigers: readonly Siger[];
  wigers: readonly Siger[];
  wits: readonly string[];
  delpre?: string | null;
  sourceSeal?: SealSource | SealEvent | null;
}

/** Accepted-state transition assembled during non-mutating event evaluation. */
export interface KeverTransition {
  mode: "create" | "update";
  acceptKind: "inception" | "update" | "recovery";
  pre: string;
  said: string;
  sn: number;
  state: KeyStateRecord;
  log: KELEventState;
}

/** Idempotent logging plan used when duplicates arrive with late attachments. */
export interface DuplicateLogPlan extends KELEventState {}

/** Escrow instruction produced by typed validation decisions. */
export interface EscrowInstruction {
  escrow: EscrowKind;
  pre: string;
  said: string;
  sn: number;
  log: KELEventState;
  existingEscrow?: EscrowKind;
}

/** Attachment validation variant for verified material. */
export interface AttachmentVerified {
  kind: "verified";
  attachments: VerifiedAttachments;
}

/** Attachment validation variant for repairable escrow outcomes. */
export interface AttachmentEscrow {
  kind: "escrow";
  reason: EscrowKind;
  message: string;
  instruction: EscrowInstruction;
  /** Whom to ask for the missing evidence. */
  queries?: readonly QueryRequest[];
}

/** Attachment validation variant for terminal rejection outcomes. */
export interface AttachmentReject {
  kind: "reject";
  code: RejectKind;
  message: string;
}

/** Repair of one accepted delegation hint discovered during validation, applied by Kevery. */
export interface DelegationSourceRepair {
  pre: string;
  said: string;
  /** Null removes a broken hint; otherwise retain the discovered authorizing event. */
  sourceSeal: SealSource | null;
}

/** What validation found beside its verdict. */
export interface ValidationFindings {
  /** Delegation hints to repair. */
  sourceSealRepairs?: readonly DelegationSourceRepair[];
  /** Key indices whose remotely sent signatures belong to local members of the group, and were not counted. */
  remoteMembered?: readonly number[];
}

/** Result of attachment validation prior to full event-state acceptance. */
export type AttachmentDecision = (AttachmentVerified | AttachmentEscrow | AttachmentReject) & ValidationFindings;

/** Top-level kever decision variant for accepted transitions. */
export interface KeverAccept {
  kind: "accept";
  transition: KeverTransition;
}

/** Top-level kever decision variant for duplicate events. */
export interface KeverDuplicate {
  kind: "duplicate";
  duplicate: DuplicateKind;
  log?: DuplicateLogPlan;
}

/** Top-level kever decision variant for escrow outcomes. */
export interface KeverEscrow {
  kind: "escrow";
  reason: EscrowKind;
  message: string;
  instruction: EscrowInstruction;
  /** Whom to ask for the missing evidence. */
  queries?: readonly QueryRequest[];
}

/** Top-level kever decision variant for terminal rejection outcomes. */
export interface KeverReject {
  kind: "reject";
  code: RejectKind;
  message: string;
}

/** Top-level typed outcome returned by `Kevery.processEvent()`. */
export type KeverDecision = (KeverAccept | KeverDuplicate | KeverEscrow | KeverReject) & ValidationFindings;

/**
 * Recoverable escrow-processing reasons that keep one escrow row in place for a
 * later pass.
 *
 * These typed reasons are the TS replacement for the KERIpy exception families
 * that mean "not ready yet, try again later."
 */
export type EscrowKeepReason =
  | "missingReceiptedEvent"
  | "missingReceiptorEstablishment"
  | "queryNotFound"
  | "unverifiedReply"
  | "recoverableError";

/**
 * Terminal escrow-processing reasons that drop one escrow row on this pass.
 *
 * These typed reasons replace KERIpy replay paths that would log and remove an
 * escrow row after a non-recoverable validation or artifact failure.
 */
export type EscrowDropReason =
  | "missingDater"
  | "stale"
  | "invalidWitnessSet"
  | "duplicateWitnesses"
  | "duplicateCuts"
  | "cutsNotSubsetOfWitnesses"
  | "duplicateAdds"
  | "intersectingCutsAndAdds"
  | "intersectingWitnessesAndAdds"
  | "invalidWitnessIndex"
  | "invalidReceiptSignature"
  | "invalidReceiptDigest"
  | "invalidReceiptedEventReference"
  | "invalidReceiptorSeal"
  | "missingReceiptorKeys"
  | "receiptorIndexOutOfRange"
  | "invalidReceiptorEstablishment"
  | "missingEscrowArtifact"
  | "missingEscrowedEvent"
  | "missingEscrowedEndorsements"
  | "malformedEscrowedQuery"
  | "processingError";

/** Escrow-processing variant for one escrow row that has now been successfully applied. */
export interface EscrowAccept {
  kind: "accept";
}

/** Escrow-processing variant for one escrow row that should remain in escrow. */
export interface EscrowKeep {
  kind: "keep";
  reason: EscrowKeepReason;
  message?: string;
}

/** Escrow-processing variant for one escrow row that should be removed. */
export interface EscrowDrop {
  kind: "drop";
  reason: EscrowDropReason;
  message?: string;
  /** Original validation failure, when removal follows a caught exception. */
  cause?: unknown;
}

/**
 * Typed result of processing one escrow row on one pass.
 *
 * Mental model:
 * - `accept` means replay succeeded and the row can be removed
 * - `keep` means replay is still blocked on recoverable missing state
 * - `drop` means replay found a terminal problem and the row should be removed
 */
export type EscrowProcessDecision =
  | EscrowAccept
  | EscrowKeep
  | EscrowDrop;

/** Builder for one successfully applied escrow row. */
export function acceptEscrow(): EscrowAccept {
  return { kind: "accept" };
}

/** Builder for one recoverable miss that should remain escrowed. */
export function keepEscrow(
  reason: EscrowKeepReason,
  message?: string,
): EscrowKeep {
  return { kind: "keep", reason, message };
}

/**
 * Describe a terminal outcome without removing its escrow row.
 *
 * @param reason Existing protocol or stored-artifact reason for removal.
 * @param message Specific validation detail, when available.
 * @param cause Original caught validation failure; omitted for ordinary decisions.
 * @returns The decision for the owner to apply and report after removal.
 */
export function dropEscrow(
  reason: EscrowDropReason,
  message?: string,
  cause?: unknown,
): EscrowDrop {
  return { kind: "drop", reason, message, ...(cause !== undefined ? { cause } : {}) };
}

/**
 * Report a terminal escrow removal after its owning write has succeeded.
 *
 * Accepted work and recoverable misses are silent. An original validation error
 * remains available to the logger with its stack and cause.
 *
 * @param scope Owner, escrow family and identifying coordinates of the removed row.
 * @param decision Replay outcome whose removal has already completed.
 * @param logger Existing diagnostic sink; defaults to the process console logger.
 */
export function logEscrowDecision(
  scope: string,
  decision: EscrowProcessDecision,
  logger: Logger = consoleLogger,
): void {
  if (decision.kind !== "drop") {
    return;
  }

  const detail = `${scope}: escrow removed (${decision.reason})${decision.message ? `: ${decision.message}` : ""}`;
  if (decision.cause !== undefined) logger.warn(detail, decision.cause);
  else logger.warn(detail);
}

/** Recoverable live-receipt outcomes that require escrowing attached material. */
export type ReceiptEscrowReason =
  | "missingReceiptedEvent"
  | "missingReceiptorEstablishment";

/** Terminal live-receipt outcomes that mirror KERIpy's dropped `ValidationError` paths. */
export type ReceiptDropReason =
  | "staleReceipt"
  | "mismatchedReplayEvent"
  | "ownTransferableReceiptorConflict"
  | "invalidReceiptorSeal"
  | "invalidReceiptorEstablishment"
  | "invalidReceiptorIndex"
  | "invalidReceiptSignature";

/** Live-receipt outcome for successfully applied receipt material. */
export interface ReceiptAccept {
  kind: "accept";
}

/** Live-receipt outcome for receipt material that should be ignored but not escrowed or dropped. */
export interface ReceiptIgnore {
  kind: "ignore";
}

/** Live-receipt outcome for material that should be escrowed for a later pass. */
export interface ReceiptEscrow {
  kind: "escrow";
  reason: ReceiptEscrowReason;
}

/** Live-receipt outcome for terminal invalid receipt material. */
export interface ReceiptDrop {
  kind: "drop";
  reason: ReceiptDropReason;
}

/**
 * Typed result of processing one live receipt branch or attachment group.
 *
 * This is the live-message analogue of the escrow decision family above:
 * explicit `accept/ignore/escrow/drop` replaces KERIpy's receipt-time mix of
 * skip, escrow, and terminal validation exceptions.
 */
export type ReceiptProcessDecision =
  | ReceiptAccept
  | ReceiptIgnore
  | ReceiptEscrow
  | ReceiptDrop;

/** Builder for live receipt material that was successfully applied. */
export function acceptReceipt(): ReceiptAccept {
  return { kind: "accept" };
}

/** Builder for one live receipt branch that should be ignored. */
export function ignoreReceipt(): ReceiptIgnore {
  return { kind: "ignore" };
}

/** Builder for one live receipt branch that must be escrowed. */
export function escrowReceipt(
  reason: ReceiptEscrowReason,
): ReceiptEscrow {
  return { kind: "escrow", reason };
}

/** Builder for one terminal live receipt outcome that should be dropped. */
export function dropReceipt(
  reason: ReceiptDropReason,
): ReceiptDrop {
  return { kind: "drop", reason };
}

/** Recoverable live-query outcomes that require query-not-found escrow. */
export type QueryEscrowReason =
  | "missingKever"
  | "missingAnchor"
  | "unmetSequenceGate"
  | "notFullyWitnessed";

/** Terminal live-query validation outcomes, including stricter recipient authorization for mailbox reads. */
export type QueryDropReason =
  | "malformedQuery"
  | "missingRequesterSignatureMaterial"
  | "unauthorizedMailboxRequester"
  | "invalidLogsGate"
  | "unsupportedRoute";

/** Live-query outcome for successfully handled query material. */
export interface QueryAccept {
  kind: "accept";
  /** What the requester gets; absent for a replay with nothing in it. */
  answer?: AnswerRequest | StreamRequest;
}

/** Live-query outcome for material that should be escrowed for a later pass. */
export interface QueryEscrow {
  kind: "escrow";
  reason: QueryEscrowReason;
}

/** Live-query outcome for terminal invalid query material. */
export interface QueryDrop {
  kind: "drop";
  reason: QueryDropReason;
}

/**
 * Typed result of processing one live query message.
 *
 * Live query processing uses `accept/escrow/drop` because queries do not create
 * durable event rows directly. Query-not-found replay later maps this family
 * back into escrow `accept/keep/drop`.
 */
export type QueryProcessDecision =
  | QueryAccept
  | QueryEscrow
  | QueryDrop;

/** Builder for one successfully handled live query. */
export function acceptQuery(answer?: AnswerRequest | StreamRequest): QueryAccept {
  return answer ? { kind: "accept", answer } : { kind: "accept" };
}

/** Builder for one live query that should be escrowed. */
export function escrowQuery(reason: QueryEscrowReason): QueryEscrow {
  return { kind: "escrow", reason };
}

/** Builder for one live query that should be dropped. */
export function dropQuery(reason: QueryDropReason): QueryDrop {
  return { kind: "drop", reason };
}

/** Finalized log result returned after accepted-event persistence. */
export interface KeverLogResult {
  fn: number | null;
  dater: Dater;
}
