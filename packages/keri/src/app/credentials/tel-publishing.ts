/** Finite legacy TEL receipt collection and witness publication; no delivery acknowledgement is inferred. */
import type { Operation } from "effection";
import { ValidationError } from "../../core/errors.ts";
import type { TelPublication } from "../../vdr/tel-publication.ts";
import type { Habery } from "../identity/habbing.ts";
import { PERSISTENT_RETRY_POLICY, RetryBackoff } from "../runtime/retry-backoff.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import type { HttpClient } from "../transport/http-client.ts";
import { deliverWitnessMessage } from "../witness/receipt-client.ts";
import { type Receiptor } from "../witness/receipting.ts";

/**
 * Advance one captured set of protocol escrows. Receipt collection includes
 * fanout; a crash before its commit repeats that ordinary finite operation.
 * Dissemination replays accepted TEL evidence to the anchor's historical witness
 * cohort and commits ctel only after every local transmission finished. A witness
 * that is unreachable, refuses or does not receipt ends only that target: its
 * escrow is retained and tried again when `retries` says it is due, without an
 * outbox. Local faults (missing issuer Hab, storage) still throw.
 *
 * @param retries Targets that failed and when each is due; a caller that keeps none tries every target every call.
 */
export function* publishPendingTel(
  hby: Habery,
  publication: TelPublication,
  receiptor: Receiptor,
  http: HttpClient,
  clock: RuntimeClock,
  retries: Map<string, RetryBackoff> = new Map(),
): Operation<void> {
  publication.advance();
  for (const target of publication.pendingReceipts()) {
    const key = `receipt:${target.pre}:${target.sn}`;
    if (waits(retries, key, clock.now())) continue;
    const outcome = yield* receiptor.attempt(target.issuer, { sn: target.anchorSn, allowTcp: true });
    if (outcome.kind === "receipted") {
      publication.receipted(target);
      retries.delete(key);
    } else {
      retryLater(retries, key, clock.now(), outcome);
    }
  }
  for (const target of publication.pendingPublications()) {
    const key = `publish:${target.pre}:${target.sn}`;
    if (waits(retries, key, clock.now())) continue;
    const hab = hby.habs.get(target.issuer);
    if (!hab) throw new ValidationError(`Missing local TEL issuer ${target.issuer}.`);
    const diger = publication.reger.tels.getOn(target.pre, target.sn)!;
    const message = publication.reger.cloneTvt(target.pre, diger);
    let delivered = true;
    for (const witness of target.witnesses) {
      const delivery = yield* deliverWitnessMessage(hab, witness, message, http, clock, null);
      if (delivery.kind === "unreachable") {
        delivered = false;
        retryLater(retries, key, clock.now(), delivery.error);
        break;
      }
    }
    if (delivered) {
      publication.published(target);
      retries.delete(key);
    }
  }
}

/** Whether a failed target must still wait for its next attempt. */
function waits(retries: Map<string, RetryBackoff>, key: string, now: number): boolean {
  const retry = retries.get(key);
  return retry !== undefined && !retry.due(now);
}

/** Delay one failed target's next attempt. */
function retryLater(retries: Map<string, RetryBackoff>, key: string, now: number, error: unknown): void {
  const retry = retries.get(key) ?? new RetryBackoff(PERSISTENT_RETRY_POLICY);
  retry.failed(now, error);
  retries.set(key, retry);
}
