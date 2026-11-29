import { call, run } from "effection";
import { assertEquals, assertExists, assertNotEquals, assertThrows } from "jsr:@std/assert";
import { Diger, Prefixer, Saider, type SerderKERI } from "../../../../../cesr/mod.ts";
import { Exchanger } from "../../../../src/app/exchanges/exchanging.ts";
import type { Hab } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { ipexExnBody } from "../../../../src/app/ipex/ipex-building.ts";
import { requireIpexPrior } from "../../../../src/app/ipex/ipex-conversation.ts";
import {
  IPEX_ADMIT_ROUTE,
  IPEX_AGREE_ROUTE,
  IPEX_APPLY_ROUTE,
  IPEX_GRANT_ROUTE,
  IPEX_OFFER_ROUTE,
  IPEX_ROUTES,
  IPEX_SPURN_ROUTE,
  ipexAdmitExn,
  ipexAgreeExn,
  ipexApplyExn,
  ipexConversationReady,
  ipexGrantExn,
  IpexHandler,
  ipexOfferExn,
  ipexSpurnExn,
  loadIpexHandlers,
} from "../../../../src/app/ipex/ipexing.ts";
import { Notifier, openNoterForHabery } from "../../../../src/app/notifications/notifying.ts";
import { TransIdxSigGroup } from "../../../../src/core/dispatch.ts";
import { exchange as exchangeMessage } from "../../../../src/core/exchange/protocol-exchanging.ts";

Deno.test("IPEX builders produce KERIpy v1 route payload shapes", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `ipex-builder-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    try {
      const sender = hby.makeHab("sender", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const recipient = hby.makeHab("recipient", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const acdc = exchangeMessage("/dummy/acdc", { d: "data" }, { sender: sender.pre })[0];

      const [apply] = ipexApplyExn(
        sender,
        recipient.pre,
        "apply",
        "schema-said",
        { legalEntity: true },
      );
      assertEquals(apply.route, IPEX_APPLY_ROUTE);
      assertEquals(apply.ked?.rp, "");
      assertEquals(apply.ked?.p, "");
      assertEquals(apply.ked?.a, {
        m: "apply",
        s: "schema-said",
        a: { legalEntity: true },
        i: recipient.pre,
      });

      const [offer] = ipexOfferExn(sender, "offer", acdc, apply);
      assertEquals(offer.route, IPEX_OFFER_ROUTE);
      assertEquals(offer.ked?.p, apply.said);
      assertEquals((offer.ked?.a as Record<string, unknown>)["m"], "offer");
      assertExists(offer.ked?.e);

      const [agree] = ipexAgreeExn(recipient, "agree", offer);
      assertEquals(agree.route, IPEX_AGREE_ROUTE);
      assertEquals(agree.ked?.p, offer.said);

      const [grant] = ipexGrantExn(sender, recipient.pre, "grant", acdc, {
        agree,
      });
      assertEquals(grant.route, IPEX_GRANT_ROUTE);
      assertEquals(grant.ked?.p, agree.said);
      assertEquals(grant.ked?.a, { m: "grant", i: recipient.pre });
      assertExists(grant.ked?.e);

      const [admit] = ipexAdmitExn(recipient, "admit", grant);
      assertEquals(admit.route, IPEX_ADMIT_ROUTE);
      assertEquals(admit.ked?.p, grant.said);
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("IPEX handler enforces KERIpy route graph and one response per prior", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `ipex-verify-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    try {
      const sender = hby.makeHab("sender", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const recipient = hby.makeHab("recipient", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const acdc = exchangeMessage("/dummy/acdc", { d: "data" }, { sender: sender.pre })[0];
      const handlers = new Map(IPEX_ROUTES.map((route) => [route, new IpexHandler(route, hby)]));
      const [apply] = ipexApplyExn(sender, recipient.pre, "apply", "schema", {});
      const [bareOffer] = ipexOfferExn(sender, "bare offer", acdc);
      const [offer] = ipexOfferExn(sender, "offer", acdc, apply);
      const [agree] = ipexAgreeExn(recipient, "agree", offer);
      const [grant] = ipexGrantExn(sender, recipient.pre, "grant", acdc, {
        agree,
      });
      const [bareGrant] = ipexGrantExn(sender, recipient.pre, "bare grant", acdc);
      const [admit] = ipexAdmitExn(recipient, "admit", grant);
      const [spurn] = ipexSpurnExn(recipient, "spurn", apply);

      assertEquals(handlers.get(IPEX_APPLY_ROUTE)!.verify({ serder: apply }), true);
      assertEquals(handlers.get(IPEX_OFFER_ROUTE)!.verify({ serder: bareOffer }), true);
      assertEquals(handlers.get(IPEX_GRANT_ROUTE)!.verify({ serder: bareGrant }), true);
      assertEquals(handlers.get(IPEX_OFFER_ROUTE)!.verify({ serder: offer }), false);
      assertEquals(handlers.get(IPEX_AGREE_ROUTE)!.verify({ serder: agree }), false);
      assertEquals(handlers.get(IPEX_ADMIT_ROUTE)!.verify({ serder: admit }), false);
      assertEquals(handlers.get(IPEX_APPLY_ROUTE)!.verify({ serder: offer }), false);

      assertEquals(ipexConversationReady(hby.db, spurn), false);
      hby.db.exns.pin([apply.said!], apply);
      assertEquals(ipexConversationReady(hby.db, spurn), true);
      const [wrongParty] = ipexSpurnExn(sender, "wrong responding party", apply);
      assertThrows(() => ipexConversationReady(hby.db, wrongParty), Error, "parties do not match");
      assertEquals(handlers.get(IPEX_OFFER_ROUTE)!.verify({ serder: offer }), true);
      assertEquals(handlers.get(IPEX_SPURN_ROUTE)!.verify({ serder: spurn }), true);

      hby.db.erpy.pin([apply.said!], new Saider({ qb64: offer.said! }));
      assertThrows(() => ipexConversationReady(hby.db, spurn), Error, "another accepted response");
      assertEquals(handlers.get(IPEX_OFFER_ROUTE)!.verify({ serder: offer }), true, "the recorded answer itself");
      assertEquals(handlers.get(IPEX_SPURN_ROUTE)!.verify({ serder: spurn }), false, "a competing answer");

      hby.db.exns.pin([offer.said!], offer);
      assertEquals(handlers.get(IPEX_AGREE_ROUTE)!.verify({ serder: agree }), true);
      assertEquals(handlers.get(IPEX_ADMIT_ROUTE)!.verify({ serder: agree }), false);

      hby.db.exns.pin([agree.said!], agree);
      assertEquals(handlers.get(IPEX_GRANT_ROUTE)!.verify({ serder: grant }), true);

      hby.db.exns.pin([grant.said!], grant);
      assertEquals(handlers.get(IPEX_ADMIT_ROUTE)!.verify({ serder: admit }), true);

      // Once the Admit is the Grant's accepted answer, the same Admit again (a replay or re-import) is not a competing
      // answer, but a different Admit is.
      hby.db.exns.pin([admit.said!], admit);
      hby.db.erpy.pin([grant.said!], new Saider({ qb64: admit.said! }));
      const [otherAdmit] = ipexAdmitExn(recipient, "another admit", grant);
      assertEquals(handlers.get(IPEX_ADMIT_ROUTE)!.verify({ serder: admit }), true, "the accepted answer itself");
      assertEquals(handlers.get(IPEX_ADMIT_ROUTE)!.verify({ serder: otherAdmit }), false, "a competing answer");
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("v1 IPEX handler refuses a v1 answer to a v2 prior", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `ipex-cross-version-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    try {
      const requester = hby.makeHab("requester"), responder = hby.makeHab("responder");
      const exchanger = new Exchanger(hby);
      loadIpexHandlers(hby, exchanger);
      const submit = (serder: SerderKERI, signer: Hab) =>
        exchanger.processEvent({
          serder,
          tsgs: [
            new TransIdxSigGroup(
              signer.kever!.prefixer,
              signer.kever!.sner,
              new Diger({ qb64: signer.kever!.said }),
              signer.sign(serder.raw, true),
            ),
          ],
        });

      const apply = ipexExnBody(requester.pre, IPEX_APPLY_ROUTE, [], {
        message: "v2 apply",
        recipient: responder.pre,
        plan: [],
      });
      assertEquals((yield* submit(apply, requester)).kind, "accept");

      const acdc = exchangeMessage("/dummy/acdc", { d: "data" }, { sender: responder.pre })[0];
      const [offer] = ipexOfferExn(responder, "v1 offer", acdc, apply);
      assertEquals(offer.pvrsn.major, 1);
      assertEquals(new IpexHandler(IPEX_OFFER_ROUTE, hby).verify({ serder: offer }), false);
      assertNotEquals((yield* submit(offer, responder)).kind, "accept");
      assertEquals(hby.db.erpy.get([apply.said!]), null, "a cross-version answer cannot consume the response");
      for (
        const preflight of [
          () => ipexConversationReady(hby.db, offer),
          () => requireIpexPrior(hby, responder.pre, requester.pre, apply.said!, "offer"),
        ]
      ) {
        assertThrows(preflight, Error, "KERI v2 exchange, which a v1 answer cannot answer");
      }
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("accepted IPEX grants create KERIpy-shaped notifier entries", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `ipex-notifier-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    const noter = yield* openNoterForHabery(hby);
    try {
      const sender = hby.makeHab("sender", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const recipient = hby.makeHab("recipient", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const notifier = new Notifier(hby.signator!, { noter });
      const exchanger = new Exchanger(hby);
      loadIpexHandlers(hby, exchanger, { notifier });

      const acdc = exchangeMessage("/dummy/acdc", { d: "data" }, { sender: sender.pre })[0];
      const [grant] = ipexGrantExn(sender, recipient.pre, "grant message", acdc);
      const sigers = sender.sign(grant.raw, true);
      const decision = yield* call(() =>
        exchanger.processEvent({
          serder: grant,
          tsgs: [
            new TransIdxSigGroup(
              new Prefixer({ qb64: sender.pre }),
              sender.kever!.sner,
              new Diger({ qb64: sender.kever!.said }),
              sigers,
            ),
          ],
        })
      );

      assertEquals(decision.kind, "accept");
      assertEquals(hby.db.exns.get([grant.said!])?.said, grant.said);
      const notices = notifier.list();
      assertEquals(notices.length, 1);
      assertEquals(notices[0]!.attrs, {
        r: "/exn/ipex/grant",
        d: grant.said,
        m: "grant message",
      });
    } finally {
      if (noter.opened) {
        yield* noter.close();
      }
      yield* hby.close(true);
    }
  });
});

Deno.test("IPEX grants accept nested weighted threshold combinations from partial escrow", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `ipex-nested-escrow-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    try {
      const sender = hby.makeHab("sender", undefined, {
        transferable: true,
        icount: 3,
        isith: [{ "1": ["1/2", "1/2"] }, "1"],
        ncount: 3,
        nsith: [{ "1": ["1/2", "1/2"] }, "1"],
        toad: 0,
      });
      const recipient = hby.makeHab("recipient", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const exchanger = new Exchanger(hby);
      loadIpexHandlers(hby, exchanger);
      const acdc = exchangeMessage("/dummy/acdc", { d: "data" }, { sender: sender.pre })[0];
      const [grant] = ipexGrantExn(sender, recipient.pre, "grant message", acdc);
      const sigers = sender.sign(grant.raw, true);
      const group = new TransIdxSigGroup(
        new Prefixer({ qb64: sender.pre }),
        sender.kever!.sner,
        new Diger({ qb64: sender.kever!.said }),
        sigers,
      );

      const initial = yield* call(() =>
        exchanger.processEvent({
          serder: grant,
          tsgs: [
            new TransIdxSigGroup(group.prefixer, group.seqner, group.diger, [
              sigers[0],
            ]),
          ],
        })
      );
      assertExists(grant.said);
      assertEquals(initial.kind, "escrow");
      assertExists(hby.db.epse.get([grant.said]));

      const quadKey = [grant.said, group.pre, group.snh, group.said] as const;
      hby.db.esigs.add(quadKey, sigers[1]);
      yield* call(() => exchanger.processEscrows());

      assertEquals(hby.db.epse.get([grant.said]), null);
      assertEquals(hby.db.exns.get([grant.said])?.said, grant.said);
      assertEquals(
        [...hby.db.esigs.getTopItemIter([grant.said, ""])].map(([, siger]) => siger.index),
        [0, 1],
      );
    } finally {
      yield* hby.close(true);
    }
  });
});
