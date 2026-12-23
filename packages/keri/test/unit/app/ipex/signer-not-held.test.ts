/**
 * A peer's DH or Unblind query that arrives while the addressed identifier's signer is not held: the store keeps it,
 * the runtime stays up, and the answer goes out once the signer is held.
 */
import { run } from "effection";
import { assertEquals } from "jsr:@std/assert";
import {
  approveIssuanceExchange,
  issuanceStatus,
  proposeIssuance,
} from "../../../../src/app/ipex/issuance.ts";
import { requestUnblind, unblindingStatus } from "../../../../src/app/ipex/unblinding-workflow.ts";
import { settleMailboxPollBatch } from "../../../../src/app/runtime/agent-runtime.ts";
import { withholdSigners } from "../../../support/packet-runtime.ts";
import { scenario } from "./issuance-fixtures.ts";
import { drive, presentation, STATES } from "./unblinding-fixtures.ts";

Deno.test("an Unblind query that arrives with no signer held is kept, and answered after hold", async () => {
  await run(function*() {
    const f = yield* presentation(), grant = f.grant.said!;
    const requester = f.mk(f.observer), responder = f.mk(f.presenter);
    const hold = withholdSigners(f.sender);
    requestUnblind(requester, grant, { states: STATES });
    yield* requester.processOnce();
    yield* responder.processOnce();
    assertEquals(unblindingStatus(responder, grant, { role: "responder" }).state, "active", "the reply is owed");
    hold();
    yield* drive(requester, responder, grant);
    assertEquals(unblindingStatus(responder, grant, { role: "responder" }).state, "done");
    assertEquals(unblindingStatus(requester, grant).state, "done");
  });
});

Deno.test("a DH query that arrives with no signer held is kept, and answered after hold", async () => {
  await run(function*() {
    const s = yield* scenario(), issuerOps = s.owner(), holderOps = s.holderOwner(), reg = yield* s.registry(0);
    const [holder] = s.holder.habs;
    const { grant } = yield* proposeIssuance(issuerOps, {
      credential: reg.credential(),
      options: { recipient: holder.pre, message: "Issue" },
    });
    // The Grant arrives and the holder consents before the query does.
    s.fail.on = true;
    yield* issuerOps.processOnce();
    const [granted] = s.log.splice(0);
    s.fail.on = false;
    yield* settleMailboxPollBatch(s.holder.runtime, { pre: holder.pre, eid: holder.pre, messages: [granted.msg] });
    approveIssuanceExchange(holderOps, grant);
    const hold = withholdSigners(holder);
    yield* issuerOps.processOnce();
    s.clock.skew += 2_000;
    yield* issuerOps.processOnce();
    yield* holderOps.processOnce();
    assertEquals(issuanceStatus(holderOps, grant).state, "active", "the exchange waits for the signer");
    hold();
    for (let pass = 0; pass < 20 && issuanceStatus(issuerOps, grant).state === "active"; pass++) {
      yield* holderOps.processOnce();
      yield* issuerOps.processOnce();
    }
    assertEquals(issuanceStatus(issuerOps, grant), { state: "done", role: "issuer", phase: "issued" });
  });
});
