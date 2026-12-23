/**
 * How many exchanges strangers may leave waiting here, and what happens when there is no room.
 *
 * AIDs are free, so a sender costs nothing and only a limit bounds what is kept for a person who has not answered yet.
 * These are deployment caps, not protocol maxima: a host may change them, and a peer is told nothing.
 *
 * - a blind-share Grant waits until its person consents: in the escrow of missing proofs, or in that of missing schemas
 *   while the schema of its credential is unknown here. The Grants in both are counted, and one that no identifier here is
 *   a party of, or whose transaction has the round of another Grant, does not wait at all
 * - an Apply or an Offer that opens an exchange waits for an answer as long as KRAM keeps its thread row
 */
import type { SerderKERI } from "cesr-ts";
import { type DhkeRounds, grantTransactionId } from "../../acdc/dhke-rounds.ts";
import type { DhkeRoundRecord } from "../../core/records.ts";
import type { ParkedLimitKind } from "../../core/requests.ts";
import type { Baser } from "../../db/basing.ts";

/** The caps on waiting exchanges. */
export interface ParkedLimits {
  /** Blind-share Grants of one sender without consent. */
  grantsPerSender: number;
  /** Blind-share Grants without consent, of all senders. */
  grants: number;
  /** Registries one blind-share Grant leaves to its DH round. */
  registriesPerGrant: number;
  /** Unanswered Applies and Offers of one sender that opened an exchange. */
  openersPerSender: number;
  /** Unanswered Applies and Offers that opened an exchange, of all senders. */
  openers: number;
}

export const DEFAULT_PARKED_LIMITS: Readonly<ParkedLimits> = Object.freeze({
  grantsPerSender: 4,
  grants: 64,
  registriesPerGrant: 8,
  openersPerSender: 8,
  openers: 1024,
});

/** Whether a newcomer may wait here: it has room, room is made by removing one Grant, or a limit refuses it. */
export type ParkingDecision =
  | { kind: "room" }
  | { kind: "evict"; grant: string }
  | { kind: "refuse"; limit: ParkedLimitKind };

const ROOM: ParkingDecision = { kind: "room" };

function refused(limit: ParkedLimitKind): ParkingDecision {
  return { kind: "refuse", limit };
}

/** The Grants that are stored and not accepted, once each: those that miss a proof, and those that miss a schema. */
function pendingGrants(db: Baser): Iterable<SerderKERI> {
  const pending = new Map<string, SerderKERI>();
  for (const escrow of [db.epse, db.emse]) {
    for (const [, serder] of escrow?.getTopItemIter() ?? []) {
      if (serder.route === "/ipex/grant") pending.set(serder.said!, serder);
    }
  }
  return pending.values();
}

/** The rounds of the pending Grants that wait for the consent of a person here. */
function parkedGrants(db: Baser, rounds: DhkeRounds): DhkeRoundRecord[] {
  const parked: DhkeRoundRecord[] = [];
  for (const grant of pendingGrants(db)) {
    const recipient = grant.sad?.ri;
    const row = typeof recipient === "string" ? rounds.ofGrant(recipient, grant) : null;
    const isUnanswered = row?.phase === "declare" && row.outcome === undefined;
    if (isUnanswered) parked.push(row);
  }
  return parked;
}

/**
 * The senders the person has a relation with: an AID whose OOBI was resolved here, or one that a credential from an
 * earlier DH round is held from.
 */
function relatedSenders(db: Baser, rounds: DhkeRounds): ReadonlySet<string> {
  const related = new Set<string>();
  for (const [, { cid }] of db.roobi.getTopItemIter()) if (cid) related.add(cid);
  for (const { row: { role, outcome, sender } } of rounds.entries()) {
    const isHeldFrom = role === "issuee" && outcome === "confirmed";
    if (isHeldFrom && sender) related.add(sender);
  }
  return related;
}

/**
 * Decide whether a new blind-share Grant from a remote sender may be parked.
 *
 * When the store is full the newcomer is refused, so that a flood of fresh AIDs cannot push out a Grant that waits for
 * its person. Only a sender the person has a relation with gets room, from the newest Grant of a sender without one.
 */
export function parkGrant(
  db: Baser,
  rounds: DhkeRounds,
  limits: Readonly<ParkedLimits>,
  { sender, registries }: { sender: string; registries: readonly string[] },
): ParkingDecision {
  if (registries.length > limits.registriesPerGrant) return refused("registriesPerGrant");
  const parked = parkedGrants(db, rounds);
  const ofSender = parked.filter((row) => row.sender === sender);
  if (ofSender.length >= limits.grantsPerSender) return refused("grantsPerSender");
  if (parked.length < limits.grants) return ROOM;
  const related = relatedSenders(db, rounds);
  if (!related.has(sender)) return refused("grants");
  const strangers = parked.filter((row) => !related.has(row.sender!));
  const newest = strangers.reduce<DhkeRoundRecord | null>((last, row) => laterOf(db, last, row), null);
  return newest ? { kind: "evict", grant: newest.grant! } : refused("grants");
}

/** Of two parked Grants, the one dated later. */
function laterOf(db: Baser, one: DhkeRoundRecord | null, other: DhkeRoundRecord): DhkeRoundRecord {
  return one && receivedAt(db, one) >= receivedAt(db, other) ? one : other;
}

/** When this store received a parked Grant; its sender's own date proves nothing. */
function receivedAt(db: Baser, { grant }: DhkeRoundRecord): string {
  return db.exchangeMeta.get([grant!])?.receiverTime ?? "";
}

/** Whether `serder` is an Apply or Offer that opens an exchange, so that its thread waits for an answer. */
export function isOpener(serder: SerderKERI): boolean {
  return serder.ilk === "xip" && (serder.route === "/ipex/apply" || serder.route === "/ipex/offer");
}

/** The accepted openers in KRAM's live thread rows that nobody has answered, by sender. */
function* waitingOpeners(db: Baser): Iterable<string> {
  for (const [[sender, xid, said]] of db.tmsc.getTopItemIter()) {
    if (xid !== said || db.erpy.get([said])) continue;
    const serder = db.exns.get([said]);
    if (serder && isOpener(serder)) yield sender;
  }
}

/** Decide whether a new Apply or Offer of a remote sender may open another thread. */
export function parkOpener(db: Baser, limits: Readonly<ParkedLimits>, sender: string): ParkingDecision {
  const waiting = [...waitingOpeners(db)];
  if (waiting.length >= limits.openers) return refused("openers");
  const ofSender = waiting.filter((waiter) => waiter === sender);
  return ofSender.length >= limits.openersPerSender ? refused("openersPerSender") : ROOM;
}

/** Remove KRAM's thread row of a refused exchange, so refused ones do not pile up for the life of their thread. */
export function dropThreadRow(db: Baser, serder: SerderKERI): void {
  db.tmsc.rem([serder.pre!, grantTransactionId(serder), serder.said!]);
}
