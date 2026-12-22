import type { AgentCue, ReceiptCue, ReplayCue, ReplyCue, StreamCue, WitnessCue } from "../../core/cues.ts";
import type { Deck } from "../../core/deck.ts";

/** A cue that answers one particular request: a query's replay, reply or stream, or an event's receipts. */
export type AnswerCue = ReplayCue | ReplyCue | StreamCue | ReceiptCue | WitnessCue;

/**
 * The whole answer to one claimed request.
 *
 * One decision makes one packet, so a requester that holds a packet waits for nothing more. `cues` is in response
 * order: one cue, a registry reply before its credential reply, or a receipt before its witness receipt. Requests with
 * the same key share the immutable cues.
 */
export interface ReplyPacket {
  readonly cues: readonly AnswerCue[];
}

/** A requester's hold on the answer to its request. */
export interface ReplyClaim {
  /**
   * Give the claim up; a later answer goes to the background workers. Safe to repeat. An answer already on the Deck
   * stays there, for the requester to use or to hand to `Respondant.oweUnused`.
   */
  close(): void;
}

/** The claim key of the query `said`. */
export function queryKey(said: string): string {
  return `query:${said}`;
}

/** The claim key of the receipts owed for the event `said` of `pre`. */
export function eventKey(pre: string, said: string): string {
  return `event:${pre}:${said}`;
}

/** The key a requester would claim `cue` with, or null when the cue answers no particular request. */
function answerKey(cue: AgentCue): string | null {
  switch (cue.kin) {
    case "replay":
    case "reply":
      return cue.querySaid ? queryKey(cue.querySaid) : null;
    case "stream":
      return cue.serder.said ? queryKey(cue.serder.said) : null;
    case "receipt":
    case "witness":
      return cue.serder.pre && cue.serder.said ? eventKey(cue.serder.pre, cue.serder.said) : null;
    default:
      return null;
  }
}

/**
 * The requests in flight that take their own answer, each with the reply Deck it made for it.
 *
 * - the requester makes the Deck, claims its key before it dispatches the request, and is the Deck's only reader
 * - `ProtocolProcessor` is the one producer: it answers claims as it publishes, before any other reader sees a cue
 * - the table is needed because an escrowed query is answered later, from a stored row that cannot hold a Deck
 * - a claim is correlation, not authorization: a SAID does not cover signatures, so a requester uses its answer only
 *   when its own dispatch decision allows it
 * - the requester closes its claim when it completes or is cancelled, and hands every answer it did not use to the
 *   responder (`Respondant.oweUnused`): taking the cue took it from everybody else
 */
export class QueryReplies {
  private readonly claims = new Map<string, Set<Deck<ReplyPacket>>>();

  /**
   * Have the answer to one request appended to `reply`, until the claim is closed.
   *
   * @param key {@link queryKey} or {@link eventKey} of the request.
   * @param reply The requester's own Deck. Requests with the same key each get the answer on their own Deck.
   */
  claim(key: string, reply: Deck<ReplyPacket>): ReplyClaim {
    const claimants = this.claims.get(key) ?? new Set<Deck<ReplyPacket>>();
    claimants.add(reply);
    this.claims.set(key, claimants);
    return {
      close: () => {
        claimants.delete(reply);
        const isCurrent = this.claims.get(key) === claimants;
        if (claimants.size === 0 && isCurrent) this.claims.delete(key);
      },
    };
  }

  /** How many request keys are claimed now. */
  get size(): number {
    return this.claims.size;
  }

  /**
   * Answer the claims among the cues of one publication.
   *
   * @param cues What one decision, or one escrow pass, published, in order.
   * @returns The cues nobody claimed, in order.
   */
  answer(cues: Iterable<AgentCue>): AgentCue[] {
    const unclaimed: AgentCue[] = [];
    const answers = new Map<string, AnswerCue[]>();
    for (const cue of cues) {
      const key = answerKey(cue);
      if (key === null || !this.claims.has(key)) {
        unclaimed.push(cue);
        continue;
      }
      const answer = answers.get(key) ?? [];
      answer.push(cue as AnswerCue);
      answers.set(key, answer);
    }
    for (const [key, answer] of answers) {
      for (const reply of this.claims.get(key)!) reply.append({ cues: answer });
    }
    return unclaimed;
  }
}
