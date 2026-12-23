/**
 * Real store changes for tests of the wiring: identifiers, receipts, approvals, registries and credentials that a
 * runtime under test accepts, authored where they come from.
 */
import type { Operation } from "effection";
import {
  b,
  Diger,
  Ilks,
  NumberPrimitive,
  Prefixer,
  SerderACDC,
  SerderKERI,
  type Siger,
} from "../../../cesr/mod.ts";
import { regcept } from "../../src/acdc/messaging.ts";
import { acceptedEventReplayMessage, type Hab, type Habery } from "../../src/app/identity/habbing.ts";
import { type AgentRuntime, createAgentRuntime } from "../../src/app/runtime/agent-runtime.ts";
import { TransIdxSigGroup } from "../../src/core/dispatch.ts";
import { exchange as exchangeMessage } from "../../src/core/exchange/protocol-exchanging.ts";
import { receipt as receiptEvent } from "../../src/core/protocol-eventing.ts";
import { messagize } from "../../src/core/protocol-serialization.ts";
import { Roles } from "../../src/core/roles.ts";
import { Schemes } from "../../src/core/schemes.ts";
import { Schemer } from "../../src/core/scheming.ts";
import { dgKey } from "../../src/db/core/keys.ts";
import { makeNowIso8601 } from "../../src/time/mod.ts";
import type { FakeRuntimeHttpClient, ManualRuntimeClock } from "./runtime-fakes.ts";

/** The runtime under test and a second store that authors what arrives from elsewhere. */
export interface World {
  hby: Habery;
  source: Habery;
  runtime: AgentRuntime;
  clock: ManualRuntimeClock;
}

/** Accept the event of `pre` at `sn` that `from` holds, as intake does: no escrow pass runs. */
export function* accept(world: World, pre: string, sn: number, from: Habery = world.source): Operation<void> {
  yield* world.runtime.reactor.processBytes(acceptedEventReplayMessage(from, pre, sn).message);
}

/** A remote identifier whose inception this runtime has accepted. */
export function* knownRemote(world: World, name: string = "remote"): Operation<Hab> {
  const remote = world.source.makeHab(name);
  yield* accept(world, remote.pre, 0);
  return remote;
}

/** A remote witness this runtime knows by its KEL. */
export function* knownWitness(world: World): Operation<Hab> {
  const witness = world.source.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
  yield* accept(world, witness.pre, 0);
  return witness;
}

/** The `rct` message carrying `witness`'s signature of `serder`, its only witness. */
export function witnessReceipt(witness: Hab, serder: SerderKERI): Uint8Array {
  const wigers = witness.mgr.sign(serder.raw, { pubs: [witness.pre], indexed: true, indices: [0] }) as Siger[];
  const rct = receiptEvent(serder.pre!, serder.sn!, serder.said!, { pvrsn: serder.pvrsn, gvrsn: serder.pvrsn });
  return messagize(rct, { wigers, pipelined: true, gvrsn: serder.pvrsn });
}

/** A local identifier with one witness that has not receipted its inception yet. */
export function* witnessedHab(world: World) {
  const witness = yield* knownWitness(world);
  const hab = world.hby.makeHab("witnessed", undefined, { wits: [witness.pre], toad: 1 });
  /** Accept the witness's receipt of one of the identifier's events. */
  function* receipt(said: string): Operation<void> {
    const serder = world.hby.db.getEvtSerder(hab.pre, said)!;
    yield* world.runtime.reactor.processBytes(witnessReceipt(witness, serder));
  }
  return { witness, hab, receipt };
}

/** A credential the verifier can save at once: its registry state is stood in and its schema is stored. */
export function acceptableCredential(world: World) {
  const reger = world.runtime.vdr!.reger;
  const issuer = world.hby.makeHab("issuer");
  const schema = new Schemer({ sed: { $id: "", type: "object" } });
  world.hby.db.schema.pin(schema.said, schema);
  const registry = new Diger({ code: "E", raw: Diger.digest(b("wiring registry"), "E") }).qb64;
  const creder = new SerderACDC({
    sad: { v: "ACDC10JSON000000_", d: "", i: issuer.pre, ri: registry, s: schema.said, a: { i: issuer.pre } },
    makify: true,
  });
  const state = { et: Ilks.iss, dt: makeNowIso8601() };
  reger.tevers.set(registry, { vcState: () => state } as never);
  const save = () => {
    world.runtime.vdr!.vry.processCredential({
      creder,
      prefixer: new Prefixer({ qb64: issuer.pre }),
      seqner: NumberPrimitive.fromNum(0n),
      saider: new Diger({ qb64: creder.said! }),
    });
  };
  return { said: creder.said!, save };
}

/** A delegator this runtime knows, and a delegated inception this runtime holds. */
export function* delegationWaiting(world: World) {
  const delegator = yield* knownRemote(world, "delegator");
  const delegate = world.hby.makeHab("delegate", undefined, { delpre: delegator.pre });
  const serder = world.hby.db.getEvtSerder(delegate.pre, delegate.kever!.said)!;
  return { delegator, delegate, serder };
}

/** Anchor a delegated inception in its delegator's KEL and accept the anchor here. */
export function* approve(world: World, delegator: Hab, serder: SerderKERI): Operation<void> {
  delegator.interact({ data: [{ i: serder.pre!, s: "0", d: serder.said! }] });
  yield* accept(world, delegator.pre, 1);
}

/** Hand the accepted event of `pre` at `sn` to `to` as group coordination does, with local intake. */
export function deliver(from: Habery, pre: string, sn: number, to: Habery): void {
  const said = from.db.kels.getLast(pre, sn)!;
  to.kevery.processEvent({
    serder: from.db.getEvtSerder(pre, said)!,
    sigers: from.db.sigs.get(dgKey(pre, said)),
    wigers: from.db.wigs.get(dgKey(pre, said)),
    frcs: [],
    sscs: [],
    ssts: [],
    local: true,
  });
}

/** What both members pass to incept the same group: either one of them can sign its events alone. */
function groupTerms(wits: string[]) {
  return { isith: "1", nsith: "1", toad: wits.length, wits };
}

/** A local group of a local member and a remote one, accepted here with the local signature. */
export function* localGroup(world: World, wits: string[] = []) {
  const member = world.hby.makeHab("member");
  const other = world.source.makeHab("other");
  deliver(world.source, other.pre, 0, world.hby);
  const members = [member.pre, other.pre];
  world.hby.makeGroupHab("group", member, members, members, undefined, groupTerms(wits));
  const group = world.hby.habByName("group")!;
  /** The remote member holds the same group and authors its next event. */
  function remoteInteraction(): void {
    deliver(world.hby, member.pre, 0, world.source);
    world.source.makeGroupHab("group", other, members, members, undefined, groupTerms(wits));
    world.source.habByName("group")!.interact();
  }
  return { member, other, group, remoteInteraction };
}

/** Store a group event as counseled, waiting in `table`. */
export function counseled(world: World, table: "gpse" | "gpwe" | "gdee", pre: string, sn: number, said: string): void {
  world.hby.db[table].add([pre], [NumberPrimitive.fromNum(BigInt(sn)), new Diger({ qb64: said })]);
}

/** A registry anchored by a remote issuer: its inception event and the event that anchors it. */
export function* remoteRegistry(world: World) {
  const issuer = yield* knownRemote(world, "issuer");
  const sourceRuntime = yield* composeSource(world);
  const registry = sourceRuntime.vdr!.makeRegistry("registry", issuer);
  const regk = registry.regk!;
  const reger = sourceRuntime.vdr!.reger;
  const vcp = new SerderKERI({ raw: reger.tvts.get(dgKey(regk, regk))! });
  const anchor = world.source.db.getEvtSerder(issuer.pre, issuer.kever!.said)!;
  const said = reger.tels.getOn(regk, 0)!;
  return { issuer, regk, vcp, anchor, tel: () => reger.cloneTvt(regk, said) };
}

/** A second runtime over the source store, for authoring registries. */
function* composeSource(world: World): Operation<AgentRuntime> {
  return yield* createAgentRuntime(world.source, world.runtime.http, world.clock);
}

/** A remote mailbox host, or a witness when `isWitness`, known by its KEL, that answers every request with 204. */
export function* mailboxHost(world: World, isWitness = false) {
  const host = isWitness ? yield* knownWitness(world) : yield* knownRemote(world, "mailbox");
  const http = world.runtime.http as FakeRuntimeHttpClient;
  http.registerOrigin("http://mailbox.test/", () => new Response(null, { status: 204 }));
  const location = host.makeLocScheme("http://mailbox.test/", host.pre, Schemes.http);
  return {
    host,
    locate: () => world.runtime.reactor.processBytes(location),
    authorize: (hab: Hab) => world.runtime.reactor.processBytes(hab.makeEndRole(host.pre, Roles.mailbox, true)),
    reached: () => http.requests.length > 0,
  };
}

/** A challenge a remote signer still has to answer, and the answer. */
export function* challengeOpen(world: World) {
  const signer = yield* knownRemote(world, "signer"), words = ["one", "two"];
  const [serder] = exchangeMessage("/challenge/response", { i: signer.pre, words }, { sender: signer.pre });
  const kever = signer.kever!;
  const tsg = new TransIdxSigGroup(
    kever.prefixer,
    kever.sner,
    new Diger({ qb64: kever.said }),
    signer.sign(serder.raw, true) as Siger[],
  );
  function* answer(): Operation<void> {
    yield* world.runtime.exc.processEvent({ serder, tsgs: [tsg] });
  }
  return { signer: signer.pre, words, answer, said: serder.said! };
}

/** An ACDC v2 registry whose inception is anchored here and not accepted yet. */
export function anchoredRegistry(world: World) {
  const issuer = world.hby.makeHab("issuer");
  const rip = regcept(issuer.pre, { stamp: makeNowIso8601(new Date(world.clock.now())) });
  issuer.interact({ data: [{ i: rip.said!, s: "0", d: rip.said! }] });
  return { issuer, rip, accept: () => world.runtime.reactor.processBytes(rip.raw) };
}

/** Run one pass of a worker whose result the cell does not need. */
export function* progressed(pass: Operation<unknown>): Operation<void> {
  yield* pass;
}
