/**
 * The holder's receive workflow over two in-process parties: the whole individual path (approve the DH exchange,
 * wait, admit, the host's step, deliver), a wait that times out and is resumed by calling again, an exchange
 * that ended, and a Grant admitted before.
 */
import { parseBytes } from "cesr-ts";
import { run, spawn } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import { type Operation } from "npm:effection@^3.6.0";
import {
  abandonIssuance,
  approveIssuanceExchange,
  beginIssuance,
  type IssuanceOperations,
  issuanceStatus,
  proposeIssuance,
} from "../../../../src/app/ipex/issuance.ts";
import { admitAndDeliver, receiveIssuance } from "../../../../src/app/ipex/receive-issuance.ts";
import { KramRefusedError } from "../../../../src/core/errors.ts";
import { makeNowIso8601 } from "../../../../src/time/mod.ts";
import { watchingRuntime } from "../../../support/packet-runtime.ts";
import { kindsOf } from "./dhke-fixtures.ts";
import { deadlineOf, pastDeadline, type Scenario, scenario } from "./issuance-fixtures.ts";

/** The issuer has begun a fresh issuance to the holder and its Grant and query are on the way. */
function* begun(s: Scenario, stamp?: string) {
  const issuerOps = s.owner(), holderOps = s.holderOwner(), reg = yield* s.registry(0);
  const [issuerHab, holderHab] = [s.issuer.habs[0], s.holder.habs[0]];
  yield* watchingRuntime(s.holder.runtime);
  const { grant } = yield* proposeIssuance(issuerOps, {
    credential: reg.credential(),
    options: { recipient: holderHab.pre!, message: "Issue", stamp },
  });
  yield* issuerOps.processOnce();
  return { issuerOps, holderOps, grant, holderHab };
}

/** Alternate both owners until `done` holds. */
function* drive(a: IssuanceOperations, b: IssuanceOperations, done: () => boolean, passes = 60): Operation<void> {
  for (let i = 0; i < passes && !done(); i++) {
    yield* a.processOnce();
    yield* b.processOnce();
  }
}

Deno.test("receiveIssuance approves, waits, admits, runs the host step before delivery, and delivers", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, grant, holderHab } = yield* begun(s);
    const order: string[] = [];
    const task = yield* spawn(() =>
      receiveIssuance(s.holder.runtime.results, holderOps, {
        grant,
        message: "Accepted",
        timeoutMs: 5000,
        *onAdmitted(admitted) {
          order.push(`recorded:${s.issuer.hby.db.erpy.get([grant]) === null ? "before-delivery" : "after-delivery"}`);
          assertEquals(admitted.dest, s.issuer.habs[0].pre);
        },
      })
    );
    yield* drive(issuerOps, holderOps, () => issuanceStatus(holderOps, grant).state !== "active", 60);
    const received = yield* task;
    assert(received.outcome === "admitted");
    assertEquals(order, ["recorded:before-delivery"]);
    assertEquals(received.delivery, { state: "delivered", to: [s.issuer.habs[0].pre] });
    assertEquals(received.admit, received.admitted?.admit.said);
    assertEquals(s.issuer.hby.db.erpy.get([grant])!.qb64, received.admit);
  });
});

Deno.test("with the default windows a consent given days after the Grant completes, and its Admit is taken", async () => {
  await run(function*() {
    const day = 24 * 60 * 60 * 1000;
    for (const elapsed of [6 * 60 * 1000, 6 * day]) {
      const s = yield* scenario(1, undefined, true, { enabled: true });
      // Habitats date messages with real time, so the Grant is sent in the past and the consent is given now.
      s.clock.skew = -elapsed;
      const { issuerOps, holderOps, grant } = yield* begun(s, makeNowIso8601(new Date(s.clock.now())));
      s.clock.skew = 0;
      yield* s.holder.runtime.protocol.processEscrowsOnce();
      const held = kindsOf(s, s.holder.habs[0], grant);
      assertEquals(held, ["authenticated"], "the query read with the Grant still waits for the consent");
      const task = yield* spawn(() => receiveIssuance(s.holder.runtime.results, holderOps, { grant, timeoutMs: 5000 }));
      yield* drive(issuerOps, holderOps, () => issuanceStatus(holderOps, grant).state !== "active", 60);
      const received = yield* task;
      assert(received.outcome === "admitted", received.outcome);
      assertEquals(received.delivery.state, "delivered");
      assertEquals(s.issuer.hby.db.erpy.get([grant])!.qb64, received.admit, "the issuer took the late Admit");
    }
  });
});

Deno.test("a holder that first reads the query days after the Grant completes with one unchanged query body", async () => {
  await run(function*() {
    const day = 24 * 60 * 60 * 1000, week = 7 * day;
    const s = yield* scenario(1, undefined, true, {
      enabled: true,
      caches: { "~": [1000, 5000, 60000, week, 5000, 60000, week] },
    });
    // Habitats date messages with real time, so the Grant is sent in the past and first read now.
    s.clock.skew = -6 * day;
    let isAway = true;
    const queries: string[] = [];
    const issuerOps = s.owner({
      delivery: {
        *deliver(sent) {
          const { body } = parseBytes(sent.msg)[0];
          if (body.ilk === "qry") queries.push(new TextDecoder().decode(body.raw));
          return body.ilk === "qry" && isAway ? [sent.dest] : yield* s.delivery(sent);
        },
      },
    });
    const holderOps = s.holderOwner(), reg = yield* s.registry(0);
    yield* watchingRuntime(s.holder.runtime);
    const { grant } = yield* proposeIssuance(issuerOps, {
      credential: reg.credential(),
      options: {
        recipient: s.holder.habs[0].pre!,
        message: "Issue",
        stamp: makeNowIso8601(new Date(s.clock.now())),
      },
    });
    yield* issuerOps.processOnce();
    s.clock.skew = 0;
    isAway = false;
    const task = yield* spawn(() => receiveIssuance(s.holder.runtime.results, holderOps, { grant, timeoutMs: 5000 }));
    yield* drive(issuerOps, holderOps, () => issuanceStatus(holderOps, grant).state !== "active", 60);
    const received = yield* task;
    assert(received.outcome === "admitted", received.outcome);
    assert(queries.length >= 2);
    assertEquals(new Set(queries).size, 1);
  });
});

Deno.test("receiveIssuance times out with the status it read, and calling again resumes the same exchange", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, grant, holderHab } = yield* begun(s);
    const first = yield* receiveIssuance(s.holder.runtime.results, holderOps, { grant, timeoutMs: 20 });
    assert(first.outcome === "timed-out");
    assertEquals(first.timeoutMs, 20);
    assertEquals(first.status.state, "active");
    const resumed = yield* spawn(() =>
      receiveIssuance(s.holder.runtime.results, holderOps, { grant, timeoutMs: 5000 })
    );
    yield* drive(issuerOps, holderOps, () => issuanceStatus(holderOps, grant).state !== "active", 60);
    const second = yield* resumed;
    assert(second.outcome === "admitted");
    assertEquals(second.delivery.state, "delivered");
    // Admitted already: a third call reports it and does not sign or send again.
    const third = yield* receiveIssuance(s.holder.runtime.results, holderOps, { grant, timeoutMs: 20 });
    assert(third.outcome === "admitted");
    assertEquals([third.admit, third.admitted, third.delivery.state], [second.admit, undefined, "undelivered"]);
  });
});

Deno.test("receiveIssuance reports an exchange that ended", async () => {
  await run(function*() {
    const s = yield* scenario(), { holderOps, grant, holderHab } = yield* begun(s);
    const timedOut = yield* receiveIssuance(s.holder.runtime.results, holderOps, { grant, timeoutMs: 20 });
    assert(timedOut.outcome === "timed-out");
    abandonIssuance(holderOps, grant, "changed my mind");
    const ended = yield* receiveIssuance(s.holder.runtime.results, holderOps, { grant, timeoutMs: 20 });
    assert(ended.outcome === "ended");
    assertEquals(ended.status.state, "abandoned");
  });
});

Deno.test("receive after escrow ejection throws KramRefusedError", async () => {
  await run(function*() {
    const s = yield* scenario(), { holderOps, grant } = yield* begun(s);
    const deadline = deadlineOf(s.holder, grant);
    s.clock.skew = pastDeadline(s.holder, grant);
    yield* s.holder.runtime.protocol.processEscrowsOnce(); // prunes the KRAM row, then ejects the Grant
    assertEquals(s.holder.hby.db.epse.get([grant]), null);
    let refused: unknown;
    try {
      yield* receiveIssuance(s.holder.runtime.results, holderOps, { grant, timeoutMs: 20 });
    } catch (error) {
      refused = error;
    }
    assert(refused instanceof KramRefusedError, String(refused));
    assertEquals([refused.said, refused.refusal], [grant, { kind: "drop", reason: "lifetime", deadline }]);
  });
});

Deno.test("admitAndDeliver leaves delivery to the caller when told, and the Admit is still accepted", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, grant, holderHab } = yield* begun(s);
    approveIssuanceExchange(holderOps, grant);
    yield* drive(
      issuerOps,
      holderOps,
      () => issuanceStatus(holderOps, grant).state !== "active" || "needs" in issuanceStatus(holderOps, grant),
      60,
    );
    const done = yield* admitAndDeliver(holderOps.deps, { grant, deliver: false });
    assertEquals(done.delivery.state, "undelivered");
    assert(done.admitted.wire.length > 0);
    assert(s.holder.runtime.exc.complete(done.admitted.admit.said!));
    assertEquals(s.issuer.hby.db.erpy.get([grant]), null, "nothing was sent");
  });
});
