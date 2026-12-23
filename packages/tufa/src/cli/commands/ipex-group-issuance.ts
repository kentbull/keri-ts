/**
 * Finite group issuance commands: a caller of the runtime's `operations.issuance`.
 *
 * The runtime owns the group protocol (`keri-ts/runtime`: `prepareGroupIssuance`, `approveGroupIssuance`,
 * `approveGroupIssuanceExchange`, `takeGroupIssuanceProof`, the per-operation steps and the proof broadcast).
 * This file only hosts what a one-shot command needs around it: the workers, an optional direct listener, an elapsed
 * limit, the wallet inventory reaction and the `root_copy` read-back.
 */
import { startServer } from "@keri-ts/hosting";
import type { Wallet } from "@keri-ts/wallet";
import type { SerderACDC } from "cesr-ts";
import { call, type Operation, scoped, spawn } from "effection";
import { withRuntimeWorkers } from "keri-ts/cli";
import type { RootCopyLine } from "keri-ts/cli";
import {
  abandonIssuance,
  type AgentRuntime,
  approveGroupIssuance,
  approveGroupIssuanceExchange,
  approveGroupRoundProposal,
  consoleLogger,
  groupIssuanceProof,
  groupIssuanceProposals,
  groupRoundProposals,
  type Hab,
  type IssuanceGrantOptions,
  type IssuanceOperations,
  type IssuanceStatus,
  issuanceStatus,
  localGroupMember,
  type PreparedGroupGrant,
  prepareGroupIssuance,
  RegistryCustody,
  takeGroupIssuanceProof,
  ValidationError,
  waitForIssuance,
  type WitnessAuthMap,
} from "keri-ts/runtime";
import { sendRootCopies } from "./registry-root.ts";

/** Explicit party/Grant selection; issuer members also select the frozen authenticated proposal. */
export interface GroupIssuanceRequest {
  /** The local group identifier that issues or receives. */
  hab: Hab;
  role: "issuer" | "recipient";
  grant: string;
  proposal?: Uint8Array;
}
/** An issued credential; the holder's Admit is a separate consent. */
export interface GroupIssuanceResult {
  grant: string;
  xid: string;
  registry: string;
  registryIssued: true;
  admitted: false;
  /**
   * Exact public proof for the members that took no part. The member that proposed the Grant also sends it to them by
   * mailbox on `multisig`; this copy is the file fallback.
   */
  proof?: Uint8Array;
  /** Copies of the root to the members that did not read it in the registry update, sent by the runtime's replicator after issuance completes. */
  rootCopies?: RootCopyLine[];
}

/** Options of one finite group phase. */
export interface GroupIssuanceOptions {
  timeoutMs: number;
  auths?: WitnessAuthMap;
  listen?: number;
}

const ELAPSED = "Group issuance timed out without Admit";

/** The runtime's issuance owner, which a group command drives; a runtime without registry processing has none. */
function owner(runtime: AgentRuntime): IssuanceOperations {
  const ops = runtime.operations?.issuance;
  if (!ops || !runtime.operations) throw new ValidationError("Group issuance requires its DH runtime");
  return ops;
}

/** Prepare the Grant of a group with this member's signature; this member then exchanges the keys for the group. */
export function* prepareGroupDerivedIssuance(
  runtime: AgentRuntime,
  credential: SerderACDC,
  options: IssuanceGrantOptions,
): Operation<PreparedGroupGrant> {
  return yield* prepareGroupIssuance(owner(runtime), { credential, options });
}

/**
 * Accept a group issuance this member took no part in, by another member's public proof: `proof` bytes, or what the
 * mailbox brings until the elapsed limit. Signs nothing.
 */
export function* acceptGroupDerivedProof(
  runtime: AgentRuntime,
  hab: Hab,
  grant: string,
  proof: Uint8Array | undefined,
  timeoutMs: number,
): Operation<void> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new ValidationError("Proof timeout must be positive");
  const ops = owner(runtime), member = localGroupMember(runtime.hby, hab.pre!);
  if (proof) yield* takeGroupIssuanceProof(ops, proof);
  const { status } = yield* withRuntimeWorkers(
    runtime,
    { hab: member, pollMailbox: true },
    () => waitForIssuance(runtime.results, ops, grant, { timeoutMs, want: "admit" }),
  );
  if (isIssued(status)) return;
  throw new ValidationError(
    status.state === "active" ? "Final group proof did not arrive and verify before the timeout" : reasonOf(status),
  );
}

/** Whether the registry update is accepted here; a holder may still have to admit. */
function isIssued(status: IssuanceStatus): boolean {
  return status.state === "done" || (status.state === "active" && status.needs === "admit");
}

function reasonOf(status: IssuanceStatus): string {
  return "reason" in status && status.reason !== undefined ? status.reason : ELAPSED;
}

/** Own an optional direct listener before releasing the selected group's setup consent. */
export function* runGroupDerivedIssuance(
  runtime: AgentRuntime,
  wallet: Wallet,
  request: GroupIssuanceRequest,
  options: GroupIssuanceOptions,
): Operation<GroupIssuanceResult> {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new ValidationError("Group issuance timeout must be positive");
  }
  if (options.listen === undefined) return yield* runGroupIssuance(runtime, wallet, request, options);
  if (!Number.isInteger(options.listen) || options.listen < 1 || options.listen > 65535) {
    throw new ValidationError("--listen must be a port between 1 and 65535");
  }
  const { hab } = request, member = localGroupMember(runtime.hby, hab.pre!);
  return yield* scoped(function*() {
    let ready!: () => void;
    const bound = new Promise<void>((resolve) => ready = resolve);
    const listener = yield* spawn(() =>
      startServer(options.listen!, consoleLogger, runtime, {
        hostname: "127.0.0.1",
        serviceHab: member,
        hostedPrefixes: [member.pre!, hab.pre!],
        onListen: () => ready(),
      })
    );
    try {
      yield* call(() => bound);
      return yield* runGroupIssuance(runtime, wallet, request, options);
    } finally {
      yield* listener.halt();
    }
  });
}

/**
 * Wait until the issuance of `grant` is over, and approve what its round asks this member to sign meanwhile.
 *
 * The library signs nothing for a member by itself. The person who ran this command asked for the whole issuance of this
 * one Grant, so the command, as their host, approves its query or reply and its registry update. It approves nothing of
 * another Grant. A proposal the library refuses ends the command by its name.
 */
function* approveOwnRound(
  runtime: AgentRuntime,
  grant: string,
  { timeoutMs, auths }: GroupIssuanceOptions,
): Operation<IssuanceStatus> {
  const ops = owner(runtime), deadline = runtime.clock.now() + timeoutMs;
  while (true) {
    const remainingMs = deadline - runtime.clock.now();
    if (remainingMs <= 0) return issuanceStatus(ops, grant);
    const waited = yield* waitForIssuance(runtime.results, ops, grant, { timeoutMs: remainingMs, want: "approval" });
    const { status } = waited, isAsked = status.state === "active" && status.needs === "approval";
    if (waited.outcome === "timed-out" || !isAsked) return status;
    const waiting = groupRoundProposals(ops, { grant }).filter(({ approved, refusal }) => !approved && !refusal);
    for (const { id } of waiting) {
      yield* approveGroupRoundProposal(ops, id, { anchor: { auths, fallbackAfterMs: 0 } });
    }
  }
}

/**
 * Consent, wait to the elapsed limit, and report. Every member stays until the update is accepted, and the command
 * approves what this Grant's round asks of it ({@link approveOwnRound}). A holder stops where it needs its separate Admit
 * consent.
 */
function* runGroupIssuance(
  runtime: AgentRuntime,
  wallet: Wallet,
  request: GroupIssuanceRequest,
  { timeoutMs, auths }: GroupIssuanceOptions,
): Operation<GroupIssuanceResult> {
  const ops = owner(runtime), { hab, grant: selected } = request, isIssuer = request.role === "issuer";
  const member = localGroupMember(runtime.hby, hab.pre!), started = runtime.clock.now();
  const { grant, xid } = isIssuer
    ? yield* approveGroupIssuance(ops, selected, {
      proposal: request.proposal,
      anchor: { auths, fallbackAfterMs: 0 },
    })
    : approveGroupIssuanceExchange(ops, selected);
  const status = yield* withRuntimeWorkers(
    runtime,
    { hab: member, pollMailbox: true },
    () => approveOwnRound(runtime, grant, { timeoutMs, auths }),
  );
  if (!isIssued(status)) {
    if (status.state === "active") abandonIssuance(ops, grant, ELAPSED);
    const hasElapsed = status.state === "active" || status.state === "expired";
    throw new ValidationError(hasElapsed ? ELAPSED : reasonOf(status));
  }
  const origin = runtime.exc.retainedInput(grant, { pending: true })?.nests?.[0].body
    ?? runtime.exc.retainedInput(grant)!.nests![0].body;
  const registry = (origin as SerderACDC).regid!;
  const result: GroupIssuanceResult = { grant, xid, registry, registryIssued: true, admitted: false };
  if (isIssuer) {
    const head = runtime.acdc!.store.headEvent(registry)!;
    const custody = new RegistryCustody({ hby: runtime.hby, hab, registry: wallet.registry, store: ops.deps.derived });
    // A member that signed the update did not author it, so it derives the opening from the root.
    wallet.recordIssued(origin as SerderACDC, head.said!, { blinder: custody.issuedOpening(head, origin.said!) });
    const proposal = groupIssuanceProposals(ops, hab).find((item) => item.grant === grant);
    if (proposal?.proposer === member.pre) result.proof = yield* groupIssuanceProof(ops, grant);
  }
  // The issuance succeeded; the runtime's replicator sends the copies, and this reads their outcome in the time left.
  const rootCopies = yield* sendRootCopies(runtime, hab, [registry], {
    timeoutMs: started + timeoutMs - runtime.clock.now(),
  });
  return { ...result, rootCopies };
}
