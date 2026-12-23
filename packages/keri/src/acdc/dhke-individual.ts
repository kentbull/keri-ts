/**
 * The DH round of an individual identifier under one blind-share Grant, durable at every step.
 *
 * One signed query and one signed reply are the whole exchange. What a side made is stored before it goes out, so a
 * process that ends in the middle goes on from the same bytes, and no Grant has to be made again for a restart:
 *
 * | step                          | stored                                                          | phase     |
 * | ----------------------------- | --------------------------------------------------------------- | --------- |
 * | consent                       | the row                                                         | `agree`   |
 * | issuer makes its query        | its private key, then the signed query                          | `agree`   |
 * | issuee answers a query        | its private key and a candidate salt, then the signed reply     | `confirm` |
 * | issuer takes the reply        | the candidate salt                                              | `commit`  |
 * | issuer stages its update      | the root; key and candidate are deleted                         | `confirm` |
 * | an accepted update opens      | issuee: the root; key and candidates are deleted                | over      |
 *
 * The core rule: the issuer's anchored update is the key confirmation. Until one opens, an issuee holds candidates, one
 * from each query it accepted, and no root; the issuer keeps its root when it stages the update made from it.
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
import type { RoundScope } from "../app/identity/scope-ledger.ts";
import { isLocalGroupHab } from "../app/multisig/group-members.ts";
import {
  type AuxiliaryQueryProcessor,
  auxiliaryQueryWire,
  type MessageDropDecision,
  restoreAuxiliaryQuery,
} from "../app/protocol/parsering.ts";
import { AskSchedule } from "../core/ask-schedule.ts";
import { Deck } from "../core/deck.ts";
import type { KeriDispatchEnvelope, TransIdxSigGroup } from "../core/dispatch.ts";
import { timestampDueMs } from "../core/due.ts";
import { ValidationError } from "../core/errors.ts";
import { verifyQueryAttachments } from "../core/exchange/exchange-proofing.ts";
import { isTimelyQuery } from "../core/mailbox/kram-policy.ts";
import type { Outlet } from "../core/packets.ts";
import { query, reply } from "../core/protocol-eventing.ts";
import type { DhkeOutcome, DhkePhase, DhkeRoundRecord, SpurnCode } from "../core/records.ts";
import { type AskRequest, DISCARD_OUTPUT, type QueryRequest } from "../core/requests.ts";
import { type ReplyProcessDecision, type Revery, unverifiedReplyDecision } from "../core/routing.ts";
import { makeNowIso8601 } from "../time/mod.ts";
import { DhkeRounds, isRoundOpen, type OwnMessage } from "./dhke-rounds.ts";
import {
  deriveRoot,
  DHKE_ROUTE,
  type DhkeOutgoing,
  type DhkeParameters,
  dhkeParameters,
  freshScope,
  generateKeyPair,
  missingKeyState,
  peerKeys,
  provenByCurrentKeys,
  publicKeyOf,
  registryUncommitted,
  transactionOf,
} from "./dhke-wire.ts";
import { validateUpdate, verifyRegistryAnchor } from "./regeventing.ts";
import { publicOpeningAttachment, type RegistryStore } from "./registering.ts";

/** How many accepted updates of a registry are tried before an issuee gives its candidates up. */
export const MAX_TRIED_UPDATES = 16;

/** The salt suite this owner derives with, as recorded with a root. */
const SUITE = "S1";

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

/** What the issuer's accepted updates show about an issuee's candidates. */
export type RootProof = "proven" | "waiting" | "unopenable";

/** Collaborators of {@link IndividualDhke}. */
export interface IndividualDhkeDeps {
  hab: Hab;
  exc: Exchanger;
  registryStore: RegistryStore;
  rvy?: Revery;
  /** The query sender's input, asked for an issuer's key state once its Grant has consent. */
  asks?: Outlet<AskRequest>;
  now?: () => number;
  /** False when the runtime has KRAM off: its `tmsc`/`msgc` rows never exist, so `approve` refuses. */
  kram?: boolean;
}

/** A reply as the router hands it on. */
export interface DhkeReply {
  serder: SerderKERI;
  diger: Diger;
  route: string;
  cigars?: Cigar[];
  tsgs?: TransIdxSigGroup[];
}

/** A registry's head opened as the state `issued` of a disclosed credential. */
interface IssuedOpening {
  nest: CesrFrame;
  opening: NonNullable<ReturnType<typeof unblindBlindState>>;
}

/** Owner of every DH round of one individual identifier. */
export class IndividualDhke implements AuxiliaryQueryProcessor {
  readonly resource = DHKE_ROUTE;
  readonly outgoing = new Deck<DhkeOutgoing>();
  readonly hab: Hab;
  private readonly exc: Exchanger;
  private readonly registryStore: RegistryStore;
  private readonly rvy: Revery;
  private readonly asks: Outlet<AskRequest>;
  private readonly now: () => number;
  private readonly kram: boolean;
  private readonly rounds: DhkeRounds;
  /** When the issuer's key state is asked for again, by the transaction whose held queries need it. */
  private readonly keyAsks = new AskSchedule();
  /** The updates each candidate was tried on, by transaction; one try costs a key stretch. */
  private readonly tried = new Map<string, Set<string>>();

  /** Bind concrete local owners; construction grants no consent and writes nothing. */
  constructor(deps: IndividualDhkeDeps) {
    const { hab, exc, registryStore, rvy = hab.rvy, asks = DISCARD_OUTPUT, now = Date.now, kram = true } = deps;
    const isLocal = hab.db === exc.hby.db && rvy.db === hab.db && exc.hby.habs.get(hab.pre!) === hab;
    if (!isLocal || isLocalGroupHab(exc.hby, hab)) throw new ValidationError("DH requires a local individual habitat");
    this.hab = hab;
    this.exc = exc;
    this.registryStore = registryStore;
    this.rvy = rvy;
    this.asks = asks;
    this.now = now;
    this.kram = kram;
    this.rounds = new DhkeRounds(hab.db);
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
    const dueAt = timestampDueMs(due);
    return phase === "confirm" || (dueAt !== null && this.now() < dueAt);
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
   * date, is signed under the new keys.
   */
  outstandingQuery(xid: string): Uint8Array {
    const row = this.consented(xid);
    if (row.role !== "issuer") throw new ValidationError("Only the issuer has a DH query");
    if (this.rounds.own(this.aid, xid) === null) this.makeQuery(xid, row);
    return this.ownWire(xid);
  }

  private makeQuery(xid: string, { registries }: DhkeRoundRecord): void {
    const pk = this.publicKeys(xid, registries!);
    const body = query(DHKE_ROUTE, { x: xid, pk }, {
      pre: this.aid,
      replyRoute: DHKE_ROUTE,
      pvrsn: Vrsn_2_0,
      kind: Kinds.json,
      stamp: this.stamp(),
    });
    const own = this.signed(body);
    this.hab.db.transaction(() => {
      this.rounds.accept(this.aid, xid, body, "first");
      this.rounds.speak(this.aid, xid, own);
    });
  }

  /** Whether this identifier rotated since it signed its message, so that it must be signed again. */
  needsNewSignature(xid: string): boolean {
    const own = this.rounds.own(this.aid, xid);
    return own !== null && own.signedAt !== this.hab.kever!.lastEst.d;
  }

  /** The stored message of this side, signed under its current keys. */
  private ownWire(xid: string): Uint8Array {
    const own = this.rounds.own(this.aid, xid)!;
    if (!this.needsNewSignature(xid)) return own.wire;
    const [{ body }] = parseBytes(concatBytes(Counter.makeGVC(Vrsn_2_0), own.wire));
    const renewed = this.signed(body as SerderKERI);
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

  /** Derive one salt for each registry from the peer's public keys. The whole scope is checked before any is kept. */
  private derive(xid: string, row: DhkeRoundRecord, peer: Record<string, string>): Map<string, Salter> {
    const registries = row.registries!, own = this.publicKeys(xid, registries), role = row.role!;
    const isIssuer = role === "issuer", salts = new Map<string, Salter>();
    for (const registry of registries) {
      const privateKey = this.hab.mgr.scopes.privateKey(this.scope(xid, registry))!;
      const salt = deriveRoot(privateKey, {
        role,
        xid,
        grant: row.grant!,
        registry,
        issuer: row.sender!,
        issuee: row.recipient!,
        issuerPublicKey: isIssuer ? own[registry] : peer[registry],
        issueePublicKey: isIssuer ? peer[registry] : own[registry],
      });
      privateKey.fill(0);
      salts.set(registry, salt);
    }
    return salts;
  }

  /** Take the issuer's query: hold it until there is consent and a signer, else answer it. */
  processQuery(envelope: KeriDispatchEnvelope): { kind: "accept" } | MessageDropDecision {
    try {
      const { x: xid } = this.queryParameters(envelope), row = this.rounds.get(this.aid, xid)!;
      if (!verifyQueryAttachments(this.hab.db, envelope)) return { kind: "drop", reason: "missingAuthentication" };
      const canAnswer = isRoundOpen(row) && this.hab.canSign();
      if (canAnswer) this.answer(xid, row, envelope.serder);
      else this.retain(xid, envelope);
      return { kind: "accept" };
    } catch (error) {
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
    peerKeys(data, round.registries!);
    return data;
  }

  /** Hold an authenticated query without making a key. KRAM has seen it, so it does not come a second time by itself. */
  private retain(xid: string, envelope: KeriDispatchEnvelope): void {
    const { serder } = envelope;
    const isAcceptedByKram = this.hab.db.msgc.get([serder.pre!, serder.said!]) !== null;
    if (!isAcceptedByKram) throw new ValidationError("DH query has no accepted KRAM window");
    const standing = this.rounds.standing(this.aid, xid, serder);
    this.rounds.accept(this.aid, xid, serder, standing);
    this.rounds.hold(this.aid, xid, "authenticated", auxiliaryQueryWire(envelope));
  }

  /**
   * Answer an authenticated query of a consented round.
   *
   * - the first one makes this side's key and its one reply
   * - a copy, also one under newer signatures, means that the issuer may lack the reply: the stored one goes again
   * - a later-dated one replaces the one before it: an issuer that opened its Grant again made new keys. This side keeps
   *   its own key, so the reply stays the same, and keeps a candidate from every query it accepted
   */
  private answer(xid: string, row: DhkeRoundRecord, query: SerderKERI): void {
    const standing = this.rounds.standing(this.aid, xid, query), { own } = row;
    if (own === undefined || standing !== "copy") {
      this.requireUnused(row.registries!);
      this.requireFresh(xid, row);
      const peer = peerKeys(dhkeParameters(query, "q"), row.registries!);
      const salts = this.derive(xid, row, peer);
      this.hab.mgr.scopes.keepCandidates(this.aid, xid, query.said!, salts);
      const made = own === undefined ? this.signed(this.replyBody(xid, row)) : null;
      this.hab.db.transaction(() => {
        this.rounds.accept(this.aid, xid, query, standing);
        if (made) this.rounds.speak(this.aid, xid, made);
        this.rounds.advance(this.aid, xid, "confirm");
        this.rounds.release(this.aid, xid);
      });
    }
    this.emitReply(xid, row.sender!);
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
    if (!isQueued) this.outgoing.push({ kin: "reply", dest: issuer, msg });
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
      const peer = peerKeys(data, row.registries!);
      this.requireFresh(xid, row);
      const decision = this.rvy.acceptReply({ serder, saider: diger, route, aid: row.recipient!, cigars, tsgs });
      if (decision.kind !== "accept") return decision;
      this.hab.mgr.scopes.keepCandidates(this.aid, xid, serder.said!, this.derive(xid, row, peer));
      this.rounds.advance(this.aid, xid, "commit");
      return decision;
    } catch (error) {
      if (error instanceof ValidationError) return unverifiedReplyDecision(error.message);
      throw error;
    }
  }

  /** After a restart, send an issuee's stored reply once more: it may have been queued and never delivered. */
  resendReply(xid: string): void {
    const row = this.rounds.open(this.aid, xid, this.now());
    const hasReplied = row?.role === "issuee" && row.phase === "confirm";
    if (hasReplied && this.hab.canSign()) this.emitReply(xid, row.sender!);
  }

  /** Whether the keys are exchanged: the issuee replied, or the issuer has the reply. */
  complete(xid: string): boolean {
    const row = this.consented(xid);
    this.pendingInput(row);
    return row.phase !== "agree";
  }

  /**
   * Keep the issuer's root, right before its first update is staged from it. From here the root stays whatever happens to
   * the Grant, because an update made from it may be anchored. Repeating it after a restart changes nothing.
   */
  commit(xid: string): void {
    const row = this.consented(xid), { scopes } = this.hab.mgr;
    if (row.role !== "issuer" || row.phase === "agree") throw new ValidationError("The issuer holds no DH reply");
    if (row.phase === "commit") {
      for (const registry of row.registries!) {
        const scope = this.scope(xid, registry), [root] = scopes.candidates(scope).values();
        if (!root) throw new ValidationError("The candidate salt of this DH round is missing");
        if (!scopes.holds(scope)) this.requireUnused([registry]);
        scopes.keepRoot(scope, { root, suite: SUITE, state: "staged", from: 1n });
      }
      this.rounds.advance(this.aid, xid, "confirm");
    }
    scopes.dropSecrets(this.aid, xid);
  }

  /**
   * Try the issuer's accepted updates against an issuee's candidates, and keep each candidate that one opens under.
   *
   * @returns `waiting` while no update opened and more may come, `unopenable` when enough of them were tried.
   */
  prove(xid: string): RootProof {
    const row = this.consented(xid), { scopes } = this.hab.mgr, nests = this.pendingInput(row).nests ?? [];
    let isExhausted = false;
    for (const registry of row.registries!) {
      const scope = this.scope(xid, registry);
      if (scopes.holds(scope)) continue;
      const root = this.openingCandidate(xid, registry, row.sender!, credentialsOf(nests, registry));
      if (root) scopes.keepRoot(scope, { root, suite: SUITE, state: "root", from: 1n });
      else if (this.registryStore.seqEvent(registry, MAX_TRIED_UPDATES)) isExhausted = true;
    }
    if (row.registries!.every((registry) => scopes.holds(this.scope(xid, registry)))) return "proven";
    return isExhausted ? "unopenable" : "waiting";
  }

  /** The candidate under which an accepted update of the registry opens, or null. Each pair is tried once. */
  private openingCandidate(
    xid: string,
    registry: string,
    issuer: string,
    credentials: readonly string[],
  ): Salter | null {
    const tried = this.tried.get(xid) ?? new Set<string>();
    this.tried.set(xid, tried);
    for (let sn = 1; sn <= MAX_TRIED_UPDATES; sn++) {
      const update = this.registryStore.seqEvent(registry, sn);
      if (!update) return null;
      if (update.ilk !== "bup" || !this.isAnchored(update, registry, issuer)) continue;
      for (const [said, salt] of this.hab.mgr.scopes.candidates(this.scope(xid, registry))) {
        const pair = `${update.said}|${said}`;
        if (tried.has(pair)) continue;
        const isOpen = credentials.some((credential) => opened(update, credential, salt, PROVING_STATES) !== null);
        if (isOpen) return salt;
        tried.add(pair);
      }
    }
    return null;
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
    if (row.role === "issuer") this.acceptRoots(xid, row);
    // The Grant is already accepted when the other party of this Habery finished first: nothing is left to accept.
    if (!this.exc.complete(grant)) {
      for (const { nest, opening } of openings) {
        nest.attachments.push(parseAttachmentGroup(publicOpeningAttachment(opening), Vrsn_2_0, "txt").group);
      }
      const decision = yield* this.exc.acceptPendingGrantProof(input);
      if (decision.kind !== "accept") return decision;
    }
    if (row.role === "issuee") this.rounds.end(this.aid, xid, "confirmed", this.now());
    this.hab.mgr.scopes.dropSecrets(this.aid, xid);
    this.tried.delete(xid);
    return { kind: "accept", said: grant };
  }

  /** The issuer's update was anchored: its root is no longer one that an ended round may take back. */
  private acceptRoots(xid: string, { registries }: DhkeRoundRecord): void {
    for (const registry of registries!) {
      const root = this.hab.mgr.getRegistryRoot(this.aid, registry)!;
      this.hab.mgr.scopes.keepRoot(this.scope(xid, registry), { root, suite: SUITE, state: "root", from: 1n });
    }
  }

  private issuedOpenings({ registries, sender }: DhkeRoundRecord, { nests = [] }: ExchangeInput): IssuedOpening[] {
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
      const opening = opened(head, nest.body.said!, root, ["issued"]);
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
   * A staged update is not taken back. A round of the issuer that failed or ran out of time after staging therefore stays
   * open, and the next process goes on with it; only a person ends it. Where nothing was staged, the root goes too.
   */
  end(xid: string, outcome: DhkeOutcome, code?: SpurnCode): void {
    const row = this.rounds.get(this.aid, xid);
    this.keyAsks.forget(xid);
    this.tried.delete(xid);
    if (!row) return;
    const isStaged = row.role === "issuer" && row.phase === "confirm";
    const isGivenUp = outcome !== "failed" && outcome !== "expired";
    if (isStaged && !isGivenUp) return;
    this.rounds.end(this.aid, xid, outcome, this.now(), code);
    this.hab.mgr.scopes.dropSecrets(this.aid, xid);
    if (row.role === "issuer") {
      const unused = (row.registries ?? []).filter((registry) => registryUncommitted(this.registryStore, registry));
      for (const registry of unused) this.hab.mgr.scopes.dropStagedRoot(this.scope(xid, registry));
    }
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
   */
  answerHeld(xid: string): void {
    const row = this.rounds.open(this.aid, xid, this.now());
    const isWaiting = row !== null && isRoundOpen(row) && row.role === "issuee";
    if (!isWaiting) return this.keyAsks.forget(xid);
    if (!this.hab.canSign()) return;
    const missing: QueryRequest[] = [];
    for (const held of this.rounds.held(this.aid, xid)) {
      const envelope = restoreAuxiliaryQuery(held.wire), lacks = missingKeyState(this.hab.db, envelope);
      if (lacks) {
        missing.push(lacks);
        continue;
      }
      this.rounds.releaseOne(this.aid, xid, held);
      const proven = held.kind === "raw" ? provenByCurrentKeys(this.hab.db, envelope) : envelope;
      if (proven) this.processQuery(proven);
    }
    const isAnswered = this.rounds.own(this.aid, xid) !== null;
    if (isAnswered) return this.keyAsks.forget(xid);
    for (const query of this.keyAsks.retried(xid, missing, this.now())) this.asks.append({ kind: "ask", query });
  }

  /** When the key state a held query needs is asked for again (epoch ms), or null when nothing is missing. */
  heldAskAt(xid: string): number | null {
    return this.keyAsks.askAt(xid, null);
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

/** The SAIDs of the disclosed credentials of one registry. */
function credentialsOf(nests: readonly CesrFrame[], registry: string): string[] {
  return nests.filter(({ body }) => body.ked?.rd === registry).map(({ body }) => body.said!);
}

/** The opening of an update for a credential in one of `states`, with the blind derived from `root`; else null. */
function opened(
  update: SerderACDC,
  credential: string,
  root: Salter,
  states: string[],
): ReturnType<typeof unblindBlindState> {
  const uuid = makeBlindUuid({ salt: root.qb64, sn: BigInt(`0x${update.sad!.n}`) });
  const opening = unblindBlindState({ said: String(update.sad!.b), uuid, acdc: credential, states });
  const isOfCredential = opening !== null && opening.td.nonce === credential && states.includes(opening.ts.label);
  return isOfCredential ? opening : null;
}
