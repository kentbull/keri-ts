/**
 * Transmission substitutes for tests that replace a real Poster's `send` or `sendStream` to observe or redirect the
 * exact bytes a workflow produces. A counterparty exchange admits through `sendExchange`, which prefixes the sender's
 * key state; these route it through the substituted method instead, carrying only the workflow's own messages. The
 * key-state prefix itself is covered by the Poster's own tests.
 */
import { concatBytes } from "cesr-ts";
import type { Poster } from "../../src/app/delivery/forwarding.ts";

/** Route `postman.sendExchange` through `postman.send` as one joined message, whatever `send` is at call time. */
export function exchangesThroughSend(postman: Poster): void {
  postman.sendExchange = (exchange, options) => {
    const { src, dest, topic, msgs } = exchange;
    return postman.send({ src, dest, topic, msg: concatBytes(...msgs) }, options);
  };
}

/** Route `postman.sendExchange` through `postman.sendStream`, whatever `sendStream` is at call time. */
export function exchangesThroughStream(postman: Poster): void {
  postman.sendExchange = (exchange, options) => {
    const { src, dest, topic, msgs } = exchange;
    return postman.sendStream({ src, dest, topic, msgs: [...msgs] }, options);
  };
}
