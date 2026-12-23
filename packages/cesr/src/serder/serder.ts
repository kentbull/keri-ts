import { encode as encodeMsgpack } from "@msgpack/msgpack";
import { b, t } from "../core/bytes.ts";
import { decodeKeriCborBody, encodeKeriCbor } from "../core/cbor.ts";
import { codecSyntaxFailure } from "../core/codec-errors.ts";
import { DeserializeError, SerializeError } from "../core/errors.ts";
import type { CesrBody, CesrFrame, Smellage } from "../core/types.ts";
import { Ilks } from "../core/vocabulary.ts";
import {
  DigDex,
  DIGEST_CODES,
  NON_DIGEST_PREFIX_CODES,
  NON_TRANSFERABLE_CODES,
  PREFIX_CODES,
} from "../primitives/base/codex.ts";
import { parseMatter } from "../primitives/base/matter.ts";
import {
  type CounterGroupLike,
  type GroupEntry,
  isCounterGroupLike,
  isGroupTuple,
} from "../primitives/base/primitive.ts";
import { Diger } from "../primitives/crypto/diger.ts";
import { Saider } from "../primitives/crypto/saider.ts";
import { Tholder, type ThresholdInput } from "../primitives/crypto/tholder.ts";
import { Verfer } from "../primitives/crypto/verfer.ts";
import { Aggor } from "../primitives/structuring/aggor.ts";
import { Blinder, isBlinderCode } from "../primitives/structuring/blinder.ts";
import { Compactor } from "../primitives/structuring/compactor.ts";
import { Mapper, type MapperMap } from "../primitives/structuring/mapper.ts";
import { isMediarCode, Mediar } from "../primitives/structuring/mediar.ts";
import { isSealerCode, Sealer } from "../primitives/structuring/sealer.ts";
import { SealDescriptors, SealEvent, type SealRecord } from "../primitives/structuring/structing.ts";
import { Structor } from "../primitives/structuring/structor.ts";
import { NumberPrimitive } from "../primitives/values/number.ts";
import { AGGOR_CODES } from "../tables/counter-groups.ts";
import { type CounterCodex, resolveMUDex } from "../tables/counter-version-registry.ts";
import { MATTER_SIZES } from "../tables/matter.tables.generated.ts";
import type { Versionage } from "../tables/table-types.ts";
import { type Kind, Kinds, Protocols, Vrsn_1_0, Vrsn_2_0 } from "../tables/versions.ts";
import type { Protocol } from "../tables/versions.ts";
import { decodeJson } from "./json.ts";
import { decodeMsgpackBody } from "./msgpack.ts";
import { dumpCesrNativeSad, parseCesrNativeKed, reapCesrNativeBody } from "./native.ts";
import { smell, versify } from "./smell.ts";

type SadMap = Record<string, unknown>;
type SaidCodeMap = Record<string, string>;

interface FieldDom {
  alls: SadMap;
  opts?: SadMap;
  alts?: Record<string, string>;
  saids?: SaidCodeMap;
  strict?: boolean;
}

type FieldMap = Record<string, FieldDom>;
type ProtocolFieldMap = Record<string, FieldMap>;
type FieldRegistry = Record<Protocol, ProtocolFieldMap>;

const ACDC_COMPACT_TOP_LEVEL_ILKS = new Set<string>([
  Ilks.acm,
  Ilks.ace,
  Ilks.act,
  Ilks.acg,
]);

const ACDC_PARTIAL_SECTION_ILKS = new Set<string>([
  Ilks.sch,
  Ilks.att,
  Ilks.agg,
  Ilks.edg,
  Ilks.rul,
]);

const KERI_ESTABLISHMENT_ILKS = new Set<string>([
  Ilks.icp,
  Ilks.rot,
  Ilks.dip,
  Ilks.drt,
]);

const ACDC_SAIDIVE_TOP_LEVEL_ILKS = new Set<string>([
  Ilks.acm,
  Ilks.ace,
  Ilks.act,
  Ilks.acg,
  Ilks.rip,
]);

/**
 * Shared CESR genus mapping for protocol messages.
 *
 * KERIpy keeps this indirection as `GenDex` + `ProGen`: today both KERI and
 * ACDC messages ride the shared KERI message-universal genus `-_AAA`, while
 * the reserved ACDC genus remains unused for serder framing.
 */
const MESSAGE_GENUS_BY_PROTOCOL: Readonly<Record<Protocol, string>> = Object
  .freeze({
    [Protocols.keri]: "-_AAA",
    [Protocols.acdc]: "-_AAA",
  });

function versionKey(version: Versionage): string {
  return `${version.major}.${version.minor}`;
}

function cloneDefault<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => cloneDefault(entry)) as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map((
        [k, v],
      ) => [k, cloneDefault(v)]),
    ) as T;
  }
  return value;
}

/** Project optional SAD hex or integer values through the canonical numeric ladder. */
function makeNumberPrimitive(
  value: string | number | bigint | null | undefined,
): NumberPrimitive | null {
  if (value === null || value === undefined) {
    return null;
  }
  const bigint = typeof value === "string" ? BigInt(`0x${value || "0"}`) : typeof value === "number"
    ? (() => {
      if (!Number.isInteger(value) || value < 0) {
        throw new SerializeError(`Invalid numeric CESR number=${value}`);
      }
      return BigInt(value);
    })()
    : (() => {
      if (value < 0n) {
        throw new SerializeError(`Negative CESR number=${value}`);
      }
      return value;
    })();
  return NumberPrimitive.fromNum(bigint);
}

function isPlainSadObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type SealProjectionDescriptor = {
  isSad(value: unknown): boolean;
  fromSad(value: Record<string, string>): SealRecord;
};

const SEAL_PROJECTION_DESCRIPTORS = SealDescriptors as unknown as readonly SealProjectionDescriptor[];

function parseSealRecord(value: unknown, index: number): SealRecord {
  if (!isPlainSadObject(value)) {
    throw new DeserializeError(
      `Invalid seal at a[${index}]: expected plain object.`,
    );
  }
  for (const descriptor of SEAL_PROJECTION_DESCRIPTORS) {
    if (descriptor.isSad(value)) {
      return descriptor.fromSad(value as Record<string, string>);
    }
  }
  throw new DeserializeError(
    `Invalid seal at a[${index}]: no known KERI seal shape matched.`,
  );
}

function isSealEventRecord(value: SealRecord): value is SealEvent {
  return "i" in value && "s" in value && "d" in value;
}

/** Convert semantic `sith` content back into a `Tholder` wrapper when possible. */
function makeThreshold(value: unknown): Tholder | null {
  if (value === null || value === undefined) {
    return null;
  }
  try {
    return new Tholder({ sith: value as ThresholdInput });
  } catch {
    return null;
  }
}

function normalizeDecodedMap(
  value: unknown,
  kind: "JSON" | "CBOR" | "MGPK" | "CESR",
  syntaxFailure = (message: string) => new DeserializeError(message),
): SadMap {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (value instanceof Map) {
      const out: SadMap = {};
      for (const [k, v] of value.entries()) {
        if (typeof k !== "string") {
          throw syntaxFailure(`${kind} map key must be a string`);
        }
        out[k] = v;
      }
      return out;
    }
    return value as SadMap;
  }
  throw syntaxFailure(`${kind} root must be a map/object`);
}

/**
 * Serialize one KERI/ACDC body using the requested wire kind.
 *
 * Mirrors KERIpy's `dumps()` helper: this is a format utility, not a `Serder`
 * instance method, so upper layers can size or saidify SADs before they have a
 * body object.
 */
export function dumps(
  ked: Record<string, unknown> | unknown[],
  kind: Kind,
): Uint8Array {
  if (kind === "JSON") {
    return b(JSON.stringify(ked));
  }
  if (kind === "MGPK") {
    return encodeMsgpack(ked);
  }
  if (kind === "CBOR") {
    return encodeKeriCbor(ked);
  }
  if (kind === "CESR") {
    if (!ked || typeof ked !== "object" || Array.isArray(ked)) {
      throw new SerializeError("CESR native body must be a map/object");
    }
    // Native emit is factored out so `Serder`, `Serdery`, and parser-native
    // hydration all share one CESR-native serialization contract.
    return dumpCesrNativeSad(ked as MapperMap);
  }
  throw new SerializeError(`Unsupported serialization kind: ${kind}`);
}

/**
 * Measure one versioned SAD and rewrite its embedded version string size.
 *
 * Mirrors KERIpy's `sizeify()` utility closely enough for local parity work:
 * callers provide a mutable SAD carrying a `v` field, optionally override the
 * serialization kind, and receive the updated raw bytes plus parsed version
 * metadata.
 */
export function sizeify(
  ked: Record<string, unknown>,
  kind?: Kind,
): {
  raw: Uint8Array;
  proto: Smellage["proto"];
  kind: Kind;
  ked: Record<string, unknown>;
  pvrsn: Smellage["pvrsn"];
  gvrsn: Smellage["gvrsn"];
} {
  if (typeof ked.v !== "string" || ked.v.length === 0) {
    throw new SerializeError("Missing or empty version string in SAD");
  }

  const { smellage } = (() => {
    try {
      return {
        smellage: parseVersionString(ked.v),
      };
    } catch (error) {
      throw new SerializeError(
        `Invalid version string in SAD: ${ked.v}`,
        undefined,
        error instanceof Error ? error.message : undefined,
      );
    }
  })();

  const actualKind = kind ?? smellage.kind;
  let raw = dumps(ked, actualKind);
  const size = raw.length;
  const vs = versify({
    proto: smellage.proto,
    pvrsn: smellage.pvrsn,
    gvrsn: smellage.gvrsn,
    kind: actualKind,
    size,
  });
  ked.v = vs;
  raw = dumps(ked, actualKind);

  if (raw.length !== size) {
    throw new SerializeError(`Malformed version string size for ${vs}`);
  }

  return {
    raw,
    proto: smellage.proto,
    kind: actualKind,
    ked,
    pvrsn: smellage.pvrsn,
    gvrsn: smellage.gvrsn,
  };
}

function parseVersionString(vs: string): Smellage {
  return smell(b(vs)).smellage;
}

function versionFields(
  entries: FieldMap,
): FieldMap {
  return Object.fromEntries(
    Object.entries(entries).map(([ilk, dom]) => [
      ilk,
      {
        alls: (dom as FieldDom).alls,
        opts: (dom as FieldDom).opts ?? {},
        alts: (dom as FieldDom).alts ?? {},
        saids: (dom as FieldDom).saids ?? {},
        strict: (dom as FieldDom).strict ?? true,
      },
    ]),
  );
}

const FIELDS: FieldRegistry = {
  [Protocols.keri]: {
    [versionKey(Vrsn_1_0)]: versionFields({
      icp: {
        alls: {
          v: "",
          t: "",
          d: "",
          i: "",
          s: "0",
          kt: "0",
          k: [],
          nt: "0",
          n: [],
          bt: "0",
          b: [],
          c: [],
          a: [],
        },
        saids: { d: DigDex.Blake3_256, i: DigDex.Blake3_256 },
      },
      rot: {
        alls: {
          v: "",
          t: "",
          d: "",
          i: "",
          s: "0",
          p: "",
          kt: "0",
          k: [],
          nt: "0",
          n: [],
          bt: "0",
          br: [],
          ba: [],
          a: [],
        },
        saids: { d: DigDex.Blake3_256 },
      },
      ixn: {
        alls: { v: "", t: "", d: "", i: "", s: "0", p: "", a: [] },
        saids: { d: DigDex.Blake3_256 },
      },
      dip: {
        alls: {
          v: "",
          t: "",
          d: "",
          i: "",
          s: "0",
          kt: "0",
          k: [],
          nt: "0",
          n: [],
          bt: "0",
          b: [],
          c: [],
          a: [],
          di: "",
        },
        saids: { d: DigDex.Blake3_256, i: DigDex.Blake3_256 },
      },
      drt: {
        alls: {
          v: "",
          t: "",
          d: "",
          i: "",
          s: "0",
          p: "",
          kt: "0",
          k: [],
          nt: "0",
          n: [],
          bt: "0",
          br: [],
          ba: [],
          a: [],
        },
        saids: { d: DigDex.Blake3_256 },
      },
      rct: { alls: { v: "", t: "", d: "", i: "", s: "0" } },
      qry: {
        alls: { v: "", t: "", d: "", dt: "", r: "", rr: "", q: {} },
        saids: { d: DigDex.Blake3_256 },
      },
      rpy: {
        alls: { v: "", t: "", d: "", dt: "", r: "", a: [] },
        saids: { d: DigDex.Blake3_256 },
      },
      pro: {
        alls: { v: "", t: "", d: "", dt: "", r: "", rr: "", q: {} },
        saids: { d: DigDex.Blake3_256 },
      },
      bar: {
        alls: { v: "", t: "", d: "", dt: "", r: "", a: [] },
        saids: { d: DigDex.Blake3_256 },
      },
      exn: {
        alls: {
          v: "",
          t: "",
          d: "",
          i: "",
          rp: "",
          p: "",
          dt: "",
          r: "",
          q: {},
          a: [],
          e: {},
        },
        saids: { d: DigDex.Blake3_256 },
      },
      vcp: {
        alls: {
          v: "",
          t: "",
          d: "",
          i: "",
          ii: "",
          s: "0",
          c: [],
          bt: "0",
          b: [],
          n: "",
        },
        saids: { d: DigDex.Blake3_256, i: DigDex.Blake3_256 },
      },
      vrt: {
        alls: {
          v: "",
          t: "",
          d: "",
          i: "",
          p: "",
          s: "0",
          bt: "0",
          br: [],
          ba: [],
        },
        saids: { d: DigDex.Blake3_256 },
      },
      iss: {
        alls: { v: "", t: "", d: "", i: "", s: "0", ri: "", dt: "" },
        saids: { d: DigDex.Blake3_256 },
      },
      rev: {
        alls: { v: "", t: "", d: "", i: "", s: "0", ri: "", p: "", dt: "" },
        saids: { d: DigDex.Blake3_256 },
      },
      bis: {
        alls: { v: "", t: "", d: "", i: "", ii: "", s: "0", ra: {}, dt: "" },
        saids: { d: DigDex.Blake3_256 },
      },
      brv: {
        alls: { v: "", t: "", d: "", i: "", s: "0", p: "", ra: {}, dt: "" },
        saids: { d: DigDex.Blake3_256 },
      },
    }),
    [versionKey(Vrsn_2_0)]: versionFields({
      icp: {
        alls: {
          v: "",
          t: "",
          d: "",
          i: "",
          s: "0",
          kt: "0",
          k: [],
          nt: "0",
          n: [],
          bt: "0",
          b: [],
          c: [],
          a: [],
        },
        saids: { d: DigDex.Blake3_256, i: DigDex.Blake3_256 },
      },
      rot: {
        alls: {
          v: "",
          t: "",
          d: "",
          i: "",
          s: "0",
          p: "",
          kt: "0",
          k: [],
          nt: "0",
          n: [],
          bt: "0",
          br: [],
          ba: [],
          c: [],
          a: [],
        },
        saids: { d: DigDex.Blake3_256 },
      },
      ixn: {
        alls: { v: "", t: "", d: "", i: "", s: "0", p: "", a: [] },
        saids: { d: DigDex.Blake3_256 },
      },
      dip: {
        alls: {
          v: "",
          t: "",
          d: "",
          i: "",
          s: "0",
          kt: "0",
          k: [],
          nt: "0",
          n: [],
          bt: "0",
          b: [],
          c: [],
          a: [],
          di: "",
        },
        saids: { d: DigDex.Blake3_256, i: DigDex.Blake3_256 },
      },
      drt: {
        alls: {
          v: "",
          t: "",
          d: "",
          i: "",
          s: "0",
          p: "",
          kt: "0",
          k: [],
          nt: "0",
          n: [],
          bt: "0",
          br: [],
          ba: [],
          c: [],
          a: [],
        },
        saids: { d: DigDex.Blake3_256 },
      },
      rct: { alls: { v: "", t: "", d: "", i: "", s: "0" } },
      qry: {
        alls: { v: "", t: "", d: "", i: "", dt: "", r: "", rr: "", q: {} },
        saids: { d: DigDex.Blake3_256 },
      },
      rpy: {
        alls: { v: "", t: "", d: "", i: "", dt: "", r: "", a: {} },
        saids: { d: DigDex.Blake3_256 },
      },
      pro: {
        alls: { v: "", t: "", d: "", i: "", dt: "", r: "", rr: "", q: {} },
        saids: { d: DigDex.Blake3_256 },
      },
      bar: {
        alls: { v: "", t: "", d: "", i: "", dt: "", r: "", a: {} },
        saids: { d: DigDex.Blake3_256 },
      },
      xip: {
        alls: {
          v: "",
          t: "",
          d: "",
          u: "",
          i: "",
          ri: "",
          dt: "",
          r: "",
          q: {},
          a: {},
        },
        saids: { d: DigDex.Blake3_256 },
      },
      exn: {
        alls: {
          v: "",
          t: "",
          d: "",
          i: "",
          ri: "",
          x: "",
          p: "",
          dt: "",
          r: "",
          q: {},
          a: {},
        },
        saids: { d: DigDex.Blake3_256 },
      },
    }),
  },
  [Protocols.acdc]: {
    [versionKey(Vrsn_1_0)]: versionFields({
      "<none>": {
        alls: {
          v: "",
          d: "",
          u: "",
          i: "",
          ri: "",
          s: "",
          a: "",
          A: "",
          e: "",
          r: "",
        },
        opts: { u: "", ri: "", a: "", A: "", e: "", r: "" },
        alts: { a: "A", A: "a" },
        saids: { d: DigDex.Blake3_256 },
      },
      ace: {
        alls: {
          v: "",
          t: "",
          d: "",
          u: "",
          i: "",
          ri: "",
          s: "",
          a: "",
          A: "",
          e: "",
          r: "",
        },
        opts: { u: "", ri: "", a: "", A: "", e: "", r: "" },
        alts: { a: "A", A: "a" },
        saids: { d: DigDex.Blake3_256 },
        strict: false,
      },
    }),
    [versionKey(Vrsn_2_0)]: versionFields({
      "<none>": {
        alls: {
          v: "",
          d: "",
          u: "",
          i: "",
          rd: "",
          s: "",
          a: "",
          A: "",
          e: "",
          r: "",
        },
        opts: { u: "", rd: "", a: "", A: "", e: "", r: "" },
        alts: { a: "A", A: "a" },
        saids: { d: DigDex.Blake3_256 },
      },
      acm: {
        alls: {
          v: "",
          t: "",
          d: "",
          u: "",
          i: "",
          rd: "",
          s: "",
          a: "",
          A: "",
          e: "",
          r: "",
        },
        opts: { t: "", u: "", rd: "", a: "", A: "", e: "", r: "" },
        alts: { a: "A", A: "a" },
        saids: { d: DigDex.Blake3_256 },
      },
      ace: {
        alls: {
          v: "",
          t: "",
          d: "",
          u: "",
          i: "",
          ri: "",
          s: "",
          a: "",
          A: "",
          e: "",
          r: "",
        },
        opts: { u: "", ri: "", a: "", A: "", e: "", r: "" },
        alts: { a: "A", A: "a" },
        saids: { d: DigDex.Blake3_256 },
        strict: false,
      },
      act: {
        alls: {
          v: "",
          t: "",
          d: "",
          u: "",
          i: "",
          rd: "",
          s: "",
          a: "",
          e: "",
          r: "",
        },
        saids: { d: DigDex.Blake3_256 },
      },
      acg: {
        alls: {
          v: "",
          t: "",
          d: "",
          u: "",
          i: "",
          rd: "",
          s: "",
          A: "",
          e: "",
          r: "",
        },
        saids: { d: DigDex.Blake3_256 },
      },
      sch: {
        alls: { v: "", t: "", d: "", s: "" },
        saids: { d: DigDex.Blake3_256 },
      },
      att: {
        alls: { v: "", t: "", d: "", a: "" },
        saids: { d: DigDex.Blake3_256 },
      },
      agg: {
        alls: { v: "", t: "", d: "", A: "" },
        saids: { d: DigDex.Blake3_256 },
      },
      edg: {
        alls: { v: "", t: "", d: "", e: "" },
        saids: { d: DigDex.Blake3_256 },
      },
      rul: {
        alls: { v: "", t: "", d: "", r: "" },
        saids: { d: DigDex.Blake3_256 },
      },
      rip: {
        alls: { v: "", t: "", d: "", u: "", i: "", n: "", dt: "" },
        saids: { d: DigDex.Blake3_256 },
      },
      bup: {
        alls: { v: "", t: "", d: "", rd: "", n: "", p: "", dt: "", b: "" },
        saids: { d: DigDex.Blake3_256 },
      },
      upd: {
        alls: {
          v: "",
          t: "",
          d: "",
          rd: "",
          n: "",
          p: "",
          dt: "",
          td: "",
          ts: "",
        },
        saids: { d: DigDex.Blake3_256 },
      },
    }),
  },
};

interface SerderHydratedInit {
  raw: Uint8Array;
  smellage: Smellage;
  ked: SadMap | null;
  ilk: string | null;
  said: string | null;
}

/** Constructor variant for hydrating a serder directly from raw encoded bytes. */
export interface SerderRawInit {
  raw: Uint8Array;
  smellage?: Smellage;
  verify?: boolean;
}

/** Constructor variant for building or normalizing a serder from semantic SAD input. */
export interface SerderSadInit {
  sad?: SadMap;
  makify?: boolean;
  verify?: boolean;
  proto?: Protocol;
  pvrsn?: Versionage;
  gvrsn?: Versionage | null;
  kind?: Kind;
  ilk?: string | null;
  saids?: SaidCodeMap;
  compactify?: boolean;
}

/** Union of all supported serder construction modes. */
export type SerderInit = SerderHydratedInit | SerderRawInit | SerderSadInit;

function isHydratedInit(init: SerderInit): init is SerderHydratedInit {
  return "smellage" in init && "ked" in init && "ilk" in init && "said" in init;
}

function isRawInit(init: SerderInit): init is SerderRawInit {
  return "raw" in init && !isHydratedInit(init) && !("sad" in init);
}

function nativeSmellage(
  proto: Protocol,
  pvrsn: Versionage,
  gvrsn: Versionage | null,
  size: number,
): Smellage {
  return {
    proto,
    pvrsn,
    gvrsn,
    kind: Kinds.cesr,
    size,
  };
}

function fieldMapKey(ilk: string | null): string {
  return ilk ?? "<none>";
}

/** Resolve the field-domain contract for one protocol/version/ilk combination. */
function getFieldDom(
  registry: FieldRegistry,
  proto: Protocol,
  pvrsn: Versionage,
  ilk: string | null,
): FieldDom {
  const protoFields = registry[proto];
  if (!protoFields) {
    throw new SerializeError(`Invalid protocol=${proto}`);
  }
  const versionFields = protoFields[versionKey(pvrsn)];
  if (!versionFields) {
    throw new SerializeError(
      `Invalid version=${versionKey(pvrsn)} for protocol=${proto}`,
    );
  }
  const fields = versionFields[fieldMapKey(ilk)];
  if (!fields) {
    throw new SerializeError(
      `Invalid packet type (ilk)=${String(ilk)} for protocol=${proto}`,
    );
  }
  return fields;
}

/** Decode raw serialized bytes into a protocol SAD plus projected ilk/said fields. */
function parseRawToKed(raw: Uint8Array, smellage: Smellage, onDecodeFailure?: (error: unknown) => void): {
  ked: SadMap | null;
  ilk: string | null;
  said: string | null;
} {
  const { kind } = smellage;
  let ked: SadMap | null = null;
  let ilk: string | null = null;
  let said: string | null = null;

  try {
    if (kind === "JSON") {
      ked = decodeJson(raw, onDecodeFailure) as SadMap;
    } else if (kind === "MGPK") {
      ked = decodeMsgpackBody(raw, onDecodeFailure);
    } else if (kind === "CBOR") {
      ked = normalizeDecodedMap(
        decodeKeriCborBody(raw, onDecodeFailure),
        kind,
        (message) => codecSyntaxFailure("CBOR", message),
      );
    } else if (kind === "CESR") {
      // Native inhale is delegated to the shared helper layer because CESR
      // bodies are not self-describing through `smell()` the same way
      // JSON/CBOR/MGPK bodies are.
      const native = parseCesrNativeKed(raw, smellage);
      ked = native.ked;
      ilk = native.ilk;
      said = native.said;
    }
  } catch (error) {
    if (
      kind === "JSON" || kind === "MGPK" || kind === "CBOR"
    ) throw error;
    if (error instanceof DeserializeError) {
      throw new DeserializeError(
        `Failed to decode ${kind} Serder: ${String(error.message)}`,
      );
    }
    throw new DeserializeError(
      `Failed to decode ${kind} Serder: ${String(error)}`,
    );
  }

  if (ked) {
    ilk = typeof ked.t === "string" ? ked.t : null;
    said = typeof ked.d === "string" ? ked.d : null;
  }

  return { ked, ilk, said };
}

function coerceMatterCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  try {
    return parseMatter(b(value), "txt").code;
  } catch {
    return null;
  }
}

function shallowCloneSad(sad: SadMap): SadMap {
  return Object.fromEntries(
    Object.entries(sad).map(([k, v]) => [k, cloneDefault(v)]),
  );
}

/** True when the top-level ACDC ilk participates in KERIpy's most-compact SAID rule. */
function isAcdcCompactiveIlk(ilk: string | null): boolean {
  return ilk === null || ACDC_COMPACT_TOP_LEVEL_ILKS.has(ilk);
}

/** True when the message is an ACDC section-message that must verify embedded section ids. */
function isAcdcPartialSectionIlk(ilk: string | null): boolean {
  return ACDC_PARTIAL_SECTION_ILKS.has(ilk ?? "");
}

/** Map ACDC section labels onto the saidive policy KERIpy applies to that section family. */
function acdcSectionConfig(
  label: string,
): { strict: boolean; saids: SaidCodeMap } | null {
  if (label === "s") {
    return {
      strict: false,
      saids: { $id: DigDex.Blake3_256 },
    };
  }
  if (label === "a" || label === "e" || label === "r") {
    return {
      strict: true,
      saids: { d: DigDex.Blake3_256 },
    };
  }
  return null;
}

/**
 * Prepare one section map for compaction.
 *
 * Only the schema section gains a placeholder: its `$id` is always saidive.
 * Attribute, edge and rule sections keep exactly the labels they were given.
 * KERIpy never inserts a missing section `d`; such a section stays expanded in
 * both the displayed and hashed message, while nested maps that carry their
 * own `d` are still saidified.
 */
function withAcdcSectionPlaceholder(
  label: string,
  value: SadMap,
): SadMap {
  const copy = shallowCloneSad(value);
  if (label === "s" && !("$id" in copy)) {
    copy.$id = "";
  }
  return copy;
}

/**
 * Fill each SAID a received section leaves empty with the one computed from its content.
 *
 * WebOfTrust KERIpy's `acdcmap` (81712fba) sends a section given with `d: ""` as it is, wallets issue credentials so,
 * and its IPEX verifier accepts them: an empty SAID claims nothing, and the credential's own SAID still commits to the
 * content. Only the empty string counts as empty. A SAID that is present must be the computed one.
 */
function fillEmptySaids(received: unknown, computed: unknown): unknown {
  if (Array.isArray(received) && Array.isArray(computed)) {
    return received.map((item, index) => fillEmptySaids(item, computed[index]));
  }
  if (!isPlainSadObject(received) || !isPlainSadObject(computed)) return received;
  return Object.fromEntries(
    Object.entries(received).map(([label, value]) => {
      const isEmptySaid = label === "d" && value === "";
      return [label, isEmptySaid ? computed[label] : fillEmptySaids(value, computed[label])];
    }),
  );
}

/** Fill an aggregate section, whose own SAID (the AGID) is the first item of the list. */
function fillEmptyAggregateSaids(received: readonly unknown[], computed: readonly unknown[]): unknown {
  const filled = received.map((item, index) => fillEmptySaids(item, computed[index]));
  if (received[0] === "") filled[0] = computed[0];
  return filled;
}

/**
 * Build the "display" and "compact" variants of one ACDC section field.
 *
 * Maintainer model:
 * - `display` is what the caller-visible SAD should keep
 * - `compact` is what top-level `d` must be hashed over for compactive ilks
 *
 * This is the seam that translates plain semantic section data into the shared
 * native primitives:
 * - `Compactor` for `s`/`a`/`e`/`r`
 * - `Aggor` for `A`
 */
function computeAcdcFieldVariants(
  label: string,
  value: unknown,
  kind: Kind,
  topLevelCompactable: boolean,
  compactify: boolean,
  partialSection: boolean,
  verifySections: boolean,
): { display: unknown; compact: unknown } {
  const sectionConfig = acdcSectionConfig(label);
  if (
    sectionConfig && value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length > 0
  ) {
    if (label === "s" && typeof (value as SadMap).$id === "string") {
      // A JSON resource binds its whole shallow map, including bundled URI IDs.
      // Its encoding is independent of the credential body's serialization.
      const resource = Mapper.fromSad(value as MapperMap, {
        kind: Kinds.json,
        strict: false,
        saidive: true,
        saids: { $id: DigDex.Blake3_256 },
        makify: true,
        verify: false,
      });
      if (resource.said === (value as SadMap).$id) {
        return {
          display: topLevelCompactable && compactify ? resource.said : resource.mad,
          compact: topLevelCompactable ? resource.said : resource.mad,
        };
      }
    }
    const section = new Compactor({
      mad: withAcdcSectionPlaceholder(label, value as SadMap) as MapperMap,
      kind,
      verify: false,
      saidive: true,
      strict: sectionConfig.strict,
      saids: sectionConfig.saids,
      makify: true,
      compactify: label !== "s",
    });
    // Compact/expand computes each exposed map against its compact children.
    // The final partial restores only nodes carried by this input; hidden strings
    // stay opaque. Verification compares that result without replacing received bytes.
    if (label === "s") section.trace(true);
    const display = label === "s"
      ? section.mad
      : Object.values(section.partials ?? {}).at(-1)?.mad ?? section.mad;
    const mayLeaveSaidsEmpty = topLevelCompactable && label !== "s";
    const claimed = mayLeaveSaidsEmpty ? fillEmptySaids(value, display) : value;
    if (verifySections && JSON.stringify(display) !== JSON.stringify(claimed)) {
      throw new DeserializeError(
        label === "s" ? "Invalid schema section commitment." : `Invalid disclosed ${label} section commitment.`,
      );
    }

    if (!topLevelCompactable) return { display, compact: display };

    if (label === "s") section.compact();
    // A section without its own SAID has no compact form: the top-level SAID
    // commits to its expanded (nested-saidified) map, as KERIpy does.
    const commitment = section.said ?? display;
    return {
      display: compactify ? commitment : display,
      compact: commitment,
    };
  }

  if (label === "A" && Array.isArray(value)) {
    const aggor = new Aggor({
      ael: cloneDefault(value),
      kind,
      makify: true,
      verify: false,
    });
    const claimed = topLevelCompactable ? fillEmptyAggregateSaids(value, aggor.ael) : value;
    if (verifySections && JSON.stringify(aggor.ael) !== JSON.stringify(claimed)) {
      throw new DeserializeError("Invalid disclosed A section commitment.");
    }
    if (!topLevelCompactable || partialSection) {
      return {
        display: aggor.ael,
        compact: aggor.ael,
      };
    }
    return {
      display: compactify ? (aggor.agid ?? aggor.ael) : aggor.ael,
      compact: aggor.agid ?? aggor.ael,
    };
  }

  return { display: cloneDefault(value), compact: cloneDefault(value) };
}

function computeAcdcSad(
  sad: SadMap,
  {
    kind,
    pvrsn,
    saids,
    compactify,
    verifySections = false,
  }: {
    kind: Kind;
    pvrsn: Versionage;
    saids: SaidCodeMap;
    compactify: boolean;
    verifySections?: boolean;
  },
): {
  sad: SadMap;
  raw: Uint8Array;
  compactSad: SadMap;
} {
  // This is the heart of ACDC compactification parity. KERIpy's rule is not
  // "hash the visible sad"; it is "hash the most compact sad, while optionally
  // preserving an expanded caller-visible sad".
  const displaySad = shallowCloneSad(sad);
  const compactSad = shallowCloneSad(sad);
  const ilk = typeof sad.t === "string" ? sad.t : null;
  const topLevelCompactable = pvrsn.major >= 2 && isAcdcCompactiveIlk(ilk);
  const partialSection = isAcdcPartialSectionIlk(ilk);

  if (pvrsn.major >= 2) {
    for (const label of ["s", "a", "A", "e", "r"]) {
      if (!(label in sad)) {
        continue;
      }
      const variants = computeAcdcFieldVariants(
        label,
        sad[label],
        kind,
        topLevelCompactable,
        compactify,
        partialSection,
        verifySections,
      );
      displaySad[label] = variants.display;
      compactSad[label] = variants.compact;
    }
  }

  const code = saids.d ?? DigDex.Blake3_256;
  const sizage = MATTER_SIZES.get(code);
  if (!sizage?.fs) {
    throw new SerializeError(`Unsupported ACDC SAID code=${code}`);
  }

  const hashSad = shallowCloneSad(compactSad);
  hashSad.d = "#".repeat(sizage.fs);
  // `sizeify()` must happen before digesting because non-native version strings
  // include size, so the hashed serialization has to already carry the final
  // version-string span.
  sizeify(hashSad, kind);
  const digestRaw = dumps(hashSad, kind);
  const said = new Diger({ code, raw: Diger.digest(digestRaw, code) }).qb64;

  compactSad.d = said;
  displaySad.d = said;
  const sizedDisplay = shallowCloneSad(displaySad);
  const { raw } = sizeify(sizedDisplay, kind);
  return {
    sad: sizedDisplay,
    raw,
    compactSad,
  };
}

function validateSadAgainstFieldDom(
  ctor: typeof Serder & SerderStatic,
  serder: Serder,
): { fields: FieldDom; saids: SaidCodeMap; ked: SadMap } {
  // This helper centralizes the generic field-domain checks used by both base
  // `Serder` verification and the ACDC-specific override. Keeping it separate
  // prevents the ACDC path from drifting on required/optional/order rules while
  // still letting it customize SAID verification semantics afterward.
  if (!serder.ked) {
    throw new DeserializeError("Cannot verify Serder without decoded SAD.");
  }

  if (ctor.Protocol && serder.proto !== ctor.Protocol) {
    throw new DeserializeError(
      `Required protocol=${ctor.Protocol}, got ${serder.proto}`,
    );
  }

  const ked = serder.ked;
  const fields = getFieldDom(
    ctor.Fields,
    serder.proto,
    serder.pvrsn,
    serder.ilk,
  );
  const currentKeys = Object.keys(ked);
  const allowedKeys = Object.keys(fields.alls);
  const extraKeys = currentKeys.filter((key) => !allowedKeys.includes(key));
  if (extraKeys.length > 0 && (fields.strict ?? true)) {
    throw new DeserializeError(
      `Unallowed extra field(s)=${extraKeys.join(",")}`,
    );
  }

  const optional = new Set(Object.keys(fields.opts ?? {}));
  const required = allowedKeys.filter((key) => !optional.has(key));
  for (const label of required) {
    if (!(label in ked)) {
      throw new DeserializeError(`Missing required field=${label}`);
    }
  }

  const orderWithoutExtras = currentKeys.filter((key) => allowedKeys.includes(key));
  const expectedOrder = allowedKeys.filter((key) => key in ked);
  if (orderWithoutExtras.join("|") !== expectedOrder.join("|")) {
    throw new DeserializeError("Missing or out-of-order fields in SAD.");
  }

  for (const [label, alt] of Object.entries(fields.alts ?? {})) {
    if (label in ked && alt in ked) {
      throw new DeserializeError(
        `Unallowed alternate fields '${label}' and '${alt}' both present.`,
      );
    }
  }

  const saids: SaidCodeMap = { ...(fields.saids ?? {}) };
  for (const label of Object.keys(saids)) {
    const code = coerceMatterCode(ked[label]);
    if (code) {
      saids[label] = code;
    }
  }

  return { fields, saids, ked };
}

/** Fill default field values and normalize insertion order against one field-domain contract. */
function normalizeSadWithFieldDom(
  sad: SadMap | undefined,
  fields: FieldDom,
): SadMap {
  const working = shallowCloneSad(sad ?? {});
  const optional = new Set(Object.keys(fields.opts ?? {}));
  for (const [label, value] of Object.entries(fields.alls)) {
    if (!(label in working) && !optional.has(label)) {
      working[label] = cloneDefault(value);
    }
  }

  const ordered: SadMap = {};
  for (const label of Object.keys(fields.alls)) {
    if (label in working) {
      ordered[label] = working[label];
    }
  }
  for (const [label, value] of Object.entries(working)) {
    if (!(label in ordered)) {
      ordered[label] = value;
    }
  }
  return ordered;
}

/** Choose protocol/version/kind defaults for semantic serder construction from SAD input. */
function resolveProtocolDefaults(
  ctor: typeof Serder,
  init: SerderSadInit,
): {
  sad: SadMap;
  proto: Protocol;
  pvrsn: Versionage;
  gvrsn: Versionage | null;
  kind: Kind;
  ilk: string | null;
  saids: SaidCodeMap;
} {
  const sad = shallowCloneSad(init.sad ?? {});
  let smelled: Smellage | null = null;
  if (typeof sad.v === "string" && sad.v.length > 0) {
    try {
      smelled = parseVersionString(sad.v);
    } catch {
      smelled = null;
    }
  }

  const proto = init.proto ?? smelled?.proto ?? ctor.Proto;
  const pvrsn = init.pvrsn ?? smelled?.pvrsn ?? ctor.PVrsn;
  const gvrsn = init.gvrsn ?? smelled?.gvrsn
    ?? (pvrsn.major >= 2 ? ctor.GVrsn : null);
  const kind = init.kind ?? smelled?.kind ?? ctor.Kind;

  const versionFields = ctor.Fields[proto]?.[versionKey(pvrsn)];
  if (!versionFields) {
    throw new SerializeError(
      `Invalid version=${versionKey(pvrsn)} for protocol=${proto}`,
    );
  }
  const defaultIlk = Object.keys(versionFields)[0] ?? "<none>";
  const ilk = init.ilk ?? (typeof sad.t === "string" ? sad.t : null)
    ?? (defaultIlk === "<none>" ? null : defaultIlk);
  const fields = getFieldDom(ctor.Fields, proto, pvrsn, ilk);
  const normalized = normalizeSadWithFieldDom(sad, fields);
  if (ilk !== null) {
    normalized.t = ilk;
  }
  normalized.v = versify({ proto, pvrsn, gvrsn, kind, size: 0 });

  const saids: SaidCodeMap = { ...(fields.saids ?? {}) };
  for (const [label, code] of Object.entries(init.saids ?? {})) {
    saids[label] = code;
  }
  for (const label of Object.keys(saids)) {
    if (label in (init.saids ?? {})) {
      continue;
    }
    const valueCode = coerceMatterCode(normalized[label]);
    if (valueCode) {
      saids[label] = valueCode;
    }
  }

  return { sad: normalized, proto, pvrsn, gvrsn, kind, ilk, saids };
}

function collectNestedGroups(
  entries: readonly GroupEntry[],
  out: CounterGroupLike[],
): void {
  for (const entry of entries) {
    if (isGroupTuple(entry)) {
      collectNestedGroups(entry, out);
      continue;
    }
    if (isCounterGroupLike(entry)) {
      out.push(entry);
      collectNestedGroups(entry.items, out);
    }
  }
}

/** Extract all top-level + nested counted groups from one parsed message. */
function collectMessageGroups(
  message: Pick<CesrFrame, "attachments">,
): CounterGroupLike[] {
  const groups: CounterGroupLike[] = [];
  for (const attachment of message.attachments) {
    groups.push(attachment);
    collectNestedGroups(attachment.items, groups);
  }
  return groups;
}

/**
 * Structured projection of parsed attachment counter-groups into structor families.
 *
 * `other` captures counted groups that are intentionally not one of the known
 * structor families (`Structor`, `Sealer`, `Blinder`, `Mediar`).
 *
 * Boundary reminder:
 * - these are transport-family projections
 * - fixed-field semantics for seal/blind/media records live separately in
 *   `structing.ts` and `disclosure.ts`
 */
export interface SerderStructorProjection {
  /** Generic counted groups preserve transport bytes without claiming aggregate semantics. */
  generic: Structor[];
  sealer: Sealer[];
  blinder: Blinder[];
  mediar: Mediar[];
  other: CounterGroupLike[];
}

interface SerderStatic {
  Protocol: Protocol | null;
  Proto: Protocol;
  PVrsn: Versionage;
  GVrsn: Versionage | null;
  Kind: Kind;
  Fields: FieldRegistry;
}

/**
 * Base Serder body class.
 *
 * KERIpy substance: Serders own both halves of the message-body contract:
 * serialization (`sad` -> `raw`) and deserialization (`raw` -> `sad`) plus
 * verification of saidive fields against the serialized body bytes.
 */
export class Serder implements CesrBody {
  static readonly Protocol: Protocol | null = null;
  static readonly Proto: Protocol = Protocols.keri;
  static readonly PVrsn: Versionage = Vrsn_1_0;
  static readonly GVrsn: Versionage | null = Vrsn_2_0;
  static readonly Kind: Kind = "JSON";
  static readonly Fields: FieldRegistry = FIELDS;

  readonly raw: Uint8Array;
  readonly kind: CesrBody["kind"];
  readonly size: number;
  readonly proto: CesrBody["proto"];
  readonly pvrsn: CesrBody["pvrsn"];
  readonly gvrsn: CesrBody["gvrsn"];
  readonly ilk: string | null;

  protected readonly _ked: SadMap | null;
  protected readonly _said: string | null;

  constructor(init: SerderInit = { makify: true }) {
    if (isHydratedInit(init)) {
      this.raw = init.raw;
      this.kind = init.smellage.kind;
      this.size = init.smellage.size;
      this.proto = init.smellage.proto;
      this.pvrsn = init.smellage.pvrsn;
      this.gvrsn = init.smellage.gvrsn;
      this.ilk = init.ilk;
      this._ked = init.ked;
      this._said = init.said;
      return;
    }

    if (isRawInit(init)) {
      const native = init.smellage ? null : reapCesrNativeBody(init.raw);
      const smellage = init.smellage ?? native?.smellage ?? smell(init.raw).smellage;
      const raw = native?.raw ?? (init.raw.length === smellage.size ? init.raw : init.raw.slice(0, smellage.size));
      const parsed = parseRawToKed(raw, smellage);
      this.raw = raw;
      this.kind = smellage.kind;
      this.size = smellage.size;
      this.proto = smellage.proto;
      this.pvrsn = smellage.pvrsn;
      this.gvrsn = smellage.gvrsn;
      this.ilk = parsed.ilk;
      this._ked = parsed.ked;
      this._said = parsed.said;
      if (init.verify ?? true) {
        this._verify();
      }
      return;
    }

    const ctor = this.constructor as typeof Serder & SerderStatic;
    const resolved = resolveProtocolDefaults(ctor, init);
    const fields = getFieldDom(
      ctor.Fields,
      resolved.proto,
      resolved.pvrsn,
      resolved.ilk,
    );
    const normalized = normalizeSadWithFieldDom(resolved.sad, fields);
    if (resolved.ilk !== null) {
      normalized.t = resolved.ilk;
    }
    normalized.v = versify({
      proto: resolved.proto,
      pvrsn: resolved.pvrsn,
      gvrsn: resolved.gvrsn,
      kind: resolved.kind,
      size: 0,
    });

    const actual = init.makify ?? false
      ? resolved.proto === Protocols.acdc
        ? computeAcdcSad(normalized, {
          kind: resolved.kind,
          pvrsn: resolved.pvrsn,
          saids: resolved.saids,
          compactify: init.compactify ?? false,
        })
        : Saider.saidifyFields(normalized, {
          kind: resolved.kind,
          saids: resolved.saids,
          digest: Diger.digest,
        })
      : (() => {
        const existing = shallowCloneSad(normalized);
        const { raw } = sizeify(existing, resolved.kind);
        return { sad: existing, raw, saiders: {} as Record<string, Saider> };
      })();
    const smellage = resolved.kind === Kinds.cesr
      ? nativeSmellage(
        resolved.proto,
        resolved.pvrsn,
        resolved.gvrsn,
        actual.raw.length,
      )
      : smell(actual.raw).smellage;

    this.raw = actual.raw;
    this.kind = smellage.kind;
    this.size = smellage.size;
    this.proto = smellage.proto;
    this.pvrsn = smellage.pvrsn;
    this.gvrsn = smellage.gvrsn;
    this.ilk = typeof actual.sad.t === "string" ? actual.sad.t : resolved.ilk;
    this._ked = actual.sad;
    this._said = typeof actual.sad.d === "string" ? actual.sad.d : null;

    if (init.verify ?? true) {
      this._verify();
    }
  }

  get ked(): SadMap | null {
    return this._ked;
  }

  get sad(): SadMap | null {
    return this._ked ? shallowCloneSad(this._ked) : null;
  }

  get verstr(): string | null {
    return this._ked && typeof this._ked.v === "string" ? this._ked.v : null;
  }

  /** CESR message-universal genus code backing this serder's native framing. */
  get genus(): string {
    return MESSAGE_GENUS_BY_PROTOCOL[this.proto];
  }

  get protocol(): Protocol {
    return this.proto;
  }

  /**
   * Message-universal counter codex selected by the serder's genus version.
   *
   * This mirrors KERIpy's `serder.mucodes`: native body-group parsing and emit
   * use the latest compatible counter table for the active genus major/minor.
   * Non-native legacy messages without `gvrsn` do not have a meaningful
   * message-universal codex, so this accessor rejects that misuse explicitly.
   */
  get mucodes(): CounterCodex {
    if (!this.gvrsn) {
      throw new DeserializeError("mucodes requires a CESR genus version.");
    }
    return resolveMUDex(this.gvrsn);
  }

  get said(): string | null {
    if (
      this._ked
      && this.ilk !== null
      && Object.keys(
          getFieldDom(
            (this.constructor as typeof Serder & SerderStatic).Fields,
            this.proto,
            this.pvrsn,
            this.ilk,
          ).saids ?? {},
        ).length === 0
      && typeof this._ked.d === "string"
    ) {
      return this._ked.d;
    }
    return this._said;
  }

  get saidb(): Uint8Array | null {
    return this.said ? b(this.said) : null;
  }

  get stamp(): string | null {
    return this._ked && typeof this._ked.dt === "string" ? this._ked.dt : null;
  }

  /** True when this body belongs to KERI protocol domain. */
  get isKeri(): boolean {
    return this.proto === Protocols.keri;
  }

  /** True when this body belongs to ACDC protocol domain. */
  get isAcdc(): boolean {
    return this.proto === Protocols.acdc;
  }

  verify(): boolean {
    try {
      this._verify();
      return true;
    } catch {
      return false;
    }
  }

  protected _verify(): void {
    const ctor = this.constructor as typeof Serder & SerderStatic;
    const { saids, ked } = validateSadAgainstFieldDom(ctor, this);
    const working = shallowCloneSad(ked);
    const actual = Saider.saidifyFields(working, {
      kind: this.kind,
      saids,
      digest: Diger.digest,
    });

    if (t(actual.raw) !== t(this.raw)) {
      throw new DeserializeError("Invalid round trip of SAD against raw.");
    }

    const actualSmellage = this.kind === Kinds.cesr
      ? nativeSmellage(this.proto, this.pvrsn, this.gvrsn, actual.raw.length)
      : smell(actual.raw).smellage;
    if (actualSmellage.proto !== this.proto) {
      throw new DeserializeError("Inconsistent protocol after verification.");
    }
    if (
      actualSmellage.pvrsn.major !== this.pvrsn.major
      || actualSmellage.pvrsn.minor !== this.pvrsn.minor
    ) {
      throw new DeserializeError(
        "Inconsistent protocol version after verification.",
      );
    }
    if (actualSmellage.kind !== this.kind) {
      throw new DeserializeError(
        "Inconsistent serialization kind after verification.",
      );
    }
    if (actualSmellage.size !== this.size || actual.raw.length !== this.size) {
      throw new DeserializeError(
        "Inconsistent serialized size after verification.",
      );
    }
    if (
      (actualSmellage.gvrsn?.major ?? -1) !== (this.gvrsn?.major ?? -1)
      || (actualSmellage.gvrsn?.minor ?? -1) !== (this.gvrsn?.minor ?? -1)
    ) {
      throw new DeserializeError(
        "Inconsistent genus version after verification.",
      );
    }
  }

  compare(said?: string | Uint8Array): boolean {
    if (!said || !this.saidb) {
      throw new DeserializeError("Uncomparable saids.");
    }
    const other = typeof said === "string" ? b(said) : said;
    return t(other) === t(this.saidb);
  }

  pretty(opts: { size?: number } = {}): string {
    const pretty = JSON.stringify(this._ked, null, 1);
    return opts.size ? pretty.slice(0, opts.size) : pretty;
  }

  /**
   * Project counted attachment groups into structor subclasses.
   *
   * This keeps Serder + attachment processing cohesive for consumers that
   * immediately need typed structor families after frame parsing.
   */
  projectStructors(
    message: Pick<CesrFrame, "attachments">,
  ): SerderStructorProjection {
    const groups = collectMessageGroups(message);
    const projection: SerderStructorProjection = {
      generic: [],
      sealer: [],
      blinder: [],
      mediar: [],
      other: [],
    };

    for (const group of groups) {
      if (isSealerCode(group.code)) {
        projection.sealer.push(Sealer.fromGroup(group));
        continue;
      }
      if (isBlinderCode(group.code)) {
        projection.blinder.push(Blinder.fromGroup(group));
        continue;
      }
      if (isMediarCode(group.code)) {
        projection.mediar.push(Mediar.fromGroup(group));
        continue;
      }
      if (AGGOR_CODES.has(group.code)) {
        projection.generic.push(Structor.fromGroup(group));
        continue;
      }
      projection.other.push(group);
    }
    return projection;
  }
}

/** KERI-protocol Serder subtype (`proto=KERI`). */
export class SerderKERI extends Serder {
  static override readonly Protocol: Protocol = Protocols.keri;
  static override readonly Proto: Protocol = Protocols.keri;

  constructor(init: SerderInit = { makify: true }) {
    super(init);
    if (!this.isKeri) {
      throw new DeserializeError(
        `Expected KERI protocol serder, got ${this.proto}`,
      );
    }
  }

  protected override _verify(): void {
    super._verify();

    const sad = this.ked;
    if (!sad) {
      throw new DeserializeError("Missing decoded KERI SAD.");
    }

    const allowedKeys = Object.keys(
      getFieldDom(FIELDS, this.proto, this.pvrsn, this.ilk).alls,
    );
    const actualKeys = Object.keys(sad);
    if (allowedKeys.join("|") !== actualKeys.join("|")) {
      throw new DeserializeError(
        `Invalid top level field list. Expected ${allowedKeys.join(",")} got ${actualKeys.join(",")}.`,
      );
    }

    const pre = this.pre;
    if (pre && PREFIX_CODES.has(coerceMatterCode(pre) ?? "")) {
      const code = coerceMatterCode(pre)!;
      if (this.ilk === Ilks.dip && !DIGEST_CODES.has(code)) {
        throw new DeserializeError(
          `Delegated inception requires digestive prefix code, got ${code}.`,
        );
      }
      if (this.ilk === Ilks.icp || this.ilk === Ilks.dip) {
        if (NON_DIGEST_PREFIX_CODES.has(code)) {
          if (this.keys.length !== 1) {
            throw new DeserializeError(
              `Non-digestive prefix ${code} requires exactly one key.`,
            );
          }
          if (this.tholder?.num !== 1n || this.tholder.weighted) {
            throw new DeserializeError(
              `Non-digestive prefix ${code} requires signing threshold 1.`,
            );
          }
          if (pre !== this.keys[0]) {
            throw new DeserializeError(
              `Non-digestive prefix ${code} must equal the zeroth key.`,
            );
          }
        }

        if (NON_TRANSFERABLE_CODES.has(code)) {
          if (this.ndigs.length > 0) {
            throw new DeserializeError(
              `Non-transferable prefix ${code} requires empty nxt digests.`,
            );
          }
          if (this.backs.length > 0) {
            throw new DeserializeError(
              `Non-transferable prefix ${code} requires no backers.`,
            );
          }
          if (this.seals.length > 0) {
            throw new DeserializeError(
              `Non-transferable prefix ${code} requires no seals/data.`,
            );
          }
        }
      }
    }

    if (this.ilk === Ilks.dip && this.delpre) {
      const delCode = coerceMatterCode(this.delpre);
      if (
        !delCode || !PREFIX_CODES.has(delCode) || !DIGEST_CODES.has(delCode)
      ) {
        throw new DeserializeError(
          `Invalid delegator/delegate prefix code=${String(delCode)}.`,
        );
      }
    }
  }

  get estive(): boolean {
    return KERI_ESTABLISHMENT_ILKS.has(this.ilk ?? "");
  }

  get pre(): string | null {
    return this.ked && typeof this.ked.i === "string" ? this.ked.i : null;
  }

  get preb(): Uint8Array | null {
    return this.pre ? b(this.pre) : null;
  }

  get sner(): NumberPrimitive | null {
    return makeNumberPrimitive(this.ked && typeof this.ked.s === "string" ? this.ked.s : null);
  }

  get sn(): number | null {
    return this.sner ? Number(this.sner.num) : null;
  }

  get snh(): string | null {
    return this.sner?.numh ?? null;
  }

  /**
   * Raw top-level `a` field from the decoded KERI SAD.
   *
   * Do not assume this is always a seal list. KERI reuses `a` for multiple
   * semantic roles, which is why typed seal projection is exposed separately.
   */
  get a(): unknown {
    return this.ked?.a;
  }

  /**
   * Raw KERI `a` list as decoded from the SAD.
   *
   * This accessor intentionally stays raw for KERIpy parity. The same label `a`
   * is used in KERI for more than one semantic purpose, so eager typing here
   * would conflate raw SAD decoding with higher-level interpretation.
   */
  get seals(): unknown[] {
    return Array.isArray(this.ked?.a) ? [...this.ked.a] : [];
  }

  /**
   * Typed seal projection built from raw KERI `a` SAD entries.
   *
   * Boundary rule:
   * - `seals` stays raw and untyped for KERIpy parity
   * - `sealRecords` is the explicit semantic projection and therefore rejects
   *   malformed or unknown seal dictionaries instead of silently skipping them
   */
  get sealRecords(): SealRecord[] {
    return this.seals.map((seal, index) => parseSealRecord(seal, index));
  }

  /**
   * Narrow `sealRecords` to event-style seals used for anchoring and delegation.
   *
   * Use this when the caller needs semantic seal fields (`i`, `s`, `d`) instead
   * of raw `a` dictionaries.
   */
  get eventSeals(): SealEvent[] {
    return this.sealRecords.filter(isSealEventRecord);
  }

  get traits(): string[] {
    return Array.isArray(this.ked?.c) ? this.ked.c.filter((value): value is string => typeof value === "string") : [];
  }

  get tholder(): Tholder | null {
    return makeThreshold(this.ked?.kt ?? null);
  }

  get keys(): string[] {
    return Array.isArray(this.ked?.k) ? this.ked.k.filter((value): value is string => typeof value === "string") : [];
  }

  get verfers(): Verfer[] {
    return this.keys.map((key) => new Verfer({ qb64: key }));
  }

  get ndigs(): string[] {
    return Array.isArray(this.ked?.n) ? this.ked.n.filter((value): value is string => typeof value === "string") : [];
  }

  get ntholder(): Tholder | null {
    return makeThreshold(this.ked?.nt ?? null);
  }

  get ndigers(): Diger[] {
    return this.ndigs.map((dig) => new Diger({ qb64: dig }));
  }

  get bner(): NumberPrimitive | null {
    return makeNumberPrimitive(
      this.ked
        && (typeof this.ked.bt === "string" || typeof this.ked.bt === "number"
          || typeof this.ked.bt === "bigint")
        ? this.ked.bt
        : null,
    );
  }

  get bn(): number | null {
    return this.bner ? Number(this.bner.num) : null;
  }

  get backs(): string[] {
    return Array.isArray(this.ked?.b) ? this.ked.b.filter((value): value is string => typeof value === "string") : [];
  }

  get berfers(): Verfer[] {
    return this.backs.map((back) => new Verfer({ qb64: back }));
  }

  get prior(): string | null {
    return this.ked && typeof this.ked.p === "string" ? this.ked.p : null;
  }

  get priorb(): Uint8Array | null {
    return this.prior ? b(this.prior) : null;
  }

  get cuts(): string[] {
    return Array.isArray(this.ked?.br) ? this.ked.br.filter((value): value is string => typeof value === "string") : [];
  }

  get adds(): string[] {
    return Array.isArray(this.ked?.ba) ? this.ked.ba.filter((value): value is string => typeof value === "string") : [];
  }

  get delpre(): string | null {
    return this.ked && typeof this.ked.di === "string" ? this.ked.di : null;
  }

  get delpreb(): Uint8Array | null {
    return this.delpre ? b(this.delpre) : null;
  }

  get route(): string | null {
    return this.ked && typeof this.ked.r === "string" ? this.ked.r : null;
  }

  get uuid(): string | null {
    const uuid = this.ked && typeof this.ked.u === "string" ? this.ked.u : null;
    if (uuid === null && this.pvrsn.major < 2 && this.pvrsn.minor < 1 && this.ilk === Ilks.vcp) {
      return this.ked && typeof this.ked.n === "string" ? this.ked.n : null;
    }
    return uuid;
  }

  get nonce(): string | null {
    return this.uuid;
  }
}

/** ACDC-protocol Serder subtype (`proto=ACDC`). */
export class SerderACDC extends Serder {
  static override readonly Protocol: Protocol = Protocols.acdc;
  static override readonly Proto: Protocol = Protocols.acdc;

  constructor(init: SerderInit = { makify: true }) {
    super(init);
    if (!this.isAcdc) {
      throw new DeserializeError(
        `Expected ACDC protocol serder, got ${this.proto}`,
      );
    }
  }

  protected override _verify(): void {
    const ctor = this.constructor as typeof Serder & SerderStatic;
    const { ked, saids } = validateSadAgainstFieldDom(ctor, this);
    const actual = computeAcdcSad(shallowCloneSad(ked), {
      kind: this.kind,
      pvrsn: this.pvrsn,
      saids,
      compactify: false,
      verifySections: true,
    });

    if (typeof ked.d !== "string" || actual.sad.d !== ked.d) {
      throw new DeserializeError("Invalid compact-form ACDC SAID.");
    }

    const serialized = shallowCloneSad(ked);
    const { raw } = sizeify(serialized, this.kind);
    if (t(raw) !== t(this.raw)) {
      throw new DeserializeError("Invalid ACDC raw serialization against SAD.");
    }

    if (
      this.ilk === null
      || ACDC_SAIDIVE_TOP_LEVEL_ILKS.has(this.ilk)
    ) {
      const issuer = this.issuer;
      if (!issuer) {
        throw new DeserializeError("Invalid issuer AID.");
      }
      const code = coerceMatterCode(issuer);
      if (!code || !PREFIX_CODES.has(code)) {
        throw new DeserializeError(`Invalid issuer AID code=${String(code)}.`);
      }
    }
  }

  get uuid(): string | null {
    return this.ked && typeof this.ked.u === "string" ? this.ked.u : null;
  }

  get uuidb(): Uint8Array | null {
    return this.uuid ? b(this.uuid) : null;
  }

  get issuer(): string | null {
    return this.ked && typeof this.ked.i === "string" ? this.ked.i : null;
  }

  get issuerb(): Uint8Array | null {
    return this.issuer ? b(this.issuer) : null;
  }

  get regid(): string | null {
    if (!this.ked) {
      return null;
    }
    if (this.pvrsn.major === 1) {
      return typeof this.ked.ri === "string" ? this.ked.ri : null;
    }
    return typeof this.ked.rd === "string" ? this.ked.rd : null;
  }

  get regidb(): Uint8Array | null {
    return this.regid ? b(this.regid) : null;
  }

  get schema(): unknown {
    return this.ked?.s;
  }

  get attrib(): unknown {
    return this.ked?.a;
  }

  /** Recipient disclosed by attributes or the first aggregate member; commitments hide it. */
  get issuee(): string | null {
    const aggregate = this.aggreg;
    const section = this.attrib ?? (Array.isArray(aggregate) ? aggregate[1] : null);
    return isPlainSadObject(section) && typeof section.i === "string" ? section.i : null;
  }

  /** Qualified recipient bytes when the credential discloses its issuee. */
  get issueeb(): Uint8Array | null {
    const issuee = this.issuee;
    return issuee === null ? null : b(issuee);
  }

  get aggreg(): unknown {
    return this.ked?.A;
  }

  get edge(): unknown {
    return this.ked?.e;
  }

  get rule(): unknown {
    return this.ked?.r;
  }
}

/**
 * Parse one raw Serder body and hydrate protocol-specific Serder subclasses.
 * The optional observer preserves unexpected decoder-failure provenance for stream owners.
 */
export function parseSerder(
  raw: Uint8Array,
  smellage: Smellage,
  onDecodeFailure?: (error: unknown) => void,
): Serder {
  const { ked, ilk, said } = parseRawToKed(raw, smellage, onDecodeFailure);
  const init: SerderHydratedInit = {
    raw,
    smellage,
    ked,
    ilk,
    said,
  };

  if (smellage.proto === Protocols.keri) {
    return new SerderKERI(init);
  }
  if (smellage.proto === Protocols.acdc) {
    return new SerderACDC(init);
  }
  return new Serder(init);
}
