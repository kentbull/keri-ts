/** The host's own change sink: every component of a runtime reports to it, and a sink that throws ends no worker. */
import { Diger, MtrDex, NumberPrimitive, Salter } from "cesr-ts";
import { ensure, type Operation, run, spawn } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import type { Hab, Habery } from "../../../../src/app/identity/habbing.ts";
import { type AgentRuntime, createAgentRuntime, runAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { LAST_ANSWER_WAIT_MS } from "../../../../src/app/runtime/human-wait.ts";
import {
  type ChangeSink,
  MemoryChangeSink,
  type RuntimeChange,
} from "../../../../src/app/runtime/workflow-contract.ts";
import { HUMAN_WAIT_MS } from "../../../../src/core/due.ts";
import { consoleLogger } from "../../../../src/core/logger.ts";
import { composeRuntime, elapse, settle, temporaryHabery } from "../../../support/packet-runtime.ts";
import { waitsAreSent } from "../../../support/poster-substitution.ts";
import { undelivered } from "../../../support/requests.ts";
import { FakeRuntimeHttpClient, ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

const MAILBOX = "mailbox";

/** A SAID-shaped value that names no stored event. */
const unknownSaid = `E${"D".repeat(43)}`;

/** A sink that records what it is told and then fails, as a host's faulty UI hook does. */
class ThrowingSink implements ChangeSink {
  readonly told: RuntimeChange[] = [];

  push(change: RuntimeChange): void {
    this.told.push(change);
    throw new Error("sink failed");
  }
}

/** Store a group event at `sn` that still waits for signatures. */
function counselEvent(hby: Habery, pre: string, sn: number): void {
  hby.db.gpse.add([pre], [NumberPrimitive.fromNum(BigInt(sn)), new Diger({ qb64: unknownSaid })]);
}

/** An HTTP client whose one mailbox accepts every post. */
function acceptingMailbox(): FakeRuntimeHttpClient {
  const http = new FakeRuntimeHttpClient();
  http.registerOrigin(`http://${MAILBOX}.test/`, () => Promise.resolve(new Response(null, { status: 204 })));
  return http;
}

/** Give `hab` the mailbox of {@link acceptingMailbox}, which then is owed its KEL. */
function useMailbox(hby: Habery, hab: Hab): void {
  hby.db.ends.pin([hab.pre, "mailbox", MAILBOX], { allowed: true });
  hby.db.locs.pin([MAILBOX, "http"], { url: `http://${MAILBOX}.test/` });
}

Deno.test("the host's sink is told when a counseled group event is abandoned", async () => {
  await run(function*() {
    const changes = new MemoryChangeSink();
    const { hby, runtime } = yield* composeRuntime({ operationStores: { changes } });
    yield* ensure(() => hby.close(true));
    const pre = `E${"A".repeat(43)}`;
    counselEvent(hby, pre, 1);
    runtime.counselor.abandon(pre);
    assertEquals(changes.changes, [{ kind: "group", id: `${pre}:1` }]);
    yield* runtime.close();
  });
});

Deno.test("the host's sink is told when a mailbox has taken an identifier's KEL", async () => {
  await run(function*() {
    const changes = new MemoryChangeSink(), hby = yield* temporaryHabery();
    yield* ensure(() => hby.close(true));
    const runtime = yield* createAgentRuntime(hby, acceptingMailbox(), new ManualRuntimeClock(0), {
      operationStores: { changes },
    });
    const hab = hby.makeHab("wallet");
    useMailbox(hby, hab);
    yield* runtime.kelPublisher.processOnce();
    assertEquals(changes.changes, [{ kind: "event", id: `${hab.pre}:0` }]);
    yield* runtime.close();
  });
});

/** Work whose end or progress each background worker of `runtime` reports, with the ids of the reports. */
function giveWorkToEveryWorker(hby: Habery, runtime: AgentRuntime): string[] {
  const [alice, bob, wallet, delegator] = ["alice", "bob", "wallet", "delegator"].map((name) => hby.makeHab(name));
  // Protocol worker: a refused message.
  undelivered(runtime).append({
    kind: "refused",
    refusal: { said: "ERefused", sender: "ESender", ilk: "exn", route: "/ipex/grant", reason: "timeliness", stamp: "" },
  });
  // KEL publisher: a mailbox that is owed a KEL.
  useMailbox(hby, wallet);
  // Counselor: a group event nobody signs in time.
  const args = { isith: "1", nsith: "1", toad: 0 };
  const group = hby.makeGroupHab("team", alice, [alice.pre, bob.pre], undefined, undefined, args).hab.pre;
  counselEvent(hby, group, 1);
  // Root replicator: a held registry root of which the other member has no copy.
  hby.mgr.putRegistryRoot(group, unknownSaid, new Salter({ code: MtrDex.Salt_128, raw: new Uint8Array(16) }));
  // Anchorer: a delegated event nobody approves in time.
  const delegate = hby.makeHab("delegate", undefined, { delpre: delegator.pre });
  delegator.interact({ data: [{ i: delegate.pre, s: "0", d: delegate.pre }] });
  delegate.rotate();
  runtime.delegating.beginLatest(delegate.pre);
  return ["ERefused", `${wallet.pre}:0`, `${group}:1`, group, `${delegate.pre}:1`];
}

/** Run `body` with the console logger's errors collected instead of printed. */
function* collectingErrors(logged: unknown[][], body: () => Operation<void>): Operation<void> {
  const report = consoleLogger.error;
  consoleLogger.error = (...args) => logged.push(args);
  try {
    yield* body();
  } finally {
    consoleLogger.error = report;
  }
}

Deno.test("a host sink that throws ends no worker, whichever one reports", async () => {
  await run(function*() {
    const sink = new ThrowingSink(), logged: unknown[][] = [];
    // A registry root is only kept in an encrypted keeper.
    const hby = yield* temporaryHabery("0123456789abcdefghijk"), clock = new ManualRuntimeClock(Date.now());
    yield* ensure(() => hby.close(true));
    const runtime = yield* createAgentRuntime(hby, acceptingMailbox(), clock, { operationStores: { changes: sink } });
    waitsAreSent(runtime.postman);
    yield* collectingErrors(logged, function*() {
      const reported = giveWorkToEveryWorker(hby, runtime);
      const workers = yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* settle();
      // Let what waits for people run out of time: its limit, then its last question's.
      yield* elapse(clock, HUMAN_WAIT_MS);
      yield* elapse(clock, LAST_ANSWER_WAIT_MS);
      const told = sink.told.map(({ id }) => id);
      for (const id of reported) assert(told.includes(id), `no report of ${id} in ${JSON.stringify(sink.told)}`);
      yield* workers.halt();
    });
    assertEquals(logged.length, sink.told.length, "each failure of the sink is logged");
    yield* runtime.close();
  });
});

Deno.test("a host sink that throws does not throw into the owners of credential operations", async () => {
  await run(function*() {
    const sink = new ThrowingSink(), logged: unknown[][] = [];
    const { hby, runtime } = yield* composeRuntime({ operationStores: { changes: sink } });
    yield* ensure(() => hby.close(true));
    // Their own reports need a whole credential exchange, so the method each reports with is called.
    const { issuance, presentation, unblinding, groupIpex } = runtime.operations!;
    // deno-lint-ignore require-yield
    yield* collectingErrors(logged, function*() {
      issuance.changed("EGrant");
      presentation.changed("EGrant");
      unblinding.changed("EGrant");
      groupIpex["changed"]("EGrant");
      runtime.registryRoot!.changes!.push({ kind: "root", id: "ERegistry" });
    });
    assertEquals(sink.told.map(({ kind }) => kind), ["issuance", "presentation", "unblinding", "ipex", "root"]);
    assertEquals(logged.length, sink.told.length, "each failure of the sink is logged");
    yield* runtime.close();
  });
});
