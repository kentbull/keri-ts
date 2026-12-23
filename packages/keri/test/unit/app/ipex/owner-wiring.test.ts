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

/** A clock a KRAM receiver accepts fresh stamps by: it runs a little ahead of the messages' own. */
function stillClock(): ManualRuntimeClock {
  return new ManualRuntimeClock(Date.now() + 1_000);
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

/**
 * A group holder that replied and then ended: its successor finishes the Grant once it finds the Grant and the root the
 * exchange retained. An individual waits for neither, because its stored round names both.
 */
function* repliedGroup(clock: ManualRuntimeClock) {
  const s = yield* scenarioOn(clock), group = yield* groupHolder(s), { runtime, hby } = s.holder;
  const { reg, grant } = yield* opened(s), dh = runtime.ipex!.groupDhke(group), custodian = s.holder.habs[1].pre;
  dh.approve(grant, { coordinator: { sn: group.kever!.sn, said: group.kever!.said }, custodian });
  yield* runtime.reactor.processBytes(dh.outgoing.pull()!.msg, { local: true });
  const root = group.mgr.getRegistryRoot(group.pre, reg.regid)!, granted = s.log[0].msg;
  runtime.ipex!.release(group.pre);
  // The runtime's own operations: a group's need collaborators that a test's owner lacks.
  const operations = runtime.operations!;
  const waiting = { runtime, operations, done: () => operations.issuance.liveOf(grant, "holder") !== undefined };
  return { db: hby.db, group, regid: reg.regid, grant, root, granted, waiting };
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
    const { db, grant, granted, waiting } = yield* repliedGroup(clock), { runtime } = waiting;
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
    const { group, regid, root, waiting } = yield* repliedGroup(clock);
    group.mgr.ks.rroots.rem([group.pre, regid]);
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
