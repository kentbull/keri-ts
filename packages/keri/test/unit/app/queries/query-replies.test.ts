import { assertEquals, assertStrictEquals } from "jsr:@std/assert";
import { MtrDex, Signer } from "../../../../../cesr/mod.ts";
import { eventKey, queryKey, QueryReplies, type ReplyPacket } from "../../../../src/app/queries/query-replies.ts";
import type { AgentCue, ReplayCue, ReplyCue } from "../../../../src/core/cues.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { incept, reply as replyEvent } from "../../../../src/core/protocol-eventing.ts";
import { state as registryState, vcstate as credentialState } from "../../../../src/core/protocol-vdr-eventing.ts";

/** Complete owned TSN records exercise the actual reply contract and pair lifetime. */
function tsnPair(querySaid: string, dest = "recipient", src?: string): [ReplyCue, ReplyCue] {
  return [
    {
      kin: "reply",
      querySaid,
      dest,
      src,
      route: "/tsn/registry",
      data: registryState("issuer", "registry", 0, "registry", "vcp"),
    },
    {
      kin: "reply",
      querySaid,
      dest,
      src,
      route: "/tsn/credential",
      data: credentialState("credential", "credential-event", 0, "registry", "iss", { s: 0, d: "anchor" }),
    },
  ];
}

Deno.test("a claimed answer goes to every requester of its key and to no other reader", () => {
  const replies = new QueryReplies();
  const first = new Deck<ReplyPacket>(), duplicate = new Deck<ReplyPacket>(), second = new Deck<ReplyPacket>();
  const claims = [
    replies.claim(queryKey("query-a"), first),
    replies.claim(queryKey("query-a"), duplicate),
    replies.claim(queryKey("query-b"), second),
  ];
  const replay: ReplayCue = { kin: "replay", querySaid: "query-a", msgs: [new Uint8Array([1])] };
  const other: ReplayCue = { kin: "replay", querySaid: "query-b", msgs: [new Uint8Array([2])] };
  const background: ReplayCue = { kin: "replay", msgs: [new Uint8Array([3])] };
  assertEquals(replies.answer([other, background, replay]), [background]);
  assertStrictEquals(first.pull()?.cues[0], replay);
  assertStrictEquals(duplicate.pull()?.cues[0], replay);
  assertStrictEquals(second.pull()?.cues[0], other);
  assertEquals([first.empty, duplicate.empty, second.empty], [true, true, true]);
  for (const claim of claims) claim.close();
  assertEquals(replies.size, 0);
});

Deno.test("a closed claim leaves nothing behind and later answers go to the background workers", () => {
  const replies = new QueryReplies();
  const abandoned = new Deck<ReplyPacket>(), next = new Deck<ReplyPacket>();
  const claim = replies.claim(queryKey("query-a"), abandoned);
  claim.close();
  assertEquals(replies.size, 0);
  const cue: ReplayCue = { kin: "replay", querySaid: "query-a", msgs: [new Uint8Array([1])] };
  assertEquals(replies.answer([cue]), [cue]);
  assertEquals(abandoned.empty, true);
  // A repeated close cannot give up a later requester's claim on the same key.
  const later = replies.claim(queryKey("query-a"), next);
  claim.close();
  assertEquals(replies.answer([cue]), []);
  assertStrictEquals(next.pull()?.cues[0], cue);
  later.close();
});

Deno.test("one publication is one packet, with a registry reply before its credential reply", () => {
  const replies = new QueryReplies();
  const reply = new Deck<ReplyPacket>();
  const claim = replies.claim(queryKey("tsn", "recipient"), reply);
  const [registry, credential] = tsnPair("tsn");
  const background: ReplyCue = { kin: "reply", serder: replyEvent("/background", {}) };
  assertEquals(replies.answer([background, registry, credential]), [background]);
  assertEquals(reply.toArray(), [{ cues: [registry, credential] }]);
  claim.close();
});

Deno.test("an event's receipts are claimed by its controller and SAID, not by its query", () => {
  const replies = new QueryReplies();
  const reply = new Deck<ReplyPacket>();
  const signer = Signer.random({ code: MtrDex.Ed25519_Seed });
  const event = incept([signer.verfer.qb64], { code: signer.verfer.code });
  const { pre, said } = event;
  const receipt: AgentCue = { kin: "receipt", serder: event }, witness: AgentCue = { kin: "witness", serder: event };
  const asQuery = replies.claim(queryKey(said!), new Deck<ReplyPacket>());
  assertEquals(replies.answer([receipt]), [receipt]);
  const asEvent = replies.claim(eventKey(pre!, said!), reply);
  assertEquals(replies.answer([receipt, witness]), []);
  assertEquals(reply.toArray(), [{ cues: [receipt, witness] }]);
  asQuery.close();
  asEvent.close();
});

Deno.test("an answer more copies wait for than there are claims also goes to the background workers", () => {
  const key = queryKey("query-a", "asker");
  const cue: ReplayCue = { kin: "replay", querySaid: "query-a", dest: "asker", msgs: [new Uint8Array([1])] };
  /** What the workers get after `copies` arrive, each a repeat or not, with `claimants` of them still waiting. */
  const background = (claimants: number, copies: boolean[]): AgentCue[] => {
    const replies = new QueryReplies();
    const decks = Array.from({ length: claimants }, () => new Deck<ReplyPacket>());
    const left = replies.claim(key, new Deck<ReplyPacket>());
    for (const deck of decks) replies.claim(key, deck);
    for (const isRepeat of copies) replies.recordWaiting(key, isRepeat);
    left.close();
    const cues = replies.answer([cue]);
    for (const deck of decks) assertEquals(deck.length, 1);
    return cues;
  };
  assertEquals(background(1, [false]), [], "the claimant is the only arrival");
  assertEquals(background(2, [false, true]), [], "both arrivals wait here");
  assertEquals(background(1, [true]), [cue], "an earlier copy arrived before the claim");
  assertEquals(background(1, [false, true]), [cue], "another copy has no claim, or its requester left");
});

Deno.test("an answer addressed to another requester of the same query is not claimed", () => {
  const replies = new QueryReplies();
  const reply = new Deck<ReplyPacket>();
  const claim = replies.claim(queryKey("query-a", "stranger"), reply);
  const cue: ReplayCue = { kin: "replay", querySaid: "query-a", dest: "asker", msgs: [new Uint8Array([1])] };
  assertEquals(replies.answer([cue]), [cue]);
  assertEquals(reply.empty, true);
  claim.close();
});
