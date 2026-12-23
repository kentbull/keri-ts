/**
 * The cells of `factWiring` that need two parties: what a pending Grant or a group message waits for, and the operation owners.
 *
 * As in `fact-wiring.test.ts`, only that one kind is routed, the action is a real store action, the clock is never
 * advanced to a deadline, and the same action with nothing routed leaves the work waiting.
 */
import { makeBlindState, MtrDex, Signer } from "cesr-ts";
import { type Operation, run, scoped, spawn } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { blindate } from "../../../../src/acdc/messaging.ts";
import type { Hab } from "../../../../src/app/identity/habbing.ts";
import { approveGroupIpex, groupIpexStatus, proposeGroupIpex } from "../../../../src/app/ipex/group-ipex.ts";
import { approveIssuanceExchange } from "../../../../src/app/ipex/issuance.ts";
import { requestUnblind, unblindingStatus } from "../../../../src/app/ipex/unblinding-workflow.ts";
import { type AgentRuntime, factWiring } from "../../../../src/app/runtime/agent-runtime.ts";
import { operationOwnersDo, type RuntimeOperations } from "../../../../src/app/runtime/operation-owners.ts";
import type { FactKind } from "../../../../src/core/packets.ts";
import { routeFacts, settle, wiringOnly } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";
import { groupHolder, opened } from "./dhke-fixtures.ts";
import { carry, openGroup } from "./group-ipex-fixtures.ts";
import { scenarioOn } from "./issuance-fixtures.ts";
import { presentationOn, STATES } from "./unblinding-fixtures.ts";

/** A waiting operation: the runtime whose owners hold it, the store action that releases it, and whether it moved. */
interface Waiting {
  runtime: AgentRuntime;
  operations: RuntimeOperations;
  act: () => Operation<void>;
  done: () => boolean;
}

/** A clock a KRAM receiver accepts fresh stamps by for four seconds: it runs ahead of the messages' own. */
function stillClock(): ManualRuntimeClock {
  return new ManualRuntimeClock(Date.now() + 3_000);
}

/** Whether the owners, run alone with only `kind` routed (or nothing), move the work after the action. */
function* moved(
  kind: FactKind,
  routed: boolean,
  arrange: Arrange,
): Operation<boolean> {
  return yield* scoped(function*() {
    const clock = stillClock(), { runtime, operations, act, done } = yield* arrange(clock);
    const receivers = factWiring(runtime)[kind].filter((receiver) => receiver === runtime.ownerWork);
    assertEquals(receivers.length, 1, `factWiring sends ${kind} to the owners`);
    yield* routeFacts(runtime, wiringOnly(routed ? { [kind]: receivers } : {}));
    yield* spawn(() => operationOwnersDo({ operations, rootReplicator: null, work: runtime.ownerWork, clock }));
    yield* settle();
    assertEquals(done(), false, "the work waits before the action");
    yield* act();
    yield* settle();
    return done();
  });
}

/** An individual holder that consented and then ended: its successor goes on once the Grant is stored again. */
function* consented(clock: ManualRuntimeClock) {
  const s = yield* scenarioOn(clock), { runtime, hby } = s.holder, { holderOps, grant, holder } = yield* opened(s);
  approveIssuanceExchange(holderOps, grant);
  runtime.ipex!.release(holder.pre);
  const issuance = s.holderOwner({ owners: runtime.ownerWork });
  const waiting = {
    runtime,
    operations: { ...runtime.operations!, issuance },
    done: () => issuance.liveOf(grant, "holder") !== undefined,
  };
  return { db: hby.db, grant, granted: s.log[0].msg, waiting };
}

/**
 * A holder group whose issuer anchored its update, while the local member did not consent: it accepts the Grant once
 * another member sends it the root.
 */
function* updatedGroup(clock: ManualRuntimeClock) {
  const s = yield* scenarioOn(clock), group = yield* groupHolder(s), { runtime } = s.holder;
  const { issuerOps, reg, grant } = yield* opened(s), dh = runtime.ipex!.dhke(group);
  // Another member's part of the exchange, which this member's store does not show.
  const before = runtime.hby.db.dhrd.get([group.pre, grant])!;
  dh.approve(grant);
  dh.prepareReply(grant);
  const { wire } = dh.proposeReply(grant);
  yield* s.issuer.runtime.reactor.processBytes(new TextEncoder().encode(wire));
  for (let pass = 0; pass < 3; pass++) yield* issuerOps.processOnce();
  assertEquals(runtime.acdc!.store.headEvent(reg.regid)?.ilk, "bup");
  runtime.hby.db.dhrd.pin([group.pre, grant], before);
  runtime.ipex!.release(group.pre);
  const [issuer] = s.issuer.habs, root = issuer.mgr.getRegistryRoot(issuer.pre, reg.regid)!;
  const waiting = { runtime, operations: runtime.operations!, done: () => runtime.exc.complete(grant) };
  return { group, regid: reg.regid, root, waiting };
}

/** Take the keeper's decryption away, as before its passcode is entered; the returned call enters it. */
function lock({ mgr }: Hab): () => void {
  // deno-lint-ignore no-explicit-any
  const keeper = mgr as any, { decrypter } = keeper;
  keeper.decrypter = null;
  return () => {
    keeper.decrypter = decrypter;
    mgr.hold([Signer.random({ code: MtrDex.Ed25519_Seed })]);
  };
}

type Arrange = (clock: ManualRuntimeClock) => Operation<Waiting>;

/** The operation that waits for each kind of fact. */
const cells: Partial<Record<FactKind, Arrange>> = {
  *escrowed(clock) {
    const { db, grant, granted, waiting } = yield* consented(clock), { runtime } = waiting;
    // As if the Grant had not come yet.
    const { pre } = db.epse.get([grant])!;
    db.epse.rem([grant]);
    db.tmsc.rem([pre!, grant, grant]);
    return {
      ...waiting,
      *act() {
        yield* runtime.reactor.processBytes(granted);
      },
    };
  },
  *registryRoot(clock) {
    const { group, regid, root, waiting } = yield* updatedGroup(clock);
    return {
      ...waiting,
      *act() {
        group.mgr.putRegistryRoot(group.pre, regid, root);
      },
    };
  },
  *registry(clock) {
    const s = yield* scenarioOn(clock), held: Uint8Array[] = [];
    let isHeldBack = false;
    const { issuerOps, holderOps, grant } = yield* opened(s, ({ msg }) => {
      if (isHeldBack) held.push(msg);
      return isHeldBack;
    });
    approveIssuanceExchange(holderOps, grant);
    yield* holderOps.processOnce();
    isHeldBack = true;
    yield* issuerOps.processOnce();
    // The holder replied; the issuer's update is on its way.
    const { runtime } = s.holder;
    return {
      runtime,
      operations: { ...runtime.operations!, issuance: holderOps },
      *act() {
        for (const msg of held) yield* runtime.reactor.processBytes(msg);
      },
      done: () => runtime.exc.complete(grant),
    };
  },
  *signerHeld(clock) {
    const s = yield* scenarioOn(clock), { holderOps, grant, holder } = yield* opened(s), { runtime } = s.holder;
    approveIssuanceExchange(holderOps, grant);
    runtime.ipex!.release(holder.pre);
    const unlock = lock(holder), issuance = s.holderOwner({ owners: runtime.ownerWork });
    return {
      runtime,
      operations: { ...runtime.operations!, issuance },
      *act() {
        unlock();
      },
      done: () => issuance.liveOf(grant, "holder") !== undefined,
    };
  },
  *exn(clock) {
    const { parties: [one, two], apply } = yield* openGroup(clock), said = apply.said!;
    yield* proposeGroupIpex(one.ops, { hab: one.group, exn: apply });
    yield* one.ops.processOnce();
    yield* carry(one, two);
    yield* approveGroupIpex(two.ops, said);
    yield* two.ops.processOnce();
    return {
      runtime: one.runtime,
      operations: { ...one.runtime.operations!, groupIpex: one.ops },
      act: () => carry(two, one),
      done: () => groupIpexStatus(one.ops, said).state === "done",
    };
  },
};

for (const [kind, arrange] of Object.entries(cells)) {
  Deno.test(`a ${kind} fact alone moves the owners worker's waiting work`, async () => {
    await run(function*() {
      assertEquals(yield* moved(kind as FactKind, true, arrange), true, "routed, the action's packet moves it");
      assertEquals(yield* moved(kind as FactKind, false, arrange), false, "unrouted, it stays where it was");
    });
  });
}

/** A request for the current state of a presented credential, whose registry then accepts one more update. */
function* requestedState(clock: ManualRuntimeClock): Operation<Waiting> {
  const { observer, sender, mk, grant, rip } = yield* presentationOn(clock), said = grant.said!;
  const { runtime, rgy } = observer, unblinding = mk(observer, runtime.ownerWork);
  requestUnblind(unblinding, said, { states: STATES });
  return {
    runtime,
    operations: { ...runtime.operations!, unblinding },
    *act() {
      const head = rgy.store.headEvent(rip.said!)!;
      const update = blindate(rip.said!, head.said!, makeBlindState({ sn: 5, acdc: "", state: "" }).d.nonce, { sn: 5 });
      const anchor = sender.interact({ data: [{ i: rip.said!, s: "5", d: update.said! }] });
      yield* runtime.reactor.processBytes(anchor);
      yield* runtime.reactor.processBytes(update.raw);
    },
    done: () => unblindingStatus(unblinding, said).state === "failed",
  };
}

Deno.test("a registry fact alone ends a request for a state the registry has left", async () => {
  await run(function*() {
    assertEquals(yield* moved("registry", true, requestedState), true);
    assertEquals(yield* moved("registry", false, requestedState), false);
  });
});
