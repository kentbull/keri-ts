import { parseBytes } from "cesr-ts";
import { call, run, spawn } from "effection";
import { assertEquals, assertStrictEquals, assertThrows } from "jsr:@std/assert";
import type { ResponseRequest } from "../../../../src/app/delivery/respondant.ts";
import { acceptedEventReplayMessage } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { mailboxTopicKey } from "../../../../src/app/mailbox/mailboxing.ts";
import { dispatchEnvelope, envelopeFromFrame } from "../../../../src/app/protocol/parsering.ts";
import {
  createAgentRuntime,
  settleRuntimeIngress,
} from "../../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { chunkBytes } from "../../../../src/app/transport/byte-source.ts";
import { inspectCesrStream, readCesrRequestBytes } from "../../../../src/app/transport/cesr-http.ts";
import { FetchHttpClient } from "../../../../src/app/transport/http-client.ts";
import { query as queryEvent, reply as replyEvent } from "../../../../src/core/protocol-eventing.ts";
import { QUERY_ANSWER_LIMIT_MS } from "../../../../src/core/requests.ts";
import { EndpointRoles } from "../../../../src/core/roles.ts";
import { dgKey } from "../../../../src/db/core/keys.ts";
import { httpClient } from "../../../support/http-client.ts";
import { ask, owedBy, replayOf, replyOf, takeOwed } from "../../../support/requests.ts";

Deno.test("app/runtime-responder - receipts, replies and replays go through Poster instead of mailbox storage", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const sender = hby.makeHab("sender"), recipient = hby.makeHab("recipient");
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock);
    // A receipt is sent only where the recipient declared an end role to send it to.
    hby.db.ends.pin([recipient.pre!, EndpointRoles.controller, recipient.pre!], { allowed: true });
    hby.db.locs.pin([recipient.pre!, "https"], { url: "https://recipient.test/" });
    const { serder } = recipient.kever!, body = replyEvent("/ksn", {});
    sender.receipt = () => Uint8Array.of(1);
    sender.witness = () => Uint8Array.of(2);
    sender.endorse = () => Uint8Array.of(3);
    const requests: ResponseRequest[] = [
      { kind: "acknowledge", serder, receipt: true, witness: sender.pre },
      replyOf(body, { src: sender.pre, dest: recipient.pre }),
      replayOf([Uint8Array.of(4)], { src: sender.pre, dest: recipient.pre }),
    ];
    try {
      for (const request of requests) runtime.respondant.work.append(request);
      runtime.respondant.respondOnce(sender);
      assertEquals(
        runtime.postman.evts.toArray(),
        ["/receipt", "/receipt", "/reply", "/replay"].map((topic, index) => ({
          kin: "msg" as const,
          outcomes: null,
          src: sender.pre,
          dest: recipient.pre,
          topic,
          msg: Uint8Array.of(index + 1),
        })),
      );
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("app/runtime-responder - a mailbox stream nobody claimed reaches no delivery owner", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = hby.makeHab("sender");
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock);
    try {
      const poll = hab.query(hab.pre, hab.pre, { route: "mbx", q: { topics: { "/reply": 0 } } });
      const [frame] = parseBytes(poll);
      const { mailboxQueryAuthorized } = yield* runtime.protocol.dispatch(frame);
      assertEquals(mailboxQueryAuthorized, true);
      assertEquals([owedBy(runtime), runtime.postman.hasPending], [[], false]);
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("app/runtime-responder - receipts for witness-only recipients land in the hosted witness mailbox store", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `runtime-respondant-witness-fallback-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const witness = hby.makeHab("witness", undefined, {
        transferable: false,
        icount: 1,
        isith: "1",
        toad: 0,
      });
      const recipient = hby.makeHab("recipient", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        wits: [witness.pre],
        toad: 1,
      });

      const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, {
        enableMailboxStore: true,
      });
      try {
        yield* settleRuntimeIngress(runtime, [
          witness.makeLocScheme("http://127.0.0.1:9137", witness.pre, "http"),
        ]);

        const message = new Uint8Array([8, 8, 8]);
        runtime.postman.send({ src: witness.pre, dest: recipient.pre, topic: "/receipt", msg: message });
        yield* runtime.postman.process();

        const stored = runtime.mailboxer?.getTopicMsgs(
          mailboxTopicKey(recipient.pre, "/receipt"),
        ) ?? [];
        assertEquals(stored, [message]);
        const receipt = witness.witness.bind(witness);
        let interpretations = 0, witnessWire: Uint8Array | undefined;
        witness.witness = (...args) => {
          interpretations++;
          return witnessWire = receipt(...args);
        };
        runtime.respondant.work.append({
          kind: "acknowledge",
          serder: hby.db.getEvtSerder(recipient.pre, recipient.kever!.said)!,
          receipt: false,
          witness: witness.pre,
        });
        yield* runtime.reactor.processBytes(acceptedEventReplayMessage(hby, recipient.pre, 0).message, {
          local: true,
          escrows: true,
        });
        runtime.respondant.respondOnce(witness);
        assertEquals(interpretations, 1, "delivery uses one witness interpretation");
        assertEquals(
          runtime.mailboxer!.getTopicMsgs(mailboxTopicKey(recipient.pre, "/receipt")),
          [message],
          "ingress only publishes delivery work",
        );
        for (let pass = 0; pass < 4 && runtime.postman.hasPending; pass++) {
          yield* runtime.postman.process();
        }
        assertEquals(runtime.postman.hasPending, false);
        const published = runtime.mailboxer!.getTopicMsgs(mailboxTopicKey(recipient.pre, "/receipt"));
        assertEquals(published, [message, witnessWire], "the worker preserves the existing local mailbox wire");

        const failure = new Error("replay construction failed");
        const msgs = {
          *[Symbol.iterator]() {
            yield message;
            throw failure;
          },
        };
        runtime.respondant.work.append(replayOf(msgs, { dest: recipient.pre }));
        assertStrictEquals(assertThrows(() => runtime.respondant.respondOnce(witness)), failure);
        assertEquals(runtime.postman.hasPending, false, "a partial replay is not sent");
      } finally {
        yield* runtime.close();
      }
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("witness source verifies actual counted Hab output before EOF and joins cancellation", async () => {
  await run(function*() {
    const source = yield* createHabery({
      name: `witness-progress-source-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    const provider = yield* createHabery({
      name: `witness-progress-provider-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    try {
      const witness = provider.makeHab("witness", undefined, { transferable: false });
      const controller = source.makeHab("controller", undefined, { wits: [witness.pre], toad: 1 });
      // Real replay/interaction producers supply their own counted attachment boundaries.
      assertEquals(provider.db.getKever(controller.pre), null, "the receiver has no controller state yet");
      const first = acceptedEventReplayMessage(source, controller.pre, 0).message;
      const later = controller.interact();
      const runtime = yield* createAgentRuntime(
        provider,
        new FetchHttpClient(),
        systemClock,
        { enableMailboxStore: true },
      );
      const seen = Promise.withResolvers<void>(), returning = Promise.withResolvers<void>();
      const cleanup = Promise.withResolvers<void>();
      let continued = false, eof = false;
      const task = run(function*() {
        yield* runtime.reactor.process(
          async function*(signal) {
            try {
              yield first;
              seen.resolve();
              await new Promise<never>((_, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
              });
              yield later;
              eof = true;
            } finally {
              returning.resolve();
              await cleanup.promise;
            }
          },
          { local: true, escrows: true },
        );
        continued = true;
      });
      const timeout = setTimeout(() => seen.reject(new Error("Witness acceptance waited for source EOF")), 2000);
      try {
        yield* call(() => seen.promise);
        assertEquals(provider.db.getKever(controller.pre)?.sn, 0);
        runtime.respondant.respondOnce(witness);
        assertEquals(provider.db.wigs.get(dgKey(controller.pre, provider.db.getKever(controller.pre)!.said)).length, 1);
        assertEquals([eof, continued], [false, false]);
        let halted = false;
        const halt = task.halt().then(() => halted = true);
        yield* call(() => returning.promise);
        assertEquals(halted, false);
        cleanup.resolve();
        yield* call(() => halt);
        assertEquals(continued, false);
        assertEquals(provider.db.getKever(controller.pre)?.sn, 0, "cancelled input cannot deliver its later event");

        yield* runtime.reactor.processBytes(later, { local: true, escrows: true });
        assertEquals(provider.db.getKever(controller.pre)?.sn, 1);
      } finally {
        clearTimeout(timeout);
        cleanup.resolve();
        yield* call(() => task.halt());
        yield* runtime.close();
      }
    } finally {
      yield* provider.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("the responder reports a preparation failure and progresses signed ingress during paused HTTP delivery", async () => {
  let arrived!: () => void, release!: () => void;
  const receiving = new Promise<void>((resolve) => arrived = resolve);
  const gate = new Promise<void>((resolve) => release = resolve);
  const abort = new AbortController();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, signal: abort.signal, onListen() {} },
    async (request) => {
      await readCesrRequestBytes(request);
      arrived();
      await gate;
      return new Response(null, { status: 204 });
    },
  );
  try {
    await run(function*() {
      const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
      const remote = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
      const sender = hby.makeHab("sender"),
        recipient = hby.makeHab("recipient"),
        controller = remote.makeHab("controller");
      const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock);
      try {
        yield* settleRuntimeIngress(runtime, [
          recipient.makeLocScheme(`http://127.0.0.1:${server.addr.port}`, recipient.pre, "http"),
          recipient.makeEndRole(recipient.pre, EndpointRoles.controller, true),
          acceptedEventReplayMessage(remote, controller.pre, 0).message,
        ]);
        takeOwed(runtime); // Endpoint/KEL fixture setup is separate from the reply under test.
        const body = replyEvent("/loc/scheme", { eid: sender.pre, scheme: "http", url: "http://sender.test/" });
        const answer = replyOf(body, { src: sender.pre, dest: recipient.pre });
        const endorse = sender.endorse;
        const active = runtime;
        active.respondant.work.append(answer);

        const failure = new Error("signing failed");
        sender.endorse = () => {
          throw failure;
        };
        try {
          assertStrictEquals(assertThrows(() => active.respondant.respondOnce(sender)), failure);
          assertEquals(active.postman.hasPending, false);
        } finally {
          sender.endorse = endorse;
        }
        active.respondant.work.append(answer);
        let returned = false;
        active.respondant.respondOnce(sender);
        const sending = yield* spawn(function*() {
          yield* active.postman.process();
          returned = true;
        });
        let progress!: () => void;
        const progressed = new Promise<void>((resolve) => progress = resolve);
        let fail!: (error: Error) => void;
        const expired = new Promise<never>((_, reject) => fail = reject);
        const deadline = setTimeout(() => fail(new Error("Guarded ingress waited for paused delivery")), 2000);
        try {
          yield* call(() => Promise.race([receiving, expired]));
          assertEquals(owedBy(active), [], "source removal follows admitted transfer");
          const later = controller.interact();
          const accepting = yield* spawn(function*() {
            yield* active.reactor.process((signal) => chunkBytes(later, { signal }), { local: true });
            progress();
          });
          yield* call(() => Promise.race([progressed, expired]));
          assertEquals(returned, false, "the real HTTP delivery is still paused");
          assertEquals(hby.db.getKever(controller.pre)?.sn, 1, "verified input progresses before delivery returns");
          assertEquals(active.postman.hasPending, true);
          release();
          yield* accepting;
          yield* sending;
          yield* active.postman.process();
          assertEquals(takeOwed(active), [
            { kind: "acknowledge", serder: controller.kever!.serder, receipt: true, witness: null },
          ]);
        } finally {
          clearTimeout(deadline);
          release();
          yield* sending.halt();
          yield* active.close();
        }
      } finally {
        release();
        yield* runtime.close();
        yield* remote.close(true);
        yield* hby.close(true);
      }
    });
  } finally {
    release();
    abort.abort();
    await server.finished;
  }
});

Deno.test("witness recovery queries use the concrete query owner and sign only once", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const witness = hby.makeHab("witness", undefined, { transferable: false, ncount: 0 });
    const subject = hby.makeHab("subject");
    hby.db.locs.pin([subject.pre, "http"], { url: "http://query.test/" });
    let signatures = 0, sent = 0;
    const query = witness.query;
    witness.query = function(...args) {
      signatures++;
      return query.apply(this, args);
    };
    const runtime = yield* createAgentRuntime(
      hby,
      httpClient(async (url, init) => {
        const wire = await readCesrRequestBytes(new Request(url, init));
        const { messages } = await inspectCesrStream(wire);
        assertEquals(messages.length, 1);
        if (messages[0].ilk === "qry") sent++;
        return new Response(null, { status: 204 });
      }),
      systemClock,
    );
    try {
      runtime.querying.configure({ hab: witness });
      runtime.querying.work.append(
        ask({
          answerWithinMs: QUERY_ANSWER_LIMIT_MS,
          pre: subject.pre,
          src: subject.pre,
          route: "logs",
          q: {},
          wits: [subject.pre],
        }),
      );
      assertEquals([signatures, sent, runtime.querying.hasPendingWork()], [0, 0, true]);
      yield* runtime.querying.deliverOnce();
      assertEquals([signatures, sent, runtime.querying.hasPendingWork()], [1, 1, false]);
    } finally {
      witness.query = query;
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("app/runtime-responder - a receipt for the runtime's own group is consumed without a delivery attempt", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const other = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock);
    try {
      const member = hby.makeHab("member"), peer = other.makeHab("peer");
      for (const wire of other.db.clonePreIter(peer.pre, 0)) {
        yield* dispatchEnvelope(envelopeFromFrame(parseBytes(wire)[0]), hby.rvy, hby.kevery);
      }
      const mids = [member.pre!, peer.pre!];
      const created = hby.makeGroupHab("group", member, mids, mids, undefined, { isith: "1", nsith: "1", toad: 0 });
      runtime.respondant.work.append({
        kind: "acknowledge",
        serder: created.serder,
        receipt: true,
        witness: null,
      });
      runtime.respondant.respondOnce(member);
      assertEquals([runtime.respondant.hasPending, runtime.postman.evts.length], [false, 0]);
    } finally {
      yield* runtime.close();
      yield* other.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("app/runtime-responder - a receipt with no end role to send to is never attempted", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const other = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock);
    try {
      const sender = hby.makeHab("sender"), stranger = other.makeHab("stranger");
      for (const wire of other.db.clonePreIter(stranger.pre, 0)) {
        yield* dispatchEnvelope(envelopeFromFrame(parseBytes(wire)[0]), hby.rvy, hby.kevery);
      }
      // The stranger is known but has declared no end role, so there is nowhere to send its receipt.
      runtime.respondant.work.append({
        kind: "acknowledge",
        serder: stranger.kever!.serder,
        receipt: true,
        witness: null,
      });
      runtime.respondant.respondOnce(sender);
      assertEquals([runtime.respondant.hasPending, runtime.postman.evts.length], [false, 0]);
    } finally {
      yield* runtime.close();
      yield* other.close(true);
      yield* hby.close(true);
    }
  });
});
