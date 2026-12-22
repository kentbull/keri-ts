/**
 * One test for each cell of `factWiring`: a fact kind and a worker that receives it.
 *
 * Each cell stores something the worker is waiting on, starts only that worker, and routes only that one kind to it.
 * The real store action then has to move the work, with the clock never advanced to a deadline. The same action with
 * nothing routed must leave the work waiting, so a test cannot pass because the action did the work inline.
 *
 * Where no store change can make a habitat unable to sign, the cell stubs `canSign` and the action lifts the stub
 * along with the real commit that publishes the fact.
 */
import { call, type Operation, run, spawn, suspend, withResolvers } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import {
  b,
  Diger,
  Ilks,
  MtrDex,
  NumberPrimitive,
  NumDex,
  Prefixer,
  Salter,
  SerderACDC,
  SerderKERI,
  Siger,
  Signer,
} from "../../../../../cesr/mod.ts";
import { regcept } from "../../../../src/acdc/messaging.ts";
import { telPublicationDo } from "../../../../src/app/credentials/tel-publishing.ts";
import { acceptedEventReplayMessage, type Hab, type Habery } from "../../../../src/app/identity/habbing.ts";
import { groupIpexStatus, proposeGroupIpexAfter } from "../../../../src/app/ipex/group-ipex.ts";
import { ipexExnBody } from "../../../../src/app/ipex/ipex-building.ts";
import { ipexBaseline } from "../../../../src/app/mailbox/ipex-arrival.ts";
import { kelPublisherDo } from "../../../../src/app/mailbox/kel-publisher.ts";
import type { MailboxPollBatch } from "../../../../src/app/mailbox/mailbox-poller.ts";
import {
  type AgentRuntime,
  type AgentRuntimeOptions,
  createAgentRuntime,
  factWiring,
} from "../../../../src/app/runtime/agent-runtime.ts";
import { PROTOCOL_TOCK_MS } from "../../../../src/app/runtime/doing.ts";
import { connectFacts, factRouterDo, type FactWiring } from "../../../../src/app/runtime/fact-router.ts";
import { kramPruneDo } from "../../../../src/app/runtime/kram-pruner.ts";
import { operationOwnersDo } from "../../../../src/app/runtime/operation-owners.ts";
import type { ResultWatch } from "../../../../src/app/runtime/result-watches.ts";
import { Receiptor } from "../../../../src/app/witness/receipting.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { KeriDispatchEnvelope, TransIdxSigGroup } from "../../../../src/core/dispatch.ts";
import { exchange as exchangeMessage } from "../../../../src/core/exchange/protocol-exchanging.ts";
import { KramPolicy } from "../../../../src/core/mailbox/kram-policy.ts";
import { stageKram } from "../../../../src/core/mailbox/kram-staging.ts";
import type { Fact, PacketPort, WorkPacket } from "../../../../src/core/packets.ts";
import { delcept, receipt as receiptEvent } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { Schemes } from "../../../../src/core/schemes.ts";
import { Schemer } from "../../../../src/core/scheming.ts";
import { dgKey } from "../../../../src/db/core/keys.ts";
import { createMailboxer } from "../../../../src/db/lmdb-stores.ts";
import { makeNowIso8601 } from "../../../../src/time/mod.ts";
import signatureFixture from "../../../fixtures/kram-signatures-927.json" with { type: "json" };
import sourceFixture from "../../../fixtures/kram-source-auth-927.json" with { type: "json" };
import {
  composeRuntime,
  counted,
  factPortsOf,
  keylessReply,
  temporaryHabery,
  tocks,
} from "../../../support/packet-runtime.ts";
import { FakeRuntimeHttpClient, ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

type FactKind = Fact["kind"];
type WorkerName =
  | "escrows"
  | "oobis"
  | "auth"
  | "delegation"
  | "multisig"
  | "tel"
  | "responder"
  | "query"
  | "kram"
  | "poller"
  | "publisher"
  | "owners"
  | "results"
  | "mail"
  | "application";

/** The runtime under test and a second store that authors what arrives from elsewhere. */
interface World {
  hby: Habery;
  source: Habery;
  runtime: AgentRuntime;
  clock: ManualRuntimeClock;
}

/** A waiting item: the store action that releases it, and whether its worker has moved it. */
interface Waiting {
  act: () => Operation<void> | void;
  done: () => boolean;
  /** Habitat the cue worker signs with. */
  signer?: Hab;
}

interface Cell {
  kind: FactKind;
  worker: WorkerName;
  arrange: (world: World) => Operation<Waiting>;
  options?: (source: Habery) => AgentRuntimeOptions;
  /** The runtime serves a mailbox store. */
  hasMailboxes?: boolean;
  /** Passcode that encrypts the keeper, which registry roots require. */
  bran?: string;
}

/** Accept the event of `pre` at `sn` that `from` holds, as intake does: no escrow pass runs. */
function* accept(world: World, pre: string, sn: number, from: Habery = world.source): Operation<void> {
  yield* world.runtime.reactor.processBytes(acceptedEventReplayMessage(from, pre, sn).message);
}

/** A remote identifier whose inception this runtime has accepted. */
function* knownRemote(world: World, name: string = "remote"): Operation<Hab> {
  const remote = world.source.makeHab(name);
  yield* accept(world, remote.pre, 0);
  return remote;
}

/** A remote witness this runtime knows by its KEL. */
function* knownWitness(world: World): Operation<Hab> {
  const witness = world.source.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
  yield* accept(world, witness.pre, 0);
  return witness;
}

/** The `rct` message carrying `witness`'s signature of `serder`, its only witness. */
function witnessReceipt(witness: Hab, serder: SerderKERI): Uint8Array {
  const wigers = witness.mgr.sign(serder.raw, { pubs: [witness.pre], indexed: true, indices: [0] }) as Siger[];
  const rct = receiptEvent(serder.pre!, serder.sn!, serder.said!, { pvrsn: serder.pvrsn, gvrsn: serder.pvrsn });
  return messagize(rct, { wigers, pipelined: true, gvrsn: serder.pvrsn });
}

/** A local identifier with one witness that has not receipted its inception yet. */
function* witnessedHab(world: World) {
  const witness = yield* knownWitness(world);
  const hab = world.hby.makeHab("witnessed", undefined, { wits: [witness.pre], toad: 1 });
  /** Accept the witness's receipt of one of the identifier's events. */
  function* receipt(said: string): Operation<void> {
    const serder = world.hby.db.getEvtSerder(hab.pre, said)!;
    yield* world.runtime.reactor.processBytes(witnessReceipt(witness, serder));
  }
  return { witness, hab, receipt };
}

/** Escrow an exchange whose route handler waits until `ready`, as a Grant waits on what it names. */
function* exchangeWaitingFor(world: World, ready: () => boolean): Operation<() => boolean> {
  const sender = world.hby.makeHab("sender");
  world.runtime.exc.addHandler({
    resource: "/wiring/wait",
    verify: () => ready() ? true : { kind: "escrow", reason: "waiting" },
    handle: () => {},
  });
  const [serder] = exchangeMessage("/wiring/wait", {}, { sender: sender.pre });
  const kever = sender.kever!;
  const tsg = new TransIdxSigGroup(
    kever.prefixer,
    kever.sner,
    new Diger({ qb64: kever.said }),
    sender.sign(serder.raw, true) as Siger[],
  );
  const decision = yield* world.runtime.exc.processEvent({ serder, tsgs: [tsg] });
  assertEquals(decision.kind, "escrow");
  return () => world.hby.db.exns.get([serder.said!]) !== null;
}

/** A credential the verifier can save at once: its registry state is stood in and its schema is stored. */
function acceptableCredential(world: World) {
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

/** A relay OOBI job that was tried once and waits for its retry time; `done` is one more try. */
function* relayWaiting(world: World) {
  const tries = counted(world.runtime.oobiery, "processRelayJob");
  const subject = world.source.makeHab("subject");
  world.runtime.oobiery.resolve(`http://elsewhere.test/oobi/${subject.pre}/controller`);
  return () => tries() > 1;
}

/** Runtime options of a host that resolves OOBIs through a relay. */
function throughRelay(source: Habery): AgentRuntimeOptions {
  const relay = source.makeHab("relay");
  return { relay: { aid: relay.pre, oobi: `http://relay.test/oobi/${relay.pre}/controller` } };
}

/** A delegator this runtime knows, and a delegated inception this runtime holds. */
function* delegationWaiting(world: World) {
  const delegator = yield* knownRemote(world, "delegator");
  const delegate = world.hby.makeHab("delegate", undefined, { delpre: delegator.pre });
  const serder = world.hby.db.getEvtSerder(delegate.pre, delegate.kever!.said)!;
  return { delegator, delegate, serder };
}

/** Anchor a delegated inception in its delegator's KEL and accept the anchor here. */
function* approve(world: World, delegator: Hab, serder: SerderKERI): Operation<void> {
  delegator.interact({ data: [{ i: serder.pre!, s: "0", d: serder.said! }] });
  yield* accept(world, delegator.pre, 1);
}

/** Hand the accepted event of `pre` at `sn` to `to` as group coordination does, with local intake. */
function deliver(from: Habery, pre: string, sn: number, to: Habery): void {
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
function* localGroup(world: World, wits: string[] = []) {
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
function counseled(world: World, table: "gpse" | "gpwe" | "gdee", pre: string, sn: number, said: string): void {
  world.hby.db[table].add([pre], [NumberPrimitive.fromNum(BigInt(sn)), new Diger({ qb64: said })]);
}

/** A completed group event the local member still owes to the other member, which the group cannot sign yet. */
function* forwardWaiting(world: World) {
  const { group } = yield* localGroup(world);
  counseled(world, "gpwe", group.pre, 0, group.kever!.said);
  const canSign = group.canSign.bind(group);
  let held = false;
  group.canSign = () => held && canSign();
  // deno-lint-ignore no-explicit-any
  const forwards = counted((world.runtime.counselor as any).forwarding, "forward");
  return { lift: () => held = true, done: () => forwards() > 0 };
}

/** A registry anchored by a remote issuer: its inception event and the event that anchors it. */
function* remoteRegistry(world: World) {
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

/** A parked reply its habitat cannot sign yet. */
function parkedReply(world: World) {
  const { keyless, signer, cue } = keylessReply(world.hby);
  return { keyless, signer, cue, sent: () => world.runtime.postman.evts.length > 0 };
}

/** A remote whose key state, location and end role a queued query needs, minus `missing`. */
function* queryWaiting(world: World, missing: FactKind | null) {
  const remote = world.source.makeHab("remote");
  const needed: [FactKind, Uint8Array][] = [
    ["kel", acceptedEventReplayMessage(world.source, remote.pre, 0).message],
    ["location", remote.makeLocScheme("http://remote.test/", remote.pre, Schemes.http)],
    ["endRole", remote.makeEndRole(remote.pre, Roles.controller, true)],
  ];
  if (missing === "kel") {
    // Replies about an identifier with no key state would escrow, so their accepted rows are stored directly.
    world.hby.db.locs.pin([remote.pre, Schemes.http], { url: "http://remote.test/" });
    world.hby.db.ends.pin([remote.pre, Roles.controller, remote.pre], { allowed: true, name: "" });
  } else {
    for (const [kind, message] of needed) {
      if (kind !== missing) yield* world.runtime.reactor.processBytes(message);
    }
  }
  world.runtime.querying.enqueue({ pre: remote.pre, route: "logs", q: {} });
  return {
    *arrive() {
      for (const [kind, message] of needed) {
        if (kind === missing) yield* world.runtime.reactor.processBytes(message);
      }
    },
    done: () => !world.runtime.querying.hasPendingWork(),
  };
}

/** Query cells that lack one accepted item: the item is the action. */
function queryNeeds(kind: "kel" | "location" | "endRole"): Cell {
  return {
    kind,
    worker: "query",
    *arrange(world) {
      world.hby.makeHab("signer");
      const query = yield* queryWaiting(world, kind);
      return { act: query.arrive, done: query.done };
    },
  };
}

/** Relay OOBI cells: each fact lets a waiting job be tried before its retry time. */
function relayWokenBy(kind: FactKind, act: (world: World) => Operation<() => Operation<void> | void>): Cell {
  return {
    kind,
    worker: "oobis",
    options: throughRelay,
    *arrange(world) {
      const action = yield* act(world);
      const done = yield* relayWaiting(world);
      return { act: action, done };
    },
  };
}

/** A remote mailbox host, or a witness when `isWitness`, known by its KEL, that answers every request with 204. */
function* mailboxHost(world: World, isWitness = false) {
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

/** Poller cells: a subject whose mail is not fetched until the action; a topic is registered. */
function pollerWokenBy(kind: FactKind, arrange: Cell["arrange"]): Cell {
  return {
    kind,
    worker: "poller",
    *arrange(world) {
      world.runtime.mailboxPoller.registerTopic("/challenge");
      return yield* arrange(world);
    },
  };
}

/**
 * A group message that waits for a registry update another event has taken the place of: one step of its operation
 * ends it `failed`. The group's KEL holds the other event once `supersede` ran, `regid`'s registry once its inception
 * is accepted.
 */
function* groupMessageWaiting(world: World, regid: string) {
  const { member, group, remoteInteraction } = yield* localGroup(world);
  const ops = world.runtime.operations!.groupIpex;
  const exn = ipexExnBody(group.pre, "/ipex/apply", [], { message: "Apply", recipient: member.pre, plan: [] });
  const awaited = { regid, sn: 0, said: exn.said!, anchor: { pre: group.pre, sn: 1, said: exn.said! } };
  const { said } = proposeGroupIpexAfter(ops, {
    hab: group,
    exn,
    // Read only once the update is accepted, which never happens here.
    prerequisite: { anchor: awaited, grant: null as never, opening: null as never },
  });
  remoteInteraction();
  return {
    member,
    group,
    supersede: () => deliver(world.source, group.pre, 1, world.hby),
    done: () => groupIpexStatus(ops, said).state === "failed",
  };
}

/** Owners cells whose operation could go on but cannot sign until the action. */
function ownersReleasedBy(
  kind: FactKind,
  commit: (world: World) => Operation<() => Operation<void> | void>,
): Cell {
  return {
    kind,
    worker: "owners",
    *arrange(world) {
      const action = yield* commit(world);
      const { group, supersede, done } = yield* groupMessageWaiting(world, "ENone");
      supersede();
      let held = false;
      group.canSign = () => held;
      return {
        *act() {
          held = true;
          const acting = action();
          if (acting) yield* acting;
        },
        done,
      };
    },
  };
}

/** Wait for `watch` without a deadline, so only a fact can end it; `done` is whether it ended. */
function* resultOf(world: World, watch: ResultWatch): Operation<() => boolean> {
  let isAnswered = false;
  yield* spawn(function*() {
    yield* world.runtime.results.wait(watch, null);
    isAnswered = true;
  });
  return () => isAnswered;
}

/** A challenge a remote signer still has to answer, and the answer. */
function* challengeOpen(world: World) {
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
  return { signer: signer.pre, words, answer };
}

/** An ACDC v2 registry whose inception is anchored here and not accepted yet. */
function anchoredRegistry(world: World) {
  const issuer = world.hby.makeHab("issuer");
  const rip = regcept(issuer.pre, { stamp: makeNowIso8601(new Date(world.clock.now())) });
  issuer.interact({ data: [{ i: rip.said!, s: "0", d: rip.said! }] });
  return { issuer, rip, accept: () => world.runtime.reactor.processBytes(rip.raw) };
}

/** Application cells: the host's component gets the fact when the store commits it. */
function toldTo(kind: FactKind, arrange: (world: World) => Operation<Waiting["act"]>): Cell {
  return {
    kind,
    worker: "application",
    *arrange(world) {
      const inbox = new Deck<WorkPacket>();
      const act = yield* arrange(world);
      world.runtime.applicationWork.connect(inbox);
      return { act, done: () => !inbox.empty };
    },
  };
}

const cells: Cell[] = [
  {
    kind: "kel",
    worker: "escrows",
    *arrange(world) {
      const remote = yield* knownRemote(world);
      remote.interact();
      remote.interact();
      yield* accept(world, remote.pre, 2);
      return {
        act: () => accept(world, remote.pre, 1),
        done: () => world.hby.db.getKever(remote.pre)!.sn === 2,
      };
    },
  },
  {
    kind: "escrowed",
    worker: "escrows",
    *arrange(world) {
      // A stored row has an expiry the worker must learn, so it arms a timer.
      const sender = world.hby.makeHab("sender");
      const [serder] = exchangeMessage("/challenge/response", { i: sender.pre, words: ["dede"] }, {
        sender: sender.pre,
      });
      return {
        *act() {
          yield* world.runtime.exc.processEvent({ serder });
        },
        done: () => world.hby.db.epse.cnt() === 1 && world.clock.pendingTimers > 0,
      };
    },
  },
  {
    kind: "receipt",
    worker: "escrows",
    *arrange(world) {
      const { hab, receipt } = yield* witnessedHab(world);
      const said = hab.kever!.said;
      const done = yield* exchangeWaitingFor(
        world,
        () => world.hby.db.fullyWitnessed(world.hby.db.getEvtSerder(hab.pre, said)!),
      );
      return { act: () => receipt(said), done };
    },
  },
  {
    kind: "exn",
    worker: "escrows",
    *arrange(world) {
      const other = world.hby.makeHab("other");
      const [prior] = exchangeMessage("/challenge/response", { i: other.pre, words: ["dede"] }, { sender: other.pre });
      const kever = other.kever!;
      const tsg = new TransIdxSigGroup(
        kever.prefixer,
        kever.sner,
        new Diger({ qb64: kever.said }),
        other.sign(prior.raw, true) as Siger[],
      );
      const done = yield* exchangeWaitingFor(world, () => world.hby.db.exns.get([prior.said!]) !== null);
      return {
        *act() {
          yield* world.runtime.exc.processEvent({ serder: prior, tsgs: [tsg] });
        },
        done,
      };
    },
  },
  {
    kind: "registry",
    worker: "escrows",
    *arrange(world) {
      const issuer = world.hby.makeHab("issuer");
      const reger = world.runtime.vdr!.reger;
      const done = yield* exchangeWaitingFor(world, () => [...reger.tvts.getTopItemIter()].length > 0);
      return { act: () => void world.runtime.vdr!.makeRegistry("registry", issuer), done };
    },
  },
  {
    kind: "credential",
    worker: "escrows",
    *arrange(world) {
      const credential = acceptableCredential(world);
      const reger = world.runtime.vdr!.reger;
      const done = yield* exchangeWaitingFor(world, () => reger.saved.get([credential.said]) !== null);
      return { act: credential.save, done };
    },
  },
  {
    kind: "schema",
    worker: "escrows",
    *arrange(world) {
      const schema = new Schemer({ sed: { $id: "", type: "object", title: "wiring" } });
      const done = yield* exchangeWaitingFor(world, () => world.hby.db.schema.get(schema.said) !== null);
      return { act: () => world.hby.db.pinSchema(schema), done };
    },
  },
  {
    kind: "habitat",
    worker: "escrows",
    *arrange(world) {
      const done = yield* exchangeWaitingFor(world, () => world.hby.habByName("recipient") !== null);
      return { act: () => void world.hby.makeHab("recipient"), done };
    },
  },
  {
    kind: "signerHeld",
    worker: "escrows",
    *arrange(world) {
      const { keyless, signer } = keylessReply(world.hby);
      const done = yield* exchangeWaitingFor(world, () => keyless.canSign());
      return { act: () => world.hby.mgr.hold([signer]), done };
    },
  },
  {
    kind: "oobi",
    worker: "oobis",
    *arrange(world) {
      const url = "http://elsewhere.test/oobi/ENoSuchIdentifierAAAAAAAAAAAAAAAAAAAAAAAAAAA/controller";
      return {
        act: () => world.runtime.oobiery.resolve(url),
        done: () => world.hby.db.eoobi.get(url) !== null || world.hby.db.roobi.get(url) !== null,
      };
    },
  },
  relayWokenBy("kel", function*(world) {
    const remote = world.source.makeHab("remote");
    return () => accept(world, remote.pre, 0);
  }),
  relayWokenBy("location", function*(world) {
    const remote = yield* knownRemote(world);
    const message = remote.makeLocScheme("http://remote.test/", remote.pre, Schemes.http);
    return () => world.runtime.reactor.processBytes(message);
  }),
  relayWokenBy("endRole", function*(world) {
    const remote = yield* knownRemote(world);
    const message = remote.makeEndRole(remote.pre, Roles.controller, true);
    return () => world.runtime.reactor.processBytes(message);
  }),
  relayWokenBy("habitat", function*(world) {
    return () => void world.hby.makeHab("later");
  }),
  relayWokenBy("signerHeld", function*(world) {
    return () => world.hby.mgr.hold([Signer.random({ code: MtrDex.Ed25519_Seed })]);
  }),
  {
    kind: "kel",
    worker: "auth",
    *arrange(world) {
      const remote = world.source.makeHab("remote");
      world.runtime.oobiery.resolve(`http://auth.test/.well-known/keri/oobi/${remote.pre}`);
      return { act: () => accept(world, remote.pre, 0), done: () => world.hby.db.rmfa.cnt() === 1 };
    },
  },
  {
    kind: "oobi",
    worker: "auth",
    *arrange(world) {
      const remote = yield* knownRemote(world);
      return {
        act: () => world.runtime.oobiery.resolve(`http://auth.test/.well-known/keri/oobi/${remote.pre}`),
        done: () => world.hby.db.rmfa.cnt() === 1,
      };
    },
  },
  {
    kind: "kel",
    worker: "delegation",
    *arrange(world) {
      const { delegator, delegate, serder } = yield* delegationWaiting(world);
      world.hby.db.dune.pin([delegate.pre, "0"], serder);
      return {
        act: () => approve(world, delegator, serder),
        done: () => world.runtime.delegating.complete(delegate.pre, 0),
      };
    },
  },
  {
    kind: "receipt",
    worker: "delegation",
    *arrange(world) {
      const { witness, hab: proxy } = yield* witnessedHab(world);
      const delegator = yield* knownRemote(world, "delegator");
      const delegate = world.hby.makeHab("delegate", undefined, {
        delpre: delegator.pre,
        wits: [witness.pre],
        toad: 1,
      });
      const serder = world.hby.db.getEvtSerder(delegate.pre, delegate.kever!.said)!;
      world.runtime.delegating.begin(serder, { communicationHab: proxy });
      return {
        act: () => world.runtime.reactor.processBytes(witnessReceipt(witness, serder)),
        done: () => world.runtime.postman.evts.length > 0,
      };
    },
  },
  {
    kind: "location",
    worker: "delegation",
    *arrange(world) {
      const witness = yield* knownWitness(world);
      // Local, so its witnessed inception is accepted here without receipts.
      const delegator = world.hby.makeHab("delegator", undefined, { wits: [witness.pre], toad: 1 });
      const delegate = world.hby.makeHab("delegate", undefined, { delpre: delegator.pre });
      const serder = world.hby.db.getEvtSerder(delegate.pre, delegate.kever!.said)!;
      // The workflow asks through its pinned proxy, then waits for the delegator's anchor.
      world.runtime.delegating.begin(serder, { communicationHab: world.hby.makeHab("proxy") });
      world.hby.db.dpwe.rem([delegate.pre, "0"]);
      world.hby.db.dune.pin([delegate.pre, "0"], serder);
      const queries = counted(world.runtime.querying, "enqueue");
      const location = witness.makeLocScheme("http://witness.test/", witness.pre, Schemes.http);
      return { act: () => world.runtime.reactor.processBytes(location), done: () => queries() > 0 };
    },
  },
  {
    kind: "habitat",
    worker: "delegation",
    *arrange(world) {
      const delegator = yield* knownRemote(world, "delegator");
      const author = world.source.makeHab("author");
      const serder = delcept([author.kever!.verfers[0]!.qb64], delegator.pre, {
        ndigs: [author.kever!.ndigers[0]!.qb64],
      });
      world.hby.db.dune.pin([serder.pre!, "0"], serder);
      yield* approve(world, delegator, serder);
      // The delegator's authorizing seal, which a delegated inception must have to be accepted here.
      world.hby.db.aess.pin(dgKey(serder.pre!, serder.said!), [
        NumberPrimitive.fromNum(1n),
        new Diger({ qb64: world.hby.db.kels.getLast(delegator.pre, 1)! }),
      ]);
      const sigers = author.sign(serder.raw, true) as Siger[];
      return {
        act: () => void world.hby.makeSignedHab("late", undefined, { serder, sigers }),
        done: () => world.runtime.delegating.complete(serder.pre!, 0),
      };
    },
  },
  {
    kind: "signerHeld",
    worker: "delegation",
    *arrange(world) {
      const delegator = yield* knownRemote(world, "delegator");
      const delegate = world.hby.makeHab("delegate", undefined, { delpre: delegator.pre });
      const serder = world.hby.db.getEvtSerder(delegate.pre, delegate.kever!.said)!;
      const { keyless, signer } = keylessReply(world.hby);
      world.runtime.delegating.begin(serder, { communicationHab: keyless });
      return { act: () => world.hby.mgr.hold([signer]), done: () => world.runtime.postman.evts.length > 0 };
    },
  },
  {
    kind: "kel",
    worker: "multisig",
    *arrange(world) {
      const { group, remoteInteraction } = yield* localGroup(world);
      remoteInteraction();
      counseled(world, "gpse", group.pre, 1, world.source.db.kels.getLast(group.pre, 1)!);
      return {
        act: () => deliver(world.source, group.pre, 1, world.hby),
        done: () => world.hby.db.gpse.cnt() + world.hby.db.gpwe.cnt() === 0,
      };
    },
  },
  {
    kind: "receipt",
    worker: "multisig",
    *arrange(world) {
      const witness = yield* knownWitness(world);
      const { group } = yield* localGroup(world, [witness.pre]);
      const serder = world.hby.db.getEvtSerder(group.pre, group.kever!.said)!;
      counseled(world, "gpwe", group.pre, 0, serder.said!);
      return {
        act: () => world.runtime.reactor.processBytes(witnessReceipt(witness, serder)),
        done: () => world.hby.db.gpwe.cnt() === 0,
      };
    },
  },
  {
    kind: "habitat",
    worker: "multisig",
    *arrange(world) {
      const forward = yield* forwardWaiting(world);
      return {
        act() {
          forward.lift();
          world.hby.makeHab("later");
        },
        done: forward.done,
      };
    },
  },
  {
    kind: "signerHeld",
    worker: "multisig",
    *arrange(world) {
      const forward = yield* forwardWaiting(world);
      return {
        act() {
          forward.lift();
          world.hby.mgr.hold([Signer.random({ code: MtrDex.Ed25519_Seed })]);
        },
        done: forward.done,
      };
    },
  },
  {
    kind: "delegated",
    worker: "multisig",
    *arrange(world) {
      const { hby, runtime } = world;
      const delegator = yield* knownRemote(world, "delegator");
      const member = hby.makeHab("member");
      hby.makeGroupHab("group", member, [member.pre], [member.pre], undefined, { delpre: delegator.pre, toad: 0 });
      const group = hby.habByName("group")!;
      const serder = hby.db.getEvtSerder(group.pre, group.kever!.said)!;
      counseled(world, "gdee", group.pre, 0, serder.said!);
      return {
        *act() {
          // The delegator's approval, then the Anchorer's own commit of the finished workflow.
          yield* approve(world, delegator, serder);
          hby.db.dpwe.rem([group.pre, "0"]);
          hby.db.dune.pin([group.pre, "0"], serder);
          yield* runtime.delegating.processAllOnce();
        },
        done: () => hby.db.gdee.cnt() === 0,
      };
    },
  },
  {
    kind: "kel",
    worker: "tel",
    *arrange(world) {
      const { issuer, regk, vcp, anchor } = yield* remoteRegistry(world);
      const publication = world.runtime.vdr!.publication;
      publication.track(vcp, anchor);
      return {
        act: () => accept(world, issuer.pre, 1),
        done: () => publication.progress(regk) !== "awaitingAnchor",
      };
    },
  },
  {
    kind: "registry",
    worker: "tel",
    *arrange(world) {
      const { issuer, regk, vcp, anchor, tel } = yield* remoteRegistry(world);
      yield* accept(world, issuer.pre, 1);
      const publication = world.runtime.vdr!.publication;
      publication.track(vcp, anchor);
      return {
        act: () => world.runtime.reactor.processBytes(tel()),
        done: () => publication.complete(regk),
      };
    },
  },
  {
    kind: "receipt",
    worker: "tel",
    *arrange(world) {
      const { hab, receipt } = yield* witnessedHab(world);
      const registry = world.runtime.vdr!.makeRegistry("registry", hab);
      const anchored = hab.kever!.said;
      const publication = world.runtime.vdr!.publication;
      return {
        act: () => receipt(anchored),
        done: () => publication.progress(registry.regk!) !== "awaitingReceipts",
      };
    },
  },
  {
    kind: "habitat",
    worker: "tel",
    *arrange(world) {
      const { witness, hab, receipt } = yield* witnessedHab(world);
      yield* world.runtime.reactor.processBytes(
        witness.makeLocScheme("http://witness.test/", witness.pre, Schemes.http),
      );
      world.runtime.vdr!.makeRegistry("registry", hab);
      yield* receipt(hab.kever!.said);
      // The issuer's habitat is gone until the action brings it back and commits a habitat.
      world.hby.habs.delete(hab.pre);
      const http = world.runtime.http as FakeRuntimeHttpClient;
      return {
        act() {
          world.hby.habs.set(hab.pre, hab);
          world.hby.makeHab("later");
        },
        done: () => http.requests.length > 0,
      };
    },
  },
  {
    kind: "kel",
    worker: "responder",
    *arrange(world) {
      const { keyless, signer, cue, sent } = parkedReply(world);
      const remote = world.source.makeHab("remote");
      world.runtime.respondant.owe(cue);
      return {
        *act() {
          // `signerHeld` is not routed here, so only the key state can bring the parked cue back.
          world.hby.mgr.hold([signer]);
          yield* accept(world, remote.pre, 0);
        },
        done: sent,
        signer: keyless,
      };
    },
  },
  {
    kind: "signerHeld",
    worker: "responder",
    *arrange(world) {
      const { keyless, signer, cue, sent } = parkedReply(world);
      world.runtime.respondant.owe(cue);
      return { act: () => world.hby.mgr.hold([signer]), done: sent, signer: keyless };
    },
  },
  queryNeeds("kel"),
  queryNeeds("location"),
  queryNeeds("endRole"),
  {
    kind: "habitat",
    worker: "query",
    *arrange(world) {
      const query = yield* queryWaiting(world, null);
      return { act: () => void world.hby.makeHab("signer"), done: query.done };
    },
  },
  {
    kind: "signerHeld",
    worker: "query",
    *arrange(world) {
      const signer = world.hby.makeHab("signer");
      const canSign = signer.canSign.bind(signer);
      let held = false;
      signer.canSign = () => held && canSign();
      const query = yield* queryWaiting(world, null);
      return {
        act() {
          held = true;
          world.hby.mgr.hold([Signer.random({ code: MtrDex.Ed25519_Seed })]);
        },
        done: query.done,
      };
    },
  },
  pollerWokenBy("kel", function*(world) {
    const mailbox = yield* mailboxHost(world, true);
    yield* mailbox.locate();
    const hab = world.hby.makeHab("subject");
    return { act: () => void hab.rotate({ adds: [mailbox.host.pre], toad: 1 }), done: mailbox.reached };
  }),
  pollerWokenBy("endRole", function*(world) {
    const mailbox = yield* mailboxHost(world);
    yield* mailbox.locate();
    const hab = world.hby.makeHab("subject");
    return { act: () => mailbox.authorize(hab), done: mailbox.reached };
  }),
  pollerWokenBy("location", function*(world) {
    const mailbox = yield* mailboxHost(world);
    yield* mailbox.authorize(world.hby.makeHab("subject"));
    return { act: mailbox.locate, done: mailbox.reached };
  }),
  pollerWokenBy("habitat", function*(world) {
    const mailbox = yield* mailboxHost(world, true);
    yield* mailbox.locate();
    return {
      act: () => void world.hby.makeHab("subject", undefined, { wits: [mailbox.host.pre], toad: 1 }),
      done: mailbox.reached,
    };
  }),
  pollerWokenBy("signerHeld", function*(world) {
    const mailbox = yield* mailboxHost(world);
    yield* mailbox.locate();
    const { keyless, signer } = keylessReply(world.hby);
    // The keyless identifier cannot sign its own role reply, so the accepted row is stored directly.
    world.hby.db.ends.pin([keyless.pre, Roles.mailbox, mailbox.host.pre], { allowed: true, name: "" });
    return { act: () => world.hby.mgr.hold([signer]), done: mailbox.reached };
  }),
  {
    kind: "kel",
    worker: "publisher",
    *arrange(world) {
      const mailbox = yield* mailboxHost(world);
      yield* mailbox.locate();
      const hab = world.hby.makeHab("subject");
      yield* mailbox.authorize(hab);
      const published = () => world.hby.db.kpub.get([hab.pre, mailbox.host.pre])?.d;
      return {
        act: () => void hab.rotate(),
        done: () => hab.kever!.sn === 1 && published() === hab.kever!.lastEst.d,
      };
    },
  },
  {
    kind: "receipt",
    worker: "publisher",
    *arrange(world) {
      const mailbox = yield* mailboxHost(world);
      yield* mailbox.locate();
      const { hab, receipt } = yield* witnessedHab(world);
      // A role reply waits for the witnessed key state it is signed under, so the accepted row is stored directly.
      world.hby.db.ends.pin([hab.pre, Roles.mailbox, mailbox.host.pre], { allowed: true, name: "" });
      return { act: () => receipt(hab.kever!.said), done: mailbox.reached };
    },
  },
  {
    kind: "location",
    worker: "publisher",
    *arrange(world) {
      const mailbox = yield* mailboxHost(world);
      yield* mailbox.authorize(world.hby.makeHab("subject"));
      return { act: mailbox.locate, done: mailbox.reached };
    },
  },
  {
    kind: "endRole",
    worker: "publisher",
    *arrange(world) {
      const mailbox = yield* mailboxHost(world);
      yield* mailbox.locate();
      const hab = world.hby.makeHab("subject");
      return { act: () => mailbox.authorize(hab), done: mailbox.reached };
    },
  },
  {
    kind: "anchored",
    worker: "publisher",
    *arrange(world) {
      const mailbox = yield* mailboxHost(world);
      yield* mailbox.locate();
      const { delegator, delegate, serder } = yield* delegationWaiting(world);
      world.hby.db.ends.pin([delegate.pre, Roles.mailbox, mailbox.host.pre], { allowed: true, name: "" });
      return { act: () => approve(world, delegator, serder), done: mailbox.reached };
    },
  },
  {
    kind: "habitat",
    worker: "publisher",
    *arrange(world) {
      const mailbox = yield* mailboxHost(world);
      yield* mailbox.locate();
      // An identifier restored here after its mailbox role was accepted.
      const author = world.source.makeHab("author"), serder = author.kever!.serder;
      world.hby.db.ends.pin([author.pre, Roles.mailbox, mailbox.host.pre], { allowed: true, name: "" });
      const sigers = author.sign(serder.raw, true) as Siger[];
      return {
        act: () => void world.hby.makeSignedHab("restored", undefined, { serder, sigers }),
        done: mailbox.reached,
      };
    },
  },
  {
    kind: "kel",
    worker: "owners",
    *arrange(world) {
      const { supersede, done } = yield* groupMessageWaiting(world, "ENone");
      return { act: supersede, done };
    },
  },
  {
    kind: "registry",
    worker: "owners",
    *arrange(world) {
      const issuer = world.hby.makeHab("issuer");
      const rip = regcept(issuer.pre, { stamp: makeNowIso8601(new Date(world.clock.now())) });
      issuer.interact({ data: [{ i: rip.said!, s: "0", d: rip.said! }] });
      const { done } = yield* groupMessageWaiting(world, rip.said!);
      return { act: () => world.runtime.reactor.processBytes(rip.raw), done };
    },
  },
  ownersReleasedBy("receipt", function*(world) {
    const { hab, receipt } = yield* witnessedHab(world);
    return () => receipt(hab.kever!.said);
  }),
  ownersReleasedBy("habitat", function*(world) {
    return () => void world.hby.makeHab("later");
  }),
  ownersReleasedBy("signerHeld", function*(world) {
    return () => world.hby.mgr.hold([Signer.random({ code: MtrDex.Ed25519_Seed })]);
  }),
  {
    kind: "kel",
    worker: "results",
    *arrange(world) {
      const { db } = world.hby, remote = world.source.makeHab("remote");
      const done = yield* resultOf(world, { kind: "keySequence", db, pre: remote.pre, sn: 0 });
      return { act: () => accept(world, remote.pre, 0), done };
    },
  },
  {
    kind: "receipt",
    worker: "results",
    *arrange(world) {
      const { hab, receipt } = yield* witnessedHab(world);
      const { db } = world.hby, anchor = { i: hab.pre, s: "0", d: hab.kever!.said };
      hab.interact({ data: [anchor] });
      const said = hab.kever!.said;
      const done = yield* resultOf(world, { kind: "sealingEvent", db, pre: hab.pre, anchor });
      return { act: () => receipt(said), done };
    },
  },
  {
    kind: "endRole",
    worker: "results",
    *arrange(world) {
      const mailbox = yield* mailboxHost(world), hab = world.hby.makeHab("subject");
      const { db } = world.hby, role = Roles.mailbox, eid = mailbox.host.pre;
      const done = yield* resultOf(world, { kind: "endpointRole", db, cid: hab.pre, role, eid, want: "authorized" });
      return { act: () => mailbox.authorize(hab), done };
    },
  },
  {
    kind: "exn",
    worker: "results",
    *arrange(world) {
      const { signer, words, answer } = yield* challengeOpen(world);
      const done = yield* resultOf(world, { kind: "challenge", db: world.hby.db, signer, words });
      return { act: answer, done };
    },
  },
  {
    kind: "registry",
    worker: "results",
    *arrange(world) {
      const { issuer, rip, accept: acceptEvent } = anchoredRegistry(world);
      const regid = rip.said!, anchor = { pre: issuer.pre, sn: 1, said: issuer.kever!.said };
      const { db } = world.hby, { store } = world.runtime.acdc!;
      const ref = { regid, sn: 0, said: regid, anchor };
      const done = yield* resultOf(world, { kind: "registryEvent", db, store, ref });
      return { act: acceptEvent, done };
    },
  },
  {
    kind: "root",
    worker: "results",
    bran: "0123456789abcdefghijk",
    *arrange(world) {
      const holder = world.hby.makeHab("holder").pre, { mgr } = world.hby;
      const registry = new Diger({ code: "E", raw: Diger.digest(b("root registry"), "E") }).qb64;
      const done = yield* resultOf(world, { kind: "registryRoot", mgr, holder, registry });
      return {
        act: () =>
          void mgr.putRegistryRoot(holder, registry, new Salter({ code: MtrDex.Salt_128, raw: new Uint8Array(16) })),
        done,
      };
    },
  },
  {
    kind: "credential",
    worker: "results",
    *arrange(world) {
      const deps = { hby: world.hby, reger: world.runtime.vdr!.reger };
      const { save } = acceptableCredential(world);
      const done = yield* resultOf(world, { kind: "ipexArrival", deps, baseline: ipexBaseline(deps) });
      return { act: save, done };
    },
  },
  {
    kind: "mailTaken",
    worker: "results",
    *arrange(world) {
      const { runtime, hby } = world, deps = { hby, reger: runtime.vdr!.reger }, tally = runtime.intake;
      const baseline = ipexBaseline(deps), hasProcessed = withResolvers<void>();
      const batch = { pre: "EMember", messages: [] } as unknown as MailboxPollBatch;
      // What the batch brought is stored already, and the batch is not done.
      const taking = yield* spawn(() => tally.track(batch, () => hasProcessed.operation));
      acceptableCredential(world).save();
      const done = yield* resultOf(world, { kind: "ipexArrival", deps, baseline, tally });
      return {
        *act() {
          hasProcessed.resolve();
          yield* taking;
          hby.db.facts.send({ kind: "mailTaken", pre: batch.pre });
        },
        done,
      };
    },
  },
  {
    kind: "escrowed",
    worker: "results",
    *arrange(world) {
      const delegator = world.hby.makeHab("delegator");
      deliver(world.hby, delegator.pre, 0, world.source);
      const delegate = world.source.makeHab("delegate", undefined, { delpre: delegator.pre });
      const done = yield* resultOf(world, { kind: "pendingDelegation", db: world.hby.db, filter: {} });
      return { act: () => accept(world, delegate.pre, 0), done };
    },
  },
  {
    kind: "delegated",
    worker: "results",
    *arrange(world) {
      const { delegator, delegate, serder } = yield* delegationWaiting(world);
      const anchorer = world.runtime.delegating;
      world.hby.db.dune.pin([delegate.pre, "0"], serder);
      const done = yield* resultOf(world, { kind: "delegation", anchorer, pre: delegate.pre, sn: 0 });
      return {
        *act() {
          yield* approve(world, delegator, serder);
          yield* anchorer.processAllOnce();
        },
        done,
      };
    },
  },
  {
    kind: "oobiEnded",
    worker: "results",
    *arrange(world) {
      const { oobiery } = world.runtime, url = "http://nowhere.test/oobi";
      oobiery.resolve(url);
      const done = yield* resultOf(world, { kind: "oobi", db: world.hby.db, url });
      return { act: () => progressed(oobiery.processOnce()), done };
    },
  },
  {
    kind: "oobi",
    worker: "results",
    *arrange(world) {
      const { db } = world.hby, { authenticator } = world.runtime;
      const cid = world.source.makeHab("known").pre, url = `http://nowhere.test/.well-known/keri/oobi/${cid}`;
      // The OOBI itself was fetched; its authentication is what is left.
      db.mfa.pin(url, { cid, state: "fetched" });
      const done = yield* resultOf(world, { kind: "oobi", db, url });
      return { act: () => progressed(authenticator.processOnce()), done };
    },
  },
  {
    kind: "telPublished",
    worker: "results",
    *arrange(world) {
      const { hab, receipt } = yield* witnessedHab(world), { vdr } = world.runtime, publication = vdr!.publication;
      yield* receipt(hab.kever!.said);
      const regk = vdr!.makeRegistry("registry", hab).regk!, anchored = hab.kever!.said;
      const done = yield* resultOf(world, { kind: "telEvent", publication, pre: regk, sn: 0 });
      return {
        *act() {
          yield* receipt(anchored);
          for (const target of publication.pendingReceipts()) publication.receipted(target);
          for (const target of publication.pendingPublications()) publication.published(target);
        },
        done,
      };
    },
  },
  {
    kind: "groupEvent",
    worker: "results",
    *arrange(world) {
      const { group } = yield* localGroup(world), { counselor } = world.runtime;
      const event = { pre: group.pre, sn: 0, said: group.kever!.said };
      counseled(world, "gpwe", event.pre, event.sn, event.said);
      const done = yield* resultOf(world, { kind: "groupEvent", counselor, event, want: "complete" });
      return {
        // The pass goes on to forward the event, which no delivery worker here ends.
        *act() {
          yield* spawn(() => counselor.processOnce());
        },
        done,
      };
    },
  },
  {
    kind: "kelPublication",
    worker: "results",
    *arrange(world) {
      const mailbox = yield* mailboxHost(world), hab = world.hby.makeHab("subject");
      const publisher = world.runtime.kelPublisher;
      yield* mailbox.locate();
      yield* mailbox.authorize(hab);
      const done = yield* resultOf(world, { kind: "kelPublication", publisher, pre: hab.pre });
      return { act: () => progressed(publisher.processOnce()), done };
    },
  },
  {
    kind: "mailStored",
    worker: "mail",
    hasMailboxes: true,
    *arrange(world) {
      const { mailboxDirector: director } = world.runtime, pre = world.hby.makeHab("reader").pre;
      const reader = director.streamMailbox(pre, { "/reply": 0 }).getReader();
      yield* call(() => reader.read()); // The retry header.
      let isServed = false;
      reader.read().then(({ done }) => isServed = !done);
      return { act: () => void director.publish(pre, "/reply", b("mail")), done: () => isServed };
    },
  },
  toldTo("exn", function*(world) {
    return (yield* challengeOpen(world)).answer;
  }),
  toldTo("registry", function*(world) {
    return anchoredRegistry(world).accept;
  }),
  toldTo("credential", function*(world) {
    return acceptableCredential(world).save;
  }),
];

/** Run one pass of a worker whose result the cell does not need. */
function* progressed(pass: Operation<unknown>): Operation<void> {
  yield* pass;
}

/** The input of `worker` among the receivers the runtime's own table gives `kind`. */
function wiredInput(runtime: AgentRuntime, kind: FactKind, worker: WorkerName): PacketPort<Fact> {
  const inputs: Record<WorkerName, unknown> = {
    responder: runtime.respondant.work,
    escrows: runtime.protocol.work,
    oobis: runtime.oobiery.work,
    auth: runtime.authenticator.work,
    delegation: runtime.delegating.work,
    multisig: runtime.counselor.work,
    tel: runtime.vdr?.publication.work,
    query: runtime.querying.work,
    kram: runtime.kramWork,
    poller: runtime.mailboxPoller.work,
    publisher: runtime.kelPublisher.work,
    owners: runtime.ownerWork,
    results: runtime.results.work,
    mail: runtime.mailboxDirector.mail,
    application: runtime.applicationWork,
  };
  const receivers = factWiring(runtime)[kind] ?? [];
  const input = receivers.find((receiver) => receiver === inputs[worker]);
  assert(input, `factWiring sends ${kind} to ${worker}`);
  return input;
}

/** Run one worker alone, as `runAgentRuntime` spawns it. */
function workerOf(world: World, worker: WorkerName, waiting: Waiting): () => Operation<unknown> {
  const { hby, runtime, clock } = world;
  const tock = PROTOCOL_TOCK_MS;
  const workers: Record<WorkerName, () => Operation<unknown>> = {
    escrows: () => runtime.protocol.escrowDo(clock, tock),
    oobis: () => runtime.oobiery.oobiDo(tock),
    auth: () => runtime.authenticator.authDo(tock),
    delegation: () => runtime.delegating.delegateDo(tock),
    multisig: () => runtime.counselor.counselDo(clock, tock),
    tel: () =>
      telPublicationDo(
        hby,
        runtime.vdr!.publication,
        new Receiptor(hby, runtime.protocol, runtime.http, clock),
        runtime.http,
        clock,
        tock,
      ),
    responder: () => runtime.respondant.respondDo(waiting.signer ?? null, tock),
    query: () => runtime.querying.deliverDo(tock),
    kram: () => kramPruneDo(runtime.protocol.kvy.kramer!, runtime.kramWork, clock, tock),
    poller: () => runtime.mailboxPoller.pollDo(() => {}, tock),
    publisher: () => kelPublisherDo(runtime.kelPublisher, clock, tock),
    owners: () =>
      operationOwnersDo({
        operations: runtime.operations!,
        rootReplicator: runtime.rootReplicator,
        work: runtime.ownerWork,
        clock,
      }, tock),
    results: () => runtime.results.watchDo(),
    // Neither is a loop of the runtime: a stream belongs to its response, and the host runs its own component.
    mail: () => suspend(),
    application: () => suspend(),
  };
  return workers[worker];
}

/** Whether the waiting work moved after the action, with `wiring` as the router's whole table. */
function* moved(cell: Cell, routed: boolean): Operation<boolean> {
  const source = yield* temporaryHabery();
  const mailboxer = cell.hasMailboxes
    ? yield* createMailboxer({ name: crypto.randomUUID(), temp: true })
    : undefined;
  const scene = yield* composeRuntime({ ...cell.options?.(source), mailboxer }, cell.bran);
  const world: World = { ...scene, source };
  const { hby, runtime, clock } = world;
  try {
    const waiting = yield* cell.arrange(world);
    const input = wiredInput(runtime, cell.kind, cell.worker);
    const wiring: FactWiring = routed ? { [cell.kind]: [input] } : {};
    const facts = new Deck<Fact>();
    connectFacts(factPortsOf(runtime), facts);
    yield* spawn(() => factRouterDo(facts, wiring));
    const worker = yield* spawn(workerOf(world, cell.worker, waiting));
    if (!startsItself(cell.worker)) wiredStart(runtime, cell.worker);
    yield* tocks(clock);
    assertEquals(waiting.done(), false, "the work waits before the action");
    const acting = waiting.act();
    if (acting) yield* acting;
    yield* tocks(clock);
    const result = waiting.done();
    yield* worker.halt();
    return result;
  } finally {
    yield* runtime.close();
    if (mailboxer) yield* mailboxer.close(true);
    yield* source.close(true);
    yield* hby.close(true);
  }
}

/** Workers whose own loop gives them their first look. */
function startsItself(worker: WorkerName): boolean {
  const selfStarting: WorkerName[] = ["responder", "query", "poller", "publisher", "owners", "results", "mail"];
  return selfStarting.includes(worker) || worker === "application";
}

/** Give a store worker its one look at rows already stored, as composition does. */
function wiredStart(runtime: AgentRuntime, worker: WorkerName): void {
  const inputs = {
    escrows: runtime.protocol.work,
    oobis: runtime.oobiery.work,
    auth: runtime.authenticator.work,
    delegation: runtime.delegating.work,
    multisig: runtime.counselor.work,
    tel: runtime.vdr!.publication.work,
    kram: runtime.kramWork,
  };
  inputs[worker as keyof typeof inputs].append({ kind: "started" });
}

for (const cell of cells) {
  Deno.test(`a ${cell.kind} fact alone moves the ${cell.worker} worker's waiting work`, async () => {
    await run(function*() {
      assertEquals(yield* moved(cell, true), true, "routed, the action's packet moves it");
      assertEquals(yield* moved(cell, false), false, "unrouted, it stays where it was");
    });
  });
}

Deno.test("a staged fact alone arms the pruner for the staged message's expiry", async () => {
  await run(function*() {
    const receipt = "2026-10-13T12:00:02.000000+00:00";
    for (const routed of [true, false]) {
      const clock = new ManualRuntimeClock(Date.parse(receipt));
      const hby = yield* temporaryHabery();
      const runtime = yield* createAgentRuntime(hby, new FakeRuntimeHttpClient(), clock, { kram: { enabled: true } });
      try {
        const facts = new Deck<Fact>();
        const input = wiredInput(runtime, "staged", "kram");
        connectFacts([hby.db.facts], facts);
        yield* spawn(() => factRouterDo(facts, routed ? { staged: [input] } : {}));
        yield* spawn(() => kramPruneDo(runtime.protocol.kvy.kramer!, runtime.kramWork, clock, PROTOCOL_TOCK_MS));
        runtime.kramWork.append({ kind: "started" });
        yield* tocks(clock);
        const armed = clock.pendingTimers;
        const proofs: Record<string, string> = signatureFixture.proofs;
        const prior = new KeriDispatchEnvelope({
          serder: new SerderKERI({ raw: b(signatureFixture.bodies.prior) }),
          attachmentGroups: [],
          local: false,
          sigers: [new Siger({ qb64: proofs.prior0 })],
        });
        // The sender's inception, which authenticates the staged proof.
        yield* runtime.reactor.processBytes(b(sourceFixture.kel[0]!));
        const staged = stageKram(
          hby.db,
          new KramPolicy(hby.db, { enabled: true, caches: { "~": [1000, 3000, 10000, 60000, 3000, 10000, 60000] } }),
          prior,
          receipt,
        );
        assertEquals(staged.kind, "pending");
        yield* tocks(clock);
        assertEquals(clock.pendingTimers > armed, routed);
      } finally {
        yield* runtime.close();
        yield* hby.close(true);
      }
    }
  });
});
