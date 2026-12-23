/**
 * Runtime-owned registry of IPEX auxiliary owners (DH and Unblind), keyed by local identifier.
 *
 * The runtime registers one query receiver and one reply resource per route. Both resolve the
 * addressed local identifier at dispatch time and create that identifier's owner then, so a wallet
 * with several identifiers needs no owner before the first message and no hook when an identifier
 * is made, joined or reloaded.
 *
 * Dispatch key: an `/ipex/*` message carries the sender (`pre`) and the transaction id (`q.x` for
 * a query, `a.x` for a reply) but no recipient. The addressed local identifier is, from stored state:
 * the holder of an approved operation for that id; for DH the party `sender` addresses by the open round stored for that
 * transaction ({@link DhkeRounds.takes}), and for Unblind the sender of a Grant addressed to `sender`; and, for a local
 * group, itself when it is `sender` (its own members' contributions, which KRAM must pool). Exactly one
 * such identifier owns the message; none or several leave it unowned, which is exactly a runtime without
 * that owner: queries drop as `missingProcessor` before KRAM, and replies fail with the Router's
 * missing-route error. Creating an owner grants no consent.
 */
import type { SerderKERI } from "cesr-ts";
import { dropEndedRound, IndividualDhke } from "../../acdc/dhke-individual.ts";
import { DhkeRounds } from "../../acdc/dhke-rounds.ts";
import { DHKE_ROUTE, transactionOf } from "../../acdc/dhke-wire.ts";
import { Dhke } from "../../acdc/dhking.ts";
import type { RegistryObserver } from "../../acdc/observing.ts";
import { Unblind } from "../../acdc/unblinding.ts";
import type { KeriDispatchEnvelope } from "../../core/dispatch.ts";
import { ValidationError } from "../../core/errors.ts";
import type { Outlet, WorkPacket } from "../../core/packets.ts";
import type { SaltSuiteName } from "../../core/records.ts";
import type { AskRequest } from "../../core/requests.ts";
import type { Revery, Router } from "../../core/routing.ts";
import type { Exchanger } from "../exchanges/exchanging.ts";
import type { Hab } from "../identity/habbing.ts";
import { isLocalGroupHab } from "../multisig/group-members.ts";
import type { AuxiliaryQueryProcessor, DispatchDecision } from "../protocol/parsering.ts";

/** The DH owner of one local identifier: a group's holds its state in memory, an individual's in the store. */
export type DhkeOwner = Dhke | IndividualDhke;
type Owner = DhkeOwner | Unblind;
type Kind = "dhke" | "unblind";
type ReplyArgs = Parameters<DhkeOwner["processReply"]>[0] & Parameters<Unblind["processReply"]>[0];

/** What a host decides about the owners, and what tells the others of their work. */
export interface IpexAuxiliariesOptions {
  /** Told of every message an owner took, which is what lets the operation on it go on. */
  owners?: Outlet<WorkPacket>;
  /** The salt suite an individual derives under as an issuer. */
  issuerSuite?: SaltSuiteName;
  /** The identifier of the relay an edge sends every query to. */
  relay?: string;
}

/** Per-identifier DH and Unblind owners behind one query receiver and one reply route each. */
export class IpexAuxiliaries implements AuxiliaryQueryProcessor {
  /** Unused: `claims` decides which queries this receiver takes. */
  readonly resource = "/ipex";
  private readonly dhkes = new Map<string, DhkeOwner>();
  private readonly unblinds = new Map<string, Unblind>();
  private readonly rounds: DhkeRounds;

  /**
   * @param exc Exchanger shared by every owner.
   * @param registry Public registry observer shared by every owner.
   * @param rvy Reply verifier whose router the owners' routes are registered on.
   * @param asks The query sender's input, where an owner asks for an issuer's KEL.
   * @param now Receiver clock shared by every owner.
   * @param kram Whether KRAM is enabled; with it off, `approve` of either owner throws.
   * @param options The host's choices.
   */
  constructor(
    private readonly exc: Exchanger,
    private readonly registry: RegistryObserver,
    private readonly rvy: Revery,
    private readonly asks: Outlet<AskRequest>,
    private readonly now: () => number,
    /** Whether the runtime's KRAM is on; DH and Unblind approval need the rows only KRAM writes. */
    private readonly kram: boolean,
    private readonly options: IpexAuxiliariesOptions = {},
  ) {
    this.rounds = new DhkeRounds(exc.hby.db);
  }

  /** Every live DH owner. */
  dhkeOwners(): IterableIterator<DhkeOwner> {
    return this.dhkes.values();
  }

  /** Every live Unblind owner, for hosts delivering the replies they owe. */
  unblindOwners(): IterableIterator<Unblind> {
    return this.unblinds.values();
  }

  /**
   * Create the owner of every local identifier with a stored peer request, so that a request kept by an earlier
   * process, or for an identifier that became local since, is answered. Call it at start and when habitats change.
   */
  restoreOwed(): void {
    const owed = new Set([...this.exc.hby.db.heldu.getTopItemIter()].map(([[pre]]) => pre));
    for (const pre of owed) {
      const hab = this.exc.hby.habs.get(pre);
      if (!hab) continue;
      try {
        this.unblind(hab);
      } catch (error) {
        // A group without a local signing member cannot answer yet; joining one sends the habitat packet.
        if (!(error instanceof ValidationError)) throw error;
      }
    }
  }

  /** Delete the secrets of one DH round, and the root nothing was staged from, if the round is over. */
  dropEndedSecrets(aid: string, xid: string): void {
    const { hby } = this.exc, row = this.rounds.get(aid, xid);
    const isOver = row?.outcome !== undefined;
    if (isOver) dropEndedRound(hby.mgr.scopes, this.registry.store, { aid, xid, row });
  }

  /**
   * Delete the secrets of every DH round that is over or was never recorded, and the roots of ended rounds from which
   * nothing was staged. Call it at start, for what an earlier process left.
   */
  dropUnusedSecrets(): void {
    const { hby } = this.exc;
    if (hby.readonly) return;
    for (const { aid, xid } of [...this.rounds.entries()]) this.dropEndedSecrets(aid, xid);
    hby.mgr.scopes.dropUnused(this.rounds.liveKeys(this.now()));
  }

  /** Register the DH and Unblind reply routes once; owners are looked up on each reply. */
  registerReplyRoutes(rtr: Router): void {
    rtr.addRoute(DHKE_ROUTE, { processReply: (args: ReplyArgs) => this.reply("dhke", args) });
    rtr.addRoute(Unblind.Route, { processReply: (args: ReplyArgs) => this.reply("unblind", args) });
  }

  /** The DH owner for `hab`, created on first use and recreated when `hab` is no longer the owner's object. */
  dhke(hab: Hab): DhkeOwner {
    const current = this.dhkes.get(hab.pre!);
    if (current?.hab === hab) return current;
    const deps = {
      hab,
      exc: this.exc,
      registryStore: this.registry.store,
      rvy: this.rvy,
      asks: this.asks,
      now: this.now,
      kram: this.kram,
    };
    const { issuerSuite, relay } = this.options, isGroup = isLocalGroupHab(this.exc.hby, hab);
    const owner = isGroup ? new Dhke(deps) : new IndividualDhke({ ...deps, issuerSuite, relay });
    current?.close();
    this.dhkes.set(hab.pre!, owner);
    return owner;
  }

  /** The DH owner of a local group. */
  groupDhke(hab: Hab): Dhke {
    const owner = this.dhke(hab);
    if (!(owner instanceof Dhke)) throw new ValidationError("This identifier is no local group");
    return owner;
  }

  /** The DH owner of an individual identifier. */
  individualDhke(hab: Hab): IndividualDhke {
    const owner = this.dhke(hab);
    if (!(owner instanceof IndividualDhke)) throw new ValidationError("This identifier is a local group");
    return owner;
  }

  /** The Unblind owner for `hab`, created on first use and recreated when `hab` is no longer the owner's object. */
  unblind(hab: Hab): Unblind {
    const current = this.unblinds.get(hab.pre!);
    if (current?.hab === hab) return current;
    const owner = new Unblind({
      hab,
      exc: this.exc,
      registry: this.registry,
      rvy: this.rvy,
      asks: this.asks,
      now: this.now,
      kram: this.kram,
    });
    current?.close();
    this.unblinds.set(hab.pre!, owner);
    return owner;
  }

  /** Close and unregister both owners of `pre`; process-local approvals and retries are cleared. */
  release(pre: string): void {
    for (const owners of [this.dhkes, this.unblinds] as Map<string, Owner>[]) {
      owners.get(pre)?.close();
      owners.delete(pre);
    }
  }

  /** Close every owner; the runtime calls this on explicit close and scope exit. */
  close(): void {
    for (const owner of [...this.dhkes.values(), ...this.unblinds.values()]) owner.close();
    this.dhkes.clear();
    this.unblinds.clear();
  }

  claims(serder: SerderKERI): boolean {
    return this.select(serder).length > 0;
  }

  /** A DH query signed under key state this store lacks is kept as it came; see {@link IndividualDhke.holdUnread}. */
  holdUnread(envelope: KeriDispatchEnvelope): boolean {
    if (envelope.serder.route !== DHKE_ROUTE) return false;
    let isHeld = false;
    for (const owner of this.select(envelope.serder)) {
      if (owner instanceof IndividualDhke && owner.holdUnread(envelope)) isHeld = true;
    }
    if (isHeld) this.options.owners?.append({ kind: "answered" });
    return isHeld;
  }

  /**
   * Which copies of an accepted DH message are read again.
   *
   * - a query: its issuer may lack the reply. A local group's own query is no such copy: each member's delivery of it
   *   would send it to the peer again
   * - a reply, as long as the round of an individual issuer has not stored it
   */
  takesRepeat(serder: SerderKERI): boolean {
    if (serder.route !== DHKE_ROUTE) return false;
    if (serder.ilk === "rpy") {
      const owners = this.claimants("dhke", serder.pre, transactionOf(serder));
      return owners.some((owner) => owner instanceof IndividualDhke && owner.awaitsReply(serder));
    }
    const isOwn = serder.pre !== null && this.exc.hby.habs.has(serder.pre);
    return !isOwn && this.claims(serder);
  }

  /** A DH query or reply is timely for the life of the Grant it names; see {@link IndividualDhke.isInGrantLife}. */
  hasOwnWindow(serder: SerderKERI): boolean {
    if (serder.route !== DHKE_ROUTE) return false;
    const owners = this.claimants("dhke", serder.pre, transactionOf(serder));
    return owners.some((owner) => !(owner instanceof Unblind) && owner.isInGrantLife(serder));
  }

  /**
   * Every local party to the transaction takes the query: a Habery that holds both sides of a Grant has the sender's
   * owner (its own threshold query) and the recipient's (the query received), and each decides by its own role.
   */
  processQuery(envelope: KeriDispatchEnvelope): DispatchDecision {
    const owners = this.select(envelope.serder);
    const decisions = owners.map((owner): DispatchDecision => {
      try {
        return owner.processQuery(envelope);
      } catch (error) {
        // With two parties, the one that is not the query's audience may refuse it; the other still decides.
        if (owners.length > 1 && error instanceof ValidationError) return { kind: "drop", reason: "missingProcessor" };
        throw error;
      }
    });
    const accepted = decisions.find((decision) => decision?.kind === "accept");
    // A copy counts too: the owner may have queued its stored reply again.
    if (accepted) this.options.owners?.append({ kind: "answered" });
    return accepted ?? decisions[0] ?? { kind: "drop", reason: "missingProcessor" };
  }

  private reply(kind: Kind, args: ReplyArgs) {
    const owners = this.claimants(kind, args.serder.pre, (args.serder.sad?.a as { x?: unknown } | undefined)?.x);
    if (!owners.length) throw new ValidationError(`No resource is registered to handle route ${args.route}`);
    let accepted: ReturnType<Owner["processReply"]> | undefined, failure: unknown;
    for (const owner of owners) {
      try {
        const decision = owner.processReply(args);
        accepted ??= decision;
      } catch (error) {
        failure ??= error;
      }
    }
    if (accepted === undefined) throw failure;
    this.options.owners?.append({ kind: "answered" });
    return accepted;
  }

  private select(serder: SerderKERI): Owner[] {
    const kind = serder.route === DHKE_ROUTE ? "dhke" : serder.route === Unblind.Route ? "unblind" : null;
    return kind ? this.claimants(kind, serder.pre, (serder.sad?.q as { x?: unknown } | undefined)?.x) : [];
  }

  /**
   * The owners of the local identifiers party to the transaction, created now if needed; none means unowned.
   * Parties come from live owners (approved operations) and from the store. Usually one; two when this Habery
   * holds both the sender and the recipient.
   */
  private claimants(kind: Kind, sender: string | null, xid: unknown): Owner[] {
    if (!sender || typeof xid !== "string") return [];
    const owners = kind === "dhke" ? this.dhkes : this.unblinds;
    const habs = this.exc.hby.habs;
    const parties = new Set<string>();
    for (const [pre, owner] of owners) if (owner.inTransaction(sender, xid)) parties.add(pre);
    if (kind === "dhke") {
      for (const pre of habs.keys()) if (this.rounds.takes(pre, xid, sender, this.now())) parties.add(pre);
    } else {
      for (const pre of habs.keys()) {
        if (Unblind.recipients(this.exc.hby.db, pre, xid).includes(sender)) parties.add(pre);
      }
    }
    const group = habs.get(sender);
    if (group && isLocalGroupHab(this.exc.hby, group)) parties.add(sender);
    // Two parties are one transaction only when the sender is itself local: its owner and the recipient's.
    if (parties.size < 1 || (parties.size > 1 && !(parties.size === 2 && parties.has(sender)))) {
      return [];
    }
    const owned: Owner[] = [];
    for (const pre of parties) {
      const hab = habs.get(pre);
      if (!hab) {
        this.release(pre);
        continue;
      }
      try {
        owned.push(kind === "dhke" ? this.dhke(hab) : this.unblind(hab));
      } catch (error) {
        // A group without a local signing member cannot own the route.
        if (!(error instanceof ValidationError)) throw error;
      }
    }
    return owned;
  }
}
