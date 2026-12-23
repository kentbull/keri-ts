/**
 * The packets that tell a background worker to look: what happened, never the work itself.
 *
 * - a fact is sent where protocol state is committed, on the port of the store object it was committed to
 *   (`Baser`, `Reger`, `RegBaser`, `Mailboxer`; `Manager` for keys), so no committing instance can exist without one
 * - an operation that lives in memory (an issuance, a group event's receipts) sends its facts on the `Baser`'s port,
 *   after the change they name
 * - the fact router is the only reader of those ports, and copies each fact to the inputs of the workers that
 *   depend on its kind
 * - a nudge is a component telling a worker to look at work it was just given; the packet carries none of that work.
 *   The work a protocol processor decides somebody must do, which no store holds, is in `requests.ts`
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
export interface RegistryRootFact {
  kind: "registryRoot";
  aid: string;
}

/** The DH round of the local individual `aid` in transaction `xid` got its outcome, so its secrets have no use any more. */
export interface RoundEndedFact {
  kind: "roundEnded";
  aid: string;
  xid: string;
}

/** A local habitat was created, joined or removed, or a group's member lists changed. */
export interface HabitatFact {
  kind: "habitat";
  pre: string;
}

/**
 * An attester's notice about the key state of `pre` was accepted.
 *
 * It says what the attester `aid` holds, not that the KEL grew here: the notice may be ahead of it. It is sent for every
 * accepted notice, even one that repeats what is stored, because a key-state query waits for the notice itself.
 */
export interface KeyStateNoticeFact {
  kind: "keyStateNotice";
  pre: string;
  aid: string;
  /** Sequence number and SAID of the event the notice names. */
  sn: number;
  said: string;
  /** When the attester dated the notice (ISO 8601). An old notice can be sent again by anyone who has it. */
  stamp: string;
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
export interface KramStagedFact {
  kind: "kramStaged";
  due: number;
}

/** The delegation worker finished a step that group counseling waits on. */
export interface DelegationAdvanced {
  kind: "delegationAdvanced";
  pre: string;
  said: string;
}

/** The delegation worker gave a delegated event up, unapproved; group counseling ends with it. */
export interface DelegationEnded {
  kind: "delegationEnded";
  pre: string;
  said: string;
}

/** An OOBI job ended: its terminal row, resolved or failed, was written and its queued rows are gone. */
export interface OobiEnded {
  kind: "oobiEnded";
  url: string;
}

/** A TEL event finished local publication (`ctel.`). */
export interface TelPublished {
  kind: "telPublished";
  pre: string;
  sn: number;
}

/** A mailbox message was stored for `topic`, the mailbox's prefix and topic as one key. */
export interface MailStored {
  kind: "mailStored";
  topic: string;
}

/** The runtime's poller took in one batch of mail and its escrow pass ran. */
export interface MailTaken {
  kind: "mailTaken";
  pre: string;
}

/** An issuance this process holds began, moved, sent what it owed, or ended. */
export interface IssuanceFact {
  kind: "issuance";
  grant: string;
}

/** A group IPEX message this process holds began, moved or ended, or was completed by the other members. */
export interface GroupIpexFact {
  kind: "groupIpex";
  said: string;
}

/** A presentation this process holds began, had a delivery attempt, or ended. */
export interface PresentationFact {
  kind: "presentation";
  said: string;
}

/** An Unblind this process holds began, moved, sent what it owed, or ended. */
export interface UnblindingFact {
  kind: "unblinding";
  grant: string;
}

/** A counseled group event changed stage, was completed, superseded or given up, or a receipt attempt for it ended. */
export interface GroupEventFact {
  kind: "groupEvent";
  pre: string;
  sn: number;
}

/** Publishing the KEL of `pre` to one of its mailboxes succeeded, failed or was given up. */
export interface KelPublicationFact {
  kind: "kelPublication";
  pre: string;
}

/** Something committed that a worker may be waiting on. */
export type Fact =
  | KelFact
  | KeyStateNoticeFact
  | ReceiptFact
  | LocationFact
  | EndRoleFact
  | ExnFact
  | SchemaFact
  | OobiFact
  | EscrowedFact
  | RegistryFact
  | CredentialFact
  | RegistryRootFact
  | RoundEndedFact
  | HabitatFact
  | SignerHeld
  | AnchoredFact
  | KramStagedFact
  | DelegationAdvanced
  | DelegationEnded
  | OobiEnded
  | TelPublished
  | MailStored
  | MailTaken
  | IssuanceFact
  | GroupIpexFact
  | PresentationFact
  | UnblindingFact
  | GroupEventFact
  | KelPublicationFact;

/** What a {@link Fact} says changed. */
export type FactKind = Fact["kind"];

/**
 * A worker was given work by a local component.
 *
 * - `begun`: a delegation workflow, an IPEX operation, or an operation or session of the boot service
 * - `released`: an operation that a pass skipped because another caller was stepping it
 * - `counseled`: a group event, or new inputs for one
 * - `tracked`: a TEL event to publish
 * - `configured`: the query sender's default signer
 * - `answered`: a peer's DH or Unblind message that an owner took
 * - `topics`: the mailbox topics to poll for changed
 * - `signalPushed`: a signal, which has an expiry to learn
 * - `watched`: a watch on stored state, which has a deadline to learn
 */
export interface Nudge {
  kind:
    | "begun"
    | "released"
    | "counseled"
    | "tracked"
    | "configured"
    | "answered"
    | "topics"
    | "signalPushed"
    | "watched";
}

/** A caller asked a worker to look at one identifier again; what it asked for is kept in the worker. */
export interface PromptNudge {
  kind: "prompted";
  pre: string;
}

/**
 * What one poll of a mailbox said about the mailbox's standing toward the polling identifier.
 *
 * - `served`: it is evidently reachable, so a publication to it that was given up is tried again
 * - `unauthorized`: it answered 403, so it cannot authenticate the identifier against the KEL it holds; the
 *   publisher forgets what it was given and posts the KEL again
 */
export interface PolledPacket {
  kind: "polled";
  outcome: "served" | "unauthorized";
  /** The polled identifier (the group, for a group's mailbox). */
  pre: string;
  /** The mailbox's AID. */
  mailbox: string;
}

/** A packet a worker puts on its own Deck or composition puts there first: start, or the last pass got somewhere. */
export interface OwnNudge {
  kind: "started" | "progressed";
}

/** What a worker's input Deck carries. */
export type WorkPacket = Fact | Nudge | PromptNudge | PolledPacket | OwnNudge;

/** One kind of packet, picked out of {@link WorkPacket}. */
export type PacketOf<K extends WorkPacket["kind"]> = Extract<WorkPacket, { kind: K }>;

/**
 * The packets one pass answers.
 *
 * A pass always looks at what it holds in memory. It scans stored rows for new work only when a packet names some,
 * or when {@link PacketBatch.isFull} says that nothing was looked at before.
 */
export class PacketBatch {
  /** Everything has to be looked at: the worker just started, or a caller runs one pass by itself. */
  static readonly full: PacketBatch = new PacketBatch([{ kind: "started" }]);

  readonly isFull: boolean;

  constructor(private readonly packets: readonly WorkPacket[]) {
    this.isFull = this.has("started");
  }

  /** Whether a packet of `kind` is among them. */
  has(kind: WorkPacket["kind"]): boolean {
    return this.packets.some((packet) => packet.kind === kind);
  }

  /** The packets of one kind, oldest first. */
  of<K extends WorkPacket["kind"]>(kind: K): PacketOf<K>[] {
    return this.packets.filter((packet): packet is PacketOf<K> => packet.kind === kind);
  }
}

/** An output connection: the append end of another component's input Deck. */
export type Outlet<T> = Pick<Deck<T>, "append">;

/**
 * The output of a store object for its facts, with at most one reader.
 *
 * With no reader connected a fact is discarded: a host that runs no workers accumulates nothing, and a runtime that
 * starts later reads the stored rows because of `started`.
 */
export class FactPort {
  private reader: Outlet<Fact> | null = null;

  /** Connect the one reader; a second is a composition error. */
  connect(reader: Outlet<Fact>): void {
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

/**
 * The input of a worker whose loop may not be running.
 *
 * The loop connects its own Deck. With no loop a packet is discarded, so a process that begins operations and runs no
 * workers accumulates nothing, and a loop that starts later finds them because it looks at everything first.
 */
export class WorkPort implements Outlet<WorkPacket> {
  private reader: Deck<WorkPacket> | null = null;

  /** Connect the one reader; a second loop over the same input is a composition error. */
  connect(reader: Deck<WorkPacket>): void {
    if (this.reader) throw new Error("A worker has one loop, and this one is already running.");
    this.reader = reader;
  }

  /** Disconnect the reader, so a later loop may connect. */
  disconnect(): void {
    this.reader = null;
  }

  /** Whether a loop reads this input. */
  get isConnected(): boolean {
    return this.reader !== null;
  }

  /** Hand `packet` to the running loop, if any; the result is how many wait. */
  append(packet: WorkPacket): number {
    return this.reader?.append(packet) ?? 0;
  }
}
