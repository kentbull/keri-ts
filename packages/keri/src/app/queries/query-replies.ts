import type { Deck } from "../../core/deck.ts";
import type { AcknowledgeRequest, AnswerRequest, StreamRequest } from "../../core/requests.ts";

/**
 * The whole answer to one claimed request: a query's messages, the permission to stream a mailbox, or what is owed for an
 * event. One decision makes one packet, so a requester that holds one waits for nothing more.
 */
export type ReplyPacket = AnswerRequest | StreamRequest | AcknowledgeRequest;

/** A requester's hold on the answer to its request. */
export interface ReplyClaim {
  /**
   * Give the claim up; a later answer goes to the background workers. Safe to repeat. An answer already on the Deck
   * stays there, for the requester to use or to hand to `Respondant.oweUnused`.
   */
  close(): void;
}

/**
 * The claim key of the query `said` signed by `requester`.
 *
 * A SAID does not cover who signed, and an answer is addressed to the signer. Without the requester, somebody who signs
 * another asker's query as its own would take the asker's answer beside its own.
 */
export function queryKey(said: string, requester: string | null = null): string {
  return `query:${said}:${requester ?? ""}`;
}

/** The claim key of what is owed for the event `said` of `pre`. */
export function eventKey(pre: string, said: string): string {
  return `event:${pre}:${said}`;
}

/** The key a requester would claim `packet` with. */
function answerKey(packet: ReplyPacket): string {
  if (packet.kind === "acknowledge") return eventKey(packet.serder.pre!, packet.serder.said!);
  return queryKey(packet.query, packet.dest);
}

/**
 * The requests in flight that take their own answer, each with the reply Deck it made for it.
 *
 * - the requester makes the Deck, claims its key before it dispatches the request, and is the Deck's only reader
 * - `ProtocolProcessor` is the one producer: it offers each answer here before it goes to any other reader
 * - the table is needed because an escrowed query is answered later, from a stored row that cannot hold a Deck
 * - copies of one query by one signer share one escrowed row and one answer, which every open claim gets. The signer has
 *   its answer then, so an earlier copy of it that claimed nothing is not answered again by the background workers
 * - a claim is correlation, not authorization: a SAID does not cover signatures, so a requester uses its answer only
 *   when its own dispatch decision allows it
 * - the requester closes its claim when it completes or is cancelled, and hands every answer it did not use to the
 *   responder (`Respondant.oweUnused`): taking the answer took it from everybody else
 */
export class QueryReplies {
  private readonly claims = new Map<string, Set<Deck<ReplyPacket>>>();

  /**
   * Have the answer to one request appended to `reply`, until the claim is closed.
   *
   * @param key `ProtocolProcessor.requestKey` of the request, or {@link eventKey} of its event.
   * @param reply The requester's own Deck. Requests with the same key each get the answer on their own Deck.
   */
  claim(key: string, reply: Deck<ReplyPacket>): ReplyClaim {
    const claimed = this.claims.get(key) ?? new Set<Deck<ReplyPacket>>();
    claimed.add(reply);
    this.claims.set(key, claimed);
    return {
      close: () => {
        claimed.delete(reply);
        const isCurrent = this.claims.get(key) === claimed;
        if (claimed.size === 0 && isCurrent) this.claims.delete(key);
      },
    };
  }

  /** How many request keys are claimed now. */
  get size(): number {
    return this.claims.size;
  }

  /** Give `packet` to every requester that claimed it, and say whether there was one. */
  answer(packet: ReplyPacket): boolean {
    const claimed = this.claims.get(answerKey(packet));
    if (!claimed) return false;
    for (const reply of claimed) reply.append(packet);
    return true;
  }
}
