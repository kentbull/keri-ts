/**
 * The cells of `factWiring` that need two parties: what a pending Grant or a group message waits for, and the operation owners.
 *
 * As in `fact-wiring.test.ts`, only that one kind is routed, the action is a real store action, the clock is never
 * advanced to a deadline, and the same action with nothing routed leaves the work waiting.
 */
import { makeBlindState, MtrDex, Salter, Signer } from "cesr-ts";
import { type Operation, run, scoped, spawn } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { RegistryAuthor } from "../../../../src/acdc/authoring.ts";
import { RegistryCustody } from "../../../../src/acdc/custody.ts";
import { blindate } from "../../../../src/acdc/messaging.ts";
import type { Hab } from "../../../../src/app/identity/habbing.ts";
import { approveGroupIpex, groupIpexStatus, proposeGroupIpex } from "../../../../src/app/ipex/group-ipex.ts";
import { approveIssuanceExchange, proposeIssuance } from "../../../../src/app/ipex/issuance.ts";
import { requestUnblind, unblindingStatus } from "../../../../src/app/ipex/unblinding-workflow.ts";
import { type AgentRuntime, factWiring } from "../../../../src/app/runtime/agent-runtime.ts";
import { operationOwnersDo, type RuntimeOperations } from "../../../../src/app/runtime/operation-owners.ts";
import type { FactKind } from "../../../../src/core/packets.ts";
import { routeFacts, settle, wiringOnly } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";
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
  const operations = { ...runtime.operations!, issuance: s.holderOwner({ owners: runtime.ownerWork }) };
  return {
    holder,
    arrive: () => runtime.reactor.processBytes(granted.msg),
    *retain(): Operation<void> {
      holder.mgr.putRegistryRoot(holder.pre, reg.regid, root);
    },
    waiting: { runtime, operations, done: () => operations.issuance.liveOf(grant, "holder") !== undefined },
  };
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
    const { arrive, retain, waiting } = yield* grantAndRoot(clock);
    yield* retain();
    return { ...waiting, act: arrive };
  },
  *registryRoot(clock) {
    const { arrive, retain, waiting } = yield* grantAndRoot(clock);
    yield* arrive();
    return { ...waiting, act: retain };
  },
  *registry(clock) {
    const s = yield* scenarioOn(clock), beforeRestart = s.owner(), holderOps = s.holderOwner();
    const reg = yield* s.registry(0), credential = reg.credential(), [issuer] = s.issuer.habs, { runtime } = s.issuer;
    const { grant } = yield* proposeIssuance(beforeRestart, {
      credential,
      options: { recipient: s.holder.habs[0].pre, message: "Issue" },
    });
    yield* beforeRestart.processOnce();
    approveIssuanceExchange(holderOps, grant);
    yield* holderOps.processOnce();
    // The issuer holds its root, and ended before its registry update was accepted.
    runtime.ipex!.release(issuer.pre);
    const operations = { ...runtime.operations!, issuance: s.owner({ owners: runtime.ownerWork }) };
    return {
      runtime,
      operations,
      *act() {
        const registry = s.issuer.rgy.regs.get(reg.regid)!;
        const custody = new RegistryCustody({
          hby: s.issuer.hby,
          hab: issuer,
          registry: s.issuer.rgy.store,
          store: s.derived,
        });
        const author = new RegistryAuthor(s.issuer.rgy, s.issuer.receiptor, custody);
        const { event } = author.stage(registry, credential, "issued");
        yield* author.anchor(registry, event);
      },
      done: () => runtime.exc.complete(grant),
    };
  },
  *signerHeld(clock) {
    const { arrive, holder, retain, waiting } = yield* grantAndRoot(clock);
    yield* retain();
    const unlock = lock(holder);
    yield* arrive();
    return {
      ...waiting,
      *act() {
        unlock();
      },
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
