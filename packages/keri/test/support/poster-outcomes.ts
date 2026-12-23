/** Reading what a real Poster reports for one admission a test made with its own Deck. */
import type { Operation } from "effection";
import type { Poster, PosterEvent, PosterOutcome } from "../../src/app/delivery/forwarding.ts";

/** The outcome of `evt`, which the test admitted with a Deck of its own; throws when none arrives in time. */
export function* outcomeOf(postman: Poster, evt: PosterEvent): Operation<PosterOutcome> {
  const outcome = yield* postman.wait(evt.outcomes!, 30_000);
  if (outcome.kin === "timed-out") throw outcome.error;
  return outcome;
}
