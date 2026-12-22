import { type CesrFrame, Ilks } from "cesr-ts";
import type { AgentCue, ReceiptCue, ReplayCue, ReplyCue, StreamCue, WitnessCue } from "../../core/cues.ts";
import type { Deck } from "../../core/deck.ts";
import { queryRequester } from "../../core/kel/eventing.ts";
import { envelopeFromFrame, hasUnsupportedNests, queryEnvelopeFromDispatch } from "../protocol/parsering.ts";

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

/**
 * The claim key of the query `said` signed by `requester`.
 *
 * A SAID does not cover who signed, and an answer is addressed to the signer. Without the requester, somebody who signs
 * another asker's query as its own would take the asker's answer beside its own.
 */
export function queryKey(said: string, requester: string | null = null): string {
  return `query:${said}:${requester ?? ""}`;
}

/** The claim key of the receipts owed for the event `said` of `pre`. */
export function eventKey(pre: string, said: string): string {
  return `event:${pre}:${said}`;
}

const EVENT_ILKS: readonly string[] = [Ilks.icp, Ilks.dip, Ilks.rot, Ilks.drt, Ilks.ixn];

/**
 * The key to claim the answer to `frame` with: a query's answer, or the receipts of an event.
 *
 * @returns Null for a message that has no answer, or whose requester cannot be told.
 */
export function requestKey(frame: CesrFrame): string | null {
  const { ilk, said, ked } = frame.body;
  if (!ilk || !said) return null;
  if (ilk === Ilks.qry) {
    if (hasUnsupportedNests(frame)) return null;
    const requester = queryRequester(queryEnvelopeFromDispatch(envelopeFromFrame(frame)));
    return requester === null ? null : queryKey(said, requester);
  }
  const pre = ked?.i;
  return EVENT_ILKS.includes(ilk) && typeof pre === "string" ? eventKey(pre, said) : null;
}

/** The key a requester would claim `cue` with, or null when the cue answers no particular request. */
function answerKey(cue: AgentCue): string | null {
  switch (cue.kin) {
    case "replay":
    case "reply":
      return cue.querySaid ? queryKey(cue.querySaid, cue.dest) : null;
    case "stream":
      return cue.serder.said ? queryKey(cue.serder.said, cue.dest) : null;
    case "receipt":
    case "witness":
      return cue.serder.pre && cue.serder.said ? eventKey(cue.serder.pre, cue.serder.said) : null;
    default:
      return null;
  }
}

/** The claims on one key, and how many copies of its query wait for state. */
interface ClaimedRequest {
  readonly replies: Set<Deck<ReplyPacket>>;
  /** Copies in escrow, from claimants and from requesters that claimed nothing or have left. */
  waiting: number;
}

/**
 * The requests in flight that take their own answer, each with the reply Deck it made for it.
 *
 * - the requester makes the Deck, claims its key before it dispatches the request, and is the Deck's only reader
 * - `ProtocolProcessor` is the one producer: it answers claims as it publishes, before any other reader sees a cue
 * - the table is needed because an escrowed query is answered later, from a stored row that cannot hold a Deck
 * - copies of one query share one escrowed row and one answer. When more copies wait than there are claims, somebody
 *   waits for the Poster, so the answer goes to the claimants and to the background workers
 * - a claim is correlation, not authorization: a SAID does not cover signatures, so a requester uses its answer only
 *   when its own dispatch decision allows it
 * - the requester closes its claim when it completes or is cancelled, and hands every answer it did not use to the
 *   responder (`Respondant.oweUnused`): taking the cue took it from everybody else
 */
export class QueryReplies {
  private readonly claims = new Map<string, ClaimedRequest>();

  /**
   * Have the answer to one request appended to `reply`, until the claim is closed.
   *
   * @param key {@link requestKey} of the request, or {@link eventKey} of its event.
   * @param reply The requester's own Deck. Requests with the same key each get the answer on their own Deck.
   */
  claim(key: string, reply: Deck<ReplyPacket>): ReplyClaim {
    const claimed = this.claims.get(key) ?? { replies: new Set<Deck<ReplyPacket>>(), waiting: 0 };
    claimed.replies.add(reply);
    this.claims.set(key, claimed);
    return {
      close: () => {
        claimed.replies.delete(reply);
        const isCurrent = this.claims.get(key) === claimed;
        if (claimed.replies.size === 0 && isCurrent) this.claims.delete(key);
      },
    };
  }

  /**
   * Record that a copy of a query went to escrow, whoever sent it. Copies of a key nobody claims need no record: their
   * answer goes to the background workers.
   *
   * @param key {@link queryKey} of the query.
   * @param isRepeat Whether the query was already waiting. Before the first record of a claimed key, that means an
   *   earlier copy, from a requester no longer known here.
   */
  recordWaiting(key: string, isRepeat: boolean): void {
    const claimed = this.claims.get(key);
    if (!claimed) return;
    const hasEarlierCopy = isRepeat && claimed.waiting === 0;
    claimed.waiting += hasEarlierCopy ? 2 : 1;
  }

  /** How many request keys are claimed now. */
  get size(): number {
    return this.claims.size;
  }

  /**
   * Answer the claims among the cues of one publication.
   *
   * @param cues What one decision, or one escrow pass, published, in order.
   * @returns The cues the background workers must handle, in order: those nobody claimed, and those somebody without a
   *   claim waits for too.
   */
  answer(cues: Iterable<AgentCue>): AgentCue[] {
    const background: AgentCue[] = [];
    const answers = new Map<string, AnswerCue[]>();
    for (const cue of cues) {
      const key = answerKey(cue);
      const claimed = key === null ? undefined : this.claims.get(key);
      const isAwaitedElsewhere = !claimed || claimed.waiting > claimed.replies.size;
      if (isAwaitedElsewhere) background.push(cue);
      if (key === null || !claimed) continue;
      const answer = answers.get(key) ?? [];
      answer.push(cue as AnswerCue);
      answers.set(key, answer);
    }
    for (const [key, answer] of answers) {
      for (const reply of this.claims.get(key)!.replies) reply.append({ cues: answer });
    }
    return background;
  }
}
