/** Queries sent over TCP: an attester answers on the same connection, and a relay does not. */
import { concatBytes } from "cesr-ts";
import { call, type Operation, run } from "effection";
import { assert, assertEquals, assertInstanceOf } from "jsr:@std/assert";
import type { Relay } from "../../../../src/app/delivery/relaying.ts";
import { WitnessInquisitor } from "../../../../src/app/queries/witness-inquisitor.ts";
import { NodeHttpClient } from "../../../../src/app/transport/node-http-client.ts";
import { TransportError } from "../../../../src/app/transport/transport-error.ts";
import { QUERY_ANSWER_LIMIT_MS, type QueryRequest } from "../../../../src/core/requests.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { Schemes } from "../../../../src/core/schemes.ts";
import { composeRuntime, elapse, settle, temporaryHabery } from "../../../support/packet-runtime.ts";
import { listen, observed, until } from "../../../support/tcp-peer.ts";

/** An asker, and an attester that holds the log of `subject` and answers what the test lets it. */
function* scene() {
  const { hby, runtime, clock } = yield* composeRuntime();
  const remoteHby = yield* temporaryHabery();
  const subject = remoteHby.makeHab("subject");
  subject.interact();
  const signer = hby.makeHab("asker");
  const attester = hby.makeHab("attester", undefined, { transferable: false }).pre;
  const replay = [...remoteHby.db.clonePreIter(subject.pre)];
  const inquisitor = (relay: Relay | null) =>
    new WitnessInquisitor(hby, runtime.protocol, new NodeHttpClient(), clock, relay);
  const request: QueryRequest = {
    answerWithinMs: QUERY_ANSWER_LIMIT_MS,
    pre: subject.pre,
    signer: signer.pre,
    src: attester,
    wits: [attester],
    route: "logs",
    q: {},
  };
  return {
    hby,
    clock,
    signer,
    attester,
    replay,
    inquisitor,
    request,
    accepted: () => hby.db.getKever(subject.pre)?.sn,
    *close(): Operation<void> {
      yield* runtime.close();
      yield* hby.close(true);
      yield* remoteHby.close(true);
    },
  };
}

Deno.test("a query keeps output open until its answer comes, and processes the whole replay", async () => {
  await run(function*() {
    const { hby, attester, replay, inquisitor, request, accepted, clock, close } = yield* scene();
    // The rest of the replay follows only after the sender ended its output.
    const peer = yield* listen((socket) => {
      socket.once("end", () => socket.end(replay[1]));
    });
    hby.db.locs.pin([attester, Schemes.tcp], { url: peer.url });
    const querying = inquisitor(null);
    querying.enqueue(request);
    const result = yield* observed(querying.deliverOnce());
    yield* call(() => peer.reached.promise);
    yield* settle();
    yield* elapse(clock, QUERY_ANSWER_LIMIT_MS - 1);
    assertEquals([peer.sawEnd, result.outcome], [false, "pending"]);
    peer.socket!.write(replay[0]);
    yield* until(() => result.outcome !== "pending");
    assertEquals([result.outcome, accepted()], ["sent", 1]);
    yield* close();
  });
});

Deno.test("a query without an answer fails at its limit, and the next one is sent then", async () => {
  await run(function*() {
    const { hby, attester, replay, inquisitor, request, accepted, clock, close } = yield* scene();
    const peer = yield* listen((socket, { connections }) => {
      const isAnswered = connections === 2;
      socket.once("data", () => isAnswered && socket.write(concatBytes(...replay)));
      socket.once("end", () => socket.end());
    });
    hby.db.locs.pin([attester, Schemes.tcp], { url: peer.url });
    const querying = inquisitor(null);
    querying.enqueue({ ...request, route: "logs", q: { s: "9" } });
    querying.enqueue(request);
    const first = yield* observed(querying.deliverOnce());
    yield* call(() => peer.reached.promise);
    yield* settle();
    yield* elapse(clock, QUERY_ANSWER_LIMIT_MS - 1);
    assertEquals([first.outcome, peer.connections], ["pending", 1], "one worker sends one query at a time");
    yield* elapse(clock, 1);
    yield* until(() => first.outcome !== "pending");
    assertInstanceOf(first.error, TransportError);
    assertEquals(accepted(), undefined);
    yield* querying.deliverOnce();
    assertEquals([peer.connections, accepted()], [2, 1]);
    yield* close();
  });
});

Deno.test("each query fails at the limit its own caller stated", async () => {
  await run(function*() {
    const { hby, attester, inquisitor, request, clock, close } = yield* scene();
    const peer = yield* listen((socket) => {
      socket.once("end", () => socket.end());
    });
    hby.db.locs.pin([attester, Schemes.tcp], { url: peer.url });
    const querying = inquisitor(null);
    for (const answerWithinMs of [2_000, 20_000]) {
      const asked = peer.connections;
      querying.enqueue({ ...request, answerWithinMs });
      const sent = yield* observed(querying.deliverOnce());
      yield* until(() => peer.connections > asked);
      yield* settle();
      yield* elapse(clock, answerWithinMs - 1);
      assertEquals(sent.outcome, "pending", `still waiting just before ${answerWithinMs} ms`);
      yield* elapse(clock, 1);
      yield* until(() => sent.outcome !== "pending");
      assertInstanceOf(sent.error, TransportError);
    }
    yield* close();
  });
});

Deno.test("a query to a relay expects nothing on the connection", async () => {
  await run(function*() {
    const { hby, signer, attester, inquisitor, request, clock, close } = yield* scene();
    const peer = yield* listen((socket) => {
      socket.once("end", () => socket.end());
    });
    hby.db.locs.pin([attester, Schemes.tcp], { url: peer.url });
    hby.db.ends.pin([signer.pre, Roles.mailbox, attester], { allowed: true });
    const querying = inquisitor({ aid: attester, oobi: "" });
    querying.enqueue(request);
    const result = yield* observed(querying.deliverOnce());
    // The clock never moves: the relay answers into the mailbox.
    yield* until(() => result.outcome !== "pending");
    assertEquals([result.outcome, peer.sawEnd, clock.pendingTimers], ["sent", true, 0]);
    assert(peer.receivedBytes > 0);
    yield* close();
  });
});
