/** Operator validation belongs to the Tufa-owned verifier command. */
import { createVerifierCueBaser, VerifierAgent, VerifierCueBaser } from "@keri-ts/verifier";
import { run } from "effection";
import { assertEquals, assertRejects, assertStrictEquals } from "jsr:@std/assert";
import { createHabery } from "keri-ts/db/lmdb";
import { ValidationError } from "keri-ts/runtime";
import { verifierRunCommand } from "../../src/cli/commands/verifier.ts";

Deno.test({
  name: "verifier command rejects malformed flags before storage or config I/O",
  permissions: { read: false, write: false, net: false },
  async fn() {
    await assertRejects(() => run(() => verifierRunCommand({ once: "false" })), ValidationError, "once");
    const acdcV2 = {
      name: "unopened",
      hook: "http://unused.test/",
      acdcV2: true,
      alias: "verifier",
    };
    await assertRejects(
      () => run(() => verifierRunCommand(acdcV2)),
      ValidationError,
      "observation.url",
    );
    for (const intervalMs of [null, "", false, [], Infinity, -1]) {
      await assertRejects(() => run(() => verifierRunCommand({ intervalMs })), ValidationError, "intervalMs");
    }
  },
});

Deno.test("verifier command preserves owned-close failures and reports success only after cleanup", async () => {
  const headDirPath = await Deno.makeTempDir({ prefix: "verifier-command-close-" });
  const name = "verifier";
  await run(function*() {
    const hby = yield* createHabery({ name, headDirPath, skipConfig: true });
    yield* hby.close();
  });
  const config = `${headDirPath}/verifier.json`;
  for (
    const observation of [
      {},
      { url: "http://observer.test/" },
      { url: "https://user@observer.test/" },
      { url: "https://observer.test/?query=1" },
      { url: "https://observer.test/#fragment" },
      { url: "https://observer.test/", maximumAgeMs: 0 },
      { url: "https://observer.test/", requestTimeoutMs: -1 },
    ]
  ) {
    await Deno.writeTextFile(config, JSON.stringify({ observation }));
    await assertRejects(
      () =>
        run(() =>
          verifierRunCommand({
            name,
            headDirPath,
            hook: "http://unused.test/",
            acdcV2: true,
            alias: "verifier",
            config,
          })
        ),
      ValidationError,
    );
  }
  const close = VerifierCueBaser.prototype.close, processOnce = VerifierAgent.prototype.processOnce;
  const log = console.log, lines: unknown[][] = [];
  const closeFailure = new Error("cue store close fault"), operationFailure = new Error("verifier operation fault");
  try {
    console.log = (...args) => {
      lines.push(args);
    };
    VerifierCueBaser.prototype.close = function*(this: VerifierCueBaser, ...args: Parameters<typeof close>) {
      yield* close.apply(this, args);
      throw closeFailure;
    };
    const args = { name, headDirPath, hook: "http://unused.test/", once: true };
    const closed = await assertRejects(() => run(() => verifierRunCommand(args)));
    assertStrictEquals(closed, closeFailure);
    assertEquals(lines, []);
    VerifierAgent.prototype.processOnce = function*() {
      throw operationFailure;
    };
    const both = await assertRejects(() => run(() => verifierRunCommand(args)), AggregateError);
    assertEquals(both.errors, [operationFailure, closeFailure]);
    assertEquals(lines, []);
  } finally {
    console.log = log;
    VerifierCueBaser.prototype.close = close;
    VerifierAgent.prototype.processOnce = processOnce;
    await Deno.remove(headDirPath, { recursive: true });
  }
});

Deno.test("verifier run --once lists the webhooks that were given up, without the credential's contents", async () => {
  const headDirPath = await Deno.makeTempDir({ prefix: "verifier-command-failed-" }), name = "verifier";
  const log = console.log, lines: string[] = [];
  const report = {
    action: "iss" as const,
    credential: "credential",
    grants: ["grant"],
    failures: 11,
    firstFailedAt: "2034-01-01T00:00:00.000000+00:00",
    deadLetteredAt: "2034-01-01T00:13:31.000000+00:00",
    lastFailure: { status: 503, reason: "HTTP 503" },
  };
  try {
    await run(function*() {
      const hby = yield* createHabery({ name, headDirPath, skipConfig: true });
      yield* hby.close();
      const cdb = yield* createVerifierCueBaser({ name, headDirPath });
      const payload = { action: "iss" as const, actor: "issuer", data: { attributes: { name: "private" } } };
      cdb.dead.pin(["iss", "credential", "1"], { ...report, payload });
      yield* cdb.close();
    });
    console.log = (line: string) => void lines.push(line);
    await run(() => verifierRunCommand({ name, headDirPath, hook: "http://unused.test/", once: true }));
    const printed = JSON.parse(lines.at(-1)!);
    assertEquals(printed.failedWebhooks, [report]);
    assertEquals(printed.counts.dead, 1);
  } finally {
    console.log = log;
    await Deno.remove(headDirPath, { recursive: true });
  }
});
