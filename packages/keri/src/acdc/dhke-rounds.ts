/**
 * The DH rounds of this store's pending Grants: which Grant a transaction id belongs to, the one query held for each,
 * and how a finished round ended.
 *
 * - a row is written in the transaction that stores an authenticated pending Grant, and removed in the one that
 *   removes the Grant, so a held query lives exactly as long as its Grant
 * - an accepted Grant stays stored, so its row stays too, as the marker that the round is over
 * - every write needs the caller's transaction or is one keyed write; nothing here signs, verifies or sends
 */
import { SerderACDC, type SerderKERI } from "cesr-ts";
import type { CesrFrame } from "cesr-ts";
import { envelopeFromFrame } from "../app/protocol/parsering.ts";
import { timestampDueMs } from "../core/due.ts";
import { ValidationError } from "../core/errors.ts";
import { type DhkeOutcome, DhkeRoundRecord, type DhkeRoundRecordShape, type HeldQueryKind } from "../core/records.ts";
import type { Baser } from "../db/basing.ts";
import { makeNowIso8601, timestampMicros } from "../time/mod.ts";

/** How many later-dated queries may replace the first one of a round; an issuer that opens its Grant again sends one. */
export const MAX_QUERY_REPLACEMENTS = 3;

/** The part of a round a Grant fixes when it is stored. */
export interface RoundGrant {
  /** SAID of the Grant. */
  said: string;
  issuer: string;
  issuee: string;
  xid: string;
  registries: readonly string[];
  /** The Grant's own date. */
  opened: string;
  /** The Grant's exchange deadline (ISO 8601). */
  due: string;
}

/** What an authenticated query is to its round. */
export type QueryStanding = "first" | "copy" | "replacement";

/**
 * The DH transaction id of a Grant: its own SAID when it opens the exchange (`xip`), and otherwise the exchange it
 * continues (`x`). The one definition, so the owner and any workflow that names the transaction agree.
 */
export function grantTransactionId(grant: SerderKERI): string {
  return grant.ilk === "xip" ? grant.said! : grant.sad!.x as string;
}

/**
 * The registries a Grant leaves to a DH round: those of the nested credentials its sender issues to its recipient
 * without an opening. Read from the Grant alone, so it is known before the registries' own evidence arrives.
 */
export function blindRegistries(grant: SerderKERI, nests: readonly CesrFrame[]): string[] {
  const registries = new Set<string>();
  for (const nest of nests) {
    const { body } = nest;
    if (!(body instanceof SerderACDC) || !body.regid) continue;
    const isBetweenParties = body.issuer === grant.pre && body.issuee === grant.sad!.ri;
    if (!isBetweenParties) continue;
    const { bsqs, bsss } = envelopeFromFrame(nest);
    const isOpened = bsqs.length > 0 || bsss.length > 0;
    if (!isOpened) registries.add(body.regid);
  }
  return [...registries];
}

/** The DH rounds of one store. Holds no state of its own, so any number of owners may read through their own. */
export class DhkeRounds {
  constructor(private readonly db: Baser) {}

  /** The round of local party `aid` in transaction `xid`, over or not; null when there is none. */
  get(aid: string, xid: string): DhkeRoundRecord | null {
    return this.db.dhrd.get([aid, xid]);
  }

  /** The round of `aid` in `xid` while it is not over and its Grant has not ended at `now` (epoch ms). */
  open(aid: string, xid: string, now: number): DhkeRoundRecord | null {
    const row = this.get(aid, xid), due = timestampDueMs(row?.due);
    const isOver = row?.outcome !== undefined;
    const isEnded = due === null || now >= due;
    return isOver || isEnded ? null : row;
  }

  /**
   * Whether `message`, a query or reply naming transaction `xid`, was made inside the life of the live Grant between its
   * sender and `aid`, at `now` (epoch ms). A query comes from the Grant's sender and a reply from its recipient. The row
   * exists only while the Grant is stored and its sender's signatures were verified.
   *
   * A reply dated by a clock that runs behind the issuer's can seem older than its Grant; KRAM's own lag still takes it.
   */
  covers(aid: string, xid: string, message: SerderKERI, now: number): boolean {
    const row = this.open(aid, xid, now);
    if (!row) return false;
    const isQueryToHere = message.ilk === "qry" && row.role === "issuee" && row.sender === message.pre;
    const isReplyToHere = message.ilk === "rpy" && row.role === "issuer" && row.recipient === message.pre;
    if (!isQueryToHere && !isReplyToHere) return false;
    const date = timestampMicros(message.stamp), opened = timestampMicros(row.opened), due = timestampMicros(row.due);
    if (date === null || opened === null || due === null) return false;
    return opened <= date && date < due;
  }

  /** The round a party of `grant` has under it, or null when that party's round belongs to another Grant. */
  ofGrant(aid: string, grant: SerderKERI): DhkeRoundRecord | null {
    const row = this.get(aid, grantTransactionId(grant));
    return row?.grant === grant.said ? row : null;
  }

  /**
   * Record a newly stored Grant for its party `aid`.
   *
   * Two Grants may answer one Agree and so share a transaction id. The newer one takes the round unless the person
   * has already consented to the older one.
   */
  declare(aid: string, grant: RoundGrant): void {
    const row = this.get(aid, grant.xid);
    const isRecorded = row?.grant === grant.said;
    const isConsented = row?.phase === "agree" && row.outcome === undefined;
    if (isRecorded || isConsented) return;
    this.write(aid, grant.xid, this.fresh(aid, grant, "declare"));
    this.db.heldq.rem([aid, grant.xid]);
  }

  /**
   * Record the consent of `aid` to `grant`; the query held for the transaction stays held.
   *
   * @throws ValidationError when the round is over: a new exchange needs a new Grant.
   */
  agree(aid: string, grant: RoundGrant): void {
    const row = this.get(aid, grant.xid);
    if (row?.grant !== grant.said) {
      const held = row?.held;
      this.write(aid, grant.xid, { ...this.fresh(aid, grant, "agree"), held });
      return;
    }
    if (row.outcome !== undefined) {
      throw new ValidationError("The DH round of this Grant is over: a new exchange needs a new Grant");
    }
    if (row.phase !== "agree") this.write(aid, grant.xid, { ...row, phase: "agree" });
  }

  private fresh(aid: string, grant: RoundGrant, phase: "declare" | "agree"): DhkeRoundRecordShape {
    return {
      grant: grant.said,
      sender: grant.issuer,
      recipient: grant.issuee,
      role: aid === grant.issuer ? "issuer" : "issuee",
      phase,
      registries: [...grant.registries],
      opened: grant.opened,
      due: grant.due,
      replaced: 0,
    };
  }

  /**
   * What an authenticated `query` is to the round of `aid`, by the newest one accepted before it.
   *
   * An older genuine query can be sent again by anyone who saw it, so only a later date may replace.
   *
   * @throws ValidationError for a different query that is not later, or one too many.
   */
  standing(aid: string, xid: string, query: SerderKERI): QueryStanding {
    const row = this.get(aid, xid);
    if (!row?.querySaid) return "first";
    if (row.querySaid === query.said) return "copy";
    const date = timestampMicros(query.stamp), newest = timestampMicros(row.queryDate);
    const isLater = date !== null && newest !== null && date > newest;
    if (!isLater) throw new ValidationError("A replacement DH query must be dated later than the one it replaces");
    const isWithinLimit = (row.replaced ?? 0) < MAX_QUERY_REPLACEMENTS;
    if (!isWithinLimit) throw new ValidationError("The DH query of this round was replaced too often");
    return "replacement";
  }

  /**
   * Whether `aid` made its one message of this round: the issuer its query, or the issuee its reply to an accepted
   * query. A query that is still held was not answered yet.
   */
  hasSpoken(aid: string, xid: string, grant: string): boolean {
    const row = this.get(aid, xid);
    const isConsented = row?.grant === grant && row.phase === "agree";
    return isConsented && row.querySaid !== undefined && row.held === undefined;
  }

  /** Record `query` as the newest one accepted; a replacement counts against the limit. */
  accept(aid: string, xid: string, query: SerderKERI, standing: QueryStanding): void {
    const row = this.get(aid, xid);
    if (!row || row.outcome !== undefined || standing === "copy") return;
    const replaced = (row.replaced ?? 0) + (standing === "replacement" ? 1 : 0);
    this.write(aid, xid, { ...row, querySaid: query.said!, queryDate: query.stamp!, replaced });
  }

  /** Keep `wire` as the one query held for the round, in place of the one held before. */
  hold(aid: string, xid: string, kind: HeldQueryKind, wire: Uint8Array): void {
    this.db.transaction(() => {
      this.write(aid, xid, { ...this.get(aid, xid), held: kind });
      this.db.heldq.pin([aid, xid], wire);
    });
  }

  /** The query held for the round and what it has proven, or null. */
  held(aid: string, xid: string): { kind: HeldQueryKind; wire: Uint8Array } | null {
    const kind = this.get(aid, xid)?.held, wire = kind && this.db.heldq.get([aid, xid]);
    return kind && wire ? { kind, wire } : null;
  }

  /** Hold no query any more. True when one was held. */
  release(aid: string, xid: string): boolean {
    const row = this.get(aid, xid);
    if (!row?.held) return false;
    this.db.transaction(() => {
      this.write(aid, xid, { ...row, held: undefined });
      this.db.heldq.rem([aid, xid]);
    });
    return true;
  }

  /** Mark the round over. The first outcome stays, and a round whose Grant already left the store gets no marker. */
  end(aid: string, xid: string, outcome: DhkeOutcome, now: number): void {
    const row = this.get(aid, xid);
    if (!row || row.outcome !== undefined) return;
    const { grant, sender, role, phase } = row;
    this.db.transaction(() => {
      this.write(aid, xid, { grant, sender, role, phase, outcome, at: makeNowIso8601(new Date(now)) });
      this.db.heldq.rem([aid, xid]);
    });
  }

  /** Mark the rounds of an accepted Grant confirmed, for both parties where both are local. */
  confirm(grant: SerderKERI, now: number): void {
    for (const aid of this.partiesOf(grant)) this.end(aid, grantTransactionId(grant), "confirmed", now);
  }

  /** Remove the rounds of a Grant that leaves the store, with the queries held for them. */
  forget(grant: SerderKERI): void {
    for (const aid of this.partiesOf(grant)) {
      this.db.dhrd.rem([aid, grantTransactionId(grant)]);
      this.db.heldq.rem([aid, grantTransactionId(grant)]);
    }
  }

  /** Every row of the store. */
  *rows(): Iterable<DhkeRoundRecord> {
    for (const [, row] of this.db.dhrd.getTopItemIter()) yield row;
  }

  /** The parties of `grant` that have a round under it. */
  private partiesOf(grant: SerderKERI): string[] {
    const recipient = grant.sad?.ri;
    const parties = [grant.pre, recipient].filter((aid): aid is string => typeof aid === "string");
    return parties.filter((aid) => this.ofGrant(aid, grant) !== null);
  }

  private write(aid: string, xid: string, row: DhkeRoundRecordShape): void {
    this.db.dhrd.pin([aid, xid], new DhkeRoundRecord(row));
  }
}
