/**
 * The secrets of DH rounds and the registry roots they agreed, for the local identifiers of one Keeper.
 *
 * A scope is what one agreed salt covers: today one registry in one DH transaction, named `<transaction>/<registry>`.
 *
 * - while a round is open, its DH private key and its candidate salts are kept encrypted in `Keeper.scand`, for the one
 *   local identifier that takes part in it
 * - a candidate becomes the root of its scope when it is proven: for an issuee by an update the issuer anchored, for an
 *   issuer when its own update is staged. Then the round's other secrets are deleted
 * - `Baser.scope` says which local identifiers may use a root, and `Baser.rscope` which scope covers a registry from
 *   which update on. Both parties of a Grant can be local, and each is listed only once it has its own proof
 *
 * The Keeper and the Baser are two databases, so one commit cannot cover both. Every write goes to the Keeper first: a
 * crash in between leaves a secret that nothing refers to, which {@link ScopeLedger.dropUnused} removes at the next
 * start. The other order would leave a round that promised a salt nobody has.
 */
import { type Cipher, type Decrypter, type Encrypter, Matter, MtrDex, Salter } from "cesr-ts";
import { ValidationError } from "../../core/errors.ts";
import type { FactPort } from "../../core/packets.ts";
import { type SaltSuiteName, ScopeRecord, type ScopeState } from "../../core/records.ts";
import type { Baser } from "../../db/basing.ts";
import { DHKE_KEY_NAME, type Keeper, type SealedRow } from "../../db/keeping.ts";

/** One registry of one local identifier's DH round. */
export interface RoundScope {
  aid: string;
  xid: string;
  registry: string;
}

/** A salt agreed in an open round that no update has proven yet. */
export interface CandidateSalt {
  registry: string;
  /** SAID of the message it came from: the peer's, or that of the group member that derived it. */
  said: string;
  /** The salt suite that derived it; null for one that another member of the group derived. */
  suite: SaltSuiteName | null;
  salt: Salter;
}

/** A candidate as it is stored. */
export interface StoredCandidate extends CandidateSalt {
  /** Tells apart the candidates of one message: the suite, or the place among the salts another member sent. */
  label: string;
}

/** What a kept root is recorded with. */
export interface KeptRoot {
  root: Salter;
  /** The salt suite that derived it, when that is known here. */
  suite: SaltSuiteName | null;
  state: ScopeState;
  /** Ordinal of the first registry update made from the root. */
  from: bigint;
}

/** The authenticated keys of an unlocked Keeper. */
export interface RootCrypto {
  aeid: string;
  encrypter: Encrypter;
  decrypter: Decrypter;
}

/** The `Manager` that owns the ledger. */
export interface ScopeLedgerOwner {
  /** Told of each root that is kept. */
  readonly facts: FactPort;
  /** The keys of its Keeper; throws while that is locked or not encrypted. */
  rootCrypto(): RootCrypto;
}

const SUITE_NAMES: readonly SaltSuiteName[] = ["S0", "S1"];

/** The name of the scope a registry has in a DH transaction. */
export function scopeId(xid: string, registry: string): string {
  return `${xid}/${registry}`;
}

/** Store owner of DH private keys, candidate salts and agreed roots. Holds no state of its own. */
export class ScopeLedger {
  constructor(
    private readonly ks: Keeper,
    private readonly db: Baser,
    private readonly owner: ScopeLedgerOwner,
  ) {}

  /** The DH private key of an open round, or null when none was made. The caller owns the array and may wipe it. */
  privateKey({ aid, xid, registry }: RoundScope): Uint8Array | null {
    const cipher = this.ks.scand.get([aid, xid, registry, DHKE_KEY_NAME]);
    if (!cipher) return null;
    const key = this.owner.rootCrypto().decrypter.decrypt({ cipher, ctor: Matter }) as Matter;
    if (key.code !== MtrDex.X25519_Private) {
      throw new Error("Retained key exchange secret is not an X25519 private key");
    }
    return key.raw;
  }

  /** Keep the private keys one identifier made for a round, one for each registry. */
  keepPrivateKeys(aid: string, xid: string, keys: ReadonlyMap<string, Uint8Array>): void {
    const { aeid, encrypter } = this.owner.rootCrypto();
    const rows = [...keys].map(([registry, raw]): SealedRow => {
      const prim = new Matter({ raw, code: MtrDex.X25519_Private });
      const cipher = encrypter.encrypt({ prim, code: MtrDex.X25519_Cipher_QB64_L0 });
      return { keys: [aid, xid, registry, DHKE_KEY_NAME], cipher };
    });
    this.ks.pinSealed(this.ks.scand, aeid, rows);
  }

  /**
   * Keep the salts one identifier derived in a round, one for each registry, message of the peer and suite, or all those
   * one message of another member brought. All of them stay: only the issuer's update shows which one it used.
   */
  keepCandidates(aid: string, xid: string, candidates: readonly CandidateSalt[]): void {
    const { aeid, encrypter } = this.owner.rootCrypto();
    const rows = candidates.map(({ registry, said, suite, salt }, index): SealedRow => ({
      keys: [aid, xid, registry, said, suite ?? `salt${index}`],
      cipher: encrypter.encrypt({ prim: salt }),
    }));
    this.ks.pinSealed(this.ks.scand, aeid, rows);
  }

  /** The candidate salts of one registry in an open round. Those of one message are together, `S0` before `S1`. */
  candidates({ aid, xid, registry }: RoundScope): StoredCandidate[] {
    const found: StoredCandidate[] = [];
    for (const [keys, cipher] of this.ks.scand.getTopItemIter([aid, xid, registry, ""])) {
      const [, , , said, label] = keys;
      if (said === DHKE_KEY_NAME) continue;
      const suite = SUITE_NAMES.find((name) => name === label) ?? null;
      found.push({ registry, said, suite, label, salt: this.salt(cipher) });
    }
    return found;
  }

  /** Delete the candidate salts one identifier derived from the peer's message `said`; its private keys stay. */
  dropCandidates(aid: string, xid: string, said: string): void {
    const rows = [...this.ks.scand.getTopItemIter([aid, xid, ""])].map(([keys]) => keys);
    for (const keys of rows) if (keys[3] === said) this.ks.scand.rem(keys);
  }

  /** Make a proven salt the root of its scope, for the identifier that proved it. Repeating it changes nothing. */
  keepRoot(scope: RoundScope, { root, suite, state, from }: KeptRoot): void {
    const sid = scopeId(scope.xid, scope.registry), { aeid, encrypter } = this.owner.rootCrypto();
    const held = this.ks.sroot.get([sid]), record = this.db.scope.get([sid]);
    // A root nobody is listed for was left by a crash, and its round is making it again.
    const isInUse = (record?.holders ?? []).length > 0;
    const isOther = held !== null && this.salt(held).qb64 !== root.qb64;
    if (isInUse && isOther) throw new ValidationError("Another root is kept for this key exchange");
    if (held === null || isOther) {
      this.ks.pinSealed(this.ks.sroot, aeid, [{ keys: [sid], cipher: encrypter.encrypt({ prim: root }) }]);
    }
    const holders = [...new Set([...record?.holders ?? [], scope.aid])];
    const isAccepted = state === "root" || record?.state === "root";
    this.db.transaction(() => {
      this.db.scope.pin(
        [sid],
        new ScopeRecord({
          kind: "registry",
          x: scope.xid,
          suite: suite ?? undefined,
          state: isAccepted ? "root" : "staged",
          holders,
        }),
      );
      this.db.rscope.pin([scope.registry, ordinalKey(from)], sid);
    });
    const isKeptAlready = held !== null && !isOther && (record?.holders?.includes(scope.aid) ?? false);
    if (!isKeptAlready) this.owner.facts.send({ kind: "registryRoot", aid: scope.aid });
  }

  /** The update made from a staged root was accepted, so the root stays for good. */
  acceptRoot({ xid, registry }: RoundScope): void {
    const sid = scopeId(xid, registry), record = this.db.scope.get([sid]);
    if (record && record.state !== "root") this.db.scope.pin([sid], new ScopeRecord({ ...record, state: "root" }));
  }

  /** Whether the identifier holds the root of exactly this scope. */
  holds({ aid, xid, registry }: RoundScope): boolean {
    return this.db.scope.get([scopeId(xid, registry)])?.holders?.includes(aid) ?? false;
  }

  /** Delete the private keys and candidate salts one identifier has in a round. */
  dropSecrets(aid: string, xid: string): void {
    // Read first, so a round without any opens no writer.
    const isEmpty = [...this.ks.scand.getTopItemIter([aid, xid, ""])].length === 0;
    if (!isEmpty) this.ks.scand.trim([aid, xid, ""]);
  }

  /** Whether the root of a scope is kept and no update made from it was accepted yet. */
  isStaged({ xid, registry }: RoundScope): boolean {
    return this.db.scope.get([scopeId(xid, registry)])?.state === "staged";
  }

  /** Forget the root of a round that ended before any update was made from it. An accepted one always stays. */
  dropStagedRoot(scope: RoundScope): void {
    const sid = scopeId(scope.xid, scope.registry), record = this.db.scope.get([sid]);
    if (record?.state !== "staged") return;
    this.db.transaction(() => {
      this.db.scope.rem([sid]);
      for (const [keys, value] of [...this.db.rscope.getTopItemIter([scope.registry, ""])]) {
        if (value === sid) this.db.rscope.rem(keys);
      }
    });
    this.ks.sroot.rem([sid]);
  }

  /**
   * Remove what a crash or an ended Grant left behind: secrets of rounds that are over or gone, and roots no scope names.
   * One look when the process starts; while it runs, the secrets of a round leave when it ends.
   *
   * @param openRounds The `(AID, transaction)` pairs of the rounds that go on, joined with a dot.
   */
  dropUnused(openRounds: ReadonlySet<string>): void {
    const rounds = new Set([...this.ks.scand.getTopItemIter()].map(([[aid, xid]]) => `${aid}.${xid}`));
    for (const round of rounds) {
      if (openRounds.has(round)) continue;
      const [aid, xid] = round.split(".");
      this.dropSecrets(aid, xid);
    }
    const sids = [...this.ks.sroot.getTopItemIter()].map(([[sid]]) => sid);
    for (const sid of sids) if (!this.db.scope.get([sid])) this.ks.sroot.rem([sid]);
  }

  /** The root one identifier holds for a registry, from the newest scope that covers it. Null when it holds none. */
  root(aid: string, registry: string): Salter | null {
    const sid = this.scopeOf(aid, registry), cipher = sid ? this.ks.sroot.get([sid]) : null;
    return cipher ? this.salt(cipher) : null;
  }

  /** Whether an identifier holds an agreed root for a registry; reads no ciphertext. */
  has(aid: string, registry: string): boolean {
    return this.scopeOf(aid, registry) !== null;
  }

  /** The registries an identifier holds an agreed root for. */
  registries(aid: string): string[] {
    const covered = new Set([...this.db.rscope.getTopItemIter()].map(([[registry]]) => registry));
    return [...covered].filter((registry) => this.has(aid, registry));
  }

  private scopeOf(aid: string, registry: string): string | null {
    const covering = [...this.db.rscope.getTopItemIter([registry, ""])].map(([, sid]) => sid).reverse();
    return covering.find((sid) => this.db.scope.get([sid])?.holders?.includes(aid)) ?? null;
  }

  private salt(cipher: Cipher): Salter {
    const salt = this.owner.rootCrypto().decrypter.decrypt({ cipher, ctor: Salter }) as Salter;
    if (!(salt instanceof Salter) || salt.code !== MtrDex.Salt_128) {
      throw new Error("Retained key exchange salt is not Salt128");
    }
    return salt;
  }
}

/** Ordinals sort as text only when they have one width. */
function ordinalKey(ordinal: bigint): string {
  return ordinal.toString(16).padStart(32, "0");
}
