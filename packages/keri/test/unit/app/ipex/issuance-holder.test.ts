/**
 * Holder side of issuance operations: the exchange consent, reload and expiry, and the separate Admit consent.
 * The issuer runs in its own owner, so both halves of one exchange are the library's code.
 */
import { Encrypter, makeBlindState, MtrDex, parseBytes, Salter, type SerderACDC, type SerderKERI } from "cesr-ts";
import { run, spawn } from "effection";
import { assert, assertEquals, assertThrows } from "jsr:@std/assert";
import { type Operation } from "npm:effection@^3.6.0";
import { RegistryAuthor } from "../../../../src/acdc/authoring.ts";
import { BaserDerivedUpdateStore, RegistryCustody } from "../../../../src/acdc/custody.ts";
import { RegistryUsedError } from "../../../../src/acdc/dhking.ts";
import { blindate } from "../../../../src/acdc/messaging.ts";
import { RootDeferred } from "../../../../src/acdc/salting.ts";
import type { Hab } from "../../../../src/app/identity/habbing.ts";
import {
  abandonIssuance,
  admitIssuance,
  approveIssuanceExchange,
  beginIssuance,
  deliverIssuanceAdmit,
  type IssuanceOperations,
  issuanceStatus,
  pendingIssuanceGrants,
  prepareIssuanceGrant,
  proposeIssuance,
  rebuildIssuanceAdmit,
  waitForIssuance,
} from "../../../../src/app/ipex/issuance.ts";
import { LAST_ANSWER_WAIT_MS } from "../../../../src/app/runtime/human-wait.ts";
import { KramRefusedError, ValidationError } from "../../../../src/core/errors.ts";
import { settle, watchingRuntime } from "../../../support/packet-runtime.ts";
import { deadlineOf, pastDeadline, refuses, route, type Scenario, scenario, type Sent } from "./issuance-fixtures.ts";

/** One exchange up to the point where the holder has consented and the issuer has begun. */
function* started(s: Scenario) {
  const issuerOps = s.owner(), holderOps = s.holderOwner(), reg = yield* s.registry(0);
  const [issuerHab, holderHab] = [s.issuer.habs[0], s.holder.habs[0]];
  const { grant } = yield* proposeIssuance(issuerOps, {
    credential: reg.credential(),
    options: { recipient: holderHab.pre!, message: "Issue" },
  });
  yield* issuerOps.processOnce(); // the Grant and the query reach the holder
  return { issuerOps, holderOps, reg, grant, issuerHab, holderHab };
}

/** Alternate both owners until `done` holds. */
function* exchange(a: IssuanceOperations, b: IssuanceOperations, done: () => boolean, passes = 40): Operation<void> {
  for (let i = 0; i < passes && !done(); i++) {
    yield* a.processOnce();
    yield* b.processOnce();
  }
}

Deno.test("holder: consent, exchange, wait for the registry update, finish, then a separate Admit", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, reg, grant } = yield* started(s);
    const awaiting = issuanceStatus(holderOps, grant);
    assertEquals(awaiting.state === "active" && [awaiting.phase, awaiting.needs], [
      "awaitingExchangeConsent",
      "exchange",
    ]);
    approveIssuanceExchange(holderOps, grant);
    assertEquals(
      issuanceStatus(holderOps, grant).state === "active" && "phase" in issuanceStatus(holderOps, grant),
      true,
    );
    // The holder answers; the issuer completes DH; the holder then waits for the registry update.
    yield* holderOps.processOnce();
    yield* holderOps.processOnce();
    const waiting = issuanceStatus(holderOps, grant);
    assertEquals(waiting.state === "active" && waiting.phase, "awaitingAnchor");
    yield* exchange(
      issuerOps,
      holderOps,
      () => issuanceStatus(holderOps, grant).state === "active" && "needs" in issuanceStatus(holderOps, grant),
    );
    assertEquals(issuanceStatus(issuerOps, grant), { state: "done", role: "issuer", phase: "issued" });
    const ready = issuanceStatus(holderOps, grant);
    assertEquals(ready.state === "active" && [ready.phase, ready.needs], ["awaitingAdmitConsent", "admit"]);
    assertEquals(s.holder.rgy.store.headEvent(reg.regid)!.ilk, "bup");
    assertEquals(s.holder.runtime.exc.complete(grant), true);
    assertEquals(s.holder.hby.db.erpy.get([grant]), null, "finishing the exchange creates no Admit");
    const { results } = s.holder.runtime, wanted = { timeoutMs: 100, want: "admit" } as const;
    assertEquals((yield* waitForIssuance(results, holderOps, grant, wanted)).outcome, "settled");

    // Admit is its own consent: it signs, accepts locally, records, and is delivered separately.
    const admitted = yield* admitIssuance(holderOps.deps, grant, { message: "Accepted" });
    assertEquals(issuanceStatus(holderOps, grant), { state: "done", role: "holder", phase: "admitted" });
    assert(s.holder.runtime.exc.complete(admitted.admit.said!));
    assertEquals(s.issuer.runtime.exc.complete(admitted.admit.said!), false, "not delivered yet");
    const rebuilt = yield* rebuildIssuanceAdmit(holderOps.deps, admitted.admit.said!);
    assertEquals([rebuilt.wire, rebuilt.dest, rebuilt.admit.said], [admitted.wire, admitted.dest, admitted.admit.said]);
    assertEquals(yield* deliverIssuanceAdmit(holderOps.deps.delivery, admitted), [s.issuer.habs[0].pre]);
    assertEquals(s.issuer.hby.db.erpy.get([grant])!.qb64, admitted.admit.said);
    assert(s.holderChanges.some((c) => c.id === grant));
  });
});

Deno.test("pending Grants are listed for the holder before consent, with no status call that throws", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, reg, grant, issuerHab, holderHab } = yield* started(s);
    assertEquals(pendingIssuanceGrants(holderOps), [{
      grant,
      holder: holderHab.pre!,
      issuer: issuerHab.pre!,
      credential: s.holder.runtime.exc.retainedInput(grant, { pending: true })!.nests![0].body.said!,
      registry: reg.regid,
      deadline: deadlineOf(s.holder, grant),
    }]);
    assertEquals(pendingIssuanceGrants(holderOps, { hab: issuerHab }), [], "only grants addressed to that identifier");
    assertEquals(pendingIssuanceGrants(issuerOps), [], "the issuer's own Grant is not pending consent for it");
    approveIssuanceExchange(holderOps, grant);
    assertEquals(pendingIssuanceGrants(holderOps), [], "consent removes it from the list");
  });
});

Deno.test("holder reload before it answered: the consent stands, and nothing can be admitted yet", async () => {
  await run(function*() {
    const loses = ({ msg }: { msg: Uint8Array }) => parseBytes(msg)[0].body.ilk === "qry";
    const s = yield* scenario(), deliver = route([s.issuer, s.holder], s.log);
    const issuerOps = s.owner({
      delivery: {
        *deliver(sent) {
          return loses(sent) ? [sent.dest] : yield* deliver(sent);
        },
      },
    });
    const holderOps = s.holderOwner(), reg = yield* s.registry(0), [holderHab] = s.holder.habs;
    const { grant } = yield* proposeIssuance(issuerOps, {
      credential: reg.credential(),
      options: { recipient: holderHab.pre!, message: "Issue" },
    });
    yield* issuerOps.processOnce();
    approveIssuanceExchange(holderOps, grant);
    s.holder.runtime.ipex!.release(holderHab.pre!);
    const sent = s.log.length, reloaded = s.holderOwner();
    const waiting = {
      state: "active",
      role: "holder",
      phase: "exchangingKeys",
      deadline: deadlineOf(s.holder, grant),
    } as const;
    assertEquals(issuanceStatus(reloaded, grant), waiting);
    yield* reloaded.processOnce();
    assertEquals([issuanceStatus(reloaded, grant), s.log.length], [waiting, sent]);
    yield* refuses(() => admitIssuance(reloaded.deps, grant), "Accepted ACDC v2 exchange");
  });
});

Deno.test("holder expiry and abandon end the exchange locally", async () => {
  await run(function*() {
    const s = yield* scenario(), { holderOps, grant } = yield* started(s);
    s.clock.skew = pastDeadline(s.holder, grant);
    assertEquals(issuanceStatus(holderOps, grant).state, "expired");
    const sent = s.log.length;
    yield* holderOps.processOnce();
    assertEquals([issuanceStatus(holderOps, grant).state, s.log.length], ["expired", sent]);

    const other = yield* scenario(), second = yield* started(other);
    approveIssuanceExchange(second.holderOps, second.grant);
    abandonIssuance(second.holderOps, second.grant, "declined");
    assertEquals(issuanceStatus(second.holderOps, second.grant), {
      state: "abandoned",
      role: "holder",
      reason: "declined",
    });
    const before = other.log.length;
    yield* second.holderOps.processOnce();
    assertEquals(other.log.length, before, "an abandoned exchange answers nothing");
  });
});

Deno.test("expired issuance status carries the Grant deadline", async () => {
  await run(function*() {
    const s = yield* scenario(), { holderOps, grant } = yield* started(s);
    const deadline = deadlineOf(s.holder, grant);
    s.clock.skew = pastDeadline(s.holder, grant);
    assertEquals(issuanceStatus(holderOps, grant), {
      state: "expired",
      role: "holder",
      reason: "The selected Grant reached its original exchange deadline",
      deadline,
      phase: "declare",
    });
  });
});

Deno.test("approveIssuanceExchange after the deadline throws KramRefusedError with the deadline", async () => {
  await run(function*() {
    const s = yield* scenario(), { holderOps, grant } = yield* started(s);
    const deadline = deadlineOf(s.holder, grant);
    s.clock.skew = pastDeadline(s.holder, grant);
    /** The refusal names the lifetime and the deadline that passed. */
    const refusal = () => {
      const error = assertThrows(() => approveIssuanceExchange(holderOps, grant), KramRefusedError);
      assertEquals([error.said, error.refusal], [grant, { kind: "drop", reason: "lifetime", deadline }]);
    };
    refusal(); // the pending Grant is stored, but past its deadline
    // One escrow pass prunes the KRAM cache row and then ejects the Grant from escrow: nothing of it is stored.
    yield* s.holder.runtime.protocol.processEscrowsOnce();
    assertEquals(s.holder.hby.db.epse.get([grant]), null);
    refusal();
    const status = assertThrows(() => issuanceStatus(holderOps, grant), KramRefusedError);
    assertEquals(status.refusal.deadline, deadline);
  });
});

Deno.test("a DH query nobody consented to leaves the store once its Grant has ended", async () => {
  await run(function*() {
    const s = yield* scenario(), { holderHab, grant } = yield* started(s), { heldq } = s.holder.hby.db;
    assertEquals([...heldq.getTopItemIter()].length, 1, "the query is kept until the holder consents");
    s.clock.skew = pastDeadline(s.holder, grant);
    assertThrows(() => s.holder.runtime.ipex!.dhke(holderHab).approve(grant), ValidationError);
    yield* s.holder.runtime.protocol.processEscrowsOnce();
    assertEquals([...heldq.getTopItemIter()].length, 0);
  });
});

Deno.test("holder refusals: another party's Grant, a repeat, an unaccepted Grant and an unknown Grant", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, grant } = yield* started(s);
    assertThrows(
      () => approveIssuanceExchange(issuerOps, grant), // the Grant is not addressed to any identifier of the issuer's store
      ValidationError,
      "exact pending",
    );
    approveIssuanceExchange(holderOps, grant);
    assertThrows(() => approveIssuanceExchange(holderOps, grant), ValidationError, "already begun");
    let refused = "";
    try {
      yield* admitIssuance(holderOps.deps, grant); // DH has not finished: the Grant is not accepted
    } catch (error) {
      refused = (error as Error).message;
    }
    assert(refused.includes("Accepted ACDC v2 exchange"), refused);
    assertThrows(() => issuanceStatus(holderOps, "Eunknown"), ValidationError, "No issuance");
  });
});

Deno.test("Admit of an accepted Grant reads admitted from the stored Admit, and cannot repeat", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, grant } = yield* started(s);
    approveIssuanceExchange(holderOps, grant);
    yield* exchange(
      issuerOps,
      holderOps,
      () => issuanceStatus(holderOps, grant).state === "active" && "needs" in issuanceStatus(holderOps, grant),
    );
    yield* admitIssuance(holderOps.deps, grant);
    assertEquals(issuanceStatus(s.holderOwner(), grant), { state: "done", role: "holder", phase: "admitted" });
    let refused = "";
    try {
      yield* admitIssuance(holderOps.deps, grant);
    } catch (error) {
      refused = (error as Error).message;
    }
    assert(refused.includes("cannot be admitted"), refused);
  });
});

/** The holder has consented and answered, and the issuer has the reply: nothing is anchored, so nobody has a root. */
function* bothReplied(s: Scenario) {
  const begun = yield* started(s);
  approveIssuanceExchange(begun.holderOps, begun.grant);
  yield* begun.holderOps.processOnce(); // the holder's reply reaches the issuer
  const { issuerHab, holderHab, reg, grant } = begun;
  assertEquals(
    [s.issuer, s.holder].map(({ hby }, index) => {
      const hab = [issuerHab, holderHab][index];
      return [hby.db.dhrd.get([hab.pre!, grant])!.phase, hab.mgr.getRegistryRoot(hab.pre!, reg.regid)];
    }),
    [["commit", null], ["confirm", null]],
  );
  return begun;
}

Deno.test("holder away while the issuer anchors: the next pass completes it, nothing signed, then Admit", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, grant, holderHab, reg } = yield* bothReplied(s);
    s.holder.runtime.ipex!.release(holderHab.pre!); // the holder closed its tab
    yield* issuerOps.processOnce(); // the issuer anchors, finishes and sends proof support
    assertEquals(issuanceStatus(issuerOps, grant), { state: "done", role: "issuer", phase: "issued" });
    assertEquals(s.holder.rgy.store.headEvent(reg.regid)!.ilk, "bup", "the update arrived while the holder was away");
    const reloaded = s.holderOwner(), sent = s.log.length, sn = holderHab.kever!.sn;
    const waiting = {
      state: "active",
      role: "holder",
      phase: "awaitingAnchor",
      deadline: deadlineOf(s.holder, grant),
    } as const;
    assertEquals(issuanceStatus(reloaded, grant), waiting);
    assertEquals(s.holder.runtime.exc.complete(grant), false);
    yield* reloaded.processOnce(); // no user step: finishing signs nothing
    yield* reloaded.processOnce();
    const ready = issuanceStatus(reloaded, grant);
    assertEquals(ready.state === "active" && [ready.phase, ready.needs], ["awaitingAdmitConsent", "admit"]);
    assert(s.holder.runtime.exc.complete(grant));
    // Its stored reply goes out again: the new process cannot know that it arrived.
    assertEquals([s.log.length, holderHab.kever!.sn], [sent + 1, sn], "no KEL event signed");
    const admitted = yield* admitIssuance(reloaded.deps, grant);
    yield* deliverIssuanceAdmit(reloaded.deps.delivery, admitted);
    assertEquals(s.issuer.hby.db.erpy.get([grant])!.qb64, admitted.admit.said);
  });
});

Deno.test("holder restarts before the update: it waits, then completes by itself when the update arrives", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, grant, holderHab } = yield* bothReplied(s);
    s.holder.runtime.ipex!.release(holderHab.pre!);
    const reloaded = s.holderOwner();
    yield* reloaded.processOnce();
    const waiting = issuanceStatus(reloaded, grant);
    assertEquals(waiting.state === "active" && waiting.phase, "awaitingAnchor");
    assertEquals(s.holder.runtime.exc.complete(grant), false);
    yield* issuerOps.processOnce();
    yield* reloaded.processOnce();
    const ready = issuanceStatus(reloaded, grant);
    assertEquals(ready.state === "active" && ready.phase, "awaitingAdmitConsent");
  });
});

Deno.test("a wallet reopened after the due time opens an update that was anchored in time", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, grant, holderHab, reg } = yield* bothReplied(s);
    s.holder.runtime.ipex!.release(holderHab.pre!);
    yield* issuerOps.processOnce();
    s.clock.skew = pastDeadline(s.holder, grant) + 60_000;
    yield* s.holder.runtime.protocol.processEscrowsOnce();
    const returned = s.holderOwner();
    assertEquals(issuanceStatus(returned, grant).state, "active");
    yield* returned.processOnce();
    const ready = issuanceStatus(returned, grant);
    assertEquals(ready.state === "active" && [ready.phase, ready.needs], ["awaitingAdmitConsent", "admit"]);
    assert(holderHab.mgr.getRegistryRoot(holderHab.pre!, reg.regid));
  });
});

Deno.test("a reopened holder first gets two minutes for the update to arrive, then ends headUnopenable without keys", async () => {
  await run(function*() {
    const s = yield* scenario(), { grant, holderHab, reg } = yield* bothReplied(s), { ks } = s.holder.hby.mgr;
    const secrets = () => [ks.scand, ks.sroot].map((table) => [...table.getTopItemIter()].length);
    assertEquals([[...ks.sroot.getTopItemIter()].length, secrets()[0] > 0], [0, true]);
    s.holder.runtime.ipex!.release(holderHab.pre!);
    s.clock.skew = pastDeadline(s.holder, grant) + 60_000;
    yield* s.holder.runtime.protocol.processEscrowsOnce();
    const returned = s.holderOwner(), turn = yield* returned.processOnce();
    assertEquals(issuanceStatus(returned, grant).state, "active", "the update may be on its way");
    assertEquals(turn.dueAt! - s.clock.now() <= LAST_ANSWER_WAIT_MS, true);
    s.clock.skew += LAST_ANSWER_WAIT_MS + 1_000;
    yield* returned.processOnce();
    for (const ops of [returned, s.holderOwner()]) assertEquals(issuanceStatus(ops, grant).state, "headUnopenable");
    assertEquals(secrets(), [0, 0]);
    assertEquals(holderHab.mgr.hasRegistryRoot(holderHab.pre!, reg.regid), false);
    assertEquals(s.holder.hby.db.epse.get([grant]), null, "the Grant left the store with its round");
  });
});

/** Replace every candidate salt of the issuer: it then anchors an update the holder's salt does not open. */
function spoilIssuerSalt(issuer: Hab): void {
  const { ks } = issuer.mgr, encrypter = new Encrypter({ verkey: issuer.mgr.aeid });
  for (const [keys] of [...ks.scand.getTopItemIter([issuer.pre!, ""])]) {
    if (keys.at(-1) === "key") continue;
    const wrong = new Salter({ raw: crypto.getRandomValues(new Uint8Array(16)), code: MtrDex.Salt_128 });
    ks.scand.pin(keys, encrypter.encrypt({ prim: wrong }));
  }
}

/** The Spurns that went out. */
const spurnsIn = (log: readonly Sent[]) =>
  log.map(({ msg }) => parseBytes(msg).at(-1)!.body as SerderKERI).filter(({ route }) => route === "/ipex/spurn");

Deno.test("the first update that does not open ends the round, and the issuer is told once, by name", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, grant, holderHab, issuerHab, reg } = yield* bothReplied(s);
    spoilIssuerSalt(issuerHab);
    yield* issuerOps.processOnce();
    assertEquals(issuanceStatus(issuerOps, grant), { state: "done", role: "issuer", phase: "issued" });
    yield* holderOps.processOnce();
    for (const ops of [holderOps, s.holderOwner()]) {
      const ended = issuanceStatus(ops, grant);
      assert(ended.state === "headUnopenable" && ended.reason.includes("ask the issuer to issue it again"));
    }
    const { ks } = holderHab.mgr;
    assertEquals([...ks.scand.getTopItemIter(), ...ks.sroot.getTopItemIter()], []);
    assertEquals(holderHab.mgr.hasRegistryRoot(holderHab.pre!, reg.regid), false);
    assertEquals(s.holder.runtime.exc.complete(grant), false, "the Grant is not accepted");

    yield* issuerOps.processOnce();
    for (const ops of [issuerOps, s.owner()]) {
      const told = issuanceStatus(ops, grant);
      assertEquals(told.state === "spurned" && told.code, "dhke-unopenable");
    }
    for (const ops of [holderOps, s.holderOwner()]) yield* ops.processOnce();
    assertEquals(spurnsIn(s.log).map(({ sad }) => (sad!.a as { m: string }).m), ["dhke-unopenable"]);
  });
});

Deno.test("an update that does not open and comes after the Grant's end ends the round without a word", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, grant, holderHab, issuerHab } = yield* bothReplied(s);
    spoilIssuerSalt(issuerHab);
    const before = s.log.length;
    s.fail.on = true;
    yield* issuerOps.processOnce();
    s.fail.on = false;
    const lost = s.log.slice(before);
    s.clock.skew = pastDeadline(s.holder, grant);
    yield* holderOps.processOnce();
    assertEquals(issuanceStatus(holderOps, grant).state, "active", "the update may be on its way");
    for (const { msg } of lost) yield* s.holder.runtime.reactor.processBytes(msg);
    yield* s.holder.runtime.protocol.processEscrowsOnce();
    yield* holderOps.processOnce();
    assertEquals(issuanceStatus(holderOps, grant).state, "headUnopenable");
    assertEquals([...holderHab.mgr.ks.scand.getTopItemIter()], []);
    assertEquals(spurnsIn(s.log), []);
  });
});

Deno.test("an update that shows a placeholder under the round's salt does not end the round", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, grant, holderHab, issuerHab, reg } = yield* bothReplied(s);
    s.issuer.runtime.ipex!.dhke(issuerHab).keepRoots(grant);
    const { rgy, receiptor } = s.issuer, registry = rgy.regs.get(reg.regid)!;
    const salt = issuerHab.mgr.getRegistryRoot(issuerHab.pre!, reg.regid)!.qb64;
    const event = blindate(reg.regid, reg.regid, makeBlindState({ salt, acdc: "", state: "" }).d.nonce);
    registry.store.putEvent(event);
    registry.processEvent(event);
    yield* new RegistryAuthor(rgy, receiptor).anchor(registry, event);
    const op = { grant, hab: issuerHab } as Parameters<IssuanceOperations["supportOf"]>[0];
    yield* s.holder.runtime.reactor.processBytes(yield* issuerOps.supportOf(op));
    yield* s.holder.runtime.protocol.processEscrowsOnce();
    assertEquals(s.holder.rgy.store.headEvent(reg.regid)!.said, event.said);
    for (let pass = 0; pass < 2; pass++) yield* holderOps.processOnce();
    const waiting = issuanceStatus(holderOps, grant);
    assertEquals(waiting.state === "active" && waiting.phase, "awaitingAnchor");
    assertEquals(holderHab.mgr.hasRegistryRoot(holderHab.pre!, reg.regid), false);
  });
});

Deno.test("an issuer that crashed after anchoring completes by itself without a second update", async () => {
  await run(function*() {
    const s = yield* scenario(), { holderOps, grant, issuerHab, reg } = yield* bothReplied(s);
    const credential = s.issuer.runtime.exc.retainedInput(grant)!.nests![0].body as SerderACDC;
    s.issuer.runtime.ipex!.dhke(issuerHab).keepRoots(grant);
    s.issuer.runtime.ipex!.release(issuerHab.pre!);
    // The crash window: the update is staged, anchored and accepted, but the Grant is not finished or proved.
    const custody = new RegistryCustody({
      hby: s.issuer.hby,
      hab: issuerHab,
      registry: s.issuer.rgy.store,
      store: s.derived,
    });
    const author = new RegistryAuthor(s.issuer.rgy, s.issuer.receiptor, custody),
      registry = s.issuer.rgy.regs.get(reg.regid)!;
    yield* author.anchor(registry, author.stage(registry, credential, "issued").event);
    const head = s.issuer.rgy.store.headEvent(reg.regid)!, sn = issuerHab.kever!.sn;
    assertEquals(head.ilk, "bup");
    const reloaded = s.owner();
    assertEquals(issuanceStatus(reloaded, grant).state === "active" && issuanceStatus(reloaded, grant), {
      state: "active",
      role: "issuer",
      phase: "awaitingAnchor",
      deadline: deadlineOf(s.issuer, grant),
    });
    for (let i = 0; i < 40 && issuanceStatus(reloaded, grant).state === "active"; i++) {
      yield* reloaded.processOnce();
      yield* holderOps.processOnce();
    }
    assertEquals(issuanceStatus(reloaded, grant), { state: "done", role: "issuer", phase: "issued" });
    assertEquals(
      [issuerHab.kever!.sn, s.issuer.rgy.store.headEvent(reg.regid)!.said],
      [sn, head.said],
      "no second update",
    );
    const ready = issuanceStatus(holderOps, grant);
    assertEquals(ready.state === "active" && ready.phase, "awaitingAdmitConsent");
  });
});

Deno.test("two live Grants on one registry cannot both take its root", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, grant, holderHab, reg } = yield* started(s);
    const other = yield* prepareIssuanceGrant(issuerOps, {
      credential: reg.credential(),
      options: { recipient: holderHab.pre!, message: "Issue again" },
    });
    yield* refuses(
      () => beginIssuance(issuerOps, other.grant),
      "Another live DH operation uses this registry",
    );
    abandonIssuance(issuerOps, grant, "starting over");
    yield* beginIssuance(issuerOps, other.grant);
  });
});

/** Stage the credential's update from the round's root, as the issuer's step does. */
function stage(s: Scenario, issuer: Hab, regid: string, grant: string) {
  const dh = s.issuer.runtime.ipex!.dhke(issuer);
  dh.keepRoots(grant);
  const custody = new RegistryCustody({
    hby: s.issuer.hby,
    hab: issuer,
    registry: s.issuer.rgy.store,
    store: s.derived,
  });
  const credential = s.issuer.runtime.exc.retainedInput(grant)!.nests![0].body as SerderACDC;
  const { event } = new RegistryAuthor(s.issuer.rgy, s.issuer.receiptor, custody)
    .stage(s.issuer.rgy.regs.get(regid)!, credential, "issued");
  dh.markStaged(grant);
  return event;
}

Deno.test("an issuer that ended between staging and anchoring anchors that same update after its restart", async () => {
  await run(function*() {
    const s = yield* scenario(), { holderOps, grant, issuerHab, holderHab, reg } = yield* bothReplied(s);
    const staged = stage(s, issuerHab, reg.regid, grant);
    assertEquals(s.issuer.rgy.store.headEvent(reg.regid)!.ilk, "rip", "staged, not accepted");
    const root = issuerHab.mgr.getRegistryRoot(issuerHab.pre!, reg.regid)!.qb64;
    s.issuer.runtime.ipex!.release(issuerHab.pre!);
    // The Grant's time passes while the wallet is closed; the staged update is finished all the same.
    s.clock.skew = pastDeadline(s.issuer, grant) + 60_000;
    yield* s.issuer.runtime.protocol.processEscrowsOnce();
    const reloaded = s.owner();
    yield* reloaded.processOnce();
    assertEquals(s.issuer.rgy.store.headEvent(reg.regid)!.said, staged.said, "not a second update");
    assertEquals(issuerHab.mgr.getRegistryRoot(issuerHab.pre!, reg.regid)!.qb64, root);
    const issued = issuanceStatus(reloaded, grant);
    assertEquals(issued.state === "done" && issued.phase, "unconfirmed");
    yield* holderOps.processOnce();
    assertEquals(holderHab.mgr.getRegistryRoot(holderHab.pre!, reg.regid)!.qb64, root);
  });
});

Deno.test("a registry whose root was kept takes no second exchange, also after the first one was given up", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, grant, issuerHab, holderHab, reg } = yield* bothReplied(s);
    const options = { recipient: holderHab.pre!, message: "Issue again" };
    const pending = yield* prepareIssuanceGrant(issuerOps, { credential: reg.credential(), options });
    stage(s, issuerHab, reg.regid, grant);
    const root = issuerHab.mgr.getRegistryRoot(issuerHab.pre!, reg.regid)!.qb64;
    abandonIssuance(issuerOps, grant, "starting over");
    yield* refuses(() => beginIssuance(issuerOps, pending.grant), "holds a root already");
    const refused = assertThrows(
      () => s.issuer.runtime.ipex!.dhke(issuerHab).approve(pending.grant),
      RegistryUsedError,
    );
    assertEquals(refused.registry, reg.regid);
    assertEquals(issuerHab.mgr.getRegistryRoot(issuerHab.pre!, reg.regid)!.qb64, root, "the staged update needs it");
  });
});

Deno.test("once the update is accepted a new exchange on that registry is refused as before and the root is untouched", async () => {
  await run(function*() {
    const s = yield* scenario(), first = yield* bothReplied(s), { issuerOps, issuerHab, holderHab, reg } = first;
    const pending = yield* prepareIssuanceGrant(issuerOps, {
      credential: reg.credential(),
      options: { recipient: holderHab.pre!, message: "Issue again" },
    }); // a second Grant, pending while the registry is still fresh
    yield* issuerOps.processOnce(); // the first exchange anchors its update
    assertEquals(s.issuer.rgy.store.headEvent(reg.regid)!.ilk, "bup");
    const root = issuerHab.mgr.getRegistryRoot(issuerHab.pre!, reg.regid)!.qb64;
    assertThrows(() => s.issuer.runtime.ipex!.dhke(issuerHab).approve(pending.grant), ValidationError);
    yield* refuses(
      () =>
        prepareIssuanceGrant(issuerOps, {
          credential: reg.credential(),
          options: { recipient: holderHab.pre!, message: "Too late" },
        }),
      "holds a root already",
    );
    assertEquals(issuerHab.mgr.getRegistryRoot(issuerHab.pre!, reg.regid)!.qb64, root);
  });
});

Deno.test("a root that no accepted update commits is never offered for copying to other members", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, issuerHab, reg, grant } = yield* bothReplied(s);
    s.issuer.runtime.ipex!.dhke(issuerHab).keepRoots(grant);
    const copies = s.issuer.runtime.registryRoot!;
    assertEquals(copies.held(issuerHab.pre!), [reg.regid], "the issuer holds the uncommitted root");
    // Every copy is authorized through `registry()`, which needs the accepted, anchored update.
    assertThrows(() => copies.registry(reg.regid), RootDeferred, "not yet accepted locally");
    yield* issuerOps.processOnce(); // the update is anchored
    assertEquals(copies.registry(reg.regid).said, reg.regid);
  });
});

Deno.test("an honest issuer cannot send a second Grant after anchoring, and a holder with its first exchange live refuses one", async () => {
  await run(function*() {
    const s = yield* scenario(),
      first = yield* bothReplied(s),
      { issuerOps, holderOps, holderHab, reg, grant } = first;
    const options = { recipient: holderHab.pre!, message: "Issue again" };
    const second = yield* prepareIssuanceGrant(issuerOps, {
      credential: reg.credential(),
      options,
    });
    // A second Grant is prepared and in hand while the registry is fresh; then the first update is anchored but
    // the holder is away from it. The issuer cannot send the second Grant: its registry is no longer fresh.
    yield* issuerOps.processOnce();
    assertEquals(s.issuer.rgy.store.headEvent(reg.regid)!.ilk, "bup");
    yield* refuses(() => beginIssuance(issuerOps, second.grant), "fresh registry scope");
    // Even a Grant forced onto the holder (a dishonest issuer) cannot take the root: the first exchange is live.
    yield* s.holder.runtime.reactor.processBytes(second.wire);
    yield* s.holder.runtime.protocol.processEscrowsOnce();
    assertEquals(s.holder.runtime.exc.retainedInput(second.grant, { pending: true }) !== null, true);
    assertThrows(
      () => approveIssuanceExchange(holderOps, second.grant),
      ValidationError,
    );
    yield* holderOps.processOnce();
    assert(s.holder.runtime.exc.complete(grant), "the first exchange completes");
    assertThrows(() => approveIssuanceExchange(holderOps, second.grant), ValidationError);
  });
});

Deno.test("status after a reopen equals status before, for issuer and holder at each phase the stores prove", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, grant, holderHab, issuerHab } = yield* started(s);
    const reopened = () => [s.owner(), s.holderOwner()] as const;
    // Holder before consent: the pending Grant alone proves it.
    assertEquals(issuanceStatus(reopened()[1], grant), issuanceStatus(holderOps, grant));
    approveIssuanceExchange(holderOps, grant);
    yield* holderOps.processOnce(); // answers; the root is retained and the issuer anchors on its next pass
    s.holder.runtime.ipex!.release(holderHab.pre!);
    assertEquals(issuanceStatus(reopened()[1], grant).state, "active");
    // Holder waiting for the update: a reopened owner reads the same as the live one.
    const fresh = s.holderOwner();
    yield* fresh.processOnce();
    const waiting = issuanceStatus(fresh, grant);
    assertEquals(waiting.state === "active" && waiting.phase, "awaitingAnchor");
    assertEquals(issuanceStatus(reopened()[1], grant), waiting);
    // Issuer anchors; holder is ready for Admit; issuer is done.
    yield* issuerOps.processOnce();
    yield* fresh.processOnce();
    for (const [live, again] of [[issuerOps, reopened()[0]], [fresh, reopened()[1]]] as const) {
      assertEquals(issuanceStatus(again, grant), issuanceStatus(live, grant));
    }
    assertEquals(issuanceStatus(reopened()[0], grant), { state: "done", role: "issuer", phase: "issued" });
    // Holder admitted.
    yield* admitIssuance(fresh.deps, grant);
    assertEquals(issuanceStatus(reopened()[1], grant), issuanceStatus(fresh, grant));
    assertEquals(issuanceStatus(reopened()[1], grant), { state: "done", role: "holder", phase: "admitted" });
    assert(issuerHab.pre);
  });
});

Deno.test("the registry database keeps derivation coordinates durably as the runtime default", async () => {
  await run(function*() {
    const s = yield* scenario();
    const store = new BaserDerivedUpdateStore(s.issuer.rgy.store.baser);
    assertEquals(store.get("Eevent"), null);
    store.pin("Eevent", { credential: "Ecred", state: "issued", bound: { bn: "1", bd: "Ebound" } });
    assertEquals(new BaserDerivedUpdateStore(s.issuer.rgy.store.baser).get("Eevent"), {
      credential: "Ecred",
      state: "issued",
      bound: { bn: "1", bd: "Ebound" },
    });
  });
});

Deno.test("a wait does not settle while the operation still owes a delivery for the step that reached its phase", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, grant } = yield* started(s);
    const results = yield* watchingRuntime(s.holder.runtime);
    approveIssuanceExchange(holderOps, grant);
    const needsAdmit = () => "needs" in issuanceStatus(holderOps, grant);
    yield* exchange(issuerOps, holderOps, needsAdmit);
    let isOwed = true;
    holderOps.owes = () => isOwed;
    const wait = yield* spawn(() => waitForIssuance(results, holderOps, grant, { timeoutMs: 60_000, want: "admit" }));
    yield* settle();
    assertEquals(results.pending, 1, "the phase is reached, yet the queued message keeps the wait open");
    isOwed = false;
    s.holder.hby.db.facts.send({ kind: "issuance", grant });
    assertEquals((yield* wait).outcome, "settled");
  });
});
