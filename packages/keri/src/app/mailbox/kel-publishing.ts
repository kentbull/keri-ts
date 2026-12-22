/**
 * Telling a mailbox host an identifier's KEL. A host authenticates a mailbox poll against the key state it
 * holds, which is only as new as the last KEL it was given, so a rotation it has not been told about makes it
 * refuse the owner's polls. The publisher (`KelPublisher`) and the poller's repair of a refusing mailbox use
 * the one post below and record it in the same marker, `Baser.kpub`.
 */
import { type Operation, scoped } from "npm:effection@^3.6.0";
import type { KelPublishedRecord } from "../../core/records.ts";
import type { Baser } from "../../db/basing.ts";
import type { Habery } from "../identity/habbing.ts";
import { localGroupMember } from "../multisig/group-members.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { uploadAllowanceMs } from "../transport/attempt.ts";
import { buildCesrStreamRequest } from "../transport/cesr-http.ts";
import type { HttpClient } from "../transport/http-client.ts";
import { requestWithHeaderTimeout } from "../transport/httping.ts";
import { collectKelSubmission } from "./kel-submission.ts";

/** Longest a mailbox may take to answer the post, in milliseconds. */
export const KEL_PUBLISH_HEADER_TIMEOUT_MS = 10_000;

/** What posting the KEL to one mailbox came to; a failure carries its reason (and status) and is never thrown. */
export type MailboxPublication =
  | { readonly mailbox: string; readonly outcome: "told" }
  | { readonly mailbox: string; readonly outcome: "failed"; readonly reason: string; readonly status?: number };

/** Collaborators the post needs; nothing else is reachable from here. */
export interface KelPublishingDeps {
  /** Borrowed identities and accepted-state stores. */
  readonly hby: Habery;
  /** Borrowed HTTP implementation. */
  readonly http: HttpClient;
  /** Borrowed clock for the header deadline. */
  readonly clock: RuntimeClock;
}

/**
 * Post the KEL replay of `pre` (delegation chain, KEL and the receipts stored for it) to one mailbox's CESR
 * ingress, with `CESR-DESTINATION` selecting the hosted mailbox. A separate request, never prefixed to a poll:
 * a host answers with the response to the first message of a body.
 */
export function* postKelToMailbox(
  { hby, http, clock }: KelPublishingDeps,
  pre: string,
  endpoint: { eid: string; url: string },
  { timeoutMs = KEL_PUBLISH_HEADER_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Operation<MailboxPublication> {
  const { replay } = collectKelSubmission(hby, pre);
  const request = buildCesrStreamRequest(replay, { destination: endpoint.eid });
  const limitMs = timeoutMs + uploadAllowanceMs(replay.length);
  try {
    return yield* scoped(function*(): Operation<MailboxPublication> {
      const response = yield* requestWithHeaderTimeout(
        http,
        clock,
        endpoint.url,
        { method: "POST", headers: request.headers, body: request.body },
        limitMs,
      );
      if (!response) return { mailbox: endpoint.eid, outcome: "failed", reason: `no answer within ${limitMs} ms` };
      return response.ok
        ? { mailbox: endpoint.eid, outcome: "told" }
        : { mailbox: endpoint.eid, outcome: "failed", reason: `HTTP ${response.status}`, status: response.status };
    });
  } catch (error) {
    return { mailbox: endpoint.eid, outcome: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The establishment events of one identifier that a mailbox must hold, by SAID. */
export interface KelHeads {
  /** The identifier's own latest establishment event. */
  readonly d: string;
  /** For a local group: the latest establishment event of the member that signs for it here. */
  readonly m?: string;
}

/** The one reading a publication record needs from the clock. */
export type PublicationClock = Pick<RuntimeClock, "now">;

/**
 * The establishment events a mailbox must hold to authenticate `pre`: the identifier's own latest one and, for
 * a local group, the local signing member's, because the member signs the group's polls and the host needs its
 * key state to verify them. `collectKelSubmission` is the one place that decides what the post carries; these
 * heads are what the record is compared with.
 */
export function kelHeads(hby: Habery, pre: string): KelHeads | null {
  const kever = hby.db.getKever(pre);
  if (!kever) return null;
  if (!hby.db.getHab(pre)?.mid) return { d: kever.lastEst.d };
  const member = localGroupMember(hby, pre).kever;
  return member ? { d: kever.lastEst.d, m: member.lastEst.d } : { d: kever.lastEst.d };
}

/**
 * Record that `mailbox` was given the KEL of `pre` up to `heads`, and clear any earlier give-up. The record holds
 * coordinates only; the publisher derives what is owed by comparing it with the identifier's current heads.
 */
export function pinKelPublished(
  db: Baser,
  pre: string,
  mailbox: string,
  heads: KelHeads,
  clock: PublicationClock,
): void {
  db.kpub.pin([pre, mailbox], {
    d: heads.d,
    ...(heads.m ? { m: heads.m } : {}),
    dt: new Date(clock.now()).toISOString(),
  });
}

/** Whether `record` shows the mailbox holds `heads`. */
export function holdsHeads(record: KelPublishedRecord | null, heads: KelHeads): boolean {
  return record?.d === heads.d && (heads.m === undefined || record.m === heads.m);
}
