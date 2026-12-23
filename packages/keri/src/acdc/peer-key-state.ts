/**
 * Whether the keys a peer signed with are still its keys, as the peer's witnesses say now.
 *
 * An issuer that derives a salt from a reply signed under rotated-out keys shares its credential with whoever holds
 * those keys. This store may not know of the rotation, so the witnesses are asked after the reply came:
 *
 * - only the word of a witness the accepted key state names counts, or of the relay an edge sends every query through.
 *   The peer itself, and any other identifier, may be the attacker
 * - one witness that names the same establishment event is enough, if it said so after the question, give or take
 *   {@link NOTICE_CLOCK_TOLERANCE_MS}. Whoever stole rotated-out keys can send a notice from before the rotation again
 * - one witness that names a newer one is enough too, and no other witness overrules it: the KEL is then fetched, and the
 *   reply is refused once the newer event is accepted here. A delegated rotation can wait long for its approval
 * - a peer without witnesses, and an identifier of this Habery, leave nothing to ask
 *
 * What was asked and heard is in memory only: a new process asks again.
 */
import type { Habery } from "../app/identity/habbing.ts";
import { AskSchedule } from "../core/ask-schedule.ts";
import { timestampDueMs } from "../core/due.ts";
import type { KeyStateNoticeFact, Outlet } from "../core/packets.ts";
import { type AskRequest, QUERY_ANSWER_LIMIT_MS, type QueryRequest } from "../core/requests.ts";

/**
 * How long before the question a witness may have dated its confirmation, in milliseconds: its clock may run behind. Six
 * seconds are what KRAM's default windows give a single-key message (`d + sl`).
 */
export const NOTICE_CLOCK_TOLERANCE_MS = 6_000;

/**
 * What is known about the signer of a peer's message.
 *
 * - `current`: a witness confirmed it, or there is none to ask
 * - `pending`: no witness answered yet, or one named newer key state that is not accepted here
 * - `superseded`: newer key state is accepted here
 */
export type SignerStanding = "current" | "pending" | "superseded";

/** The peer's message in question. */
export interface PeerMessage {
  /** The DH transaction it belongs to. */
  xid: string;
  /** Who signed it. */
  pre: string;
  /** SAID of the establishment event it is signed under. */
  signedAt: string;
}

/** What the witnesses said since the first question about one transaction. */
interface WitnessWord {
  /** When the first question was asked (epoch ms). */
  askedAt: number;
  isConfirmed: boolean;
  /** Hexadecimal sequence number of the newer establishment event one of them named. */
  newer: string | null;
}

/** An establishment event by its hexadecimal sequence number and SAID. */
interface Establishment {
  s: string;
  d: string;
}

/** Collaborators of {@link PeerKeyState}. */
export interface PeerKeyStateDeps {
  hby: Habery;
  /** The local identifier that signs the questions. */
  signer: string;
  /** The query sender's input. */
  asks: Outlet<AskRequest>;
  /** The identifier of the relay every query of this edge goes to; absent without one. */
  relay?: string;
}

/** Owner of the questions one local identifier has about its peers' key state. */
export class PeerKeyState {
  private readonly words = new Map<string, WitnessWord>();
  private readonly schedule = new AskSchedule();

  constructor(private readonly deps: PeerKeyStateDeps) {}

  /** What is known about the signer of `message`. Reads only. */
  standing({ xid, pre, signedAt }: PeerMessage): SignerStanding {
    const kever = this.deps.hby.db.getKever(pre, { refresh: true })!;
    const isSuperseded = kever.lastEst.d !== signedAt;
    if (isSuperseded) return "superseded";
    const hasWitnessToAsk = !this.deps.hby.habs.has(pre) && kever.wits.length > 0;
    if (!hasWitnessToAsk) return "current";
    const word = this.words.get(xid);
    const isNewerNamed = word !== undefined && word.newer !== null;
    return word?.isConfirmed && !isNewerNamed ? "current" : "pending";
  }

  /** Ask one witness, or fetch the newer events one of them named; due again after 8 s, doubling to 60 s. */
  ask({ xid, pre }: PeerMessage, now: number): void {
    const word = this.words.get(xid) ?? { askedAt: now, isConfirmed: false, newer: null };
    this.words.set(xid, word);
    const query = this.question(pre, word);
    for (const due of this.schedule.retried(xid, [query], now)) this.deps.asks.append({ kind: "ask", query: due });
  }

  private question(pre: string, { newer }: WitnessWord): QueryRequest {
    const wits = [...this.deps.hby.db.getKever(pre)!.wits];
    const address = { pre, signer: this.deps.signer, wits, answerWithinMs: QUERY_ANSWER_LIMIT_MS };
    if (newer !== null) return { ...address, route: "logs", q: { s: newer } };
    return { ...address, route: "ksn", q: { fn: "0", s: "0" } };
  }

  /** When the next question is due (epoch ms), or null when nothing is asked. */
  askAt(xid: string): number | null {
    return this.schedule.askAt(xid, null);
  }

  /** Take an accepted notice about `message`'s signer. One that came before the question says nothing. */
  hear({ xid, pre, signedAt }: PeerMessage, notice: KeyStateNoticeFact): void {
    const word = this.words.get(xid);
    const isAnswer = word !== undefined && notice.pre === pre && this.isWitness(pre, notice.aid);
    if (!isAnswer) return;
    const establishment = this.establishmentOf(notice);
    if (establishment === null) return;
    if (establishment.d !== signedAt) {
      word.newer = establishment.s;
      return;
    }
    const saidAt = timestampDueMs(notice.stamp);
    const isFresh = saidAt !== null && saidAt >= word.askedAt - NOTICE_CLOCK_TOLERANCE_MS;
    if (isFresh) word.isConfirmed = true;
  }

  private isWitness(pre: string, attester: string): boolean {
    const isListed = this.deps.hby.db.getKever(pre)?.wits.includes(attester) ?? false;
    return isListed || attester === this.deps.relay;
  }

  /** The establishment event in force at the event a notice names. Only a notice that is not stale is ever accepted. */
  private establishmentOf({ pre, sn, said }: KeyStateNoticeFact): Establishment | null {
    const { db } = this.deps.hby, kever = db.getKever(pre)!;
    const isAhead = sn > kever.sn;
    if (!isAhead) return { s: String(kever.lastEst.s), d: kever.lastEst.d };
    const named = db.ksns.get([said])?.ee;
    return typeof named?.s === "string" && typeof named.d === "string" ? { s: named.s, d: named.d } : null;
  }

  /** Forget a transaction whose question is answered or no longer asked. */
  forget(xid: string): void {
    this.words.delete(xid);
    this.schedule.forget(xid);
  }

  /** Forget every question. */
  close(): void {
    for (const xid of [...this.words.keys()]) this.forget(xid);
  }
}
