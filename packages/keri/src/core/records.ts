import { encode as encodeMsgpack } from "@msgpack/msgpack";
import {
  BlindState as BlindStateValue,
  BoundState as BoundStateValue,
  type Cigar,
  type Diger,
  encodeKeriCbor,
  FirstSeen as FirstSeenValue,
  type Labeler,
  type Noncer,
  type NumberPrimitive,
  type Prefixer,
  SealEvent as SealEventValue,
  SealKind as SealKindValue,
  SealSource as SealSourceValue,
  type Siger,
  type Texter,
  type ThresholdSith,
  TypeMedia as TypeMediaValue,
  type Verfer,
} from "cesr-ts";
import type { MbxTopicCursor } from "./mailbox/mailbox-topics.ts";

const textEncoder = new TextEncoder();

function toUint8Array(bytes: Uint8Array): Uint8Array {
  return bytes instanceof Uint8Array
      && Object.getPrototypeOf(bytes) === Uint8Array.prototype
    ? bytes
    : new Uint8Array(bytes);
}

function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object"
    && value !== null
    && Object.getPrototypeOf(value) === Object.prototype;
}

function normalizeRecordValue(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  if (value instanceof RawRecord) {
    return value.asDict();
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeRecordValue(item));
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .map(([key, item]) => [key, normalizeRecordValue(item)] as const)
        .filter(([, item]) => item !== undefined),
    );
  }
  return value;
}

function cloneAssignedValue(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  if (value instanceof RawRecord) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneAssignedValue(item));
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .map(([key, item]) => [key, cloneAssignedValue(item)] as const)
        .filter(([, item]) => item !== undefined),
    );
  }
  return value;
}

function assignDefined<T extends object>(
  target: T,
  data?: object | null,
): void {
  if (!data) {
    return;
  }
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) {
      continue;
    }
    Reflect.set(target, key, cloneAssignedValue(value));
  }
}

/**
 * Shared persisted-record helper base.
 *
 * KERIpy correspondence:
 * - mirrors `RawRecord` from `keri.recording`
 *
 * `keri-ts` difference:
 * - keeps current stored-shape stability by preserving omitted fields rather
 *   than eagerly materializing every KERIpy dataclass default into JSON
 */
export abstract class RawRecord<
  TShape extends object | undefined = Record<string, unknown>,
> {
  constructor(data?: TShape | null) {
    assignDefined(this, data);
  }

  /**
   * Hydrate one record instance from a plain stored object.
   *
   * Subclasses that carry nested record members should override this to
   * rehydrate those nested values explicitly.
   */
  static fromDict<TThis extends RawRecordClass<RawRecord<any>>>(
    this: TThis,
    data?: unknown,
  ): InstanceType<TThis> {
    if (data instanceof this) {
      return data as InstanceType<TThis>;
    }
    return new this(data) as InstanceType<TThis>;
  }

  /** KERIpy-style underscore alias retained for parity-oriented call sites. */
  static _fromdict<TThis extends RawRecordClass<RawRecord<any>>>(
    this: TThis,
    data?: unknown,
  ): InstanceType<TThis> {
    return this.fromDict(data) as InstanceType<TThis>;
  }

  /** Iterate plain-record keys, matching KERIpy `__iter__` substance. */
  *[Symbol.iterator](): IterableIterator<string> {
    yield* Object.keys(this.asDict());
  }

  /** Return the plain stored-object projection for this record. */
  asDict(): Record<string, unknown> {
    return normalizeRecordValue(
      Object.fromEntries(Object.entries(this)),
    ) as Record<string, unknown>;
  }

  /** KERIpy-style underscore alias retained for parity-oriented call sites. */
  _asdict(): Record<string, unknown> {
    return this.asDict();
  }

  /** Return UTF-8 JSON bytes for this record. */
  asJSON(): Uint8Array {
    return textEncoder.encode(JSON.stringify(this.asDict()));
  }

  /** KERIpy-style underscore alias retained for parity-oriented call sites. */
  _asjson(): Uint8Array {
    return this.asJSON();
  }

  /** Return KERI-compatible CBOR bytes for this record. */
  asCBOR(): Uint8Array {
    return encodeKeriCbor(this.asDict());
  }

  /** KERIpy-style underscore alias retained for parity-oriented call sites. */
  _ascbor(): Uint8Array {
    return this.asCBOR();
  }

  /** Return MessagePack bytes for this record. */
  asMGPK(): Uint8Array {
    return toUint8Array(encodeMsgpack(this.asDict()));
  }

  /** KERIpy-style underscore alias retained for parity-oriented call sites. */
  _asmgpk(): Uint8Array {
    return this.asMGPK();
  }
}

/** Stored plain-object shape carried by one `RawRecord` subclass. */
export type RecordShapeOf<TRecord extends RawRecord<any>> = TRecord extends RawRecord<infer TShape> ? TShape : never;

/** Accepted write value for one `RawRecord` family. */
export type RecordInputOf<TRecord extends RawRecord<any>> =
  | TRecord
  | RecordShapeOf<TRecord>;

/** Runtime record-class contract consumed by `Komer` and related mappers. */
export interface RawRecordClass<TRecord extends RawRecord<any>> {
  new(...args: any[]): TRecord;
  fromDict<TThis extends RawRecordClass<TRecord>>(
    this: TThis,
    data?: unknown,
  ): InstanceType<TThis>;
}

export interface StateEERecordShape {
  s?: string;
  d?: string;
  br?: string[];
  ba?: string[];
}

/**
 * Latest establishment-event projection embedded inside a key-state record.
 *
 * KERIpy correspondence:
 * - mirrors `StateEERecord` from `keri.recording`
 *
 * This sub-record captures the latest establishment event referenced by the
 * current key state, including witness/backer cuts and adds.
 */
export class StateEERecord extends RawRecord<StateEERecordShape> implements StateEERecordShape {
  declare s?: string;
  declare d?: string;
  declare br?: string[];
  declare ba?: string[];

  constructor(data: StateEERecordShape = {}) {
    super();
    assignDefined(this, {
      ...data,
      br: data.br ? [...data.br] : data.br,
      ba: data.ba ? [...data.ba] : data.ba,
    });
  }
}

export interface KeyStateRecordShape {
  vn?: number[];
  i?: string;
  s?: string;
  p?: string;
  d?: string;
  f?: string;
  dt?: string;
  et?: string;
  kt?: ThresholdSith;
  k?: string[];
  nt?: ThresholdSith;
  n?: string[];
  bt?: string;
  b?: string[];
  c?: string[];
  ee?: StateEERecordShape;
  di?: string;
}

/**
 * Current key-state record for one identifier prefix.
 *
 * KERIpy correspondence:
 * - mirrors `KeyStateRecord` from `keri.recording`
 *
 * Stored in `Baser.states` / `stts.` and used as the durable source of truth
 * for accepted current key state. Live `Kever` instances are reloaded from
 * this record rather than treating in-memory habitat wrappers as authoritative.
 */
export class KeyStateRecord extends RawRecord<KeyStateRecordShape> implements KeyStateRecordShape {
  declare vn?: number[];
  declare i?: string;
  declare s?: string;
  declare p?: string;
  declare d?: string;
  declare f?: string;
  declare dt?: string;
  declare et?: string;
  declare kt?: ThresholdSith;
  declare k?: string[];
  declare nt?: ThresholdSith;
  declare n?: string[];
  declare bt?: string;
  declare b?: string[];
  declare c?: string[];
  declare ee?: StateEERecord;
  declare di?: string;

  constructor(data: KeyStateRecordShape = {}) {
    super();
    assignDefined(this, {
      ...data,
      vn: data.vn ? [...data.vn] : data.vn,
      k: data.k ? [...data.k] : data.k,
      n: data.n ? [...data.n] : data.n,
      b: data.b ? [...data.b] : data.b,
      c: data.c ? [...data.c] : data.c,
      ee: data.ee ? StateEERecord.fromDict(data.ee) : data.ee,
    });
  }
}

export interface RegistryRecordShape {
  registryKey: string;
  prefix: string;
}

/** Registry metadata keyed by registry name. */
export class RegistryRecord extends RawRecord<RegistryRecordShape> implements RegistryRecordShape {
  declare registryKey: string;
  declare prefix: string;
}

export interface RegStateRecordShape {
  vn?: number[];
  i?: string;
  s?: string;
  d?: string;
  ii?: string;
  dt?: string;
  et?: string;
  bt?: string;
  b?: string[];
  c?: string[];
}

/** Current registry transaction-state record. */
export class RegStateRecord extends RawRecord<RegStateRecordShape> implements RegStateRecordShape {
  declare vn?: number[];
  declare i?: string;
  declare s?: string;
  declare d?: string;
  declare ii?: string;
  declare dt?: string;
  declare et?: string;
  declare bt?: string;
  declare b?: string[];
  declare c?: string[];

  constructor(data: RegStateRecordShape = {}) {
    super();
    assignDefined(this, {
      ...data,
      vn: data.vn ? [...data.vn] : data.vn,
      b: data.b ? [...data.b] : data.b,
      c: data.c ? [...data.c] : data.c,
    });
  }
}

/** Credential TSN KEL anchor: integer sequence and digest, unlike registry seals' hex sequence. */
export interface CredentialKelAnchor {
  s: number;
  d: string;
}

/** Raw registry seal fields reuse the existing CESR SAD contract. */
export type RegistrySealFields = ReturnType<typeof SealEventValue.toSad>;

/** Raw state may carry an empty/partial registry seal: KERIpy lookup uses i/d and preserves absent s.
 * TSN intake separately requires an empty or complete seal before semantic acceptance.
 */
export interface VcStateRecordShape {
  vn?: number[];
  i?: string;
  s?: string;
  d?: string;
  ri?: string;
  ra?: Partial<RegistrySealFields>;
  a?: CredentialKelAnchor;
  dt?: string;
  et?: string;
}

/** Current credential transaction-state record. */
export class VcStateRecord extends RawRecord<VcStateRecordShape> implements VcStateRecordShape {
  declare vn?: number[];
  declare i?: string;
  declare s?: string;
  declare d?: string;
  declare ri?: string;
  declare ra?: Partial<RegistrySealFields>;
  declare a?: CredentialKelAnchor;
  declare dt?: string;
  declare et?: string;

  constructor(data: VcStateRecordShape = {}) {
    super();
    assignDefined(this, {
      ...data,
      vn: data.vn ? [...data.vn] : data.vn,
      ra: data.ra ? { ...data.ra } : data.ra,
      a: data.a ? { ...data.a } : data.a,
    });
  }
}

export interface EventSourceRecordShape {
  local?: boolean;
}

/**
 * Tracks whether a stored event originated from a local/protected source.
 *
 * KERIpy correspondence:
 * - mirrors `EventSourceRecord` from `keri.recording`
 *
 * Used in `Baser.esrs` to distinguish locally protected events from remote
 * events that may still require stronger validation/authentication treatment.
 */
export class EventSourceRecord extends RawRecord<EventSourceRecordShape> implements EventSourceRecordShape {
  declare local?: boolean;
}

export interface HabitatRecordShape {
  hid: string;
  name?: string;
  domain?: string;
  mid?: string;
  smids?: string[];
  rmids?: string[];
  sid?: string;
  watchers?: string[];
}

/**
 * Habitat application metadata keyed by habitat identifier prefix.
 *
 * KERIpy correspondence:
 * - mirrors `HabitatRecord` from `keri.recording`
 *
 * This record is intentionally metadata-only. Durable event/key state belongs
 * in `states.`/`kels.`/`fels.` and signatures belong in separate DB families.
 */
export class HabitatRecord extends RawRecord<HabitatRecordShape> implements HabitatRecordShape {
  declare hid: string;
  declare name?: string;
  declare domain?: string;
  declare mid?: string;
  declare smids?: string[];
  declare rmids?: string[];
  declare sid?: string;
  declare watchers?: string[];

  constructor(data?: HabitatRecordShape) {
    super();
    assignDefined(this, {
      ...data,
      smids: data?.smids ? [...data.smids] : data?.smids,
      rmids: data?.rmids ? [...data.rmids] : data?.rmids,
      watchers: data?.watchers ? [...data.watchers] : data?.watchers,
    });
  }
}

/** Durable mailbox topic cursor state stored in `Baser.tops`. */
export interface TopicsRecordShape {
  topics: MbxTopicCursor;
}

/**
 * Witness-mailbox topic cursor record.
 *
 * KERIpy correspondence:
 * - mirrors `TopicsRecord` from `keri.recording`
 *
 * Used in `Baser.tops` to track last-seen per-topic indices for witness mailbox
 * retrieval flows.
 */
export class TopicsRecord extends RawRecord<TopicsRecordShape> implements TopicsRecordShape {
  declare topics: MbxTopicCursor;
}

export interface OobiQueryRecordShape {
  cid?: string | null;
  role?: string | null;
  eids?: string[];
  scheme?: string | null;
}

/**
 * Constraint record for responding to OOBI endpoint queries.
 *
 * KERIpy correspondence:
 * - mirrors `OobiQueryRecord` from `keri.recording`
 *
 * Current `keri-ts` difference:
 * - the record contract is ported, but `Baser` does not yet bind an `oobiq`
 *   store because current KERIpy does not actively wire that family either
 */
export class OobiQueryRecord extends RawRecord<OobiQueryRecordShape> implements OobiQueryRecordShape {
  declare cid?: string | null;
  declare role?: string | null;
  declare eids?: string[];
  declare scheme?: string | null;

  constructor(data: OobiQueryRecordShape = {}) {
    super();
    assignDefined(this, {
      ...data,
      eids: data.eids ? [...data.eids] : data.eids,
    });
  }
}

export interface OobiRecordShape {
  oobialias?: string | null;
  said?: string | null;
  cid?: string | null;
  eid?: string | null;
  role?: string | null;
  date?: string | null;
  state?: string | null;
  urls?: string[] | null;
}

/**
 * Minimal OOBI tracking record.
 *
 * KERIpy correspondence:
 * - mirrors `OobiRecord` from `keri.recording`
 *
 * Shared by the active, escrowed, resolved, MFA, and related OOBI stores.
 */
export class OobiRecord extends RawRecord<OobiRecordShape> implements OobiRecordShape {
  declare oobialias?: string | null;
  declare said?: string | null;
  declare cid?: string | null;
  declare eid?: string | null;
  declare role?: string | null;
  declare date?: string | null;
  declare state?: string | null;
  declare urls?: string[] | null;

  constructor(data: OobiRecordShape = {}) {
    super();
    assignDefined(this, {
      ...data,
      urls: data.urls ? [...data.urls] : data.urls,
    });
  }
}

export interface EndpointRecordShape {
  allowed?: boolean | null;
  enabled?: boolean | null;
  name?: string;
}

/**
 * Endpoint authorization/enablement record.
 *
 * KERIpy correspondence:
 * - mirrors `EndpointRecord` from `keri.recording`
 *
 * Stored in `Baser.ends` for `(cid, role, eid)` paths and populated from
 * reply/expose message processing when those higher-layer flows are ported.
 */
export class EndpointRecord extends RawRecord<EndpointRecordShape> implements EndpointRecordShape {
  declare allowed?: boolean | null;
  declare enabled?: boolean | null;
  declare name?: string;
}

export interface EndAuthRecordShape {
  cid?: string;
  roles?: string[];
}

/**
 * Embedded endpoint-authorization cross-reference record.
 *
 * KERIpy correspondence:
 * - mirrors `EndAuthRecord` from `keri.recording`
 */
export class EndAuthRecord extends RawRecord<EndAuthRecordShape> implements EndAuthRecordShape {
  declare cid?: string;
  declare roles?: string[];

  constructor(data: EndAuthRecordShape = {}) {
    super();
    assignDefined(this, {
      ...data,
      roles: data.roles ? [...data.roles] : data.roles,
    });
  }
}

export interface LocationRecordShape {
  url: string;
}

/**
 * Service-endpoint location record keyed by `(eid, scheme)`.
 *
 * KERIpy correspondence:
 * - mirrors `LocationRecord` from `keri.recording`
 */
export class LocationRecord extends RawRecord<LocationRecordShape> implements LocationRecordShape {
  declare url: string;
}

export interface ObservedRecordShape {
  enabled?: boolean | null;
  name?: string;
  datetime?: string | null;
}

/**
 * Watcher-observed identifier record.
 *
 * KERIpy correspondence:
 * - mirrors `ObservedRecord` from `keri.recording`
 *
 * Stored in `Baser.obvs` for `(cid, aid, oid)` paths.
 */
export class ObservedRecord extends RawRecord<ObservedRecordShape> implements ObservedRecordShape {
  declare enabled?: boolean | null;
  declare name?: string;
  declare datetime?: string | null;
}

export interface CacheTypeRecordShape {
  d?: number;
  sl?: number;
  ll?: number;
  xl?: number;
  psl?: number;
  pll?: number;
  pxl?: number;
}

/**
 * KRAM cache policy parameters for one cache-type expression.
 *
 * KERIpy correspondence:
 * - mirrors `CacheTypeRecord` from `keri.recording`
 */
export class CacheTypeRecord extends RawRecord<CacheTypeRecordShape> implements CacheTypeRecordShape {
  declare d?: number;
  declare sl?: number;
  declare ll?: number;
  declare xl?: number;
  declare psl?: number;
  declare pll?: number;
  declare pxl?: number;
}

export interface MsgCacheRecordShape {
  mdt?: string;
  d?: number;
  ml?: number;
  pml?: number;
  xl?: number;
  pxl?: number;
}

/**
 * KRAM message-cache entry keyed by `(AID, MID)`.
 *
 * KERIpy correspondence:
 * - mirrors `MsgCacheRecord` from `keri.recording`
 */
export class MsgCacheRecord extends RawRecord<MsgCacheRecordShape> implements MsgCacheRecordShape {
  declare mdt?: string;
  declare d?: number;
  declare ml?: number;
  declare pml?: number;
  declare xl?: number;
  declare pxl?: number;
}

export interface TxnMsgCacheRecordShape {
  mdt?: string;
  xdt?: string;
  rdt?: string;
  d?: number;
  ml?: number;
  pml?: number;
  xl?: number;
  pxl?: number;
}

/**
 * KRAM transactioned message-cache entry keyed by `(AID, XID, MID)`.
 *
 * KERIpy correspondence:
 * - mirrors `TxnMsgCacheRecord` from `keri.recording`
 */
export class TxnMsgCacheRecord extends RawRecord<TxnMsgCacheRecordShape> implements TxnMsgCacheRecordShape {
  declare mdt?: string;
  declare xdt?: string;
  declare rdt?: string;
  declare d?: number;
  declare ml?: number;
  declare pml?: number;
  declare xl?: number;
  declare pxl?: number;
}

/** Which party of a DH round the local identifier is. */
export type DhkeRole = "issuer" | "issuee";
/**
 * Where a DH round is.
 *
 * - `sign`: a member of a local group consented to a Grant of its group that has not its members' threshold yet
 * - `declare`: its Grant is parked and waits for consent
 * - `agree`: the local identifier consented and keys are exchanged
 * - `commit`: the issuer has the reply; its registry update is to be staged and anchored
 * - `confirm`: the issuee replied and waits for the update that proves the salt, or the issuer staged its update, which
 *   is then anchored, and waits for the Admit
 */
export type DhkePhase = "sign" | "declare" | "agree" | "commit" | "confirm";
/**
 * How a DH round ended.
 *
 * - `confirmed`: the Grant was accepted, for an issuee under the salt that opened the issuer's anchored update
 * - `shared`: the issuer accepted the issuee's Admit
 * - `spurned`: the issuee declined the Grant; `code` says why when it named a reason
 * - `expired`: the Grant ended while the round was in `phase`
 * - `headUnopenable`: no accepted update of the registry opened under what the issuee had agreed
 * - `suiteUnsupported`: the peer sent a public key of a code this side derives no salt from; `unsupported` names it
 * - `superseded`: a local group's keys changed before its Grant had their threshold, so the Grant can never have it
 * - `abandoned`, `failed`: this side gave the round up, or a step of it could not be done
 */
export type DhkeOutcome =
  | "confirmed"
  | "shared"
  | "spurned"
  | "expired"
  | "headUnopenable"
  | "suiteUnsupported"
  | "superseded"
  | "abandoned"
  | "failed";
/** Why an issuee's wallet declined a Grant by itself; the fixed set a Spurn may name. */
export type SpurnCode = "dhke-unsupported" | "dhke-unopenable";
/** What an issuer query held for a round has proven: its sender, or nothing yet (its key state must be fetched). */
export type HeldQueryKind = "authenticated" | "raw";

/**
 * A salt suite by the short name the stores and the host's options use; cesr-ts holds the derivations.
 *
 * - `S0`: what upstream KERIpy's `/ipex/dhke` example derives
 * - `S1`: the HKDF profile of keri-ts and the `kentbull/keripy` fork
 */
export type SaltSuiteName = "S0" | "S1";

/** The issuee's accepted reply, held by the issuer until the issuee's witnesses say that its signer is current. */
export interface HeldReplyShape {
  /** SAID of the reply. */
  said: string;
  /** The establishment event it is signed under. */
  signedAt: string;
  /** The issuee's qualified public key for each registry. */
  keys: Record<string, string>;
}

/** The body a member asks its group to sign, with that member's own signature. A group has no message before that. */
export interface GroupBodyShape {
  /** SAID of the body. */
  said: string;
  wire: string;
  /** The group's establishment event the signature names. */
  signedAt: string;
  /** How many bodies this member has made in the round, this one included. */
  ordinal: number;
}

export interface DhkeRoundRecordShape {
  /** SAID of the Grant that opened the round. */
  grant?: string;
  /** The Grant's sender, the issuer. */
  sender?: string;
  /** The Grant's recipient, the issuee. */
  recipient?: string;
  role?: DhkeRole;
  phase?: DhkePhase;
  /** Registries the round agrees salts for. */
  registries?: string[];
  /** The Grant's own date; no query of its round is older. */
  opened?: string;
  /** The Grant's exchange deadline (ISO 8601); the round and its held query end with it. */
  due?: string;
  /** SAID and date of the newest query accepted for the round. */
  querySaid?: string;
  queryDate?: string;
  /** How many later-dated queries replaced the first one. */
  replaced?: number;
  /** The one message this side made, signed: an issuer's query or an issuee's reply. Gone when the round ends. */
  own?: string;
  /** The establishment event `own` is signed under; after a rotation the same body is signed again. */
  signedAt?: string;
  /** The reply an issuer has and derives nothing from yet. */
  heldReply?: HeldReplyShape;
  /** The CESR code of the peer's public key when this side derives no salt from it. It stays when the round ends. */
  unsupported?: string;
  /** Issuer group: the member that proposed the Grant. It alone exchanges keys for the group. */
  custodian?: string;
  /** Issuer group: its establishment event when this member consented to the Grant. */
  consentedAt?: string;
  /** The body this member asks its group to sign. */
  proposed?: GroupBodyShape;
  /** SAIDs of the bodies this member signed for its group, by the member that made them. */
  cosigned?: Record<string, string[]>;
  /** Present once the round is over. The message, the queries and the counts then leave the row. */
  outcome?: DhkeOutcome;
  code?: SpurnCode;
  at?: string;
}

/**
 * One local party's view of a DH round, keyed by `(AID, x)` in `Baser.dhrd`.
 *
 * Local index with no KERIpy counterpart: it says which Grant a DH transaction id belongs to without reading KRAM's
 * cache rows, which end long before the Grant does. Owned by `DhkeRounds`.
 */
export class DhkeRoundRecord extends RawRecord<DhkeRoundRecordShape> implements DhkeRoundRecordShape {
  declare grant?: string;
  declare sender?: string;
  declare recipient?: string;
  declare role?: DhkeRole;
  declare phase?: DhkePhase;
  declare registries?: string[];
  declare opened?: string;
  declare due?: string;
  declare querySaid?: string;
  declare queryDate?: string;
  declare replaced?: number;
  declare own?: string;
  declare signedAt?: string;
  declare heldReply?: HeldReplyShape;
  declare unsupported?: string;
  declare custodian?: string;
  declare consentedAt?: string;
  declare proposed?: GroupBodyShape;
  declare cosigned?: Record<string, string[]>;
  declare outcome?: DhkeOutcome;
  declare code?: SpurnCode;
  declare at?: string;
}

/** What a scope covers. One DH round agrees one salt for one registry. */
export type ScopeKind = "registry";
/** How far a kept root got: an update made from it is staged, or accepted under the issuer's anchor. */
export type ScopeState = "staged" | "root";

export interface ScopeRecordShape {
  kind?: ScopeKind;
  /** The DH transaction the root was agreed in. */
  x?: string;
  /**
   * The salt suite that derived the root: for an issuee, the one whose salt opened the issuer's update. Absent when
   * another member of the group derived it and sent the salt.
   */
  suite?: SaltSuiteName;
  state?: ScopeState;
  /** The local identifiers that may use the root. Two parties of one Grant can be local, and each earns it by itself. */
  holders?: string[];
}

/**
 * One agreed registry root, keyed by scope id (`<x>/<registry>`) in `Baser.scope`; the salt itself is in `Keeper.sroot`.
 *
 * Local index with no KERIpy counterpart, owned by `ScopeLedger`.
 */
export class ScopeRecord extends RawRecord<ScopeRecordShape> implements ScopeRecordShape {
  declare kind?: ScopeKind;
  declare x?: string;
  declare suite?: SaltSuiteName;
  declare state?: ScopeState;
  declare holders?: string[];
}

export interface WellKnownAuthNShape {
  url: string;
  dt: string;
}

/**
 * Successfully resolved `.well-known` OOBI record.
 *
 * KERIpy correspondence:
 * - mirrors `WellKnownAuthN` from `keri.recording`
 *
 * Stored through `IoSetKomer` in `Baser.wkas`.
 */
export class WellKnownAuthN extends RawRecord<WellKnownAuthNShape> implements WellKnownAuthNShape {
  declare url: string;
  declare dt: string;
}

export interface RootSentRecordShape {
  /** SAID of the recipient's establishment event whose keys the copy was sealed to. */
  at: string;
  /** ISO-8601 time the Poster reported the copy sent. */
  dt: string;
}

/**
 * A `/registry/root` copy the Poster reported sent: coordinates only, never the root.
 *
 * keri-ts only. Stored through `Komer` in `Baser.rrsn`, keyed (group, registry, recipient).
 */
export class RootSentRecord extends RawRecord<RootSentRecordShape> implements RootSentRecordShape {
  declare at: string;
  declare dt: string;
}

export interface KelPublishedRecordShape {
  /** Establishment event SAID (`lastEst.d`) of the KEL this mailbox was last given and answered 2xx for; null if never. */
  d: string | null;
  /** For a local group: establishment SAID of the signing member whose KEL went with it (the host needs it to authenticate the member's polls). */
  m?: string;
  /** ISO-8601 time of that answer (or of the record's creation when `d` is null). */
  dt: string;
  /** Written when publishing the KEL up to establishment event `failed.d` used its whole budget; cleared by the next success. */
  failed?: { d: string; dt: string; attempts: number; reason: string };
}

/**
 * The KEL a mailbox was last given for an identifier: coordinates only. A 2xx is not acceptance (the host may
 * escrow), which is why the poller still repairs a 403.
 *
 * keri-ts only. Stored through `Komer` in `Baser.kpub`, keyed (identifier, mailbox).
 */
export class KelPublishedRecord extends RawRecord<KelPublishedRecordShape> implements KelPublishedRecordShape {
  declare d: string | null;
  declare m?: string;
  declare dt: string;
  declare failed?: KelPublishedRecordShape["failed"];
}

export interface DerivedUpdateRecordShape {
  credential: string;
  state: string;
  bound: { bn: string; bd: string } | null;
}

/**
 * Public derivation coordinates of one blinded registry update: which credential, state and binding the
 * update's opening is derived for. Never a salt or an opening.
 *
 * keri-ts only. Stored through `Komer` in `Baser.dvus`, keyed by the BUP SAID.
 */
export class DerivedUpdateRecord extends RawRecord<DerivedUpdateRecordShape> implements DerivedUpdateRecordShape {
  declare credential: string;
  declare state: string;
  declare bound: DerivedUpdateRecordShape["bound"];
}

/** Authorizing/source event seal tuple used by `aess.`, `udes.`, and related escrows. */
export type EventSealTuple = ReturnType<typeof SealSourceValue.toTuple>;
/** Non-transferable receipt couple stored in `rcts.`. */
export type ReceiptCouple = [Prefixer, Cigar];
/** Unverified non-transferable receipt triple stored in `ures.`. */
export type UnverifiedReceiptTriple = [Diger, Prefixer, Cigar];
/** Transferable validator receipt quadruple stored in `vrcs.`, `trqs.`, and `tsgs.`. */
export type ValidatorReceiptQuadruple = [
  Prefixer,
  NumberPrimitive,
  Diger,
  Siger,
];
/** Escrowed transferable validator receipt quintuple stored in `vres.`. */
export type EscrowedValidatorReceiptQuintuple = [
  Diger,
  Prefixer,
  NumberPrimitive,
  Diger,
  Siger,
];
/** Group-signify member tuple used by `Keeper.smids` and `Keeper.rmids`. */
export type GroupMemberTuple = [Prefixer, NumberPrimitive];
/** Source-seal triple stored in `ssts.`. */
export type SourceSealTriple = ReturnType<typeof SealEventValue.toTuple>;
/** First-seen replay couple stored in `frcs.`. */
export type FirstSeenReplayCouple = ReturnType<typeof FirstSeenValue.toTuple>;
/** Typed-digest seal couple stored in `tdcs.`. */
export type TypedDigestSealCouple = ReturnType<typeof SealKindValue.toTuple>;
/** Verfer+cigar storage couple stored in `scgs.` and `ecigs.`. */
export type VerferCigarCouple = [Verfer, Cigar];
/** Typed-media quadruple stored in `tmqs.`. */
export type TypedMediaQuadrupleTuple = ReturnType<
  typeof TypeMediaValue.toTuple
>;
/** Blinded-state quadruple stored in `bsqs.`. */
export type BlindedStateQuadrupleTuple = ReturnType<
  typeof BlindStateValue.toTuple
>;
/** Bound-state sextuple stored in `bsss.`. */
export type BoundStateSextuple = ReturnType<typeof BoundStateValue.toTuple>;
/** Blinded-image/media tuple stored in `imgs.` and `iimgs.`. */
export type BlindedImageTuple = [Noncer, Noncer, Labeler, Texter];
