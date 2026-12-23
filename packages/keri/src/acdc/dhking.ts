/**
 * The DH round of a local identifier under one blind-share Grant, durable at every step.
 *
 * One signed query and one signed reply are the whole exchange. What a side made is stored before it goes out, so a
 * process that ends in the middle goes on from the same bytes, and no Grant has to be made again for a restart:
 *
 * | step                          | stored                                                          | phase     |
 * | ----------------------------- | --------------------------------------------------------------- | --------- |
 * | consent                       | the row                                                         | `agree`   |
 * | issuer makes its query        | its private key, then the signed query                          | `agree`   |
 * | issuee answers a query        | its private key and its candidate salts, then the signed reply  | `confirm` |
 * | issuer takes the reply        | the reply's keys                                                | `commit`  |
 * | the issuee's keys are current | issuer: the candidate salt; the reply's keys leave the row      | `commit`  |
 * | issuer makes its update       | the root, which leaves again if nothing is staged               | `commit`  |
 * | the update is staged          | key and candidate are deleted                                   | `confirm` |
 * | an accepted update opens      | issuee: the root; key and candidates are deleted                | over      |
 * | one opens under no candidate  | individual issuee: key and candidates are deleted, no root      | over      |
 *
 * The core rule: the issuer's anchored update is the key confirmation. Until one opens, an issuee holds candidates and no
 * root; the issuer keeps its root when it stages the update made from it.
 *
 * Both sides derive under salt suite `S0`, which no message names. An issuee keeps the salt of every query it accepted, and
 * the one that opens the update becomes the root.
 *
 * An issuer derives nothing before the issuee's witnesses confirmed that the reply's signer is current
 * ({@link PeerKeyState}). A reply under superseded keys is taken back, and the issuee signs the same body again.
 *
 * A local group runs the same round with one difference: its message is a body that its members sign first.
 *
 * | step of a group's member                 | stored                                              | phase     |
 * | ---------------------------------------- | --------------------------------------------------- | --------- |
 * | issuer: consent to the Grant             | the row, with the member that proposed the Grant    | `sign`    |
 * | the members' threshold signed the Grant  | its deadline                                        | `agree`   |
 * | custodian: makes the query               | its private key, then the body with its signature   | `agree`   |
 * | custodian: the threshold signed the body | the signed query, which may now go out              | `agree`   |
 * | other issuer member: its update arrived  | the root it brought, then the row                   | `confirm` |
 * | issuee: makes a reply                    | its key and candidates, then the body               | `confirm` |
 * | issuee: signs another member's reply     | the candidates it brought, then its SAID            | `confirm` |
 * | issuee: the threshold signed a reply     | the signed reply                                    | `confirm` |
 *
 * The custodian of an issuer group is the member that proposed the Grant, and it alone holds the private key. In an issuee
 * group every member may answer. This owner makes and keeps; finding the other members' signatures is for its caller
 * (`app/ipex/group-issuance.ts`), which hands them in with {@link Dhke.release}.
 *
 * - wire intake never consents: a query that comes before consent is only held
 * - a registry has one root, so a round on a registry that holds one is refused ({@link RegistryUsedError})
 * - an unproven query is held beside others and proves nothing: only this side's own stored message says that it spoke
 *
 * Rows are in {@link DhkeRounds} and secrets in the `ScopeLedger`. In memory are only the messages not sent yet, the ask
 * times, and which updates were tried, all of which a new process makes again.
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
  type SerderACDC,
  type SerderKERI,
  unblindBlindState,
  Vrsn_2_0,
} from "cesr-ts";
import type { Operation } from "effection";
import type { ExchangeDecision, ExchangeInput, Exchanger } from "../app/exchanges/exchanging.ts";
import type { Hab } from "../app/identity/habbing.ts";
import type { Manager } from "../app/identity/keeping.ts";
import type { CandidateSalt, RoundScope, ScopeLedger } from "../app/identity/scope-ledger.ts";
import { isLocalGroupHab, localGroupMember } from "../app/multisig/group-members.ts";
import {
  type AuxiliaryQueryProcessor,
  auxiliaryQueryWire,
  type MessageDropDecision,
  restoreAuxiliaryQuery,
} from "../app/protocol/parsering.ts";
import { AskSchedule } from "../core/ask-schedule.ts";
import { Deck } from "../core/deck.ts";
import { KeriDispatchEnvelope, type TransIdxSigGroup } from "../core/dispatch.ts";
import { timestampDueMs } from "../core/due.ts";
import { ValidationError } from "../core/errors.ts";
import { verifyQueryAttachments } from "../core/exchange/exchange-proofing.ts";
import { isTimelyQuery } from "../core/mailbox/kram-policy.ts";
import type { KeyStateNoticeFact, Outlet } from "../core/packets.ts";
import { query, reply } from "../core/protocol-eventing.ts";
import type {
  DhkeOutcome,
  DhkePhase,
  DhkeRoundRecord,
  GroupBodyShape,
  SpurnCode,
} from "../core/records.ts";
import { type AskRequest, DISCARD_OUTPUT, type QueryRequest } from "../core/requests.ts";
import { type ReplyProcessDecision, type Revery, unverifiedReplyDecision } from "../core/routing.ts";
import { makeNowIso8601 } from "../time/mod.ts";
import {
  blindRegistries,
  DhkeRounds,
  grantTransactionId,
  isRoundOpen,
  MAX_GROUP_BODIES,
  type OwnMessage,
  type PartyRow,
} from "./dhke-rounds.ts";
import {
  deriveSalt,
  DHKE_ROUTE,
  type DhkeOutgoing,
  type DhkeParameters,
  dhkeParameters,
  freshScope,
  generateKeyPair,
  missingKeyState,
  peerKey,
  provenByCurrentKeys,
  publicKeyOf,
  registryUncommitted,
  sentKeys,
  transactionOf,
  unsupportedCode,
  UnusableKeyError,
} from "./dhke-wire.ts";
import { PeerKeyState, type PeerMessage } from "./peer-key-state.ts";
import { validateUpdate, verifyRegistryAnchor } from "./regeventing.ts";
import { publicOpeningAttachment, type RegistryStore } from "./registering.ts";

/** The states a credential's first updates can show; an opening under any of them proves the salt. */
const PROVING_STATES = ["issued", "revoked"];

/** The registry has a root already, and a registry takes only one: a new credential needs a new registry. */
export class RegistryUsedError extends ValidationError {
  override readonly name: string = "RegistryUsedError";
  /** SAID of the registry. */
  readonly registry: string;
  constructor(registry: string) {
    super(`Registry ${registry} holds a root already: a key exchange needs a registry without one`);
    this.registry = registry;
  }
}

/**
 * The member has an open round of its issuer group with another custodian. Both custodians would anchor their update at
 * the group's next sequence number, so the member takes part in one at a time. Issue or consent again once the update of
 * that round is accepted, or once the round is given up.
 */
export class GroupRoundOpenError extends ValidationError {
  override readonly name: string = "GroupRoundOpenError";
  /** @param grant SAID of the Grant whose round is open. */
  constructor(readonly group: string, readonly grant: string, readonly custodian: string) {
    super(`Group ${group} has an open issuance under Grant ${grant}, whose custodian is ${custodian}`);
  }
}

/**
 * What the issuer's accepted updates show about an issuee's candidates.
 *
 * - `proven`: an update shows the credential's state under one of them
 * - `waiting`: there is no update yet, or only ones that show an empty state under one of them
 * - `unopenable`: an update opens under none of them, and a later one of the same root would not either
 */
export type RootProof = "proven" | "waiting" | "unopenable";

/**
 * What became of the reply an issuer took.
 *
 * - `derived`: the issuer has its salt
 * - `pending`: the issuee's witnesses have not confirmed its signer yet
 * - `refused`: newer keys of the issuee superseded its signer, and the round waits for a reply again
 */
export type ReplyProgress = "derived" | "pending" | "refused";

/** What one blind shows of an update: the credential's state, a placeholder without one, or nothing. */
type UpdateView = "state" | "placeholder" | "nothing";

/** A candidate that opened an accepted update. */
interface OpeningCandidate {
  update: string;
  candidate: CandidateSalt;
  /** The update's blind, which costs a key stretch to derive. */
  uuid: string;
}

/** Collaborators of {@link Dhke}. */
export interface DhkeDeps {
  hab: Hab;
  exc: Exchanger;
  registryStore: RegistryStore;
  rvy?: Revery;
  /** The query sender's input, asked for an issuer's key state once its Grant has consent. */
  asks?: Outlet<AskRequest>;
  now?: () => number;
  /** False when the runtime has KRAM off: its `tmsc`/`msgc` rows never exist, so `approve` refuses. */
  kram?: boolean;
  /** The identifier of the relay every query goes to; absent without one. */
  relay?: string;
}

/** A reply as the router hands it on. */
export interface DhkeReply {
  serder: SerderKERI;
  diger: Diger;
  route: string;
  cigars?: Cigar[];
  tsgs?: TransIdxSigGroup[];
}

/** The public keys one message of the peer carries, by registry. */
interface PeerKeys {
  /** SAID of the message. */
  said: string;
  keys: Record<string, string>;
}

/** A registry's head opened as the state `issued` of a disclosed credential. */
interface IssuedOpening {
  nest: CesrFrame;
  opening: NonNullable<ReturnType<typeof unblindBlindState>>;
}

/** Whose registries the openings of a Grant are for. */
interface OpeningScope {
  registries?: string[];
  /** The issuer. */
  sender?: string;
}

/**
 * Delete what a round that is over leaves in the Keeper: the private keys, the candidate salts, and an issuer's root from
 * which no update was staged. Repeating it changes nothing.
 */
export function dropEndedRound(mgr: Manager, registryStore: RegistryStore, { aid, xid, row }: PartyRow): void {
  const { scopes } = mgr;
  scopes.dropSecrets(aid, xid);
  if (row.role !== "issuer") return;
  for (const registry of row.registries ?? []) {
    if (!registryUncommitted(registryStore, registry)) continue;
    const scope: RoundScope = { aid, xid, registry };
    if (scopes.isStaged(scope)) scopes.dropStagedRoot(scope);
    // A member of an issuer group had no root when it consented, so one it holds came with this round's update.
    const isGroupRound = row.custodian !== undefined;
    if (isGroupRound) mgr.dropRegistryRoot(aid, registry);
  }
}

/** Owner of every DH round of one local identifier. */
export class Dhke implements AuxiliaryQueryProcessor {
  readonly resource = DHKE_ROUTE;
  readonly outgoing = new Deck<DhkeOutgoing>();
  readonly hab: Hab;
  /** Who signs here: the identifier itself, or the local member of a group. */
  readonly member: Hab;
  /** Whether a message of this identifier needs other members' signatures. */
  readonly isGroup: boolean;
  private readonly exc: Exchanger;
  private readonly registryStore: RegistryStore;
  private readonly rvy: Revery;
  private readonly asks: Outlet<AskRequest>;
  private readonly now: () => number;
  private readonly kram: boolean;
  private readonly rounds: DhkeRounds;
  /** When the issuer's key state is asked for again, by the transaction whose held queries need it. */
  private readonly keyAsks = new AskSchedule();
  /** What each candidate showed of each update it was tried on, by transaction; one try costs a key stretch. */
  private readonly tried = new Map<string, Map<string, UpdateView>>();
  /** The blind of each update that opened, by its SAID, until the round is finished: it is not derived twice. */
  private readonly blinds = new Map<string, string>();
  private readonly peerState: PeerKeyState;

  /** Bind concrete local owners; construction grants no consent and writes nothing. */
  constructor(deps: DhkeDeps) {
    const { hab, exc, registryStore, rvy = hab.rvy, asks = DISCARD_OUTPUT, now = Date.now, kram = true, relay } = deps;
    const isLocal = hab.db === exc.hby.db && rvy.db === hab.db && exc.hby.habs.get(hab.pre!) === hab;
    if (!isLocal) throw new ValidationError("DH requires a local habitat");
    this.hab = hab;
    this.isGroup = isLocalGroupHab(exc.hby, hab);
    this.member = this.isGroup ? localGroupMember(exc.hby, hab.pre!) : hab;
    this.exc = exc;
    this.registryStore = registryStore;
    this.rvy = rvy;
    this.asks = asks;
    this.now = now;
    this.kram = kram;
    this.rounds = new DhkeRounds(hab.db);
    this.peerState = new PeerKeyState({ hby: exc.hby, signer: this.member.pre!, asks, relay });
  }

  private get aid(): string {
    return this.hab.pre!;
  }

  /**
   * Consent to the key exchange of one pending Grant. Repeating it changes nothing while the round goes on, also after a
   * restart. A query that arrived before is answered now.
   *
   * @returns The transaction id.
   * @throws RegistryUsedError when a registry of the Grant has a root here, and ValidationError for a Grant that is not
   * pending for this identifier, whose round is over, or whose registry another round uses.
   */
  approve(grant: string): string {
    if (!this.kram) throw new ValidationError("DH requires KRAM: enable it with the runtime's kram option");
    this.hab.mgr.requireRegistryRootAccess();
    const own = this.rounds.find(grant).find(({ aid }) => aid === this.aid);
    if (own && isRoundOpen(own.row)) {
      this.pendingInput(own.row);
      return own.xid;
    }
    const scope = freshScope(this.hab, this.exc, grant);
    if (typeof scope === "string") throw new ValidationError(scope);
    const { input, issuer, issuee, xid, registries } = scope;
    this.requireUnused(registries);
    this.requireFree(registries, xid);
    const { stamp } = input.serder, due = this.exc.exchangeDeadline(input.serder)!;
    this.rounds.agree(this.aid, { said: grant, issuer, issuee, xid, registries, opened: stamp!, due });
    this.answerHeld(xid);
    return xid;
  }

  /**
   * The local member's consent to a Grant its issuer group signs, whether or not the group has signed it already.
   * Repeating it changes nothing while the round goes on, also after a restart.
   *
   * @param custodian The member that proposed the Grant, which exchanges the keys.
   * @returns The transaction id.
   * @throws GroupRoundOpenError while this member has an open round of the group with another custodian,
   * RegistryUsedError when a registry of the Grant has a root here, and ValidationError for a Grant that is not the
   * group's, whose round is over, or whose registry another round uses.
   */
  consent(grant: SerderKERI, nests: readonly CesrFrame[], custodian: string): string {
    if (!this.kram) throw new ValidationError("DH requires KRAM: enable it with the runtime's kram option");
    this.hab.mgr.requireRegistryRootAccess();
    if (!this.isGroup || grant.pre !== this.aid) throw new ValidationError("Only the issuing group signs its Grant");
    const xid = grantTransactionId(grant), registries = blindRegistries(grant, nests);
    if (registries.length === 0) throw new ValidationError("The Grant leaves no registry to a key exchange");
    const row = this.rounds.get(this.aid, xid), isRepeated = row?.grant === grant.said && isRoundOpen(row);
    if (isRepeated) return xid;
    this.requireNoOtherCustodian(custodian);
    this.requireUnused(registries);
    this.requireFree(registries, xid);
    this.rounds.consent(this.aid, {
      grant: {
        said: grant.said!,
        issuer: grant.pre!,
        issuee: grant.sad!.ri as string,
        xid,
        registries,
        opened: grant.stamp!,
      },
      custodian,
      consentedAt: this.hab.kever!.lastEst.d,
    });
    return xid;
  }

  /**
   * Refuse a custodian while an issuer round of this group with another one may still anchor its update. Rounds of one
   * custodian are no danger to each other: it signs one anchor after the other.
   *
   * @throws GroupRoundOpenError
   */
  requireNoOtherCustodian(custodian: string): void {
    for (const { aid, row } of this.rounds.entries()) {
      const isOtherCustodian = row.custodian !== undefined && row.custodian !== custodian;
      const isOpen = aid === this.aid && row.role === "issuer" && isRoundOpen(row) && this.goesOn(row);
      if (!isOpen || !isOtherCustodian) continue;
      const isAnchored = row.registries!.every((registry) => this.registryStore.headEvent(registry)?.ilk === "bup");
      if (!isAnchored) throw new GroupRoundOpenError(this.aid, row.grant!, row.custodian!);
    }
  }

  /** Refuse registries that hold a root, whoever made it. */
  private requireUnused(registries: readonly string[]): void {
    const used = registries.find((registry) => this.hab.mgr.hasRegistryRoot(this.aid, registry));
    if (used !== undefined) throw new RegistryUsedError(used);
  }

  /** Refuse registries that another round of this identifier exchanges keys for. */
  private requireFree(registries: readonly string[], xid: string): void {
    for (const other of this.rounds.entries()) {
      const isOwnOther = other.aid === this.aid && other.xid !== xid;
      if (!isOwnOther || !isRoundOpen(other.row) || !this.goesOn(other.row)) continue;
      const isShared = other.row.registries?.some((registry) => registries.includes(registry));
      if (isShared) throw new ValidationError("Another live DH operation uses this registry");
    }
  }

  /** Whether a round without an outcome is still worth waiting for. */
  private goesOn({ phase, due }: DhkeRoundRecord): boolean {
    const dueAt = timestampDueMs(due), hasNoDeadline = phase === "sign" || phase === "confirm";
    return hasNoDeadline || (dueAt !== null && this.now() < dueAt);
  }

  /** This member's view of the round of a transaction, over or not; null when there is none. */
  round(xid: string): DhkeRoundRecord | null {
    return this.rounds.get(this.aid, xid);
  }

  /** Where a consented round is, or null when there is none or it is over. */
  phaseOf(xid: string): DhkePhase | null {
    const row = this.rounds.get(this.aid, xid);
    return row && isRoundOpen(row) ? row.phase! : null;
  }

  /**
   * The issuer's query as it goes out now, made and dated on the first call.
   *
   * A round has one query body. Every later call returns the same bytes, because an identical copy is the only repeat a
   * peer takes, except after this identifier rotated: no peer accepts the old signature, so the same body, with the same
   * date, is signed under the new keys. A group's query must have been signed by its members ({@link release}).
   */
  outstandingQuery(xid: string): Uint8Array {
    const row = this.consented(xid);
    if (row.role !== "issuer") throw new ValidationError("Only the issuer has a DH query");
    const isMade = this.rounds.own(this.aid, xid) !== null;
    if (!isMade && this.isGroup) throw new ValidationError("The group has not signed its DH query yet");
    if (!isMade) this.makeQuery(xid, row);
    return this.ownWire(xid);
  }

  private queryBody(xid: string, { registries }: DhkeRoundRecord): SerderKERI {
    return query(DHKE_ROUTE, { x: xid, pk: this.publicKeys(xid, registries!) }, {
      pre: this.aid,
      replyRoute: DHKE_ROUTE,
      pvrsn: Vrsn_2_0,
      kind: Kinds.json,
      stamp: this.stamp(),
    });
  }

  private makeQuery(xid: string, row: DhkeRoundRecord): void {
    const body = this.queryBody(xid, row), own = this.signed(body);
    this.hab.db.transaction(() => {
      this.rounds.accept(this.aid, xid, body, "first");
      this.rounds.speak(this.aid, xid, own);
    });
  }

  /**
   * The custodian's query body for its group to sign, dated now. It is made anew, with the same keys, when the members did
   * not sign the last one in time; nothing of it has been sent then.
   *
   * @throws ValidationError when this member is not the custodian, or has made as many bodies as it may.
   */
  proposeQuery(xid: string): GroupBodyShape {
    const row = this.consented(xid), ordinal = (row.proposed?.ordinal ?? 0) + 1;
    const isCustodian = row.role === "issuer" && row.custodian === this.member.pre;
    if (!isCustodian) throw new ValidationError("Only the member that proposed the Grant makes its DH query");
    if (ordinal > MAX_GROUP_BODIES) throw new ValidationError("The DH query of this round was made too often");
    return this.propose(xid, this.queryBody(xid, row), ordinal);
  }

  /** The body this member asks its group to sign, signed under the group's present keys, or null when it made none. */
  proposal(xid: string): GroupBodyShape | null {
    const proposed = this.consented(xid).proposed;
    if (!proposed) return null;
    const isCurrent = proposed.signedAt === this.hab.kever!.lastEst.d;
    return isCurrent ? proposed : this.propose(xid, parseBody(proposed.wire), proposed.ordinal);
  }

  /** Store a body with this member's signature before another member can see it. */
  private propose(xid: string, body: SerderKERI, ordinal: number): GroupBodyShape {
    const { wire, signedAt } = this.signed(body);
    const proposed = { said: body.said!, wire: new TextDecoder().decode(wire), signedAt, ordinal };
    this.rounds.propose(this.aid, xid, proposed);
    return proposed;
  }

  /** This member's signature on a body another member made for the group; `null` when it signed too many of that member. */
  cosign(xid: string, maker: string, body: SerderKERI): Uint8Array | null {
    const row = this.consented(xid), isAllowed = this.rounds.cosign(this.aid, xid, maker, body.said!);
    if (!isAllowed) return null;
    // The reply can go out as soon as this member signed it, so from here the issuer may anchor an update.
    if (row.role === "issuee") this.rounds.advance(this.aid, xid, "confirm");
    return this.signed(body).wire;
  }

  /**
   * Keep the group's message, signed by its members. An issuer's query may now go out; an issuee's reply goes out.
   * Another message is not taken in its place, only the same body under the group's newer keys.
   *
   * @returns Whether the message was taken.
   */
  release(xid: string, wire: Uint8Array): boolean {
    const row = this.consented(xid), body = parseBody(new TextDecoder().decode(wire));
    const signedAt = this.hab.kever!.lastEst.d;
    const isOther = row.own !== undefined && parseBody(row.own).said !== body.said;
    const isKept = row.own !== undefined && row.signedAt === signedAt;
    if (isOther || isKept) return false;
    this.hab.db.transaction(() => {
      if (row.role === "issuer") this.rounds.accept(this.aid, xid, body, "first");
      this.rounds.speak(this.aid, xid, { wire, signedAt });
    });
    if (row.role === "issuee") this.emitReply(xid, row.sender!);
    return true;
  }

  /**
   * A member that is not the custodian is about to sign its group's update, with the root it read it with kept, or the
   * group anchored the update without it. From here the round stays whatever happens to the Grant.
   */
  joinUpdate(xid: string): void {
    const { role, registries } = this.consented(xid);
    const isJoined = registries!.every((registry) => {
      const isAnchored = this.registryStore.headEvent(registry)?.ilk === "bup";
      return isAnchored || this.hab.mgr.hasRegistryRoot(this.aid, registry);
    });
    if (role !== "issuer" || !isJoined) throw new ValidationError("The update of this round cannot be read here");
    this.rounds.advance(this.aid, xid, "confirm");
  }

  /** Whether this identifier rotated since it signed its message, so that it must be signed again. */
  needsNewSignature(xid: string): boolean {
    const own = this.rounds.own(this.aid, xid);
    return own !== null && own.signedAt !== this.hab.kever!.lastEst.d;
  }

  /** The stored message of this side, signed under its current keys. */
  private ownWire(xid: string): Uint8Array {
    const own = this.rounds.own(this.aid, xid)!;
    // A group's members sign again; until they have, its earlier message is all there is.
    if (this.isGroup || !this.needsNewSignature(xid)) return own.wire;
    const renewed = this.signed(parseBody(new TextDecoder().decode(own.wire)));
    this.rounds.speak(this.aid, xid, renewed);
    return renewed.wire;
  }

  private signed(body: SerderKERI): OwnMessage {
    return { wire: this.hab.endorse(body, { gvrsn: Vrsn_2_0 }), signedAt: this.hab.kever!.lastEst.d };
  }

  /** The date of a message made now, by the clock its receiver's lifetimes are judged with here. */
  private stamp(): string {
    return makeNowIso8601(new Date(this.now()));
  }

  /** This side's public key for each registry of a round; the private keys are made and stored on the first call. */
  private publicKeys(xid: string, registries: readonly string[]): Record<string, string> {
    const { scopes } = this.hab.mgr, publics: Record<string, string> = {}, made = new Map<string, Uint8Array>();
    for (const registry of registries) {
      const stored = scopes.privateKey(this.scope(xid, registry));
      const privateKey = stored ?? generateKeyPair().privateKey;
      publics[registry] = publicKeyOf(privateKey);
      if (stored) stored.fill(0);
      else made.set(registry, privateKey);
    }
    if (made.size > 0) scopes.keepPrivateKeys(this.aid, xid, made);
    for (const privateKey of made.values()) privateKey.fill(0);
    return publics;
  }

  private scope(xid: string, registry: string): RoundScope {
    return { aid: this.aid, xid, registry };
  }

  /** The salts agreed with the peer's message `said`, one for each registry. */
  private derive(xid: string, row: DhkeRoundRecord, { said, keys }: PeerKeys): CandidateSalt[] {
    const registries = row.registries!;
    // Makes this side's keys when it has none yet.
    this.publicKeys(xid, registries);
    return registries.map((registry) => {
      const peer = peerKey(keys[registry]);
      const privateKey = this.hab.mgr.scopes.privateKey(this.scope(xid, registry))!;
      const salt = deriveSalt(privateKey, peer);
      privateKey.fill(0);
      return { registry, said, salt };
    });
  }

  /** Take the issuer's query: hold it until there is consent and a signer, else answer it. */
  processQuery(envelope: KeriDispatchEnvelope): { kind: "accept" } | MessageDropDecision {
    try {
      const { x: xid } = this.queryParameters(envelope), row = this.rounds.get(this.aid, xid)!;
      if (!verifyQueryAttachments(this.hab.db, envelope)) return { kind: "drop", reason: "missingAuthentication" };
      const canAnswer = isRoundOpen(row) && this.member.canSign();
      if (canAnswer && this.isGroup) this.takeGroupQuery(xid, row, envelope);
      else if (canAnswer) this.answer(xid, row, envelope.serder);
      else this.retain(xid, envelope);
      return { kind: "accept" };
    } catch (error) {
      if (error instanceof UnusableKeyError) return { kind: "drop", reason: "unusableKey" };
      if (error instanceof ValidationError) return { kind: "drop", reason: "invalidQuery" };
      throw error;
    }
  }

  /** The parameters of a query for this round: it is from the round's issuer and names exactly its registries. */
  private queryParameters(envelope: KeriDispatchEnvelope): DhkeParameters {
    const { serder } = envelope;
    if (serder.ilk !== "qry" || serder.sad!.rr !== DHKE_ROUTE || envelope.nests.length > 0) {
      throw new ValidationError("Invalid DH query");
    }
    const data = dhkeParameters(serder, "q"), round = this.rounds.open(this.aid, data.x, this.now());
    const isFromIssuer = round?.role === "issuee" && round.sender === serder.pre;
    if (!isFromIssuer) throw new ValidationError("DH query has no authenticated pending Grant");
    sentKeys(data, round.registries!);
    return data;
  }

  /** Hold an authenticated query without making a key. KRAM has seen it, so it does not come a second time by itself. */
  private retain(xid: string, envelope: KeriDispatchEnvelope): void {
    const { serder } = envelope;
    const isAcceptedByKram = this.hab.db.msgc.get([serder.pre!, serder.said!]) !== null;
    if (!isAcceptedByKram) throw new ValidationError("DH query has no accepted KRAM window");
    const standing = this.rounds.standing(this.aid, xid, serder);
    this.rounds.accept(this.aid, xid, serder, standing);
    const isOpen = this.rounds.get(this.aid, xid)?.phase !== "confirm";
    if (isOpen && standing !== "copy") this.rounds.noteUnsupported(this.aid, xid, this.unsupportedIn(xid, serder));
    this.rounds.hold(this.aid, xid, "authenticated", auxiliaryQueryWire(envelope));
  }

  /** The code of a key in the issuer's query that no salt is derived from, or null. */
  private unsupportedIn(xid: string, query: SerderKERI): string | null {
    const { registries } = this.rounds.get(this.aid, xid)!;
    return unsupportedCode(sentKeys(dhkeParameters(query, "q"), registries!));
  }

  /** The code of a peer's key that this side derives no salt from; the round cannot go on. Null while there is none. */
  unsupportedKey(xid: string): string | null {
    return this.rounds.get(this.aid, xid)?.unsupported ?? null;
  }

  /**
   * Answer an authenticated query of a consented round.
   *
   * - one whose key gives no salt makes no key and no reply: {@link unsupportedKey} then says that the round cannot go on
   * - the first one makes this side's key and its one reply
   * - a copy, also one under newer signatures, means that the issuer may lack the reply: the stored one goes again
   * - a later-dated one replaces the one before it: an issuer that opened its Grant again made new keys. This side keeps
   *   its own key, so the reply stays the same, and keeps the candidates of every query it accepted
   */
  private answer(xid: string, row: DhkeRoundRecord, query: SerderKERI): void {
    const standing = this.rounds.standing(this.aid, xid, query), { own } = row;
    const unsupported = this.unsupportedIn(xid, query);
    if (unsupported !== null) {
      // After a reply the round goes on with the earlier queries: this side answered them.
      if (own === undefined) this.rounds.noteUnsupported(this.aid, xid, unsupported);
      return;
    }
    if (own === undefined || standing !== "copy") {
      this.keepDerived(xid, row, query);
      const made = own === undefined ? this.signed(this.replyBody(xid, row)) : null;
      this.hab.db.transaction(() => {
        this.rounds.accept(this.aid, xid, query, standing);
        this.rounds.noteUnsupported(this.aid, xid, null);
        if (made) this.rounds.speak(this.aid, xid, made);
        this.rounds.advance(this.aid, xid, "confirm");
        this.rounds.release(this.aid, xid);
      });
    }
    this.emitReply(xid, row.sender!);
  }

  /**
   * Take an authenticated query to a group whose local member consented. It stays held, because it is the caller that knows
   * whether another member answers it ({@link unansweredQuery}). A copy means that the issuer may lack the reply.
   */
  private takeGroupQuery(xid: string, row: DhkeRoundRecord, envelope: KeriDispatchEnvelope): void {
    const { serder } = envelope, isCopy = this.rounds.standing(this.aid, xid, serder) === "copy";
    if (isCopy && row.own !== undefined) return this.emitReply(xid, row.sender!);
    const isAnswered = isCopy && row.phase === "confirm";
    if (!isAnswered) this.retain(xid, envelope);
  }

  /** The query of the issuer that this member could answer for its group and that waits for an answer, or null. */
  unansweredQuery(xid: string): SerderKERI | null {
    const row = this.consented(xid);
    const isAnswerable = this.isGroup && row.role === "issuee" && row.unsupported === undefined;
    const held = isAnswerable ? this.rounds.held(this.aid, xid).find(({ kind }) => kind === "authenticated") : null;
    return held ? restoreAuxiliaryQuery(held.wire).serder : null;
  }

  /**
   * Answer the held query for the group: keep this member's candidates and make the reply its members sign. A later query
   * leaves the reply as it is, because this member keeps its key, and adds candidates.
   */
  proposeReply(xid: string): GroupBodyShape {
    const row = this.consented(xid), query = this.unansweredQuery(xid);
    if (!query) throw new ValidationError("No DH query waits for an answer of this group");
    this.keepDerived(xid, row, query);
    const proposed = row.proposed ?? this.propose(xid, this.replyBody(xid, row), 1);
    this.hab.db.transaction(() => {
      this.rounds.advance(this.aid, xid, "confirm");
      this.rounds.release(this.aid, xid);
    });
    return proposed;
  }

  /** The candidates this member derived from the newest query of the issuer, which its group needs too. */
  derivedSalts(xid: string): Salter[] {
    const { registries, querySaid } = this.consented(xid);
    const candidates = registries!.flatMap((registry) => this.hab.mgr.scopes.candidates(this.scope(xid, registry)));
    return candidates.filter(({ said }) => said === querySaid).map(({ salt }) => salt);
  }

  /** Keep the candidate salts another member sent with its reply, in the message `said`. One that is known is not added. */
  keepSentSalts(xid: string, said: string, sent: readonly Salter[]): void {
    const { scopes } = this.hab.mgr, found: CandidateSalt[] = [], registries = this.consented(xid).registries!;
    // An honest member sends one salt for each registry; trying one costs a key stretch.
    const salts = sent.slice(0, registries.length);
    for (const registry of registries) {
      const known = scopes.candidates(this.scope(xid, registry)).map(({ salt }) => salt.qb64);
      const fresh = salts.filter(({ qb64 }) => !known.includes(qb64));
      found.push(...fresh.map((salt) => ({ registry, said, salt })));
    }
    if (found.length > 0) scopes.keepCandidates(this.aid, xid, found);
  }

  /** Whether this member holds a salt that the issuer's update may open under. */
  hasCandidates(xid: string): boolean {
    const { registries } = this.consented(xid), { scopes } = this.hab.mgr;
    return registries!.every((registry) => scopes.candidates(this.scope(xid, registry)).length > 0);
  }

  /** Derive and keep the salts agreed with one query of the issuer. */
  private keepDerived(xid: string, row: DhkeRoundRecord, query: SerderKERI): void {
    this.requireUnused(row.registries!);
    this.requireFresh(xid, row);
    const keys = sentKeys(dhkeParameters(query, "q"), row.registries!);
    const candidates = this.derive(xid, row, { said: query.said!, keys });
    this.hab.mgr.scopes.keepCandidates(this.aid, xid, candidates);
  }

  private replyBody(xid: string, { registries }: DhkeRoundRecord): SerderKERI {
    return reply(DHKE_ROUTE, { x: xid, pk: this.publicKeys(xid, registries!) }, {
      pre: this.aid,
      pvrsn: Vrsn_2_0,
      kind: Kinds.json,
      stamp: this.stamp(),
    });
  }

  /** Queue the stored reply for the issuer, unless it still waits there for an earlier copy of the query. */
  private emitReply(xid: string, issuer: string): void {
    const msg = this.ownWire(xid);
    const isQueued = [...this.outgoing].some((queued) => bytesEqual(queued.msg, msg));
    if (!isQueued) this.outgoing.push({ dest: issuer, msg });
  }

  /** The Grant must still be live and its registries without an update before a new salt is derived for them. */
  private requireFresh(xid: string, { grant, sender, recipient, registries }: DhkeRoundRecord): void {
    const live = this.exc.pendingGrant(grant!, { xid, sender: sender!, recipient: recipient! });
    const isSameScope = live?.registries.length === registries!.length
      && live.registries.every((registry) => registries!.includes(registry));
    if (!isSameScope) throw new ValidationError("DH requires authenticated fresh registry scope");
  }

  /** Take the issuee's reply. The first accepted one fixes the round. */
  processReply({ serder, diger, route, cigars = [], tsgs = [] }: DhkeReply): ReplyProcessDecision {
    try {
      if (serder.ilk !== "rpy" || route !== DHKE_ROUTE) throw new ValidationError("Invalid DH reply");
      const data = dhkeParameters(serder, "a"), xid = data.x, row = this.consented(xid);
      const isFromIssuee = row.role === "issuer" && row.recipient === serder.pre;
      if (!isFromIssuee) throw new ValidationError("Wrong DH sender or local recipient");
      if (row.own === undefined) throw new ValidationError("DH reply has no outstanding query");
      if (row.phase !== "agree") throw new ValidationError("The first accepted DH reply fixed this round");
      const keys = sentKeys(data, row.registries!);
      this.requireFresh(xid, row);
      this.requireCurrentSigner(serder, cigars, tsgs);
      const decision = this.rvy.acceptReply({ serder, saider: diger, route, aid: row.recipient!, cigars, tsgs });
      if (decision.kind !== "accept") return decision;
      const { lastEst } = this.hab.db.getKever(row.recipient!, { refresh: true })!;
      this.rounds.holdReply(this.aid, xid, { said: serder.said!, signedAt: lastEst.d, keys });
      this.rounds.noteUnsupported(this.aid, xid, unsupportedCode(keys));
      this.settleReply(xid);
      return decision;
    } catch (error) {
      if (error instanceof ValidationError) return unverifiedReplyDecision(error.message);
      throw error;
    }
  }

  /** Refuse a reply that the keys known here to be the issuee's current ones did not sign. */
  private requireCurrentSigner(serder: SerderKERI, cigars: Cigar[], tsgs: TransIdxSigGroup[]): void {
    const envelope = new KeriDispatchEnvelope({ serder, cigars, tsgs, attachmentGroups: [], local: false });
    const isCurrent = provenByCurrentKeys(this.hab.db, envelope) !== null;
    if (!isCurrent) throw new ValidationError("The DH reply is not signed under the issuee's current keys");
  }

  /**
   * Go on with the reply the issuer holds: derive the salt once the issuee's witnesses confirmed the reply's signer,
   * and ask them until then. Repeating it changes nothing.
   */
  settleReply(xid: string): ReplyProgress {
    const row = this.consented(xid), held = row.heldReply;
    if (!held) return "derived";
    const isUnsupported = row.unsupported !== undefined;
    if (isUnsupported) return "pending";
    const message: PeerMessage = { xid, pre: row.recipient!, signedAt: held.signedAt };
    const standing = this.peerState.standing(message);
    if (standing === "pending") {
      this.peerState.ask(message, this.now());
      return "pending";
    }
    this.peerState.forget(xid);
    if (standing === "superseded") {
      this.hab.mgr.scopes.dropCandidates(this.aid, xid, held.said);
      this.rounds.refuseReply(this.aid, xid);
      return "refused";
    }
    this.hab.mgr.scopes.keepCandidates(this.aid, xid, this.derive(xid, row, held));
    this.rounds.settleReply(this.aid, xid);
    return "derived";
  }

  /** Take an accepted key-state notice; it counts when it answers a question about the issuee of this round. */
  hearNotice(xid: string, notice: KeyStateNoticeFact): void {
    const row = this.rounds.get(this.aid, xid), held = row?.heldReply;
    if (held) this.peerState.hear({ xid, pre: row!.recipient!, signedAt: held.signedAt }, notice);
  }

  /** After a restart, send an issuee's stored reply once more: it may have been queued and never delivered. */
  resendReply(xid: string): void {
    const row = this.rounds.open(this.aid, xid, this.now());
    const hasReplied = row?.role === "issuee" && row.phase === "confirm" && row.own !== undefined;
    if (hasReplied && this.member.canSign()) this.emitReply(xid, row.sender!);
  }

  /** Whether the keys are exchanged: the issuee replied, or the issuer has the reply. */
  complete(xid: string): boolean {
    const row = this.consented(xid);
    this.pendingInput(row);
    return row.phase !== "agree";
  }

  /**
   * Keep the issuer's root, so that its first update can be staged from it. The round is not committed yet: a root from
   * which nothing was staged leaves again with its round. Repeating it changes nothing.
   */
  keepRoots(xid: string): void {
    const row = this.consented(xid), { scopes } = this.hab.mgr;
    if (row.role !== "issuer" || row.phase === "agree") throw new ValidationError("The issuer holds no DH reply");
    if (row.heldReply) throw new ValidationError("The issuee's key state is not confirmed yet");
    if (row.phase !== "commit") return;
    for (const registry of row.registries!) {
      const scope = this.scope(xid, registry), [candidate] = scopes.candidates(scope);
      if (!candidate) throw new ValidationError("The candidate salt of this DH round is missing");
      if (!scopes.holds(scope)) this.requireUnused([registry]);
      scopes.keepRoot(scope, { root: candidate.salt, state: "staged", from: 1n });
    }
  }

  /**
   * The issuer's update is staged. From here the round and its root stay whatever happens to the Grant, because the
   * update may be anchored; only then are the key and the candidate deleted. Repeating it changes nothing.
   *
   * @throws ValidationError when no update of a registry of the round is staged or accepted.
   */
  markStaged(xid: string): void {
    const { registries } = this.consented(xid);
    const isMissing = registries!.some((registry) => registryUncommitted(this.registryStore, registry));
    if (isMissing) throw new ValidationError("No registry update of this DH round is staged");
    this.rounds.advance(this.aid, xid, "confirm");
    this.hab.mgr.scopes.dropSecrets(this.aid, xid);
  }

  /**
   * Try the issuer's accepted updates against an issuee's candidates, and keep each candidate that one opens under.
   *
   * @returns `unopenable` at the first update that opens under none of an individual's candidates. A group's member goes on
   * waiting: another member may hold the salt that opens it, and will send a copy.
   */
  prove(xid: string): RootProof {
    const row = this.consented(xid), { scopes } = this.hab.mgr, nests = this.pendingInput(row).nests ?? [];
    let isUnopenable = false;
    for (const registry of row.registries!) {
      if (this.hasRoot(xid, registry)) continue;
      const scope = this.scope(xid, registry);
      const found = this.openingCandidate(xid, registry, row.sender!, credentialsOf(nests, registry));
      if (found === "unopenable") isUnopenable = true;
      else if (found !== "waiting") {
        this.blinds.set(found.update, found.uuid);
        scopes.keepRoot(scope, { root: found.candidate.salt, state: "root", from: 1n });
      }
    }
    if (row.registries!.every((registry) => this.hasRoot(xid, registry))) return "proven";
    return isUnopenable && !this.isGroup ? "unopenable" : "waiting";
  }

  /** Whether an issuee holds the proven root of a registry: from this round, or in a group from another member. */
  private hasRoot(xid: string, registry: string): boolean {
    const isProvenHere = this.hab.mgr.scopes.holds(this.scope(xid, registry));
    return isProvenHere || (this.isGroup && this.hab.mgr.hasRegistryRoot(this.aid, registry));
  }

  /**
   * The candidate under which an accepted update of the registry shows the credential's state, or why there is none. Each
   * pair is tried once and costs one key stretch, whatever the number of credentials.
   */
  private openingCandidate(
    xid: string,
    registry: string,
    issuer: string,
    credentials: readonly string[],
  ): OpeningCandidate | "waiting" | "unopenable" {
    const tried = this.tried.get(xid) ?? new Map<string, UpdateView>();
    this.tried.set(xid, tried);
    for (let sn = 1;; sn++) {
      const update = this.registryStore.seqEvent(registry, sn);
      if (!update) return "waiting";
      if (update.ilk !== "bup" || !this.isAnchored(update, registry, issuer)) continue;
      let isRead = false;
      for (const candidate of this.hab.mgr.scopes.candidates(this.scope(xid, registry))) {
        const pair = [update.said, candidate.said, candidate.label].join("|");
        let view = tried.get(pair);
        if (view === undefined) {
          const uuid = blindOf(update, candidate.salt);
          view = viewOf(update, credentials, uuid);
          if (view === "state") return { update: update.said!, candidate, uuid };
          tried.set(pair, view);
        }
        isRead ||= view === "placeholder";
      }
      if (!isRead) return "unopenable";
    }
  }

  private isAnchored(event: SerderACDC, registry: string, issuer: string): boolean {
    const validated = validateUpdate(event, registry), anchor = this.registryStore.anchor(event.said!);
    return validated.kind === "valid" && verifyRegistryAnchor(validated.event, {
      db: this.hab.db,
      issuer,
      number: anchor?.[0],
      diger: anchor?.[1],
    });
  }

  /** Verify all current issued openings under the kept roots, then accept the exact Grant; this never authors Admit. */
  *finish(xid: string): Operation<ExchangeDecision> {
    const row = this.consented(xid), input = this.pendingInput(row), grant = row.grant!;
    const isProven = row.role === "issuer" || this.prove(xid) === "proven";
    if (!isProven) throw new ValidationError("No registry update of the issuer opens under this round's salts");
    const openings = this.issuedOpenings(row, input);
    if (row.role === "issuer") {
      // An accepted update was staged, whoever anchored it.
      this.markStaged(xid);
      this.acceptRoots(xid, row);
    }
    // The Grant is already accepted when the other party of this Habery finished first: nothing is left to accept.
    if (!this.exc.complete(grant)) {
      const decision = yield* this.acceptOpened(input, openings);
      if (decision.kind !== "accept") return decision;
    }
    if (row.role === "issuee") this.rounds.end(this.aid, xid, "confirmed", this.now());
    this.hab.mgr.scopes.dropSecrets(this.aid, xid);
    this.tried.delete(xid);
    this.blinds.clear();
    return { kind: "accept", said: grant };
  }

  /**
   * Accept a Grant of this group that the local member took no part in, from the roots it holds: another member sent
   * them. It signs nothing.
   *
   * @returns False while a root or the update it opens is missing here.
   */
  *follow(grant: string): Operation<boolean> {
    const input = this.exc.retainedInput(grant, { pending: true });
    if (!input) return false;
    const { serder } = input, registries = blindRegistries(serder, input.nests ?? []);
    const isReadable = registries.length > 0 && registries.every((registry) => {
      const isUpdated = this.registryStore.headEvent(registry)?.ilk === "bup";
      return isUpdated && this.hab.mgr.hasRegistryRoot(this.aid, registry);
    });
    if (!isReadable) return false;
    try {
      const openings = this.issuedOpenings({ registries, sender: serder.pre! }, input);
      yield* this.acceptOpened(input, openings);
    } catch (error) {
      if (error instanceof ValidationError) return false;
      throw error;
    }
    return this.exc.complete(grant);
  }

  /** Accept a pending Grant with the openings that prove its credentials issued. */
  private *acceptOpened(input: ExchangeInput, openings: readonly IssuedOpening[]): Operation<ExchangeDecision> {
    for (const { nest, opening } of openings) {
      nest.attachments.push(parseAttachmentGroup(publicOpeningAttachment(opening), Vrsn_2_0, "txt").group);
    }
    return yield* this.exc.acceptPendingGrantProof(input);
  }

  /** The issuer's update was anchored: its root is no longer one that an ended round may take back. */
  private acceptRoots(xid: string, { registries }: DhkeRoundRecord): void {
    for (const registry of registries!) this.hab.mgr.scopes.acceptRoot(this.scope(xid, registry));
  }

  private issuedOpenings({ registries, sender }: OpeningScope, { nests = [] }: ExchangeInput): IssuedOpening[] {
    const openings: IssuedOpening[] = [], found = new Set<string>();
    for (const nest of nests) {
      const registry = nest.body.ked?.rd;
      if (typeof registry !== "string" || !registries!.includes(registry)) continue;
      const head = this.registryStore.headEvent(registry);
      if (!head) throw new ValidationError("Issued registry head is unavailable");
      if (!this.isAnchored(head, registry, sender!)) {
        throw new ValidationError("Issued registry head lacks accepted anchor evidence");
      }
      const root = this.hab.mgr.getRegistryRoot(this.aid, registry);
      if (!root) throw new ValidationError("No root is kept for this registry");
      const uuid = this.blinds.get(head.said!) ?? blindOf(head, root);
      this.blinds.set(head.said!, uuid);
      const opening = opened(head, nest.body.said!, uuid, ["issued"]);
      if (!opening) throw new ValidationError("Current registry head does not open this credential as issued");
      openings.push({ nest, opening });
      found.add(registry);
    }
    if (found.size !== registries!.length) throw new ValidationError("Approved registry scope is absent");
    return openings;
  }

  /**
   * End a round: record the outcome, then delete its keys and candidates.
   *
   * It is over for good: no later process goes on with it. An update that was staged is not taken back, so its root stays;
   * where nothing was staged, the root goes too.
   */
  end(xid: string, outcome: DhkeOutcome, code?: SpurnCode): void {
    const row = this.rounds.get(this.aid, xid);
    this.keyAsks.forget(xid);
    this.peerState.forget(xid);
    this.tried.delete(xid);
    this.blinds.clear();
    if (!row) return;
    this.rounds.end(this.aid, xid, outcome, this.now(), code);
    dropEndedRound(this.hab.mgr, this.registryStore, { aid: this.aid, xid, row });
    this.exc.retireLapsed(row.grant!);
  }

  /** Give a round up for good: its Grant cannot be consented to again. */
  abandon(xid: string): void {
    this.end(xid, "abandoned");
  }

  /** Whether a message of `sender` in transaction `xid` is for a round of this identifier. */
  inTransaction(sender: string, xid: string): boolean {
    return this.rounds.takes(this.aid, xid, sender, this.now());
  }

  /** Forget what a new process makes again. Rows and secrets stay. */
  close(): void {
    this.outgoing.clear();
    this.tried.clear();
    this.blinds.clear();
    this.peerState.close();
  }

  /**
   * Keep a query whose sender signed it under key state this store does not have yet. Nothing may be fetched before the
   * person consents, and the query is gone for good if it is dropped now, so its bytes wait unproven.
   *
   * - only a query made inside the life of its Grant is kept
   * - it waits beside earlier unproven ones, up to a limit, and is dropped where a proven one waits
   *
   * @returns False when the query needs nothing fetched or belongs to no round that waits for it; it then takes the
   * ordinary way.
   */
  holdUnread(envelope: KeriDispatchEnvelope): boolean {
    const { serder } = envelope;
    if (!missingKeyState(this.hab.db, envelope)) return false;
    let xid: string;
    try {
      xid = this.queryParameters(envelope).x;
    } catch (error) {
      if (error instanceof ValidationError) return false;
      throw error;
    }
    const isAnswered = this.rounds.own(this.aid, xid) !== null;
    if (isAnswered) return false;
    // The proven one is what consent will answer, so nothing is fetched for this one either.
    const isProvenHeld = this.rounds.held(this.aid, xid).some(({ kind }) => kind === "authenticated");
    if (isProvenHeld) return true;
    const isMultiKey = this.hab.db.getKever(serder.pre!)!.verfers.length > 1;
    const isTimely = isTimelyQuery(this.hab.db, {
      route: DHKE_ROUTE,
      stamp: serder.stamp,
      isMultiKey,
      hasOwnWindow: this.isInGrantLife(serder),
    }, this.now());
    if (!isTimely) return false;
    this.rounds.hold(this.aid, xid, "raw", auxiliaryQueryWire(envelope));
    return true;
  }

  /**
   * Whether `message` is a reply that this issuer's round has not stored: KRAM may have accepted it right before the
   * process ended, and its issuee only ever sends the same one again.
   */
  awaitsReply(message: SerderKERI): boolean {
    const xid = transactionOf(message);
    const row = typeof xid === "string" ? this.rounds.open(this.aid, xid, this.now()) : null;
    const isWaiting = row?.role === "issuer" && row.phase === "agree" && row.own !== undefined;
    return isWaiting && message.ilk === "rpy" && row.recipient === message.pre;
  }

  /**
   * Whether a query or reply was made inside the life of the live Grant it names. Such a message is taken however late it
   * is read: its sender never dates it again, and the round, not the date, refuses what is not new.
   */
  isInGrantLife(message: SerderKERI): boolean {
    const xid = transactionOf(message);
    return typeof xid === "string" && this.rounds.covers(this.aid, xid, message, this.now());
  }

  /**
   * Answer what was held for a consented round, once this identifier can sign. Each unproven query is tried when the key
   * state it names is here; until one is answered, the missing key state is asked for.
   *
   * One request about the issuer waits for its answer at a time, however many queries are held: any of them can be forged
   * to name an event that does not exist. The lowest event they name is asked for, because the answer is the whole KEL.
   */
  answerHeld(xid: string): void {
    const row = this.rounds.open(this.aid, xid, this.now());
    const isWaiting = row !== null && isRoundOpen(row) && row.role === "issuee";
    if (!isWaiting) return this.keyAsks.forget(xid);
    if (!this.member.canSign()) return;
    let missing: QueryRequest | null = null;
    for (const held of this.rounds.held(this.aid, xid)) {
      // A group's caller answers it, or finds that another member did.
      const isTaken = this.isGroup && held.kind === "authenticated";
      if (isTaken) continue;
      const envelope = restoreAuxiliaryQuery(held.wire), lacks = missingKeyState(this.hab.db, envelope);
      if (lacks) {
        missing = missing ? lowerAsk(missing, lacks) : lacks;
        continue;
      }
      this.rounds.releaseOne(this.aid, xid, held);
      const proven = held.kind === "raw" ? provenByCurrentKeys(this.hab.db, envelope) : envelope;
      if (proven) this.processQuery(proven);
    }
    const isAnswered = this.rounds.own(this.aid, xid) !== null;
    if (isAnswered || missing === null) return this.keyAsks.forget(xid);
    const now = this.now(), askAt = this.keyAsks.askAt(xid, null);
    const isUnanswered = askAt !== null && askAt > now;
    if (isUnanswered) return;
    for (const query of this.keyAsks.retried(xid, [missing], now)) this.asks.append({ kind: "ask", query });
  }

  /** When the peer's key state is asked for again (epoch ms), for a held query or reply; null when nothing is missing. */
  heldAskAt(xid: string): number | null {
    return this.keyAsks.askAt(xid, null) ?? this.peerState.askAt(xid);
  }

  private consented(xid: string): DhkeRoundRecord {
    const row = this.rounds.get(this.aid, xid);
    if (!row || !isRoundOpen(row)) throw new ValidationError("DH transaction has no local approval");
    return row;
  }

  /** The stored Grant with its disclosure while its round may use it. */
  private pendingInput({ grant }: DhkeRoundRecord): ExchangeInput {
    this.hab.mgr.requireRegistryRootAccess();
    const pending = this.exc.retainedInput(grant!, { pending: true });
    // A Habery that holds both parties may have accepted the Grant through the other party's exchange already.
    const input = pending ?? (this.exc.complete(grant!) ? this.exc.retainedInput(grant!) : null);
    if (!input) throw new ValidationError("DH operation is unavailable, terminated or expired");
    return input;
  }
}

/** The body of a stored message of this side. */
function parseBody(wire: string): SerderKERI {
  const [{ body }] = parseBytes(concatBytes(Counter.makeGVC(Vrsn_2_0), new TextEncoder().encode(wire)));
  return body as SerderKERI;
}

/** Of two requests for a KEL, the one that names the lower event. */
function lowerAsk(left: QueryRequest, right: QueryRequest): QueryRequest {
  return eventAsked(left) <= eventAsked(right) ? left : right;
}

/** The sequence number of the event a request for a KEL names; zero when it names none. */
function eventAsked(request: QueryRequest): bigint {
  const sn = request.route === "logs" ? request.q.s : undefined;
  return BigInt(`0x${sn ?? "0"}`);
}

/** The SAIDs of the disclosed credentials of one registry. */
function credentialsOf(nests: readonly CesrFrame[], registry: string): string[] {
  return nests.filter(({ body }) => body.ked?.rd === registry).map(({ body }) => body.said!);
}

/** The blind of an update made from `root`. Costs one key stretch. */
function blindOf(update: SerderACDC, root: Salter): string {
  return makeBlindUuid({ salt: root.qb64, sn: BigInt(`0x${update.sad!.n}`) }).qb64;
}

/** What a blind shows of an update about any of `credentials`. */
function viewOf(update: SerderACDC, credentials: readonly string[], uuid: string): UpdateView {
  if (credentials.some((credential) => opened(update, credential, uuid, PROVING_STATES) !== null)) return "state";
  const said = String(update.sad!.b);
  const isPlaceholder = credentials.some((acdc) => unblindBlindState({ said, uuid, acdc, states: PROVING_STATES }));
  return isPlaceholder ? "placeholder" : "nothing";
}

/** The opening of an update for a credential in one of `states` under the blind `uuid`; else null. */
function opened(
  update: SerderACDC,
  credential: string,
  uuid: string,
  states: string[],
): ReturnType<typeof unblindBlindState> {
  const opening = unblindBlindState({ said: String(update.sad!.b), uuid, acdc: credential, states });
  const isOfCredential = opening !== null && opening.td.nonce === credential && states.includes(opening.ts.label);
  return isOfCredential ? opening : null;
}
