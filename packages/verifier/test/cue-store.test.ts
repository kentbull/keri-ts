/** What the verifier's own store keeps for reports outlives the process and the work it came from. */
import { run } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { createVerifierCueBaser, type VerifierDeadLetter } from "../mod.ts";

Deno.test("failed webhooks survive a restart and the clearing of pending work, oldest first", async () => {
  const headDirPath = await Deno.makeTempDir({ prefix: "verifier-dead-letters-" });
  const failedAt = (deadLetteredAt: string, credential: string): VerifierDeadLetter => ({
    action: "iss",
    credential,
    grants: ["grant"],
    payload: { action: "iss", actor: "issuer", data: { credential } },
    failures: 11,
    firstFailedAt: "2034-01-01T00:00:00.000000+00:00",
    deadLetteredAt,
    lastFailure: { status: null, reason: "unreachable" },
  });
  const later = failedAt("2034-01-03T00:00:00.000000+00:00", "A"),
    earlier = failedAt("2034-01-02T00:00:00.000000+00:00", "B");
  try {
    await run(function*() {
      const cdb = yield* createVerifierCueBaser({ name: "reports", headDirPath });
      cdb.dead.pin(["iss", "A", "1"], later);
      cdb.dead.pin(["iss", "B", "1"], earlier);
      yield* cdb.close();
      const reopened = yield* createVerifierCueBaser({ name: "reports", headDirPath });
      reopened.clearEscrows();
      assertEquals(reopened.deadLetters().map((failed) => failed.asDict()), [{ ...earlier }, { ...later }]);
      assertEquals(reopened.getCounts().dead, 2);
      yield* reopened.close();
    });
  } finally {
    await Deno.remove(headDirPath, { recursive: true });
  }
});
