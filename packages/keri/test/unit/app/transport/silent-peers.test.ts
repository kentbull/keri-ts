/** Every caller of the network gives up on a peer that accepts a request and never answers, and says so in its own terms. */
import { type Operation, run, spawn } from "effection";
import { assertEquals, assertInstanceOf } from "jsr:@std/assert";
import { acceptedEventReplayMessage } from "../../../../src/app/identity/habbing.ts";
import { postMailboxAdminCesr, postMailboxAdminMultipart } from "../../../../src/app/mailbox/mailbox-admin.ts";
import { NETWORK_ATTEMPT_LIMIT_MS } from "../../../../src/app/transport/attempt.ts";
import { NO_RESPONSE } from "../../../../src/app/transport/expected-response.ts";
import { TransportError } from "../../../../src/app/transport/transport-error.ts";
import {
  deliverWitnessMessage,
  getWitnessReceiptEndpoint,
  pollWitnessReceipt,
  postWitnessReceiptEndpoint,
  WITNESS_RECEIPT_LIMIT_MS,
} from "../../../../src/app/witness/receipt-client.ts";
import { registerWithWitness } from "../../../../src/app/witness/registration.ts";
import { Schemes } from "../../../../src/core/schemes.ts";
import { resolveDidWebs } from "../../../../src/did/webs/resolving.ts";
import { composeRuntime, elapse, failureOf, type PacketRuntime, settle } from "../../../support/packet-runtime.ts";
import { FakeRuntimeHttpClient, silentPeer } from "../../../support/runtime-fakes.ts";

const PEER = "http://peer.test/";

/** Time to send the small bodies used here, rounded up. */
const UPLOAD_MS = 1_000;

/** A runtime whose one peer is silent. */
function* silentWorld(): Operation<PacketRuntime & { http: FakeRuntimeHttpClient }> {
  const world = yield* composeRuntime();
  const http = world.runtime.http as FakeRuntimeHttpClient;
  http.registerOrigin(PEER, silentPeer);
  return { ...world, http };
}

/** Run `call`, require that it still waits before the limit, and return what it came to at the limit. */
function* outcomeAtLimit<T>({ clock }: PacketRuntime, call: () => Operation<T>): Operation<T> {
  let ended = false;
  const task = yield* spawn(function*() {
    const outcome = yield* call();
    ended = true;
    return outcome;
  });
  yield* settle();
  yield* elapse(clock, NETWORK_ATTEMPT_LIMIT_MS - 1);
  assertEquals(ended, false, "the peer has its whole time");
  yield* elapse(clock, 1 + UPLOAD_MS);
  assertEquals(ended, true, "the caller gave up at the limit");
  return yield* task;
}

/** A witness habitat that `controller` reaches at the silent peer. */
function silentWitness({ hby }: PacketRuntime) {
  const witness = hby.makeHab("witness", undefined, { transferable: false });
  hby.db.locs.pin([witness.pre, Schemes.http], { url: PEER });
  return { witness, controller: hby.makeHab("controller") };
}

/** The accepted inception of `pre` with its signatures. */
function inceptionOf({ hby }: PacketRuntime, pre: string): Uint8Array {
  return acceptedEventReplayMessage(hby, pre, 0).message;
}

Deno.test("a silent witness ends a receipt request", async () => {
  await run(function*() {
    const world = yield* silentWorld();
    const { witness, controller } = silentWitness(world);
    const failure = yield* outcomeAtLimit(
      world,
      () =>
        failureOf(() =>
          postWitnessReceiptEndpoint(
            controller,
            witness.pre,
            inceptionOf(world, controller.pre),
            world.http,
            world.clock,
          )
        ),
    );
    assertInstanceOf(failure, TransportError);
  });
});

Deno.test("a silent witness ends a receipt lookup", async () => {
  await run(function*() {
    const world = yield* silentWorld();
    const { witness, controller } = silentWitness(world);
    const failure = yield* outcomeAtLimit(
      world,
      () =>
        failureOf(() =>
          getWitnessReceiptEndpoint(controller, witness.pre, { pre: controller.pre, sn: 0 }, world.http, world.clock)
        ),
    );
    assertInstanceOf(failure, TransportError);
  });
});

Deno.test("a silent witness is reported unreachable for an HTTP delivery", async () => {
  await run(function*() {
    const world = yield* silentWorld();
    const { witness, controller } = silentWitness(world);
    const message = inceptionOf(world, controller.pre);
    const delivery = yield* outcomeAtLimit(
      world,
      () => deliverWitnessMessage(controller, witness.pre, message, { ...world, protocol: null, expects: NO_RESPONSE }),
    );
    assertEquals(delivery.kind, "unreachable");
  });
});

Deno.test("a silent witness ends a registration", async () => {
  await run(function*() {
    const world = yield* silentWorld();
    const { witness, controller } = silentWitness(world);
    const target = { eid: witness.pre, url: PEER };
    const failure = yield* outcomeAtLimit(
      world,
      () => failureOf(() => registerWithWitness(controller, target, world.http, world.clock)),
    );
    assertInstanceOf(failure, TransportError);
  });
});

Deno.test("a silent mailbox ends both forms of an administration request", async () => {
  await run(function*() {
    const world = yield* silentWorld();
    const mailbox = world.hby.makeHab("mailbox").pre, bytes = new TextEncoder().encode("{}");
    const raw = yield* outcomeAtLimit(
      world,
      () => failureOf(() => postMailboxAdminCesr(world.http, world.clock, PEER, mailbox, bytes)),
    );
    const submission = { kel: bytes, delkel: new Uint8Array() };
    const form = yield* outcomeAtLimit(
      world,
      () => failureOf(() => postMailboxAdminMultipart(world.http, world.clock, PEER, mailbox, submission, bytes)),
    );
    assertInstanceOf(raw, TransportError);
    assertInstanceOf(form, TransportError);
  });
});

Deno.test("a silent host ends a did:webs resolution", async () => {
  await run(function*() {
    const world = yield* silentWorld();
    const { hby, runtime, clock, http } = world;
    const did = `did:webs:peer.test:${hby.makeHab("subject").pre}`;
    http.registerOrigin("https://peer.test", () => new Response(null, { status: 404 }));
    const failure = yield* outcomeAtLimit(
      world,
      () => failureOf(() => resolveDidWebs(runtime.vdr!, runtime.reactor, http, clock, { did, insecureHttp: false })),
    );
    assertInstanceOf(failure, TransportError);
  });
});

Deno.test("a silent well-known host fails its authentication", async () => {
  await run(function*() {
    const world = yield* silentWorld();
    const { hby, runtime } = world;
    const url = `${PEER}.well-known/keri/oobi/${hby.makeHab("subject").pre}`;
    hby.db.woobi.pin(url, { date: new Date(world.clock.now()).toISOString() });
    yield* outcomeAtLimit(world, function*() {
      while (yield* runtime.authenticator.processOnce());
    });
    assertEquals(hby.db.rmfa.get(url)?.state, "transport-failed");
  });
});

Deno.test("a witness that falls silent while it is asked for a receipt is asked for thirty seconds in all", async () => {
  await run(function*() {
    const world = yield* silentWorld(), { hby, clock, http } = world;
    const { witness, controller } = silentWitness(world);
    let asks = 0;
    http.registerOrigin(
      PEER,
      (request) => ++asks < 3 ? new Response("no receipt yet", { status: 404 }) : silentPeer(request),
    );
    const outcomes: unknown[] = [];
    yield* spawn(function*() {
      const { pre, kever } = controller;
      const { kind, status } =
        (yield* pollWitnessReceipt(controller, witness.pre, pre, 0, kever!.said, http, clock)) as {
          kind: string;
          status: number;
        };
      outcomes.push({ kind, status });
    });
    yield* settle();
    let waitedMs = 0;
    for (; waitedMs < WITNESS_RECEIPT_LIMIT_MS - 50; waitedMs += 50) yield* elapse(clock, 50);
    assertEquals([asks, outcomes], [3, []]);
    yield* elapse(clock, 50);
    assertEquals(outcomes, [{ kind: "reject", status: 408 }]);
    yield* world.runtime.close();
    yield* hby.close(true);
  });
});
