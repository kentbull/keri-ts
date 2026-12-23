import {
  Cipher,
  type Decrypter,
  type Encrypter,
  Matter,
  MtrDex,
  NumberPrimitive,
  Prefixer,
  Salter,
  Signer,
  type Tier,
  Verfer,
} from "cesr-ts";
import type { Database } from "npm:@keri-ts/lmdb-js@3.5.10-v1.2";
import { type Operation } from "npm:effection@^3.6.0";
import { DatabaseNotOpenError, DatabaseOperationError, MissingDurableStateError } from "../core/errors.ts";
import { GroupMemberTuple, RawRecord } from "../core/records.ts";
import type { DBer, StoreIdentity } from "./core/dber.ts";
import type { LMDBerOptions } from "./core/lmdber.ts";
import { type StoreFamily, StoreOwner } from "./core/store-owner.ts";
import { Komer } from "./koming.ts";
import { CatCesrIoSetSuber, CesrSuber, CryptSignerSuber, Suber } from "./subing.ts";

/** Options for opening a keeper LMDB environment and its named subdb surface. */
export interface KeeperOptions extends LMDBerOptions {
  compat?: boolean;
}

/**
 * One rotation-slot public-key set plus its replay metadata.
 *
 * KERIpy correspondence:
 * - mirrors the `PubLot` record shape used by keeper state records
 */
export interface PubLotShape {
  /** Ordered fully qualified public keys for one establishment-event key set. */
  pubs: string[];
  /** Rotation index of the establishment event that uses this key set. */
  ridx: number;
  /** Zeroth key index of this set in the full managed key sequence. */
  kidx: number;
  /** ISO8601 datetime when this public-key set was first created. */
  dt: string;
}

/**
 * Concrete keeper record for one establishment-event public-key lot.
 *
 * Responsibility:
 * - normalize one old/current/next key-set snapshot into the durable
 *   `RawRecord` shape used by keeper situation records
 *
 * Defaulting rule:
 * - constructors must tolerate partial replay rows so reopen/hydration paths
 *   can materialize an empty lot before the manager fills real key metadata
 */
export class PubLot extends RawRecord<PubLotShape> implements PubLotShape {
  declare pubs: string[];
  declare ridx: number;
  declare kidx: number;
  declare dt: string;

  constructor(data: Partial<PubLotShape> = {}) {
    super({
      pubs: data.pubs ? [...data.pubs] : [],
      ridx: data.ridx ?? 0,
      kidx: data.kidx ?? 0,
      dt: data.dt ?? "",
    });
  }
}

/**
 * Keeper situation record for one prefix.
 *
 * KERIpy correspondence:
 * - mirrors `PreSit`
 *
 * Captures the old/current/next public-key lots used by the manager for local
 * replay and stateful key progression.
 */
export interface PreSitShape {
  /** Historical previously current lot retained for replay/erase progression. */
  old: PubLotShape;
  /** Current active lot used for present signing state. */
  new: PubLotShape;
  /** Next future lot that becomes current on the next rotation/replay advance. */
  nxt: PubLotShape;
}

/**
 * Concrete keeper situation record for one managed prefix.
 *
 * Responsibility:
 * - keep the old/current/next `PubLot` progression together as one typed
 *   durable value so replay and rotation code can reason about slot ownership
 *   without re-wrapping nested records manually
 */
export class PreSit extends RawRecord<PreSitShape> implements PreSitShape {
  declare old: PubLot;
  declare new: PubLot;
  declare nxt: PubLot;

  constructor(data: Partial<{
    old: PubLot | Partial<PubLotShape>;
    new: PubLot | Partial<PubLotShape>;
    nxt: PubLot | Partial<PubLotShape>;
  }> = {}) {
    super(
      {
        old: new PubLot(data.old ?? {}),
        new: new PubLot(data.new ?? {}),
        nxt: new PubLot(data.nxt ?? {}),
      } satisfies PreSitShape,
    );
  }
}

/**
 * Keeper root-parameter record for one prefix.
 *
 * KERIpy correspondence:
 * - mirrors `PrePrm`
 *
 * Stores the deterministic key-derivation parameters needed to rehydrate local
 * key material for a managed identifier prefix.
 */
export interface PrePrmShape {
  /** Prefix index for this managed key sequence within keeper-global policy. */
  pidx: number;
  /** Creator algorithm used to derive or replay later key lots for this prefix. */
  algo: string;
  /** Per-prefix derivation salt, plaintext or encrypted according to AEID policy. */
  salt: string;
  /** Deterministic path stem used by salty creator families. */
  stem: string;
  /** Stretch tier used when recreating deterministic signer material. */
  tier: Tier | "";
}

/**
 * Concrete keeper root-parameter record for one managed prefix.
 *
 * Responsibility:
 * - persist the deterministic derivation policy that lets `Manager` recreate
 *   signer material for an identifier prefix across reopen cycles
 *
 * Maintainer warning:
 * - `salt` here is policy/state, not a transient constructor input; it may be
 *   plaintext or encrypted depending on keeper AEID policy
 */
export class PrePrm extends RawRecord<PrePrmShape> implements PrePrmShape {
  declare pidx: number;
  declare algo: string;
  declare salt: string;
  declare stem: string;
  declare tier: Tier | "";

  constructor(data: Partial<PrePrmShape> = {}) {
    super(
      {
        pidx: data.pidx ?? 0,
        algo: data.algo ?? "salty",
        salt: data.salt ?? "",
        stem: data.stem ?? "",
        tier: data.tier ?? "",
      } satisfies PrePrmShape,
    );
  }
}

/** Ordered public-key set stored for one `(prefix, ridx)` replay key. */
export interface PubSetShape {
  /** Ordered public keys for the addressed `(prefix, ridx)` replay slot. */
  pubs: string[];
}

/**
 * Concrete replay record for one `(prefix, ridx)` public-key set.
 *
 * Responsibility:
 * - store the exact ordered public keys associated with a replay lookup slot
 *   without carrying the broader `PubLot` metadata used by current-state
 *   progression records
 */
export class PubSet extends RawRecord<PubSetShape> implements PubSetShape {
  declare pubs: string[];

  constructor(data: Partial<PubSetShape> = {}) {
    super(
      {
        pubs: data.pubs ? [...data.pubs] : [],
      } satisfies PubSetShape,
    );
  }
}

/** Convert one stored salt between the current and replacement at-rest policy. */
function reencryptSalt(salt: string, encrypter: Encrypter | null, decrypter: Decrypter | null): string {
  const salter = decrypter
    ? decrypter.decrypt({ qb64: salt, ctor: Salter }) as Salter
    : new Salter({ qb64: salt });
  return encrypter ? encrypter.encrypt({ prim: salter }).qb64 : salter.qb64;
}

/** The name a DH private key has among the secrets of its round. No SAID can be equal to it. */
export const DHKE_KEY_NAME = "key";

/** One encrypted value and where it goes. */
export interface SealedRow {
  keys: string[];
  cipher: Cipher;
}

/**
 * Keystore databaser for root parameters, per-prefix state, and secret-material
 * storage seams.
 *
 * Responsibilities:
 * - own the LMDB environment for keeper data
 * - bind typed wrappers for keeper globals, prefix metadata, and key material
 * - provide the storage substrate consumed by `Manager`
 *
 * Current `keri-ts` differences:
 * - active stores now open through `Suber`/`Komer` wrappers instead of raw
 *   named handles
 * - compatibility mode supports KERIpy `.keri/ks` layout visibility
 */
export class Keeper extends StoreOwner {
  /** Placement of this store kind. */
  static readonly Family: StoreFamily = { tail: "ks", maxTables: 24 };

  /** Keeper-global parameters shared across all managed prefixes. */
  public gbls!: Suber;
  /** Public-key to private-key secret store. */
  public pris!: CryptSignerSuber;
  /** Group signing member tuples for one multisig prefix. */
  public smids!: CatCesrIoSetSuber<GroupMemberTuple>;
  /** Group rotating member tuples for one multisig prefix. */
  public rmids!: CatCesrIoSetSuber<GroupMemberTuple>;
  /** First-public-key to identifier-prefix index. */
  public pres!: CesrSuber<Prefixer>;
  /** Root derivation parameters for one managed identifier prefix. */
  public prms!: Komer<PrePrm>;
  /** Old/current/next key situation for one managed identifier prefix. */
  public sits!: Komer<PreSit>;
  /** Replayable public-key sets keyed by `(prefix, ridx)`. */
  public pubs!: Komer<PubSet>;
  /** Encrypted next private keys used by group-signify keeper flows. */
  public prxs!: CesrSuber<Cipher>;
  /** Encrypted next-key commitments used by group-signify keeper flows. */
  public nxts!: CesrSuber<Cipher>;
  /** Encrypted Salt128 roots scoped by canonical local AID and registry SAID. */
  public rroots!: CesrSuber<Cipher>;
  /** Encrypted Salt128 roots agreed in a DH round, by scope id; `Baser.scope` says who may use each. */
  public sroot!: CesrSuber<Cipher>;
  /**
   * Encrypted secrets of open DH rounds, keyed by `(local AID, transaction, registry, name)`: the DH private key under
   * {@link DHKE_KEY_NAME}, and each candidate salt under the SAID of the message it was derived from.
   */
  public scand!: CesrSuber<Cipher>;

  static readonly MaxNamedDBs = 24;

  /**
   * Bind the KERIpy-style named subdbs; `StoreOwner.reopen` runs this in one transaction.
   *
   * Runtime-active stores today include globals, private/public key material,
   * prefix parameters/situations, and the group-member tuple stores. The rest
   * of the keeper surface remains parity-bound even where higher-level runtime
   * flows have not yet exercised it deeply.
   */
  protected bindTables(): void {
    // Global keeper parameters for all prefixes.
    // `aeid` anchors the encrypter/decrypter used to protect salts and
    // private keys, while `pidx`, `algo`, `salt`, and `tier` capture the
    // default root key-management settings.
    this.gbls = new Suber(this.store, { subkey: "gbls." });

    // Public-key to private-key secret material store.
    // Keys are fully qualified public keys and values are the corresponding
    // fully qualified private keys.
    this.pris = new CryptSignerSuber(this.store, { subkey: "pris." });

    // Group signing member tuples for one multisig prefix.
    // The stored tuple shape mirrors KERIpy's `(Prefixer, Number)` member
    // identifier set used by GroupSignifyHab flows.
    this.smids = new CatCesrIoSetSuber<GroupMemberTuple>(this.store, {
      subkey: "smids.",
      ctor: [Prefixer, NumberPrimitive],
    });

    // Group rotating member tuples for one multisig prefix.
    // The stored tuple shape mirrors KERIpy's `(Prefixer, Number)` member
    // identifier set used by GroupSignifyHab flows.
    this.rmids = new CatCesrIoSetSuber<GroupMemberTuple>(this.store, {
      subkey: "rmids.",
      ctor: [Prefixer, NumberPrimitive],
    });

    // Prefix index keyed by the first public key in a key sequence.
    // Values are the identifier prefix, or the first public key for
    // temporary prefixes, matching the KERIpy keeper index contract.
    this.pres = new CesrSuber<Prefixer>(this.store, {
      subkey: "pres.",
      ctor: Prefixer,
    });

    // Root derivation parameters for one managed identifier prefix.
    this.prms = new Komer<PrePrm>(this.store, {
      subkey: "prms.",
      recordClass: PrePrm,
    });

    // Old/current/next key situation for one managed identifier prefix.
    this.sits = new Komer<PreSit>(this.store, {
      subkey: "sits.",
      recordClass: PreSit,
    });

    // Replayable public-key sets keyed by `(prefix, ridx)`.
    // This enables lookup of the current signing keys after each rotation so
    // establishment events can be replayed in order.
    this.pubs = new Komer<PubSet>(this.store, {
      subkey: "pubs.",
      recordClass: PubSet,
    });

    // Encrypted next private keys used by group-signify keeper flows.
    // KERIpy notes these are not yet broadly exercised outside that path.
    this.prxs = new CesrSuber<Cipher>(this.store, {
      subkey: "prxs.",
      ctor: Cipher,
    });

    // Encrypted next-key commitments used by group-signify keeper flows.
    // KERIpy notes these are not yet broadly exercised outside that path.
    this.nxts = new CesrSuber<Cipher>(this.store, {
      subkey: "nxts.",
      ctor: Cipher,
    });
    this.rroots = new CesrSuber<Cipher>(this.store, { subkey: "rroots.", ctor: Cipher });
    this.sroot = new CesrSuber<Cipher>(this.store, { subkey: "sroot.", ctor: Cipher });
    this.scand = new CesrSuber<Cipher>(this.store, { subkey: "scand.", ctor: Cipher });
  }

  /** Close the underlying keeper LMDB environment. */
  override *close(clear = false): Operation<boolean> {
    return yield* this.store.close(clear);
  }

  /**
   * Fail closed when keeper tables hold rows but `gbls.aeid` is absent.
   *
   * `Manager` pins `pidx`, `algo`, `salt` and `tier` first and `setup()` writes `aeid` last, so a completed first
   * initialization always has `aeid` before any other keeper table gets rows. Rows without `aeid` therefore mean
   * durable state was lost, and re-initializing over the gap would pin defaults beside surviving rows and fail later
   * with misleading errors. A store with no rows, or only some `gbls.` pins (a crash during first initialization),
   * passes. `Manager` calls this first, also for readonly opens.
   *
   * This diverges from KERIpy, whose LMDB commits are ordered so a lost `aeid` with surviving rows is not an expected
   * state. A browser store reloads from an engine's on-disk IndexedDB, where a partial load must stop the open.
   */
  assertInitialized(): void {
    if (this.getGbls("aeid") !== null) return;
    const tables = [
      this.pris,
      this.prms,
      this.sits,
      this.pubs,
      this.pres,
      this.prxs,
      this.nxts,
      this.rroots,
      this.sroot,
      this.scand,
      this.smids,
      this.rmids,
    ];
    if (tables.some((table) => table.cnt() > 0)) {
      throw new MissingDurableStateError("Keeper tables hold rows but gbls. has no aeid; repair or replace the store");
    }
  }

  /**
   * Read one keeper-global string value from `gbls.`.
   *
   * Manager-owned keys currently include `aeid`, `pidx`, `algo`, `salt`, and
   * `tier`.
   */
  getGbls(key: string): string | null {
    return this.gbls.get(key);
  }

  /** Upsert one keeper-global string value in `gbls.` under the same manager-owned key contract. */
  pinGbls(key: string, value: string): boolean {
    return this.gbls.pin(key, value);
  }

  /**
   * Commit one authenticated AEID change and every affected secret together.
   * Manager validates the replacement credentials; this owner rechecks the old
   * AEID under the native writer, migrates root/prefix salts, signer seeds and registry roots,
   * and refuses false writes. A caller's outer writer cannot establish commit
   * completion, so this operation must own its transaction. No live Manager
   * crypto state is published here.
   */
  changeEncryption({ currentAeid, aeid, encrypter, decrypter }: {
    currentAeid: string;
    aeid: string;
    encrypter: Encrypter | null;
    decrypter: Decrypter | null;
  }): void {
    if (this.readonly) throw new DatabaseOperationError("Cannot change encryption in a read-only keeper");
    if (!this.store.opened) throw new DatabaseNotOpenError("Keeper environment is not open");
    if (this.store.inWriteTransaction) {
      throw new DatabaseOperationError("Keeper encryption change must own its write transaction");
    }
    // Already under the requested AEID: nothing to migrate, so no writer.
    if (currentAeid === aeid && this.getGbls("aeid") === aeid) return;
    this.store.transaction(() => {
      const storedAeid = this.getGbls("aeid");
      if ((storedAeid ?? "") !== currentAeid) {
        throw new DatabaseOperationError("Keeper AEID changed before encryption migration; reopen the manager");
      }
      if (storedAeid === aeid) return;

      this.reencryptRoots(this.rroots, encrypter, decrypter);
      this.reencryptRoots(this.sroot, encrypter, decrypter);
      this.reencryptRoundSecrets(encrypter, decrypter);
      const root = this.getGbls("salt");
      if (root !== null) {
        const value = reencryptSalt(root, encrypter, decrypter);
        if (!this.pinGbls("salt", value)) throw new DatabaseOperationError("Keeper root salt write failed");
      }
      for (const [keys, data] of this.prms.getTopItemIter()) {
        if (!data.salt) continue;
        data.salt = reencryptSalt(data.salt, encrypter, decrypter);
        if (!this.prms.pin(keys, data)) throw new DatabaseOperationError("Keeper prefix salt write failed");
      }
      for (const [keys, signer] of this.pris.getTopItemIter("", decrypter ?? undefined)) {
        if (!this.pris.pin(keys, signer, encrypter ?? undefined)) {
          throw new DatabaseOperationError("Keeper signer seed write failed");
        }
      }
      if (!this.pinGbls("aeid", aeid)) throw new DatabaseOperationError("Keeper AEID write failed");
    });
  }

  /** Encrypt every Salt128 of one root table to a new AEID, inside the caller's transaction. */
  private reencryptRoots(
    table: CesrSuber<Cipher>,
    encrypter: Encrypter | null,
    decrypter: Decrypter | null,
  ): void {
    const roots = [...table.getTopItemIter()];
    if (roots.length && !encrypter) {
      throw new DatabaseOperationError("Cannot disable encryption while registry roots are retained");
    }
    for (const [keys, cipher] of roots) {
      const root = decrypter?.decrypt({ cipher, ctor: Salter }) as Salter | undefined;
      if (!root || root.code !== MtrDex.Salt_128) throw new DatabaseOperationError("Invalid registry root");
      if (!table.pin(keys, encrypter!.encrypt({ prim: root }))) {
        throw new DatabaseOperationError("Keeper registry root write failed");
      }
    }
  }

  /** Encrypt the keys and candidate salts of the open DH rounds to a new AEID, inside the caller's transaction. */
  private reencryptRoundSecrets(encrypter: Encrypter | null, decrypter: Decrypter | null): void {
    const secrets = [...this.scand.getTopItemIter()];
    if (secrets.length && !encrypter) {
      throw new DatabaseOperationError("Cannot disable encryption while a key exchange is open");
    }
    for (const [keys, cipher] of secrets) {
      const secret = decrypter?.decrypt({ cipher, ctor: Matter }) as Matter | undefined;
      if (!secret) throw new DatabaseOperationError("Invalid key exchange secret");
      if (!this.scand.pin(keys, encrypter!.encrypt({ prim: secret, code: cipher.code }))) {
        throw new DatabaseOperationError("Keeper key exchange secret write failed");
      }
    }
  }

  /**
   * Write secrets of one DH round together under the authenticated policy, owning the commit.
   *
   * @param table {@link sroot} or {@link scand}.
   * @param currentAeid The AEID the rows were encrypted to; another one in the store refuses the write.
   */
  pinSealed(table: CesrSuber<Cipher>, currentAeid: string, rows: readonly SealedRow[]): void {
    if (this.readonly) throw new DatabaseOperationError("Cannot retain key exchange secrets in a read-only keeper");
    if (!this.store.opened) throw new DatabaseNotOpenError("Keeper environment is not open");
    if (this.store.inWriteTransaction) {
      throw new DatabaseOperationError("Key exchange secrets must own their write transaction");
    }
    this.store.transaction(() => {
      if (this.getGbls("aeid") !== currentAeid) {
        throw new DatabaseOperationError("Keeper AEID changed before the secrets were retained; reopen the manager");
      }
      for (const { keys, cipher } of rows) {
        if (!table.pin(keys, cipher)) throw new DatabaseOperationError("Keeper key exchange secret write failed");
      }
    });
  }

  /**
   * Retain a root under the authenticated policy, owning its commit. Immutable unless `overwrite`, which the
   * caller sets only for a root it has established was never used; the old root then stays until this write.
   */
  retainRegistryRoot(
    keys: string[],
    root: Salter,
    currentAeid: string,
    encrypter: Encrypter,
    decrypter: Decrypter,
    overwrite = false,
  ): boolean {
    if (this.readonly) throw new DatabaseOperationError("Cannot retain registry roots in a read-only keeper");
    if (!this.store.opened) throw new DatabaseNotOpenError("Keeper environment is not open");
    if (this.store.inWriteTransaction) {
      throw new DatabaseOperationError("Registry root retention must own its write transaction");
    }
    return this.store.transaction(() => {
      if (this.getGbls("aeid") !== currentAeid) {
        throw new DatabaseOperationError("Keeper AEID changed before registry root retention; reopen the manager");
      }
      const old = this.rroots.get(keys);
      if (old && overwrite) {
        if (!this.rroots.pin(keys, encrypter.encrypt({ prim: root }))) {
          throw new DatabaseOperationError("Keeper registry root write failed");
        }
        return true;
      }
      if (old) {
        const retained = decrypter.decrypt({ cipher: old, ctor: Salter }) as Salter;
        if (retained.qb64 !== root.qb64) {
          throw new Error("A different root is already retained for this AID and registry");
        }
        return false;
      }
      if (!this.rroots.put(keys, encrypter.encrypt({ prim: root }))) {
        throw new DatabaseOperationError("Keeper registry root write failed");
      }
      return true;
    });
  }

  /** Insert the first public-key to prefix mapping in `pres.` if absent. */
  putPres(pre: string, val: string): boolean {
    return this.pres.put(pre, new Prefixer({ qb64: val }));
  }

  /** Upsert the first public-key to prefix mapping in `pres.`. */
  pinPres(pre: string, val: string): boolean {
    return this.pres.pin(pre, new Prefixer({ qb64: val }));
  }

  /** Read the stored prefixer projection from `pres.` as qb64 text. */
  getPres(pre: string): string | null {
    return this.pres.get(pre)?.qb64 ?? null;
  }

  /**
   * Insert a signer seed in `pris.` keyed by its public key if absent.
   *
   * Gate D behavior:
   * - plaintext when no encrypter is provided
   * - sealed-box ciphertext when an encrypter is provided
   */
  putPris(pub: string, secret: string, encrypter?: Encrypter): boolean {
    return this.pris.put(
      pub,
      new Signer({
        qb64: secret,
        transferable: new Verfer({ qb64: pub }).transferable,
      }),
      encrypter,
    );
  }

  /** Upsert a signer seed in `pris.` under the same plaintext/cipher rules as `putPris()`. */
  pinPris(pub: string, secret: string, encrypter?: Encrypter): boolean {
    return this.pris.pin(
      pub,
      new Signer({
        qb64: secret,
        transferable: new Verfer({ qb64: pub }).transferable,
      }),
      encrypter,
    );
  }

  /**
   * Read a signer seed from `pris.` as qb64 text.
   *
   * Caller contract:
   * - without a decrypter, this only succeeds for plaintext stores
   * - with a decrypter, encrypted Gate D stores are rehydrated transparently
   */
  getPris(pub: string, decrypter?: Decrypter): string | null {
    return this.pris.get(pub, decrypter)?.qb64 ?? null;
  }

  /** Insert one prefix-parameter record in `prms.` if absent. */
  putPrms(pre: string, val: PrePrmShape | PrePrm): boolean {
    return this.prms.put(pre, val);
  }

  /** Upsert one prefix-parameter record in `prms.`. */
  pinPrms(pre: string, val: PrePrmShape | PrePrm): boolean {
    return this.prms.pin(pre, val);
  }

  /** Read one prefix-parameter record from `prms.`. */
  getPrms(pre: string): PrePrm | null {
    return this.prms.get(pre);
  }

  /** Insert one prefix-situation record in `sits.` if absent. */
  putSits(pre: string, val: PreSitShape | PreSit): boolean {
    return this.sits.put(pre, val);
  }

  /** Upsert one prefix-situation record in `sits.`. */
  pinSits(pre: string, val: PreSitShape | PreSit): boolean {
    return this.sits.pin(pre, val);
  }

  /** Read one prefix-situation record from `sits.`. */
  getSits(pre: string): PreSit | null {
    return this.sits.get(pre);
  }

  /** Insert one replayable public-key set in `pubs.` if absent. */
  putPubs(key: string, val: PubSetShape | PubSet): boolean {
    return this.pubs.put(key, val);
  }

  /** Upsert one replayable public-key set in `pubs.`. */
  pinPubs(key: string, val: PubSetShape | PubSet): boolean {
    return this.pubs.pin(key, val);
  }

  /** Read one replayable public-key set from `pubs.`. */
  getPubs(key: string): PubSet | null {
    return this.pubs.get(key);
  }

  /**
   * Insert group-signing member tuples in `smids.` if absent.
   *
   * Each tuple is the narrow KERIpy shape `[Prefixer, NumberPrimitive]`, not a
   * widened `Matter` family placeholder.
   */
  putSmids(pre: string, vals: GroupMemberTuple[]): boolean {
    return this.smids.put(pre, vals);
  }

  /** Upsert group-signing member tuples in `smids.`. */
  pinSmids(pre: string, vals: GroupMemberTuple[]): boolean {
    return this.smids.pin(pre, vals);
  }

  /** Read group-signing member tuples from `smids.`. */
  getSmids(pre: string): GroupMemberTuple[] {
    return this.smids.get(pre);
  }

  /** Insert group-rotating member tuples in `rmids.` if absent. */
  putRmids(pre: string, vals: GroupMemberTuple[]): boolean {
    return this.rmids.put(pre, vals);
  }

  /** Upsert group-rotating member tuples in `rmids.`. */
  pinRmids(pre: string, vals: GroupMemberTuple[]): boolean {
    return this.rmids.pin(pre, vals);
  }

  /** Read group-rotating member tuples from `rmids.`. */
  getRmids(pre: string): GroupMemberTuple[] {
    return this.rmids.get(pre);
  }
}
