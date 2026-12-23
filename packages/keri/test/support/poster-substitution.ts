/**
 * Transmission substitutes for tests that replace a real Poster's `send` or `sendStream` to observe or redirect the
 * exact bytes a workflow produces. A counterparty exchange admits through `sendExchange`, which prefixes the sender's
 * key state; these route it through the substituted method instead, carrying only the workflow's own messages. The
 * key-state prefix itself is covered by the Poster's own tests.
 */
import { concatBytes } from "cesr-ts";
import type { Operation } from "effection";
import type { Poster, PosterEvent, PosterWaitResult } from "../../src/app/delivery/forwarding.ts";

/** Route `postman.sendExchange` through `postman.send` as one joined message, whatever `send` is at call time. */
export function exchangesThroughSend(postman: Poster): void {
  postman.sendExchange = (exchange, outcomes) => {
    const { src, dest, topic, msgs } = exchange;
    return postman.send({ src, dest, topic, msg: concatBytes(...msgs) }, outcomes);
  };
}

/** Route `postman.sendExchange` through `postman.sendStream`, whatever `sendStream` is at call time. */
export function exchangesThroughStream(postman: Poster): void {
  postman.sendExchange = (exchange, outcomes) => {
    const { src, dest, topic, msgs } = exchange;
    return postman.sendStream({ src, dest, topic, msgs: [...msgs] }, outcomes);
  };
}

/** Stands in for the admitted event in substituted outcomes, which no workflow reads. */
const SUBSTITUTED: PosterEvent = { src: "", dest: "", topic: "", msg: new Uint8Array(), kin: "msg", outcomes: null };

/** Answer every wait on `postman` at once as delivered to `deliveries`. */
export function waitsAreSent(postman: Poster, ...deliveries: string[]): void {
  postman.wait = function*(): Operation<PosterWaitResult> {
    return { kin: "sent", evt: SUBSTITUTED, deliveries };
  };
}

/** Answer every wait on `postman` at once as failed with `error`. */
export function waitsFail(postman: Poster, error: Error): void {
  postman.wait = function*(): Operation<PosterWaitResult> {
    return { kin: "failed", evt: SUBSTITUTED, deliveries: [], error };
  };
}
