/** Finding the stored `/multisig` exchanges that coordinate one group message. */
import type { SerderKERI } from "cesr-ts";
import type { Baser } from "../../db/basing.ts";

/**
 * Where to look for the wrappers of a message.
 *
 * - `indexed`: those the multiplexor indexed by the message they carry, oldest first
 * - `stored`: every stored exchange. A process that ended between storing a wrapper and indexing it left it out of
 *   the index, so whoever starts looking for a message looks here once
 */
export type WrapperLook = "indexed" | "stored";

/** Exchanges that may coordinate `message`; callers check the route and what the wrapper carries. */
export function storedWrappers(db: Baser, message: string, look: WrapperLook): SerderKERI[] {
  if (look === "stored") return [...db.exns.getTopItemIter()].map(([, wrapper]) => wrapper);
  const wrappers: SerderKERI[] = [];
  for (const index of db.meids.get([message])) {
    const wrapper = db.exns.get([index.qb64]);
    if (wrapper) wrappers.push(wrapper);
  }
  return wrappers;
}
