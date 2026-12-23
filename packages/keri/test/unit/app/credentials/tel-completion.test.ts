import { run, spawn } from "effection";
import { assertEquals } from "jsr:@std/assert";
import {
  issuedCredentialStatus,
  type TelCompletionDeps,
  telEventStatus,
  waitForIssuedCredential,
  waitForTelEvent,
} from "../../../../src/app/credentials/tel-completion.ts";
import { ResultWatcher } from "../../../../src/app/runtime/result-watcher.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { settle, watching } from "../../../support/packet-runtime.ts";

type Progress = ReturnType<TelCompletionDeps["publication"]["progress"]>;

/** A publication whose durable progress and saved-credential evidence the test advances. */
function fakeDeps() {
  const state: { progress: Progress; saved: boolean } = { progress: null, saved: false };
  const deps: TelCompletionDeps = {
    publication: {
      progress: () => state.progress,
      reger: { saved: { get: () => state.saved ? {} : null } },
    } as unknown as TelCompletionDeps["publication"],
  };
  return { state, deps };
}

Deno.test("telEventStatus follows the publication stages", () => {
  const { state, deps } = fakeDeps();
  assertEquals(telEventStatus(deps, "EReg"), { state: "unknown", reason: "not-tracked" });
  for (const phase of ["awaitingAnchor", "awaitingReceipts", "awaitingPublication"] as const) {
    state.progress = phase;
    assertEquals(telEventStatus(deps, "EReg"), { state: "active", phase });
  }
  state.progress = "complete";
  assertEquals(telEventStatus(deps, "EReg"), { state: "complete" });
});

Deno.test("issuance is not complete until the credential is saved", () => {
  const { state, deps } = fakeDeps();
  state.progress = "complete";
  assertEquals(issuedCredentialStatus(deps, "ESaid"), { state: "active", phase: "awaitingCredentialSave" });
  state.saved = true;
  assertEquals(issuedCredentialStatus(deps, "ESaid"), { state: "complete" });
});

Deno.test("an expired TEL wait is a value carrying the last status", async () => {
  const { state, deps } = fakeDeps();
  state.progress = "awaitingReceipts";
  const result = await run(() => waitForTelEvent(new ResultWatcher(systemClock), deps, "EReg", 0, { timeoutMs: 30 }));
  assertEquals(result.outcome, "timed-out");
  assertEquals(result.status, { state: "active", phase: "awaitingReceipts" });
  const zero = await run(() => waitForTelEvent(new ResultWatcher(systemClock), deps, "EReg", 0, { timeoutMs: 0 }));
  assertEquals(zero.outcome, "timed-out");
});

Deno.test("TEL waits only observe: the host advances progress and nothing else is touched", async () => {
  const { state, deps } = fakeDeps();
  // Any member beyond the declared interface (a worker runner, the runtime) fails the test.
  const strict = new Proxy(deps, {
    get(target, prop, receiver) {
      if (prop !== "publication") throw new Error(`unexpected access: ${String(prop)}`);
      return Reflect.get(target, prop, receiver);
    },
  });
  const settled = await run(function*() {
    const results = yield* watching([]);
    const wait = yield* spawn(() => waitForIssuedCredential(results, strict, "ESaid", { timeoutMs: 60_000 }));
    yield* settle();
    state.progress = "complete";
    results.work.append({ kind: "telPublished", pre: "ESaid", sn: 0 });
    yield* settle();
    assertEquals(results.pending, 1, "published, and the credential is not saved yet");
    state.saved = true;
    results.work.append({ kind: "credential", said: "ESaid" });
    return yield* wait;
  });
  assertEquals(settled, { outcome: "settled", status: { state: "complete" } });
});
