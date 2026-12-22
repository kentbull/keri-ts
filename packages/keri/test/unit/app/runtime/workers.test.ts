/**
 * The workers that sleep on packets: authentication, cue routing and query delivery. With nothing to do they arm no
 * timer, so a missing packet leaves work unrun; no test here advances the clock past a deadline to make work run.
 * The retry times of TEL publication and delegation sends are tested here too.
 */
import { type Operation, run, sleep, spawn } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import { MtrDex, type Siger, Signer, Vrsn_2_0 } from "../../../../../cesr/mod.ts";
import { publishPendingTel } from "../../../../src/app/credentials/tel-publishing.ts";
import { Poster } from "../../../../src/app/delivery/forwarding.ts";
import {
  Anchorer,
  DELEGATION_ANCHOR_QUERY_RETRY_MS,
  retryDelegatorWitnessQuery,
} from "../../../../src/app/identity/delegating.ts";
import { acceptedEventReplayMessage, type Habery } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { UNSENDABLE_QUERY_LIMIT_MS } from "../../../../src/app/queries/witness-inquisitor.ts";
import { type AgentRuntime, createAgentRuntime, factWiring } from "../../../../src/app/runtime/agent-runtime.ts";
import { cueDo, PARKED_CUE_LIMIT_MS } from "../../../../src/app/runtime/cue-runtime.ts";
import { PROTOCOL_TOCK_MS } from "../../../../src/app/runtime/doing.ts";
import { connectFacts, factRouterDo } from "../../../../src/app/runtime/fact-router.ts";
import type { RetryBackoff } from "../../../../src/app/runtime/retry-backoff.ts";
import { chunkBytes } from "../../../../src/app/transport/byte-source.ts";
import { witnessReceiptPost } from "../../../../src/app/witness/http-endpoints.ts";
import {
  drainWitnessCues,
  processWitnessIngress,
  processWitnessIngressSource,
} from "../../../../src/app/witness/ingress.ts";
import type { AgentCue, QueryRequest } from "../../../../src/core/cues.ts";
import { Deck } from "../../../../src/core/deck.ts";
import type { Fact } from "../../../../src/core/packets.ts";
import { incept, reply } from "../../../../src/core/protocol-eventing.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { Schemes } from "../../../../src/core/schemes.ts";
import { TelPublication } from "../../../../src/vdr/tel-publication.ts";
import { FakeRuntimeHttpClient, ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

/** Let every pending microtask and settled promise run. */
function* flush(): Operation<void> {
  yield* sleep(5);
}

/** Advance the manual clock and let what it released run. */
function* elapse(clock: ManualRuntimeClock, ms: number = PROTOCOL_TOCK_MS): Operation<void> {
  clock.advance(ms);
  yield* flush();
}

/** A runtime over a fresh temporary store and a manual clock. */
function* compose(): Operation<{ hby: Habery; runtime: AgentRuntime; clock: ManualRuntimeClock }> {
  const clock = new ManualRuntimeClock(0);
  const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
  const runtime = yield* createAgentRuntime(hby, new FakeRuntimeHttpClient(), clock);
  return { hby, runtime, clock };
}

/** Count calls of `target[method]`, keeping its behavior. */
function counted(target: object, method: string): () => number {
  let calls = 0;
  // deno-lint-ignore no-explicit-any
  const owner = target as any, original = owner[method].bind(owner);
  owner[method] = (...args: unknown[]) => {
    calls++;
    return original(...args);
  };
  return () => calls;
}

/** Run the router over `runtime`'s wiring, as `runAgentRuntime` does. */
function* route(runtime: AgentRuntime): Operation<void> {
  const facts = new Deck<Fact>();
  connectFacts([runtime.hby.db.facts, runtime.hby.mgr.facts], facts);
  yield* spawn(() => factRouterDo(facts, factWiring(runtime)));
  yield* flush();
}

Deno.test("the authentication worker runs for its packets, one tock apart, and arms no timer while idle", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* compose();
    try {
      yield* route(runtime);
      runtime.authenticator.work.clear();
      const passes = counted(runtime.authenticator, "processOnce");
      yield* spawn(() => runtime.authenticator.authDo(clock));
      runtime.authenticator.work.append({ kind: "started" });
      yield* flush();
      assertEquals([passes(), clock.pendingTimers], [1, 1], "a pass at start, then one tock");
      runtime.authenticator.work.append({ kind: "started" });
      yield* flush();
      assertEquals(passes(), 1, "a packet during the rest waits for it");
      yield* elapse(clock);
      assertEquals(passes(), 2, "and runs one tock later");
      yield* elapse(clock);
      yield* elapse(clock, 3_600_000);
      assertEquals([passes(), clock.pendingTimers], [2, 0], "an hour passes with no pass and no timer");
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("a well-known job queued before its identifier is known is authenticated when the key state is accepted", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* compose();
    const source = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    try {
      const sender = source.makeHab("sender");
      yield* route(runtime);
      yield* spawn(() => runtime.authenticator.authDo(clock));
      yield* flush();
      yield* elapse(clock);
      const url = `http://auth.test/.well-known/keri/oobi/${sender.pre}`;
      runtime.oobiery.resolve(url);
      yield* flush();
      assertEquals([hby.db.woobi.cnt(), hby.db.rmfa.cnt()], [1, 0], "it waits for the key state");
      yield* elapse(clock);
      yield* elapse(clock);
      assertEquals(clock.pendingTimers, 0, "waiting arms no timer");
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, sender.pre, 0).message);
      yield* flush();
      for (let pass = 0; pass < 3; pass++) yield* elapse(clock);
      assertEquals([hby.db.woobi.cnt(), hby.db.mfa.cnt(), hby.db.rmfa.cnt()], [0, 0, 1]);
      assertEquals(clock.pendingTimers, 0);
    } finally {
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("each committing owner publishes its fact, and the router delivers it where it is wired", async () => {
  await run(function*() {
    const { hby, runtime } = yield* compose();
    try {
      const sent = new Deck<Fact>(), kept = new Deck<Fact>();
      connectFacts([hby.db.facts], sent);
      connectFacts([hby.mgr.facts], kept);
      const kinds = () => [...sent].map((fact) => fact.kind);
      const hab = hby.makeHab("local", undefined, { toad: 0, wits: [] });
      assertEquals(kinds(), ["kel", "habitat"], "a local inception is committed by the Habery's own processor");
      sent.clear();
      yield* runtime.reactor.processBytes(hab.makeLocScheme("http://loc.test/", hab.pre, Schemes.http));
      yield* runtime.reactor.processBytes(hab.makeEndRole(hab.pre, Roles.controller, true));
      assertEquals(kinds(), ["location", "endRole"]);
      sent.clear();
      runtime.oobiery.resolve(`http://auth.test/.well-known/keri/oobi/${hab.pre}`);
      assertEquals(kinds(), ["oobi"]);
      sent.clear();
      kept.clear();
      hby.mgr.hold([Signer.random({ code: MtrDex.Ed25519_Seed })]);
      assertEquals([...kept].map((packet) => packet.kind), ["signerHeld"]);
      hby.db.facts.disconnect();
      hby.mgr.facts.disconnect();
      runtime.authenticator.work.clear();
      runtime.querying.work.clear();
      runtime.cues.clear();
      yield* route(runtime);
      for (const fact of kept) hby.mgr.facts.send(fact);
      yield* flush();
      assertEquals([...runtime.cues].map((cue) => cue.kin), ["routerSignable"]);
      assertEquals([...runtime.querying.work].map((packet) => packet.kind), ["signerHeld"]);
      assertEquals([...runtime.authenticator.work], []);
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

/** A keyless habitat, its signer not yet held, and a reply cue only it can sign. */
function keylessReply(hby: Habery) {
  const peer = hby.makeHab("peer");
  const signer = Signer.random({ code: MtrDex.Ed25519_Seed, transferable: false });
  const serder = incept([signer.verfer.qb64], { version: Vrsn_2_0, code: signer.verfer.code, nsith: "0", toad: 0 });
  const keyless = hby.makeSignedHab("keyless", undefined, {
    serder,
    sigers: [signer.sign(serder.raw, { index: 0 }) as Siger],
  });
  const body = reply("/ksn", { i: keyless.pre }, { pre: keyless.pre, pvrsn: Vrsn_2_0 });
  const cue: AgentCue = { kin: "reply", serder: body, src: keyless.pre, dest: peer.pre };
  return { keyless, signer, cue };
}

Deno.test("an unsignable cue is parked with only its expiry pending, and holding the signer sends it", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* compose();
    try {
      const { keyless, signer, cue } = keylessReply(hby);
      yield* route(runtime);
      yield* spawn(() => cueDo(runtime, { hab: keyless }));
      runtime.cues.append(cue);
      yield* flush();
      yield* elapse(clock);
      yield* elapse(clock); // past the rest after the parking pass
      assertEquals([runtime.cues.length, runtime.postman.evts.length, clock.pendingTimers], [0, 0, 1]);
      hby.mgr.hold([signer]);
      yield* flush();
      assertEquals(runtime.postman.evts.length, 1, "sent with no clock advance");
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("a parked cue is dropped at its limit", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* compose();
    try {
      const { keyless, signer, cue } = keylessReply(hby);
      yield* route(runtime);
      yield* spawn(() => cueDo(runtime, { hab: keyless }));
      runtime.cues.append(cue);
      yield* flush();
      yield* elapse(clock);
      yield* elapse(clock);
      yield* elapse(clock, PARKED_CUE_LIMIT_MS);
      yield* elapse(clock);
      assertEquals(clock.pendingTimers, 0);
      hby.mgr.hold([signer]);
      yield* flush();
      assertEquals(runtime.postman.evts.length, 0, "nothing was kept to send");
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("an unsendable query is parked until a wake or its limit", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* compose();
    try {
      const signer = hby.makeHab("signer");
      runtime.querying.configure({ hab: signer });
      const passes = counted(runtime.querying, "deliveryPass");
      yield* spawn(() => runtime.querying.deliverDo(PROTOCOL_TOCK_MS));
      runtime.querying.enqueue({ pre: "EBfdlu8R27Fbx-ehrqwImnK-8Cm79sqbAQ4MmvEAYqao", route: "logs", q: {} });
      yield* flush();
      yield* elapse(clock);
      yield* elapse(clock);
      assertEquals([passes(), clock.pendingTimers], [2, 1], "the only timer is the expiry");
      yield* elapse(clock, 60_000);
      assertEquals(passes(), 2);
      runtime.querying.work.append({ kind: "location", eid: "Eunrelated" });
      yield* flush();
      assertEquals(passes(), 3, "a wake tries it again at once");
      yield* elapse(clock);
      yield* elapse(clock, UNSENDABLE_QUERY_LIMIT_MS);
      yield* elapse(clock);
      assertEquals([runtime.querying.hasPendingWork(), clock.pendingTimers], [false, 0]);
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("a parked cue is retried when key state is accepted", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* compose();
    const source = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    try {
      const sender = source.makeHab("sender");
      const { keyless, signer, cue } = keylessReply(hby);
      hby.mgr.hold([signer]);
      // Stands for any way acceptance makes a habitat able to sign, such as a group taking a member's contribution.
      const canSign = keyless.canSign.bind(keyless);
      keyless.canSign = () => false;
      yield* route(runtime);
      yield* spawn(() => cueDo(runtime, { hab: keyless }));
      runtime.cues.append(cue);
      yield* flush();
      for (let tock = 0; tock < 3; tock++) yield* elapse(clock);
      assertEquals(runtime.postman.evts.length, 0);
      keyless.canSign = canSign;
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, sender.pre, 0).message);
      yield* flush();
      assertEquals(runtime.postman.evts.length, 1);
    } finally {
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("a parked query goes out when the key state, location and end role it lacks are accepted", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* compose();
    const source = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    try {
      hby.makeHab("signer");
      const remote = source.makeHab("remote");
      const passes = counted(runtime.querying, "deliveryPass");
      yield* route(runtime);
      yield* spawn(() => runtime.querying.deliverDo(PROTOCOL_TOCK_MS));
      runtime.querying.enqueue({ pre: remote.pre, route: "logs", q: {} });
      yield* flush();
      yield* elapse(clock);
      const facts = [
        acceptedEventReplayMessage(source, remote.pre, 0).message,
        remote.makeLocScheme("http://remote.test/", remote.pre, Schemes.http),
        remote.makeEndRole(remote.pre, Roles.controller, true),
      ];
      for (const [index, message] of facts.entries()) {
        const before = passes();
        yield* runtime.reactor.processBytes(message);
        yield* flush();
        yield* elapse(clock);
        assert(passes() > before, `message ${index} wakes the query sender`);
      }
      assertEquals(runtime.querying.hasPendingWork(), false, "sent long before its limit");
    } finally {
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("a query with no habitat to sign it goes out when one is created, and one with no signer when it is held", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* compose();
    const source = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    try {
      const remote = source.makeHab("remote");
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, remote.pre, 0).message);
      yield* runtime.reactor.processBytes(remote.makeLocScheme("http://remote.test/", remote.pre, Schemes.http));
      yield* runtime.reactor.processBytes(remote.makeEndRole(remote.pre, Roles.controller, true));
      yield* route(runtime);
      yield* spawn(() => runtime.querying.deliverDo(PROTOCOL_TOCK_MS));
      runtime.querying.enqueue({ pre: remote.pre, route: "logs", q: {} });
      yield* flush();
      yield* elapse(clock);
      yield* elapse(clock);
      assertEquals(runtime.querying.hasPendingWork(), true);
      const signer = hby.makeHab("signer");
      yield* flush();
      yield* elapse(clock);
      assertEquals(runtime.querying.hasPendingWork(), false, "the new habitat signs it");

      const canSign = signer.canSign.bind(signer);
      signer.canSign = () => false;
      runtime.querying.enqueue({ pre: remote.pre, route: "logs", q: { s: "0" } });
      yield* flush();
      yield* elapse(clock);
      yield* elapse(clock);
      assertEquals(runtime.querying.hasPendingWork(), true);
      signer.canSign = canSign;
      hby.mgr.hold([Signer.random({ code: MtrDex.Ed25519_Seed })]);
      yield* flush();
      yield* elapse(clock);
      assertEquals(runtime.querying.hasPendingWork(), false, "any held signer retries what is parked");
    } finally {
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("a witness that does not receipt a TEL event is retried at backoff times", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(0), retries = new Map<string, RetryBackoff>();
    let attempts = 0;
    const publication = {
      advance: () => false,
      hasAllReceipts: () => false,
      pendingReceipts: () => [{ pre: "regk", sn: 0, issuer: "issuer", anchorSn: 0 }],
      pendingPublications: () => [],
    } as unknown as TelPublication;
    const receiptor = {
      *attempt() {
        attempts++;
        return { kind: "unreachable" };
      },
    };
    const at: number[] = [];
    for (const step of [0, 999, 1, 1_999, 1]) {
      clock.advance(step);
      // deno-lint-ignore no-explicit-any
      yield* publishPendingTel(null!, publication, receiptor as any, null!, clock, retries);
      at.push(attempts);
    }
    assertEquals(at, [1, 1, 2, 2, 3]);
  });
});

Deno.test("a delegation request that cannot be delivered is sent again at backoff times", async () => {
  await run(function*() {
    const { hby, clock } = yield* compose();
    try {
      const delegator = hby.makeHab("delegator"), proxy = hby.makeHab("proxy");
      const delegate = hby.makeHab("delegate", undefined, { delpre: delegator.pre });
      let sends = 0;
      const postman = {
        sendExchange: () => ({}),
        *wait() {
          sends++;
          return { kin: "failed", error: new Error("unreachable") };
        },
      } as unknown as Poster;
      const anchorer = new Anchorer(hby, postman, { enqueue() {} }, null, new FakeRuntimeHttpClient(), clock);
      anchorer.beginLatest(delegate.pre, 0, { communicationHab: proxy });
      const at: number[] = [];
      for (const step of [0, 999, 1, 1_999, 1]) {
        clock.advance(step);
        yield* anchorer.processAllOnce();
        at.push(sends);
      }
      assertEquals(at, [1, 1, 2, 2, 3]);
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("the delegator witness anchor query is repeated by time, not by pass", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(0);
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    try {
      const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
      hby.db.locs.pin([witness.pre, Schemes.http], { url: "http://witness.test/" });
      const delegator = hby.makeHab("delegator", undefined, { wits: [witness.pre], toad: 1 });
      const delegate = hby.makeHab("delegate", undefined, { delpre: delegator.pre });
      const serder = hby.db.getEvtSerder(delegate.pre, delegate.pre)!;
      const queries: QueryRequest[] = [];
      const deps = {
        hby,
        querying: { enqueue: (q: QueryRequest) => void queries.push(q) },
        queriedAt: new Map(),
        clock,
      };
      const at: number[] = [];
      for (const step of [0, DELEGATION_ANCHOR_QUERY_RETRY_MS - 1, 1, 0]) {
        clock.advance(step);
        retryDelegatorWitnessQuery(deps, serder, delegate);
        at.push(queries.length);
      }
      assertEquals(at, [1, 1, 2, 2]);
      assert(queries[0].pre === delegator.pre);
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("witness ingress takes its own cues before an escrow retry can suspend it", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* compose();
    const source = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    try {
      const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
      hby.makeHab("other", undefined, { toad: 0, wits: [] }); // so the cue worker has no signer of its own to choose
      const controller = source.makeHab("controller", undefined, { toad: 1, wits: [witness.pre] });
      runtime.cues.clear();
      runtime.exc.processEscrows = function*() {
        yield* flush();
        return null;
      };
      yield* spawn(() => cueDo(runtime));
      yield* flush();
      const { message } = acceptedEventReplayMessage(source, controller.pre, 0);
      yield* processWitnessIngressSource(runtime, witness, (signal) => chunkBytes(message, { signal }), {
        local: true,
      });
      assert(runtime.postman.evts.length > 0, "the witness answered the event");
      assertEquals(clock.pendingTimers, 0);
    } finally {
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("a receipt request sends the replay its event releases, and not the receipt it returns itself", async () => {
  await run(function*() {
    const { hby, runtime } = yield* compose();
    const source = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    try {
      const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
      hby.db.locs.pin([witness.pre, Schemes.http], { url: "http://witness.test/" });
      const delegator = source.makeHab("delegator", undefined, { toad: 1, wits: [witness.pre] });
      const delegate = source.makeHab("delegate", undefined, { toad: 0, wits: [] });
      // The delegate waits for its delegator's approval by asking the delegator's witness for the anchoring event.
      const seal = { i: delegate.pre, s: "0", d: delegate.pre };
      const query = delegate.query(delegator.pre, witness.pre, { route: "logs", q: { fn: "0", s: "0", a: seal } });
      for (const hab of [delegator, delegate]) {
        const { message } = acceptedEventReplayMessage(source, hab.pre, 0);
        yield* processWitnessIngress(runtime, witness, message, { local: true });
      }
      yield* processWitnessIngress(runtime, witness, query, { local: true });
      assertEquals(hby.db.qnfs.cnt(), 1, "the query waits for the anchor");
      runtime.postman.evts.clear();

      const result = yield* witnessReceiptPost(runtime, witness, delegator.interact({ data: [seal] }));

      assertEquals(result.kind, "accepted");
      assertEquals(hby.db.qnfs.cnt(), 0, "the approval released the query");
      const sent = runtime.postman.evts.toArray().map(({ dest, topic }) => ({ dest, topic }));
      assert(sent.length > 0, "the replay was sent");
      assert(sent.every(({ dest, topic }) => dest === delegate.pre && topic === "/replay"), JSON.stringify(sent));
    } finally {
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("a witness drain leaves the cue router's packets on the shared Deck", async () => {
  await run(function*() {
    const { hby, runtime } = yield* compose();
    try {
      const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
      runtime.cues.clear();
      runtime.cues.append({ kin: "routerSignable" });
      yield* drainWitnessCues(runtime, witness, runtime.cues);
      assertEquals(runtime.cues.toArray(), [{ kin: "routerSignable" }]);
    } finally {
      yield* hby.close(true);
    }
  });
});
