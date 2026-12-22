/**
 * Dedicated mailbox databaser.
 *
 * This is the provider-side durable inbox store used by mailbox relays:
 * - ordered topic indices live in `.tpcs`
 * - raw payload bytes live in `.msgs`
 *
 * KERIpy correspondence:
 * - ports the `Mailboxer` concept and storage surface from
 *   `keri.app.storing`
 *
 * Current `keri-ts` difference:
 * - runtime polling, query streaming, and HTTP serving live elsewhere, but
 *   they all treat this module as the single source of mailbox payload truth
 */
import { Diger, MtrDex } from "cesr-ts";
import { DatabaseNotOpenError } from "../../core/errors.ts";
import { FactPort } from "../../core/packets.ts";
import { MAX_KEY_BYTES } from "../core/dber.ts";
import { onKey } from "../core/keys.ts";
import type { LMDBerOptions } from "../core/lmdber.ts";
import { type StoreFamily, StoreOwner } from "../core/store-owner.ts";
import { CesrOnSuber, Suber } from "../subing.ts";

/** Accepted topic key shapes for the mailbox ordering store. */
type MailboxKeys = string | Uint8Array | Iterable<string | Uint8Array>;

/**
 * Whether `topic` can index a stored message: its `.tpcs` row key, `<topic>.<32 hex ordinal>`, fits the store's key
 * limit (ADR-0015). A longer topic makes {@link Mailboxer.storeMsg} fail with `DatabaseKeyError`, a store fault, so a
 * caller holding a topic another party chose checks it here before storing.
 *
 * @param topic Complete mailbox topic key, as `mailboxTopicKey` builds it.
 * @returns True when a message can be stored under the topic.
 */
export function storableTopic(topic: string): boolean {
  return onKey(topic, 0).length <= MAX_KEY_BYTES;
}

/**
 * Options for opening the dedicated mailbox environment.
 *
 * `compat` selects the KERIpy-compatible alternate path layout when opening
 * external stores.
 */
export interface MailboxerOptions extends LMDBerOptions {
  compat?: boolean;
}

/** One topic key as text, its parts joined as the store joins them. */
function topicName(topic: MailboxKeys): string {
  if (typeof topic === "string") return topic;
  if (topic instanceof Uint8Array) return new TextDecoder().decode(topic);
  return [...topic].map((part) => typeof part === "string" ? part : new TextDecoder().decode(part)).join(".");
}

/** Raw-byte value family used for stored mailbox message bodies. */
class BytesSuber extends Suber<Uint8Array> {
  protected override _ser(val: Uint8Array): Uint8Array {
    return new Uint8Array(val);
  }

  protected override _des(val: Uint8Array | null): Uint8Array | null {
    return val === null ? null : new Uint8Array(val);
  }
}

/**
 * Dedicated mailbox storage environment.
 *
 * Responsibilities:
 * - index topic ordering in `.tpcs`
 * - deduplicate stored mailbox payloads by digest in `.msgs`
 * - provide the KERIpy mailbox retrieval surface used by forwarding and
 *   mailbox-stream HTTP handling
 *
 * Storage model:
 * - `.tpcs` stores `(topic, on) -> digest`
 * - `.msgs` stores `digest -> raw message bytes`
 */
export class Mailboxer extends StoreOwner {
  /** Placement of this store kind. */
  static readonly Family: StoreFamily = { tail: "mbx", maxTables: 8 };
  /** Where stored mail is announced; the fact router reads it. */
  readonly facts: FactPort = new FactPort();

  public tpcs!: CesrOnSuber<Diger>;
  public msgs!: BytesSuber;

  /**
   * Bind the KERIpy-shaped named subdbs; `StoreOwner.reopen` runs this in one transaction.
   */
  protected bindTables(): void {
    this.tpcs = new CesrOnSuber(this.store, { subkey: "tpcs.", ctor: Diger });
    this.msgs = new BytesSuber(this.store, { subkey: "msgs." });
  }

  /**
   * Remove one topic ordinal index without deleting the deduplicated message.
   *
   * This mirrors KERIpy's separation between topic ordering and raw message
   * storage. Removing the ordinal mapping does not garbage-collect `.msgs`.
   */
  delTopic(key: MailboxKeys, on = 0): boolean {
    return this.tpcs.remOn(key, on);
  }

  /**
   * Append one message digest to the next ordinal slot for a topic.
   *
   * The ordinal returned here becomes the mailbox event id later exposed to
   * `mbx` query streams.
   */
  appendToTopic(topic: MailboxKeys, val: Diger): number {
    return this.tpcs.appendOn(topic, val);
  }

  /**
   * Materialize mailbox payloads for one topic from ordinal `fn` onward.
   *
   * This helper is intentionally payload-focused: callers that also need the
   * mailbox indices should use `cloneTopicIter()`.
   */
  getTopicMsgs(topic: MailboxKeys, fn = 0): Uint8Array[] {
    const msgs: Uint8Array[] = [];
    for (const [, , dig] of this.tpcs.getAllItemIter(topic, fn)) {
      const msg = this.msgs.get(dig.qb64);
      if (msg) {
        msgs.push(msg);
      }
    }
    return msgs;
  }

  /**
   * Store one raw mailbox payload and append its digest to the topic index.
   *
   * The message is deduplicated by digest in `.msgs`, but the topic index still
   * records each ordered appearance in `.tpcs`. Body and topic publication share
   * one transaction; false publication is an invariant failure, not a duplicate.
   */
  storeMsg(topic: MailboxKeys, msg: Uint8Array | string): boolean {
    if (!this.opened) throw new DatabaseNotOpenError("Mailbox environment is not open");
    const raw = typeof msg === "string" ? new TextEncoder().encode(msg) : msg;
    const dig = new Diger({
      raw: Diger.digest(raw, MtrDex.Blake3_256),
      code: MtrDex.Blake3_256,
    });
    const isStored = this.transaction(() => {
      const on = this.appendToTopic(topic, dig);
      if (!Number.isSafeInteger(on) || on < 0) throw new Error("Mailbox topic publication failed");
      if (!this.msgs.pin(dig.qb64, raw)) throw new Error("Mailbox body publication failed");
      return true;
    });
    this.facts.send({ kind: "mailStored", topic: topicName(topic) });
    return isStored;
  }

  /**
   * Iterate `(on, topic, msg)` triples from ordinal `fn` onward.
   *
   * This is the storage primitive used by mailbox SSE streaming so the caller
   * can preserve both payload bytes and the ordered mailbox event id.
   */
  *cloneTopicIter(
    topic: MailboxKeys,
    fn = 0,
  ): Generator<[number, string, Uint8Array]> {
    for (const [keys, on, dig] of this.tpcs.getAllItemIter(topic, fn)) {
      const msg = this.msgs.get(dig.qb64);
      if (!msg) {
        continue;
      }
      yield [on, keys[0] ?? "", msg];
    }
  }
}
