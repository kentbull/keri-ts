/** Business notification JSON and one scoped status-only HTTP attempt. */
import type { SerderACDC } from "cesr-ts";
import type { Operation } from "effection";
import {
  type HttpClient,
  type RuntimeClock,
  TransportError,
  type VcStateRecordShape,
  withinAttempt,
} from "keri-ts/runtime";
import { credentialSchema } from "./policy.ts";

/** What a webhook reports: that a credential was presented, or that it was revoked. */
export type VerifierWebhookAction = "iss" | "rev";

export interface VerifierWebhookBody {
  action: VerifierWebhookAction;
  actor: string;
  data: Record<string, unknown>;
}

/** Why one attempt did not deliver a webhook. */
export interface VerifierWebhookFailure {
  /** HTTP status of the answer; null when none arrived. */
  status: number | null;
  reason: string;
}

/** An attempt that got a 2xx answer. */
export interface WebhookDelivered {
  kind: "delivered";
}

/** An attempt that was refused or got no answer. */
export interface WebhookFailed extends VerifierWebhookFailure {
  kind: "failed";
}

/** What came of one attempt. */
export type WebhookOutcome = WebhookDelivered | WebhookFailed;

/** Project an accepted credential and selected revocation state without changing protocol evidence. */
export function webhookBody(
  creder: SerderACDC,
  action: VerifierWebhookAction,
  state: VcStateRecordShape | null,
): VerifierWebhookBody {
  const actor = creder.issuer ?? "";
  const data = action === "iss" ? presentationPayload(creder) : revocationPayload(creder, state);
  return { action, actor, data };
}

/** Preserve the supported legacy attribute projection; this adds no authentication. */
function presentationPayload(creder: SerderACDC): Record<string, unknown> {
  const attrs = isRecord(creder.attrib) ? creder.attrib : {};
  return {
    schema: credentialSchema(creder),
    issuer: creder.issuer,
    issueTimestamp: typeof attrs.dt === "string" ? attrs.dt : undefined,
    credential: creder.said,
    recipient: typeof attrs.i === "string" ? attrs.i : undefined,
    attributes: attrs,
    edge: creder.edge ?? undefined,
  };
}

/** Report the accepted TEL timestamp rather than the local delivery-attempt clock. */
function revocationPayload(creder: SerderACDC, state: VcStateRecordShape | null): Record<string, unknown> {
  return {
    schema: credentialSchema(creder),
    credential: creder.said,
    revocationTimestamp: state?.dt,
  };
}

/** Report HTTP success only after response cleanup; no receipt or exactly-once delivery is inferred. */
export function* postWebhook(
  http: HttpClient,
  clock: RuntimeClock,
  hook: string,
  body: VerifierWebhookBody,
): Operation<WebhookOutcome> {
  const raw = JSON.stringify(body);
  try {
    return yield* withinAttempt(clock, http, function*(limited): Operation<WebhookOutcome> {
      const response = yield* limited.open(hook, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "sally-resource": String(body.data.schema ?? ""),
          "sally-timestamp": new Date(clock.now()).toISOString(),
        },
        body: raw,
      });
      // Returning from the attempt closes the unread response before publishing success.
      const { ok, status } = response;
      return ok ? { kind: "delivered" } : { kind: "failed", status, reason: `HTTP ${status}` };
    });
  } catch (error) {
    if (error instanceof TransportError) return { kind: "failed", status: null, reason: error.message };
    throw error;
  }
}

/** ACDC attributes are protocol/schema data; narrow the mapping before projecting webhook fields. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
