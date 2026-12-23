/**
 * `tufa multisig join` proposal selection, as KERIpy `kli multisig join`.
 *
 * Join approves exactly one stored proposal, the first the user consents to:
 * - an explicit `--said` names the proposal, otherwise the unapproved proposals
 *   the notice store announces are offered in notice order; `--kind` restricts the
 *   offer (and a `--said`) to one proposal kind, so a join never signs another kind;
 * - without `--auto` every offered proposal is shown and approved only on a yes;
 * - with `--auto` the first offered proposal is approved without a prompt. This is
 *   the whole of auto consent: it exists only inside the `join` the user ran for
 *   that purpose, and no other command signs a proposal it was not asked to sign.
 *
 * Signing, publication and the Counselor hand-off belong to `approveGroupProposal`.
 */
import type { Operation } from "npm:effection@^3.6.0";
import {
  approveGroupProposal,
  dismissGroupProposal,
  type GroupApprovalChoices,
  type GroupApprovalDeps,
  type GroupApprovalResult,
  type GroupProposal,
  waitForGroupProposal,
} from "../../app/multisig/proposals.ts";
import type { Notifier } from "../../app/notifications/notifying.ts";
import type { ResultWatcher } from "../../app/runtime/result-watcher.ts";
import { ValidationError } from "../../core/errors.ts";

/** Approval collaborators with a notice store that can also be cleared of the joined proposal. */
export interface JoinDeps extends Omit<GroupApprovalDeps, "notifier"> {
  readonly notifier: Pick<Notifier, "list" | "remove"> | null;
  /** The runtime's result watcher, whose clock limits the search. */
  readonly results: ResultWatcher;
}

/** What the user is asked, and what a host-chosen answer carries into the approval. */
export interface JoinPrompts {
  /** Whether the user consents to sign this proposal. */
  confirm(proposal: GroupProposal): boolean;
  /** Local alias for a group this member has not joined yet. */
  groupAlias(proposal: GroupProposal): string;
  /** Local name for a registry proposal. */
  registryName(proposal: GroupProposal): string;
  /** Extra approval inputs such as the Counselor's memory-only choices; may refuse by throwing. */
  inputs(proposal: GroupProposal): GroupApprovalChoices;
}

/** One selection pass over stored proposals. */
export interface JoinOptions extends JoinPrompts {
  /** Group prefix or alias that proposals must belong to; a name not yet used (a group to be created) filters nothing. */
  group?: string;
  /** Wrapper SAID of the one proposal to approve. */
  said?: string;
  /** Approve only a proposal of this kind (`bup`, `ixn`, ...); other pending proposals are left alone. */
  kind?: string;
  /** How long to wait for a proposal that can be approved; zero looks at what is stored. */
  timeoutMs: number;
}

/** The proposal that was approved and what approval did. */
export interface JoinedProposal {
  proposal: GroupProposal;
  result: GroupApprovalResult;
}

/**
 * Approve the first proposal the user consents to, waiting for one to be stored until
 * the budget expires. A declined proposal is not offered again by this call. Returns
 * null when nothing was approved; the host owns the runtime that delivers new
 * proposals while this waits.
 */
export function* joinProposal(deps: JoinDeps, options: JoinOptions): Operation<JoinedProposal | null> {
  const { results } = deps, { said, group, kind } = options;
  if (!deps.notifier && said === undefined) {
    throw new ValidationError("Multisig join requires notification storage or an explicit exchange SAID.");
  }
  const skipped = new Set<string>(), offer = { said, group, kind, skipped };
  const deadline = results.clock.now() + options.timeoutMs;
  while (true) {
    const timeoutMs = Math.max(0, deadline - results.clock.now());
    const { status: proposal } = yield* waitForGroupProposal(results, deps, offer, { timeoutMs });
    if (!proposal) return null;
    const result = yield* approveOffered(deps, options, proposal);
    if (result) {
      dismissGroupProposal(deps, proposal.said);
      return { proposal, result };
    }
    skipped.add(proposal.said);
  }
}

/** Ask for one proposal and approve it. Null when the user declined, or when it cannot be approved and was not named. */
function* approveOffered(
  deps: JoinDeps,
  options: JoinOptions,
  proposal: GroupProposal,
): Operation<GroupApprovalResult | null> {
  // An explicit proposal already approved here is replayed without asking again.
  if (proposal.local !== "approved" && !options.confirm(proposal)) return null;
  const choices: GroupApprovalChoices = { ...options.inputs(proposal) };
  if (proposal.needs.groupAlias) choices.groupAlias = options.groupAlias(proposal);
  if (proposal.needs.registryName) choices.registryName = options.registryName(proposal);
  try {
    return yield* approveGroupProposal(deps, proposal.said, choices);
  } catch (error) {
    // A proposal that cannot be approved never hides a later one; an explicit SAID reports why.
    if (options.said === undefined && error instanceof ValidationError) return null;
    throw error;
  }
}
