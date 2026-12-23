/**
 * Reading a blinded registry update with the registry's root.
 *
 * A blinded update shows a digest over a blind, a credential and a state. Whoever holds the root derives the blind from
 * the update's sequence number and finds the other two by trying what it knows: the credentials of the registry it was
 * sent, and the closed set of states. A match proves both, because the digest commits to them.
 */
import {
  type CesrFrame,
  makeBlindUuid,
  ParserError,
  type Salter,
  SerderACDC,
  unblindBlindState,
  unblindBoundState,
} from "cesr-ts";
import { ValidationError } from "../core/errors.ts";
import type { Baser } from "../db/basing.ts";
import { hasNests, loadNests } from "../db/exchange/exchange-nests.ts";
import type { RegistryDisclosure } from "./regeventing.ts";

/** The states an update is tried with. */
export const BLINDED_STATES = ["issued", "revoked", "presented"] as const;

/** A credential an update may be about; the empty one stands for an update that names none. */
export interface UpdateSubject {
  credential: string;
  /** The identifier whose key events the update may be bound to: the credential's issuee. */
  boundTo: string | null;
}

export const NO_SUBJECT: UpdateSubject = { credential: "", boundTo: null };

/** The credentials of `registry` nested in any exchange stored here, however deep. */
export function* registrySubjects(db: Baser, registry: string): Generator<UpdateSubject> {
  for (const [keys] of db.exns.getTopItemIter()) {
    const said = keys.join(".");
    if (hasNests(db, said)) yield* nestedSubjects(storedNests(db, said), registry);
  }
}

/** The credentials of `registry` among `nests` and what they nest. */
export function* nestedSubjects(nests: readonly CesrFrame[], registry: string): Generator<UpdateSubject> {
  for (const { body, nests: deeper } of nests) {
    if (body.ked?.rd === registry && body.said) {
      const boundTo = body instanceof SerderACDC ? body.issuee ?? null : null;
      yield { credential: body.said, boundTo };
    }
    yield* nestedSubjects(deeper ?? [], registry);
  }
}

/** An exchange whose stored nests no longer decode names no credential: a search is advisory. */
function storedNests(db: Baser, said: string): readonly CesrFrame[] {
  try {
    return loadNests(db, said);
  } catch (error) {
    if (error instanceof ParserError || error instanceof ValidationError) return [];
    throw error;
  }
}

/** The opening by which `root` accounts for the update `bup` about `subject`, or null when it does not. */
export function openUpdate(
  db: Baser,
  bup: SerderACDC,
  root: Salter,
  subject: UpdateSubject,
): RegistryDisclosure | null {
  const uuid = makeBlindUuid({ salt: root.qb64, sn: BigInt(`0x${bup.sad!.n}`) }).qb64;
  const guess = { said: bup.sad!.b as string, uuid, acdc: subject.credential, states: [...BLINDED_STATES] };
  return unblindBlindState(guess) ?? unblindBoundState({ ...guess, bounds: keyEvents(db, subject.boundTo) });
}

/** The first of `subjects` that `root` accounts for the update with, opened; null when none does. */
export function openUpdateFor(
  db: Baser,
  bup: SerderACDC,
  root: Salter,
  subjects: Iterable<UpdateSubject>,
): RegistryDisclosure | null {
  for (const subject of subjects) {
    const opening = openUpdate(db, bup, root, subject);
    if (opening) return opening;
  }
  return null;
}

/** The accepted key events a state can be bound to, by sequence number and SAID. */
function keyEvents(db: Baser, aid: string | null): [number, string][] {
  const kever = aid ? db.getKever(aid) : null, events: [number, string][] = [];
  for (let sn = 0; kever && sn <= kever.sn; sn++) {
    const said = db.kels.getLast(aid!, sn);
    if (said) events.push([sn, said]);
  }
  return events;
}
