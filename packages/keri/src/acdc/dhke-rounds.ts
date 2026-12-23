/**
 * The DH rounds of this store: which Grant a transaction id belongs to, the queries held for it, the one message this
 * side made, and how a finished round ended.
 *
 * - a row is written in the transaction that stores an authenticated pending Grant. It belongs to that Grant for good: a
 *   second Grant in the same transaction is refused ({@link DhkeRounds.isTaken}), and an outcome is never overwritten
 * - a round nobody consented to is removed with its Grant. After consent the row stays, so that its outcome can be read
 *   after a restart and after the Grant left the store
 * - held queries live exactly as long as the Grant is pending
 * - every write needs the caller's transaction or is one keyed write; nothing here signs, verifies or sends
 *
 * A round is durable: the row holds its phase and its signed message, and the `ScopeLedger` the secrets. A local group's
 * row is this member's own view of the group's round, with what this member consented to and signed.
 */
import { type CesrFrame, Diger, MtrDex, SerderACDC, type SerderKERI } from "cesr-ts";
import { scopeId } from "../app/identity/scope-ledger.ts";
import { envelopeFromFrame } from "../app/protocol/parsering.ts";
import { timestampDueMs } from "../core/due.ts";
import { ValidationError } from "../core/errors.ts";
import { clockDrift } from "../core/mailbox/kram-policy.ts";
import {
  type DhkeOutcome,
  type DhkePhase,
  DhkeRoundRecord,
  type DhkeRoundRecordShape,
  type GroupBodyShape,
  type HeldQueryKind,
  type HeldReplyShape,
  type SpurnCode,
} from "../core/records.ts";
import type { Baser } from "../db/basing.ts";
import { makeNowIso8601, timestampMicros } from "../time/mod.ts";

/** How many later-dated queries may replace the first one of a round; an issuer that opens its Grant again sends one. */
export const MAX_QUERY_REPLACEMENTS = 3;

/** How many bodies one member makes for its group in one round, and how many of each other member it signs. */
export const MAX_GROUP_BODIES = 3;

/** How many queries whose sender proved nothing yet are held for one round. A later one never displaces an earlier one. */
export const MAX_RAW_QUERIES = 4;

/** The part of a round a Grant fixes by itself. */
export interface UnsignedGrant {
  /** SAID of the Grant. */
  said: string;
  issuer: string;
  issuee: string;
  xid: string;
  registries: readonly string[];
  /** The Grant's own date. */
  opened: string;
}

/** The part of a round a Grant fixes when it is stored. */
export interface RoundGrant extends UnsignedGrant {
  /** The Grant's exchange deadline (ISO 8601). */
  due: string;
}

/** A Grant a member's group has yet to sign, and what the member consents to with it. */
export interface GroupConsent {
  /** The Grant. Its deadline is not known before the group's threshold authenticates it. */
  grant: UnsignedGrant;
  /** The member that proposed the Grant. */
  custodian: string;
  /** The group's establishment event now. */
  consentedAt: string;
}

/** What an authenticated query is to its round. */
export type QueryStanding = "first" | "copy" | "replacement";

/** A query held for a round, with what it has proven. */
export interface HeldQuery {
  /** Digest of the wire. */
  id: string;
  kind: HeldQueryKind;
  wire: Uint8Array;
}

/** One local party's row. */
export interface PartyRow {
  aid: string;
  xid: string;
  row: DhkeRoundRecord;
}

/** The message a party signed and the establishment event its signature names. */
export interface OwnMessage {
  wire: Uint8Array;
  signedAt: string;
}

/** The codes a Spurn may carry as its text; any other text is a person's. */
const SPURN_CODES: readonly SpurnCode[] = ["dhke-unsupported", "dhke-unopenable"];

/** The code an accepted v2 Spurn gives as its text, or undefined. */
export function spurnCodeOf(spurn: SerderKERI): SpurnCode | undefined {
  const { m } = spurn.sad!.a as { m?: unknown };
  return SPURN_CODES.find((code) => code === m);
}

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

/** Whether a party consented to a round that is not over. */
export function isRoundOpen(row: DhkeRoundRecord | null): boolean {
  return row !== null && row.phase !== "declare" && row.outcome === undefined;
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
   * exists only once the Grant's sender was verified.
   *
   * The sender's clock may run behind the one that dated the Grant, so a date up to KRAM's drift `d` before the Grant's
   * own is inside too. Without that, a message of such a sender would be refused for the whole round once KRAM's lag is
   * over, because it is never dated again.
   */
  covers(aid: string, xid: string, message: SerderKERI, now: number): boolean {
    const row = this.open(aid, xid, now);
    if (!row) return false;
    const isQueryToHere = message.ilk === "qry" && row.role === "issuee" && row.sender === message.pre;
    const isReplyToHere = message.ilk === "rpy" && row.role === "issuer" && row.recipient === message.pre;
    if (!isQueryToHere && !isReplyToHere) return false;
    return this.isInLife(row, message);
  }

  /** Whether `message` is dated inside the life of the round's Grant, with the drift of its sender's clock. */
  isInLife(row: DhkeRoundRecord, message: SerderKERI): boolean {
    const date = timestampMicros(message.stamp), opened = timestampMicros(row.opened), due = timestampMicros(row.due);
    if (date === null || opened === null || due === null) return false;
    const drift = BigInt(clockDrift(this.db, message.ilk!, message.route)) * 1000n;
    const isTooOld = date < opened - drift;
    const isPastEnd = date >= due;
    return !isTooOld && !isPastEnd;
  }

  /**
   * Whether a DH message of `sender` in transaction `xid` is for the round of `aid`, at `now` (epoch ms): the issuer's
   * query to its issuee, or the issuee's reply to an issuer that consented.
   */
  takes(aid: string, xid: string, sender: string, now: number): boolean {
    const row = this.open(aid, xid, now);
    if (!row) return false;
    if (row.role === "issuee") return row.sender === sender;
    const isConsented = row.phase !== "declare";
    return isConsented && row.recipient === sender;
  }

  /** The round a party of `grant` has under it, or null when that party's round belongs to another Grant. */
  ofGrant(aid: string, grant: SerderKERI): DhkeRoundRecord | null {
    const row = this.get(aid, grantTransactionId(grant));
    return row?.grant === grant.said ? row : null;
  }

  /** The rows of the Grant with SAID `grant`, also after it left the store; two when both parties are local. */
  find(grant: string): PartyRow[] {
    return [...this.entries()].filter(({ row }) => row.grant === grant);
  }

  /**
   * Whether the round of `aid` in the transaction of `grant` belongs to another Grant.
   *
   * Two Grants may answer one Apply or Agree and so share a transaction id, which names one DH query and one reply. The
   * first one stored owns the round. It keeps it after an outcome: a transaction that was given up is not reopened.
   */
  isTaken(aid: string, grant: SerderKERI): boolean {
    const row = this.get(aid, grantTransactionId(grant));
    return row !== null && row.grant !== grant.said;
  }

  /**
   * Record a newly stored Grant for its party `aid`, unless the transaction has a round already. A member that consented
   * before its group had signed the Grant goes on from here.
   */
  declare(aid: string, { due, ...grant }: RoundGrant): void {
    const row = this.get(aid, grant.xid);
    if (row === null) return this.write(aid, grant.xid, { ...this.fresh(aid, grant, "declare"), due });
    const waitedForMembers = row.grant === grant.said && row.phase === "sign" && row.outcome === undefined;
    if (waitedForMembers) this.write(aid, grant.xid, { ...row, phase: "agree", due });
  }

  /** Whether the Grant is new to the round of `aid`: no round has it, or its members had not signed it. */
  awaits(aid: string, grant: SerderKERI): boolean {
    const row = this.ofGrant(aid, grant);
    return row === null || (row.phase === "sign" && row.outcome === undefined);
  }

  /**
   * Record that the local member of group `aid` consents to a Grant of its group. The round goes on when the group has
   * signed the Grant, which it may have already. Repeating it changes nothing.
   *
   * @throws ValidationError when the round is over or belongs to another Grant.
   */
  consent(aid: string, { grant, custodian, consentedAt }: GroupConsent): void {
    const row = this.get(aid, grant.xid);
    if (row === null) {
      return this.write(aid, grant.xid, { ...this.fresh(aid, grant, "sign"), custodian, consentedAt });
    }
    this.requireOpen(row, grant.said);
    if (row.phase === "declare") {
      this.write(aid, grant.xid, { ...row, phase: "agree", custodian, consentedAt });
    }
  }

  /**
   * Record the consent of `aid` to `grant`; a query held for the transaction stays held. Repeating it changes nothing.
   *
   * @throws ValidationError when the round is over or belongs to another Grant.
   */
  agree(aid: string, { due, ...grant }: RoundGrant): void {
    const row = this.get(aid, grant.xid);
    if (row === null) return this.write(aid, grant.xid, { ...this.fresh(aid, grant, "agree"), due });
    this.requireOpen(row, grant.said);
    if (row.phase === "declare") this.write(aid, grant.xid, { ...row, phase: "agree" });
  }

  private requireOpen(row: DhkeRoundRecord, grant: string): void {
    if (row.grant !== grant) throw new ValidationError("Another Grant has the DH round of this transaction");
    if (row.outcome !== undefined) {
      throw new ValidationError("The DH round of this Grant is over: a new exchange needs a new Grant");
    }
  }

  private fresh(aid: string, grant: UnsignedGrant, phase: DhkePhase): DhkeRoundRecordShape {
    return {
      grant: grant.said,
      sender: grant.issuer,
      recipient: grant.issuee,
      role: aid === grant.issuer ? "issuer" : "issuee",
      phase,
      registries: [...grant.registries],
      opened: grant.opened,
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

  /** Record `query` as the newest one accepted; a replacement counts against the limit. */
  accept(aid: string, xid: string, query: SerderKERI, standing: QueryStanding): void {
    const row = this.get(aid, xid);
    if (!row || row.outcome !== undefined || standing === "copy") return;
    const replaced = (row.replaced ?? 0) + (standing === "replacement" ? 1 : 0);
    this.write(aid, xid, { ...row, querySaid: query.said!, queryDate: query.stamp!, replaced });
  }

  /** Keep the signed message of `aid`, the only one it makes in the round, or the same body under newer signatures. */
  speak(aid: string, xid: string, { wire, signedAt }: OwnMessage): void {
    this.write(aid, xid, { ...this.get(aid, xid), own: new TextDecoder().decode(wire), signedAt });
  }

  /** Keep the body the local member asks its group to sign, before any other member sees it. */
  propose(aid: string, xid: string, proposed: GroupBodyShape): void {
    this.write(aid, xid, { ...this.get(aid, xid), proposed });
  }

  /**
   * Record that the local member signs the body `said` that `maker` made. Written before the signature goes out, so that a
   * process that ends in between counts one body too many and never one too few.
   *
   * @returns False when it has signed as many bodies of that member as it may.
   */
  cosign(aid: string, xid: string, maker: string, said: string): boolean {
    const row = this.get(aid, xid)!, { [maker]: signed = [], ...others } = row.cosigned ?? {};
    if (signed.includes(said)) return true;
    if (signed.length >= MAX_GROUP_BODIES) return false;
    this.write(aid, xid, { ...row, cosigned: { ...others, [maker]: [...signed, said] } });
    return true;
  }

  /** The signed message of `aid` in the round, or null while it made none or once the round is over. */
  own(aid: string, xid: string): OwnMessage | null {
    const row = this.get(aid, xid);
    return row?.own && row.signedAt ? { wire: new TextEncoder().encode(row.own), signedAt: row.signedAt } : null;
  }

  /** Keep the issuee's accepted reply until its signer is known to be current. The first one fixes the round. */
  holdReply(aid: string, xid: string, heldReply: HeldReplyShape): void {
    this.write(aid, xid, { ...this.get(aid, xid), heldReply, phase: "commit" });
  }

  /** The salts of the held reply are kept: nothing of it is needed any more. */
  settleReply(aid: string, xid: string): void {
    const { heldReply: _, ...row } = this.get(aid, xid)!;
    this.write(aid, xid, row);
  }

  /** Take the held reply back, because newer keys of the issuee superseded its signer: the round waits for a reply again. */
  refuseReply(aid: string, xid: string): void {
    const { heldReply: _, ...row } = this.get(aid, xid)!;
    this.write(aid, xid, { ...row, phase: "agree" });
  }

  /** Record the code of a peer's key that no salt is derived from, or that the peer's newest message has none. */
  noteUnsupported(aid: string, xid: string, code: string | null): void {
    const { unsupported, ...row } = this.get(aid, xid)!;
    const isNoted = (unsupported ?? null) === code;
    if (!isNoted) this.write(aid, xid, code === null ? row : { ...row, unsupported: code });
  }

  /** Move an open round on to `phase`. */
  advance(aid: string, xid: string, phase: DhkePhase): void {
    const row = this.get(aid, xid);
    if (row && row.outcome === undefined && row.phase !== phase) this.write(aid, xid, { ...row, phase });
  }

  /**
   * Hold a query until its round can take it.
   *
   * - an authenticated one is kept alone: consent answers it, and a newer one replaces it
   * - of unproven ones the first {@link MAX_RAW_QUERIES} stay. Any of them can be forged, so none removes another
   */
  hold(aid: string, xid: string, kind: HeldQueryKind, wire: Uint8Array): void {
    const id = new Diger({ code: MtrDex.Blake3_256, raw: Diger.digest(wire, MtrDex.Blake3_256) }).qb64;
    const held = this.held(aid, xid);
    if (held.some((query) => query.id === id && query.kind === kind)) return;
    if (kind === "raw" && held.length >= MAX_RAW_QUERIES) return;
    this.db.transaction(() => {
      if (kind === "authenticated") this.dropHeld(aid, xid);
      this.db.heldq.pin([aid, xid, kind, id], wire);
    });
  }

  /** The queries held for the round: one that proved its sender, or up to {@link MAX_RAW_QUERIES} that did not. */
  held(aid: string, xid: string): HeldQuery[] {
    const rows = [...this.db.heldq.getTopItemIter([aid, xid, ""])];
    return rows.map(([[, , kind, id], wire]) => ({ id, kind: kind as HeldQueryKind, wire }));
  }

  /** Hold one query no more, because it was tried. */
  releaseOne(aid: string, xid: string, { kind, id }: HeldQuery): void {
    this.db.heldq.rem([aid, xid, kind, id]);
  }

  /** Hold no query any more. True when one was held. */
  release(aid: string, xid: string): boolean {
    if (this.held(aid, xid).length === 0) return false;
    this.dropHeld(aid, xid);
    return true;
  }

  private dropHeld(aid: string, xid: string): void {
    if (this.held(aid, xid).length > 0) this.db.heldq.trim([aid, xid, ""]);
  }

  /**
   * Mark the round over; the first outcome stays. What the round no longer needs leaves the row with its queries.
   *
   * The secrets are in another database. The fact tells the operation owners to delete them, whoever ended the round.
   */
  end(aid: string, xid: string, outcome: DhkeOutcome, now: number, code?: SpurnCode): void {
    const row = this.get(aid, xid);
    if (!row || row.outcome !== undefined) return;
    const { grant, sender, recipient, role, phase, registries, due, custodian, unsupported } = row;
    const at = makeNowIso8601(new Date(now));
    const ended: DhkeRoundRecordShape = {
      grant,
      sender,
      recipient,
      role,
      phase,
      registries,
      due,
      outcome,
      at,
      ...(custodian && { custodian }),
      ...(code && { code }),
      ...(unsupported && { unsupported }),
    };
    this.db.transaction(() => {
      this.write(aid, xid, ended);
      this.dropHeld(aid, xid);
    });
    this.db.facts.send({ kind: "roundEnded", aid, xid });
  }

  /**
   * The Grant was accepted.
   *
   * - an individual issuer that anchored its update goes on waiting for the Admit; without an update its round is
   *   `confirmed`
   * - an issuer group's member goes on waiting for the Admit, also one that took no part in the round
   * - an issuee whose issuer is in this Habery too is not done when the issuer is: it needs its own proof
   * - every other issuee's round is `confirmed`
   */
  confirm(grant: SerderKERI, now: number): void {
    const xid = grantTransactionId(grant), parties = this.partiesOf(grant);
    for (const aid of parties) {
      const row = this.get(aid, xid)!;
      const isIssuer = row.role === "issuer", isGroup = !!this.db.getHab(aid)?.mid;
      if (isIssuer && isGroup) this.advance(aid, xid, "confirm");
      const waitsForAdmit = isIssuer && (isGroup || row.phase === "confirm");
      const waitsForProof = !isIssuer && parties.includes(grant.pre!) && !this.isProven(aid, xid, row);
      if (!waitsForAdmit && !waitsForProof) this.end(aid, xid, "confirmed", now);
    }
  }

  /** The issuee's Admit of `grant` was accepted: a local issuer's round ends `shared`. */
  share(grant: SerderKERI, now: number): void {
    const row = this.ofGrant(grant.pre!, grant);
    if (row?.role === "issuer") this.end(grant.pre!, grantTransactionId(grant), "shared", now);
  }

  /** The issuee's Spurn of `grant` was accepted: the round of every local party that had consented ends `spurned`. */
  spurn(grant: SerderKERI, spurn: SerderKERI, now: number): void {
    const xid = grantTransactionId(grant), code = spurnCodeOf(spurn);
    for (const aid of this.partiesOf(grant)) {
      const isConsented = this.get(aid, xid)!.phase !== "declare";
      if (isConsented) this.end(aid, xid, "spurned", now, code);
    }
  }

  /**
   * A Grant leaves the store unaccepted, with the queries held for it. A round without consent goes with it. A party that
   * had consented keeps the row, `expired`.
   */
  forget(grant: SerderKERI, now: number): void {
    const xid = grantTransactionId(grant);
    for (const aid of this.partiesOf(grant)) {
      const { phase, outcome } = this.get(aid, xid)!;
      const isKept = phase !== "declare" || outcome !== undefined;
      if (isKept) this.end(aid, xid, "expired", now);
      else this.db.dhrd.rem([aid, xid]);
      this.dropHeld(aid, xid);
    }
  }

  /**
   * Whether a local party depends on the pending `grant` beyond its exchange deadline: the issuer staged its update,
   * or the issuee replied and the issuer may have anchored one. The round's owner then ends it, not the deadline.
   */
  isCommitted(grant: SerderKERI): boolean {
    const xid = grantTransactionId(grant);
    return this.partiesOf(grant).some((aid) => {
      const { phase, outcome } = this.get(aid, xid)!;
      return phase === "confirm" && outcome === undefined;
    });
  }

  /**
   * Whether the round of a local party ends the pending `grant`, and not a deadline of the store: it is committed, or its
   * members still sign it. A person signs, so that takes longer than the ten seconds a partly signed message is kept.
   */
  isHeld(grant: SerderKERI): boolean {
    const xid = grantTransactionId(grant);
    const isAwaitingSignatures = this.partiesOf(grant).some((aid) => {
      const { phase, outcome } = this.get(aid, xid)!;
      return phase === "sign" && outcome === undefined;
    });
    return isAwaitingSignatures || this.isCommitted(grant);
  }

  /** The rounds that go on at `now` (epoch ms), as `<AID>.<transaction>`; the others need no secret. */
  liveKeys(now: number): Set<string> {
    const keys = new Set<string>();
    for (const { aid, xid, row } of this.entries()) {
      const isCommitted = row.phase === "confirm" && row.outcome === undefined;
      if (isCommitted || this.open(aid, xid, now)) keys.add(`${aid}.${xid}`);
    }
    return keys;
  }

  /** Every row of the store, with its key. */
  *entries(): Iterable<PartyRow> {
    for (const [[aid, xid], row] of this.db.dhrd.getTopItemIter()) yield { aid, xid, row };
  }

  /** The local parties of `grant` that have a round under it. */
  private partiesOf(grant: SerderKERI): string[] {
    const recipient = grant.sad?.ri;
    const parties = [grant.pre, recipient].filter((aid): aid is string => typeof aid === "string");
    return parties.filter((aid) => this.ofGrant(aid, grant) !== null);
  }

  /** Whether an issuee holds the proven root of each registry of its round. */
  private isProven(aid: string, xid: string, { registries = [] }: DhkeRoundRecord): boolean {
    return registries.every((registry) => this.db.scope.get([scopeId(xid, registry)])?.holders?.includes(aid) ?? false);
  }

  private write(aid: string, xid: string, row: DhkeRoundRecordShape): void {
    this.db.dhrd.pin([aid, xid], new DhkeRoundRecord(row));
  }
}
