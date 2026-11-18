/** Public ACDC registry database layout and joined LMDB lifecycle. */
import { b, Diger, NumberPrimitive, Saider, SerderACDC } from "cesr-ts";
import { DerivedUpdateRecord } from "../core/records.ts";
import type { LMDBerOptions } from "../db/core/lmdber.ts";
import { type StoreFamily, StoreOwner } from "../db/core/store-owner.ts";
import { Komer } from "../db/koming.ts";
import { B64OnIoSetSuber, BytesSuber, CatCesrSuber, CesrOnSuber, CesrSuber, SerderSuber } from "../db/subing.ts";

/** Registry paths retain the existing .tufa default and explicit .keri compatibility mode. */
export interface RegBaserOptions extends LMDBerOptions {
  compat?: boolean;
}

/**
 * Own one environment for public registry TEL bodies, accepted ordinals and heads.
 * Mirrors frozen KERIpy RegBaser's typed tables; opening neither verifies
 * evidence nor migrates rows. Every current store has anchor and escrow tables.
 * Construction stays closed; callers own reopen and joined close.
 */
export class RegBaser extends StoreOwner {
  /** Placement of this store kind. */
  static readonly Family: StoreFamily = { tail: "acdc/reg" };

  /** Event-SAID -> parsed rip/bup body; body presence alone is not acceptance. */
  evts!: SerderSuber<SerderACDC>;
  /** Registry-SAID + ordinal -> accepted event SAID; this is the acceptance marker. */
  tels!: CesrOnSuber<Saider>;
  /** Registry-SAID -> current accepted head SAID; physical heds. is rebuildable from tels. */
  heads!: CesrSuber<Saider>;
  /** Event-SAID -> one deliberately published counted BSQ/BSS opening; never private custody. */
  openings!: BytesSuber;

  /**
   * keri-ts only. ACDC SAID -> v2 ACDC body disclosed by the accepted public head of its `rd` registry.
   * Body presence is evidence, not current state: readers re-vet the registry before relying on it.
   */
  creds!: SerderSuber<SerderACDC>;

  /** keri-ts only. BUP SAID -> public blind-derivation coordinates; never a salt or opening. */
  dvus!: Komer<DerivedUpdateRecord>;

  /** Event-SAID -> earliest verified KEL source couple, in the current store. */
  ancs!: CatCesrSuber<[NumberPrimitive, Diger]>;
  /** Insertion-ordered missing-anchor event-SAID tuples by registry and ordinal. */
  maes!: B64OnIoSetSuber<[string]>;
  /** Insertion-ordered out-of-order event-SAID tuples by registry and ordinal. */
  ooes!: B64OnIoSetSuber<[string]>;

  /** Rebind the same environment's typed tables; `StoreOwner.reopen` runs this in one transaction. */
  protected bindTables(): void {
    this.evts = new SerderSuber(this.store, { subkey: "evts.", ctor: SerderACDC });
    this.tels = new CesrOnSuber(this.store, { subkey: "tels.", ctor: Saider });
    this.heads = new CesrSuber(this.store, { subkey: "heds.", ctor: Saider });
    this.openings = new BytesSuber(this.store, { subkey: "openings." });
    this.creds = new SerderSuber(this.store, { subkey: "creds.", ctor: SerderACDC });
    this.dvus = new Komer(this.store, { subkey: "dvus.", recordClass: DerivedUpdateRecord });
    this.ancs = new CatCesrSuber(this.store, { subkey: "ancs.", ctor: [NumberPrimitive, Diger] });
    this.maes = new B64OnIoSetSuber(this.store, { subkey: "maes." });
    this.ooes = new B64OnIoSetSuber(this.store, { subkey: "ooes." });
  }
}
