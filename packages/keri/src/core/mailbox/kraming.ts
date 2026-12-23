/** Optional receiver-owned KRAM intake composed from policy, atomic staging and pruning. */
import type { SerderKERI } from "cesr-ts";
import type { Baser } from "../../db/basing.ts";
import { makeNowIso8601, timestampMicros } from "../../time/mod.ts";
import type { KeriDispatchEnvelope } from "../dispatch.ts";
import { consoleLogger, type Logger } from "../logger.ts";
import { DISCARD_OUTPUT, type KramRefused, type ProtocolOutlet, QUERY_ANSWER_LIMIT_MS } from "../requests.ts";
import { type KramConfig, KramPolicy } from "./kram-policy.ts";
import { KramPruner, type KramPruneResult } from "./kram-pruning.ts";
import { type KramStageRefusal, repeatedMessage, stageKram } from "./kram-staging.ts";
import { isKramLateReason, kramExchangeId } from "./kram-time.ts";

/** What the receiver of one query or reply takes although KRAM alone would refuse it. */
export interface KramAllowance {
  /** An identical copy of a message it accepted, which is otherwise a replay. */
  takesRepeat?: boolean;
  /** A message older than its lag, because the receiver has judged its date against a window of its own. */
  hasOwnWindow?: boolean;
}

/** Expected pending/refusal outcomes; cancellation, corruption and infrastructure failures throw. */
export type KramRefusal = KramStageRefusal | { kind: "pending"; key: readonly string[] };
/** A refusal that drops the message; only these are reported. */
type KramDrop = Extract<KramStageRefusal, { kind: "drop" }>;
/** Accepted input carries ordinary buffered evidence, including combined threshold proofs. */
export type KramIntakeResult = KramRefusal | {
  kind: "ready";
  envelope: KeriDispatchEnvelope;
  receiverTime?: string;
};
/** Explicit receiver-owned cache and exemption configuration. */
export { DEFAULT_KRAM_CACHES, type KramConfig, type KramWindows, withIpexExchangeWindows } from "./kram-policy.ts";

/** Optional receiver intake returns ordinary decisions without owning parser input. */
export class Kramer {
  /** Where the queries for missing sender state and the refusals the host is told of go. */
  readonly requests: ProtocolOutlet;
  private readonly policy: KramPolicy;
  private readonly pruner: KramPruner;
  private readonly now: () => number;

  constructor(
    readonly db: Baser,
    { config = {}, requests = DISCARD_OUTPUT, now = Date.now }: {
      config?: KramConfig;
      requests?: ProtocolOutlet;
      now?: () => number;
    } = {},
    private readonly logger: Logger = consoleLogger,
  ) {
    this.now = now;
    this.policy = new KramPolicy(db, config, now);
    this.requests = requests;
    this.pruner = new KramPruner(db, this.policy, logger);
  }

  /** Whether this policy leaves the message alone, so that its evidence reaches dispatch as it arrived. */
  exempts(serder: SerderKERI): boolean {
    return this.policy.exempts(serder);
  }

  /**
   * Decide intake synchronously; protocol dispatch consumes the returned evidence.
   */
  intake(envelope: KeriDispatchEnvelope, { takesRepeat, hasOwnWindow }: KramAllowance = {}): KramIntakeResult {
    this.policy.reconcile();
    if (this.exempts(envelope.serder)) return { kind: "ready", envelope };
    const clock = this.now();
    if (!Number.isSafeInteger(clock)) throw new Error("Invalid KRAM receiver clock");
    const receipt = makeNowIso8601(new Date(clock));
    if (timestampMicros(receipt) === null) throw new Error("Invalid KRAM receiver clock");
    const repeat = takesRepeat ? repeatedMessage(this.db, envelope, receipt) : null;
    const result = repeat ?? stageKram(this.db, this.policy, envelope, receipt, hasOwnWindow);
    if (result.kind === "missing") {
      const q = result.sn === null ? {} : { s: result.sn.toString(16) };
      this.requests.append({
        kind: "ask",
        query: { pre: result.sender, route: "logs", q, answerWithinMs: QUERY_ANSWER_LIMIT_MS },
      });
    }
    if (result.kind === "drop") {
      this.report(envelope, result);
      const refusal = this.reportable(envelope, result);
      if (refusal) this.requests.append({ kind: "refused", refusal });
    }
    return result;
  }

  /**
   * Describe a refusal the application may want to hear about, or null. Staging has already committed. A local
   * caller receives its own refusal, and only the reasons KRAM decides after authentication are safe to signal:
   * `timestamp`, `replay` and `authentication` are reachable by anyone who can post bytes.
   */
  private reportable(envelope: KeriDispatchEnvelope, refusal: KramDrop): KramRefused | null {
    if (envelope.local || !isKramLateReason(refusal.reason)) return null;
    const { serder } = envelope;
    const xid = kramExchangeId(serder), deadline = "deadline" in refusal ? refusal.deadline : undefined;
    return {
      said: serder.said!,
      sender: serder.pre!,
      ilk: serder.ilk!,
      route: serder.route,
      reason: refusal.reason,
      stamp: serder.stamp!,
      ...(deadline === undefined ? {} : { deadline }),
      ...(xid ? { xid } : {}),
    };
  }

  /**
   * Report one refused message. Replay is routine (every duplicate delivery lands here), so it logs at debug;
   * the other reasons mean a sender or clock is misbehaving and log at warn. Dispatch does not log again.
   */
  private report(envelope: KeriDispatchEnvelope, refusal: KramDrop): void {
    const { serder } = envelope;
    const fields = {
      said: serder.said,
      sender: serder.pre,
      ilk: serder.ilk,
      route: serder.route,
      reason: refusal.reason,
      stamp: serder.stamp,
      deadline: "deadline" in refusal ? refusal.deadline : undefined,
    };
    if (refusal.reason === "replay") this.logger.debug("KRAM refused message", fields);
    else this.logger.warn("KRAM refused message", fields);
  }

  /** Reconfigure cache windows through the durable policy transition facility. */
  changeConfig(caches: NonNullable<KramConfig["caches"]>, delay?: number): void {
    this.policy.change(caches, delay);
  }

  /** Run one finite synchronous maintenance batch. */
  prune(maxRows = 128): KramPruneResult {
    const now = this.now();
    if (!Number.isSafeInteger(now)) throw new Error("Invalid KRAM receiver clock");
    return this.pruner.prune(makeNowIso8601(new Date(now)), maxRows);
  }
}
