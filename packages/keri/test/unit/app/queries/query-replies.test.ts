import { assertEquals, assertStrictEquals } from "jsr:@std/assert";
import { MtrDex, Signer } from "../../../../../cesr/mod.ts";
import { eventKey, queryKey, QueryReplies, type ReplyPacket } from "../../../../src/app/queries/query-replies.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { incept } from "../../../../src/core/protocol-eventing.ts";
import type { AcknowledgeRequest } from "../../../../src/core/requests.ts";
import { replayOf } from "../../../support/requests.ts";

Deno.test("a claimed answer goes to every requester of its key and to no other reader", () => {
  const replies = new QueryReplies();
  const first = new Deck<ReplyPacket>(), duplicate = new Deck<ReplyPacket>(), second = new Deck<ReplyPacket>();
  const claims = [
    replies.claim(queryKey("query-a", "asker"), first),
    replies.claim(queryKey("query-a", "asker"), duplicate),
    replies.claim(queryKey("query-b", "asker"), second),
  ];
  const replay = replayOf([new Uint8Array([1])], { query: "query-a" });
  const other = replayOf([new Uint8Array([2])], { query: "query-b" });
  const unclaimed = replayOf([new Uint8Array([3])], { query: "query-c" });
  assertEquals([other, unclaimed, replay].map((answer) => replies.answer(answer)), [true, false, true]);
  assertStrictEquals(first.pull(), replay);
  assertStrictEquals(duplicate.pull(), replay);
  assertStrictEquals(second.pull(), other);
  assertEquals([first.empty, duplicate.empty, second.empty], [true, true, true]);
  for (const claim of claims) claim.close();
  assertEquals(replies.size, 0);
});

Deno.test("a closed claim leaves nothing behind and takes no later answer", () => {
  const replies = new QueryReplies();
  const abandoned = new Deck<ReplyPacket>(), next = new Deck<ReplyPacket>();
  const claim = replies.claim(queryKey("query-a", "asker"), abandoned);
  claim.close();
  assertEquals(replies.size, 0);
  const answer = replayOf([new Uint8Array([1])], { query: "query-a" });
  assertEquals(replies.answer(answer), false);
  assertEquals(abandoned.empty, true);
  // A repeated close cannot give up a later requester's claim on the same key.
  const later = replies.claim(queryKey("query-a", "asker"), next);
  claim.close();
  assertEquals(replies.answer(answer), true);
  assertStrictEquals(next.pull(), answer);
  later.close();
});

Deno.test("an event's receipts are one packet, claimed by its controller and SAID and not by its query", () => {
  const replies = new QueryReplies();
  const reply = new Deck<ReplyPacket>();
  const signer = Signer.random({ code: MtrDex.Ed25519_Seed });
  const event = incept([signer.verfer.qb64], { code: signer.verfer.code });
  const { pre, said } = event;
  const owed: AcknowledgeRequest = { kind: "acknowledge", serder: event, receipt: true, witness: "witness" };
  const asQuery = replies.claim(queryKey(said!), new Deck<ReplyPacket>());
  assertEquals(replies.answer(owed), false);
  const asEvent = replies.claim(eventKey(pre!, said!), reply);
  assertEquals(replies.answer(owed), true);
  assertEquals(reply.toArray(), [owed]);
  asQuery.close();
  asEvent.close();
});

Deno.test("an answer addressed to another requester of the same query is not claimed", () => {
  const replies = new QueryReplies();
  const reply = new Deck<ReplyPacket>();
  const claim = replies.claim(queryKey("query-a", "stranger"), reply);
  assertEquals(replies.answer(replayOf([new Uint8Array([1])], { query: "query-a" })), false);
  assertEquals(reply.empty, true);
  claim.close();
});
