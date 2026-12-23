/** Operator validation belongs to the Tufa-owned verifier command. */
import { createVerifierCueBaser, VerifierAgent, VerifierCueBaser } from "@keri-ts/verifier";
import { run } from "effection";
import { assertEquals, assertRejects, assertStrictEquals } from "jsr:@std/assert";
import { createHabery } from "keri-ts/db/lmdb";
import { ValidationError } from "keri-ts/runtime";
import { tufa } from "../../src/cli/cli.ts";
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
    for (const window of ["webhookWindowMs", "evidenceWindowMs"]) {
      for (const value of ["", "1.5", -1]) {
        await assertRejects(() => run(() => verifierRunCommand({ [window]: value })), ValidationError, window);
      }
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

Deno.test("verifier run --once lists the webhooks and the Grants that ended as failed, without the credential's contents", async () => {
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
  const evidence = {
    grant: "unproven",
    credential: "other",
    reason: "missingRegistry" as const,
    failures: 20,
    firstFailedAt: "2034-01-01T00:00:00.000000+00:00",
    endedAt: "2034-01-01T01:00:00.000000+00:00",
  };
  try {
    await run(function*() {
      const hby = yield* createHabery({ name, headDirPath, skipConfig: true });
      yield* hby.close();
      const cdb = yield* createVerifierCueBaser({ name, headDirPath });
      const payload = { action: "iss" as const, actor: "issuer", data: { attributes: { name: "private" } } };
      cdb.dead.pin(["iss", "credential", "1"], { ...report, payload });
      cdb.failedEvidence.pin(["unproven"], evidence);
      yield* cdb.close();
    });
    console.log = (line: string) => void lines.push(line);
    await run(() => verifierRunCommand({ name, headDirPath, hook: "http://unused.test/", once: true }));
    const printed = JSON.parse(lines.at(-1)!);
    assertEquals(printed.failedWebhooks, [report]);
    assertEquals(printed.failedEvidence, [evidence]);
    assertEquals([printed.counts.dead, printed.counts.failedEvidence], [1, 1]);
  } finally {
    console.log = log;
    await Deno.remove(headDirPath, { recursive: true });
  }
});

Deno.test("verifier run gives the retry windows of its flags to the agent", async () => {
  const headDirPath = await Deno.makeTempDir({ prefix: "verifier-command-windows-" }), name = "verifier";
  const processOnce = VerifierAgent.prototype.processOnce, log = console.log;
  const windows: number[][] = [];
  try {
    await run(function*() {
      const hby = yield* createHabery({ name, headDirPath, skipConfig: true });
      yield* hby.close();
    });
    console.log = () => {};
    VerifierAgent.prototype.processOnce = function() {
      windows.push([this.webhookWindowMs, this.evidenceWindowMs]);
      return processOnce.call(this);
    };
    const flags = ["verifier", "run", "--name", name, "--head-dir", headDirPath, "--hook", "http://unused.test/"];
    await run(() => tufa([...flags, "--once"]));
    await run(() => tufa([...flags, "--once", "--webhook-window-ms", "5000", "--evidence-window-ms", "7000"]));
    assertEquals(windows, [[86_400_000, 3_600_000], [5_000, 7_000]]);
  } finally {
    console.log = log;
    VerifierAgent.prototype.processOnce = processOnce;
    await Deno.remove(headDirPath, { recursive: true });
  }
});
