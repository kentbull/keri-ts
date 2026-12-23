/** KRAM cache selection and safe, receiver-clocked configuration transitions. */
import { intToB64, SerderKERI } from "cesr-ts";
import type { Baser } from "../../db/basing.ts";
import { timestampMicros } from "../../time/mod.ts";
import { HUMAN_WAIT_MS } from "../due.ts";
import { CacheTypeRecord, type CacheTypeRecordShape } from "../records.ts";

/** Millisecond drift, acceptance and pruning windows in frozen-reference order. */
export type KramWindows = readonly [number, number, number, number, number, number, number];
/** Version, optional message type and optional route prefix exempted from KRAM. */
export type KramExemption = readonly [readonly [number, number], string, string];
/** Explicit optional intake configuration; exemptions do not deny sender processing. */
export interface KramConfig {
  enabled?: boolean;
  denials?: readonly KramExemption[];
  caches?: Readonly<Record<string, KramWindows>>;
}
/** The routes on which an IPEX exchange may be opened, by an `xip`. */
const IPEX_OPENERS = ["/ipex/apply", "/ipex/offer", "/ipex/grant"];
/** The routes on which an IPEX exchange may be answered, by an `exn`. */
const IPEX_ANSWERS = ["/ipex/offer", "/ipex/agree", "/ipex/grant", "/ipex/admit", "/ipex/spurn"];

/**
 * A cache configuration of `catchall` plus one row for each IPEX message, whose exchange may last seven days.
 *
 * A person decides on each of these messages, so the exchange gets the time every other wait for a person gets
 * ({@link HUMAN_WAIT_MS}). Only the exchange windows `xl` and `pxl` differ from `catchall`, and a longer one there is
 * kept. Each message must still arrive within `sl` or `ll` of its own date, so replay protection is unchanged. The DH
 * and Unblind queries and replies belong to no KRAM exchange and stay under `catchall`.
 */
export function withIpexExchangeWindows(catchall: KramWindows): NonNullable<KramConfig["caches"]> {
  const [d, sl, ll, xl, psl, pll, pxl] = catchall;
  const ipex: KramWindows = Object.freeze(
    [d, sl, ll, Math.max(xl, HUMAN_WAIT_MS), psl, pll, Math.max(pxl, HUMAN_WAIT_MS)] as const,
  );
  const caches: Record<string, KramWindows> = { "~": catchall };
  for (const route of IPEX_OPENERS) caches[`xip.R.${route}`] = ipex;
  for (const route of IPEX_ANSWERS) caches[`exn.R.${route}`] = ipex;
  return Object.freeze(caches);
}

/**
 * Windows an enabled policy uses when no caches are configured, in milliseconds `[d, sl, ll, xl, psl, pll, pxl]`: a
 * catchall row (1 s drift, 5 s single-key, 60 s multi-key and 5 min exchange acceptance, pruned no earlier than they
 * expire) and the seven-day IPEX rows of {@link withIpexExchangeWindows}. KERIpy defines no built-in windows and
 * requires `kram.caches` in configuration; the catchall values are the ones its own tests and the keri-ts interop
 * suites use. Caches a host configures replace all of these rows.
 */
export const DEFAULT_KRAM_CACHES: NonNullable<KramConfig["caches"]> = withIpexExchangeWindows(
  Object.freeze([1000, 5000, 60000, 300000, 5000, 60000, 300000] as const),
);
/** Checked cache values; transitional acceptance windows may temporarily be zero. */
export type KramCacheType = Required<CacheTypeRecordShape>;
/** Receiver-clocked acceptance expansion that survives a database reopen. */
interface PendingWindows {
  start: number;
  delta: number;
  windows: KramWindows;
}
/** Private policy metadata, distinct from interoperable ctyp. records. */
interface PolicyState {
  caches: Record<string, KramWindows>;
  pending: Record<string, PendingWindows>;
}
/** Only this key owns the policy transition metadata in the existing settings table. */
const policyKey = "kram-policy";

/** The stored cache type for exact route, then message type, then the catchall; null when none is configured. */
function storedCacheType(db: Baser, ilk: string, route: string | null): KramCacheType | null {
  const record = (route ? db.ctyp.get(`${ilk}.R.${route}`) : null) ?? db.ctyp.get(ilk) ?? db.ctyp.get("~");
  if (!record) return null;
  const [d, sl, ll, xl, psl, pll, pxl] = values(record);
  return { d, sl, ll, xl, psl, pll, pxl };
}

/**
 * How long a single-key query on `route` stays timely under the windows this store was configured with, in
 * milliseconds: the single-key lag. A sender uses its own windows as the estimate of its peer's, as KERIpy's
 * `Unblind.requery` does. Null when this store has no KRAM cache types (KRAM never ran on it).
 */
export function singleKeyQueryWindow(db: Baser, route: string): number | null {
  return storedCacheType(db, "qry", route)?.sl ?? null;
}

/**
 * How long a multi-key (group threshold) query on `route` stays timely under the windows this store was configured
 * with, in milliseconds: the multi-key lag. A group sender uses its own windows as the estimate of its peer's, as
 * {@link singleKeyQueryWindow} does. Null when this store has no KRAM cache types (KRAM never ran on it).
 */
export function multiKeyQueryWindow(db: Baser, route: string): number | null {
  return storedCacheType(db, "qry", route)?.ll ?? null;
}

/**
 * How far the clock of a message's sender may differ from the receiver's under the windows this store was configured
 * with, in milliseconds: the drift `d`. Zero when this store has no KRAM cache types (KRAM never ran on it).
 */
export function clockDrift(db: Baser, ilk: string, route: string | null): number {
  return storedCacheType(db, ilk, route)?.d ?? 0;
}

/** What decides whether a query is timely. */
export interface QueryDate {
  route: string;
  stamp: string | null;
  isMultiKey: boolean;
  /** Whether the receiver judged the age of the query itself; see `KramAllowance`. */
  hasOwnWindow: boolean;
}

/**
 * Whether a query dated `stamp` is timely at `now` (epoch ms) under the windows this store was configured with, for a
 * sender with one key or with several. The rule KRAM applies to a query it has not seen, for a caller that cannot let
 * KRAM judge it yet. False when this store has no KRAM cache types.
 */
export function isTimelyQuery(
  db: Baser,
  { route, stamp, isMultiKey, hasOwnWindow }: QueryDate,
  now: number,
): boolean {
  const type = storedCacheType(db, "qry", route), micros = timestampMicros(stamp ?? undefined);
  if (!type || micros === null) return false;
  const lag = isMultiKey ? type.ll : type.sl, receipt = BigInt(now) * 1000n;
  const isTooEarly = micros > receipt + BigInt(type.d) * 1000n;
  const isTooLate = micros < receipt - BigInt(type.d + lag) * 1000n;
  return !isTooEarly && (hasOwnWindow || !isTooLate);
}

/**
 * How long an exchange of a message of `ilk` on `route` stays open after its opener under the windows this store
 * is configured with now, in milliseconds: the exchange lag `xl`. Null when this store has no KRAM cache types
 * (KRAM never ran on it).
 */
export function exchangeWindow(db: Baser, ilk: string, route: string | null): number | null {
  return storedCacheType(db, ilk, route)?.xl ?? null;
}

/** Validate caller configuration before any durable policy mutation. */
function windows(value: unknown, transitional = false): KramWindows {
  if (!Array.isArray(value) || value.length !== 7 || value.some((v) => !Number.isSafeInteger(v) || v < 0)) {
    throw new RangeError("KRAM windows must contain seven nonnegative safe integers");
  }
  const [d, sl, ll, xl, psl, pll, pxl] = value as number[];
  if ((!transitional && sl === 0) || sl > ll || ll > xl || psl < sl || pll < ll || pxl < xl) {
    throw new RangeError("Invalid KRAM acceptance/pruning windows");
  }
  return [d, sl, ll, xl, psl, pll, pxl];
}
/** Normalize one stored record without treating corrupt metadata as remote refusal. */
function values(record: CacheTypeRecord): KramWindows {
  try {
    return windows([record.d, record.sl, record.ll, record.xl, record.psl, record.pll, record.pxl], true);
  } catch (cause) {
    throw new Error("Corrupt KRAM cache type", { cause });
  }
}
/** Build a canonical interoperable cache-type record. */
function cacheRecord([d, sl, ll, xl, psl, pll, pxl]: KramWindows): CacheTypeRecord {
  return new CacheTypeRecord({ d, sl, ll, xl, psl, pll, pxl });
}
/** Project the exact/type/catchall semantic coverage used by the frozen reference. */
function pattern(key: string): readonly [string, string] {
  if (key === "~") return ["ANY", "ANY"];
  const separator = key.indexOf(".R.");
  return separator < 0 ? [key, "ANY"] : [key.slice(0, separator), key.slice(separator + 3)];
}
/** Determine whether one cache expression covers another semantic pattern. */
function covers(key: string, target: readonly [string, string]): boolean {
  const [type, route] = pattern(key);
  return (type === "ANY" || type === target[0]) && (route === "ANY" || route === target[1]);
}
/** Compare sets without relying on object insertion order. */
function sameKeys(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((key) => right.includes(key));
}
/** Validate the named cache expressions and copy caller-owned tuples. */
function configuration(caches: KramConfig["caches"]): Record<string, KramWindows> {
  const result: Record<string, KramWindows> = {};
  for (const [key, value] of Object.entries(caches ?? {})) {
    if (key !== "~" && !/^[a-z]{3}(?:\.R\..+)?$/.test(key)) throw new RangeError("Invalid KRAM cache expression");
    result[key] = windows(value);
  }
  return result;
}

/** Decode persisted transitions; corrupt local policy is never a remote refusal. */
function policyState(stored: string, db: Baser): PolicyState {
  try {
    const state = JSON.parse(stored) as PolicyState;
    state.caches = configuration(state.caches);
    if (!state.pending || typeof state.pending !== "object" || Array.isArray(state.pending)) {
      throw new Error("pending");
    }
    for (const [key, entry] of Object.entries(state.pending)) {
      if (
        !Object.hasOwn(state.caches, key) || !Number.isSafeInteger(entry.start)
        || !Number.isSafeInteger(entry.delta) || entry.delta < 0
      ) throw new Error("pending window");
      entry.windows = windows(entry.windows);
    }
    for (const key of Object.keys(state.caches)) {
      const record = db.ctyp.get(key);
      if (!record) throw new Error("Missing persisted KRAM cache type");
      values(record);
    }
    return state;
  } catch (cause) {
    throw new Error("Corrupt KRAM policy metadata", { cause });
  }
}

/** OOBI endpoint replies rely on BADA acceptance rather than KRAM replay protection (KERIpy `OobiDenials`). */
const OOBI_EXEMPTIONS: readonly KramExemption[] = [[[2, 0], "rpy", "/end/role"], [[2, 0], "rpy", "/loc/scheme"]];

/**
 * Whether `serder` is a key state notice (`/ksn/{attester}`) that another identifier than its sender signs.
 *
 * A witness, or another attester, answers a `ksn` query about a subject with a reply that names the subject in `i`. KRAM
 * authenticates `i`, so it would refuse every such answer. `Kevery` verifies the attester's signature and refuses a notice
 * behind the accepted KEL, but not one it had before: a reader for whom an old notice is dangerous checks its date, as
 * `PeerKeyState` does. A subject's notice about itself is authenticated here like any reply.
 */
function isAttestedByOther(serder: SerderKERI): boolean {
  const [, route, attester] = (serder.route ?? "").split("/");
  return serder.ilk === "rpy" && route === "ksn" && attester !== serder.pre;
}

/**
 * Store-and-forward routes whose copy is correct whenever it arrives, so a late
 * mailbox fetch must not fall outside a KRAM window (KERIpy
 * `StoreForwardDenials`). Their own acceptance model replaces replay protection:
 * the exchange store is keyed by SAID, the handler ignores a stored SAID that is
 * escrowed or already retained, every copy is fully re-authorized against
 * current KEL/TEL state and its root reproduced before automatic retention, and
 * a retained root is immutable.
 */
const STORE_FORWARD_EXEMPTIONS: readonly KramExemption[] = [[[2, 0], "exn", "/registry/root"]];

/**
 * Own finite cache configuration and exemption policy, reusing Baser.ctyp.
 * Persist staged acceptance expansions so restart cannot reopen an old window.
 * Reconfiguration uses active windows, including during an earlier expansion.
 */
export class KramPolicy {
  readonly db: Baser;
  readonly enabled: boolean;
  private readonly exemptions: readonly string[];
  private state: PolicyState;
  private storedState: string | null;
  private readonly now: () => number;

  constructor(db: Baser, config: KramConfig = {}, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
    this.enabled = config.enabled ?? false;
    const denials: readonly KramExemption[] = [
      ...(config.denials ?? []),
      ...(this.enabled ? [...OOBI_EXEMPTIONS, ...STORE_FORWARD_EXEMPTIONS] : []),
    ];
    this.exemptions = denials.map(([version, type, route]) => {
      if (
        version.length !== 2 || version.some((v) => !Number.isSafeInteger(v) || v < 0)
        || version[0] >= 64 || version[1] >= 4096 || typeof type !== "string" || typeof route !== "string"
      ) throw new RangeError("Invalid KRAM exemption");
      return [intToB64(version[0], 1) + intToB64(version[1], 2), ...(type ? [type] : []), ...(route ? [route] : [])]
        .join(".") + (route ? "" : ".");
    });
    const requested = configuration(config.caches ?? (this.enabled ? DEFAULT_KRAM_CACHES : undefined));
    const stored = db.hbys.get(policyKey);
    this.storedState = stored;
    if (stored !== null) {
      this.state = policyState(stored, db);
      if (!Object.keys(this.state.caches).length && Object.keys(requested).length) {
        // A store first opened without caches (KRAM off) has no rows to protect: install the windows directly.
        this.state = { caches: requested, pending: {} };
        this.commit(() => {
          for (const [key, tuple] of Object.entries(requested)) db.ctyp.pin(key, cacheRecord(tuple));
        });
        return;
      }
      const identical = sameKeys(Object.keys(requested), Object.keys(this.state.caches))
        && Object.keys(requested).every((key) => requested[key].every((v, i) => v === this.state.caches[key][i]));
      if (config.caches !== undefined && !identical) this.change(requested);
    } else {
      this.state = { caches: requested, pending: {} };
      this.commit(() => {
        for (const [key, tuple] of Object.entries(requested)) db.ctyp.pin(key, cacheRecord(tuple));
      });
    }
  }

  /** Exemptions bypass only KRAM; sender policy and downstream verification still apply. */
  exempts(serder: SerderKERI): boolean {
    if (!this.enabled || isAttestedByOther(serder)) return true;
    const vector = `${intToB64(serder.pvrsn.major, 1)}${intToB64(serder.pvrsn.minor, 2)}.${serder.ilk}.${serder.route}`;
    return this.exemptions.some((denial) => vector.startsWith(denial));
  }

  /** Select exact route, message type, then catchall; absence is a configuration failure. */
  cacheType(ilk: string, route: string | null): KramCacheType {
    const type = storedCacheType(this.db, ilk, route);
    if (!type) throw new Error("No KRAM cache type for message");
    return type;
  }

  /** Stage expansions and reject coverage holes before changing interoperable rows. */
  change(caches: KramConfig["caches"], override?: number): void {
    const next = configuration(caches);
    if (override !== undefined && (!Number.isSafeInteger(override) || override <= 0)) {
      throw new RangeError("Invalid KRAM transition delay");
    }
    this.refresh();
    const oldKeys = Object.keys(this.state.caches), newKeys = Object.keys(next);
    for (const key of oldKeys) {
      if (!newKeys.some((candidate) => covers(candidate, pattern(key)))) {
        throw new RangeError("KRAM configuration creates a coverage hole");
      }
    }
    this.reconcile();
    const active: Record<string, KramWindows> = {};
    for (const key of oldKeys) {
      const record = this.db.ctyp.get(key);
      if (!record) throw new Error("Missing KRAM cache type during reconfiguration");
      active[key] = values(record);
    }
    let coverageDelay = 0;
    for (const key of new Set([...oldKeys, ...newKeys])) {
      const target = pattern(key);
      const introduced = !oldKeys.some((candidate) =>
        pattern(candidate)[0] === target[0] && pattern(candidate)[1] === target[1]
      );
      const before = introduced ? [] : oldKeys.filter((candidate) => covers(candidate, target));
      const after = newKeys.filter((candidate) => covers(candidate, target));
      if (!sameKeys(before, after) && after.length) {
        const oldShort = before.length ? Math.min(...before.map((key) => active[key][1])) : 0;
        coverageDelay = Math.max(coverageDelay, Math.min(...after.map((key) => next[key][1])) - oldShort);
      }
    }
    const pending: Record<string, PendingWindows> = {};
    const rows: Record<string, KramWindows> = {};
    const start = this.now();
    if (!Number.isSafeInteger(start)) throw new Error("Invalid KRAM receiver clock");
    for (const [key, tuple] of Object.entries(next)) {
      const previous = active[key];
      const decreases = previous && tuple.slice(1).every((v, i) => v <= previous[i + 1]);
      if (decreases) rows[key] = [previous[0], ...tuple.slice(1)] as unknown as KramWindows;
      else {
        const delay = override
          ?? Math.max(coverageDelay, previous ? Math.max(0, ...[1, 2, 3].map((i) => tuple[i] - previous[i])) : 0);
        if (!delay) rows[key] = [previous?.[0] ?? tuple[0], ...tuple.slice(1)] as unknown as KramWindows;
        else {
          pending[key] = { start, delta: delay, windows: tuple };
          const sl = previous?.[1] ?? (oldKeys.length ? Math.min(...oldKeys.map((key) => active[key][1])) : 0);
          const ll = previous?.[2] ?? (oldKeys.length ? Math.min(...oldKeys.map((key) => active[key][2])) : 0);
          const xl = previous?.[3] ?? (oldKeys.length ? Math.min(...oldKeys.map((key) => active[key][3])) : 0);
          rows[key] = [
            previous?.[0] ?? tuple[0],
            sl,
            ll,
            xl,
            Math.max(tuple[4], sl),
            Math.max(tuple[5], ll),
            Math.max(tuple[6], xl),
          ];
        }
      }
    }
    const prior = this.state;
    this.state = { caches: next, pending };
    try {
      this.commit(() => {
        for (const key of oldKeys) if (!Object.hasOwn(next, key)) this.db.ctyp.rem(key);
        for (const [key, tuple] of Object.entries(rows)) this.db.ctyp.pin(key, cacheRecord(tuple));
      });
    } catch (error) {
      this.state = prior;
      throw error;
    }
  }

  /** Complete elapsed expansions without changing each cache's creation-time drift. */
  reconcile(): void {
    this.refresh();
    const ready = Object.entries(this.state.pending).filter(([, entry]) => this.now() - entry.start >= entry.delta);
    if (!ready.length) return;
    const prior = this.state;
    this.state = { caches: prior.caches, pending: { ...prior.pending } };
    for (const [key] of ready) delete this.state.pending[key];
    try {
      this.commit(() => {
        for (const [key, entry] of ready) {
          const current = this.db.ctyp.get(key);
          if (!current) throw new Error("Missing KRAM cache type during reconciliation");
          const tuple = values(current);
          this.db.ctyp.pin(
            key,
            cacheRecord([tuple[0], entry.windows[1], entry.windows[2], entry.windows[3], tuple[4], tuple[5], tuple[6]]),
          );
        }
      });
    } catch (error) {
      this.state = prior;
      throw error;
    }
  }

  /** Observe another policy owner's completed or superseding transition. */
  private refresh(): void {
    const stored = this.db.hbys.get(policyKey);
    if (stored === this.storedState) return;
    if (stored === null) throw new Error("Missing persisted KRAM policy metadata");
    this.state = policyState(stored, this.db);
    this.storedState = stored;
  }

  /** Publish policy rows and their restart-safe transition metadata atomically. */
  private commit(mutate: () => void): void {
    if (!this.db.opened) throw new Error("KRAM policy database is closed");
    const next = JSON.stringify(this.state);
    this.db.transaction(() => {
      if (this.db.hbys.get(policyKey) !== this.storedState) throw new Error("KRAM policy changed during transition");
      mutate();
      this.db.hbys.pin(policyKey, next);
    });
    this.storedState = next;
  }
}
