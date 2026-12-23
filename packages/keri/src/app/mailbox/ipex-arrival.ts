/**
 * Poll-and-settle for credential IPEX traffic: what arrived through the mailbox,
 * settling the grants already stored, and waiting for new state to appear.
 *
 * The pieces follow the workflow contract. `settleStoredGrants` is the explicit
 * operation: it replays stored grant artifacts that have not yet saved their
 * credential. `ipexArrivalStatus` is a pure synchronous read of durable state
 * (accepted `exns` and `reger.saved`) against a baseline taken earlier.
 * `waitForIpexArrival` only observes: it starts no worker and returns a
 * {@link WaitResult} instead of throwing on its deadline.
 *
 * How hosts use it: take a baseline, call `settleStoredGrants` for the grants already here, then read
 * `ipexArrivalStatus` from a UI or call `receiveIpex`. The runtime's own mailbox poller brings the mail in and
 * counts it in the runtime's {@link MailboxIntakeTally}. A wallet's runtime runs already; `tufa ipex poll` runs one
 * around the call (`withRuntimeWorkers`).
 *
 * Dependencies are narrow collaborators, not an AgentRuntime (ADR-0013).
 */
import type { SerderKERI, Versionage } from "cesr-ts";
import type { Operation } from "npm:effection@^3.6.0";
import type { Reger } from "../../db/reger.ts";
import type { Habery } from "../identity/habbing.ts";
import {
  credentialSaidFromGrant,
  processCredentialPresentationArtifacts,
  storedGrantArtifacts,
} from "../ipex/ipex-credentialing.ts";
import { IPEX_GRANT_ROUTE } from "../ipex/ipexing.ts";
import type { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import type { ResultWatcher } from "../runtime/result-watcher.ts";
import type { WatchRule } from "../runtime/watch-rule.ts";
import type { WaitResult } from "../runtime/workflow-contract.ts";
import type { MailboxPollBatch } from "./mailbox-poller.ts";

/** Stores the status read inspects. A `Habery` and a `Reger` fit. */
export interface IpexArrivalDeps {
  /** Accepted exchange messages. */
  readonly hby: Pick<Habery, "db">;
  /** Saved credential index. */
  readonly reger: Pick<Reger, "saved">;
}

/** Collaborators for replaying stored grants. */
export interface StoredGrantSettleDeps extends IpexArrivalDeps {
  /** Needs the full `Habery`: stored artifacts are rebuilt from its escrow paths. */
  readonly hby: Habery;
  /** Receive processor that accepts the replayed grant artifacts. */
  readonly protocol: ProtocolProcessor;
}

/** Said sets taken before waiting; arrivals are everything beyond them. */
export interface IpexBaseline {
  readonly exns: ReadonlySet<string>;
  readonly saved: ReadonlySet<string>;
}

/**
 * Counts the mailbox batches a runtime has taken in and whether one is still being processed.
 * Process-local, so it is not part of any durable status.
 */
export class MailboxIntakeTally {
  receiving = 0;
  batches = 0;
  messages = 0;

  /** Process one batch, counting it when that is done. */
  *track(batch: MailboxPollBatch, settle: () => Operation<void>): Operation<void> {
    this.receiving++;
    try {
      yield* settle();
      this.batches++;
      this.messages += batch.messages.length;
    } finally {
      this.receiving--;
    }
  }
}

/** What arrived since the baseline. `arrived` once new state exists and no batch is mid-settle. */
export interface IpexArrivalStatus {
  state: "waiting" | "arrived";
  /** New accepted `/ipex/` exchange messages, in store order. */
  ipex: SerderKERI[];
  /** Said of each newly saved credential. */
  saved: string[];
  /** True while the host's tally has a batch mid-settle (state may be partially visible). */
  receiving: boolean;
}

/** Options for {@link waitForIpexArrival}. */
export interface WaitForIpexArrivalOptions {
  /** Wall-clock budget. */
  timeoutMs: number;
  /** The runtime's intake tally; when omitted no batch is ever considered mid-settle. */
  tally?: MailboxIntakeTally;
}

/** Wait until new IPEX state has arrived and no batch is being processed. */
export interface IpexArrivalWatch {
  readonly kind: "ipexArrival";
  readonly deps: IpexArrivalDeps;
  readonly baseline: IpexBaseline;
  readonly tally?: MailboxIntakeTally;
}

export const IPEX_ARRIVAL_WATCH: WatchRule<IpexArrivalWatch, IpexArrivalStatus> = {
  wakes: {
    exn: () => true,
    credential: () => true,
    // What a batch brought counts once the whole batch has been processed.
    mailTaken: () => true,
  },
  key: () => "any",
  read({ deps, baseline, tally }) {
    const status = ipexArrivalStatus(deps, baseline, tally);
    return { status, isReached: status.state === "arrived" };
  },
};

function accepted(deps: IpexArrivalDeps): SerderKERI[] {
  return [...deps.hby.db.exns.getTopItemIter()].map(([, exn]) => exn);
}

function savedSaids(deps: IpexArrivalDeps): string[] {
  return [...deps.reger.saved.getTopItemIter()].map(([keys]) => keys[0]).filter((key): key is string => !!key);
}

/** Snapshot the said sets that later arrivals are measured against. */
export function ipexBaseline(deps: IpexArrivalDeps): IpexBaseline {
  return {
    exns: new Set(accepted(deps).map((exn) => exn.said).filter((said): said is string => typeof said === "string")),
    saved: new Set(savedSaids(deps)),
  };
}

/** Pure read of what arrived since `baseline`. Starts nothing and writes nothing. */
export function ipexArrivalStatus(
  deps: IpexArrivalDeps,
  baseline: IpexBaseline,
  tally?: MailboxIntakeTally,
): IpexArrivalStatus {
  const ipex = accepted(deps).filter((exn) =>
    !!exn.said && !baseline.exns.has(exn.said) && (exn.route ?? "").startsWith("/ipex/")
  );
  const saved = [...new Set(savedSaids(deps))].filter((said) => !baseline.saved.has(said));
  const receiving = (tally?.receiving ?? 0) > 0;
  return {
    state: !receiving && (ipex.length > 0 || saved.length > 0) ? "arrived" : "waiting",
    ipex,
    saved,
    receiving,
  };
}

/**
 * Replay accepted grant artifacts whose credential is not yet saved, so a grant
 * stored before the credential arrived settles once its evidence is complete.
 */
export function* settleStoredGrants(deps: StoredGrantSettleDeps, gvrsn?: Versionage): Operation<void> {
  for (const [, grant] of deps.hby.db.exns.getTopItemIter()) {
    if (grant.route !== IPEX_GRANT_ROUTE) continue;
    const credentialSaid = credentialSaidFromGrant(grant);
    if (!credentialSaid || deps.reger.saved.get([credentialSaid])) continue;
    yield* processCredentialPresentationArtifacts(deps.protocol, storedGrantArtifacts(deps.hby, grant, gvrsn));
  }
}

/**
 * Observe until new IPEX state has arrived and was processed, or the budget expires. Starts no worker.
 *
 * @returns `settled` with the arrival, or `timed-out` with the last read (which
 * may already hold arrivals that were still mid-settle).
 */
export function* waitForIpexArrival(
  results: ResultWatcher,
  { hby, reger }: IpexArrivalDeps,
  baseline: IpexBaseline,
  { timeoutMs, tally }: WaitForIpexArrivalOptions,
): Operation<WaitResult<IpexArrivalStatus>> {
  return yield* results.wait({ kind: "ipexArrival", deps: { hby, reger }, baseline, tally }, timeoutMs);
}

/** Options for {@link receiveIpex}. */
export interface ReceiveIpexOptions extends WaitForIpexArrivalOptions {
  /** Attachment genus the stored grants are rebuilt in. */
  gvrsn?: Versionage;
}

/**
 * Settle the grants stored already, wait for new IPEX state, and settle a grant that has just arrived: the credential
 * it carries is taken in here, once, and what still lacks evidence stays in the ordinary escrows.
 */
export function* receiveIpex(
  results: ResultWatcher,
  deps: StoredGrantSettleDeps,
  baseline: IpexBaseline,
  { gvrsn, ...options }: ReceiveIpexOptions,
): Operation<WaitResult<IpexArrivalStatus>> {
  yield* settleStoredGrants(deps, gvrsn);
  const waited = yield* waitForIpexArrival(results, deps, baseline, options);
  if (waited.outcome === "timed-out") return waited;
  yield* settleStoredGrants(deps, gvrsn);
  return { outcome: "settled", status: ipexArrivalStatus(deps, baseline, options.tally) };
}
