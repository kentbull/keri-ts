/** Shared two-member scenario for group proposal tests. */
import { parseBytes, type ThresholdSith } from "cesr-ts";
import { call, ensure, type Operation, run, scoped } from "effection";
import type { GroupHabInteraction, Hab, Habery } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { multisigInteractExn } from "../../../../src/app/multisig/grouping.ts";
import { signGroupMessage } from "../../../../src/app/multisig/multisig-messaging.ts";
import { Notifier, openNoterForHabery } from "../../../../src/app/notifications/notifying.ts";
import { dispatchEnvelope, envelopeFromFrame } from "../../../../src/app/protocol/parsering.ts";
import { type AgentRuntime, createAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { FetchHttpClient } from "../../../../src/app/transport/http-client.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { exchangesThroughSend, waitsAreSent } from "../../../support/poster-substitution.ts";

/** Admit complete public KEL evidence without sharing private member stores. */
export async function learn(target: Habery, member: Hab): Promise<void> {
  for (const wire of member.db.clonePreIter(member.pre, 0)) {
    for (const frame of await parseBytes(wire)) {
      await run(() => dispatchEnvelope(envelopeFromFrame(frame, true), target.rvy, target.kevery));
    }
  }
}

export const GROUP = { isith: "1", nsith: "1", toad: 0 } as const;

/** Two members, each with a store; `left` is the local member and has joined and accepted "group". */
export function* scenario(
  body: (s: Scenario) => Operation<void>,
  threshold: ThresholdSith = "1",
): Operation<void> {
  yield* scoped(function*() {
    yield* body(yield* openScenario(threshold));
  });
}

/** The two members of {@link scenario}, open until the caller's scope ends. */
export function* openScenario(threshold: ThresholdSith = "1"): Operation<Scenario> {
  const left = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
  yield* ensure(() => left.close(true));
  const right = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
  yield* ensure(() => right.close(true));
  const noter = yield* openNoterForHabery(left);
  yield* ensure(() => noter.close(true));
  const alice = left.makeHab("alice");
  const bob = right.makeHab("bob");
  yield* call(() => learn(left, bob));
  yield* call(() => learn(right, alice));
  const notifier = new Notifier(left.signator!, { noter });
  const mids = [alice.pre, bob.pre];
  const terms = { isith: threshold, nsith: threshold, toad: 0 };
  const local = left.makeGroupHab("group", alice, mids, mids, undefined, terms);
  const remote = right.makeGroupHab("group", bob, mids, mids, undefined, terms);
  const runtime = yield* createAgentRuntime(left, new FetchHttpClient(), systemClock, { notifier });
  yield* ensure(() => runtime.close());
  exchangesThroughSend(runtime.postman);
  runtime.postman.send = evt => ({ ...evt, kin: "msg", outcomes: null });
  waitsAreSent(runtime.postman, "test");
  const icp = messagize(local.serder, { sigers: [...local.sigers, ...remote.sigers] });
  yield* runtime.reactor.processBytes(icp, { local: true });
  yield* dispatchEnvelope(envelopeFromFrame(parseBytes(icp)[0], true), right.rvy, right.kevery);
  return { left, right, alice, bob, mids, group: local.hab.pre, notifier, runtime };
}

export interface Scenario {
  left: Habery;
  right: Habery;
  alice: Hab;
  bob: Hab;
  mids: string[];
  group: string;
  notifier: Notifier;
  runtime: AgentRuntime;
}

export function readDeps({ left, runtime, notifier }: Scenario) {
  return { hby: left, exc: runtime.exc, notifier, registryStore: runtime.acdc?.store ?? null };
}

/** Deliver bob's wrapper to the local runtime as a peer would. */
export function* receive(s: Scenario, wrapper: Uint8Array): Operation<void> {
  yield* s.runtime.reactor.processBytes(wrapper, { local: true });
}

/** A peer ixn proposal for "group"; returns its wrapper SAID and event. */
export function* peerInteraction(s: Scenario, data: unknown[]) {
  return yield* proposedByPeer(s, s.right.interactGroupHab("group", s.mids, { data }));
}

/** Deliver bob's proposal of an interaction he signed. */
export function* proposedByPeer(s: Scenario, ixn: Pick<GroupHabInteraction, "serder" | "sigers">) {
  const prepared = yield* multisigInteractExn(
    s.group,
    s.bob,
    s.mids,
    messagize(ixn.serder, { sigers: ixn.sigers }),
  );
  const signed = signGroupMessage(s.bob, s.alice.pre, prepared);
  yield* receive(s, signed.message);
  return { signed, ixn };
}
