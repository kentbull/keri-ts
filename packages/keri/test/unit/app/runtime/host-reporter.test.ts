/** What a host is told about a message that was refused, and what a faulty sink costs. */
import { run } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { Signaler } from "../../../../src/app/notifications/signaling.ts";
import { createAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import {
  type ChangeSink,
  MemoryChangeSink,
  signalerChangeSink,
} from "../../../../src/app/runtime/workflow-contract.ts";
import { FetchHttpClient } from "../../../../src/app/transport/http-client.ts";
import { consoleLogger } from "../../../../src/core/logger.ts";
import { type KramRefused, QUERY_ANSWER_LIMIT_MS } from "../../../../src/core/requests.ts";
import { temporaryHabery } from "../../../support/packet-runtime.ts";
import { ask, undelivered } from "../../../support/requests.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

/** A refusal as KRAM reports it; `said` varies so a test can tell messages apart. */
function refusal(said: string): KramRefused {
  return {
    said,
    sender: "ESender",
    ilk: "exn",
    route: "/ipex/grant",
    reason: "timeliness",
    stamp: "2026-10-13T11:00:00.000000+00:00",
    deadline: "2026-10-13T11:00:06.000000+00:00",
  };
}

Deno.test("a refusal reaches the runtime's change sink in the pass that decided it, with no worker running", async () => {
  await run(function*() {
    const hby = yield* temporaryHabery();
    const changes = new MemoryChangeSink();
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), new ManualRuntimeClock(0), {
      operationStores: { changes },
    });
    try {
      undelivered(runtime).append({ kind: "refused", refusal: refusal("ESaid") });
      yield* runtime.protocol.processEscrowsOnce();
      assertEquals(changes.changes, [{ kind: "kramRefused", id: "ESaid", refusal: refusal("ESaid") }]);
      yield* runtime.protocol.processEscrowsOnce();
      assertEquals(changes.changes.length, 1);
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("an exchange refused for want of room reaches the change sink with its facts", async () => {
  await run(function*() {
    const hby = yield* temporaryHabery();
    const changes = new MemoryChangeSink();
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), new ManualRuntimeClock(0), {
      operationStores: { changes },
    });
    try {
      const parked = { said: "ESaid", sender: "ESender", route: "/ipex/grant", limit: "grants" } as const;
      undelivered(runtime).append({ kind: "parkedLimit", refusal: parked });
      yield* runtime.protocol.processEscrowsOnce();
      assertEquals(changes.changes, [{ kind: "parkedLimit", id: "ESaid", refusal: parked }]);
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("a sink that throws loses its own report and nothing behind it", async () => {
  await run(function*() {
    const hby = yield* temporaryHabery();
    const failure = new Error("sink failed");
    const broken: ChangeSink = {
      push() {
        throw failure;
      },
    };
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), new ManualRuntimeClock(0), {
      operationStores: { changes: broken },
    });
    const logged: unknown[][] = [], report = consoleLogger.error;
    consoleLogger.error = (...args) => logged.push(args);
    try {
      const output = undelivered(runtime),
        wanted = ask({ answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre: "EPre", route: "logs", q: {} });
      output.append({ kind: "refused", refusal: refusal("ESaid") });
      output.append(wanted);
      yield* runtime.protocol.processEscrowsOnce();
      assertEquals(runtime.querying.pending, [wanted.query]);
      assertEquals(logged.length, 1);
    } finally {
      consoleLogger.error = report;
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("signalerChangeSink carries the refusal and collapses a resent message", () => {
  const signaler = new Signaler();
  try {
    const sink = signalerChangeSink(signaler);
    sink.push({ kind: "kramRefused", id: "ESaid", refusal: refusal("ESaid") });
    sink.push({ kind: "kramRefused", id: "ESaid", refusal: refusal("ESaid") });
    sink.push({ kind: "kramRefused", id: "EOther", refusal: refusal("EOther") });
    assertEquals(
      signaler.list().map((signal) => [signal.topic, signal.attrs, signal.ckey]),
      [
        ["/workflow/kramRefused", { id: "ESaid", ...refusal("ESaid") }, "kramRefused:ESaid"],
        ["/workflow/kramRefused", { id: "EOther", ...refusal("EOther") }, "kramRefused:EOther"],
      ],
    );
  } finally {
    signaler.close();
  }
});
