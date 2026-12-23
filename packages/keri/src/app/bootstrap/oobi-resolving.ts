/**
 * Library entry points for resolving one OOBI URL.
 *
 * `tufa oobi resolve` and a browser wallet share this: queue the URL with the
 * durable Oobiery, then observe the Oobiery's own records until the URL reaches
 * a terminal row. Everything observable lives in `oobis.`, `coobi.`, `moobi.`,
 * `eoobi.` and `roobi.`, so a caller can begin, return to its UI and read the
 * status later without a handle.
 *
 * These functions never start runtime workers. Something must already be running
 * the Oobiery (a wallet's own runtime, or the CLI's `withRuntimeWorkers`) for a
 * queued job to progress; see `app/runtime/workflow-contract.ts`.
 */
import type { Operation } from "effection";
import type { OobiRecord } from "../../core/records.ts";
import type { Baser } from "../../db/basing.ts";
import type { ResultWatcher } from "../runtime/result-watcher.ts";
import type { WatchRule } from "../runtime/watch-rule.ts";
import type { ChangeSink, WaitResult } from "../runtime/workflow-contract.ts";
import { type Oobiery, oobiTerminalState } from "./oobiery.ts";

/** Default wall-clock budget for one blocking resolution. */
export const OOBI_RESOLVE_TIMEOUT_MS = 30_000;

/** Collaborator for the pure status read: the OOBI record stores. A `Habery` fits. */
export interface OobiStatusDeps {
  readonly db: Baser;
}

/** Collaborators for queueing a URL. */
export interface OobiBeginDeps {
  /** Durable job owner; only its queueing entry is used. */
  readonly oobiery: Pick<Oobiery, "resolve">;
  /** Optional sink told `{kind:"oobi", id:url}` after the job is queued. */
  readonly changes?: ChangeSink;
}

/** Everything `resolveOobi` needs. */
export interface OobiResolveDeps extends OobiBeginDeps, OobiStatusDeps {}

/** Optional controls for beginning a resolution. */
export interface BeginOobiOptions {
  /** Contact alias recorded when the OOBI resolves. */
  alias?: string;
}

/** Optional controls for a wait. */
export interface WaitForOobiOptions {
  /** Wall-clock budget; defaults to {@link OOBI_RESOLVE_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** Optional controls for a blocking resolution. */
export interface ResolveOobiOptions extends BeginOobiOptions, WaitForOobiOptions {}

/** Durable state of one requested URL. `pending` covers queued, in flight and unknown URLs. */
export type OobiStatus =
  | { state: "pending" }
  | { state: "resolved"; record: OobiRecord }
  | {
    state: "failed";
    /** The state the Oobiery recorded, or `"failed"` when it recorded none. */
    reason: string;
    record: OobiRecord;
  };

/**
 * Outcome of a wait. It settles when the status is terminal; `status.state` then
 * says `resolved` or `failed`. On `timed-out`, `status` is the last read (pending).
 */
export type OobiResolveResult = WaitResult<OobiStatus>;

/**
 * Queue one URL with the durable Oobiery. Returns after the job is queued.
 *
 * @param url Exact OOBI or well-known URL; it is also the key of the status record.
 */
export function beginOobi(deps: OobiBeginDeps, url: string, options: BeginOobiOptions = {}): void {
  deps.oobiery.resolve(url, options.alias);
  deps.changes?.push({ kind: "oobi", id: url });
}

/** Read the durable status of one requested URL. Pure: no worker, no I/O beyond the Baser. */
export function oobiStatus(deps: OobiStatusDeps, url: string): OobiStatus {
  const terminal = oobiTerminalState(deps.db, url);
  if (terminal.status === "pending" || !terminal.record) return { state: "pending" };
  if (terminal.status === "resolved") return { state: "resolved", record: terminal.record };
  return { state: "failed", reason: terminal.record.state ?? "failed", record: terminal.record };
}

/** Wait until one URL is resolved or failed. */
export interface OobiWatch extends OobiStatusDeps {
  readonly kind: "oobi";
  readonly url: string;
}

export const OOBI_WATCH: WatchRule<OobiWatch, OobiStatus> = {
  wakes: {
    // The Oobiery wrote the terminal row and removed the queued ones.
    oobiEnded: (fact, watch) => fact.url === watch.url,
    // A well-known URL ends with its authentication.
    oobi: (fact, watch) => fact.table === "rmfa" && fact.url === watch.url,
  },
  key: ({ url }) => url,
  read(watch) {
    const status = oobiStatus(watch, watch.url);
    return { status, isReached: status.state !== "pending" };
  },
};

/**
 * Observe a queued URL until it is terminal or the budget expires. Starts no worker.
 *
 * @returns `settled` with a `resolved` or `failed` status (reason recorded), or `timed-out`.
 */
export function* waitForOobi(
  results: ResultWatcher,
  { db }: OobiStatusDeps,
  url: string,
  { timeoutMs = OOBI_RESOLVE_TIMEOUT_MS }: WaitForOobiOptions = {},
): Operation<OobiResolveResult> {
  return yield* results.wait({ kind: "oobi", db, url }, timeoutMs);
}

/** `beginOobi` then `waitForOobi`. The host must be running the Oobiery for the wait to end in a terminal state. */
export function* resolveOobi(
  results: ResultWatcher,
  deps: OobiResolveDeps,
  url: string,
  options: ResolveOobiOptions = {},
): Operation<OobiResolveResult> {
  beginOobi(deps, url, options);
  return yield* waitForOobi(results, deps, url, options);
}
