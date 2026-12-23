/** The sender key state an exchange message travels behind, so its receiver can authenticate it. */
import type { Versionage } from "cesr-ts";
import { ValidationError } from "../../core/errors.ts";
import type { Baser } from "../../db/basing.ts";

/**
 * Replay `pre`'s accepted key state for a receiver that may not hold it: the delegation chain from the root
 * delegator down, then `pre`'s own KEL from inception, each event with its stored attachments.
 *
 * KRAM's assumption of KEL availability puts this on the sender: the requester ensures the requestee already has
 * the requester's latest key state. A receiver that still holds the sender at an earlier establishment event
 * cannot find the signing keys of an exchange signed after a rotation, and KRAM drops it as an authentication
 * failure instead of escrowing it. Shipping the whole KEL ahead of the exchange is idempotent for a receiver that
 * already holds it: each event is a duplicate there.
 *
 * Reads accepted state only and signs nothing.
 *
 * @param db Borrowed accepted-event store holding `pre`'s KEL.
 * @param pre The identifier the receiver authenticates: an exchange's `i`, never a group's wrapping member.
 * @param genus Attachment genus of the stream these messages join; each event keeps at least its own genus.
 * @returns Complete signed event messages in replay order: delegators first, then `pre`.
 * @throws ValidationError when `pre` has no accepted key state here.
 */
export function senderKeyState(db: Baser, pre: string, genus: Versionage): Uint8Array[] {
  const kever = db.getKever(pre);
  if (!kever) throw new ValidationError(`Missing accepted key state for exchange sender ${pre}.`);
  return [...db.cloneDelegation(kever, genus), ...db.clonePreIter(pre, 0, genus)];
}
