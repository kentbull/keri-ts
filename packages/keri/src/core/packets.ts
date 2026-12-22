/**
 * The packets that tell a background worker to look: what happened, never the work itself, which the store holds.
 *
 * - a fact is appended where protocol state is committed, to the Deck of the store it was committed to
 *   (`Baser.facts`); `Manager.signerHeld` is the same for held signers
 * - the fact router is the only reader of those two, and copies each packet to the inputs of the workers that
 *   depend on it
 * - a worker's own input Deck is read by that worker alone
 */
import type { Deck } from "./deck.ts";

/** Accepted key state advanced for `pre`, by whichever processor accepted the event. */
export interface KelFact {
  kind: "kel";
  pre: string;
}

/** A location record for endpoint `eid` was written. */
export interface LocationFact {
  kind: "location";
  eid: string;
}

/** An end role of `cid` was written. */
export interface EndRoleFact {
  kind: "endRole";
  cid: string;
}

/** A local habitat was created, joined or removed. */
export interface HabitatFact {
  kind: "habitat";
  pre: string;
}

/** A well-known authentication job was queued in `woobi.`. */
export interface WellKnownFact {
  kind: "wellKnown";
  url: string;
}

/** Something committed to the store that a worker may be waiting on. */
export type Fact = KelFact | LocationFact | EndRoleFact | HabitatFact | WellKnownFact;

/** Signers were held, or the keeper's encryption changed: work that could not be signed may be signable. */
export interface SignerHeld {
  kind: "signerHeld";
  /** Qualified public keys of the held signers; empty for an encryption change. */
  pubs: string[];
}

/** What the fact router delivers. */
export type RoutedPacket = Fact | SignerHeld;

/** A packet a worker puts on its own Deck: it started, or its last pass got somewhere. */
export interface OwnPacket {
  kind: "started" | "progressed";
}

/** What a worker's input Deck carries. */
export type WorkPacket = RoutedPacket | OwnPacket;

/** An output connection: the append end of another component's input Deck. */
export type PacketPort<T> = Pick<Deck<T>, "append">;
