/**
 * Waiting work must cost nothing until something it waits on happens, and must survive the runtime stopping. Each test
 * drives the real store action and never advances the clock to a deadline to make work run.
 */
import { type Operation, run, sleep, spawn } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import { Diger, parseBytes, type Siger, TraitDex, Vrsn_2_0 } from "../../../../../cesr/mod.ts";
import { Exchanger } from "../../../../src/app/exchanges/exchanging.ts";
import { acceptedEventReplayMessage, type Habery } from "../../../../src/app/identity/habbing.ts";
import { type AgentRuntime, createAgentRuntime, runAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { MAX_TIMER_MS, packetOrDue } from "../../../../src/app/runtime/doing.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { AskSchedule } from "../../../../src/core/ask-schedule.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { TransIdxSigGroup } from "../../../../src/core/dispatch.ts";
import { exchange as exchangeMessage } from "../../../../src/core/exchange/protocol-exchanging.ts";
import { reply } from "../../../../src/core/protocol-eventing.ts";
import { incept as inceptRegistry } from "../../../../src/core/protocol-vdr-eventing.ts";
import {
  composeRuntime,
  counted,
  elapse,
  failureOf,
  flush,
  keylessReply,
  type PacketRuntime,
  temporaryHabery,
  tocks,
} from "../../../support/packet-runtime.ts";
import { countAsks } from "../../../support/requests.ts";
import { FakeRuntimeHttpClient, ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

/** A two-of-two identifier of `source` and a location reply carrying only the first of its signatures. */
function partiallySignedLocation(source: Habery) {
  const hab = source.makeHab("two", undefined, { icount: 2, isith: "2", ncount: 2, nsith: "2", toad: 0, wits: [] });
  const kever = hab.kever!;
  const body = reply("/loc/scheme", { eid: hab.pre, scheme: "http", url: "http://two.test/" }, {
    pvrsn: Vrsn_2_0,
    pre: hab.pre,
  });
  const sigers = source.mgr.sign(body.raw, { pubs: [kever.verfers[0].qb64], indexed: true }) as Siger[];
  const tsg = new TransIdxSigGroup(kever.prefixer, kever.sner, new Diger({ qb64: kever.said }), sigers);
  return { hab, body, tsg };
}

/**
 * Count the escrow passes that run while the clock moves past the re-ask time and then stands for two more seconds,
 * with nothing arriving. A worker at rest runs at most the one pass its old alarm owes it.
 */
function* passesPastTheAskTime(runtime: AgentRuntime, clock: ManualRuntimeClock): Operation<number> {
  const passes = counted(runtime.protocol, "processEscrowsOnce");
  yield* elapse(clock, 8_000);
  for (let tock = 0; tock < 64; tock++) yield* elapse(clock);
  return passes();
}

Deno.test("a reply whose signer is known but still short of its threshold leaves the escrow worker at rest", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    const source = yield* temporaryHabery();
    try {
      const { hab, body, tsg } = partiallySignedLocation(source);
      yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* tocks(clock);
      runtime.protocol.rvy.processReply({ serder: body, tsgs: [tsg] });
      yield* tocks(clock);
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, hab.pre, 0).message);
      yield* tocks(clock);
      assertEquals(hby.db.rpes.cnt(), 1, "one signature of two still waits");
      assert((yield* passesPastTheAskTime(runtime, clock)) <= 1, "nothing is asked, so nothing is due");
    } finally {
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("a transaction-state notice that moved on to wait for its event leaves the escrow worker at rest", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    const source = yield* temporaryHabery();
    try {
      const issuer = source.makeHab("issuer");
      const inception = acceptedEventReplayMessage(source, issuer.pre, 0).message;
      issuer.rotate();
      const rotation = acceptedEventReplayMessage(source, issuer.pre, 1).message;
      const vcp = inceptRegistry(issuer.pre, { cnfg: [TraitDex.NoBackers] });
      yield* runtime.reactor.processBytes(inception);
      yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* tocks(clock);
      const state = {
        vn: [1, 0],
        i: vcp.pre!,
        s: "0",
        d: vcp.said!,
        ii: issuer.pre,
        dt: new Date(clock.now()).toISOString().replace("Z", "000+00:00"),
        et: "vcp",
        bt: "0",
        b: [],
        c: [TraitDex.NoBackers],
      };
      const notice = reply(`/tsn/registry/${issuer.pre}`, state, { pre: issuer.pre });
      yield* runtime.reactor.processBytes(issuer.endorse(notice));
      yield* tocks(clock);
      const reger = runtime.vdr!.reger;
      assertEquals(reger.txnsb.escrowdb.cnt(), 1, "the notice waits for its signer's key state");
      yield* runtime.reactor.processBytes(rotation);
      yield* tocks(clock);
      assertEquals(reger.txnsb.escrowdb.cnt(), 1, "and then for the registry event");
      assert((yield* passesPastTheAskTime(runtime, clock)) <= 1, "nothing is asked, so nothing is due");
    } finally {
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("a deadline further off than one timer can hold does not fire at once", async () => {
  await run(function*() {
    const work = new Deck<string>();
    let woke = false;
    // The system clock: a longer setTimeout delay overflows to one millisecond.
    yield* spawn(function*() {
      yield* packetOrDue(systemClock, [work], Date.now() + 2 ** 32);
      woke = true;
    });
    yield* sleep(20);
    assertEquals(woke, false);
  });
});

Deno.test("a far deadline is slept through in pieces and still met", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(0), work = new Deck<string>();
    let woke = false;
    yield* spawn(function*() {
      yield* packetOrDue(clock, [work], MAX_TIMER_MS + 1_000);
      woke = true;
    });
    yield* elapse(clock, MAX_TIMER_MS);
    assertEquals([woke, clock.pendingTimers], [false, 1], "woken early, it sleeps again");
    yield* elapse(clock, 1_000);
    assertEquals(woke, true);
  });
});

Deno.test("a runtime whose worker failed at startup can be started again on the same store", async () => {
  await run(function*() {
    const { hby, runtime } = yield* composeRuntime();
    try {
      const oobiDo = runtime.oobiery.oobiDo;
      // deno-lint-ignore require-yield
      runtime.oobiery.oobiDo = function*() {
        throw new Error("store fault");
      };
      const failure = yield* failureOf(() => runAgentRuntime(runtime, { pollMailbox: false }));
      assertEquals(failure.message, "store fault");
      runtime.oobiery.oobiDo = oobiDo;
      const task = yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* flush();
      yield* task.halt();
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("a second runtime on a running store is refused and takes nothing from the first", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    const source = yield* temporaryHabery();
    try {
      const sender = source.makeHab("sender");
      const inception = acceptedEventReplayMessage(source, sender.pre, 0).message;
      sender.interact();
      const later = acceptedEventReplayMessage(source, sender.pre, 1).message;
      const first = yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* tocks(clock);
      const failure = yield* failureOf(() => runAgentRuntime(runtime, { pollMailbox: false }));
      assert(failure.message.includes("reader"), failure.message);
      yield* runtime.reactor.processBytes(later);
      yield* runtime.reactor.processBytes(inception);
      yield* tocks(clock);
      assertEquals(hby.db.getKever(sender.pre)?.sn, 1, "the first runtime still hears of commits");
      yield* first.halt();
      const next = yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* tocks(clock);
      yield* next.halt();
    } finally {
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("work stored while the runtime is stopped is done when it starts again", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    const source = yield* temporaryHabery();
    try {
      const sender = source.makeHab("sender");
      const inception = acceptedEventReplayMessage(source, sender.pre, 0).message;
      sender.interact();
      const first = yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* tocks(clock);
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, sender.pre, 1).message);
      yield* tocks(clock);
      assertEquals(hby.db.ooes.cnt(), 1, "the later event waits on its inception");
      yield* first.halt();
      yield* runtime.reactor.processBytes(inception);
      const url = `http://auth.test/.well-known/keri/oobi/${sender.pre}`;
      runtime.oobiery.resolve(url);
      yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* tocks(clock);
      assertEquals([hby.db.getKever(sender.pre)?.sn, hby.db.ooes.cnt()], [1, 0]);
      assertEquals([hby.db.woobi.cnt(), hby.db.mfa.cnt()], [0, 0], "the well-known job ran");
    } finally {
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("a reply parked before a restart is sent when its signer was held while the runtime was stopped", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    try {
      const { keyless, signer, answer } = keylessReply(hby);
      const first = yield* spawn(() => runAgentRuntime(runtime, { hab: keyless, pollMailbox: false }));
      yield* tocks(clock);
      runtime.respondant.work.append(answer);
      yield* tocks(clock);
      yield* first.halt();
      assertEquals([runtime.respondant.hasPending, runtime.postman.evts.length], [true, 0], "the reply is parked");
      hby.mgr.hold([signer]);
      const sent = counted(runtime.postman, "sendAll");
      yield* spawn(() => runAgentRuntime(runtime, { hab: keyless, pollMailbox: false }));
      yield* tocks(clock);
      assertEquals([sent(), runtime.respondant.hasPending], [1, false], "the parked reply was sent");
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

/** How many waiting items an owner holds ask times for. */
function askTimes(owner: object): number {
  // deno-lint-ignore no-explicit-any
  return (owner as any).asks.size;
}

/** An exchange carrying the first of the two signatures its sender's threshold needs, given to the runtime. */
function* partiallySignedExchange({ hby, runtime }: PacketRuntime) {
  const sender = hby.makeHab("sender", undefined, { icount: 2, isith: "2", ncount: 1, nsith: "1", toad: 0 });
  const recipient = hby.makeHab("recipient", undefined, { toad: 0, wits: [] });
  const [serder] = exchangeMessage("/challenge/response", { i: sender.pre, words: ["dede", "fifi"] }, {
    sender: sender.pre,
    recipient: recipient.pre,
  });
  const kever = sender.kever!;
  const first = new TransIdxSigGroup(kever.prefixer, kever.sner, new Diger({ qb64: kever.said }), [
    sender.sign(serder.raw, true)[0] as Siger,
  ]);
  const decision = yield* runtime.exc.processEvent({ serder, tsgs: [first] });
  assertEquals(decision.kind, "escrow");
  const complete = new TransIdxSigGroup(first.prefixer, first.seqner, first.diger, sender.sign(serder.raw, true));
  return { serder, complete, said: serder.said! };
}

Deno.test("a pending exchange asks again for what it lacks, on a widening schedule", async () => {
  await run(function*() {
    const scene = yield* composeRuntime();
    const { hby, runtime, clock } = scene;
    try {
      const asked = countAsks(runtime);
      yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* tocks(clock);
      const exchange = yield* partiallySignedExchange(scene);
      yield* tocks(clock);
      assertEquals(asked(), 1, "asked on arrival, and not again by the passes that follow");
      yield* elapse(clock, AskSchedule.FirstAskMs);
      yield* tocks(clock);
      assertEquals(asked(), 2, "asked again when the wait is over, by the worker's own timer");
      yield* runtime.exc.processEvent({ serder: exchange.serder, tsgs: [exchange.complete] });
      assertEquals(hby.db.exns.get([exchange.said])?.said, exchange.said);
      assertEquals(askTimes(runtime.exc), 0, "an accepted exchange keeps no ask time");
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("an exchange whose deadline passes during its own retry still arms the worker's timer", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(Date.now());
    const hby = yield* temporaryHabery();
    try {
      const exc = new Exchanger(hby, { now: () => clock.now() });
      const sender = hby.makeHab("sender");
      const [serder] = exchangeMessage("/challenge/response", { i: sender.pre, words: ["dede"] }, {
        sender: sender.pre,
      });
      // With no signature there is nothing to ask for, so expiry is the only time this exchange holds.
      assertEquals((yield* exc.processEvent({ serder })).kind, "escrow");
      // deno-lint-ignore no-explicit-any
      const owner = exc as any, admit = owner.admit.bind(owner);
      owner.admit = function*(...args: unknown[]) {
        const attempt = yield* admit(...args);
        clock.advance(60_000);
        return attempt;
      };
      const due = yield* exc.processEscrows();
      assert(due !== null && due <= clock.now(), "the worker is told the deadline, now past");
      owner.admit = admit;
      assertEquals(yield* exc.processEscrows(), null);
      assertEquals(hby.db.epse.cnt(), 0);
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("a waiting introduction asks for its signer once, however many passes follow", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    const source = yield* temporaryHabery();
    try {
      const hab = source.makeHab("h");
      const oobi = `http://x.test/oobi/${hab.pre}`;
      const body = reply("/introduce", { cid: hab.pre, oobi }, { pvrsn: Vrsn_2_0, pre: hab.pre });
      const tsg = new TransIdxSigGroup(
        hab.kever!.prefixer,
        hab.kever!.sner,
        new Diger({ qb64: hab.kever!.said }),
        hab.sign(body.raw, true) as Siger[],
      );
      const asked = countAsks(runtime);
      yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* tocks(clock);
      runtime.protocol.rvy.processReply({ serder: body, tsgs: [tsg] });
      yield* tocks(clock);
      for (let round = 0; round < 5; round++) {
        hby.db.facts.send({ kind: "schema", said: "E".repeat(44) });
        yield* tocks(clock, 2);
      }
      assertEquals(asked(), 1);
    } finally {
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("a reply accepted by a later escrow pass keeps no ask time", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    const source = yield* temporaryHabery();
    try {
      const hab = source.makeHab("h");
      const body = reply("/loc/scheme", { eid: hab.pre, scheme: "http", url: "http://h.test/" }, {
        pvrsn: Vrsn_2_0,
        pre: hab.pre,
      });
      const tsg = new TransIdxSigGroup(
        hab.kever!.prefixer,
        hab.kever!.sner,
        new Diger({ qb64: hab.kever!.said }),
        hab.sign(body.raw, true) as Siger[],
      );
      yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* tocks(clock);
      runtime.protocol.rvy.processReply({ serder: body, tsgs: [tsg] });
      yield* tocks(clock);
      assertEquals(askTimes(runtime.protocol.rvy), 1);
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, hab.pre, 0).message);
      yield* tocks(clock);
      assertEquals([hby.db.rpes.cnt(), askTimes(runtime.protocol.rvy)], [0, 0]);
    } finally {
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

for (const inline of ["processEscrowsOnce", "dispatch"] as const) {
  Deno.test(`an inline escrow pass through ${inline} reads the runtime's clock`, async () => {
    await run(function*() {
      const clock = new ManualRuntimeClock(Date.now());
      const hby = yield* temporaryHabery();
      const runtime = yield* createAgentRuntime(hby, new FakeRuntimeHttpClient(), clock);
      const source = yield* temporaryHabery();
      try {
        const { body, tsg } = partiallySignedLocation(source);
        runtime.protocol.rvy.processReply({ serder: body, tsgs: [tsg] });
        assertEquals(hby.db.rpes.cnt(), 1);
        clock.advance(2 * 3_600_000);
        if (inline === "processEscrowsOnce") {
          yield* runtime.protocol.processEscrowsOnce();
        } else {
          const other = source.makeHab("other");
          for (const frame of parseBytes(acceptedEventReplayMessage(source, other.pre, 0).message)) {
            yield* runtime.protocol.dispatch(frame, { escrows: true });
          }
        }
        assertEquals(hby.db.rpes.cnt(), 0, "the reply is stale by the runtime's clock");
      } finally {
        yield* runtime.close();
        yield* source.close(true);
        yield* hby.close(true);
      }
    });
  });
}

Deno.test("a witness signs what it accepts when the host names no habitat and an escrow pass suspends", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    const source = yield* temporaryHabery();
    try {
      const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
      hby.makeHab("other", undefined, { toad: 0, wits: [] }); // so there is no sole habitat to fall back on
      const controller = source.makeHab("controller", undefined, { toad: 1, wits: [witness.pre] });
      controller.interact();
      // The exchange pass suspends, as one with stored work does.
      runtime.exc.processEscrows = function*() {
        yield* flush();
        return null;
      };
      yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* tocks(clock);
      for (const sn of [1, 0]) {
        const { message } = acceptedEventReplayMessage(source, controller.pre, sn);
        for (const frame of parseBytes(message)) {
          yield* runtime.protocol.dispatch(frame, { local: true, escrows: true });
        }
      }
      yield* tocks(clock);
      const receipts = (sn: number) =>
        hby.db.wigs.get([controller.pre, hby.db.kels.getLast(controller.pre, sn)!]).length;
      assertEquals([receipts(0), receipts(1)], [1, 1], "the event the escrow pass released is receipted too");
    } finally {
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});
