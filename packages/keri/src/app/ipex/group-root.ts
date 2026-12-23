/**
 * Whether a member of a holder group may sign the Admit of a Grant yet.
 *
 * An issuer reads `shared` from the Admit. So a member signs it only when it holds the root that opens the issuer's
 * update itself: a threshold of signatures then means that a threshold of members can read the credential's state. A
 * credential whose state came openly, with no DH round, has no root and needs none.
 */
import { SerderACDC, type SerderKERI } from "cesr-ts";
import { grantTransactionId } from "../../acdc/dhke-rounds.ts";
import { ValidationError } from "../../core/errors.ts";
import { loadNests } from "../../db/exchange/exchange-nests.ts";
import type { Hab, Habery } from "../identity/habbing.ts";
import { MULTISIG_IPEX_PROOF_ROUTE } from "../multisig/grouping.ts";
import { storedWrappers } from "../multisig/stored-wrappers.ts";

/** A member was asked to sign its group's Admit before it holds the root of the credential's registry. */
export class AwaitingRootError extends ValidationError {
  readonly reason = "awaitingRoot";

  constructor(readonly grant: string) {
    super("awaitingRoot: this member holds no root that opens the issuer's update, so it cannot sign the Admit yet");
  }
}

/** Whether `group` ran a DH round for this Grant, with this member's consent or without it. */
function hadRound(hby: Habery, group: Hab, grant: SerderKERI): boolean {
  const row = hby.db.dhrd.get([group.pre!, grantTransactionId(grant)]);
  const tookPart = row !== null && row.grant === grant.said && row.phase !== "declare";
  // A member that took no part has the proof another member published at the end of the round.
  return tookPart || storedWrappers(hby.db, grant.said!, "indexed").some((wrapper) => {
    const { gid, grant: proven } = (wrapper.sad?.a ?? {}) as { gid?: unknown; grant?: unknown };
    return wrapper.route === MULTISIG_IPEX_PROOF_ROUTE && gid === group.pre && proven === grant.said;
  });
}

/** Whether the local member of `group` lacks the root it needs before it signs the Admit of the accepted `grant`. */
export function awaitsRoot(hby: Habery, group: Hab, grant: SerderKERI): boolean {
  const credential = loadNests(hby.db, grant.said!)[0]?.body;
  const registry = credential instanceof SerderACDC ? credential.regid : undefined;
  const isReadable = typeof registry === "string" && group.mgr.hasRegistryRoot(group.pre!, registry);
  return !isReadable && hadRound(hby, group, grant);
}
