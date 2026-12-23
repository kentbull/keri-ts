/** RFC7748 fixture copied byte-for-byte from KERIpy 63a33e8869aa2309757ea9c1ab7b4447c5bf70e3,
 * tests/acdc/fixtures/dhke.json, Git blob 548bc1702a4bde93831c2ab125b24a4a71311d90.
 */
import { createProtocolHandler } from "@keri-ts/hosting";
import { selectNewcomerCopies } from "@keri-ts/multisync/v2";
import { Wallet, WalletAuthor, WalletDerivedUpdates } from "@keri-ts/wallet";
import { createWalletBaser } from "@keri-ts/wallet/lmdb";
import {
  type CesrFrame,
  collectPayload,
  concatBytes,
  Counter,
  Diger,
  framePayload,
  makeBlindState,
  makeBlindUuid,
  NumberPrimitive,
  parseBytes,
  Prefixer,
  SealLast,
  type SerderACDC,
  type SerderKERI,
  unblindBlindState,
  Vrsn_2_0,
} from "cesr-ts";
import { call, ensure, run, sleep, spawn } from "effection";
import { assert, assertEquals, assertExists, assertNotEquals, assertRejects, assertThrows } from "jsr:@std/assert";
import { prepareAcdcV2Credential } from "../../../../tufa/src/cli/commands/acdc-v2-authoring.ts";
import {
  prepareGroupDerivedIssuance,
  runGroupDerivedIssuance,
} from "../../../../tufa/src/cli/commands/ipex-group-issuance.ts";
import { prepareDerivedIssuance, runDerivedIssuance } from "../../../../tufa/src/cli/commands/ipex-issuance.ts";
import { joinWalletIpex } from "../../../../tufa/src/cli/commands/ipex.ts";
import { loadNests } from "../../../db.ts";
import { DhkeRounds, grantTransactionId } from "../../../src/acdc/dhke-rounds.ts";
import { deriveSalt, DHKE_ROUTE, generateKeyPair, peerKey } from "../../../src/acdc/dhke-wire.ts";
import { Dhke } from "../../../src/acdc/dhking.ts";
import { acdcmap, blindate, regcept } from "../../../src/acdc/messaging.ts";
import { type RegistryStore } from "../../../src/acdc/registering.ts";
import { Regery } from "../../../src/acdc/registraring.ts";
import { RegistryRoot } from "../../../src/acdc/salting.ts";
import type { Exchanger } from "../../../src/app/exchanges/exchanging.ts";
import { type Hab, type Habery } from "../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../src/app/identity/lmdb-habery.ts";
import { ipexExnBody } from "../../../src/app/ipex/ipex-building.ts";
import { prepareAcdcV2GroupIpex, publishInitialGroupIpex } from "../../../src/app/ipex/ipex-grouping.ts";
import { waitForIssuance } from "../../../src/app/ipex/issuance.ts";
import {
  preparePresentationFile,
  type PresentationFileDeps,
  resumePresentationFile,
} from "../../../src/app/ipex/presentation-files.ts";
import { acdcV2RegistryProposal, MULTISIG_QRY_ROUTE } from "../../../src/app/multisig/grouping.ts";
import { findGroupProposal } from "../../../src/app/multisig/proposals.ts";
import { dispatchEnvelope, envelopeFromFrame } from "../../../src/app/protocol/parsering.ts";
import type { ProtocolProcessor } from "../../../src/app/protocol/protocol-processing.ts";
import type { Reactor } from "../../../src/app/protocol/reactor.ts";
import { type AgentRuntime, createAgentRuntime, runAgentRuntime } from "../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../src/app/runtime/runtime-clock.ts";
import { readCesrRequestBytes } from "../../../src/app/transport/cesr-http.ts";
import { FetchHttpClient } from "../../../src/app/transport/http-client.ts";
import { Receiptor } from "../../../src/app/witness/receipting.ts";
import { Deck } from "../../../src/core/deck.ts";
import { TransIdxSigGroup } from "../../../src/core/dispatch.ts";
import { ValidationError } from "../../../src/core/errors.ts";
import { interact as interactEvent, query as queryEvent, reply } from "../../../src/core/protocol-eventing.ts";
import { messageAttachmentGroups, messagize } from "../../../src/core/protocol-serialization.ts";
import { Roles } from "../../../src/core/roles.ts";
import { openLmdbRegistry } from "../../../src/db/lmdb-stores.ts";
import { makeNowIso8601 } from "../../../src/time/mod.ts";
import vector from "../../fixtures/dhke.json" with { type: "json" };
import { approvalDepsOf, approvePending } from "../app/multisig/approve-pending.ts";
import { assertEstablishmentSignatures } from "./aux-query-form.ts";

const unhex = (value: string) => Uint8Array.from(value.match(/../g)!, pair => parseInt(pair, 16));

Deno.test("DHKE derives the Python root and its blinds on both sides", () => {
  const { context, issuer_private_hex, issuee_private_hex, root_qb64, uuids } = vector;
  const names = {
    grant: context.grant,
    xid: context.x,
    registry: context.registry,
    issuer: context.issuer,
    issuee: context.issuee,
    issuerPublicKey: context.issuer_pk,
    issueePublicKey: context.issuee_pk,
  };
  const sides = [[issuer_private_hex, context.issuee_pk], [issuee_private_hex, context.issuer_pk]];
  for (const [own, peer] of sides) {
    const root = deriveSalt("S1", unhex(own), peerKey(peer), names);
    assertEquals(root.qb64, root_qb64);
    for (const [sn, expected] of Object.entries(uuids)) {
      assertEquals(makeBlindUuid({ raw: root.raw, sn: Number(sn), tier: "low" }).qb64, expected);
    }
  }
});

Deno.test("a Grant's transaction id is its own SAID when it opens the exchange and the exchange it continues otherwise", () => {
  const sender = "EAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    recipient = "EBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
  const opener = ipexExnBody(sender, "/ipex/apply", [], { recipient, message: "", plan: [] });
  assertEquals(opener.ilk, "xip");
  assertEquals(grantTransactionId(opener), opener.said);
  const continuation = ipexExnBody(recipient, "/ipex/offer", [], { prior: opener, message: "" });
  assertEquals(continuation.ilk, "exn");
  assertEquals(grantTransactionId(continuation), opener.said);
});

Deno.test("DHKE requires explicit consent and complete peer proofs before encrypted two-party issuance", async () => {
  await run(function*() {
    // Habitats stamp DH messages with wall time, so the receiver clock may only run ahead of it.
    let skew = 0;
    const issuerHby = yield* createHabery({
      name: crypto.randomUUID(),
      temp: true,
      skipConfig: true,
      bran: "IssuerPasscodeSecretAB",
    });
    yield* ensure(() => issuerHby.close(true));
    const issueeHby = yield* createHabery({
      name: crypto.randomUUID(),
      temp: true,
      skipConfig: true,
      bran: "IssueePasscodeSecretAB",
    });
    yield* ensure(() => issueeHby.close(true));
    const issuer = issuerHby.makeHab("issuer", undefined, { icount: 2, isith: "2", ncount: 2, nsith: "2" });
    const issuee = issueeHby.makeHab("issuee", undefined, { icount: 2, isith: "2", ncount: 2, nsith: "2" });
    const parties = [];
    for (const [hby, hab] of [[issuerHby, issuer], [issueeHby, issuee]] as const) {
      const baser = yield* openLmdbRegistry({ name: crypto.randomUUID(), temp: true });
      yield* ensure(() => baser.close(true));
      const rgy = new Regery(hby, baser);
      const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), {
        now: () => Date.now() + skew,
        setTimeout,
        clearTimeout: timer => clearTimeout(timer as number),
      }, {
        acdc: rgy,
        kram: { enabled: true, caches: { "~": [1000, 5000, 60000, 300000, 5000, 60000, 300000] } },
      });
      yield* ensure(() => runtime.close());
      assert(runtime.ipex);
      const dh = runtime.ipex!.dhke(hab);
      assertEquals(runtime.protocol.qvy === runtime.ipex && runtime.ipex.dhke(hab) === dh, true);
      assertEquals(dh.outgoing.length, 0, "construction implies no approval or delivery");
      parties.push({
        hby,
        hab,
        store: rgy.store,
        exc: runtime.exc,
        dh,
        protocol: runtime.protocol,
        reactor: runtime.reactor,
        runtime,
      });
    }
    const [left, right] = parties;
    // Only accepted public KEL/TEL crosses between independently encrypted stores.
    for (const wire of issuerHby.db.clonePreIter(issuer.pre, 0)) yield* right.reactor.processBytes(wire);
    for (const wire of issueeHby.db.clonePreIter(issuee.pre, 0)) yield* left.reactor.processBytes(wire);
    const stamp = makeNowIso8601(new Date(Date.now() + skew));
    const rip = regcept(issuer.pre, { stamp });
    const anchor = issuer.interact({ data: [{ i: rip.said!, s: "0", d: rip.said! }] });
    yield* right.reactor.processBytes(anchor);
    for (const party of parties) yield* party.reactor.processBytes(rip.raw);
    const credential = acdcmap(issuer.pre, { regid: rip.said!, attribute: { d: "", i: issuee.pre, name: "Ada" } });
    const grant = ipexExnBody(issuer.pre, "/ipex/grant", [credential], {
      recipient: issuee.pre,
      message: "Derived registry root",
      date: stamp,
    });
    const wire = yield* call(() =>
      collectPayload(framePayload({
        body: grant,
        gvrsn: Vrsn_2_0,
        attachments: parseBytes(issuer.endorse(grant, { pipelined: false }))[0].attachments,
        nests: [{ body: credential, gvrsn: Vrsn_2_0, attachments: [] }],
      }))
    );
    for (const party of parties) {
      yield* party.reactor.processBytes(wire);
      assertEquals(party.exc.complete(grant.said!), false);
      assertExists(party.hby.db.epse.get(grant.said!));
      assertEquals(party.hab.mgr.getRegistryRoot(party.hab.pre, rip.said!), null);
      assertThrows(
        () => party.dh.complete(grant.said!),
        Error,
        undefined,
        "retained Grant intake does not approve runtime DH",
      );
    }
    const deadlines = parties.map(party => party.runtime.exc.exchangeDeadline(grant));
    const originalBodies = parties.map(party => loadNests(party.hby.db, grant.said!).map(nest => nest.body.raw));
    skew += 11000;
    assertEquals(left.dh.approve(grant.said!), grant.said!);
    const started = left.dh.outstandingQuery(grant.said!);
    assertEquals(left.dh.outstandingQuery(grant.said!), started, "retry preserves the exact signed query");
    const query = started;
    assertEstablishmentSignatures(parseBytes(query)[0], [issuer]);
    assertEquals(right.dh.processQuery(envelopeFromFrame(parseBytes(query)[0])).kind, "drop");
    assertEquals(right.dh.outgoing.length, 0, "receipt without consent creates no DH reply");
    assertEquals(right.dh.approve(grant.said!), grant.said!);
    const deliverPartial = function*(party: typeof left, raw: Uint8Array, index: number) {
      const frame = parseBytes(raw)[0],
        envelope = envelopeFromFrame(frame),
        proof = envelope.tsgs[0];
      assertEquals(proof.sigers.length, 2);
      const fragment: CesrFrame = {
        ...frame,
        attachments: messageAttachmentGroups({
          tsgs: [new TransIdxSigGroup(proof.prefixer, proof.seqner, proof.diger, [proof.sigers[index]])],
        }, Vrsn_2_0),
      };
      yield* party.reactor.processBytes(yield* call(() => collectPayload(framePayload(fragment))));
    };
    yield* deliverPartial(right, query, 0);
    assertEquals(right.dh.outgoing.length, 0, "one query signature cannot authorize a reply");
    yield* deliverPartial(right, query, 1);
    const response = right.dh.outgoing.pull()!;
    assertEquals(response.dest, issuer.pre);
    const reply = envelopeFromFrame(parseBytes(response.msg)[0]);
    yield* deliverPartial(left, response.msg, 0);
    assertEquals(left.dh.complete(grant.said!), false, "one reply signature cannot complete DH");
    yield* deliverPartial(left, response.msg, 1);
    assertEquals(left.dh.complete(grant.said!), true);
    assertEquals(right.dh.complete(grant.said!), true);
    assertThrows(() => right.dh.outstandingQuery(grant.said!), Error, "Only the issuer");
    for (const { hab } of parties) assertEquals(hab.mgr.hasRegistryRoot(hab.pre, rip.said!), false, "candidates only");
    // Another process goes on with the stored key and the stored query.
    const restarted = new Dhke({ hab: issuer, exc: left.exc, registryStore: left.store });
    assertEquals([restarted.approve(grant.said!), restarted.complete(grant.said!)], [grant.said!, true]);
    assertEquals(restarted.outstandingQuery(grant.said!), query);
    left.dh.keepRoots(grant.said!);
    const root = issuer.mgr.getRegistryRoot(issuer.pre, rip.said!)!;
    for (const [, cipher] of issuer.mgr.ks.sroot.getTopItemIter()) assertNotEquals(cipher.qb64, root.qb64);
    assertEquals(new TextDecoder().decode(query).includes(root.qb64), false);
    assertEquals(new TextDecoder().decode(response.msg).includes(root.qb64), false);

    // The keys alone issue nothing. Exact issued evidence finishes the original Grant, then Admit is separate.
    yield* call(() => assertRejects(() => run(() => left.dh.finish(grant.said!))));
    assertEquals(left.exc.complete(grant.said!), false, "DH alone does not issue the credential");
    const opening = makeBlindState({ salt: root.qb64, acdc: credential.said!, state: "issued" });
    const bup = blindate(rip.said!, rip.said!, opening.d.nonce, { stamp });
    const issuance = issuer.interact({ data: [{ i: rip.said!, s: "1", d: bup.said! }] });
    yield* right.reactor.processBytes(issuance);
    const bupWire = yield* call(() => collectPayload(framePayload({ body: bup, gvrsn: Vrsn_2_0, attachments: [] })));
    for (const [index, party] of parties.entries()) {
      yield* party.reactor.processBytes(bupWire);
      assertEquals((yield* party.dh.finish(grant.said!)).kind, "accept");
      assertEquals(party.hby.db.exns.get(grant.said!)!.raw, grant.raw);
      assertEquals(party.runtime.exc.exchangeDeadline(grant), deadlines[index]);
      const finished = loadNests(party.hby.db, grant.said!);
      assertEquals(finished.map(nest => nest.body.raw), originalBodies[index]);
      assertEquals(envelopeFromFrame(finished[0]).bsqs[0].d.nonce, opening.d.nonce);
      assertEquals(party.hby.db.erpy.get(grant.said!), null, "setup/issuance creates no Admit");
      assertEquals(party.store.head(rip.said!)!.qb64, bup.said!);
    }
    assertEquals(issuee.mgr.getRegistryRoot(issuee.pre, rip.said!)!.qb64, root.qb64, "the update proved it");
    const admit = ipexExnBody(issuee.pre, "/ipex/admit", [], {
      prior: grant,
      message: "Accept issued credential",
      date: stamp,
    });
    const admission = issuee.endorse(admit, { pipelined: false });
    for (const party of parties) {
      yield* party.reactor.processBytes(admission);
      assertEquals(party.exc.complete(admit.said!), true);
      assertEquals(party.hby.db.erpy.get(grant.said!)!.qb64, admit.said!);
    }

    // A fresh scope uses the maintained wallet caller and ordinary wall-clock HTTP workers.
    const finite: { runtime: AgentRuntime; wallet: Wallet; hab: Hab; author: WalletAuthor }[] = [];
    for (const party of parties) {
      yield* party.runtime.close();
      const rgy = new Regery(party.hby, party.store.baser);
      const db = yield* createWalletBaser({ name: crypto.randomUUID(), temp: true });
      yield* ensure(() => db.close(true));
      const runtime = yield* createAgentRuntime(party.hby, new FetchHttpClient(), systemClock, {
        acdc: rgy,
        kram: { enabled: true },
        operationStores: { derived: new WalletDerivedUpdates(db) },
      });
      yield* ensure(() => runtime.close());
      const wallet = new Wallet({ hby: party.hby, registry: rgy.store, exc: runtime.exc, db });
      const receiptor = new Receiptor(party.hby, runtime.protocol, runtime.http, runtime.clock);
      finite.push({ runtime, wallet, hab: party.hab, author: new WalletAuthor(wallet, rgy, receiptor) });
    }
    const observedQueries: Uint8Array[] = [];
    for (const [index, side] of finite.entries()) {
      const handler = createProtocolHandler(side.runtime, { hostedPrefixes: [side.hab.pre], serviceHab: side.hab });
      const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async request => {
        const incoming = request.method === "POST"
          ? parseBytes(await readCesrRequestBytes(request.clone()))
          : [];
        const response = await handler(request);
        if (index === 1) {
          for (const frame of incoming) {
            if (frame.body.ilk === "qry" && envelopeFromFrame(frame).serder.route === DHKE_ROUTE) {
              observedQueries.push(await collectPayload(framePayload(frame)));
            }
          }
        }
        return response;
      });
      yield* ensure(() =>
        call(async () => {
          await server.shutdown();
          await handler.close?.();
        })
      );
      const endpoint = side.hab.makeLocScheme(`http://127.0.0.1:${server.addr.port}/`, side.hab.pre, "http");
      const controller = side.hab.makeEndRole(side.hab.pre, Roles.controller, true);
      for (const peer of finite) {
        yield* peer.runtime.reactor.processBytes(endpoint);
        yield* peer.runtime.reactor.processBytes(controller);
      }
    }
    const source = finite[0], recipient = finite[1];
    const unhandled = queryEvent("/unhandled-custom-query", {}, { pre: issuer.pre, pvrsn: Vrsn_2_0 });
    const acknowledgement = yield* call(() =>
      fetch(recipient.hab.fetchUrls(issuee.pre, "http").http!, {
        method: "POST",
        headers: { "Content-Type": "application/cesr" },
        body: issuer.endorse(unhandled, { gvrsn: Vrsn_2_0 }) as BodyInit,
      })
    );
    assertEquals(acknowledgement.status, 204, "missing custom owner acknowledges only transport");
    yield* call(() => acknowledgement.arrayBuffer());
    assertEquals(recipient.runtime.hby.db.msgc.get([issuer.pre, unhandled.said!]), null);
    const freshRip = yield* source.author.incept("finite-derived", issuer.pre);
    const registry = source.author.registry("finite-derived", issuer.pre);
    const bodyDirectory = yield* call(() => Deno.makeTempDir({ prefix: "derived-credential-body-" }));
    yield* ensure(() => call(() => Deno.remove(bodyDirectory, { recursive: true })));
    const credentialFile = `${bodyDirectory}/credential.cesr`;
    const fresh = yield* prepareAcdcV2Credential(source.author, registry, {
      issuee: issuee.pre,
      attribute: { d: "", name: "Grace" },
    }, credentialFile);
    assertEquals(yield* call(() => Deno.readFile(credentialFile)), fresh.raw);
    assertEquals(
      registry.store.headEvent(freshRip.said!)!.said,
      freshRip.said!,
      "body preparation leaves the fresh RIP unchanged",
    );
    for (const side of finite) {
      assertEquals(side.wallet.inventory(), { issued: [], held: [] });
      assertEquals(side.hab.mgr.getRegistryRoot(side.hab.pre, freshRip.said!), null);
    }
    const prepared = yield* prepareDerivedIssuance(source.runtime, source.wallet, source.hab, fresh, {
      recipient: issuee.pre,
      message: "Finite derived issuance",
    });
    const body = source.runtime.exc.retainedInput(prepared.grant, { pending: true })!.serder;
    const sourceDeadline = source.runtime.exc.exchangeDeadline(body);
    assertEquals(source.wallet.inventory().issued, []);
    assertEquals(issuer.mgr.getRegistryRoot(issuer.pre, freshRip.said!), null);
    const issuing = yield* spawn(() =>
      runDerivedIssuance(source.runtime, source.wallet, {
        hab: source.hab,
        role: "issuer",
        grant: prepared.grant,
      }, { timeoutMs: 10000 })
    );
    while (!observedQueries.length) yield* sleep(10);
    const firstQuery = parseBytes(observedQueries[0])[0];
    const queryKey = [issuer.pre, firstQuery.body.said!];
    const queryCache = recipient.runtime.hby.db.msgc.get(queryKey)!;
    const recipientDeadline = recipient.runtime.exc.exchangeDeadline(body);
    assertExists(queryCache);
    assertEquals(
      recipient.runtime.ipex!.dhke(recipient.hab).outgoing.length,
      0,
      "real query arrival cannot approve receiver setup",
    );
    assertEquals(issuee.mgr.getRegistryRoot(issuee.pre, freshRip.said!), null);
    const replayReceipt = yield* call(() =>
      fetch(recipient.hab.fetchUrls(issuee.pre, "http").http!, {
        method: "POST",
        headers: { "Content-Type": "application/cesr" },
        body: observedQueries[0] as BodyInit,
      })
    );
    assertEquals(replayReceipt.status, 204, "cached query replay acknowledges transport without protocol work");
    yield* call(() => replayReceipt.arrayBuffer());
    const unsigned = yield* recipient.runtime.protocol.dispatch({ ...firstQuery, attachments: [] });
    assertEquals(
      unsigned.decision,
      { kind: "drop", reason: "replay" },
      "completed query replay remains rejected before route processing",
    );
    const queryProof = envelopeFromFrame(firstQuery),
      oneSignature = queryProof.tsgs[0].sigers[0];
    const partial = yield* recipient.runtime.protocol.dispatch({
      ...firstQuery,
      attachments: messageAttachmentGroups({
        tsgs: [
          new TransIdxSigGroup(
            new Prefixer({ qb64: issuer.pre }),
            NumberPrimitive.fromNum(BigInt(issuer.kever!.lastEst.s)),
            new Diger({ qb64: issuer.kever!.lastEst.d }),
            [oneSignature],
          ),
        ],
      }, Vrsn_2_0),
    });
    assertEquals(
      partial.decision,
      { kind: "drop", reason: "replay" },
      "one current signature cannot reuse a completed query cache",
    );
    const received = yield* runDerivedIssuance(recipient.runtime, recipient.wallet, {
      hab: recipient.hab,
      role: "recipient",
      grant: prepared.grant,
    }, { timeoutMs: 10000 });
    const issued = yield* issuing;
    assertEquals([issued.registryIssued, received.registryIssued, issued.admitted, received.admitted], [
      true,
      true,
      false,
      false,
    ]);
    assert(observedQueries.length >= 1, "the actual owner retains the first query for delayed explicit setup");
    for (const repeated of observedQueries) assertEquals(repeated, observedQueries[0]);
    assertEquals(recipient.runtime.hby.db.msgc.get(queryKey), queryCache);
    assertEquals(source.runtime.exc.exchangeDeadline(body), sourceDeadline);
    assertEquals(recipient.runtime.exc.exchangeDeadline(body), recipientDeadline);
    for (const side of finite) {
      assertEquals(side.runtime.hby.db.exns.get(prepared.grant)!.raw, body.raw);
      assertEquals(loadNests(side.runtime.hby.db, prepared.grant)[0].body.raw, fresh.raw);
      assertEquals(
        side.hab.mgr.getRegistryRoot(side.hab.pre, freshRip.said!)!.qb64,
        issuer.mgr.getRegistryRoot(issuer.pre, freshRip.said!)!.qb64,
      );
    }
    assertEquals(source.wallet.inventory().issued[0].credential, fresh.said!);
    assertEquals(
      recipient.wallet.inventory().held,
      [],
      "successful setup and issuance never create recipient inventory",
    );
    const consented = yield* recipient.wallet.prepareAdmit(prepared.grant, issuee.pre, { consent: true });
    yield* recipient.runtime.reactor.processBytes(consented.wire);
    const delivery = recipient.runtime.postman.send({
      src: issuee.pre,
      dest: issuer.pre,
      topic: "credential",
      msg: consented.wire,
    }, new Deck());
    yield* recipient.runtime.postman.process();
    assertEquals((yield* recipient.runtime.postman.wait(delivery.outcomes!, 30_000)).kin, "sent");
    yield* call(() => recipient.wallet.recordAdmission(prepared.grant, consented.admit.said!, { consent: true }));
    assertEquals(recipient.wallet.inventory().held.map(record => record.grant), [prepared.grant]);
  });
});

// A query KRAM accepted before consent is held for as long as its Grant is pending. One key is the individual issuer; two keys deliver the way a group's pooled
// threshold query reaches the Issuee, and neither is ever re-dated here.
for (const keys of [1, 2]) {
  Deno.test(`a DH query received before consent survives a restart of the receiving owner (${keys} signing key(s))`, async () => {
    await run(function*() {
      let skew = 0;
      const hbys = [];
      for (const bran of ["IssuerPasscodeSecretAB", "IssueePasscodeSecretAB"]) {
        const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true, bran });
        yield* ensure(() => hby.close(true));
        hbys.push(hby);
      }
      const [issuerHby, issueeHby] = hbys;
      const config = { icount: keys, isith: `${keys}`, ncount: keys, nsith: `${keys}` };
      const issuer = issuerHby.makeHab("issuer", undefined, config);
      const issuee = issueeHby.makeHab("issuee", undefined, config);
      const parties = [];
      for (const [hby, hab] of [[issuerHby, issuer], [issueeHby, issuee]] as const) {
        const baser = yield* openLmdbRegistry({ name: crypto.randomUUID(), temp: true });
        yield* ensure(() => baser.close(true));
        const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), {
          now: () => Date.now() + skew,
          setTimeout,
          clearTimeout: timer => clearTimeout(timer as number),
        }, {
          acdc: new Regery(hby, baser),
          kram: { enabled: true, caches: { "~": [1000, 5000, 60000, 300000, 5000, 60000, 300000] } },
        });
        yield* ensure(() => runtime.close());
        parties.push({ hby, hab, runtime, dh: runtime.ipex!.dhke(hab) });
      }
      const [left, right] = parties;
      for (const wire of issuerHby.db.clonePreIter(issuer.pre, 0)) yield* right.runtime.reactor.processBytes(wire);
      for (const wire of issueeHby.db.clonePreIter(issuee.pre, 0)) yield* left.runtime.reactor.processBytes(wire);
      const stamp = makeNowIso8601(new Date(Date.now() + skew));
      const rip = regcept(issuer.pre, { stamp });
      yield* right.runtime.reactor.processBytes(issuer.interact({ data: [{ i: rip.said!, s: "0", d: rip.said! }] }));
      for (const party of parties) yield* party.runtime.reactor.processBytes(rip.raw);
      const credential = acdcmap(issuer.pre, { regid: rip.said!, attribute: { d: "", i: issuee.pre, name: "Ada" } });
      const grant = ipexExnBody(issuer.pre, "/ipex/grant", [credential], {
        recipient: issuee.pre,
        message: "Derived registry root",
        date: stamp,
      });
      const wire = yield* call(() =>
        collectPayload(framePayload({
          body: grant,
          gvrsn: Vrsn_2_0,
          attachments: parseBytes(issuer.endorse(grant, { pipelined: false }))[0].attachments,
          nests: [{ body: credential, gvrsn: Vrsn_2_0, attachments: [] }],
        }))
      );
      for (const party of parties) yield* party.runtime.reactor.processBytes(wire);
      // The receiver's clock may only run ahead of the habitats' stamps, and a single key's window is short.
      skew += keys === 1 ? 50 : 11000;
      left.dh.approve(grant.said!);
      const query = left.dh.outstandingQuery(grant.said!);
      assertEstablishmentSignatures(parseBytes(query)[0], [issuer]);
      if (keys === 1) {
        const { size } = envelopeFromFrame(parseBytes(query)[0]).serder;
        assertEquals(new TextDecoder().decode(query.slice(size, size + 8)), "-CAv-XAu");
      }

      // The Issuee's runtime takes the query, one key's signature at a time, with no consent given. The second one
      // arrives in the last-establishment form that KERIpy's v2-spec branch sends: both forms pool together.
      const frame = parseBytes(query)[0], envelope = envelopeFromFrame(frame);
      const proof = envelope.tsgs[0];
      if (keys === 1) yield* right.runtime.reactor.processBytes(query);
      else {for (let index = 0; index < keys; index++) {
          const fragment: CesrFrame = {
            ...frame,
            attachments: index === 0
              ? messageAttachmentGroups({
                tsgs: [new TransIdxSigGroup(proof.prefixer, proof.seqner, proof.diger, [proof.sigers[index]])],
              }, Vrsn_2_0)
              : parseBytes(messagize(envelope.serder, {
                sigers: [proof.sigers[index]],
                seal: SealLast.fromTuple([proof.prefixer]),
                gvrsn: Vrsn_2_0,
              }))[0].attachments,
          };
          yield* right.runtime.reactor.processBytes(yield* call(() => collectPayload(framePayload(fragment))));
        }}
      assertEquals(right.dh.outgoing.length, 0, "no consent, no reply");
      const held = () => new DhkeRounds(right.hby.db).held(issuee.pre!, grant.said!);
      assertEquals(held().map(({ kind }) => kind), ["authenticated"], "the accepted query is persisted");
      const resend = yield* right.runtime.protocol.dispatch(parseBytes(query)[0]);
      assertEquals(resend.decision, { kind: "accept" }, "an identical copy is a repeat, not a replay");
      assertEquals(right.hby.db.dhrd.get([issuee.pre!, grant.said!])!.replaced, 0, "and replaces nothing");

      // The owner is lost with its memory; the next one consents and still answers.
      right.runtime.ipex!.release(issuee.pre);
      const reopened = right.runtime.ipex!.dhke(issuee);
      assert(reopened !== right.dh);
      if (keys === 1) {
        // A successor is judged against the persisted query as it would be against the held one.
        const [first] = held();
        const sealed = (pk: Record<string, string>, ageMs: number) =>
          parseBytes(issuer.endorse(
            queryEvent(DHKE_ROUTE, { x: grant.said!, pk }, {
              pre: issuer.pre,
              replyRoute: DHKE_ROUTE,
              pvrsn: Vrsn_2_0,
              kind: envelope.serder.kind,
              stamp: makeNowIso8601(new Date(Date.parse(envelope.serder.stamp!) - ageMs)),
            }),
            { gvrsn: Vrsn_2_0, last: true },
          ))[0];
        const registries = Object.keys((envelope.serder.sad!.q as { pk: Record<string, string> }).pk);
        const other = Object.fromEntries(registries.map(regid => [regid, generateKeyPair().publicKey]));
        const older = yield* right.runtime.protocol.dispatch(sealed(other, 20));
        assertEquals(older.decision, { kind: "drop", reason: "invalidQuery" }, "an older query replaces nothing");
        assertEquals(held(), [first], "the persisted query is untouched");
        for (const lateness of [20, 40, 60]) {
          const later = yield* right.runtime.protocol.dispatch(sealed(other, -lateness));
          assertEquals(later.decision, { kind: "accept" }, "a later-dated query replaces the held one");
        }
        const latest = held();
        assert(latest.length === 1 && latest[0].id !== first.id);
        const fourth = yield* right.runtime.protocol.dispatch(sealed(other, -80));
        assertEquals(fourth.decision, { kind: "drop", reason: "invalidQuery" }, "three replacements are the limit");
        assertEquals(held(), latest);
      }
      assertEquals(reopened.approve(grant.said!), grant.said!);
      const response = reopened.outgoing.pull();
      assertExists(response, "consent alone produces the reply from the persisted query");
      assertEquals(response.dest, issuer.pre);
      assertEquals(held(), [], "consumed once");
    });
  });
}

// A sender repeats identical bytes when it has no reply. The first copy is authenticated and answered; each later one
// is answered with the stored reply.
Deno.test("identical copies of an accepted DH query are each answered with the one stored reply", async () => {
  await run(function*() {
    let skew = 0;
    const hbys = [];
    for (const bran of ["IssuerPasscodeSecretAB", "IssueePasscodeSecretAB"]) {
      const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true, bran });
      yield* ensure(() => hby.close(true));
      hbys.push(hby);
    }
    const [issuerHby, issueeHby] = hbys;
    const issuer = issuerHby.makeHab("issuer");
    const issuee = issueeHby.makeHab("issuee");
    const parties = [];
    for (const [hby, hab] of [[issuerHby, issuer], [issueeHby, issuee]] as const) {
      const baser = yield* openLmdbRegistry({ name: crypto.randomUUID(), temp: true });
      yield* ensure(() => baser.close(true));
      const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), {
        now: () => Date.now() + skew,
        setTimeout,
        clearTimeout: timer => clearTimeout(timer as number),
      }, {
        acdc: new Regery(hby, baser),
        kram: { enabled: true, caches: { "~": [1000, 5000, 60000, 300000, 5000, 60000, 300000] } },
      });
      yield* ensure(() => runtime.close());
      parties.push({ hby, hab, runtime, dh: runtime.ipex!.dhke(hab) });
    }
    const [left, right] = parties;
    for (const wire of issuerHby.db.clonePreIter(issuer.pre, 0)) yield* right.runtime.reactor.processBytes(wire);
    for (const wire of issueeHby.db.clonePreIter(issuee.pre, 0)) yield* left.runtime.reactor.processBytes(wire);
    const stamp = makeNowIso8601(new Date(Date.now() + skew));
    const rip = regcept(issuer.pre, { stamp });
    yield* right.runtime.reactor.processBytes(issuer.interact({ data: [{ i: rip.said!, s: "0", d: rip.said! }] }));
    for (const party of parties) yield* party.runtime.reactor.processBytes(rip.raw);
    const credential = acdcmap(issuer.pre, { regid: rip.said!, attribute: { d: "", i: issuee.pre, name: "Ada" } });
    const grant = ipexExnBody(issuer.pre, "/ipex/grant", [credential], {
      recipient: issuee.pre,
      message: "Derived registry root",
      date: stamp,
    });
    const wire = yield* call(() =>
      collectPayload(framePayload({
        body: grant,
        gvrsn: Vrsn_2_0,
        attachments: parseBytes(issuer.endorse(grant, { pipelined: false }))[0].attachments,
        nests: [{ body: credential, gvrsn: Vrsn_2_0, attachments: [] }],
      }))
    );
    for (const party of parties) yield* party.runtime.reactor.processBytes(wire);
    skew += 50;
    left.dh.approve(grant.said!);
    right.dh.approve(grant.said!);
    const query = left.dh.outstandingQuery(grant.said!);
    const copy = () => envelopeFromFrame(parseBytes(query)[0]);

    // The first copy is answered once.
    assertEquals(right.dh.processQuery(copy()), { kind: "accept" });
    assertEquals(right.dh.outgoing.length, 1);
    const answer = right.dh.outgoing.pull()!;

    // Each identical copy says that the issuer may lack the reply.
    for (let i = 0; i < 3; i++) {
      assertEquals(right.dh.processQuery(copy()), { kind: "accept" });
      assertEquals(right.dh.outgoing.pull()!.msg, answer.msg, "the stored reply, unchanged");
    }

    // The same body under other signatures is not the accepted wire: it is verified and refused, never trusted on
    // its SAID.
    const forged = envelopeFromFrame(
      parseBytes(messagize(copy().serder, {
        sigers: issuer.sign(new Uint8Array([1, 2, 3]), true),
        gvrsn: Vrsn_2_0,
      }))[0],
    );
    assertEquals(right.dh.processQuery(forged), { kind: "drop", reason: "missingAuthentication" });

    assertEquals(right.dh.outgoing.length, 0);
  });
});
