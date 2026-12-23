/**
 * A group holder admits a credential through `runtime.operations.groupIpex` alone (run in Docker): no CLI code is
 * in the path.
 *
 * A single-signature issuer issues a v2 DH credential to a 2-of-2 holder group. Both holder members consent to DH
 * (`approveGroupIssuanceExchange`); then one member proposes the Admit, the other lists and approves it, and the
 * runtime publishes, collects, accepts and lets the elected lead deliver the completed Admit to the issuer.
 */
import { createProtocolHandler } from "@keri-ts/hosting";
import { Wallet } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import { Diger, NumberPrimitive, parseBytes, Prefixer, type SerderKERI, Vrsn_2_0 } from "cesr-ts";
import { call, ensure, type Operation, run, sleep, spawn } from "effection";
import { assert, assertEquals, assertExists } from "jsr:@std/assert";
import { RegistryAuthor } from "../../../../src/acdc/authoring.ts";
import type { RegBaser } from "../../../../src/acdc/regbasing.ts";
import { Regery } from "../../../../src/acdc/registraring.ts";
import type { Hab, Habery } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import {
  approveGroupIpex,
  groupIpexProposals,
  groupIpexStatus,
  proposeGroupAdmit,
  waitForGroupIpex,
} from "../../../../src/app/ipex/group-ipex.ts";
import { approveGroupIssuanceExchange } from "../../../../src/app/ipex/group-issuance.ts";
import {
  beginIssuance,
  issuanceStatus,
  pendingGroupGrants,
  posterDelivery,
  proposeIssuance,
  waitForIssuance,
} from "../../../../src/app/ipex/issuance.ts";
import { exchangeAnswer, pendingApplies } from "../../../../src/app/ipex/pending-presentations.ts";
import {
  preparePresentation,
  type PresentationDeps,
  proposeGroupNegotiation,
  proposeGroupPresentation,
} from "../../../../src/app/ipex/presenting.ts";
import { dispatchEnvelope, envelopeFromFrame } from "../../../../src/app/protocol/parsering.ts";
import { type AgentRuntime, createAgentRuntime, runAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { FetchHttpClient } from "../../../../src/app/transport/http-client.ts";
import { Receiptor } from "../../../../src/app/witness/receipting.ts";
import { TransIdxSigGroup } from "../../../../src/core/dispatch.ts";
import { interact, reply } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { openLmdbRegistry } from "../../../../src/db/lmdb-stores.ts";
import { approvePending } from "../multisig/approve-pending.ts";
import { approveRounds } from "./approve-rounds.ts";

const KRAM = { enabled: true, caches: { "~": [1000, 5000, 60000, 300000, 5000, 60000, 300000] } } as const;
const BUDGET_MS = 60_000;

interface Side {
  name: string;
  hby: Habery;
  baser: RegBaser;
  member: Hab;
  hab: Hab;
  runtime: AgentRuntime;
  handler: ReturnType<typeof createProtocolHandler>;
}

function* until(cond: () => boolean, what: string, ms = BUDGET_MS): Operation<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    yield* sleep(20);
  }
}

Deno.test("a group holder admits through the library: propose, list, approve, accept, deliver", async () => {
  await run(function*() {
    const sides: Side[] = [];
    for (const name of ["issuer", "holder-1", "holder-2"]) {
      const hby = yield* createHabery({
        name: `${name}-${crypto.randomUUID()}`,
        bran: `${name}GroupAdmitPasscodeABCDE`,
        temp: true,
        skipConfig: true,
        skipSignator: true,
      });
      const baser = yield* openLmdbRegistry({ name: `${name}-${crypto.randomUUID()}`, temp: true });
      const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, {
        acdc: new Regery(hby, baser),
        kram: KRAM,
      });
      const member = hby.makeHab(name);
      sides.push({ name, hby, baser, member, hab: member, runtime } as Side);
    }
    yield* ensure(function*() {
      for (const side of sides) {
        yield* side.runtime.close();
        yield* side.hby.close(true);
        yield* side.baser.close(true);
      }
    });
    const [issuer, h1, h2] = sides, holders = [h1, h2];
    for (const source of sides) {
      for (const target of sides) {
        if (source === target) continue;
        for (const wire of source.hby.db.clonePreIter(source.member.pre!, 0)) {
          yield* dispatchEnvelope(envelopeFromFrame(parseBytes(wire)[0]), target.hby.rvy, target.hby.kevery);
        }
      }
    }
    const signing = holders.map((side) => side.member.pre!);
    const creations = holders.map((side) =>
      side.hby.makeGroupHab("group", side.member, signing, signing, undefined, { isith: "2", nsith: "2" })
    );
    const inception = parseBytes(messagize(creations[0].serder, {
      sigers: [...creations[0].sigers, ...creations[1].sigers],
      gvrsn: Vrsn_2_0,
    }))[0];
    for (const side of sides) {
      yield* dispatchEnvelope(envelopeFromFrame(inception, true), side.hby.rvy, side.hby.kevery);
    }
    h1.hab = creations[0].hab;
    h2.hab = creations[1].hab;
    const intakeAll = function*(wire: Uint8Array, local = false) {
      for (const side of sides) yield* side.runtime.reactor.processBytes(wire, { local });
    };
    const groupProof = (body: SerderKERI) =>
      new TransIdxSigGroup(
        new Prefixer({ qb64: h1.hab.pre! }),
        NumberPrimitive.fromNum(0n),
        new Diger({ qb64: h1.hab.kever!.lastEst.d }),
        holders.flatMap((side) => side.hab.sign(body.raw, true)),
      );
    // The holder group's presentation registry, its inception sealed by the group; every party accepts it.
    const presentation = h1.runtime.acdc!.makeRegistry("presented", h1.hab.pre!);
    const presentationRip = presentation.store.event(presentation.regk!)!;
    const state = h1.hab.kever!;
    const coordinator = interact(
      h1.hab.pre!,
      state.said,
      state.sn + 1,
      [{ i: presentationRip.said!, s: presentationRip.sad!.n, d: presentationRip.said! }],
      { version: Vrsn_2_0 },
    );
    yield* intakeAll(
      messagize(coordinator, {
        sigers: holders.flatMap((side) => side.hab.sign(coordinator.raw, true)),
        gvrsn: Vrsn_2_0,
      }),
      true,
    );

    for (const side of sides) {
      side.handler = createProtocolHandler(side.runtime, {
        hostedPrefixes: [side.member.pre!, side.hab.pre!],
        serviceHab: side.member,
      });
      const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (request) => side.handler(request));
      yield* ensure(() =>
        call(async () => {
          await server.shutdown();
          await side.handler.close?.();
        })
      );
      yield* intakeAll(side.member.makeLocScheme(`http://127.0.0.1:${server.addr.port}/`, side.member.pre!, "http"));
      yield* intakeAll(side.member.makeEndRole(side.member.pre!, Roles.controller, true));
      if (side !== issuer) {
        const controller = reply("/end/role/add", {
          cid: side.hab.pre,
          role: Roles.controller,
          eid: side.member.pre,
        }, { pre: side.hab.pre!, pvrsn: Vrsn_2_0 });
        yield* intakeAll(messagize(controller, { tsgs: [groupProof(controller)], gvrsn: Vrsn_2_0 }));
      }
    }
    // No owner is made here: the runtime composes the group's DH owner when its first message arrives.

    // The issuer's registry and credential for the holder group.
    const stub = { hby: issuer.hby, *receipt(): Operation<void> {} } as unknown as Receiptor;
    const author = new RegistryAuthor(issuer.runtime.acdc!, stub);
    yield* author.incept("issued", issuer.hab.pre!);
    const registry = author.registry("issued", issuer.hab.pre!);
    yield* intakeAll(presentationRip.raw);
    const credential = author.create(registry, {
      issuee: h1.hab.pre!,
      attribute: { name: "Ada", rd: presentation.regk! },
    });

    const host = (side: Side) => spawn(() => runAgentRuntime(side.runtime, { hab: side.member, pollMailbox: false }));
    const hosts = [yield* host(issuer), yield* host(h1), yield* host(h2)];
    const issuance = issuer.runtime.operations!.issuance;
    const { grant } = yield* proposeIssuance(issuance, {
      credential,
      options: { recipient: h1.hab.pre!, message: "Issue" },
    });

    // Both holder members consent to DH once the full Grant has arrived.
    for (const side of holders) {
      yield* until(() => !!side.runtime.exc.retainedInput(grant, { pending: true }), `${side.name} to hold the Grant`);
      const waiting = pendingGroupGrants(side.runtime.operations!.issuance);
      assertEquals(waiting.map((item) => [item.grant, item.holder, item.issuer]), [[
        grant,
        side.hab.pre,
        issuer.hab.pre,
      ]]);
      const begun = approveGroupIssuanceExchange(side.runtime.operations!.issuance, grant);
      yield* spawn(() => approveRounds(side.runtime.operations!.issuance));
      assertEquals(
        side.runtime.operations!.issuance.liveOf(grant)!.xid,
        begun.xid,
        "the derived transaction id is the one DH approved",
      );
    }
    assertEquals(
      (yield* waitForIssuance(issuer.runtime.results, issuance, grant, { timeoutMs: BUDGET_MS })).status.state,
      "done",
    );
    for (const side of holders) {
      const waiting = yield* waitForIssuance(side.runtime.results, side.runtime.operations!.issuance, grant, {
        timeoutMs: BUDGET_MS,
        want: "admit",
      });
      assertEquals([waiting.status.state, (waiting.status as { needs?: string }).needs], ["active", "admit"]);
      assert(side.runtime.exc.complete(grant), `${side.name} holds the accepted Grant`);
      assertEquals(issuanceStatus(side.runtime.operations!.issuance, grant).state, "active");
    }

    // --- the Admit: one member proposes (its consent), the other lists and approves (its consent) ---
    const ops1 = h1.runtime.operations!.groupIpex, ops2 = h2.runtime.operations!.groupIpex;
    const proposed = yield* proposeGroupAdmit(ops1, { hab: h1.hab, grant, message: "Group admit" });
    const admit = proposed.said;
    assertEquals(groupIpexStatus(ops1, admit), { state: "active", phase: "publishing" });
    yield* until(
      () => groupIpexProposals(ops2, h2.hab).some((proposal) => proposal.said === admit),
      "the second member to hold the Admit proposal",
    );
    const listed = groupIpexProposals(ops2, h2.hab);
    assertEquals(
      listed.map((p) => [p.said, p.route, p.group, p.proposer, p.approved, p.complete, p.prior]),
      [[admit, "/ipex/admit", h2.hab.pre, h1.member.pre, false, false, grant]],
    );
    assertEquals(groupIpexStatus(ops2, admit), { state: "active", phase: "awaitingConsent", needs: "approve" });
    assert(!h2.runtime.exc.complete(admit), "the Admit needs the second member's consent");
    yield* approveGroupIpex(ops2, admit);

    // The runtime completes: both members accept, the lead delivers it to the issuer.
    for (const [{ runtime }, ops] of [[h1, ops1], [h2, ops2]] as const) {
      assertEquals((yield* waitForGroupIpex(runtime.results, ops, admit, { timeoutMs: BUDGET_MS })).status, {
        state: "done",
        phase: "accepted",
      }, "the Admit reaches done");
    }
    for (const side of holders) assert(side.runtime.exc.complete(admit), `${side.name} accepted the Admit`);
    yield* until(() => issuer.runtime.exc.complete(admit), "the issuer to accept the completed Admit");
    assertExists(issuer.hby.db.erpy.get([grant]));
    assertEquals(
      holders.filter((side) => side.runtime.operations!.groupIpex.outcomes.get(admit)?.sent.length).length,
      1,
      "exactly the elected lead delivered the completed Admit",
    );

    // --- the group presents the accepted Grant: one member proposes, the other approves, the lead delivers ---
    // The presenter's inventory is the embedder's: it records the admission, and the runtime selects from it.
    const walletDb = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
    yield* ensure(() => walletDb.close(true));
    const wallet = new Wallet({ hby: h1.hby, registry: h1.runtime.acdc!.store, exc: h1.runtime.exc, db: walletDb });
    yield* call(() => wallet.recordAdmission(grant, admit, { consent: true }));
    const presenting = (side: Side): PresentationDeps => ({
      hby: side.hby,
      rgy: side.runtime.acdc!,
      exc: side.runtime.exc,
      receiptor: new Receiptor(side.hby, side.runtime.protocol, side.runtime.http, side.runtime.clock),
      reactor: side.runtime.reactor,
      protocol: side.runtime.protocol,
      delivery: posterDelivery(side.runtime.postman),
      clock: side.runtime.clock,
      views: wallet,
    });
    // --- the issuer applies for the credential, then the group answers with a Grant that carries the proof ---
    // The Apply names the schema; the Grant answers it with an empty ditto plan, so the two plans match by
    // construction. A caller only names the Apply in `priorSaid`. (The credential declares a presentation registry,
    // so any Grant of it by its Issuee needs the presented-state proof.)
    const asking = presenting(issuer);
    const applyFor = function*(plan: unknown[]) {
      const prepared = yield* preparePresentation(asking, {
        verb: "apply",
        hab: issuer.hab,
        options: { recipient: h1.hab.pre!, message: "Apply", plan: plan as never },
      });
      for (const side of holders) yield* side.runtime.reactor.processBytes(prepared.wire);
      for (const side of holders) {
        yield* until(() => side.runtime.exc.complete(prepared.exn.said!), `${side.name} to accept the Apply`);
      }
      return prepared.exn.said!;
    };
    const answered = yield* applyFor([[(credential.schema as { $id: string }).$id, "/", []]]);
    const waitingApplies = (side: Side) =>
      pendingApplies({ hby: side.hby, exc: side.runtime.exc, clock: side.runtime.clock }, { hab: side.hab });
    assertEquals(
      waitingApplies(h1).map((item) => [item.apply, item.applicant, item.holder]),
      [[answered, issuer.hab.pre, h1.hab.pre]],
      "the unanswered Apply is listed for the group",
    );
    assertEquals(waitingApplies(issuer), [], "an Apply is pending only for the identifier it is addressed to");
    // --- the group presents: the registry update is proposed, approved and accepted, then the Grant is approved ---
    const withProof = yield* proposeGroupPresentation(presenting(h1), ops1, {
      hab: h1.hab,
      selection: { fromGrant: grant, presenterAuthorized: true },
      options: {
        recipient: issuer.hab.pre!,
        message: "Group presentation with proof",
        priorSaid: answered,
        presentationRegistry: "presented",
      },
    });
    assertEquals(groupIpexStatus(ops1, withProof.said), { state: "active", phase: "awaitingRegistryUpdate" });
    let update: SerderKERI | undefined;
    yield* until(() => {
      update = [...h2.hby.db.exns.getTopItemIter()].map(([, body]) => body).find((body) =>
        body.route === "/multisig/bup"
      );
      return !!update;
    }, "the presentation update proposal to reach the second member");
    assert(!groupIpexProposals(ops2, h2.hab).some((proposal) => proposal.said === withProof.said));
    assertExists(yield* approvePending(h2.hby, h2.runtime, { said: update!.said!, registryName: "presented" }));
    yield* until(
      () => groupIpexProposals(ops2, h2.hab).some((proposal) => proposal.said === withProof.said),
      "the second member to hold the Grant that carries the proof",
    );
    yield* approveGroupIpex(ops2, withProof.said);
    for (const [{ runtime }, ops] of [[h1, ops1], [h2, ops2]] as const) {
      assertEquals((yield* waitForGroupIpex(runtime.results, ops, withProof.said, { timeoutMs: BUDGET_MS })).status, {
        state: "done",
        phase: "accepted",
      }, "the presentation with proof reaches done");
    }
    yield* until(() => issuer.runtime.exc.complete(withProof.said), "the issuer to accept the Grant with its proof");
    for (const side of [issuer, h1, h2]) {
      assertEquals(side.hby.db.erpy.get([answered])?.qb64, withProof.said, `${side.name} pins the Apply's answer`);
    }
    assertEquals(waitingApplies(h1), [], "an answered Apply is no longer pending");
    const listing = pendingApplies(
      { hby: h1.hby, exc: h1.runtime.exc, clock: h1.runtime.clock },
      { hab: h1.hab, includeAnswered: true },
    );
    assertEquals(listing.map((item) => [item.apply, item.state, item.answer]), [[
      answered,
      "answered",
      withProof.said,
    ]]);
    assertEquals(
      exchangeAnswer({ hby: h1.hby, exc: h1.runtime.exc }, answered)?.route,
      "/ipex/grant",
      "the Apply's answer is read back from the stores",
    );

    // --- the group asks and spurns through the first-class call ---
    const asked = yield* proposeGroupNegotiation(presenting(h1), ops1, {
      verb: "apply",
      hab: h1.hab,
      options: { recipient: issuer.hab.pre!, message: "Group Apply", plan: [] },
    });
    yield* until(
      () => groupIpexProposals(ops2, h2.hab).some((proposal) => proposal.said === asked.said),
      "the second member to hold the group Apply",
    );
    yield* approveGroupIpex(ops2, asked.said);
    yield* until(() => issuer.runtime.exc.complete(asked.said), "the issuer to accept the group Apply");

    const second = yield* applyFor([]);
    const spurned = yield* proposeGroupNegotiation(presenting(h1), ops1, {
      verb: "spurn",
      hab: h1.hab,
      priorSaid: second,
      message: "No",
    });
    yield* until(
      () => groupIpexProposals(ops2, h2.hab).some((proposal) => proposal.said === spurned.said),
      "the second member to hold the Spurn",
    );
    yield* approveGroupIpex(ops2, spurned.said);
    yield* until(() => issuer.runtime.exc.complete(spurned.said), "the issuer to accept the group Spurn");
    assertEquals(issuer.hby.db.erpy.get([second])?.qb64, spurned.said);

    // The group offers the credential it holds: the message is an Offer, not a Grant.
    const offered = yield* proposeGroupNegotiation(presenting(h1), ops1, {
      verb: "offer",
      hab: h1.hab,
      selection: { fromGrant: grant, presenterAuthorized: true },
      options: { recipient: issuer.hab.pre!, message: "Group Offer", plan: [] },
    });
    yield* until(
      () => groupIpexProposals(ops2, h2.hab).some((proposal) => proposal.said === offered.said),
      "the second member to hold the Offer",
    );
    yield* approveGroupIpex(ops2, offered.said);
    yield* until(() => issuer.runtime.exc.complete(offered.said), "the issuer to accept the group Offer");
    assertEquals(issuer.hby.db.exns.get([offered.said])?.route, "/ipex/offer");
    for (const task of hosts) yield* task.halt();
  });
});
