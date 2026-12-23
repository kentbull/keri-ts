/** Finite legacy TEL receipt collection and witness publication; no delivery acknowledgement is inferred. */
import type { Operation } from "effection";
import { earliest } from "../../core/due.ts";
import type { TelPublication, TelPublicationTarget } from "../../vdr/tel-publication.ts";
import type { Habery } from "../identity/habbing.ts";
import { packetOrDue } from "../runtime/doing.ts";
import { PERSISTENT_RETRY_POLICY, RetryBackoff } from "../runtime/retry-backoff.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { runtimeTurn } from "../runtime/runtime-turn.ts";
import { NO_RESPONSE } from "../transport/expected-response.ts";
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
 * outbox. A target whose issuer habitat is gone keeps its row. Storage faults still throw.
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
  forgetFinished(retries, publication);
  for (const target of publication.pendingReceipts()) {
    const key = receiptKey(target);
    // Receipts that arrived on their own finish the target at once, whatever its retry time says.
    if (publication.hasAllReceipts(target)) {
      publication.receipted(target);
      retries.delete(key);
      continue;
    }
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
    const key = publishKey(target);
    const hab = hby.habs.get(target.issuer);
    // A retired issuer cannot send; the row stays for a habitat of that prefix to finish.
    if (!hab) {
      retries.delete(key);
      continue;
    }
    if (waits(retries, key, clock.now())) continue;
    const diger = publication.reger.tels.getOn(target.pre, target.sn)!;
    // Legacy TEL bodies are KERI v1, but their attachments travel in the issuer's
    // KEL genus, the stream genus its witnesses already parse. KERIpy disseminates
    // with v2 attachments (`Reger.clonePreIter` defaults `gvrsn` to `Version`) and
    // its witnesses read detached attachments in their stream genus, ignoring
    // CESR-Genus. The leading selector lets egress recognize the mixed frame.
    const message = publication.reger.cloneTvt(target.pre, diger, hab.kelVersion, true);
    let delivered = true;
    for (const witness of target.witnesses) {
      // A witness keeps a TEL event and answers nothing.
      const options = { http, clock, protocol: null, expects: NO_RESPONSE };
      const delivery = yield* deliverWitnessMessage(hab, witness, message, options);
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

/**
 * Publish pending TEL events whenever something a target waits on is committed, and again when a failed one is due,
 * until halted.
 *
 * @param publication Its `work` Deck is this worker's input; composition sends `started` to it.
 */
export function* telPublicationDo(
  hby: Habery,
  publication: TelPublication,
  receiptor: Receiptor,
  http: HttpClient,
  clock: RuntimeClock,
): Operation<never> {
  const retries = new Map<string, RetryBackoff>();
  let dueAt: number | null = null;
  while (true) {
    yield* packetOrDue(clock, [publication.work], dueAt);
    publication.work.clear();
    yield* publishPendingTel(hby, publication, receiptor, http, clock, retries);
    dueAt = earliest(...[...retries.values()].map((retry) => retry.next));
    yield* runtimeTurn();
  }
}

/** Retry key of one target's receipt collection. */
function receiptKey(target: TelPublicationTarget): string {
  return `receipt:${target.pre}:${target.sn}`;
}

/** Retry key of one target's publication. */
function publishKey(target: TelPublicationTarget): string {
  return `publish:${target.pre}:${target.sn}`;
}

/** Drop retry times whose target finished elsewhere: a past time with nothing to do would wake the worker for ever. */
function forgetFinished(retries: Map<string, RetryBackoff>, publication: TelPublication): void {
  if (retries.size === 0) return;
  const pending = new Set([
    ...publication.pendingReceipts().map(receiptKey),
    ...publication.pendingPublications().map(publishKey),
  ]);
  for (const key of retries.keys()) if (!pending.has(key)) retries.delete(key);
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
