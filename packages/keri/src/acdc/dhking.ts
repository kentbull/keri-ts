/**
 * The IPEX DHKE exchange of a local group, carried by KERI/CESR v2. An individual identifier's exchange is
 * `dhke-individual.ts`; the messages and the derivation both use are in `dhke-wire.ts`.
 *
 * Consent and ephemeral keys are process-local; only completed Salt128 roots enter the encrypted Keeper.
 */
import {
  bytesEqual,
  type CesrFrame,
  type Cigar,
  concatBytes,
  Counter,
  type Diger,
  Kinds,
  makeBlindUuid,
  parseAttachmentGroup,
  parseBytes,
  type Salter,
  type SerderKERI,
  unblindBlindState,
  Vrsn_2_0,
} from "cesr-ts";
import type { Operation } from "effection";
import type { ExchangeDecision, ExchangeInput, Exchanger } from "../app/exchanges/exchanging.ts";
import { Hab } from "../app/identity/habbing.ts";
import {
  type GroupCoordinator,
  groupWitnesserSelection,
  isLocalGroupHab,
  latestGroupContribution,
  localGroupMember,
} from "../app/multisig/group-members.ts";
import {
  type AuxiliaryQueryProcessor,
  auxiliaryQueryWire,
  envelopeFromFrame,
  type MessageDropDecision,
  restoreAuxiliaryQuery,
} from "../app/protocol/parsering.ts";
import { AskSchedule } from "../core/ask-schedule.ts";
import { Deck } from "../core/deck.ts";
import type { KeriDispatchEnvelope, TransIdxSigGroup } from "../core/dispatch.ts";
import { ValidationError } from "../core/errors.ts";
import { verifyQueryAttachments } from "../core/exchange/exchange-proofing.ts";
import { Kever } from "../core/kel/kever.ts";
import type { Outlet } from "../core/packets.ts";
import { query, reply } from "../core/protocol-eventing.ts";
import { messagize } from "../core/protocol-serialization.ts";
import { type AskRequest, DISCARD_OUTPUT } from "../core/requests.ts";
import { fetchStoredTsgs, type ReplyProcessDecision, type Revery, unverifiedReplyDecision } from "../core/routing.ts";
import { makeNowIso8601 } from "../time/mod.ts";
import { DhkeRounds } from "./dhke-rounds.ts";
import {
  deriveRoot,
  DHKE_ROUTE,
  type DhkeOutgoing,
  type DhkeParameters,
  dhkeParameters,
  freshScope,
  generateKeyPair,
  grantParties,
  type GrantScope,
  missingKeyState,
  peerKeys,
  registryUncommitted,
  transactionOf,
} from "./dhke-wire.ts";
import { validateUpdate, verifyRegistryAnchor } from "./regeventing.ts";
import { publicOpeningAttachment, type RegistryStore } from "./registering.ts";

/**
 * The scope of a completed exchange that can finish without new key exchange: the Grant is still pending
 * inside its original deadline and `hab` holds a root for the registries it discloses. The scope is those
 * registries; a registry that is still fresh must hold one. No fresh registry is required, because the
 * issuer's update may already be accepted: {@link Dhke.finish} proves the held root against that update, so
 * a root from any other exchange is rejected there. Pure read of stores. Null when nothing can resume.
 */
export function resumableExchange({ hab, exc }: { hab: Hab; exc: Exchanger }, grant: string): GrantScope | null {
  const input = exc.retainedInput(grant, { pending: true });
  const parties = input && grantParties(hab, input);
  if (!input || !parties) return null;
  const disclosed = (input.nests ?? []).map((nest) => nest.body.ked?.rd);
  const held = [...new Set(disclosed)].filter((registry): registry is string =>
    typeof registry === "string" && hab.mgr.hasRegistryRoot(hab.pre!, registry)
  );
  const fresh = exc.pendingGrant(grant, { ...parties, sender: parties.issuer, recipient: parties.issuee });
  if (!held.length || fresh?.registries.some((registry) => !held.includes(registry))) return null;
  return { input, ...parties, registries: held };
}

interface DhkeOperation {
  xid: string;
  grant: string;
  raw: Uint8Array;
  bodies: Uint8Array[];
  issuer: string;
  issuee: string;
  registries: readonly string[];
  privateKeys: Map<string, Uint8Array>;
  publicKeys: Record<string, string>;
  peer: Record<string, string> | null;
  query: Uint8Array | null;
  reply: Uint8Array | null;
  /**
   * Wire (body and every attachment) of the last peer query this operation accepted. A copy identical to it is a
   * duplicate: it was authenticated once and is not verified or derived again.
   */
  accepted: Uint8Array | null;
  proposal: Uint8Array | null;
  contribution: Uint8Array | null;
  custody: {
    coordinator: GroupCoordinator;
    custodian: string;
    establishment: string;
    index: number;
    key: string;
  } | null;
  /** Registries whose held root is unused, so this exchange overwrites it on retention. */
  replaces: Set<string>;
  completed: boolean;
  abandoned: boolean;
}

/** Group consent names its own accepted coordinator and elected member. */
export interface DhkeApproval {
  coordinator?: GroupCoordinator;
  custodian?: string;
}

/**
 * Issuer/issuee DH of a local group for an explicitly approved pending Grant. Wire
 * intake cannot approve work. Inject as ProtocolProcessor.qvy and register on
 * Revery's existing Router at Route. Full proofs remain owned by KRAM/Revery.
 * The group freezes its own accepted coordinator/custodian at approval. Members
 * contribute ordinary signatures; only the custodian generates or retains keys,
 * after own complete query/reply intake through the same threshold owners.
 */
export class Dhke implements AuxiliaryQueryProcessor {
  static readonly Route = DHKE_ROUTE;
  readonly resource = Dhke.Route;
  readonly outgoing = new Deck<DhkeOutgoing>();
  private readonly rounds: DhkeRounds;
  /** When the issuer's key state is asked for again, by the transaction whose held query needs it. */
  private readonly keyAsks = new AskSchedule();
  private readonly asks: Outlet<AskRequest>;
  private readonly now: () => number;
  private readonly operations = new Map<string, DhkeOperation>();
  readonly hab: Hab;
  readonly exc: Exchanger;
  readonly rvy: Revery;
  readonly registryStore: RegistryStore;
  private readonly kram: boolean;

  /** Bind concrete local owners; construction grants no consent and writes nothing. */
  constructor({ hab, exc, registryStore, rvy = hab.rvy, asks = DISCARD_OUTPUT, now = Date.now, kram = true }: {
    hab: Hab;
    exc: Exchanger;
    registryStore: RegistryStore;
    rvy?: Revery;
    /** The query sender's input, asked for an issuer's key state once its Grant has consent. */
    asks?: Outlet<AskRequest>;
    now?: () => number;
    /** False when the runtime has KRAM off: its `tmsc`/`msgc` rows never exist, so `approve` refuses. */
    kram?: boolean;
  }) {
    this.kram = kram;
    if (
      !(hab instanceof Hab) || hab.db !== exc.hby.db || rvy.db !== hab.db
      || exc.hby.habs.get(hab.pre!) !== hab
    ) throw new ValidationError("DH requires a local signing habitat");
    this.now = now;
    this.asks = asks;
    this.rounds = new DhkeRounds(hab.db);
    this.hab = hab;
    this.exc = exc;
    this.rvy = rvy;
    this.registryStore = registryStore;
    if (!isLocalGroupHab(exc.hby, hab)) throw new ValidationError("An individual's DH has its own owner");
    if (!(localGroupMember(exc.hby, hab.pre!) instanceof Hab)) {
      throw new ValidationError("DH requires a local signing member");
    }
  }

  /**
   * Select one live fresh issuance and freeze its exact bodies, parties and registry order.
   *
   * A registry that already holds a root refuses (`Registry root conflicts with this live DH operation`)
   * unless it has no committed state ({@link registryUncommitted}): then the held root was never used and
   * this exchange, whose Grant is from the registry's issuer, overwrites it when it retains its own root,
   * never at approval, so an interruption before retention leaves the old root. Once any update is staged
   * or accepted the refusal is unchanged. A KERIpy peer keeps the old rule and refuses such a second
   * exchange: with a KERIpy holder the issuer needs a fresh registry. One process also refuses a second
   * live operation on a registry, so two pending Grants cannot clobber each other's root.
   *
   * A round has one reply. Once the group made it, a restart loses the key behind it, so the Grant cannot be approved
   * again; a held root is taken up with {@link resume}.
   */
  approve(grant: string, { coordinator, custodian }: DhkeApproval = {}): string {
    if (!this.kram) throw new ValidationError("DH requires KRAM: enable it with the runtime's kram option");
    this.hab.mgr.requireRegistryRootAccess();
    for (const op of this.operations.values()) {
      if (op.grant === grant) {
        if (
          (coordinator
            && (coordinator.sn !== op.custody?.coordinator.sn || coordinator.said !== op.custody?.coordinator.said))
          || (custodian !== undefined && custodian !== op.custody?.custodian)
        ) {
          throw new ValidationError("DH coordinator and custodian are already frozen");
        }
        this.live(op);
        return op.xid;
      }
    }
    const scope = freshScope(this.hab, this.exc, grant);
    if (typeof scope === "string") throw new ValidationError(scope);
    // The key and the reply made with it were process memory. Another key would put a second reply in one round.
    const hasReplied = this.rounds.get(this.hab.pre!, scope.xid)?.replied === true;
    if (hasReplied) {
      throw new ValidationError("This group already replied in the key exchange of this Grant: it needs a new Grant");
    }
    const op = this.frozen(scope, grant, { coordinator, custodian }, false);
    for (const other of this.operations.values()) {
      if (!other.abandoned && other.registries.some((registry) => op.registries.includes(registry))) {
        throw new ValidationError("Another live DH operation uses this registry");
      }
    }
    for (const registry of op.registries) {
      if (this.hab.mgr.hasRegistryRoot(this.hab.pre!, registry) && registryUncommitted(this.registryStore, registry)) {
        op.replaces.add(registry);
      }
    }
    this.roots(op);
    const { issuer, issuee, xid, registries } = scope, due = this.exc.exchangeDeadline(scope.input.serder)!;
    this.rounds.agree(this.hab.pre!, {
      said: grant,
      issuer,
      issuee,
      xid,
      registries,
      opened: scope.input.serder.stamp!,
      due,
    });
    this.operations.set(op.xid, op);
    this.takeHeld(op.xid);
    return op.xid;
  }

  /**
   * Resume a completed exchange after a process restart, without new key exchange: rebuild the operation as
   * completed from the roots held for the Grant's registries ({@link resumableExchange}). It holds no
   * ephemeral key, so it cannot start, answer or renew a query; it can only {@link complete} and
   * {@link finish}, which signs nothing and verifies the issuer's update against the held root. Needs an
   * unlocked Keeper; wire intake never calls it. Repeating it returns the same transaction.
   *
   * @throws ValidationError unless the Grant is pending and holds a root for each registry in its scope.
   */
  resume(grant: string, { coordinator, custodian }: DhkeApproval = {}): string {
    this.hab.mgr.requireRegistryRootAccess();
    for (const op of this.operations.values()) {
      if (op.grant !== grant) continue;
      if (!op.completed) throw new ValidationError("DH is still exchanging keys for this Grant; nothing to resume");
      this.pending(op);
      return op.xid;
    }
    const scope = resumableExchange(this, grant);
    if (!scope) throw new ValidationError("No root is held for this pending Grant's registries");
    const op = this.frozen(scope, grant, { coordinator, custodian }, true);
    this.roots(op);
    this.operations.set(op.xid, op);
    this.rounds.release(this.hab.pre!, op.xid);
    return op.xid;
  }

  /** Freeze the exact pending Grant, parties and registry order into an operation; registers nothing. */
  private frozen(
    scope: GrantScope,
    grant: string,
    { coordinator, custodian }: DhkeApproval,
    completed: boolean,
  ): DhkeOperation {
    const { input, issuer, issuee, xid, registries } = scope;
    if (this.operations.has(xid)) throw new ValidationError("Another Grant is selected for this transaction");
    const op: DhkeOperation = {
      xid,
      grant,
      issuer,
      issuee,
      raw: input.serder.raw.slice(),
      bodies: (input.nests ?? []).map((nest) => nest.body.raw.slice()),
      registries,
      privateKeys: new Map(),
      publicKeys: {},
      peer: null,
      query: null,
      reply: null,
      accepted: null,
      proposal: null,
      contribution: null,
      custody: null,
      replaces: new Set(),
      completed,
      abandoned: false,
    };
    if (!coordinator || !custodian) {
      throw new ValidationError("Group DH requires its own accepted coordinator and custodian");
    }
    const selected = groupWitnesserSelection(this.hab.db, this.hab.pre!, coordinator);
    if (!selected) throw new ValidationError("Group coordinator lacks accepted threshold evidence");
    op.custody = {
      coordinator: { ...coordinator },
      custodian,
      establishment: selected.establishment.said!,
      index: selected.index,
      key: selected.establishment.verfers[selected.index].qb64,
    };
    this.custody(op);
    return op;
  }

  /** Return the stable issuer proposal until own threshold intake supplies the complete query. */
  start(grant: string): Uint8Array {
    const op = this.operation(this.approve(grant));
    if (this.hab.pre !== op.issuer) throw new ValidationError("Only the issuer starts DH");
    this.custody(op, true);
    this.roots(op);
    if (!op.query && !op.proposal) {
      this.generate(op);
      const message = query(Dhke.Route, { x: op.xid, pk: op.publicKeys }, {
        pre: this.hab.pre,
        replyRoute: Dhke.Route,
        pvrsn: Vrsn_2_0,
        kind: Kinds.json,
        stamp: this.stamp(),
      });
      op.proposal = message.raw.slice();
      op.contribution = this.hab.endorse(message, { gvrsn: Vrsn_2_0 });
    }
    return (op.query ?? op.contribution!).slice();
  }

  /** The date of a message made now, by the clock its receiver's lifetimes are judged with here. */
  private stamp(): string {
    return makeNowIso8601(new Date(this.now()));
  }

  /** Explicitly sign one exact custodian proposal; partial proof authorizes review, never DH. */
  contribute(xid: string, proposal: Uint8Array): Uint8Array {
    const frames = parseBytes(concatBytes(Counter.makeGVC(Vrsn_2_0), proposal));
    if (frames.length !== 1) throw new ValidationError("DH proposal must be one signed query or reply");
    const parsed = envelopeFromFrame(frames[0]), message = parsed.serder;
    const allowed = ["ControllerIdxSigs", "TransIdxSigGroups", "TransLastIdxSigGroups"];
    if (
      !["qry", "rpy"].includes(message.ilk!) || parsed.essrs?.length || parsed.nests.length
      || parsed.attachmentGroups.some(group => !allowed.includes(group.name.replace(/^Big/, "")))
    ) {
      throw new ValidationError("DH proposal must contain only ordinary group signatures");
    }
    const querying = message.ilk === "qry";
    const { op, peer: publicKeys } = this.preflight(
      message,
      querying ? "q" : "a",
      querying ? "issuer" : "issuee",
      true,
    );
    if (op.xid !== xid || (querying && message.sad!.rr !== Dhke.Route)) {
      throw new ValidationError("DH proposal differs from the approved transaction");
    }
    if (!querying && !op.peer) throw new ValidationError("Group reply requires its authenticated peer query");
    if (op.proposal && !bytesEqual(op.proposal, message.raw)) {
      throw new ValidationError("DH proposal body is already frozen");
    }
    const kever = this.hab.kever!;
    const signatures = [
      ...parsed.sigers,
      ...parsed.ssgs.filter(group => group.pre === this.hab.pre).flatMap(group => group.sigers),
      ...parsed.tsgs.filter(group =>
        group.pre === this.hab.pre && group.sn === BigInt(kever.lastEst.s)
        && group.said === kever.lastEst.d
      ).flatMap(group => group.sigers),
    ];
    const { indices } = Kever.verifyIndexedSignatures(message.raw, signatures, kever.verfers);
    const contribution = latestGroupContribution(this.hab.db, op.custody!.custodian, kever.verfers);
    if (!contribution || !indices.includes(contribution.index)) {
      throw new ValidationError("DH proposal lacks the frozen custodian signature");
    }
    const signed = this.hab.endorse(message, { gvrsn: Vrsn_2_0 });
    op.proposal = message.raw.slice();
    op.publicKeys = { ...publicKeys };
    op.contribution = signed;
    return signed.slice();
  }

  /** Independently authenticate the full issuer threshold, even when KRAM is disabled. */
  processQuery(envelope: KeriDispatchEnvelope): { kind: "accept" } | MessageDropDecision {
    try {
      const { serder } = envelope;
      if (serder.ilk !== "qry" || serder.sad!.rr !== Dhke.Route) throw new ValidationError("Invalid DH query");
      const own = serder.pre === this.hab.pre;
      const xid = (serder.sad?.q as { x?: unknown } | undefined)?.x;
      if (!own && typeof xid === "string" && !this.operations.has(xid)) {
        this.retainQuery(envelope);
        return { kind: "accept" };
      }
      const { op, peer } = this.preflight(serder, "q", own ? "issuer" : "issuee", own);
      if (own && (!op.proposal || !bytesEqual(op.proposal, serder.raw))) {
        throw new ValidationError("Own DH query lacks exact local proposal approval");
      }
      // A group re-sends its frozen query unchanged (one member cannot re-date it), and KERIpy resends identical
      // bytes. The wire, attachments included, is compared against the one already authenticated, so a copy is
      // never trusted on its body or SAID alone.
      const wire = auxiliaryQueryWire(envelope);
      if (!own && op.accepted && bytesEqual(op.accepted, wire)) return this.duplicateQuery(op);
      if (!verifyQueryAttachments(this.hab.db, envelope)) {
        return { kind: "drop", reason: "missingAuthentication" };
      }
      if (own) {
        if (!op.query) {
          // Members sign in one form and KRAM pools them into one establishment-named group: it goes out as it is.
          op.query = messagize(serder, {
            tsgs: envelope.tsgs.filter(group => group.pre === this.hab.pre),
            gvrsn: Vrsn_2_0,
          });
        }
        if (this.custody(op)) this.outgoing.push({ kin: "query", dest: op.issuee, msg: op.query.slice() });
        return { kind: "accept" };
      }
      if (!this.custody(op)) {
        op.peer = { ...peer };
        op.accepted = wire;
        return { kind: "accept" };
      }
      const needsSignature = !op.reply && !op.proposal;
      if (needsSignature && !this.hab.canSign()) {
        this.retainQuery(envelope);
        return { kind: "accept" };
      }
      if (!op.reply) {
        if (!op.proposal) {
          this.generate(op);
          this.derive(op, peer, "issuee");
          const message = this.replyBody(op);
          op.proposal = message.raw.slice();
          op.contribution = this.hab.endorse(message, { gvrsn: Vrsn_2_0 });
          op.peer = { ...peer };
        }
        this.outgoing.push({ kin: "sign", dest: this.hab.pre!, msg: op.contribution!.slice() });
        op.accepted = wire;
        return { kind: "accept" };
      }
      this.emitReply(op);
      op.accepted = wire;
      return { kind: "accept" };
    } catch (error) {
      if (error instanceof ValidationError) return { kind: "drop", reason: "invalidQuery" };
      throw error;
    }
  }

  private replyBody(op: DhkeOperation): SerderKERI {
    return reply(Dhke.Route, { x: op.xid, pk: op.publicKeys }, {
      pre: this.hab.pre!,
      pvrsn: Vrsn_2_0,
      kind: Kinds.json,
      stamp: this.stamp(),
    });
  }

  /**
   * A copy of the accepted query: nothing is verified, derived or contributed again, so a member round that
   * already holds its `sign` contribution is not asked for another. The copy means that the issuer may lack the reply,
   * so the stored one goes again, once for each copy for as long as the Grant lives. A group's custodian sends it.
   */
  private duplicateQuery(op: DhkeOperation): { kind: "accept" } {
    if (op.reply && this.custody(op)) this.emitReply(op);
    return { kind: "accept" };
  }

  /** Queue the stored reply for the issuer, unless it still waits there for an earlier copy of the query. */
  private emitReply(op: DhkeOperation): void {
    const isQueued = [...this.outgoing].some(({ kin, msg }) => kin === "reply" && bytesEqual(msg, op.reply!));
    if (isQueued) return;
    this.outgoing.push({ kin: "reply", dest: op.issuer, msg: op.reply!.slice() });
  }

  /** Revery decides reply threshold acceptance before any issuer derivation or retention. */
  processReply({ serder, diger, route, cigars = [], tsgs = [] }: {
    serder: SerderKERI;
    diger: Diger;
    route: string;
    cigars?: Cigar[];
    tsgs?: TransIdxSigGroup[];
  }): ReplyProcessDecision {
    try {
      if (serder.ilk !== "rpy" || route !== Dhke.Route) throw new ValidationError("Invalid DH reply");
      const own = serder.pre === this.hab.pre;
      const { op, peer } = this.preflight(serder, "a", own ? "issuee" : "issuer", own);
      if (own && (!op.proposal || !bytesEqual(op.proposal, serder.raw) || !op.peer)) {
        throw new ValidationError("Own DH reply lacks exact local proposal approval");
      }
      if (!own && !op.query) throw new ValidationError("DH reply has no outstanding query");
      const decision = this.rvy.acceptReply({ serder, saider: diger, route, aid: op.issuee, cigars, tsgs });
      if (decision.kind !== "accept") return decision;
      if (own) {
        if (this.custody(op) && !op.completed) this.retain(op, op.peer!, this.derive(op, op.peer!, "issuee"));
        if (!op.reply) {
          op.reply = messagize(serder, {
            tsgs: fetchStoredTsgs(this.hab.db, diger.qb64).filter(group => group.pre === this.hab.pre),
            gvrsn: Vrsn_2_0,
          });
          this.rounds.markReplied(this.hab.pre!, op.xid);
        }
        if (this.custody(op)) this.emitReply(op);
      } else if (this.custody(op) && !op.completed) this.retain(op, peer, this.derive(op, peer, "issuer"));
      return decision;
    } catch (error) {
      if (error instanceof ValidationError) return unverifiedReplyDecision(error.message);
      throw error;
    }
  }

  /** Completion remains inspectable after BUP, while the same original Grant is live. */
  complete(xid: string): boolean {
    const op = this.operation(xid);
    this.pending(op);
    this.roots(op);
    return op.completed;
  }

  /** Recipient members may defer reply contribution until the issuer query independently authenticates. */
  hasPeerQuery(xid: string): boolean {
    const op = this.operation(xid);
    this.pending(op);
    if (this.hab.pre !== op.issuee) throw new ValidationError("Peer query readiness requires the selected issuee");
    return op.peer !== null;
  }

  /** Verify all current issued openings, then retry the exact Grant; this never authors Admit. */
  *finish(xid: string): Operation<ExchangeDecision> {
    const op = this.operation(xid), input = this.pending(op);
    if (!op.completed) throw new ValidationError("Issuance has no completed DH operation");
    this.roots(op);
    const openings: { nest: CesrFrame; opening: NonNullable<ReturnType<typeof unblindBlindState>> }[] = [];
    const found = new Set<string>();
    for (const nest of input.nests ?? []) {
      const registry = nest.body.ked?.rd;
      if (typeof registry !== "string" || !op.registries.includes(registry)) continue;
      const head = this.registryStore.headEvent(registry);
      if (!head) throw new ValidationError("Issued registry head is unavailable");
      const validated = validateUpdate(head, registry), anchor = this.registryStore.anchor(head.said!);
      if (
        validated.kind !== "valid" || !verifyRegistryAnchor(validated.event, {
          db: this.hab.db,
          issuer: op.issuer,
          number: anchor?.[0],
          diger: anchor?.[1],
        })
      ) throw new ValidationError("Issued registry head lacks accepted anchor evidence");
      const opening = this.confirmedOpening(registry, { blid: String(head.sad!.b), sn: validated.event.sn }, nest);
      if (!opening) throw new ValidationError("Current registry head does not open this credential as issued");
      openings.push({ nest, opening });
      found.add(registry);
    }
    if (found.size !== op.registries.length) throw new ValidationError("Approved registry scope is absent");
    // The Grant is already accepted when the other party of this Habery finished first: nothing is left to accept.
    if (this.exc.complete(op.grant)) return this.settled(op, { kind: "accept", said: op.grant });
    for (const { nest, opening } of openings) {
      nest.attachments.push(parseAttachmentGroup(publicOpeningAttachment(opening), Vrsn_2_0, "txt").group);
    }
    return this.settled(op, yield* this.exc.acceptPendingGrantProof(input));
  }

  /** An accepted Grant confirmed the round: this side's key and the roots its update did not use are of no more use. */
  private settled(op: DhkeOperation, decision: ExchangeDecision): ExchangeDecision {
    if (decision.kind === "accept") this.clearPrivate(op);
    return decision;
  }

  /** The opening of a registry's head as `issued` for a credential, from the held root. Null when it does not open. */
  private confirmedOpening(
    registry: string,
    { blid, sn }: { blid: string; sn: bigint },
    { body }: CesrFrame,
  ): ReturnType<typeof unblindBlindState> {
    const root = this.hab.mgr.getRegistryRoot(this.hab.pre!, registry)!;
    const uuid = makeBlindUuid({ salt: root.qb64, sn });
    const opening = unblindBlindState({ said: blid, uuid, acdc: body.said!, states: ["issued"] });
    const isIssued = opening?.ts.label === "issued" && opening.td.nonce === body.said;
    return isIssued ? opening : null;
  }

  /**
   * Drop local ephemeral key references and permanently refuse this operation. The members may consent again only while the
   * group has not replied: {@link approve} refuses a round whose one reply went out.
   */
  abandon(xid: string): void {
    const wasHeld = this.rounds.release(this.hab.pre!, xid);
    const op = wasHeld ? this.operations.get(xid) : this.operation(xid);
    this.keyAsks.forget(xid);
    if (!op) return;
    this.clearPrivate(op);
    op.abandoned = true;
  }

  /**
   * Whether this local habitat is the party of DH transaction `xid` with `sender`.
   *
   * Messages carry no recipient, so a per-identifier registry selects the owner by transaction:
   * an approved operation here, a stored Grant from `sender` addressed to this habitat, or, for a
   * group, its own members' contributions, which KRAM must pool before this owner consents.
   */
  inTransaction(sender: string, xid: string): boolean {
    if (this.operations.has(xid)) return true;
    return sender === this.hab.pre || this.receivedRound(sender, xid) !== null;
  }

  /** This habitat's open round under a Grant `sender` addressed to it in transaction `xid`, or null. */
  private receivedRound(sender: string | null, xid: string) {
    const round = this.rounds.open(this.hab.pre!, xid, this.now());
    const isIssuee = round?.role === "issuee" && round.sender === sender;
    return isIssuee ? round : null;
  }

  /** Release all process-local approvals and retry bytes; zero owned ephemeral scalar arrays. */
  close(): void {
    for (const op of this.operations.values()) this.clearPrivate(op);
    this.operations.clear();
    this.outgoing.clear();
  }

  /**
   * Hold an authenticated query for a pending Grant, without creating keys or consent, for as long as the Grant is
   * pending. Of several, the newest is held; KRAM has seen each, so none of them comes a second time by itself.
   */
  private retainQuery(envelope: KeriDispatchEnvelope): void {
    const query = envelope.serder, data = this.heldParameters(envelope);
    if (!verifyQueryAttachments(this.hab.db, envelope)) throw new ValidationError("Unauthenticated DH query");
    const isAcceptedByKram = this.hab.db.msgc.get([query.pre!, query.said!]) !== null;
    if (!isAcceptedByKram) throw new ValidationError("DH query has no accepted KRAM window");
    const standing = this.rounds.standing(this.hab.pre!, data.x, query);
    this.rounds.accept(this.hab.pre!, data.x, query, standing);
    this.rounds.hold(this.hab.pre!, data.x, "authenticated", auxiliaryQueryWire(envelope));
  }

  /** The parameters of a query that may be held: it is from this round's issuer and names exactly its registries. */
  private heldParameters(envelope: KeriDispatchEnvelope): DhkeParameters {
    const query = envelope.serder, data = dhkeParameters(query, "q");
    if (query.sad!.rr !== Dhke.Route || envelope.nests.length > 0) throw new ValidationError("Invalid DH query");
    const round = this.receivedRound(query.pre, data.x);
    if (!round) throw new ValidationError("DH query has no authenticated pending Grant");
    peerKeys(data, round.registries ?? []);
    return data;
  }

  /**
   * Whether a query or reply was made inside the life of the live Grant it names. Such a message is taken however late it
   * is read: its sender never dates it again, and the round, not the date, refuses what is not new.
   */
  isInGrantLife(message: SerderKERI): boolean {
    const xid = transactionOf(message);
    return typeof xid === "string" && this.rounds.covers(this.hab.pre!, xid, message, this.now());
  }

  /** Answer the query held for a consented round, once this identifier can sign and its issuer's key state is here. */
  answerHeld(xid: string): void {
    this.takeHeld(xid);
  }

  /** When the key state a held query needs is asked for again (epoch ms), or null when nothing is missing. */
  heldAskAt(xid: string): number | null {
    return this.keyAsks.askAt(xid, null);
  }

  /** Take the held query for a round this side consented to; one that needs a fetch stays held and is asked for. */
  private takeHeld(xid: string): void {
    if (!this.hab.canSign()) return;
    const [held] = this.operations.has(xid) ? this.rounds.held(this.hab.pre!, xid) : [];
    if (!held) {
      this.keyAsks.forget(xid);
      return;
    }
    const envelope = restoreAuxiliaryQuery(held.wire), missing = missingKeyState(this.hab.db, envelope);
    if (missing) {
      const due = this.keyAsks.retried(xid, [missing], this.now());
      for (const query of due) this.asks.append({ kind: "ask", query });
      return;
    }
    this.keyAsks.forget(xid);
    this.rounds.release(this.hab.pre!, xid);
    this.processQuery(envelope);
  }

  private operation(xid: string): DhkeOperation {
    const op = this.operations.get(xid);
    if (!op) throw new ValidationError("DH transaction has no local approval");
    return op;
  }

  private pending(op: DhkeOperation): ExchangeInput {
    this.hab.mgr.requireRegistryRootAccess();
    this.custody(op);
    // A Habery that holds both parties may have accepted the Grant through the other party's exchange already.
    const input = this.exc.retainedInput(op.grant, { pending: true })
      ?? (this.exc.complete(op.grant) ? this.exc.retainedInput(op.grant) : undefined);
    if (op.abandoned || !input || !bytesEqual(input.serder.raw, op.raw)) {
      throw new ValidationError("DH operation is unavailable, terminated or expired");
    }
    const nests = input.nests ?? [];
    if (
      nests.length !== op.bodies.length || nests.some((nest, index) => !bytesEqual(nest.body.raw, op.bodies[index]))
    ) {
      throw new ValidationError("Pending disclosure differs from the approved Grant");
    }
    return input;
  }

  private live(op: DhkeOperation): void {
    this.pending(op);
    const context = this.exc.pendingGrant(op.grant, { xid: op.xid, sender: op.issuer, recipient: op.issuee });
    if (
      !context || context.registries.length !== op.registries.length
      || context.registries.some((registry, index) => registry !== op.registries[index])
    ) {
      throw new ValidationError("DH requires authenticated fresh registry scope");
    }
  }

  private roots(op: DhkeOperation): void {
    for (const registry of op.registries) {
      const held = this.hab.mgr.hasRegistryRoot(this.hab.pre!, registry);
      if (held !== op.completed && !(held && op.replaces.has(registry))) {
        throw new ValidationError(
          held
            ? "Registry root conflicts with this live DH operation: a DH-issued registry must not have a custody root, "
              + "so do not call createCustody for it before issuance (use a registry without custody)"
            : "Registry root conflicts with this live DH operation",
        );
      }
    }
  }

  private preflight(serder: SerderKERI, field: "q" | "a", role: "issuer" | "issuee", own = false) {
    const data = dhkeParameters(serder, field);
    const op = this.operation(data.x);
    this.live(op);
    if (this.hab.pre !== op[role] || serder.pre !== op[own ? role : role === "issuer" ? "issuee" : "issuer"]) {
      throw new ValidationError("Wrong DH sender or local recipient");
    }
    const peer = peerKeys(data, op.registries);
    const isChanged = op.peer !== null && op.registries.some((registry) => op.peer![registry] !== peer[registry]);
    if (!own && isChanged) throw new ValidationError("Conflicting DH public keys");
    this.roots(op);
    return { op, peer };
  }

  private generate(op: DhkeOperation): void {
    // A completed operation, including a resumed one, never makes ephemeral keys again.
    if (op.completed) throw new ValidationError("DH operation has already completed");
    this.custody(op, true);
    if (op.privateKeys.size) return;
    for (const registry of op.registries) {
      const { privateKey, publicKey } = generateKeyPair();
      op.privateKeys.set(registry, privateKey);
      op.publicKeys[registry] = publicKey;
    }
  }

  private derive(op: DhkeOperation, peer: Record<string, string>, role: "issuer" | "issuee"): Map<string, Salter> {
    this.custody(op, true);
    // Complete the entire scope, including contributory checks, before any Keeper mutation.
    return new Map(op.registries.map((registry) => [
      registry,
      deriveRoot(op.privateKeys.get(registry)!, {
        role,
        xid: op.xid,
        grant: op.grant,
        registry,
        issuer: op.issuer,
        issuee: op.issuee,
        issuerPublicKey: role === "issuer" ? op.publicKeys[registry] : peer[registry],
        issueePublicKey: role === "issuee" ? op.publicKeys[registry] : peer[registry],
      }),
    ]));
  }

  private retain(op: DhkeOperation, peer: Record<string, string>, roots: ReadonlyMap<string, Salter>): void {
    for (const [registry, root] of roots) {
      const replacing = op.replaces.has(registry);
      // Recheck at commit time, from stores: the held root must still be unused.
      if (replacing && !registryUncommitted(this.registryStore, registry)) {
        throw new ValidationError("Registry root conflicts with this live DH operation");
      }
      this.hab.mgr.putRegistryRoot(this.hab.pre!, registry, root, replacing);
    }
    op.peer = { ...peer };
    op.completed = true;
    this.clearPrivate(op);
  }

  private clearPrivate(op: DhkeOperation): void {
    for (const key of op.privateKeys.values()) key.fill(0);
    op.privateKeys.clear(); // Best effort for owned arrays only; not a process-erasure guarantee.
  }

  /** Recheck exact frozen election evidence and current membership without choosing a replacement. */
  private custody(op: DhkeOperation, requireLead = false): boolean {
    const frozen = op.custody;
    const selected = frozen && groupWitnesserSelection(this.hab.db, this.hab.pre!, frozen.coordinator);
    if (
      !frozen || !selected || selected.establishment.said !== frozen.establishment
      || !selected.indices.includes(frozen.index)
    ) throw new ValidationError("Frozen group coordinator evidence is unavailable");
    const current = this.hab.kever!.verfers, member = localGroupMember(this.exc.hby, this.hab.pre!);
    const contribution = latestGroupContribution(this.hab.db, frozen.custodian, selected.establishment.verfers);
    if (
      !contribution || contribution.index !== frozen.index || contribution.verfer.qb64 !== frozen.key
      || !latestGroupContribution(this.hab.db, frozen.custodian, current)
      || !latestGroupContribution(this.hab.db, member.pre!, current)
    ) {
      throw new ValidationError("Frozen DH custodian or local member is no longer authorized");
    }
    const elected = member.pre === frozen.custodian;
    if (requireLead && !elected) throw new ValidationError("Only the frozen DH custodian may generate or derive keys");
    return elected;
  }
}
