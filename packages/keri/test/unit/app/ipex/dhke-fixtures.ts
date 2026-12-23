/**
 * Parts for tests of one DH round between two individuals: an exchange opened up to the holder's consent, queries that
 * the issuer signs beside the one its owner made, and reads of what the holder stored.
 */
import { Diger, type Kind, Kinds, parseBytes, type Siger, Vrsn_2_0 } from "cesr-ts";
import { assert } from "jsr:@std/assert";
import type { Operation } from "npm:effection@^3.6.0";
import { DhkeRounds } from "../../../../src/acdc/dhke-rounds.ts";
import { DHKE_ROUTE, generateKeyPair } from "../../../../src/acdc/dhke-wire.ts";
import type { Hab } from "../../../../src/app/identity/habbing.ts";
import { type IssuanceOperations, proposeIssuance } from "../../../../src/app/ipex/issuance.ts";
import type { RuntimeClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { query } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { makeNowIso8601 } from "../../../../src/time/mod.ts";
import type { Scenario, Sent } from "./issuance-fixtures.ts";

export const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Whether a delivery is a DH message of `ilk`. */
export function isDh({ msg }: Sent, ilk: "qry" | "rpy"): boolean {
  const { body } = parseBytes(msg)[0];
  return body.ilk === ilk && text(msg).includes(DHKE_ROUTE);
}

/** The SAID and exact bytes of a DH message, without its signatures. */
export const bodyOf = ({ msg }: Sent) => text(parseBytes(msg)[0].body.raw);

/** A consented issuer and a holder that has the Grant; `loses` decides what the transport drops silently. */
export function* opened(s: Scenario<RuntimeClock>, loses: (sent: Sent) => boolean = () => false) {
  const delivery = {
    *deliver(sent: Sent): Operation<string[]> {
      return loses(sent) ? [sent.dest] : yield* s.delivery(sent);
    },
  };
  const issuerOps = s.owner({ delivery }), holderOps = s.holderOwner({ delivery }), reg = yield* s.registry(0);
  const [issuer, holder] = [s.issuer.habs[0], s.holder.habs[0]];
  const { grant } = yield* proposeIssuance(issuerOps, {
    credential: reg.credential(),
    options: { recipient: holder.pre!, message: "Issue" },
  });
  yield* issuerOps.processOnce();
  return { issuerOps, holderOps, reg, grant, issuer, holder };
}

/** A group of the holder's identifier alone, in place of that identifier, which the issuer knows too. */
export function* groupHolder(s: Scenario<RuntimeClock>): Operation<Hab> {
  const { hby, runtime, habs } = s.holder, mids = [habs[0].pre!];
  const { hab, serder, sigers } = hby.makeGroupHab("group", habs[0], mids, mids, undefined, { isith: "1", nsith: "1" });
  const inception = messagize(serder, { sigers, gvrsn: Vrsn_2_0 });
  yield* runtime.reactor.processBytes(inception, { local: true });
  yield* s.issuer.runtime.reactor.processBytes(inception);
  habs.unshift(hab);
  runtime.ipex!.groupDhke(hab);
  return hab;
}

/** Step both owners until the holder holds the credential. */
export function* complete(
  s: Scenario<RuntimeClock>,
  issuerOps: IssuanceOperations,
  holderOps: IssuanceOperations,
  grant: string,
) {
  const isHeld = () => s.holder.runtime.exc.complete(grant);
  for (let pass = 0; pass < 40 && !isHeld(); pass++) {
    yield* issuerOps.processOnce();
    yield* holderOps.processOnce();
  }
  assert(isHeld(), "the issuance completed");
}

export interface QueryShape {
  xid: string;
  regid: string;
  /** Milliseconds added to the clock's present for the date. */
  offset?: number;
  kind?: Kind;
}

/** A DH query of `hab` with a key of its own, signed at its current establishment event. */
export function signedQuery(
  s: Scenario<RuntimeClock>,
  hab: Hab,
  { xid, regid, offset = 0, kind = Kinds.json }: QueryShape,
) {
  const pk = { [regid]: generateKeyPair().publicKey };
  const stamp = makeNowIso8601(new Date(s.clock.now() + offset));
  const body = query(DHKE_ROUTE, { x: xid, pk }, {
    pre: hab.pre!,
    replyRoute: DHKE_ROUTE,
    pvrsn: Vrsn_2_0,
    kind,
    stamp,
  });
  const { prefixer, lastEst } = hab.kever!;
  // Names its establishment event, as an upstream sender does, so the receiver sees which key state it lacks.
  const seal = { i: prefixer, s: hab.db.getEvtSerder(hab.pre!, lastEst.d)!.sner!, d: new Diger({ qb64: lastEst.d }) };
  const wire = messagize(body, { sigers: hab.sign(body.raw, true) as Siger[], seal, gvrsn: Vrsn_2_0 });
  return { said: body.said!, body, wire };
}

/** {@link signedQuery}, delivered to the holder. */
export function* sendQuery(s: Scenario<RuntimeClock>, hab: Hab, shape: QueryShape) {
  const signed = signedQuery(s, hab, shape);
  yield* s.holder.runtime.reactor.processBytes(signed.wire);
  return signed;
}

/** An unsigned query body dated `offset` milliseconds from the clock's present. */
export function dated(s: Scenario<RuntimeClock>, hab: Hab, offset: number) {
  const stamp = makeNowIso8601(new Date(s.clock.now() + offset));
  return query(DHKE_ROUTE, {}, { pre: hab.pre!, replyRoute: DHKE_ROUTE, pvrsn: Vrsn_2_0, stamp });
}

export const rowOf = (s: Scenario<RuntimeClock>, hab: Hab, xid: string) => s.holder.hby.db.dhrd.get([hab.pre!, xid]);
/** The queries the holder holds for a transaction. */
export const heldOf = (s: Scenario<RuntimeClock>, hab: Hab, xid: string) =>
  new DhkeRounds(s.holder.hby.db).held(hab.pre!, xid);
/** What the queries the holder holds have proven, one entry for each. */
export const kindsOf = (s: Scenario<RuntimeClock>, hab: Hab, xid: string) =>
  heldOf(s, hab, xid).map(({ kind }) => kind);

/** The root the issuer holds for a registry, or null. */
export const issuerRoot = (s: Scenario<RuntimeClock>, regid: string) => {
  const [issuer] = s.issuer.habs;
  return issuer.mgr.getRegistryRoot(issuer.pre!, regid)?.qb64 ?? null;
};
