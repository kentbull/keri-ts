/** Blinded registry updates of a group: what a proposal brings, and what a member checks before it signs. */
import { concatBytes, makeBlindState, MtrDex, parseBytes, Salter, type SerderACDC, Verfer } from "cesr-ts";
import { call, type Operation, run } from "effection";
import { assert, assertEquals, assertInstanceOf, assertNotEquals, assertRejects } from "jsr:@std/assert";
import { acdcmap, blindate, regcept } from "../../../../src/acdc/messaging.ts";
import { MemberKeyUnsupportedError } from "../../../../src/acdc/salt-sealing.ts";
import { BlindUpdateRefused } from "../../../../src/app/multisig/blind-approval.ts";
import { approveAcdcV2Registry } from "../../../../src/app/multisig/multisig-workflows.ts";
import { approveGroupProposal } from "../../../../src/app/multisig/proposals.ts";
import { proposeRegistryEvent, type RegistryEventResult } from "../../../../src/app/multisig/proposing.ts";
import type { AgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { exchange } from "../../../../src/core/protocol-eventing.ts";
import { prepareNests, publishNests } from "../../../../src/db/exchange/exchange-nests.ts";
import { exchangesThroughStream } from "../../../support/poster-substitution.ts";
import { depsFor, type Pair, pair } from "./registry-fixture.ts";

const BRAN = "BlindApprovalPasscode";

/** One member's keystore, runtime, and what it published and has not been passed on. */
interface Member {
  hby: Pair["left"];
  runtime: AgentRuntime;
  deps: ReturnType<typeof depsFor>;
  out: Uint8Array[];
}

interface Scene {
  p: Pair;
  alice: Member;
  bob: Member;
  registry: string;
  rip: SerderACDC;
  credential: SerderACDC;
}

function member(hby: Pair["left"], runtime: AgentRuntime): Member {
  const deps = depsFor(hby, runtime, []), out: Uint8Array[] = [];
  exchangesThroughStream(runtime.postman);
  runtime.postman.sendStream =
    ((evt: { msgs: Uint8Array[] }) => (out.push(...evt.msgs), { ...evt, kin: "msg", outcomes: null })) as never;
  return { hby, runtime, deps, out };
}

/** Give one member what the other published, and return the SAIDs of the wrappers. */
function* pass(from: Member, to: Member): Operation<string[]> {
  const wires = from.out.splice(0);
  for (const wire of wires) yield* to.runtime.reactor.processBytes(wire);
  yield* to.runtime.protocol.processEscrowsOnce();
  return wires.map((wire) => parseBytes(wire)[0].body.said!);
}

/** A group registry both members have, and a credential both approved in an exchange. */
function* scene(body: (s: Scene) => Operation<void>): Operation<void> {
  yield* pair("2", function*(p) {
    const alice = member(p.left, p.receiver), bob = member(p.right, p.sender), rip = regcept(p.group.pre);
    yield* agreed({ p, alice, bob }, yield* proposeRegistryEvent(alice.deps, p.group, rip));
    const attribute = { d: "", i: p.alice.pre, role: "holder" };
    const credential = acdcmap(p.group.pre, { regid: rip.said!, attribute });
    for (const { hby } of [alice, bob]) yield* approve(hby, p, credential);
    yield* body({ p, alice, bob, registry: rip.said!, rip, credential });
  }, BRAN);
}

/** Bob approves what Alice proposed, and both have both signatures. */
function* agreed({ alice, bob }: Pick<Scene, "p" | "alice" | "bob">, proposed: RegistryEventResult): Operation<void> {
  yield* pass(alice, bob);
  yield* approveGroupProposal(bob.deps, proposed.said);
  yield* pass(bob, alice);
}

/** The Grant approval as it is stored: it nests the credential. */
function* approve(hby: Pair["left"], p: Pair, credential: SerderACDC): Operation<void> {
  const grant = exchange("/ipex/grant", { sender: p.group.pre, attributes: { m: "" } });
  hby.db.exns.put([grant.said!], grant);
  const child = { body: credential, attachments: [], gvrsn: credential.gvrsn! };
  const nests = yield* call(() => prepareNests([child]));
  hby.db.transaction(() => publishNests(hby.db, grant.said!, nests));
}

/** The `salts` of a wrapper on the wire. */
function saltsOf(wire: Uint8Array): string[] | undefined {
  return (parseBytes(wire)[0].body.ked!.a as { salts?: string[] }).salts;
}

function rootOf({ hby }: Member, s: Scene): string | undefined {
  return hby.mgr.getRegistryRoot(s.p.group.pre, s.registry)?.qb64;
}

const root = () => new Salter({ raw: crypto.getRandomValues(new Uint8Array(16)), code: MtrDex.Salt_128 });

/** The blinded update `sn` of the registry that says `state`. */
function update(
  s: Scene,
  salt: Salter,
  sn: number,
  state: string,
  prior: string,
  credential = s.credential,
): SerderACDC {
  const opening = makeBlindState({ salt: salt.qb64, sn, acdc: credential.said!, state });
  return blindate(s.registry, prior, opening.d.nonce, { sn });
}

/** Alice holds a root and proposes the credential's issue. */
function* issue(s: Scene, salt = root()): Operation<[SerderACDC, RegistryEventResult]> {
  s.alice.hby.mgr.putRegistryRoot(s.p.group.pre, s.registry, salt);
  const bup = update(s, salt, 1, "issued", s.rip.said!);
  return [bup, yield* proposeRegistryEvent(s.alice.deps, s.p.group, bup)];
}

function* refused(s: Scene, who: Member, said: string): Operation<string> {
  const error = yield* call(() =>
    assertRejects(() => run(() => approveGroupProposal(who.deps, said)), BlindUpdateRefused)
  );
  assertEquals(error.registry, s.registry);
  assertEquals(who.out, [], "nothing was signed or sent");
  return error.reason;
}

Deno.test("the first blinded update brings its root, and a member that signs it keeps the same root", async () => {
  await run(function*() {
    yield* scene(function*(s) {
      const [bup, proposed] = yield* issue(s);
      const salts = saltsOf(s.alice.out[0])!;
      assertEquals(salts.length, 2, "one for each member");
      yield* pass(s.alice, s.bob);
      yield* approveGroupProposal(s.bob.deps, proposed.said);
      assertEquals(rootOf(s.bob, s), rootOf(s.alice, s));
      assertEquals(saltsOf(s.bob.out[0]), salts, "a member that signs passes the salts on");
      yield* pass(s.bob, s.alice);
      for (const { runtime } of [s.alice, s.bob]) {
        const { store } = runtime.acdc!;
        assertEquals(store.headEvent(s.registry)?.said, bup.said);
        assertEquals(store.opening(bup.said!), null, "a blinded state is not published");
        for (const { pre } of [s.p.alice, s.p.bob]) {
          assert(runtime.registryRoot!.signedWithSalts(s.registry, pre), "a member that signed is owed no copy");
        }
      }
    });
  });
});

Deno.test("any member proposes a later update, which brings no salt and is read with the root each holds", async () => {
  await run(function*() {
    yield* scene(function*(s) {
      const salt = root(), [bup, proposed] = yield* issue(s, salt);
      yield* agreed(s, proposed);
      const revocation = update(s, salt, 2, "revoked", bup.said!);
      const later = yield* proposeRegistryEvent(s.bob.deps, s.bob.hby.habs.get(s.p.group.pre)!, revocation);
      assertEquals(saltsOf(s.bob.out[0]), undefined);
      yield* pass(s.bob, s.alice);
      yield* approveGroupProposal(s.alice.deps, later.said);
      yield* pass(s.alice, s.bob);
      assertEquals(s.bob.runtime.acdc!.store.headEvent(s.registry)?.said, revocation.said);
    });
  });
});

Deno.test("a member signs no update it cannot read", async (t) => {
  await t.step("saltMissing: it has no root and none came", () =>
    run(() =>
      scene(function*(s) {
        const salt = root(), bup = update(s, salt, 1, "issued", s.rip.said!);
        s.alice.hby.mgr.putRegistryRoot(s.p.group.pre, s.registry, salt);
        const [wrapper, foot] = yield* approveAcdcV2Registry(s.p.left, s.p.receiver.protocol, s.p.group, bup);
        yield* s.bob.runtime.reactor.processBytes(concatBytes(wrapper.raw, foot));
        assertEquals(yield* refused(s, s.bob, wrapper.said!), "saltMissing");
      })
    ));
  await t.step("saltUnopenable: the salts are sealed to keys it no longer has", () =>
    run(() =>
      scene(function*(s) {
        const [, proposed] = yield* issue(s);
        yield* pass(s.alice, s.bob);
        const { mgr } = s.bob.hby, open = mgr.open.bind(mgr);
        mgr.open = () => null;
        assertEquals(yield* refused(s, s.bob, proposed.said), "saltUnopenable");
        mgr.open = open;
        assertEquals(rootOf(s.bob, s), undefined);
      })
    ));
  await t.step("updateMismatch: the update is about a credential it never saw", () =>
    run(() =>
      scene(function*(s) {
        const salt = root(), attribute = { d: "", i: s.p.bob.pre, role: "other" };
        const other = acdcmap(s.p.group.pre, { regid: s.registry, attribute });
        yield* approve(s.alice.hby, s.p, other);
        s.alice.hby.mgr.putRegistryRoot(s.p.group.pre, s.registry, salt);
        const bup = update(s, salt, 1, "issued", s.rip.said!, other);
        const proposed = yield* proposeRegistryEvent(s.alice.deps, s.p.group, bup);
        yield* pass(s.alice, s.bob);
        assertEquals(yield* refused(s, s.bob, proposed.said), "updateMismatch");
        assertEquals(rootOf(s.bob, s), undefined, "a root it does not use is not kept");
      })
    ));
});

Deno.test("an opening that comes with a blinded update is not published", async () => {
  await run(function*() {
    yield* scene(function*(s) {
      const salt = root(), group = s.p.group.pre;
      s.alice.hby.mgr.putRegistryRoot(group, s.registry, salt);
      const opening = makeBlindState({ salt: salt.qb64, sn: 1, acdc: s.credential.said!, state: "issued" });
      const bup = blindate(s.registry, s.rip.said!, opening.d.nonce, { sn: 1 });
      const [wrapper, foot] = yield* approveAcdcV2Registry(s.p.left, s.p.receiver.protocol, s.p.group, bup, {
        opening,
      });
      s.bob.hby.mgr.putRegistryRoot(group, s.registry, salt);
      yield* s.bob.runtime.reactor.processBytes(concatBytes(wrapper.raw, foot));
      yield* approveGroupProposal(s.bob.deps, wrapper.said!);
      const { store } = s.bob.runtime.acdc!;
      assertEquals(store.headEvent(s.registry)?.said, bup.said);
      assertEquals(store.opening(bup.said!), null);
    });
  });
});

Deno.test("the salts are sealed again when the same update is proposed again", async () => {
  await run(function*() {
    yield* scene(function*(s) {
      const [bup, first] = yield* issue(s);
      const again = yield* proposeRegistryEvent(s.alice.deps, s.p.group, bup);
      assertEquals([again.embedded, again.event], [first.embedded, first.event]);
      assertNotEquals(again.said, first.said, "another wrapper around the same event");
    });
  });
});

Deno.test("a group with a member that takes no sealed box anchors no registry", async () => {
  await run(function*() {
    yield* pair("2", function*(p) {
      const { deps, hby } = member(p.left, p.receiver), getKever = hby.db.getKever.bind(hby.db);
      const verfer = new Verfer({ raw: new Uint8Array(33).fill(2), code: MtrDex.ECDSA_256r1 });
      hby.db.getKever = ((aid: string, ...rest: []) => {
        const kever = getKever(aid, ...rest);
        return aid === p.bob.pre && kever ? Object.create(kever, { verfers: { value: [verfer] } }) : kever;
      }) as typeof hby.db.getKever;
      const sn = p.group.kever!.sn;
      const error = yield* call(() =>
        assertRejects(() => run(() => proposeRegistryEvent(deps, p.group, regcept(p.group.pre))))
      );
      assertInstanceOf(error, MemberKeyUnsupportedError);
      assertEquals([error.member, error.reason], [p.bob.pre, "notEd25519"]);
      assertEquals(p.group.kever!.sn, sn);
      assert(!hby.db.pses.getLast(p.group.pre, sn + 1), "no anchor waits for signatures");
    }, BRAN);
  });
});
