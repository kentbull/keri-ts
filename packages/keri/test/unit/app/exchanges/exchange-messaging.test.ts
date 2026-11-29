import { parseBytes, type SerderKERI } from "cesr-ts";
import { call, run, spawn } from "effection";
import { assert, assertEquals, assertInstanceOf, assertRejects } from "jsr:@std/assert";
import { sendExchangeMessage } from "../../../../src/app/exchanges/exchange-messaging.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { createAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { CesrHttpRefusal } from "../../../../src/app/transport/cesr-egress.ts";
import { FetchHttpClient } from "../../../../src/app/transport/http-client.ts";
import { KRAM } from "../ipex/issuance-fixtures.ts";

import { Roles } from "../../../../src/core/roles.ts";

Deno.test("standalone exchange sender waits for its queued attempt and reports HTTP refusal", async () => {
  const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let refuse = false;
  const received: SerderKERI[] = [];
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    // The exchange goes last, behind its sender's key state.
    const frames = parseBytes(new Uint8Array(await req.arrayBuffer()));
    received.push(frames[frames.length - 1].body as SerderKERI);
    arrived.resolve();
    await release.promise;
    return new Response(null, { status: refuse ? 503 : 204 });
  });
  try {
    await run(function*() {
      const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
      try {
        const sender = hby.makeHab("sender"), recipient = hby.makeHab("recipient");
        const url = `http://127.0.0.1:${server.addr.port}/`;
        hby.db.ends.pin([recipient.pre, Roles.controller, recipient.pre], { allowed: true });
        hby.db.locs.pin([recipient.pre, "http"], { url });
        let returned = false;
        const sending = yield* spawn(function*() {
          const result = yield* sendExchangeMessage(
            hby,
            sender,
            new FetchHttpClient(),
            systemClock,
            {
              dest: recipient.pre,
              route: "/test/queued",
              payload: { purpose: "completion" },
            },
          );
          returned = true;
          return result;
        });
        yield* call(() => arrived.promise);
        assertEquals(returned, false, "enqueueing does not finish the standalone command");
        release.resolve();
        const sent = yield* sending;
        assertEquals(sent.deliveries, [url]);
        assertEquals(received[0].said, sent.serder.said);
        refuse = true;
        const error = yield* call(() =>
          assertRejects(() =>
            run(() =>
              sendExchangeMessage(hby, sender, new FetchHttpClient(), systemClock, {
                dest: recipient.pre,
                route: "/test/refused",
                payload: {},
              })
            )
          )
        );
        assertInstanceOf(error, CesrHttpRefusal);
        assertEquals(error.status, 503);
        assertEquals(received.length, 2, "standalone sends make one attempt without automatic retries");
      } finally {
        release.resolve();
        yield* hby.close(true);
      }
    });
  } finally {
    release.resolve();
    await server.shutdown();
  }
});

Deno.test("an exchange sent after the sender rotates is accepted by a KRAM receiver holding the sender's inception", async () => {
  const bodies: Uint8Array[] = [];
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (req) => {
    bodies.push(new Uint8Array(await req.arrayBuffer()));
    return new Response(null, { status: 204 });
  });
  try {
    await run(function*() {
      const sending = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
      const receiving = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
      try {
        const receiver = yield* createAgentRuntime(receiving, new FetchHttpClient(), systemClock, { kram: KRAM });
        const sender = sending.makeHab("sender"), recipient = receiving.makeHab("recipient");
        sending.db.ends.pin([recipient.pre, Roles.controller, recipient.pre], { allowed: true });
        sending.db.locs.pin([recipient.pre, "http"], { url: `http://127.0.0.1:${server.addr.port}/` });
        const local = yield* createAgentRuntime(sending, new FetchHttpClient(), systemClock);
        for (const wire of receiving.db.clonePreIter(recipient.pre)) yield* local.reactor.processBytes(wire);
        for (const wire of sending.db.clonePreIter(sender.pre)) yield* receiver.reactor.processBytes(wire);
        assertEquals(receiving.db.getKever(sender.pre)?.sn, 0);
        sender.rotate();

        const sent = yield* sendExchangeMessage(sending, sender, new FetchHttpClient(), systemClock, {
          dest: recipient.pre,
          route: "/test/rotated",
          payload: {},
          topic: "test",
        });
        assertEquals(sent.serder.pvrsn.major, 2, "KRAM applies to the v2 exchange");
        assertEquals(bodies.length, 1);
        yield* receiver.reactor.processBytes(bodies[0]);
        yield* receiver.protocol.processEscrowsOnce();
        assertEquals(receiving.db.getKever(sender.pre)?.sn, 1, "the exchange carried the sender's rotation");
        assert(receiving.db.exns.get([sent.serder.said!]), "the receiver accepted the exchange signed at the new keys");
      } finally {
        yield* sending.close(true);
        yield* receiving.close(true);
      }
    });
  } finally {
    await server.shutdown();
  }
});
