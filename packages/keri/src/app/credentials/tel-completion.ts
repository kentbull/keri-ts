/**
 * Library status and wait for v1 TEL publication, owned here so that every host
 * (CLI, wallet, service) observes one definition of "the TEL event is done".
 *
 * A TEL event is complete when the issuer's KEL holds the anchoring event, that
 * event has its witness receipts, and the local publication owner finished
 * disseminating it (`TelPublication`'s `ctel.`). Issuing a credential also needs
 * the saved credential evidence: publication alone is not verifier acceptance.
 *
 * `telEventStatus` is a pure read of durable state. `waitForTelEvent` only
 * observes: it starts no runtime workers, so the host must already run the
 * publication owner (a wallet's runtime, or the CLI's `withRuntimeWorkers`), and
 * an expired deadline is a returned `timed-out` value. See
 * `app/runtime/workflow-contract.ts`.
 */
import type { Operation } from "npm:effection@^3.6.0";
import type { TelPublication } from "../../vdr/tel-publication.ts";
import type { ResultWatcher } from "../runtime/result-watcher.ts";
import type { WatchReading, WatchRule } from "../runtime/watch-rule.ts";
import type { WaitResult } from "../runtime/workflow-contract.ts";

/** Collaborator for status and waits: the publication owner's durable facts. */
export interface TelCompletionDeps {
  readonly publication: Pick<TelPublication, "progress" | "reger">;
}

/** Steps a tracked TEL event can be waiting on. */
export type TelPhase =
  | "awaitingAnchor"
  | "awaitingReceipts"
  | "awaitingPublication"
  | "awaitingCredentialSave";

/** Durable status of one TEL event; `unknown` means publication does not track it. */
export type TelEventStatus =
  | { state: "active"; phase: TelPhase }
  | { state: "complete" }
  | { state: "unknown"; reason: "not-tracked" };

/** Outcome of a wait; `timed-out` carries the status read at the deadline. */
export type TelWaitResult = WaitResult<TelEventStatus>;

/** Wait choices. */
export interface TelWaitOptions {
  /** Wall-clock budget. */
  timeoutMs: number;
}

/** Read the status of the TEL event `pre` at `sn`; mutates nothing. */
export function telEventStatus(deps: TelCompletionDeps, pre: string, sn = 0): TelEventStatus {
  const progress = deps.publication.progress(pre, sn);
  if (progress === null) return { state: "unknown", reason: "not-tracked" };
  return progress === "complete" ? { state: "complete" } : { state: "active", phase: progress };
}

/** Status of an issued credential: its TEL issuance event plus saved credential evidence. */
export function issuedCredentialStatus(deps: TelCompletionDeps, said: string): TelEventStatus {
  const status = telEventStatus(deps, said, 0);
  if (status.state === "complete" && deps.publication.reger.saved.get(said) === null) {
    return { state: "active", phase: "awaitingCredentialSave" };
  }
  return status;
}

/** Wait until one TEL event is complete. */
export interface TelEventWatch extends TelCompletionDeps {
  readonly kind: "telEvent";
  readonly pre: string;
  readonly sn: number;
}

/** Wait until an issued credential's TEL event is complete and the credential is saved. */
export interface IssuedCredentialWatch extends TelCompletionDeps {
  readonly kind: "issuedCredential";
  readonly said: string;
}

export const TEL_EVENT_WATCH: WatchRule<TelEventWatch, TelEventStatus> = {
  wakes: {
    telPublished: (fact, watch) => fact.pre === watch.pre && fact.sn === watch.sn,
  },
  key: ({ pre, sn }) => `${pre}:${sn}`,
  read: (watch) => readingOf(telEventStatus(watch, watch.pre, watch.sn)),
};

export const ISSUED_CREDENTIAL_WATCH: WatchRule<IssuedCredentialWatch, TelEventStatus> = {
  wakes: {
    // The issuance event is the first of the credential's own TEL.
    telPublished: (fact, watch) => fact.pre === watch.said && fact.sn === 0,
    // The credential is saved apart from its TEL event, before or after it.
    credential: (fact, watch) => fact.said === watch.said,
  },
  key: ({ said }) => said,
  read: (watch) => readingOf(issuedCredentialStatus(watch, watch.said)),
};

/** Both waits end when the status is `complete`. */
function readingOf(status: TelEventStatus): WatchReading<TelEventStatus> {
  return { status, isReached: status.state === "complete" };
}

/** Observe one exact TEL coordinate until complete or the budget expires. Starts no worker. */
export function* waitForTelEvent(
  results: ResultWatcher,
  { publication }: TelCompletionDeps,
  pre: string,
  sn: number,
  { timeoutMs }: TelWaitOptions,
): Operation<TelWaitResult> {
  return yield* results.wait({ kind: "telEvent", publication, pre, sn }, timeoutMs);
}

/** Observe an issuance until its TEL event is complete and the credential is saved. Starts no worker. */
export function* waitForIssuedCredential(
  results: ResultWatcher,
  { publication }: TelCompletionDeps,
  said: string,
  { timeoutMs }: TelWaitOptions,
): Operation<TelWaitResult> {
  return yield* results.wait({ kind: "issuedCredential", publication, said }, timeoutMs);
}
