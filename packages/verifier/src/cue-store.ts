/**
 * Sally-like verifier communication cue database.
 *
 * These application records remain outside protocol Baser/Reger evidence.
 * ack/rack mark local HTTP success, not business receipts or KERI acknowledgements.
 * This is Sally-inspired workflow state, not a claim of exact Sally storage parity.
 */
import { Dater, Prefixer, SerderACDC } from "cesr-ts";
import { CesrSuber, Komer, openOwner, SerderSuber, type StoreFamily, StoreOwner } from "keri-ts/db";
import { lmdbDefaultsFor, LMDBer, type LMDBerOptions } from "keri-ts/db/lmdb";
import { RawRecord, type VerifierEscrowReason } from "keri-ts/runtime";
import { type Operation } from "npm:effection@^3.6.0";
import type { AcdcV2Refusal } from "./acdc-v2.ts";
import type { VerifierPolicyRefusalKind } from "./policy.ts";
import type { VerifierWebhookAction, VerifierWebhookBody, VerifierWebhookFailure } from "./webhook.ts";

/** Options for opening the verifier cue sidecar. */
export interface VerifierCueBaserOptions extends LMDBerOptions {
  compat?: boolean;
}

/** What the agent tries again when it failed: taking in a Grant's evidence, or one of the two webhooks. */
export type VerifierStep = "evidence" | VerifierWebhookAction;

/** Stored shape of a {@link VerifierRetryRecord}. */
export interface VerifierRetry {
  failures: number;
  /** Why the last try failed. */
  reason: string;
  /** ISO-8601 time of the first failed try. */
  firstFailedAt: string;
  /** ISO-8601 time of the next try, which is never later than the end of the step's window. */
  dueAt: string;
}

/** The failed tries of one step, and when it is tried again. */
export class VerifierRetryRecord extends RawRecord<VerifierRetry> implements VerifierRetry {
  declare failures: number;
  declare reason: string;
  declare firstFailedAt: string;
  declare dueAt: string;
}

/** One webhook that was given up: what it said, and why it did not arrive. */
export interface VerifierDeadLetter {
  action: VerifierWebhookAction;
  /** SAID of the credential the webhook reports. */
  credential: string;
  /** SAIDs of the Grants it reported. A Grant that is not among them gets a delivery of its own. */
  grants: string[];
  /** The body of the last try: as it was sent, or as it would have been when nothing could be sent. */
  payload: VerifierWebhookBody;
  failures: number;
  /** ISO-8601 time of the first failed try. */
  firstFailedAt: string;
  /** ISO-8601 time of the last failed try. */
  deadLetteredAt: string;
  lastFailure: VerifierWebhookFailure;
}

/** Stored {@link VerifierDeadLetter}: history for reports, which nothing retries, rewrites or removes. */
export class VerifierDeadLetterRecord extends RawRecord<VerifierDeadLetter> implements VerifierDeadLetter {
  declare action: VerifierWebhookAction;
  declare credential: string;
  declare grants: string[];
  declare payload: VerifierWebhookBody;
  declare failures: number;
  declare firstFailedAt: string;
  declare deadLetteredAt: string;
  declare lastFailure: VerifierWebhookFailure;
}

/**
 * Why a Grant ended as failed. Its evidence lacked something until the window was over: what its credential waited for
 * in escrow, a current observation of an ACDC v2 registry (`missingObservation`), or, for `notVerified`, a credential
 * that was not accepted and waited for nothing by name. Or an ACDC v2 Grant was refused: by its evidence
 * ({@link AcdcV2Refusal}), because its credential was revoked before the presentation was delivered (`revoked`), or by
 * the operator's policy ({@link VerifierPolicyRefusalKind}).
 */
export type VerifierEvidenceReason =
  | VerifierEscrowReason
  | "missingObservation"
  | "notVerified"
  | "revoked"
  | AcdcV2Refusal
  | VerifierPolicyRefusalKind;

/** One Grant that was refused, or whose evidence did not verify within its window. */
export interface VerifierEvidenceFailure {
  /** SAID of the Grant, which is not looked at any more. */
  grant: string;
  /** SAID of the credential it presented; null when it disclosed none. */
  credential: string | null;
  reason: VerifierEvidenceReason;
  failures: number;
  /** ISO-8601 time of the first failed try. */
  firstFailedAt: string;
  /** ISO-8601 time of the last failed try. */
  endedAt: string;
}

/** Stored {@link VerifierEvidenceFailure}: history for reports, which nothing retries, rewrites or removes. */
export class VerifierEvidenceFailureRecord extends RawRecord<VerifierEvidenceFailure>
  implements VerifierEvidenceFailure
{
  declare grant: string;
  declare credential: string | null;
  declare reason: VerifierEvidenceReason;
  declare failures: number;
  declare firstFailedAt: string;
  declare endedAt: string;
}

/** Counts of queued verifier communication work. */
export interface VerifierCueCounts {
  senders: number;
  iss: number;
  rev: number;
  recv: number;
  revk: number;
  ack: number;
  rack: number;
  /** Webhooks that were given up. */
  dead: number;
  /** Grants that were refused, or whose evidence did not verify within its window. */
  failedEvidence: number;
}

/** Durable local workflow records for pending, ready, delivered and failed webhook work. */
export class VerifierCueBaser extends StoreOwner {
  /** Placement of this store kind. */
  static readonly Family: StoreFamily = { tail: "verifier" };

  snd!: CesrSuber<Prefixer>;
  iss!: CesrSuber<Dater>;
  rev!: CesrSuber<Dater>;
  recv!: SerderSuber<SerderACDC>;
  revk!: SerderSuber<SerderACDC>;
  ack!: SerderSuber<SerderACDC>;
  rack!: SerderSuber<SerderACDC>;

  /**
   * Steps that failed, by {@link VerifierStep} and the SAID it works on. Stored, so a restart neither forgets a try
   * nor makes one early.
   */
  retries!: Komer<VerifierRetryRecord>;

  /**
   * Webhooks that were given up, by {@link VerifierWebhookAction}, the SAID of the ready row they came from and that
   * row's admission time, so each delivery of one credential keeps its own row.
   */
  dead!: Komer<VerifierDeadLetterRecord>;

  /**
   * Grants that were refused, or whose evidence did not verify within its window, by Grant SAID. They are apart from {@link dead} because
   * what failed is a Grant and not the delivery of a webhook.
   */
  failedEvidence!: Komer<VerifierEvidenceFailureRecord>;

  /** Bind this application's typed tables; `StoreOwner.reopen` runs this in one transaction. */
  protected bindTables(): void {
    this.snd = new CesrSuber<Prefixer>(this.store, { subkey: "snd.", ctor: Prefixer });
    this.iss = new CesrSuber<Dater>(this.store, { subkey: "iss.", ctor: Dater });
    this.rev = new CesrSuber<Dater>(this.store, { subkey: "rev.", ctor: Dater });
    this.recv = new SerderSuber<SerderACDC>(this.store, { subkey: "recv", ctor: SerderACDC });
    this.revk = new SerderSuber<SerderACDC>(this.store, { subkey: "revk", ctor: SerderACDC });
    this.ack = new SerderSuber<SerderACDC>(this.store, { subkey: "ack", ctor: SerderACDC });
    this.rack = new SerderSuber<SerderACDC>(this.store, { subkey: "rack", ctor: SerderACDC });
    this.retries = new Komer<VerifierRetryRecord>(this.store, {
      subkey: "retries.",
      recordClass: VerifierRetryRecord,
    });
    this.dead = new Komer<VerifierDeadLetterRecord>(this.store, {
      subkey: "dead.",
      recordClass: VerifierDeadLetterRecord,
    });
    this.failedEvidence = new Komer<VerifierEvidenceFailureRecord>(this.store, {
      subkey: "fevd.",
      recordClass: VerifierEvidenceFailureRecord,
    });
  }

  /** Clear workflow records, including the local delivered markers. What ended as failed stays, for reports. */
  clearEscrows(): void {
    this.iss.trim();
    this.rev.trim();
    this.recv.trim();
    this.revk.trim();
    this.ack.trim();
    this.rack.trim();
    this.retries.trim();
  }

  /**
   * The webhooks that were given up, for reports.
   *
   * @returns Every one since the store was made, the oldest first.
   */
  deadLetters(): VerifierDeadLetterRecord[] {
    const records = [...this.dead.getTopItemIter()].map(([, record]) => record);
    return records.sort((one, other) => Date.parse(one.deadLetteredAt) - Date.parse(other.deadLetteredAt));
  }

  /**
   * The Grants that were refused, or whose evidence did not verify within its window, for reports.
   *
   * @returns Every one since the store was made, the oldest first.
   */
  evidenceFailures(): VerifierEvidenceFailureRecord[] {
    const records = [...this.failedEvidence.getTopItemIter()].map(([, record]) => record);
    return records.sort((one, other) => Date.parse(one.endedAt) - Date.parse(other.endedAt));
  }

  /** Snapshot application row counts for command output, never protocol acceptance. */
  getCounts(): VerifierCueCounts {
    return {
      senders: this.snd.cntAll(),
      iss: this.iss.cntAll(),
      rev: this.rev.cntAll(),
      recv: this.recv.cntAll(),
      revk: this.revk.cntAll(),
      ack: this.ack.cntAll(),
      rack: this.rack.cntAll(),
      dead: this.dead.cntAll(),
      failedEvidence: this.failedEvidence.cntAll(),
    };
  }
}

/** Open a verifier cue sidecar and return the ready-to-use databaser. */
export function* createVerifierCueBaser(
  { compat, ...options }: VerifierCueBaserOptions = {},
): Operation<VerifierCueBaser> {
  const store = new LMDBer(options, lmdbDefaultsFor(VerifierCueBaser.Family, compat));
  return yield* openOwner(new VerifierCueBaser(store), "VerifierCueBaser", options);
}
