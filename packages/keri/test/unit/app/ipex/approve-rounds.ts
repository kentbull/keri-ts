/** The host of a test's group member: a policy that approves everything, which the library does not have. */
import { type Operation, sleep } from "effection";
import { approveGroupRoundProposal, groupRoundProposals } from "../../../../src/app/ipex/group-issuance.ts";
import type { IssuanceOperations } from "../../../../src/app/ipex/issuance.ts";

/** Approve each thing the rounds of `ops` ask its members to sign, until halted. */
export function* approveRounds(ops: IssuanceOperations): Operation<void> {
  while (true) {
    const wanted = groupRoundProposals(ops).filter(({ approved }) => !approved);
    for (const { id } of wanted) yield* approveGroupRoundProposal(ops, id);
    yield* sleep(20);
  }
}
