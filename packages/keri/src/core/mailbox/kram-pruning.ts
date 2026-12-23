/** Internal finite cache maintenance; each batch releases read cursors before writes. */
import { b } from "cesr-ts";
import type { Baser } from "../../db/basing.ts";
import type { Table } from "../../db/core/dber.ts";
import { removeKramFactors } from "../../db/mailbox/kram-factors.ts";
import { timestampMicros } from "../../time/mod.ts";
import { earliest } from "../due.ts";
import { consoleLogger, type Logger } from "../logger.ts";
import { TxnMsgCacheRecord } from "../records.ts";
import type { KramPolicy } from "./kram-policy.ts";
import { kramCacheValues } from "./kram-time.ts";

/** Counts scan steps across all families; tail/empty family probes use constant additional work. */
export interface KramPruneResult {
  kind: "pruned";
  visited: number;
  removed: number;
  openers: number;
  /** Expired messages that were still waiting for more multi-signature proof. */
  partials: number;
  passComplete: boolean;
  /** When a pass completes, the earliest expiry among the rows it kept (epoch milliseconds); otherwise null. */
  nextExpiry: number | null;
}

/** A stored KRAM cache row. */
export type KramCacheRecord = Parameters<typeof kramCacheValues>[0];

/** The first millisecond at which a cache row has expired. */
export function kramExpiresAt(record: KramCacheRecord): number {
  const values = kramCacheValues(record);
  const last = record instanceof TxnMsgCacheRecord
    ? timestampMicros(record.xdt)! + BigInt(values.pxl) * 1000n
    : timestampMicros(values.mdt)! + (BigInt(values.d) + BigInt(values.pml)) * 1000n;
  return Number(last / 1000n) + 1;
}
/** One finite physical-key range; no LMDB iterator survives a read. */
interface Scan {
  start?: Uint8Array;
  end?: Uint8Array;
  initialized?: boolean;
}

/** Prune stored windows, then prove orphan XIDs with restartable finite existence scans. */
export class KramPruner {
  private bound: Table | null = null;
  private phase = 0;
  private scans: Scan[] = [{}, {}, {}];
  /** Earliest expiry among the rows the pass in progress has kept. */
  private nextExpiry: number | null = null;
  private orphan?: { xid: string; physical: Uint8Array; scan: Scan; version: number };

  constructor(readonly db: Baser, readonly policy: KramPolicy, private readonly logger: Logger = consoleLogger) {
    if (policy.db !== db) throw new Error("KRAM pruning policy must use its backing store");
  }

  /** Capture a finite horizon and release each tail/next iterator before returning. */
  private next(family: number, scan: Scan): Uint8Array | undefined {
    const table = [this.db.msgc, this.db.tmsc, this.db.xdt][family];
    if (!scan.initialized) {
      for (const key of this.db.scanKeys(table.sdb, { reverse: true, limit: 1 })) scan.end = this.after(key);
      scan.initialized = true;
    }
    if (scan.end) {
      for (const key of this.db.scanKeys(table.sdb, { start: scan.start, end: scan.end, limit: 1 })) {
        return key.slice();
      }
    }
  }

  /** Qualified cache components contain no NUL, so this seeks strictly after a complete key. */
  private after(key: Uint8Array): Uint8Array {
    return b(`${new TextDecoder("utf-8", { fatal: true }).decode(key)}\0`);
  }

  /** Reject malformed physical cache keys rather than accidentally deleting another owner. */
  private keys(key: Uint8Array, count: number): string[] {
    const keys = new TextDecoder("utf-8", { fatal: true }).decode(key).split(".");
    if (keys.length !== count || keys.some((value) => !value || value.includes("\0"))) {
      throw new Error("Corrupt KRAM pruning key");
    }
    return keys;
  }

  /** Inclusive cache inequalities retain K2 precision instead of truncating fractional milliseconds. */
  private expired(record: KramCacheRecord, when: bigint): boolean {
    const values = kramCacheValues(record);
    if (record instanceof TxnMsgCacheRecord) {
      const opener = timestampMicros(record.xdt)!;
      return when < opener || when > opener + BigInt(values.pxl) * 1000n;
    }
    const message = timestampMicros(values.mdt)!;
    return message < when - (BigInt(values.d) + BigInt(values.pml)) * 1000n
      || message > when + BigInt(values.d) * 1000n;
  }

  /**
   * Advance one finite pass without yielding or holding read cursors across writes.
   * Cached TTLs own expiry; incomplete state expires with its cache. Orphan scans
   * restart on any committed change, so unrelated writes can postpone cleanup.
   * Reopen restarts all checkpoints; insertion behind a cache cursor is seen next pass.
   */
  prune(receiverTime: string, maxRows = 128): KramPruneResult {
    const when = timestampMicros(receiverTime);
    if (when === null) throw new Error("Invalid KRAM pruning receiver clock");
    if (!Number.isSafeInteger(maxRows) || maxRows < 1) throw new RangeError("Invalid KRAM pruning batch");
    const result: KramPruneResult = {
      kind: "pruned",
      visited: 0,
      removed: 0,
      openers: 0,
      partials: 0,
      passComplete: false,
      nextExpiry: null,
    };
    if (!this.db.opened) throw new Error("KRAM pruning database is closed");
    if (this.bound !== this.db.msgc.sdb) {
      this.bound = this.db.msgc.sdb;
      this.phase = 0;
      this.scans = [{}, {}, {}];
      this.orphan = undefined;
      this.nextExpiry = null;
    }
    this.policy.reconcile();
    this.db.refreshRead();
    while (result.visited < maxRows) {
      if (this.phase < 2) {
        const scan = this.scans[this.phase], physical = this.next(this.phase, scan);
        if (!physical) {
          this.phase++;
          continue;
        }
        const keys = this.keys(physical, this.phase + 2), table = this.phase ? this.db.tmsc : this.db.msgc;
        // Most rows are not expired: a plain read says so, and only an expired one opens a writer, which re-checks.
        const seen = table.get(keys);
        if (seen && !this.expired(seen, when)) this.nextExpiry = earliest(this.nextExpiry, kramExpiresAt(seen));
        const partial = !seen || !this.expired(seen, when) ? null : this.db.transaction(() => {
          const record = table.get(keys);
          if (!record || !this.expired(record, when)) return null;
          table.rem(keys);
          const owner = [keys[0], keys.at(-1)!], incomplete = this.db.pmkm.get(owner) !== null;
          removeKramFactors(this.db, owner);
          result.removed++;
          return incomplete ? owner : null;
        });
        if (partial) {
          result.partials++;
          this.logger.warn("KRAM expired incomplete multi-signature message", { sender: partial[0], said: partial[1] });
        }
        scan.start = this.after(physical);
        result.visited++;
        continue;
      }
      if (!this.orphan) {
        const physical = this.next(2, this.scans[2]);
        if (!physical) {
          this.phase = 0;
          this.scans = [{}, {}, {}];
          result.passComplete = true;
          result.nextExpiry = this.nextExpiry;
          this.nextExpiry = null;
          return result;
        }
        const [xid] = this.keys(physical, 1);
        this.db.xdt.get(xid); // Deserialization failures remain corruption, not an absent opener.
        this.orphan = { xid, physical, scan: {}, version: this.db.writeVersion };
        result.visited++;
        continue;
      }
      const candidate = this.orphan, version = this.db.writeVersion;
      if (candidate.version !== version) {
        candidate.scan = {};
        candidate.version = version;
      }
      // Capture committed version before opening a fresh read snapshot, including other-process writes.
      this.db.refreshRead();
      const physical = this.next(1, candidate.scan);
      if (physical) {
        const keys = this.keys(physical, 3);
        candidate.scan.start = this.after(physical);
        result.visited++;
        if (keys[1] !== candidate.xid) continue;
      } else {
        result.visited++;
        const removed = this.db.transaction(() => {
          if (candidate.version !== this.db.writeVersion) return false;
          if (this.db.xdt.rem(candidate.xid)) result.openers++;
          return true;
        });
        if (!removed) {
          candidate.scan = {};
          candidate.version = this.db.writeVersion;
          continue;
        }
      }
      this.scans[2].start = this.after(candidate.physical);
      this.orphan = undefined;
    }
    return result;
  }
}
