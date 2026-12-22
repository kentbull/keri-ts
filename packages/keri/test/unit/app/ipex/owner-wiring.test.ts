/**
 * The cells of `factWiring` that need two parties: an `escrowed`, `root` or `exn` fact and the operation owners.
 *
 * As in `fact-wiring.test.ts`, only that one kind is routed, the action is a real store action, the clock is never
 * advanced to a deadline, and the same action with nothing routed leaves the work waiting.
 */
import { MtrDex, Salter } from "cesr-ts";
import { type Operation, run, scoped, spawn } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { approveGroupIpex, groupIpexStatus, proposeGroupIpex } from "../../../../src/app/ipex/group-ipex.ts";
import { proposeIssuance } from "../../../../src/app/ipex/issuance.ts";
import { type AgentRuntime, factWiring } from "../../../../src/app/runtime/agent-runtime.ts";
import { operationOwnersDo, type RuntimeOperations } from "../../../../src/app/runtime/operation-owners.ts";
import type { Fact } from "../../../../src/core/packets.ts";
import { routeFacts, tocks } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";
import { carry, openGroup } from "./group-ipex-fixtures.ts";
import { scenarioOn } from "./issuance-fixtures.ts";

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
  kind: Fact["kind"],
  routed: boolean,
  arrange: (clock: ManualRuntimeClock) => Operation<Waiting>,
): Operation<boolean> {
  return yield* scoped(function*() {
    const clock = stillClock(), { runtime, operations, act, done } = yield* arrange(clock);
    const receivers = factWiring(runtime)[kind]!.filter((receiver) => receiver === runtime.ownerWork);
    assertEquals(receivers.length, 1, `factWiring sends ${kind} to the owners`);
    yield* routeFacts(runtime, routed ? { [kind]: receivers } : {});
    yield* spawn(() => operationOwnersDo({ operations, rootReplicator: null, work: runtime.ownerWork, clock }));
    yield* tocks(clock);
    assertEquals(done(), false, "the work waits before the action");
    yield* act();
    yield* tocks(clock);
    return done();
  });
}

/**
 * A Grant on its way to a holder, and the root its exchange retained: with both, the holder can wait for the registry
 * update and finish, as after a restart.
 */
function* grantAndRoot(clock: ManualRuntimeClock) {
  const s = yield* scenarioOn(clock), issuerOps = s.owner(), reg = yield* s.registry(0), [holder] = s.holder.habs;
  const { grant } = yield* proposeIssuance(issuerOps, {
    credential: reg.credential(),
    options: { recipient: holder.pre, message: "Issue" },
  });
  s.fail.on = true;
  yield* issuerOps.processOnce();
  const [granted] = s.log.splice(0);
  s.fail.on = false;
  const { runtime } = s.holder;
  const root = new Salter({ raw: crypto.getRandomValues(new Uint8Array(16)), code: MtrDex.Salt_128 });
  const operations = { ...runtime.operations!, issuance: s.holderOwner({ work: runtime.ownerWork }) };
  return {
    arrive: () => runtime.reactor.processBytes(granted.msg),
    *retain(): Operation<void> {
      holder.mgr.putRegistryRoot(holder.pre, reg.regid, root);
    },
    waiting: { runtime, operations, done: () => operations.issuance.liveOf(grant, "holder") !== undefined },
  };
}

const cells: Record<string, (clock: ManualRuntimeClock) => Operation<Waiting>> = {
  *escrowed(clock) {
    const { arrive, retain, waiting } = yield* grantAndRoot(clock);
    yield* retain();
    return { ...waiting, act: arrive };
  },
  *root(clock) {
    const { arrive, retain, waiting } = yield* grantAndRoot(clock);
    yield* arrive();
    return { ...waiting, act: retain };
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
      assertEquals(yield* moved(kind as Fact["kind"], true, arrange), true, "routed, the action's packet moves it");
      assertEquals(yield* moved(kind as Fact["kind"], false, arrange), false, "unrouted, it stays where it was");
    });
  });
}
