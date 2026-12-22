/** Collect accepted historical witness receipts and fan them out before reporting event completion. */
import {
  collectPayload,
  concatBytes,
  Counter,
  framePayload,
  Ilks,
  parseBytes,
  type Siger,
  type Versionage,
  Vrsn_1_0,
} from "cesr-ts";
import { call, type Operation } from "npm:effection@^3.6.0";
import { ValidationError } from "../../core/errors.ts";
import type { Kevery } from "../../core/kel/eventing.ts";
import { receipt as receiptEvent } from "../../core/protocol-eventing.ts";
import { messagize } from "../../core/protocol-serialization.ts";
import { dgKey } from "../../db/core/keys.ts";
import { acceptedEventReplayMessage, type Hab, type Habery } from "../identity/habbing.ts";
import { type ProtocolProcessor } from "../protocol/protocol-processing.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { chunkBytes } from "../transport/byte-source.ts";
import type { ExpectedReceipt } from "../transport/expected-receipt.ts";
import type { HttpClient } from "../transport/http-client.ts";
import { processMessages } from "../transport/message-source.ts";
import { TransportError } from "../transport/transport-error.ts";
import {
  deliverWitnessMessage,
  getWitnessReceiptEndpoint,
  pollWitnessReceipt,
  postWitnessReceiptEndpoint,
  type WitnessDelivery,
  type WitnessDeliveryOptions,
  witnessHttpUrl,
  type WitnessReceiptEndpointResponse,
  witnessTcpUrl,
} from "./receipt-client.ts";
import { buildDetachedReceiptMessage } from "./receipt-messages.ts";

/** Supported witness-auth payloads keyed by witness AID. */
export type WitnessAuthMap = Record<string, string>;

/** Result of one full witness receipt orchestration pass. */
export interface WitnessReceiptRunResult {
  readonly witnesses: readonly string[];
  readonly statuses: Readonly<Record<string, number>>;
}

/**
 * One receipt attempt's outcome. `incomplete` names the first witness that is unreachable, refused,
 * left the receipt escrowed or returned no valid receipt; the caller decides whether to retry.
 */
export type WitnessReceiptOutcome =
  | { kind: "receipted"; result: WitnessReceiptRunResult }
  | { kind: "incomplete"; witness: string; error: Error };

function incomplete(witness: string, error: Error): WitnessReceiptOutcome {
  return { kind: "incomplete", witness, error };
}

/** Build one `loc/scheme` replay bundle for witness introductions. */
function* witnessSchemeReplies(
  hab: Hab,
  eids: readonly string[],
  gvrsn: Versionage,
): Operation<Uint8Array> {
  const replies = eids
    .map((eid) => hab.loadLocScheme(eid))
    .filter((msg) => msg.length > 0);
  const raw = concatBytes(...replies);
  if (!raw.length || gvrsn.major === 1) return raw;
  const messages = yield* call(() =>
    Promise.all(parseBytes(raw).map(frame => collectPayload(framePayload(frame, { gvrsn }))))
  );
  return concatBytes(...messages);
}

/**
 * Controller-side synchronous witness receipt orchestration.
 *
 * Responsibilities:
 * - publish through HTTP receipt endpoints (generic submission opts into TCP reply intake)
 * - catch up newly added witnesses before receipting
 * - persist returned receipts locally through the protocol processor
 * - fan witness receipts out to the complementary witnesses
 */
export class Receiptor {
  /** Borrowed accepted state and local signer collection. */
  readonly hby: Habery;
  /** Shared receipt verification, cue publication and escrow processing. */
  readonly protocol: ProtocolProcessor;
  /** Input-owned Kevery (kvy) for request-owned receipt GET/POST evidence. */
  private readonly kvy: Kevery;
  /** Borrowed HTTP and clock services used by actual receipt operations. */
  readonly http: HttpClient;
  /** Borrowed clock for this owner's actual network deadlines. */
  readonly clock: RuntimeClock;
  /** Explicit attachment framing for the configured witness endpoints; independent of KEL body version. */
  readonly gvrsn: Versionage;

  /**
   * Bind configured intake over the same Habery; acquire no stores or background workers.
   *
   * @param hby Borrowed local identities and accepted-state stores.
   * @param protocol Borrowed same-database protocol owner for receipt intake.
   * @param http Borrowed HTTP implementation selected by composition.
   * @param clock Borrowed clock with epoch-millisecond now and millisecond timer delays.
   * @param options Explicit witness attachment genus; the historical v1 default is independent of KEL body version.
   */
  constructor(
    hby: Habery,
    protocol: ProtocolProcessor,
    http: HttpClient,
    clock: RuntimeClock,
    { gvrsn = Vrsn_1_0 }: { gvrsn?: Versionage } = {},
  ) {
    const kvy = protocol.makeKevery();
    if (kvy.db !== hby.db) throw new RangeError("Receiptor protocol must use the same database");
    this.hby = hby;
    this.protocol = protocol;
    this.kvy = kvy;
    this.http = http;
    this.clock = clock;
    this.gvrsn = gvrsn;
  }
  /** Submit the latest or specified event to all witnesses and gather receipts. */
  *receipt(pre: string, options: {
    sn?: number;
    auths?: WitnessAuthMap;
    /** Generic WitnessReceiptor permits TCP; explicit receipt endpoints remain HTTP-only. */
    allowTcp?: boolean;
  } = {}): Operation<WitnessReceiptRunResult> {
    const outcome = yield* this.attempt(pre, options);
    if (outcome.kind === "incomplete") throw outcome.error;
    return outcome.result;
  }
  /**
   * Submit like `receipt`, but report a witness that is unreachable, refuses, or does not receipt as
   * `incomplete` data. Local faults (unknown local AID, missing key state, storage) still throw.
   */
  *attempt(pre: string, { sn, auths = {}, allowTcp = false }: {
    sn?: number;
    auths?: WitnessAuthMap;
    allowTcp?: boolean;
  } = {}): Operation<WitnessReceiptOutcome> {
    return yield* call(() => this.receiptOnce(pre, { sn, auths }, allowTcp));
  }
  /**
   * One scoped attempt joins actual receipt HTTP/TCP work before returning.
   *
   * @param pre Local event subject AID.
   * @param options Optional event sequence and witness Authorization map.
   * @param allowTcp Whether missing HTTP receipt routes may use TCP message delivery.
   * @returns Receipt-attempt result based on verified local witness proof.
   */
  private *receiptOnce(pre: string, { sn, auths }: {
    sn?: number;
    auths: WitnessAuthMap;
  }, allowTcp: boolean): Operation<WitnessReceiptOutcome> {
    const hab = this.hby.habs.get(pre) ?? null;
    if (!hab) {
      throw new ValidationError(`${pre} not a valid local AID.`);
    }
    const kever = hab.kever;
    if (!kever) {
      throw new ValidationError(`Missing accepted key state for ${pre}.`);
    }
    const eventSn = sn ?? kever.sn;
    const { serder, message } = acceptedEventReplayMessage(
      this.hby,
      pre,
      eventSn,
      this.gvrsn,
    );
    const witnesses = this.hby.db.acceptedEventWitnesses(serder)!;
    if (witnesses.length === 0) {
      return { kind: "receipted", result: { witnesses: [], statuses: {} } };
    }

    const receiptGroups = new Map<string, readonly Siger[]>();
    const statuses: Record<string, number> = {};
    const said = serder.said;
    if (!said) {
      throw new ValidationError(
        "Local event must expose a SAID before witness receipting.",
      );
    }
    if (serder.ilk === Ilks.rot || serder.ilk === Ilks.drt) {
      for (const witness of serder.adds) {
        const caughtUp = yield* this.replayHistory(hab, witness);
        if (caughtUp.kind === "unreachable") return incomplete(witness, caughtUp.error);
      }
    }

    for (const witness of witnesses) {
      if (kever.delegated) {
        const delivery = yield* this.deliverStream(hab, witness, this.hby.db.cloneDelegation(kever, this.gvrsn));
        if (delivery.kind === "unreachable") return incomplete(witness, delivery.error);
      }

      const index = witnesses.indexOf(witness);
      if (allowTcp && !witnessHttpUrl(hab, witness) && witnessTcpUrl(hab, witness)) {
        // A KERIpy witness receipts an event once: when the history sent above held it, no other receipt follows.
        if (this.wigersOf(pre, said, index).length === 0) {
          const delivery = yield* deliverWitnessMessage(
            hab,
            witness,
            this.selected(message),
            this.deliveryOptions({ said, witness, index }),
          );
          if (delivery.kind === "unreachable") return incomplete(witness, delivery.error);
        }
        statuses[witness] = 200;
      } else {
        // A single receipt attempt owns its response until parsing and collection finish.
        let response: WitnessReceiptEndpointResponse;
        try {
          response = yield* call(() =>
            postWitnessReceiptEndpoint(
              hab,
              witness,
              message,
              this.http,
              this.clock,
              auths[witness],
              this.gvrsn,
            )
          );
          if (response.kind === "escrow") {
            response = yield* pollWitnessReceipt(
              hab,
              witness,
              pre,
              eventSn,
              said,
              this.http,
              this.clock,
              this.gvrsn,
            );
          }
        } catch (error) {
          if (!(error instanceof TransportError)) throw error;
          return incomplete(witness, error);
        }
        statuses[witness] = response.status;
        if (response.kind !== "accepted") {
          const detail = response.kind === "reject" ? response.message : "receipt remained escrowed";
          return incomplete(
            witness,
            new ValidationError(`Witness ${witness} failed to receipt ${pre}:${eventSn.toString(16)}: ${detail}`),
          );
        }
        yield* processMessages((signal) => chunkBytes(response.body, { signal }), this.protocol, this.kvy, {
          local: false,
        });
        yield* this.protocol.processEscrowsOnce();
      }
      // HTTP status and socket drain are transport facts; only accepted witness proof counts.
      const wigers = this.wigersOf(pre, said, index);
      if (wigers.length === 0) {
        return incomplete(
          witness,
          new ValidationError(`Witness ${witness} did not receipt ${pre}:${eventSn.toString(16)}.`),
        );
      }
      receiptGroups.set(witness, wigers);
    }

    for (const witness of witnesses) {
      const otherWigers = [...receiptGroups.entries()]
        .flatMap(([current, wigers]) => current === witness ? [] : [...wigers]);
      if (otherWigers.length === 0) {
        continue;
      }

      const introWitnesses = witnesses.filter((current) => current !== witness && receiptGroups.has(current));
      const parts: Uint8Array[] = [];
      if (
        serder.ilk === Ilks.icp
        || serder.ilk === Ilks.dip
        || ((serder.ilk === Ilks.rot || serder.ilk === Ilks.drt)
          && serder.adds.includes(witness))
      ) {
        const schemes = yield* witnessSchemeReplies(hab, introWitnesses, this.gvrsn);
        if (schemes.length > 0) {
          parts.push(schemes);
        }
      }
      parts.push(
        this.gvrsn.major === 1
          ? buildDetachedReceiptMessage(
            receiptEvent(pre, eventSn, said, { pvrsn: serder.pvrsn, gvrsn: serder.pvrsn }),
            { wigers: otherWigers },
          )
          : messagize(receiptEvent(pre, eventSn, said, { pvrsn: serder.pvrsn, gvrsn: serder.pvrsn }), {
            wigers: otherWigers,
            gvrsn: this.gvrsn,
            pipelined: true,
            genusify: true,
          }),
      );
      const delivery = yield* deliverWitnessMessage(
        hab,
        witness,
        concatBytes(...parts),
        this.deliveryOptions(),
      );
      if (delivery.kind === "unreachable") return incomplete(witness, delivery.error);
    }

    return { kind: "receipted", result: { witnesses, statuses } };
  }
  /**
   * Query a stored witness receipt and apply it to local state when found.
   *
   * @param pre Event subject AID.
   * @param options Optional sequence/SAID selection; defaults follow current accepted state.
   * @returns Whether matching verified witness receipt state was obtained.
   */
  *get(pre: string, { sn, said }: {
    sn?: number;
    said?: string;
  } = {}): Operation<boolean> {
    const hab = this.hby.habs.get(pre) ?? null;
    if (!hab) {
      throw new ValidationError(`${pre} not a valid local AID.`);
    }
    const kever = hab.kever;
    if (!kever) {
      throw new ValidationError(`Missing accepted key state for ${pre}.`);
    }
    const eventSn = sn ?? kever.sn;
    const knownSaid = this.hby.db.kels.getLast(pre, eventSn);
    const known = knownSaid ? this.hby.db.getEvtSerder(pre, knownSaid) : null;
    const witnesses = known ? this.hby.db.acceptedEventWitnesses(known)! : kever.wits;
    const witness = [...witnesses].sort()[0];
    if (!witness) {
      return false;
    }

    const response = yield* call(() =>
      getWitnessReceiptEndpoint(hab, witness, { pre, sn: eventSn, said }, this.http, this.clock, this.gvrsn)
    );
    if (response.kind !== "accepted") {
      return false;
    }

    yield* processMessages((signal) => chunkBytes(response.body, { signal }), this.protocol, this.kvy, {
      local: false,
    });
    yield* this.protocol.processEscrowsOnce();
    const expectedSaid = this.hby.db.kels.getLast(pre, eventSn);
    const accepted = expectedSaid ? this.hby.db.getEvtSerder(pre, expectedSaid) : null;
    const index = accepted ? this.hby.db.acceptedEventWitnesses(accepted)?.indexOf(witness) : -1;
    return !!expectedSaid && (said === undefined || said === expectedSaid)
      && this.hby.db.wigs.get(dgKey(pre, expectedSaid)).some((siger) => siger.index === index);
  }

  /**
   * Catch one witness up through the same protocol processor used for receipt intake.
   *
   * @param pre Local KEL subject to replay.
   * @param witness Witness AID to catch up.
   */
  *catchup(pre: string, witness: string): Operation<void> {
    const hab = this.hby.habs.get(pre) ?? null;
    if (!hab) {
      throw new ValidationError(`${pre} not a valid local AID.`);
    }
    const delivery = yield* this.replayHistory(hab, witness);
    if (delivery.kind === "unreachable") throw delivery.error;
  }

  /**
   * Replay a delegated inception's delegation chain and the KEL to one witness, stopping at the first failure.
   * A TCP witness receipts each event that names it while the stream is sent, so the last such receipt is expected.
   */
  private *replayHistory(hab: Hab, witness: string): Operation<WitnessDelivery> {
    const kever = hab.kever;
    const db = this.hby.db;
    const gvrsn = this.gvrsn;
    const pre = hab.pre!;
    const messages = (function*() {
      if (kever?.delegated) yield* db.cloneDelegation(kever, gvrsn);
      yield* db.clonePreIter(pre, 0, gvrsn);
    })();
    return yield* this.deliverStream(hab, witness, messages, this.lastReceiptOwed(pre, witness));
  }

  /** Send `messages` to one witness as one stream: one TCP connection, or one HTTP request for each message. */
  private *deliverStream(
    hab: Hab,
    witness: string,
    messages: Iterable<Uint8Array>,
    receiptOf?: ExpectedReceipt,
  ): Operation<WitnessDelivery> {
    const stream = concatBytes(...Array.from(messages, (message) => this.selected(message)));
    return yield* deliverWitnessMessage(hab, witness, stream, this.deliveryOptions(receiptOf));
  }

  /** This owner's transport services for one witness delivery, with the receipt that must answer it. */
  private deliveryOptions(receiptOf?: ExpectedReceipt): WitnessDeliveryOptions {
    return { http: this.http, clock: this.clock, protocol: this.protocol, receiptOf };
  }

  /**
   * The receipt that ends `witness`'s answer to the whole KEL of `pre`: the one of the last event that names it.
   *
   * Output may not end before it: a KERIpy witness on hio 0.7 then drops the receipts it has not sent, and no KERIpy
   * witness receipts an event a second time. Undefined when that receipt is already held, so none is expected.
   */
  private lastReceiptOwed(pre: string, witness: string): ExpectedReceipt | undefined {
    const { db } = this.hby;
    for (let sn = db.getKever(pre)!.sn; sn >= 0; sn--) {
      const said = db.kels.getLast(pre, sn)!;
      const index = db.acceptedEventWitnesses(db.getEvtSerder(pre, said)!)!.indexOf(witness);
      const namesWitness = index >= 0;
      if (!namesWitness) continue;
      const isReceipted = this.wigersOf(pre, said, index).length > 0;
      return isReceipted ? undefined : { said, witness, index };
    }
    return undefined;
  }

  /** The verified signatures held from the witness at `index` for one event. */
  private wigersOf(pre: string, said: string, index: number): Siger[] {
    return this.hby.db.wigs.get(dgKey(pre, said)).filter((siger) => siger.index === index);
  }
  /** Complete streams select their framing before the body; detached receipt headers retain their existing enclosure. */
  private selected(message: Uint8Array): Uint8Array {
    return this.gvrsn.major === 1 ? message : concatBytes(Counter.makeGVC(this.gvrsn), message);
  }
}

/**
 * Higher-level full witness submission helper.
 *
 * HTTP uses finite receipt endpoints; TCP uses same-socket local reply intake
 * and requires the requested witness signature to be persisted before fanout.
 */
export class WitnessReceiptor {
  /** Actual receipt-intake/fanout owner over the same shared protocol domain. */
  readonly receiptor: Receiptor;
  /** Borrowed identities and accepted witness cohorts. */
  readonly hby: Habery;
  /** Existing explicit request to publish even when cached receipt completion is available. */
  readonly force: boolean;

  /**
   * Bind actual protocol/I/O dependencies; only the scalar force choice is optional.
   *
   * @param hby Borrowed local identities and accepted-state stores.
   * @param protocol Borrowed same-database protocol owner for receipt intake.
   * @param http Borrowed HTTP implementation selected by composition.
   * @param clock Borrowed clock with epoch-millisecond now and millisecond timer delays.
   * @param options force defaults false; true requests the existing forced witness submission policy.
   */
  constructor(hby: Habery, protocol: ProtocolProcessor, http: HttpClient, clock: RuntimeClock, { force = false }: {
    force?: boolean;
  } = {}) {
    this.hby = hby;
    this.force = force;
    this.receiptor = new Receiptor(hby, protocol, http, clock);
  }
  /** Ensure the current event reaches full witness receipt convergence. */
  *submit(pre: string, { sn, auths = {} }: {
    sn?: number;
    auths?: WitnessAuthMap;
  } = {}): Operation<WitnessReceiptRunResult> {
    const hab = this.hby.habs.get(pre) ?? null;
    if (!hab) {
      throw new ValidationError(`${pre} not a valid local AID.`);
    }
    const kever = hab.kever;
    if (!kever) {
      throw new ValidationError(`Missing accepted key state for ${pre}.`);
    }
    const eventSn = sn ?? kever.sn;
    const { serder } = acceptedEventReplayMessage(this.hby, pre, eventSn);
    const witnesses = this.hby.db.acceptedEventWitnesses(serder)!;
    const currentWitnessCount = this.hby.db.wigs.get(dgKey(pre, serder.said!)).length;
    if (!this.force && currentWitnessCount >= witnesses.length) {
      const statuses = Object.fromEntries(witnesses.map((witness) => [witness, 200]));
      return { witnesses, statuses };
    }
    return yield* this.receiptor.receipt(pre, { sn: eventSn, auths, allowTcp: true });
  }
}
