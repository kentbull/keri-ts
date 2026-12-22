/** An n-of-n group whose members each run their own group IPEX operations in process, on KRAM and one clock. */
import { concatBytes, Dater, parseBytes, type SerderKERI, Vrsn_2_0 } from "cesr-ts";
import { call, type Operation } from "effection";
import { Regery } from "../../../../src/acdc/registraring.ts";
import { Poster, type PosterEvent, type PosterOutcome } from "../../../../src/app/delivery/forwarding.ts";
import type { Hab, Habery } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { GroupIpexOperations } from "../../../../src/app/ipex/group-ipex.ts";
import { ipexExnBody } from "../../../../src/app/ipex/ipex-building.ts";
import { dispatchEnvelope, envelopeFromFrame } from "../../../../src/app/protocol/parsering.ts";
import { type AgentRuntime, createAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import type { RuntimeClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { FetchHttpClient } from "../../../../src/app/transport/http-client.ts";
import type { KramConfig } from "../../../../src/core/mailbox/kraming.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { openLmdbRegistry } from "../../../../src/db/lmdb-stores.ts";
import { encodeDateTimeToDater, makeNowIso8601 } from "../../../../src/time/mod.ts";
import { KRAM } from "./issuance-fixtures.ts";

/** One member of the group and its own operations. */
export interface GroupPartyWorld {
  hby: Habery;
  runtime: AgentRuntime;
  /** The member's own habitat. */
  member: Hab;
  /** Its habitat of the group. */
  group: Hab;
  ops: GroupIpexOperations;
  /** What it admitted for delivery. */
  poster: Poster;
}

export interface GroupWorld {
  parties: GroupPartyWorld[];
  /** An Offer the group authored, answering an Apply only {@link GroupWorld.openedAt} makes known. */
  offer: SerderKERI;
  /** An Apply the group authored; it answers nothing, so its members' signatures alone complete it. */
  apply: SerderKERI;
  /** The Apply the offer answers, signed by the peer, behind the peer's key state. */
  asked: Uint8Array;
  /** Pin when the offer's exchange opened, as accepting its Apply would have, at the first member. */
  openedAt(timestampMs: number): void;
}

/**
 * A real Poster whose admissions all succeed at once without a delivery worker: each admitted event, with the bytes
 * it would send, stays in `evts` for a test to read or hand to another party.
 */
export function deliveringPoster(hby: Habery, clock: RuntimeClock): Poster {
  const poster = new Poster(hby, null, null, new FetchHttpClient(), clock, null);
  poster.wait = (evt: PosterEvent): Operation<PosterOutcome> =>
    call(() => Promise.resolve({ kin: "sent", evt, deliveries: [] } as PosterOutcome));
  return poster;
}

/** Hand `to` everything `from` admitted for its member since the last call. */
export function* carry(from: GroupPartyWorld, to: GroupPartyWorld): Operation<void> {
  for (const evt of [...from.poster.evts]) {
    if (evt.dest !== to.member.pre) continue;
    yield* to.runtime.reactor.processBytes(evt.msg);
  }
}

/** A group of `size` members, `threshold` of which have to sign, each member knowing the others' key state. */
export function* openGroup(
  clock: RuntimeClock,
  size = 2,
  kram: KramConfig = KRAM,
  threshold = String(size),
): Operation<GroupWorld> {
  const members: { hby: Habery; runtime: AgentRuntime; hab: Hab }[] = [];
  for (const name of ["one", "two", "three"].slice(0, size)) {
    const hby = yield* createHabery({
      name: `${name}-${crypto.randomUUID()}`,
      bran: `${name}GroupIpexKramPasscodeABCDE`,
      temp: true,
      skipConfig: true,
      skipSignator: true,
    });
    const baser = yield* openLmdbRegistry({ name: `${name}-${crypto.randomUUID()}`, temp: true });
    const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), clock, {
      acdc: new Regery(hby, baser),
      kram,
    });
    members.push({ hby, runtime, hab: hby.makeHab(name) });
  }
  const [first] = members;
  for (const source of members) {
    for (const target of members) {
      if (source === target) continue;
      for (const wire of source.hby.db.clonePreIter(source.hab.pre!, 0)) {
        yield* dispatchEnvelope(envelopeFromFrame(parseBytes(wire)[0]), target.hby.rvy, target.hby.kevery);
      }
    }
  }
  const signing = members.map((member) => member.hab.pre!);
  const creations = members.map((member) =>
    member.hby.makeGroupHab("group", member.hab, signing, signing, undefined, { isith: threshold, nsith: threshold })
  );
  const inception = parseBytes(messagize(creations[0].serder, {
    sigers: creations.flatMap((creation) => creation.sigers),
    gvrsn: Vrsn_2_0,
  }))[0];
  for (const member of members) {
    yield* dispatchEnvelope(envelopeFromFrame(inception, true), member.hby.rvy, member.hby.kevery);
  }
  const parties = members.map(({ hby, runtime, hab }, index): GroupPartyWorld => {
    const poster = deliveringPoster(hby, clock);
    const ops = new GroupIpexOperations({
      hby,
      rgy: runtime.acdc!,
      exc: runtime.exc,
      protocol: runtime.protocol,
      postman: poster,
      clock,
      work: runtime.ownerWork,
    });
    return { hby, runtime, member: hab, group: creations[index].hab, ops, poster };
  });
  const group = creations[0].hab, peer = first.hby.makeHab("peer");
  const asked = ipexExnBody(peer.pre!, "/ipex/apply", [], { message: "Apply", recipient: group.pre!, plan: [] });
  return {
    parties,
    offer: ipexExnBody(group.pre!, "/ipex/offer", [], { message: "Offer", prior: asked, plan: [] }),
    apply: ipexExnBody(group.pre!, "/ipex/apply", [], { message: "Apply", recipient: peer.pre!, plan: [] }),
    asked: concatBytes(...first.hby.db.clonePreIter(peer.pre!, 0), peer.endorse(asked, { gvrsn: Vrsn_2_0 })),
    openedAt: (timestampMs) =>
      first.hby.db.xdt.pin(
        asked.said!,
        new Dater({ qb64: encodeDateTimeToDater(makeNowIso8601(new Date(timestampMs))) }),
      ),
  };
}
