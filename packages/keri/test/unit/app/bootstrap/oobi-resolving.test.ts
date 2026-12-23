import { startServer } from "@keri-ts/hosting";
import { run, spawn } from "effection";
import { assertEquals, assertExists } from "jsr:@std/assert";
import { beginOobi, oobiStatus, resolveOobi, waitForOobi } from "../../../../src/app/bootstrap/oobi-resolving.ts";
import type { Habery } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import {
  createAgentRuntime,
  runAgentRuntime,
  settleRuntimeIngress,
} from "../../../../src/app/runtime/agent-runtime.ts";
import { ResultWatcher } from "../../../../src/app/runtime/result-watcher.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { FetchHttpClient } from "../../../../src/app/transport/http-client.ts";
import { withRuntimeWorkers } from "../../../../src/cli/common/runtime-workers.ts";
import { EndpointRoles } from "../../../../src/core/roles.ts";
import { waitForServer, waitForTaskHalt } from "../../../effection-http.ts";
import { reserveTcpPort } from "../../../http-test-support.ts";
import { settle, watching } from "../../../support/packet-runtime.ts";

Deno.test("resolveOobi reports resolved, failed and timed-out states from the Oobiery records", async () => {
  const sourceDir = await Deno.makeTempDir({ prefix: "oobi-resolving-src-" });
  const targetDir = await Deno.makeTempDir({ prefix: "oobi-resolving-dst-" });
  const port = reserveTcpPort();
  let pre = "";
  try {
    await run(function*() {
      const hby = yield* createHabery({ name: "source", headDirPath: sourceDir, skipConfig: true });
      try {
        const hab = hby.makeHab("source", undefined, {
          transferable: true,
          icount: 1,
          isith: "1",
          ncount: 1,
          nsith: "1",
          toad: 0,
        });
        pre = hab.pre;
        const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, {
          enableMailboxStore: true,
        });
        yield* settleRuntimeIngress(runtime, [
          hab.makeLocScheme(`http://127.0.0.1:${port}`, hab.pre, "http"),
          hab.makeEndRole(hab.pre, EndpointRoles.controller, true),
          hab.makeEndRole(hab.pre, EndpointRoles.agent, true),
        ]);
        const serverTask = yield* spawn(() => startServer(port, undefined, runtime));
        yield* waitForServer(port);
        const runtimeTask = yield* spawn(() => runAgentRuntime(runtime, { hab }));
        try {
          const target = yield* createHabery({ name: "target", headDirPath: targetDir, skipConfig: true });
          const targetRuntime = yield* createAgentRuntime(target, new FetchHttpClient(), systemClock);
          try {
            const deps = { oobiery: targetRuntime.oobiery, db: target.db };
            const url = `http://127.0.0.1:${port}/oobi/${pre}/agent/${pre}`;

            // Queued but not run: pending, and unknown URLs are pending too.
            beginOobi(deps, url, { alias: "src" });
            assertEquals(oobiStatus(target, url), { state: "pending" });
            assertEquals(oobiStatus(target, "http://127.0.0.1:1/never"), { state: "pending" });

            // Zero budget expires before any worker turn can finish the job.
            const timedOut = yield* resolveOobi(targetRuntime.results, deps, url, { timeoutMs: 0 });
            assertEquals(timedOut, { outcome: "timed-out", status: { state: "pending" }, timeoutMs: 0 });

            const resolved = yield* withRuntimeWorkers(
              targetRuntime,
              { pollMailbox: false },
              () => resolveOobi(targetRuntime.results, deps, url, { alias: "src" }),
            );
            assertEquals(resolved.outcome, "settled");
            assertEquals(resolved.status.state, "resolved");
            assertEquals(oobiStatus(target, url).state, "resolved");
            assertExists(target.db.getState(pre));

            // The provider hosts no such AID, so it answers 404 and the Oobiery records the
            // failure with that reason.
            const unknown = target.makeHab("unknown").pre;
            const deadUrl = `http://127.0.0.1:${port}/oobi/${unknown}/controller`;
            const failed = yield* withRuntimeWorkers(
              targetRuntime,
              { pollMailbox: false },
              () => resolveOobi(targetRuntime.results, deps, deadUrl),
            );
            assertEquals(failed.outcome, "settled");
            if (failed.status.state !== "failed") throw new Error("unreachable");
            assertEquals(failed.status.reason, "http-404");
            assertEquals(failed.status.record.state, "http-404");
            assertEquals(oobiStatus(target, deadUrl).state, "failed");
          } finally {
            yield* targetRuntime.close();
            yield* target.close();
          }
        } finally {
          yield* waitForTaskHalt(runtimeTask);
          yield* waitForTaskHalt(serverTask);
          yield* runtime.close();
        }
      } finally {
        yield* hby.close();
      }
    });
  } finally {
    await Deno.remove(sourceDir, { recursive: true });
    await Deno.remove(targetDir, { recursive: true });
  }
});

Deno.test("waitForOobi only observes: it ends on the host-recorded terminal row and reports a timeout as a value", async () => {
  const rows = new Map<string, unknown>();
  const empty = { get: () => undefined };
  // Reading any store beyond the OOBI records, or any runtime part, fails the test.
  const db = new Proxy({
    oobis: empty,
    coobi: empty,
    moobi: empty,
    eoobi: empty,
    woobi: empty,
    mfa: empty,
    rmfa: empty,
    roobi: { get: (url: string) => rows.get(url) },
  }, {
    get(target, prop, receiver) {
      if (!(prop in target)) throw new Error(`unexpected store access: ${String(prop)}`);
      return Reflect.get(target, prop, receiver);
    },
  }) as unknown as Habery["db"];
  const deps = { db };
  const url = "http://127.0.0.1:1/oobi/Eabc/controller";

  const silent = new ResultWatcher(systemClock);
  assertEquals(await run(() => waitForOobi(silent, deps, url, { timeoutMs: 20 })), {
    outcome: "timed-out",
    status: { state: "pending" },
    timeoutMs: 20,
  });

  const result = await run(function*() {
    const results = yield* watching([]);
    const wait = yield* spawn(() => waitForOobi(results, deps, url, { timeoutMs: 60_000 }));
    yield* settle();
    rows.set(url, { state: "resolved" });
    results.work.append({ kind: "oobiEnded", url });
    return yield* wait;
  });
  assertEquals(result.outcome, "settled");
  assertEquals(result.status.state, "resolved");
});
