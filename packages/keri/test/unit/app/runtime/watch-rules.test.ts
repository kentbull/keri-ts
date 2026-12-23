/**
 * One test for each fact of each `WatchRule`: that fact alone ends the wait.
 *
 * Each scene names a watch whose condition is false and the real commit that makes it true. Only the watcher runs, and
 * the runtime's own wiring brings it only the one kind of fact; the wait has no deadline and the clock stands still. So
 * the wait ends only if the owner of the state sends the fact, the wiring gives it to the watcher and the rule names
 * it. The same commit with nothing routed must leave the wait asleep.
 *
 * `scenes` has every kind of watch, and a rule with a fact that has no scene fails the last test.
 */
import { call, ensure, type Operation, run, scoped, spawn, withResolvers } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import { b, Diger, Ilks, MtrDex, Salter, SerderKERI, type Siger } from "../../../../../cesr/mod.ts";
import type { ImportTarget } from "../../../../src/app/credentials/credential-importing.ts";
import { settleDelegationApproval } from "../../../../src/app/identity/delegation-approval.ts";
import { retireIdentifier } from "../../../../src/app/identity/retire-identifier.ts";
import { proposeGroupIpex } from "../../../../src/app/ipex/group-ipex.ts";
import {
  abandonIssuance,
  admitIssuance,
  approveIssuanceExchange,
  type IssuanceOperations,
  proposeIssuance,
} from "../../../../src/app/ipex/issuance.ts";
import { present, PresentationOperations } from "../../../../src/app/ipex/presenting.ts";
import { abandonUnblinding, requestUnblind } from "../../../../src/app/ipex/unblinding-workflow.ts";
import { ipexBaseline } from "../../../../src/app/mailbox/ipex-arrival.ts";
import type { MailboxPollBatch } from "../../../../src/app/mailbox/mailbox-poller.ts";
import { type AgentRuntime, factWiring } from "../../../../src/app/runtime/agent-runtime.ts";
import type { FactWiring } from "../../../../src/app/runtime/fact-router.ts";
import { LAST_ANSWER_WAIT_MS } from "../../../../src/app/runtime/human-wait.ts";
import { type ResultWatch, WATCH_RULES, type WatchKind } from "../../../../src/app/runtime/result-watches.ts";
import type { RuntimeClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { TransIdxSigGroup } from "../../../../src/core/dispatch.ts";
import { HUMAN_WAIT_MS, timestampDueMs } from "../../../../src/core/due.ts";
import { exchange } from "../../../../src/core/exchange/protocol-exchanging.ts";
import type { FactKind } from "../../../../src/core/packets.ts";
import { interact, reply as replyEvent } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { Schemer } from "../../../../src/core/scheming.ts";
import { Credentialer } from "../../../../src/vdr/credentialing.ts";
import {
  composeRuntime,
  elapse,
  routeFacts,
  settle,
  temporaryHabery,
  wiringOnly,
} from "../../../support/packet-runtime.ts";
import type { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";
import {
  accept,
  acceptableCredential,
  anchoredRegistry,
  approve,
  challengeOpen,
  counseled,
  delegationWaiting,
  deliver,
  knownRemote,
  localGroup,
  mailboxHost,
  progressed,
  witnessedHab,
  type World,
} from "../../../support/wiring-world.ts";
import { carry, type GroupPartyWorld, openGroup } from "../ipex/group-ipex-fixtures.ts";
import { completed, consentAll, openWorld, ops as issuanceOf, settled } from "../ipex/group-share-world.ts";
import { deadlineOf, type Party, type Scenario, scenarioOn } from "../ipex/issuance-fixtures.ts";
import { presentationOn, STATES } from "../ipex/unblinding-fixtures.ts";
import {
  learn,
  openScenario,
  peerInteraction,
  proposedByPeer,
  readDeps,
  receive,
} from "../multisig/proposal-fixture.ts";

/** A watch that is not reached, and the commit that reaches it. */
interface Scene {
  readonly watch: ResultWatch;
  readonly act: () => Operation<void> | void;
  /** The runtime whose stores the commit writes to, when it is not the world's. */
  readonly runtime?: AgentRuntime;
  /** The fact itself is the evidence, and no store shows afterwards that the condition was reached. */
  readonly isTransient?: boolean;
}

/** One way a fact of `fact` ends a wait; `about` tells two scenes of the same fact apart. */
interface FactScene {
  readonly fact: FactKind;
  readonly about?: string;
  readonly arrange: (world: World) => Operation<Scene>;
}

/** Passcode that encrypts the world's keeper, which registry roots require. */
const BRAN = "0123456789abcdefghijk";

/** Scenarios with KRAM need a receiver's clock that runs a little ahead of the messages' own, which is real time. */
function aheadOf(clock: ManualRuntimeClock): ManualRuntimeClock {
  clock.advance(Date.now() + 1_000 - clock.now());
  return clock;
}

/** A delegated inception from elsewhere whose delegator is a local identifier, and the request it makes. */
function delegationOf(world: World, delegator: { pre: string }) {
  deliver(world.hby, delegator.pre, 0, world.source);
  const delegate = world.source.makeHab("delegate", undefined, { delpre: delegator.pre });
  const said = delegate.kever!.said;
  return {
    request: { delegate: delegate.pre, delegator: delegator.pre, sn: 0, said, ilk: Ilks.dip },
    seal: { i: delegate.pre, s: "0", d: said },
    arrive: () => accept(world, delegate.pre, 0),
  };
}

/** A mailbox authorized for a local identifier and not told its KEL yet. */
function* owedMailbox(world: World) {
  const mailbox = yield* mailboxHost(world), hab = world.hby.makeHab("subject");
  yield* mailbox.locate();
  yield* mailbox.authorize(hab);
  const { kelPublisher: publisher } = world.runtime;
  return { mailbox, hab, watch: { kind: "kelPublication", publisher, pre: hab.pre } as const };
}

/** A credential of a witnessed issuer whose issuance event is anchored, and neither published nor saved. */
function* issuedCredential(world: World) {
  const { hby, runtime } = world, { hab, receipt } = yield* witnessedHab(world), vdr = runtime.vdr!;
  yield* receipt(hab.kever!.said);
  const schema = new Schemer({ sed: { $id: "", type: "object" } });
  hby.db.schema.pin(schema.said, schema);
  const registry = vdr.makeRegistry("registry", hab);
  yield* receipt(hab.kever!.said);
  const credentialer = new Credentialer(hby, { reger: vdr.reger, vry: vdr.vry });
  const creder = credentialer.create({ registry, schema: schema.said, recipient: hab.pre, data: {} });
  const { seal } = registry.issue(creder);
  return {
    watch: { kind: "issuedCredential", publication: vdr.publication, said: creder.said! } as const,
    save: () => void vdr.vry.processCredential({ creder, ...seal }),
    *publish(): Operation<void> {
      yield* receipt(seal.saider.qb64);
      publishTel(world);
    },
  };
}

/** Finish every TEL event whose anchor has its witness receipts, as the publication worker does. */
function publishTel({ runtime }: World): void {
  const { publication } = runtime.vdr!;
  for (const target of publication.pendingReceipts()) publication.receipted(target);
  for (const target of publication.pendingPublications()) publication.published(target);
}

/** The import of one message, as its rule sees it. */
function importOf({ runtime }: World, target: ImportTarget): ResultWatch {
  return { kind: "credentialImport", protocol: runtime.protocol, reger: runtime.vdr!.reger, targets: [target] };
}

/** Alternate the two sides of an issuance until `done` holds. */
function* exchanging(sides: IssuanceOperations[], done: () => boolean): Operation<void> {
  for (let pass = 0; pass < 40 && !done(); pass++) {
    for (const side of sides) yield* side.processOnce();
  }
}

/** An issuer and a holder, and a Grant that reached the holder. */
function* granted({ clock }: World) {
  const s = yield* scenarioOn(aheadOf(clock)), issuer = s.owner(), holder = s.holderOwner();
  const { grant } = yield* proposeIssuance(issuer, {
    credential: (yield* s.registry(0)).credential(),
    options: { recipient: s.holder.habs[0].pre, message: "Issue" },
  });
  yield* issuer.processOnce();
  return { s, issuer, holder, grant };
}

/** The presentation operations of one party of `s`. */
function presenting({ clock, delivery }: Scenario<RuntimeClock>, { hby, rgy, runtime, receiptor }: Party) {
  const { exc, reactor, protocol } = runtime;
  return new PresentationOperations({
    hby,
    rgy,
    exc,
    receiptor,
    reactor,
    protocol,
    delivery: { deliver: delivery },
    clock,
  });
}

/** An Apply the issuer signed, not delivered yet; `spurn` is the holder's answer to it. */
function* applied({ clock }: World) {
  const s = yield* scenarioOn(aheadOf(clock)), ops = presenting(s, s.issuer), answering = presenting(s, s.holder);
  const [hab] = s.issuer.habs, [holder] = s.holder.habs;
  const { said } = yield* present(ops, {
    verb: "apply",
    hab,
    options: { recipient: holder.pre, message: "a", plan: [] },
  });
  return {
    ops,
    said,
    runtime: s.issuer.runtime,
    holder: s.holder.runtime,
    deliver: () => progressed(ops.processOnce()),
    *spurn(): Operation<void> {
      yield* present(answering, { verb: "spurn", hab: holder, priorSaid: said, message: "no" });
      yield* answering.processOnce();
    },
  };
}

/** A Grant whose registry state its receiver may ask the presenter for, and the receiver's operations. */
function* unblindable({ clock }: World) {
  const f = yield* presentationOn(aheadOf(clock)), grant = f.grant.said!, ops = f.mk(f.observer);
  const request = () => void requestUnblind(ops, grant, { states: STATES });
  return { ops, grant, request, runtime: f.observer.runtime, deadline: () => deadlineOf(f.observer, grant) };
}

/** A two-member group whose first member proposed an Apply; `carry` hands its copy to the second. */
function* proposedInGroup({ clock }: World) {
  const { parties: [one, two], apply } = yield* openGroup(aheadOf(clock));
  yield* proposeGroupIpex(one.ops, { hab: one.group, exn: apply });
  return { one, two, apply, said: apply.said!, publish: () => progressed(one.ops.processOnce()) };
}

/** Hand `serder` with both members' signatures to `party`, as its group's own message arrives. */
function* complete(party: GroupPartyWorld, others: GroupPartyWorld[], serder: SerderKERI): Operation<void> {
  const kever = party.group.kever!;
  const sigers = [party, ...others].flatMap(({ group }) => group.sign(serder.raw, true) as Siger[]);
  const tsg = new TransIdxSigGroup(kever.prefixer, kever.sner, new Diger({ qb64: kever.said }), sigers);
  yield* party.runtime.exc.processEvent({ serder, tsgs: [tsg] });
}

/** Every kind of watch, and a scene for each fact that can end it. */
const scenes: Readonly<Record<WatchKind, readonly FactScene[]>> = {
  oobi: [{
    fact: "oobiEnded",
    *arrange({ hby, runtime: { oobiery } }) {
      const url = "http://nowhere.test/oobi";
      oobiery.resolve(url);
      return { watch: { kind: "oobi", db: hby.db, url }, act: () => progressed(oobiery.processOnce()) };
    },
  }, {
    fact: "oobi",
    *arrange({ hby: { db }, source, runtime: { authenticator } }) {
      const cid = source.makeHab("known").pre, url = `http://nowhere.test/.well-known/keri/oobi/${cid}`;
      // The OOBI itself was fetched; its authentication is what is left.
      db.mfa.pin(url, { cid, state: "fetched" });
      return { watch: { kind: "oobi", db, url }, act: () => progressed(authenticator.processOnce()) };
    },
  }],
  challenge: [{
    fact: "exn",
    *arrange(world) {
      const { signer, words, answer } = yield* challengeOpen(world);
      return { watch: { kind: "challenge", db: world.hby.db, signer, words }, act: answer };
    },
  }],
  pendingDelegation: [{
    fact: "escrowed",
    *arrange(world) {
      const { arrive } = delegationOf(world, world.hby.makeHab("delegator"));
      return { watch: { kind: "pendingDelegation", db: world.hby.db, filter: {} }, act: arrive };
    },
  }],
  delegationAnchor: [{
    fact: "kel",
    about: "of the delegator",
    *arrange(world) {
      const delegator = world.hby.makeHab("delegator"), { request, seal, arrive } = delegationOf(world, delegator);
      yield* arrive();
      return {
        watch: { kind: "delegationAnchor", db: world.hby.db, request },
        act: () => void delegator.interact({ data: [seal] }),
      };
    },
  }, {
    fact: "kel",
    about: "of the delegate",
    *arrange(world) {
      // The anchor lacks its receipts, so only the accepted delegate can end this wait.
      const { hab: delegator } = yield* witnessedHab(world), { request, seal, arrive } = delegationOf(world, delegator);
      yield* arrive();
      delegator.interact({ data: [seal] });
      return {
        watch: { kind: "delegationAnchor", db: world.hby.db, request },
        act: () => settleDelegationApproval(world, request),
      };
    },
  }, {
    fact: "receipt",
    *arrange(world) {
      const { hab: delegator, receipt } = yield* witnessedHab(world);
      const { request, seal, arrive } = delegationOf(world, delegator);
      yield* arrive();
      delegator.interact({ data: [seal] });
      return {
        watch: { kind: "delegationAnchor", db: world.hby.db, request },
        act: () => receipt(delegator.kever!.said),
      };
    },
  }, {
    fact: "escrowed",
    *arrange(world) {
      const delegator = world.hby.makeHab("delegator"), { request, seal, arrive } = delegationOf(world, delegator);
      delegator.interact({ data: [seal] });
      return { watch: { kind: "delegationAnchor", db: world.hby.db, request }, act: arrive };
    },
  }],
  delegationApproval: [{
    fact: "kel",
    about: "of the delegate",
    *arrange(world) {
      const delegator = world.hby.makeHab("delegator"), { request, seal, arrive } = delegationOf(world, delegator);
      yield* arrive();
      delegator.interact({ data: [seal] });
      return {
        watch: { kind: "delegationApproval", db: world.hby.db, request },
        act: () => settleDelegationApproval(world, request),
      };
    },
  }, {
    fact: "kel",
    about: "of the delegator",
    *arrange(world) {
      const { delegator, delegate, serder } = yield* delegationWaiting(world), { db } = world.hby;
      const request = { delegate: delegate.pre, delegator: delegator.pre, sn: 0, said: serder.said!, ilk: Ilks.dip };
      return {
        watch: { kind: "delegationApproval", db, request },
        act: () => approve(world, delegator, serder),
      };
    },
  }],
  delegation: [{
    fact: "delegationAdvanced",
    *arrange(world) {
      const { delegator, delegate, serder } = yield* delegationWaiting(world), { delegating: anchorer } = world.runtime;
      world.hby.db.dune.pin([delegate.pre, "0"], serder);
      return {
        watch: { kind: "delegation", anchorer, pre: delegate.pre, sn: 0 },
        *act() {
          yield* approve(world, delegator, serder);
          yield* anchorer.processAllOnce();
        },
      };
    },
  }, {
    fact: "delegationEnded",
    *arrange(world) {
      const { delegate, serder } = yield* delegationWaiting(world), { delegating: anchorer } = world.runtime;
      anchorer.begin(serder, { communicationHab: world.hby.makeHab("proxy") });
      // The request went out; the workflow waits for the delegator's anchor.
      world.hby.db.dpwe.rem([delegate.pre, "0"]);
      world.hby.db.dune.pin([delegate.pre, "0"], serder);
      return {
        watch: { kind: "delegation", anchorer, pre: delegate.pre, sn: 0 },
        // The workflow is over once it has asked a last time after its limit; the watch itself knows no time.
        *act() {
          yield* elapse(world.clock, HUMAN_WAIT_MS);
          yield* anchorer.processAllOnce();
          yield* elapse(world.clock, LAST_ANSWER_WAIT_MS);
          yield* anchorer.processAllOnce();
        },
      };
    },
  }],
  endpointRole: [{
    fact: "endRole",
    *arrange(world) {
      const mailbox = yield* mailboxHost(world), hab = world.hby.makeHab("subject"), { db } = world.hby;
      const role = Roles.mailbox, eid = mailbox.host.pre;
      return {
        watch: { kind: "endpointRole", db, cid: hab.pre, role, eid, want: "authorized" },
        act: () => mailbox.authorize(hab),
      };
    },
  }],
  kelPublication: [{
    fact: "kelPublication",
    *arrange(world) {
      const { watch } = yield* owedMailbox(world);
      return { watch, act: () => progressed(watch.publisher.processOnce()) };
    },
  }, {
    fact: "endRole",
    *arrange(world) {
      const { mailbox, hab, watch } = yield* owedMailbox(world);
      const withdrawal = hab.makeEndRole(mailbox.host.pre, Roles.mailbox, false);
      return { watch, act: () => world.runtime.reactor.processBytes(withdrawal) };
    },
  }, {
    fact: "habitat",
    *arrange(world) {
      const { hab, watch } = yield* owedMailbox(world);
      return { watch, act: () => void retireIdentifier(world.runtime, hab.pre) };
    },
  }],
  keySequence: [{
    fact: "kel",
    *arrange(world) {
      const { db } = world.hby, { pre } = world.source.makeHab("remote");
      return { watch: { kind: "keySequence", db, pre, sn: 0 }, act: () => accept(world, pre, 0) };
    },
  }],
  keyStateNotice: [{
    fact: "keyStateNotice",
    *arrange(world) {
      const remote = yield* knownRemote(world);
      const notice = replyEvent(`/ksn/${remote.pre}`, remote.kever!.state().asDict());
      return {
        watch: { kind: "keyStateNotice", pre: remote.pre },
        act: () => world.runtime.reactor.processBytes(remote.endorse(notice, { pipelined: false })),
        isTransient: true,
      };
    },
  }],
  sealingEvent: [{
    fact: "kel",
    *arrange(world) {
      const remote = yield* knownRemote(world), anchor = { i: remote.pre, s: "0", d: remote.kever!.said };
      remote.interact({ data: [anchor] });
      return {
        watch: { kind: "sealingEvent", db: world.hby.db, pre: remote.pre, anchor },
        act: () => accept(world, remote.pre, 1),
      };
    },
  }, {
    fact: "receipt",
    *arrange(world) {
      const { hab, receipt } = yield* witnessedHab(world), anchor = { i: hab.pre, s: "0", d: hab.kever!.said };
      hab.interact({ data: [anchor] });
      return {
        watch: { kind: "sealingEvent", db: world.hby.db, pre: hab.pre, anchor },
        act: () => receipt(hab.kever!.said),
      };
    },
  }],
  groupEvent: [{
    fact: "groupEvent",
    *arrange(world) {
      const { group } = yield* localGroup(world), { counselor } = world.runtime;
      const event = { pre: group.pre, sn: 0, said: group.kever!.said };
      counseled(world, "gpwe", event.pre, event.sn, event.said);
      return {
        watch: { kind: "groupEvent", counselor, event, want: "complete" },
        // The pass goes on to forward the event, which no delivery worker here ends.
        *act() {
          yield* spawn(() => counselor.processOnce());
        },
      };
    },
  }, {
    fact: "kel",
    *arrange(world) {
      const { group, remoteInteraction } = yield* localGroup(world), { counselor } = world.runtime;
      remoteInteraction();
      const event = { pre: group.pre, sn: 1, said: world.source.db.kels.getLast(group.pre, 1)! };
      counseled(world, "gpse", event.pre, event.sn, event.said);
      return {
        watch: { kind: "groupEvent", counselor, event, want: "accepted" },
        act: () => deliver(world.source, group.pre, 1, world.hby),
      };
    },
  }],
  groupProposal: [{
    fact: "exn",
    *arrange() {
      const s = yield* openScenario("2");
      return {
        watch: { kind: "groupProposal", deps: readDeps(s), offer: { skipped: new Set() } },
        act: () => progressed(peerInteraction(s, [])),
        runtime: s.runtime,
      };
    },
  }, {
    fact: "kel",
    *arrange() {
      const s = yield* openScenario("2"), { kever } = s.right.habs.get(s.group)!;
      const serder = interact(s.group, kever!.said, 1, [], { version: kever!.serder.pvrsn });
      const [mine, theirs] = [s.left, s.right].map((hby) => hby.habs.get(s.group)!.sign(serder.raw, true) as Siger[]);
      yield* proposedByPeer(s, { serder, sigers: theirs });
      for (const [hab, other] of [[s.alice, s.right], [s.bob, s.left]] as const) {
        hab.rotate();
        yield* call(() => learn(other, hab));
      }
      const terms = { isith: "2", nsith: "2", toad: 0 };
      const [rotation, copy] = [s.left, s.right].map((hby) => hby.rotateGroupHab("group", s.mids, s.mids, terms));
      const wire = messagize(rotation.serder, { sigers: [...rotation.sigers, ...copy.sigers] });
      // Both signed the proposed event, so this member has nothing left to approve.
      yield* receive(s, messagize(serder, { sigers: [...mine, ...theirs] }));
      return {
        watch: { kind: "groupProposal", deps: readDeps(s), offer: { skipped: new Set() } },
        // A recovery rotation in the event's place.
        act: () => receive(s, wire),
        runtime: s.runtime,
      };
    },
  }],
  rejoin: [{
    fact: "oobiEnded",
    *arrange(world) {
      const { member, group } = yield* localGroup(world),
        { oobiery } = world.runtime,
        oobi = "http://nowhere.test/oobi";
      oobiery.resolve(oobi);
      return {
        watch: { kind: "rejoin", db: world.hby.db, oobi, group: group.pre, member: member.pre },
        act: () => progressed(oobiery.processOnce()),
      };
    },
  }, {
    fact: "oobi",
    *arrange(world) {
      const { member, group } = yield* localGroup(world), { db } = world.hby;
      const oobi = `http://nowhere.test/.well-known/keri/oobi/${group.pre}`;
      db.mfa.pin(oobi, { cid: group.pre, state: "fetched" });
      return {
        watch: { kind: "rejoin", db, oobi, group: group.pre, member: member.pre },
        act: () => progressed(world.runtime.authenticator.processOnce()),
      };
    },
  }, {
    fact: "kel",
    *arrange(world) {
      const { hby, source } = world, member = hby.makeHab("member"), other = source.makeHab("other");
      deliver(source, other.pre, 0, hby);
      deliver(hby, member.pre, 0, source);
      const members = [member.pre, other.pre], oobi = "http://known.test/oobi";
      const { pre } = source.makeGroupHab("group", other, members, members, undefined, { isith: "1", toad: 0 }).hab;
      hby.db.roobi.pin(oobi, { state: "resolved" });
      return {
        watch: { kind: "rejoin", db: hby.db, oobi, group: pre, member: member.pre },
        act: () => deliver(source, pre, 0, hby),
      };
    },
  }],
  telEvent: [{
    fact: "telPublished",
    *arrange(world) {
      const { hab, receipt } = yield* witnessedHab(world), { vdr } = world.runtime, { publication } = vdr!;
      yield* receipt(hab.kever!.said);
      const pre = vdr!.makeRegistry("registry", hab).regk!, anchored = hab.kever!.said;
      return {
        watch: { kind: "telEvent", publication, pre, sn: 0 },
        *act() {
          yield* receipt(anchored);
          publishTel(world);
        },
      };
    },
  }],
  issuedCredential: [{
    fact: "telPublished",
    *arrange(world) {
      const { watch, save, publish } = yield* issuedCredential(world);
      save();
      return { watch, act: publish };
    },
  }, {
    fact: "credential",
    *arrange(world) {
      const { watch, save, publish } = yield* issuedCredential(world);
      yield* publish();
      return { watch, act: save };
    },
  }],
  registryEvent: [{
    fact: "registry",
    *arrange(world) {
      const { issuer, rip, accept: acceptEvent } = anchoredRegistry(world), regid = rip.said!;
      const ref = { regid, sn: 0, said: regid, anchor: { pre: issuer.pre, sn: 1, said: issuer.kever!.said } };
      const { store } = world.runtime.acdc!;
      return { watch: { kind: "registryEvent", db: world.hby.db, store, ref }, act: acceptEvent };
    },
  }],
  registryRoot: [{
    fact: "registryRoot",
    *arrange({ hby }) {
      const holder = hby.makeHab("holder").pre, { mgr } = hby;
      const registry = new Diger({ code: "E", raw: Diger.digest(b("root registry"), "E") }).qb64;
      const root = new Salter({ code: MtrDex.Salt_128, raw: new Uint8Array(16) });
      return {
        watch: { kind: "registryRoot", mgr, holder, registry },
        act: () => void mgr.putRegistryRoot(holder, registry, root),
      };
    },
  }],
  credentialImport: [{
    fact: "kel",
    *arrange(world) {
      const { pre, kever } = world.source.makeHab("remote");
      return {
        watch: importOf(world, { ilk: Ilks.icp, said: kever!.said, pre, sn: 0 }),
        act: () => accept(world, pre, 0),
      };
    },
  }, {
    fact: "registry",
    *arrange(world) {
      const { rip, accept: acceptEvent } = anchoredRegistry(world), said = rip.said!;
      return { watch: importOf(world, { ilk: Ilks.rip, said, regid: said, sn: 0 }), act: acceptEvent };
    },
  }, {
    fact: "credential",
    *arrange(world) {
      const { said, save } = acceptableCredential(world);
      return { watch: importOf(world, { ilk: null, said, savedBefore: false }), act: save };
    },
  }, {
    fact: "exn",
    *arrange(world) {
      const { said, answer } = yield* challengeOpen(world);
      return { watch: importOf(world, { ilk: Ilks.exn, said, answers: null }), act: answer };
    },
  }],
  issuance: [{
    fact: "registryRoot",
    *arrange() {
      const shared = yield* openWorld({ members: ["ia"] }, { members: ["ha", "hb"] }), [, hb] = shared.holders;
      const grant = yield* consentAll(shared);
      yield* completed(shared, grant);
      yield* settled(shared);
      yield* hb.host!.halt();
      // As at a member that accepted the Grant by another member's proof, before its copy of the root came.
      const { mgr } = hb.hab, holds = mgr.hasRegistryRoot.bind(mgr);
      mgr.hasRegistryRoot = () => false;
      return {
        watch: { kind: "issuance", ops: issuanceOf(hb), grant, want: "admit" },
        act() {
          mgr.hasRegistryRoot = holds;
          mgr.facts.send({ kind: "registryRoot", aid: hb.hab.pre! });
        },
        runtime: hb.runtime,
      };
    },
  }, {
    fact: "issuance",
    *arrange(world) {
      const { s, issuer: ops, grant } = yield* granted(world);
      return {
        watch: { kind: "issuance", ops, grant, want: "ended" },
        act: () => abandonIssuance(ops, grant),
        runtime: s.issuer.runtime,
      };
    },
  }, {
    fact: "exn",
    *arrange(world) {
      const { s, issuer, holder: ops, grant } = yield* granted(world);
      approveIssuanceExchange(ops, grant);
      yield* exchanging([ops, issuer], () => s.holder.runtime.exc.complete(grant));
      return {
        // The operation is over; the stored Admit is what completes the Grant.
        watch: { kind: "issuance", ops: s.holderOwner(), grant, want: "ended" },
        *act() {
          aheadOf(world.clock); // a slow machine has used up the lead by now
          yield* admitIssuance(ops.deps, grant);
        },
        runtime: s.holder.runtime,
      };
    },
  }],
  presentation: [{
    fact: "presentation",
    *arrange(world) {
      const { ops, said, deliver: send, runtime } = yield* applied(world);
      return { watch: { kind: "presentation", ops, said, want: "delivered" }, act: send, runtime };
    },
  }, {
    fact: "exn",
    *arrange(world) {
      const { ops, said, deliver: send, spurn, runtime } = yield* applied(world);
      yield* send();
      return { watch: { kind: "presentation", ops, said, want: "answered" }, act: spurn, runtime };
    },
  }],
  unblinding: [{
    fact: "unblinding",
    *arrange(world) {
      const { ops, grant, request, runtime } = yield* unblindable(world);
      request();
      return {
        watch: { kind: "unblinding", ops, grant, role: "requester" },
        act: () => abandonUnblinding(ops, grant),
        runtime,
      };
    },
  }],
  unblindingBegun: [{
    fact: "unblinding",
    *arrange(world) {
      const { ops, grant, request, runtime } = yield* unblindable(world);
      return { watch: { kind: "unblindingBegun", ops, grant }, act: request, runtime };
    },
  }],
  ipexExchange: [{
    fact: "exn",
    *arrange(world) {
      const { said, deliver: send, spurn, runtime } = yield* applied(world);
      yield* send();
      const deps = { hby: runtime.hby, reger: runtime.vdr!.reger };
      return { watch: { kind: "ipexExchange", deps, said, until: "replied" }, act: spurn, runtime };
    },
  }, {
    fact: "credential",
    *arrange(world) {
      const { said: credential, save } = acceptableCredential(world), { hby } = world;
      const [{ sad }] = exchange("/ipex/grant", {}, { sender: hby.makeHab("sender").pre });
      const grant = new SerderKERI({ sad: { ...sad, d: "", e: { acdc: { d: credential } } }, makify: true });
      hby.db.exns.pin([grant.said!], grant);
      const deps = { hby, reger: world.runtime.vdr!.reger };
      return { watch: { kind: "ipexExchange", deps, said: grant.said!, until: "credential-saved" }, act: save };
    },
  }],
  ipexArrival: [{
    fact: "exn",
    *arrange(world) {
      const { deliver: send, holder: runtime } = yield* applied(world);
      const deps = { hby: runtime.hby, reger: runtime.vdr!.reger };
      return { watch: { kind: "ipexArrival", deps, baseline: ipexBaseline(deps) }, act: send, runtime };
    },
  }, {
    fact: "credential",
    *arrange(world) {
      const deps = { hby: world.hby, reger: world.runtime.vdr!.reger }, { save } = acceptableCredential(world);
      return { watch: { kind: "ipexArrival", deps, baseline: ipexBaseline(deps) }, act: save };
    },
  }, {
    fact: "mailTaken",
    *arrange(world) {
      const { runtime, hby } = world, deps = { hby, reger: runtime.vdr!.reger }, { intake: tally } = runtime;
      const baseline = ipexBaseline(deps), hasProcessed = withResolvers<void>();
      const batch = { pre: "EMember", messages: [] } as unknown as MailboxPollBatch;
      // What the batch brought is stored already, and the batch is not done.
      const taking = yield* spawn(() => tally.track(batch, () => hasProcessed.operation));
      acceptableCredential(world).save();
      return {
        watch: { kind: "ipexArrival", deps, baseline, tally },
        *act() {
          hasProcessed.resolve();
          yield* taking;
          hby.db.facts.send({ kind: "mailTaken", pre: batch.pre });
        },
      };
    },
  }],
  groupIpex: [{
    fact: "groupIpex",
    *arrange(world) {
      const { one: { ops, runtime }, said, publish } = yield* proposedInGroup(world);
      return { watch: { kind: "groupIpex", ops, said, want: "published" }, act: publish, runtime };
    },
  }, {
    fact: "exn",
    *arrange(world) {
      const { one, two, apply, said, publish } = yield* proposedInGroup(world);
      yield* publish();
      yield* carry(one, two);
      return {
        watch: { kind: "groupIpex", ops: two.ops, said, want: "ended" },
        act: () => complete(two, [one], apply),
        runtime: two.runtime,
      };
    },
  }],
  groupIpexApproval: [{
    fact: "exn",
    *arrange(world) {
      const { one, two: { hby, runtime }, two, said, publish } = yield* proposedInGroup(world);
      yield* publish();
      return {
        watch: { kind: "groupIpexApproval", protocol: runtime.protocol, db: hby.db, said, seen: 0 },
        act: () => carry(one, two),
        runtime,
      };
    },
  }],
  multisigIpexProposal: [{
    fact: "exn",
    *arrange(world) {
      const { one, two, publish } = yield* proposedInGroup(world);
      yield* publish();
      return {
        watch: { kind: "multisigIpexProposal", db: two.hby.db },
        act: () => carry(one, two),
        runtime: two.runtime,
      };
    },
  }],
};

/** The runtime's own wiring of `fact`, cut down to the result watcher. */
function wiringOf(runtime: AgentRuntime, fact: FactKind): FactWiring {
  const receivers = factWiring(runtime)[fact].filter((receiver) => receiver === runtime.results.work);
  assertEquals(receivers.length, 1, `factWiring sends ${fact} to the result watcher`);
  return wiringOnly({ [fact]: receivers });
}

/** Compose a world and hold its scene until the scope ends. */
function* staged(arrange: FactScene["arrange"]) {
  const source = yield* temporaryHabery();
  yield* ensure(() => source.close(true));
  const world: World = { ...(yield* composeRuntime(undefined, BRAN)), source };
  yield* ensure(() => world.hby.close(true));
  yield* ensure(() => world.runtime.close());
  const { watch, act, runtime = world.runtime, isTransient = false } = yield* arrange(world);
  return { clock: world.clock, watch, act, runtime, isTransient };
}

/** Wait for `watch` with no deadline, so only the watcher can end it; the result is whether it has. */
function* waitedOn({ results }: AgentRuntime, watch: ResultWatch): Operation<() => boolean> {
  let isOver = false;
  yield* spawn(function*() {
    yield* results.wait(watch, null);
    isOver = true;
  });
  yield* settle();
  return () => isOver;
}

/** Whether the scene's commit ends the wait, with its fact routed to the watcher or with nothing routed. */
function* settles({ fact, arrange }: FactScene, routed: boolean): Operation<boolean> {
  return yield* scoped(function*() {
    const { watch, act, runtime, isTransient } = yield* staged(arrange);
    yield* routeFacts(runtime, routed ? wiringOf(runtime, fact) : wiringOnly());
    yield* spawn(() => runtime.results.watchDo());
    const isOver = yield* waitedOn(runtime, watch);
    assertEquals(isOver(), false, "the condition is false before the commit");
    const acting = act();
    if (acting) yield* acting;
    yield* settle();
    if (!routed) {
      const { isReached } = WATCH_RULES[watch.kind].read(watch as never);
      assertEquals(isReached, !isTransient, "the commit makes the condition true");
    }
    return isOver();
  });
}

for (const [kind, ofKind] of Object.entries(scenes)) {
  for (const scene of ofKind) {
    Deno.test(`${kind}: the ${scene.fact} fact ${scene.about ? `${scene.about} ` : ""}alone ends the wait`, async () => {
      await run(function*() {
        assertEquals(yield* settles(scene, true), true, "routed, the commit's fact ends it");
        assertEquals(yield* settles(scene, false), false, "unrouted, it sleeps on");
      });
    });
  }
}

Deno.test("every fact a rule names has a scene", () => {
  for (const kind of Object.keys(scenes) as WatchKind[]) {
    const facts = new Set(scenes[kind].map(({ fact }) => fact));
    assertEquals([...facts].sort(), Object.keys(WATCH_RULES[kind].wakes).sort(), kind);
  }
});

/** Scenes whose status changes at the Grant's stored deadline, with no commit and so no fact. */
const deadlines: Record<
  string,
  (world: World) => Operation<{ watch: ResultWatch; at: string; runtime: AgentRuntime }>
> = {
  *issuance(world) {
    const { s, holder: ops, grant } = yield* granted(world), { runtime } = s.holder;
    return { watch: { kind: "issuance", ops, grant, want: "ended" }, at: deadlineOf(s.holder, grant), runtime };
  },
  *unblinding(world) {
    const { ops, grant, request, runtime, deadline } = yield* unblindable(world);
    request();
    return { watch: { kind: "unblinding", ops, grant, role: "requester" }, at: deadline(), runtime };
  },
};

for (const [kind, arrange] of Object.entries(deadlines)) {
  Deno.test(`${kind}: the wait ends at the stored deadline with no fact at all`, async () => {
    await run(function*() {
      let at = "";
      const { clock, watch, runtime } = yield* staged(function*(world) {
        const scene = yield* arrange(world);
        at = scene.at;
        return { ...scene, act: () => {} };
      });
      yield* spawn(() => runtime.results.watchDo());
      const isOver = yield* waitedOn(runtime, watch);
      const left = timestampDueMs(at)! - clock.now();
      yield* elapse(clock, left - 1);
      assertEquals(isOver(), false, "one millisecond before the deadline");
      yield* elapse(clock, 1);
      assertEquals(isOver(), true);
    });
  });
}

Deno.test("kelPublication: a wait goes on until every mailbox was told", async () => {
  await run(function*() {
    const { runtime, watch, act } = yield* staged(function*(world) {
      const { hab, watch } = yield* owedMailbox(world), second = world.source.makeHab("second");
      yield* accept(world, second.pre, 0);
      // The second mailbox has no address yet, so one pass can only tell the first.
      yield* world.runtime.reactor.processBytes(hab.makeEndRole(second.pre, Roles.mailbox, true));
      return { watch, act: () => progressed(watch.publisher.processOnce()) };
    });
    yield* routeFacts(runtime, wiringOf(runtime, "kelPublication"));
    yield* spawn(() => runtime.results.watchDo());
    const isOver = yield* waitedOn(runtime, watch), acting = act();
    if (acting) yield* acting;
    yield* settle();
    assertEquals(isOver(), false);
  });
});
