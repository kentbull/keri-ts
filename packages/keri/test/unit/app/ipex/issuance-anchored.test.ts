/**
 * Grants with and without `ax`: a default Grant asks for no anchor, and one with a truthy `ax` is anchored by its issuer
 * and answered with an Admit that its holder anchors.
 */
import { run } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import type { Operation } from "npm:effection@^3.6.0";
import { approveGroupIssuanceExchange } from "../../../../src/app/ipex/group-issuance.ts";
import { IpexAdmitter } from "../../../../src/app/ipex/ipex-admitting.ts";
import {
  admitIssuance,
  approveIssuanceExchange,
  deliverIssuanceAdmit,
  type IssuanceOperations,
  issuanceStatus,
  proposeIssuance,
} from "../../../../src/app/ipex/issuance.ts";
import { complete, groupHolder } from "./dhke-fixtures.ts";
import { refuses, type Scenario, scenario } from "./issuance-fixtures.ts";

/** An issuer that proposed a Grant, with `ax` when `anchor` is true. */
function* proposed(s: Scenario, anchor?: boolean) {
  const issuerOps = s.owner(), holderOps = s.holderOwner(), reg = yield* s.registry(0);
  const [issuer, holder] = [s.issuer.habs[0], s.holder.habs[0]], sn = issuer.kever!.sn;
  const { grant } = yield* proposeIssuance(issuerOps, {
    credential: reg.credential(),
    options: { recipient: holder.pre!, message: "Issue", anchor },
  });
  yield* issuerOps.processOnce();
  const body = s.holder.hby.db.epse.get([grant])!;
  return { issuerOps, holderOps, grant, body, issuer, holder, grantEvents: issuer.kever!.sn - sn };
}

/** Whether an event of `pre` anchors `said` in the store of `s`'s issuer. */
function isAnchoredAtIssuer(s: Scenario, pre: string, said: string): boolean {
  const { db } = s.issuer.hby, head = db.getKever(pre)!.sn;
  const events = Array.from({ length: head + 1 }, (_, sn) => db.getEvtSerder(pre, db.kels.getLast(pre, sn)!)!);
  return events.some(({ seals }) => seals.some((seal) => (seal as { d?: string }).d === said));
}

/** The two owners and the Grant between them. */
interface Round {
  issuerOps: IssuanceOperations;
  holderOps: IssuanceOperations;
  grant: string;
}

/** Complete the exchange and deliver the holder's Admit. Returns its SAID. */
function* admitted(s: Scenario, { issuerOps, holderOps, grant }: Round): Operation<string> {
  approveIssuanceExchange(holderOps, grant);
  yield* complete(s, issuerOps, holderOps, grant);
  const answer = yield* admitIssuance(holderOps.deps, grant);
  yield* deliverIssuanceAdmit(holderOps.deps.delivery, answer);
  yield* issuerOps.processOnce();
  assertEquals(issuanceStatus(issuerOps, grant), { state: "done", role: "issuer", phase: "shared" });
  return answer.admit.said!;
}

Deno.test("a Grant has no field of ours by default, and its plain Admit counts as shared", async () => {
  await run(function*() {
    const s = yield* scenario(), round = yield* proposed(s), before = round.holder.kever!.sn;
    assertEquals(Object.keys(round.body.sad!.a as object).sort(), ["m", "o"]);
    assertEquals(round.grantEvents, 0);
    const admit = yield* admitted(s, round);
    assertEquals(round.holder.kever!.sn, before, "the holder anchored nothing");
    assertEquals(isAnchoredAtIssuer(s, round.holder.pre!, admit), false);
  });
});

Deno.test("a Grant with ax is anchored, and so is the Admit that counts as shared", async () => {
  await run(function*() {
    const s = yield* scenario(), round = yield* proposed(s, true), before = round.holder.kever!.sn;
    assertEquals((round.body.sad!.a as { ax: boolean[] }).ax, [true]);
    assertEquals(round.grantEvents, 1);
    assert(isAnchoredAtIssuer(s, round.issuer.pre!, round.grant));
    const admit = yield* admitted(s, round);
    assertEquals(round.holder.kever!.sn, before + 1);
    assert(isAnchoredAtIssuer(s, round.holder.pre!, admit));
  });
});

Deno.test("a holder that cannot anchor its Admit refuses a Grant with ax by name", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, grant, holder } = yield* proposed(s, true);
    approveIssuanceExchange(holderOps, grant);
    yield* complete(s, issuerOps, holderOps, grant);
    const { rgy, hby, runtime } = s.holder, admitter = new IpexAdmitter(hby, rgy.store, runtime.exc);
    yield* refuses(
      () => admitter.prepareAdmit(grant, holder.pre!, { consent: true }),
      "Anchored Admit requires its actual receipt owner",
    );
  });
});

Deno.test("a group holder refuses to consent to a Grant with ax", async () => {
  await run(function*() {
    const s = yield* scenario();
    yield* groupHolder(s);
    const { holderOps, grant } = yield* proposed(s, true);
    yield* refuses(
      function*() {
        approveGroupIssuanceExchange(holderOps, grant);
      },
      "which a group holder cannot make",
    );
  });
});
