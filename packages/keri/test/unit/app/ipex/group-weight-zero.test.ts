/**
 * A group member whose signing weight is 0 is still a member (run in Docker).
 *
 * The holder group has two signing members under the weighted threshold `["1", "0"]`: the edge member's signature
 * alone satisfies it, and the custodian member's never counts. The custodian also holds the group's sole next-key
 * commitment. A single-signature issuer grants a v2 DH credential to the group and the edge member admits it alone.
 * Weight decides threshold satisfaction only; delivery and membership treat the custodian like any other member: the
 * issuer delivers the Grant to it, the edge member sends it the group's exchange messages, and it ends holding the
 * credential, its TEL state and the registry root, so a wiped co-member could replay from it. Having contributed
 * nothing to the key exchange, it accepts the Grant when its runtime follows the lead's final proof on its own, signing
 * nothing and with no call from the host. It takes any group IPEX message the edge member's signature completes, the
 * group's Admit among them, without approving it; a message its own weight-0 signature proposes waits for the edge
 * member's consent.
 *
 * The second test uses the deployed shape: the edge member is a non-transferable, inception-only identifier whose
 * signer the host holds (`makeSignedHab`), so its wrappers carry non-indexed signatures, and the group later rotates
 * to another such edge member with the custodian supplying the rotation key.
 *
 * The fixture lives in `weight-zero-group.ts`. The import tests feed the exported disclosure stream to a fresh store with KRAM on whose clock runs an hour ahead,
 * so every exchange in it is far past its KRAM window: the finite import accepts it as retained history, ordinary
 * intake refuses it.
 */
import { createProtocolHandler } from "@keri-ts/hosting";
import { type CesrFrame, collectPayload, concatBytes, framePayload, parseBytes, type Siger, Vrsn_2_0 } from "cesr-ts";
import { call, ensure, type Operation, run, sleep } from "effection";
import { assert, assertEquals, assertExists, assertFalse, assertThrows } from "jsr:@std/assert";
import { Regery } from "../../../../src/acdc/registraring.ts";
import {
  type CredentialImportResult,
  importCredentialStream,
} from "../../../../src/app/credentials/credential-importing.ts";
import type { Hab, Habery } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import {
  type ApplyThread,
  type DisclosureRole,
  listApplyThreads,
  listGroupDisclosures,
} from "../../../../src/app/ipex/disclosure-replaying.ts";
import {
  approveGroupIpex,
  groupIpexProposals,
  groupIpexStatus,
  waitForGroupIpex,
} from "../../../../src/app/ipex/group-ipex.ts";
import { groupIssuanceProof, takeGroupIssuanceProof } from "../../../../src/app/ipex/group-issuance.ts";
import { IssuanceOperations, issuanceStatus } from "../../../../src/app/ipex/issuance.ts";
import { proposeGroupNegotiation } from "../../../../src/app/ipex/presenting.ts";
import { groupSigningMembers } from "../../../../src/app/multisig/group-members.ts";
import { proposeGroupRotation } from "../../../../src/app/multisig/proposing.ts";
import { replaceGroupMember } from "../../../../src/app/multisig/replace-member.ts";
import { dispatchEnvelope, envelopeFromFrame } from "../../../../src/app/protocol/parsering.ts";
import { type AgentRuntime, createAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { type RuntimeClock, systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { MemoryChangeSink } from "../../../../src/app/runtime/workflow-contract.ts";
import { FetchHttpClient } from "../../../../src/app/transport/http-client.ts";
import { KramRefusedError, ValidationError } from "../../../../src/core/errors.ts";
import { isKramLateReason } from "../../../../src/core/mailbox/kram-time.ts";
import { PacketBatch, type WorkPacket } from "../../../../src/core/packets.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { dgKey } from "../../../../src/db/core/keys.ts";
import { openLmdbRegistry } from "../../../../src/db/lmdb-stores.ts";
import { counted } from "../../../support/packet-runtime.ts";
import { refuses, saidsOf } from "./issuance-fixtures.ts";
import {
  assertCustodianHolds,
  BUDGET_MS,
  custodianAccepts,
  exported,
  exportedApplyThread,
  type Granted,
  grantToGroup,
  heldEdge,
  issuerApplies,
  issuerRevokes,
  KRAM,
  type Presented,
  presentToIssuer,
  receives,
  shape,
  shareKel,
  type Side,
  until,
  type WeightZeroGroup,
  weightZeroGroup,
  wrappersFrom,
} from "./weight-zero-group.ts";

Deno.test("a weight-0 member holds the group's credential without an explicit follow", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { admit } = yield* grantToGroup(g);
    yield* custodianAccepts(g, admit);
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("a member that is expected to contribute is not followed automatically", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { edge, custodian } = g;
    yield* grantToGroup(g, {
      *beforeConsent(grant) {
        // Every owner looks at the pending Grant when it is stored. No member holds a proof or
        // a root copy yet, so neither is followed: each still reads that its consent is wanted.
        yield* sleep(500);
        for (const side of [edge, custodian]) {
          const ops = side.runtime.operations!.issuance;
          assertEquals(ops.liveOf(grant), undefined, `${side.name} has no operation it did not consent to`);
          assertEquals(shape(issuanceStatus(ops, grant)), ["active", "awaitingExchangeConsent", "exchange"], side.name);
        }
      },
    });
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("an automatic follow resumes after a reload", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { custodian } = g;
    yield* grantToGroup(g, {
      // The weight-0 member's host stops before the group completes, so its owner follows nothing; its endpoint
      // still stores what the edge member sends.
      *beforeConsent() {
        yield* g.hosts[2].halt();
      },
      *follow(grant) {
        assertFalse(custodian.runtime.exc.complete(grant), "no owner of the stopped host followed the proof");
        // A reload keeps only the stores: an owner with an empty table over the same stores reads the pending Grant
        // as followed, and its first pass begins the follow from the stored proof and accepts the Grant.
        const reloaded = new IssuanceOperations(custodian.runtime.operations!.issuance.deps);
        assertEquals(shape(issuanceStatus(reloaded, grant)), ["active", "proving", undefined]);
        const end = Date.now() + BUDGET_MS;
        while (!custodian.runtime.exc.complete(grant)) {
          if (Date.now() > end) throw new Error("timed out waiting for the reloaded owner to follow the proof");
          yield* reloaded.processOnce();
          yield* sleep(20);
        }
        assertEquals(reloaded.liveOf(grant), undefined, "the follow finished");
        assertEquals(shape(issuanceStatus(reloaded, grant)), ["active", "awaitingAdmitConsent", "admit"]);
      },
    });
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("a pending group Grant is looked at again only for what it waits for, and at start past the index", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { custodian, edge, issuer, group } = g, { db } = custodian.hby;
    yield* grantToGroup(g, {
      *beforeConsent() {
        yield* g.hosts[2].halt();
      },
      *follow(grant) {
        // The process ended after storing the proof and before indexing it.
        const [proof] = db.meids.get([grant]);
        assertExists(proof, "the custodian indexed the proof");
        db.meids.rem([grant]);
        // The root copy it got would do as well as the proof.
        custodian.runtime.ipex!.dhke(custodian.hab).follow = function*() {
          return false;
        };
        const reloaded = new IssuanceOperations(custodian.runtime.operations!.issuance.deps);
        const considered = counted(reloaded, "consider");
        /** How many times a pass over one packet looks at the Grant. */
        function* looksOn(packet: WorkPacket): Operation<number> {
          const before = considered();
          yield* reloaded.processOnce(new PacketBatch([packet]));
          return considered() - before;
        }
        assertEquals(yield* looksOn({ kind: "escrowed", family: "epse", id: grant }), 1);
        const unrelated: WorkPacket[] = [
          { kind: "kel", pre: "EStranger", said: "" },
          { kind: "registry", regk: "EStranger" },
          { kind: "exn", said: "EStranger" },
        ];
        for (const packet of unrelated) assertEquals(yield* looksOn(packet), 0, `an unrelated ${packet.kind}`);
        const related: WorkPacket[] = [
          { kind: "kel", pre: group, said: "" },
          { kind: "kel", pre: edge.member.pre!, said: "" },
          { kind: "receipt", pre: issuer.hab.pre!, said: "" },
          { kind: "exn", said: proof.qb64 },
        ];
        for (const packet of related) assertEquals(yield* looksOn(packet), 1, `a related ${packet.kind}`);
        assertFalse(custodian.runtime.exc.complete(grant), "the index does not name the proof");
        yield* reloaded.processOnce(new PacketBatch([{ kind: "started" }]));
        assert(custodian.runtime.exc.complete(grant), "the owner that starts follows the unindexed proof");
      },
    });
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("a proof handed over as a file after the member accepted the Grant changes nothing", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { custodian, edge } = g;
    const { grant } = yield* grantToGroup(g);
    const ops = custodian.runtime.operations!.issuance, before = issuanceStatus(ops, grant);
    yield* takeGroupIssuanceProof(ops, yield* groupIssuanceProof(edge.runtime.operations!.issuance, grant));
    yield* ops.processOnce();
    assertEquals(ops.liveOf(grant), undefined, "it begins nothing");
    assertEquals(issuanceStatus(ops, grant), before);
    for (const task of g.hosts) yield* task.halt();
  });
});

/** The group Apply `side` proposes to the issuer: its member's consent, and nothing else. */
function* proposeApply(g: WeightZeroGroup, side: Side): Operation<string> {
  const ops = side.runtime.operations!;
  const { said } = yield* proposeGroupNegotiation(ops.presentation.deps, ops.groupIpex, {
    verb: "apply",
    hab: side.hab,
    options: { recipient: g.issuer.hab.pre!, message: `Apply from ${side.name}`, plan: [] },
  });
  return said;
}

Deno.test("a group member that did not sign accepts a completed group message", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { issuer, edge, custodian } = g;
    const said = yield* proposeApply(g, edge);
    const edgeOps = edge.runtime.operations!.groupIpex, custodianOps = custodian.runtime.operations!.groupIpex;
    assertEquals((yield* waitForGroupIpex(edge.runtime.results, edgeOps, said, { timeoutMs: BUDGET_MS })).status, {
      state: "done",
      phase: "accepted",
    }, "the edge member's signature alone completes the Apply");
    // The custodian holds only the edge member's wrapper, whose child already carries the group's threshold, and takes
    // it on its own: it adds no signature and begins no operation.
    yield* until(() => custodian.runtime.exc.complete(said), "the weight-0 member to accept the group's Apply");
    assertEquals(groupIpexStatus(custodianOps, said), { state: "done", phase: "accepted" });
    assertEquals(
      groupIpexProposals(custodianOps, custodian.hab).map((p) => [p.said, p.proposer, p.approved, p.complete]),
      [[said, edge.member.pre, false, true]],
    );
    assertEquals(custodianOps.live.size, 0, "the weight-0 member began no operation");
    assertEquals(wrappersFrom(edge, custodian.member.pre!), [], "the weight-0 member sent the group nothing");
    yield* until(() => issuer.runtime.exc.complete(said), "the issuer to accept the group's Apply");
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("a member does not accept a group message below threshold", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { issuer, edge, custodian } = g;
    // The weight-0 member proposes: its signature is valid but carries no weight.
    const said = yield* proposeApply(g, custodian);
    const edgeOps = edge.runtime.operations!.groupIpex, custodianOps = custodian.runtime.operations!.groupIpex;
    yield* until(() => edge.hby.db.meids.get([said]).length > 0, "the edge member to index the weight-0 proposal");
    yield* sleep(500);
    assertFalse(edge.runtime.exc.complete(said), "a proposal below the threshold is not accepted");
    assertEquals(groupIpexStatus(edgeOps, said), { state: "active", phase: "awaitingConsent", needs: "approve" });
    assertFalse(custodian.runtime.exc.complete(said), "the proposer's own weight-0 signature does not complete it");
    assertEquals(groupIpexStatus(custodianOps, said), { state: "active", phase: "awaitingMembers" });
    assertFalse(issuer.runtime.exc.complete(said));
    // The edge member's consent adds the weight; then every member holds it and the lead delivers it.
    yield* approveGroupIpex(edgeOps, said);
    for (const [{ runtime }, ops] of [[edge, edgeOps], [custodian, custodianOps]] as const) {
      assertEquals((yield* waitForGroupIpex(runtime.results, ops, said, { timeoutMs: BUDGET_MS })).status, {
        state: "done",
        phase: "accepted",
      });
    }
    yield* until(() => issuer.runtime.exc.complete(said), "the issuer to accept the group's Apply");
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("lists a group's held and issued disclosures", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { issuer, edge, custodian, group } = g;
    const granted = yield* grantToGroup(g);
    const row = (role: DisclosureRole) => ({
      grant: granted.grant,
      admit: granted.admit,
      credential: granted.credential.said!,
      registry: granted.regk,
      role,
    });
    yield* custodianAccepts(g, granted.admit);
    for (const side of [custodian, edge]) {
      assertEquals(listGroupDisclosures(side.hby, side.runtime.exc, group), [row("holder")], side.name);
    }
    // The issuer's store lists the same disclosure as issued by it, and nothing for the group.
    assertEquals(listGroupDisclosures(issuer.hby, issuer.runtime.exc, issuer.hab.pre!), [row("issuer")]);
    assertEquals(listGroupDisclosures(issuer.hby, issuer.runtime.exc, group), [row("holder")]);
    assertEquals(listGroupDisclosures(custodian.hby, custodian.runtime.exc, custodian.member.pre!), []);
    // The registry the group's credential names, read from the store's accepted heads, by issuer.
    const store = custodian.runtime.acdc!.store;
    assertEquals(store.registries(issuer.hab.pre!), [granted.regk]);
    assertEquals(store.registries(group), []);
    assert(store.registries().includes(granted.regk));
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("exported stream carries KELs, registry TEL, Grant and Admit in order", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { issuer, edge, group } = g;
    const { grant, admit, credential, regk } = yield* grantToGroup(g);
    const stream = yield* exported(edge, edge.hab, grant);
    const frames = parseBytes(stream);
    const kel = (pre: string) => [...edge.hby.db.fels.getAllItemIter(pre)].map(([, , said]) => said);
    const tel = [...edge.runtime.acdc!.store.baser.tels.getAllItemIter(regk)].map(([, , said]) => said.qb64);
    assertEquals(
      frames.map((frame) => frame.body.said),
      [...kel(group), ...kel(issuer.hab.pre!), ...tel, grant, admit],
      "the group's and the issuer's KELs, the registry TEL, then the Grant, then its Admit",
    );
    assertEquals(tel.length, 2, "the registry inception and its issuance update");
    assert(
      frames.at(-2)!.nests!.some((nest) => nest.body.said === credential.said),
      "the credential travels inside its Grant",
    );
    yield* receives(g, { grant, admit, credential, regk }, stream);
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("a weight-0 member exports the same stream", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { edge, custodian } = g;
    const granted = yield* grantToGroup(g), { grant, admit } = granted;
    yield* custodianAccepts(g, admit);
    // Exporting reads stored evidence only: the weight-0 member's group habitat is never asked to sign.
    const refuse = () => {
      throw new Error("export must not sign");
    };
    const unsigned = Object.assign(Object.create(custodian.hab), { sign: refuse, endorse: refuse }) as Hab;
    const stream = yield* exported(custodian, unsigned, grant);
    // The same events and exchanges in the same order. Attachments are each store's own retained proofs, so the
    // bytes can differ: the custodian also keeps its own signature on the group's inception, for example.
    const saids = (wire: Uint8Array) => parseBytes(wire).map((frame) => frame.body.said);
    assertEquals(saids(stream), saids(yield* exported(edge, edge.hab, grant)));
    yield* receives(g, granted, stream);
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("a weight-0 custodian holds the group's credential when the edge member is non-transferable", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(true);
    const { sides, edge, custodian, group } = g;
    const granted = yield* grantToGroup(g);

    // --- the group rotates to another non-transferable edge member; the custodian supplies the rotation key ---
    // The edge device's store adopts the new member and holds its signer; every party learns its inception.
    const next = heldEdge();
    const nextEdge = edge.hby.makeSignedHab("edge-2", undefined, { serder: next.serder, sigers: next.sigers });
    edge.hby.mgr.hold([next.signer]);
    yield* shareKel(edge.hby, nextEdge.pre!, sides);
    // The new edge member is served at the edge device's endpoint.
    const previousHandler = edge.handler;
    edge.handler = createProtocolHandler(edge.runtime, {
      hostedPrefixes: [edge.member.pre!, nextEdge.pre!, group],
      serviceHab: edge.member,
    });
    yield* call(async () => await previousHandler.close?.());
    for (
      const wire of [
        nextEdge.makeLocScheme(edge.url, nextEdge.pre!, "http"),
        nextEdge.makeEndRole(nextEdge.pre!, Roles.controller, true),
      ]
    ) {
      for (const side of sides) yield* side.runtime.reactor.processBytes(wire);
    }
    // The custodian's committed next key becomes current, and every party learns the custodian's rotation.
    custodian.member.rotate();
    yield* shareKel(custodian.hby, custodian.member.pre!, sides, 1);
    // The custodian proposes the rotation: its own contribution signs its new key at index 1 against the group's
    // only prior next digest, which alone satisfies the prior next threshold but not the current one.
    const smids = [nextEdge.pre!, custodian.member.pre!], rmids = [custodian.member.pre!];
    const proposed = yield* proposeGroupRotation(custodian.runtime, custodian.hab, {
      smids,
      rmids,
      isith: ["1", "0"],
      nsith: "1",
    });
    assertEquals(
      custodian.hby.db.getKever(group)!.sn,
      1,
      "the custodian's weight-0 signature does not rotate the group",
    );
    assertEquals(
      proposed.members.map((sent) => [sent.recipient, sent.outcome]),
      [[nextEdge.pre, "delivered"]],
      "the weight-0 proposer reaches the new non-transferable edge member",
    );
    yield* until(
      () => wrappersFrom(edge, custodian.member.pre!).includes("/multisig/rot"),
      "the edge device to hold the custodian's rotation proposal",
    );
    // The new edge member signs its current-only contribution; with it the rotation meets both thresholds.
    const body = custodian.hby.db.getEvtSerder(group, proposed.event.said)!;
    const own = custodian.hby.db.sigs.get(dgKey(group, proposed.event.said));
    assertEquals(own.map((siger) => [siger.index, siger.ondex]), [[1, 0]]);
    const edgeSiger = next.signer.sign(body.raw, { index: 0, only: true }) as Siger;
    const rot = parseBytes(messagize(body, { sigers: [edgeSiger, ...own], gvrsn: Vrsn_2_0 }))[0];
    for (const side of sides) {
      yield* dispatchEnvelope(envelopeFromFrame(rot, true), side.hby.rvy, side.hby.kevery);
      assertEquals(side.hby.db.getKever(group)?.said, proposed.event.said, `${side.name} accepts the rotation`);
    }
    assertEquals(
      custodian.hby.db.getKever(group)!.verfers.map((verfer) => verfer.qb64),
      [next.signer.verfer.qb64, custodian.member.kever!.verfers[0].qb64],
    );
    // Accepted from the network, with nothing settled: each runtime's stored members follow accepted state, so the
    // custodian's group messages now go to the new edge member, not the old one. Weight plays no part.
    const follows = (side: Side) => groupSigningMembers(side.hby, group).join() === smids.join();
    yield* until(() => follows(custodian), "the custodian's stored members to name the new edge member");
    assertEquals(custodian.hby.db.getHab(group)?.rmids, rmids);
    // The edge device's lists follow too, while its recorded local member stays the old edge member until replaced.
    yield* until(() => follows(edge), "the edge device's stored members to follow the rotation");
    assertEquals(edge.hby.db.getHab(group)?.mid, edge.member.pre);

    // The edge device's store records the new edge member as the group's local member; it signs as the group.
    const replaced = replaceGroupMember(edge.runtime, { group, member: nextEdge, smids, rmids });
    assertEquals(replaced.previous, edge.member.pre);
    assertEquals(edge.hby.db.getHab(group)?.mid, nextEdge.pre);
    assertEquals(groupSigningMembers(edge.hby, group), smids);
    const probe = new TextEncoder().encode("signed as the group by the new edge member");
    const [signed] = edge.hby.habs.get(group)!.sign(probe, true) as Siger[];
    assertEquals(signed.index, 0);
    assert(edge.hby.db.getKever(group)!.verfers[0].verify(signed.raw, probe));

    // The custodian still holds the credential, and its record follows the rotated membership.
    assertCustodianHolds(g, granted);
    assertEquals(groupSigningMembers(custodian.hby, group), smids, "the custodian's record names the new edge member");
    for (const task of g.hosts) yield* task.halt();
  });
});

/** How far the late receiver's clock runs ahead: past every window of {@link KRAM}. */
const LATE_MS = 3_600_000;

/** A fresh store with KRAM on, a signator (so its runtime keeps notices) and a clock {@link LATE_MS} ahead. */
interface LateReceiver {
  hby: Habery;
  runtime: AgentRuntime;
  /** What the host was told. */
  changes: MemoryChangeSink;
}

/** One disclosure exported from the edge member's store and imported into a late receiver. */
interface ImportedDisclosure {
  g: WeightZeroGroup;
  granted: Granted;
  stream: Uint8Array;
  receiver: LateReceiver;
  result: CredentialImportResult;
}

function* lateReceiver(): Operation<LateReceiver> {
  const hby = yield* createHabery({
    name: `late-${crypto.randomUUID()}`,
    bran: "lateReceiverWeightZeroPasscode",
    temp: true,
    skipConfig: true,
  });
  const baser = yield* openLmdbRegistry({ name: `late-${crypto.randomUUID()}`, temp: true });
  const clock: RuntimeClock = {
    now: () => Date.now() + LATE_MS,
    setTimeout: systemClock.setTimeout,
    clearTimeout: systemClock.clearTimeout,
  };
  const changes = new MemoryChangeSink();
  const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), clock, {
    acdc: new Regery(hby, baser),
    kram: KRAM,
    operationStores: { changes },
  });
  yield* ensure(function*() {
    yield* runtime.close();
    yield* hby.close(true);
    yield* baser.close(true);
  });
  assertExists(runtime.notifier, "the receiver keeps notices");
  return { hby, runtime, changes };
}

/** A retained import that accepted everything and saved no credential. */
const NOTHING_NEW: CredentialImportResult = { saved: [], complete: true, unaccepted: [] };

/** The import timeout for a stream that can never be accepted in full, so the test does not wait the default. */
const SHORT_TIMEOUT_MS = 50;

/** Import `bytes` into `receiver` through the finite credential importer. */
function* imports(receiver: LateReceiver, bytes: Uint8Array, timeoutMs?: number): Operation<CredentialImportResult> {
  const { runtime } = receiver;
  return yield* importCredentialStream(runtime.results, runtime.protocol, runtime.vdr!.reger, bytes, timeoutMs);
}

/** Grant to the group, export the disclosure from the edge member's store and import it into a late receiver. */
function* importedDisclosure(): Operation<ImportedDisclosure> {
  const g = yield* weightZeroGroup(false);
  const granted = yield* grantToGroup(g);
  const stream = yield* exported(g.edge, g.edge.hab, granted.grant);
  const receiver = yield* lateReceiver();
  const result = yield* imports(receiver, stream);
  return { g, granted, stream, receiver, result };
}

/** What an import could change in `receiver`: exchanges, replies, escrows, KELs, the registry TEL and notices. */
function receiverState(receiver: LateReceiver, g: WeightZeroGroup, regk: string): string {
  const { hby, runtime } = receiver, db = hby.db;
  return JSON.stringify({
    exns: [...db.exns.getTopItemIter()].map(([keys, body]) => [keys, body.said]),
    erpy: [...db.erpy.getTopItemIter()].map(([keys, said]) => [keys, said.qb64]),
    meta: [...db.exchangeMeta.getTopItemIter()].map(([keys, meta]) => [keys, meta]),
    epse: [...db.epse.getTopItemIter()].map(([keys]) => keys),
    emse: [...db.emse!.getTopItemIter()].map(([keys]) => keys),
    kels: [g.group, g.issuer.hab.pre!].map((pre) => [...db.fels.getAllItemIter(pre)].map(([, , said]) => said)),
    tel: [...runtime.acdc!.store.baser.tels.getAllItemIter(regk)].map(([, , said]) => said.qb64),
    notices: runtime.notifier!.count(),
  });
}

Deno.test("import accepts a retained Grant and Admit past their KRAM window", async () => {
  await run(function*() {
    const { g, granted, receiver, result } = yield* importedDisclosure();
    const { grant, admit, regk } = granted, { hby, runtime } = receiver;
    assertEquals(result, NOTHING_NEW);
    assertEquals(hby.db.getKever(g.group)?.said, g.edge.hby.db.getKever(g.group)?.said, "the group KEL");
    assertEquals(runtime.acdc!.store.headEvent(regk)?.said, g.edge.runtime.acdc!.store.headEvent(regk)?.said);
    assert(runtime.exc.complete(grant), "the Grant is accepted");
    assert(runtime.exc.complete(admit), "the Admit is accepted");
    assertEquals(hby.db.erpy.get([grant])?.qb64, admit, "the Grant's reply row names the Admit");
    // KRAM never saw them: no transaction cache row, and the Exchanger records them as retained history.
    assertEquals(runtime.exc.exchangeDeadline(hby.db.exns.get([grant])!), null);
    assertEquals([grant, admit].map((said) => hby.db.exchangeMeta.get([said])?.retained), [true, true]);
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("network intake still refuses the same stale Grant", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { grant, admit, regk } = yield* grantToGroup(g);
    const stream = yield* exported(g.edge, g.edge.hab, grant);
    const { runtime, changes } = yield* lateReceiver();
    yield* runtime.reactor.processBytes(stream);
    // The KELs and the TEL are not KRAM's concern and are accepted; the exchanges are refused as late.
    assertEquals(runtime.acdc!.store.headEvent(regk)?.said, g.edge.runtime.acdc!.store.headEvent(regk)?.said);
    assertFalse(runtime.exc.complete(grant), "ordinary intake refuses the stale Grant");
    assertFalse(runtime.exc.complete(admit), "and its Admit");
    assertEquals(runtime.hby.db.epse.get([grant]), null, "nothing is escrowed for it");
    const refusals = changes.changes.flatMap((change) => change.kind === "kramRefused" ? [change.refusal] : []);
    const refused = refusals.find(({ said }) => said === grant);
    assert(refused && isKramLateReason(refused.reason), "KRAM refuses the Grant as late");
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("import reports an unaccepted registry event", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { regk } = yield* grantToGroup(g);
    const store = g.edge.runtime.acdc!.store;
    const tel = [...store.baser.tels.getAllItemIter(regk)].map(([, , said]) => said.qb64);
    const receiver = yield* lateReceiver();
    // The TEL alone, without the issuer's KEL that anchors it: neither event can be accepted.
    const result = yield* imports(receiver, store.cloneTel(regk), SHORT_TIMEOUT_MS);
    assertEquals(result, { saved: [], complete: false, unaccepted: tel });
    assertEquals(receiver.runtime.acdc!.store.head(regk), null);
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("a retained Grant leaves no pending operation, notice or escrowed exchange", async () => {
  await run(function*() {
    const { g, granted, receiver, result } = yield* importedDisclosure();
    const { grant, admit } = granted, { hby, runtime } = receiver;
    assert(result.complete);
    // A later escrow pass on the late clock changes nothing either.
    yield* runtime.protocol.processEscrowsOnce();
    assert(runtime.exc.complete(grant) && runtime.exc.complete(admit));
    assertEquals(runtime.notifier!.count(), 0, "no notice asks anyone to act on history");
    assertEquals([...hby.db.epse.getTopItemIter()].length, 0, "no partially signed exchange escrow");
    assertEquals([...hby.db.emse!.getTopItemIter()].length, 0, "no missing-schema exchange escrow");
    // Their age is not a lifetime here: neither is reported expired.
    assertEquals([grant, admit].map((said) => runtime.exc.exchangeExpiry(said)), [null, null]);
    // No issuance operation, live or resumable, and none reported expired.
    const issuance = runtime.operations!.issuance;
    assertEquals(issuance.grantsOf(g.group), []);
    const refused = assertThrows(() => issuanceStatus(issuance, grant), ValidationError, "No issuance was begun");
    assertFalse(refused instanceof KramRefusedError, "the Grant is not refused as lapsed");
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("a second import of the same stream changes nothing", async () => {
  await run(function*() {
    const { g, granted, stream, receiver, result } = yield* importedDisclosure();
    assert(result.complete);
    const before = receiverState(receiver, g, granted.regk);
    const again = yield* imports(receiver, stream);
    assertEquals(again, NOTHING_NEW);
    assertEquals(receiverState(receiver, g, granted.regk), before);
    for (const task of g.hosts) yield* task.halt();
  });
});

/** The thread the group's presentation made, as `listApplyThreads` reports it. */
function expectedThread(g: WeightZeroGroup, presented: Presented): ApplyThread[] {
  const { issuer, group } = g;
  return [{
    apply: presented.apply,
    verifier: issuer.hab.pre!,
    exchanges: [
      { said: presented.apply, route: "/ipex/apply", sender: issuer.hab.pre! },
      { said: presented.offer, route: "/ipex/offer", sender: group },
      { said: presented.agree, route: "/ipex/agree", sender: issuer.hab.pre! },
      { said: presented.grant, route: "/ipex/grant", sender: group },
    ],
  }];
}

/** `hab` with signing refused, to prove that an export signs nothing. */
function cannotSign(hab: Hab): Hab {
  const refuse = () => {
    throw new Error("export must not sign");
  };
  return Object.assign(Object.create(hab), { sign: refuse, endorse: refuse }) as Hab;
}

/** One Apply thread exported from the custodian's store and imported into a late receiver. */
interface ImportedApplyThread {
  g: WeightZeroGroup;
  granted: Granted;
  presented: Presented;
  stream: Uint8Array;
  receiver: LateReceiver;
  result: CredentialImportResult;
}

/** A step run after the presentation and before the export. */
type BeforeExport = (g: WeightZeroGroup, granted: Granted) => Operation<void>;

/** Presents, runs `beforeExport`, exports the thread from the custodian and imports it into a fresh late receiver. */
function* importedApplyThread(beforeExport?: BeforeExport): Operation<ImportedApplyThread> {
  const g = yield* weightZeroGroup(false);
  const granted = yield* grantToGroup(g);
  yield* custodianAccepts(g, granted.admit);
  const presented = yield* presentToIssuer(g, granted);
  if (beforeExport) yield* beforeExport(g, granted);
  const stream = yield* exportedApplyThread(g.custodian, g.custodian.hab, presented.apply);
  const receiver = yield* lateReceiver();
  const result = yield* imports(receiver, stream);
  return { g, granted, presented, stream, receiver, result };
}

/**
 * What a late receiver must hold once it took the thread: every exchange accepted, as retained history, unanswered
 * at its end.
 */
function assertThreadRestored({ presented, receiver, result }: ImportedApplyThread): void {
  const { apply, offer, agree, grant } = presented;
  const { hby, runtime } = receiver;
  assertEquals(result, NOTHING_NEW);
  for (const said of [apply, offer, agree, grant]) {
    assert(runtime.exc.complete(said), `${said} is accepted`);
    assertEquals(hby.db.exchangeMeta.get([said])?.retained, true, `${said} is retained history`);
  }
  assertEquals(hby.db.erpy.get([apply])?.qb64, offer, "the Apply reads as answered by the Offer");
  assertEquals(hby.db.erpy.get([offer])?.qb64, agree);
  assertEquals(hby.db.erpy.get([agree])?.qb64, grant);
  assertEquals(hby.db.erpy.get([grant]), null, "the verifier never answered the Grant");
  assertEquals(runtime.notifier!.count(), 0, "no notice asks anyone to act on history");
}

Deno.test("lists the group's Apply thread at every member", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { edge, custodian, group } = g;
    const granted = yield* grantToGroup(g);
    yield* custodianAccepts(g, granted.admit);
    const presented = yield* presentToIssuer(g, granted);
    for (const side of [edge, custodian]) {
      assertEquals(listApplyThreads(side.hby, side.runtime.exc, group), expectedThread(g, presented), side.name);
    }
    assertEquals(listApplyThreads(custodian.hby, custodian.runtime.exc, custodian.member.pre!), []);
    assertEquals(
      listGroupDisclosures(edge.hby, edge.runtime.exc, group).map((row) => [row.grant, row.role]),
      [[granted.grant, "holder"]],
      "the presentation is not a disclosure",
    );
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("an unanswered Apply is not a thread", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { edge, custodian, group } = g;
    const granted = yield* grantToGroup(g);
    const apply = yield* issuerApplies(g, granted.credential);
    for (const side of [edge, custodian]) assertEquals(listApplyThreads(side.hby, side.runtime.exc, group), []);
    yield* refuses(() => exportedApplyThread(custodian, custodian.hab, apply), "is not an accepted Apply");
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("a late store imports a thread the verifier never admitted", async () => {
  await run(function*() {
    const imported = yield* importedApplyThread();
    assertThreadRestored(imported);
    const { hby, runtime } = imported.receiver;
    // A later escrow pass on the late clock changes nothing either.
    yield* runtime.protocol.processEscrowsOnce();
    assertEquals([...hby.db.epse.getTopItemIter()].length, 0, "no partially signed exchange escrow");
    assertEquals([...hby.db.emse!.getTopItemIter()].length, 0, "no missing-schema exchange escrow");
    for (const task of imported.g.hosts) yield* task.halt();
  });
});

Deno.test("the edge and the custodian export the same thread stream", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const { edge, custodian } = g;
    const granted = yield* grantToGroup(g);
    yield* custodianAccepts(g, granted.admit);
    const { apply } = yield* presentToIssuer(g, granted);
    const custodianStream = yield* exportedApplyThread(custodian, cannotSign(custodian.hab), apply);
    const edgeStream = yield* exportedApplyThread(edge, edge.hab, apply);
    assertEquals(saidsOf(custodianStream), saidsOf(edgeStream));
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("a second import of the same thread changes nothing", async () => {
  await run(function*() {
    const imported = yield* importedApplyThread();
    const { g, granted, stream, receiver } = imported;
    assert(imported.result.complete);
    const before = receiverState(receiver, g, granted.regk);
    assertEquals(yield* imports(receiver, stream), NOTHING_NEW);
    assertEquals(receiverState(receiver, g, granted.regk), before);
    for (const task of g.hosts) yield* task.halt();
  });
});

Deno.test("a thread imports after the issuer revoked the credential", async () => {
  await run(function*() {
    const imported = yield* importedApplyThread(issuerRevokes);
    assertThreadRestored(imported);
    for (const task of imported.g.hosts) yield* task.halt();
  });
});

Deno.test("a retained Grant whose proofs match no registry update is still refused", async () => {
  await run(function*() {
    const g = yield* weightZeroGroup(false);
    const granted = yield* grantToGroup(g);
    yield* custodianAccepts(g, granted.admit);
    const { apply, grant } = yield* presentToIssuer(g, granted);
    const whole = yield* exportedApplyThread(g.custodian, g.custodian.hab, apply);
    // The registry's issuance update is the event the Grant's proofs open; without it nothing in the receiver's
    // store matches them, and replaying the history as of its own proofs must not make up the missing evidence.
    const allFrames = parseBytes(whole);
    const isRegistryUpdate = (frame: CesrFrame) => frame.body.ilk === "bup";
    const withoutRegistryUpdate = allFrames.filter((frame) => !isRegistryUpdate(frame));
    assertEquals(withoutRegistryUpdate.length, allFrames.length - 1, "one registry update was removed");
    const payloads = yield* call(() =>
      Promise.all(withoutRegistryUpdate.map((frame) => collectPayload(framePayload(frame))))
    );
    const stream = concatBytes(...payloads);
    const receiver = yield* lateReceiver();
    const result = yield* imports(receiver, stream, SHORT_TIMEOUT_MS);
    assertFalse(result.complete);
    assert(result.unaccepted.includes(grant), "the Grant is not accepted");
    assertFalse(receiver.runtime.exc.complete(grant));
    for (const task of g.hosts) yield* task.halt();
  });
});
