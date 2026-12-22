/**
 * The packets that tell a background worker to look: what happened, never the work itself, which the store holds.
 *
 * - a fact is sent where protocol state is committed, on the port of the store object it was committed to
 *   (`Baser`, `Reger`, `RegBaser`; `Manager` for keys), so no committing instance can exist without one
 * - the fact router is the only reader of those ports, and copies each fact to the inputs of the workers that
 *   depend on its kind
 * - a request packet is a component telling a worker about work it just gave it
 * - a worker's own input Deck is read by that worker alone
 */
import type { Deck } from "./deck.ts";

/** Accepted key state advanced, or a late attachment changed an accepted event. */
export interface KelFact {
  kind: "kel";
  pre: string;
  said: string;
}

/** A witness signature was added to an event. */
export interface ReceiptFact {
  kind: "receipt";
  pre: string;
  said: string;
}

/** The stored URL of endpoint `eid` changed. */
export interface LocationFact {
  kind: "location";
  eid: string;
}

/** An end role of `cid` was added or changed. */
export interface EndRoleFact {
  kind: "endRole";
  cid: string;
}

/** An exchange message was accepted or retained, and its handler has stored what it stores. */
export interface ExnFact {
  kind: "exn";
  said: string;
}

/** A schema was stored. */
export interface SchemaFact {
  kind: "schema";
  said: string;
}

/** An OOBI job row was written: queued, or an authentication ended. */
export interface OobiFact {
  kind: "oobi";
  url: string;
  table: "oobis" | "woobi" | "rmfa";
}

/** Something was stored in an escrow that a pass may now be able to act on, or whose expiry must be learned. */
export interface EscrowedFact {
  kind: "escrowed";
  family: string;
  id: string;
}

/** A registry event was accepted, or an opening for one was retained. */
export interface RegistryFact {
  kind: "registry";
  regk: string;
}

/** A credential was saved. */
export interface CredentialFact {
  kind: "credential";
  said: string;
}

/** A registry root was retained. */
export interface RootFact {
  kind: "root";
  aid: string;
}

/** A local habitat was created, joined or removed, or a group's member lists changed. */
export interface HabitatFact {
  kind: "habitat";
  pre: string;
}

/** Keys became usable: signers were held or imported, or the keeper's encryption changed. */
export interface SignerHeld {
  kind: "signerHeld";
  /** Qualified public keys, for logs and tests; receivers re-check everything they parked. */
  pubs: string[];
}

/** An accepted event's authorizing source seal was newly stored. */
export interface AnchoredFact {
  kind: "anchored";
  pre: string;
  said: string;
}

/** KRAM stored a cache row that expires at `due` (epoch milliseconds). */
export interface StagedFact {
  kind: "staged";
  due: number;
}

/** The delegation worker finished a step that group counseling waits on. */
export interface Delegated {
  kind: "delegated";
  pre: string;
  said: string;
}

/** Something committed that a worker may be waiting on. */
export type Fact =
  | KelFact
  | ReceiptFact
  | LocationFact
  | EndRoleFact
  | ExnFact
  | SchemaFact
  | OobiFact
  | EscrowedFact
  | RegistryFact
  | CredentialFact
  | RootFact
  | HabitatFact
  | SignerHeld
  | AnchoredFact
  | StagedFact
  | Delegated;

/**
 * A worker was given work by a local component.
 *
 * - `begun`: a delegation workflow
 * - `counseled`: a group event, or new inputs for one
 * - `tracked`: a TEL event to publish
 * - `parked`: another caller of the cue pass parked a cue
 * - `configured`: the query sender's default signer
 * - `queried`: a query request
 */
export interface Requested {
  kind: "begun" | "counseled" | "tracked" | "parked" | "configured" | "queried";
}

/** A packet a worker puts on its own Deck or composition puts there first: start, or the last pass got somewhere. */
export interface OwnPacket {
  kind: "started" | "progressed";
}

/** What a worker's input Deck carries. */
export type WorkPacket = Fact | Requested | OwnPacket;

/** An output connection: the append end of another component's input Deck. */
export type PacketPort<T> = Pick<Deck<T>, "append">;

/**
 * The output of a store object for its facts, with at most one reader.
 *
 * With no reader connected a fact is discarded: a host that runs no workers accumulates nothing, and a runtime that
 * starts later reads the stored rows because of `started`.
 */
export class FactPort {
  private reader: PacketPort<Fact> | null = null;

  /** Connect the one reader; a second is a composition error. */
  connect(reader: PacketPort<Fact>): void {
    if (this.reader) throw new Error("A fact port has one reader, and this one is already connected.");
    this.reader = reader;
  }

  /** Disconnect the reader, so another may connect. */
  disconnect(): void {
    this.reader = null;
  }

  /** Hand `fact` to the reader, if any. */
  send(fact: Fact): void {
    this.reader?.append(fact);
  }
}
